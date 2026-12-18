'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, safeStorage, session, shell, Tray } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Connection } = require('./connection.cjs');
const { extensions } = require('./workspace.cjs');
const { deployment } = require('./managed.cjs');
const { checkLatest, downloadUpdate, releases } = require('./updates.cjs');
const { installerHash } = require('./update-delta.cjs');
const { SavedLogin, profileId } = require('./saved-login.cjs');
const { ClientLog, reason, uploadDetail } = require('./client-log.cjs');
const { installCloseActions } = require('./window-close.cjs');
const { productName } = require('../package.json');

// Keep the existing profile directory and Electron safe storage identity across the rebrand.
app.setName('StreamBridge Desktop');
const page = path.join(__dirname, 'index.html');
const iconPath = path.join(__dirname, 'assets', 'icon.png');
let window;
let connection;
let keyPath = null;
let panelBusy = false;
let switchingVps = false;
let installingVps = false;
let closePreference = 'ask';
let closeChoice;
let updateDownload;
let startingInstaller = false;
let clientLog;
let exiting = false;
let resettingLocalData = false;
let activeRequests = 0;
let savingClosePreference = false;
const loggedOperations = {
  connect: 'SSH 连接失败', trust: 'SSH 主机校验失败', login: '后台登录失败',
  health: 'VPS 连接检测失败', deployment: 'VPS 部署或检查失败', snapshot: '后台同步失败',
  'pick-video': '无法读取所选视频', 'download-update': '更新下载失败', 'install-update': '安装更新失败',
};

function logUpload(backend, level, action, error) {
  if (!backend?.activeUpload) return;
  const upload = backend.activeUpload;
  backend.activeUpload = null;
  clientLog.add(level, action, uploadDetail(upload, reason(error)));
}

async function saveClosePreference(preference) {
  if (!['ask', 'background', 'exit'].includes(preference)) throw new Error('请选择有效的关闭窗口方式。');
  if (resettingLocalData || savingClosePreference) throw new Error('正在处理本机设置，请稍候。');
  savingClosePreference = true;
  const file = path.join(app.getPath('userData'), 'close-preference');
  try {
    await fs.writeFile(file + '.new', preference, { mode: 0o600 });
    await fs.rename(file + '.new', file);
    closePreference = preference;
    return preference;
  } finally {
    savingClosePreference = false;
  }
}

function requestCloseChoice(options) {
  if (window.webContents.isLoadingMainFrame() || window.webContents.isCrashed() || !window.isVisible()) return null;
  return new Promise(resolve => {
    const id = randomUUID();
    function finish(choice) {
      closeChoice = null;
      window.webContents.removeListener('did-start-loading', abandon);
      window.webContents.removeListener('render-process-gone', abandon);
      resolve(choice);
    }
    function abandon() { finish({ action: 'cancel' }); }
    closeChoice = { id, finish };
    window.webContents.once('did-start-loading', abandon);
    window.webContents.once('render-process-gone', abandon);
    window.webContents.send('streambridge:close-options', { id, ...options });
  });
}

function handler(name, fn) {
  ipcMain.handle('streambridge:' + name, async (event, payload) => {
    if (!window || event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      event.senderFrame.url !== pathToFileURL(page).href) {
      return { ok: false, message: '此页面无权访问连接功能。' };
    }
    if (resettingLocalData) return { ok: false, message: '正在重置本机数据，请稍候。' };
    const tracked = name !== 'check-update' && name !== 'reset-local-data';
    if (tracked) activeRequests++;
    try {
      return { ok: true, result: await fn(payload) };
    } catch (error) {
      if (Object.hasOwn(loggedOperations, name)) clientLog.add('error', loggedOperations[name], reason(error));
      return { ok: false, message: error instanceof Error ? error.message : '操作失败。' };
    } finally {
      if (tracked) activeRequests--;
    }
  });
}

function secret(value, length = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= length ? value : '';
}

async function sshCredential(profile) {
  if (profile.auth === 'key') {
    try {
      const info = await fs.stat(profile.keyPath);
      if (!info.isFile() || info.size > 65536) throw new Error();
      const key = await fs.readFile(profile.keyPath);
      if (!key.length || key.length > 65536) throw new Error();
      return { privateKey: key, passphrase: secret(profile.passphrase) || undefined };
    } catch {
      throw new Error('无法读取所选私钥。');
    }
  }
  const password = secret(profile.password);
  if (profile.auth !== 'password' || !password) throw new Error('请输入 VPS 登录密码。');
  return { password };
}

async function withBackend(fn, restoring = false) {
  if (panelBusy || connection.busy || (switchingVps && !restoring)) throw new Error('正在处理 VPS 连接，请稍候。');
  const backend = connection.backend;
  if (!backend) throw new Error('请先连接 VPS。');
  panelBusy = true;
  try {
    const data = await fn(backend);
    if (backend !== connection.backend) return { kind: 'disconnected' };
    return data;
  } catch (error) {
    if (backend !== connection.backend) return { kind: 'disconnected' };
    throw error;
  } finally {
    panelBusy = false;
  }
}

function registerHandlers() {
  handler('app-version', () => app.getVersion());
  handler('open-vps-recommendations', () => shell.openExternal('https://ywnode.com/vps/'));
  handler('client-logs', () => clientLog.snapshot());
  handler('close-preference', value => value === undefined ? closePreference : saveClosePreference(value));
  handler('close-choice', input => {
    if (!closeChoice || input?.id !== closeChoice.id || !['background', 'exit', 'cancel'].includes(input.action)) return;
    closeChoice.finish({ action: input.action, remember: input.remember === true });
  });
  const prefs = path.join(app.getPath('userData'), 'preferences.json');
  const savedLogin = new SavedLogin(path.join(app.getPath('userData'), 'saved-login.bin'), safeStorage);
  let sshProfile;
  handler('reset-local-data', async confirmed => {
    if (confirmed !== true) throw new Error('请先确认重置本机数据。');
    if (activeRequests || savingClosePreference || closeChoice || installingVps || updateDownload || startingInstaller ||
        connection.backend?.uploading || exiting) throw new Error('请等当前操作结束后再重置。');
    resettingLocalData = true;
    try {
      connection.disconnect();
      sshProfile = null;
      keyPath = null;
      closePreference = 'ask';
      await clientLog.pending;
      const files = [prefs, path.join(app.getPath('userData'), 'close-preference'),
        connection.trustFile, clientLog.file];
      const results = await Promise.allSettled([
        savedLogin.clear(),
        ...files.flatMap(file => [file, file + '.new']).map(file => fs.rm(file, { force: true }))
      ]);
      clientLog.events = [];
      const complete = results.every(result => result.status === 'fulfilled');
      clientLog.unsaved = !complete;
      if (complete) setImmediate(() => { if (!window.isDestroyed()) window.webContents.reload(); });
      return { complete };
    } finally {
      resettingLocalData = false;
    }
  });
  handler('saved-vps', () => savedLogin.list());
  handler('forget-login', async id => {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('请选择已保存的 VPS。');
    await savedLogin.clear(id);
  });

  async function restoreVps(id) {
    let profile;
    try { profile = await savedLogin.load(id); }
    catch { return { kind: 'unavailable', message: '暂时无法读取本机保存的登录记录，请手动连接。' }; }
    if (!profile) return id ? { kind: 'unavailable', message: '这台 VPS 的登录记录已移除。' } : { kind: 'none' };
    const { host, port, panelPort, username } = profile.settings;
    const settings = { host, port, panelPort, username, auth: profile.ssh.auth };
    const vpsId = profileId(settings);
    const details = { settings, vpsId };
    try {
      const credential = await sshCredential(profile.ssh);
      const response = await connection.connect(settings, credential, profile.fingerprint, Boolean(id));
      if (response.kind !== 'connected') {
        return { kind: 'unavailable', ...details, message: '已保存的主机指纹无法核对。如果这台 VPS 已重置，请用当前的 SSH 登录信息手动连接，再核验新指纹。' };
      }
    } catch (error) {
      clientLog.add('warning', 'SSH 自动重连失败', reason(error));
      return { kind: 'unavailable', ...details, message: '连接未完成。' + error.message };
    }
    sshProfile = profile.ssh;
    keyPath = null;
    const backend = connection.backend;
    let snapshot;
    let message;
    try {
      snapshot = await withBackend(current => current.restoreSession(profile.session), true);
      if (snapshot.kind === 'login-required') {
        message = '已恢复 SSH 连接。请重新登录后台。';
        profile.session = null;
      }
    } catch {
      message = '已恢复 SSH 连接。后台会话未能恢复，请检测连接或重新登录。';
    }
    if (!backend || connection.backend !== backend) {
      return { kind: 'unavailable', ...details, switched: true, message: '重新连接期间 SSH 连接已关闭。' };
    }
    await savedLogin.save(profile).catch(() => {});
    if (connection.backend !== backend) {
      return { kind: 'unavailable', ...details, switched: true, message: '重新连接期间 SSH 连接已关闭。' };
    }
    return { kind: 'connected', ...details, snapshot, message };
  }

  handler('restore-login', async id => {
    if (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) throw new Error('请选择已保存的 VPS。');
    if (panelBusy || installingVps || connection.backend?.uploading || connection.busy || switchingVps) {
      throw new Error('请等当前操作结束后再切换 VPS。');
    }
    switchingVps = true;
    try { return await restoreVps(id); }
    finally { switchingVps = false; }
  });
  const preferences = value => ({
    theme: ['light', 'dark'].includes(value?.theme) ? value.theme : 'system',
    interval: ['0','5','15','30','60'].includes(value?.interval) ? value.interval : '5'
  });
  let updateRequest;
  let availableUpdate;
  let downloadedUpdate;
  handler('open-update-releases', async () => {
    try { await shell.openExternal(`${releases}/latest`); }
    catch { throw new Error('无法打开 GitHub 下载页，请检查默认浏览器。'); }
  });
  handler('check-update', () => {
    if (!updateRequest) {
      updateRequest = checkLatest(app.getVersion()).then(({ asset, ...info }) => {
        availableUpdate = app.isPackaged ? asset : null;
        return { ...info, canDownload: Boolean(availableUpdate) };
      }).finally(() => { updateRequest = null; });
    }
    return updateRequest;
  });
  handler('download-update', async tag => {
    const asset = availableUpdate;
    if (!asset || tag !== asset.tag) throw new Error('请先检查可用的更新。');
    if (updateDownload || startingInstaller) throw new Error('正在处理更新，请稍候。');
    if (downloadedUpdate?.tag === tag) return;
    updateDownload = new AbortController();
    try {
      const folder = app.getPath(process.platform === 'linux' ? 'downloads' : 'temp');
      await fs.mkdir(folder, { recursive: true });
      const local = process.env.LOCALAPPDATA;
      const cachedInstaller = process.platform === 'win32' && local && path.isAbsolute(local) ?
        path.join(local, 'streambridge-desktop-updater', 'installer.exe') : null;
      const saved = await downloadUpdate(asset, folder, progress => {
        if (!window.isDestroyed()) window.webContents.send('streambridge:update-progress', progress);
      }, updateDownload.signal, cachedInstaller, (url, options) => net.fetch(url, options));
      if (downloadedUpdate && process.platform !== 'linux') {
        await fs.rm(downloadedUpdate.directory, { recursive: true, force: true }).catch(() => {});
      }
      downloadedUpdate = { ...saved, tag, sha256: asset.sha256 };
    } finally {
      updateDownload = null;
    }
  });
  handler('install-update', async tag => {
    if (!downloadedUpdate || tag !== downloadedUpdate.tag || updateDownload || startingInstaller) {
      throw new Error('请先下载并校验安装包。');
    }
    const { file } = downloadedUpdate;
    if (process.platform === 'linux') {
      shell.showItemInFolder(file);
      return { message: '已打开下载位置。退出当前版本后，可打开已校验的新 AppImage。' };
    }
    if (process.platform === 'darwin') {
      if (await shell.openPath(file)) throw new Error('无法打开安装包，请重试。');
      return { message: '安装镜像已打开。退出当前版本后，将新应用拖入「应用程序」。' };
    }
    if (connection.backend?.uploading || installingVps) {
      throw new Error('请等素材上传或 VPS 部署完成后再安装更新。');
    }
    startingInstaller = true;
    try {
      if (await installerHash(file).catch(() => '') !== downloadedUpdate.sha256) {
        const invalid = downloadedUpdate;
        downloadedUpdate = null;
        await fs.rm(invalid.directory, { recursive: true, force: true }).catch(() => {});
        throw new Error('安装包已变化，请重新下载。');
      }
      const installer = spawn(file, [], { detached: true, stdio: 'ignore' });
      await new Promise((resolve, reject) => {
        installer.once('spawn', resolve);
        installer.once('error', reject);
      });
      installer.unref();
      app.quit();
    } catch (error) {
      startingInstaller = false;
      if (!downloadedUpdate) return { retry: true, message: error.message };
      throw new Error('无法启动安装程序，请重试。');
    }
  });
  handler('preferences', async value => {
    if (value) {
      const settings = preferences(value);
      await fs.writeFile(prefs, JSON.stringify(settings));
      return settings;
    }
    try { return preferences(JSON.parse(await fs.readFile(prefs, 'utf8'))); }
    catch { return preferences(); }
  });
  handler('pick-video', () => withBackend(async backend => {
    if (!backend.authorized) return { kind: 'login-required' };
    if (!backend.losslessMedia) throw new Error('请先升级到支持原片校验和保留的 VPS 管理服务。');
    const filters = [{ name: '视频', extensions: [...extensions, 'mpg','mpeg','wmv','asf','mts','m2ts','3gp','ogv'] },
      { name: '所有文件', extensions: ['*'] }];
    const choice = await dialog.showOpenDialog(window, {
      title: '选择上传的视频', properties: ['openFile'], filters
    });
    if (choice.canceled) return null;
    const file = choice.filePaths[0];
    const stat = await fs.stat(file);
    if (!stat.isFile() || !stat.size) {
      throw new Error('请选择有效的视频文件。');
    }
    const name = path.basename(file);
    backend.selected = { name, path: file, size: stat.size };
    return { name, size: stat.size };
  }));
  handler('upload', async () => {
    if (startingInstaller) throw new Error('正在启动更新，请勿开始新的上传。');
    if (switchingVps) throw new Error('正在切换 VPS，请稍候。');
    const backend = connection.backend;
    if (!backend?.selected || !backend.authorized) throw new Error('登录后台并选择视频后再上传。');
    if (!backend.losslessMedia) throw new Error('请先升级到支持原片校验和保留的 VPS 管理服务。');
    if (backend.uploading) throw new Error('已有视频正在上传。');
    backend.uploading = true;
    backend.processingUpload = false;
    const file = backend.selected;
    const extension = path.extname(file.name).slice(1).toUpperCase();
    const upload = { id: randomUUID().replaceAll('-', ''), extension: /^[A-Z0-9]{1,10}$/.test(extension) ? extension : '',
      size: file.size, stage: 'hashing', percent: 0 };
    backend.activeUpload = upload;
    clientLog.add('info', '开始上传视频', uploadDetail(upload));
    try {
      const data = await backend.operate('upload', { ...file, uploadId: upload.id, sourceOnly: backend.workspace?.adaptiveTasks === true }, percent => {
        if (percent === 'processing') {
          backend.processingUpload = true;
          upload.stage = 'processing';
        } else {
          upload.percent = percent;
          upload.stage = percent === 100 ? 'sent' : 'transfer';
        }
        if (backend === connection.backend && !window.isDestroyed()) window.webContents.send('streambridge:progress', percent);
      });
      backend.selected = null;
      if (data.kind === 'uploaded') logUpload(backend, 'success', '原片已校验并保留，推流素材已就绪');
      else if (data.kind === 'original-only') logUpload(backend, 'warning', '原片已保留，推流副本未生成', data);
      else if (data.kind === 'login-required') logUpload(backend, 'warning', '素材未确认入库', { code: 'LOGIN_REQUIRED' });
      return backend === connection.backend ? data : {kind:'disconnected'};
    } catch (error) {
      logUpload(backend, 'error', '素材上传失败', error);
      throw error;
    } finally {
      backend.uploading = false;
      backend.processingUpload = false;
    }
  });
  handler('deployment', input => withBackend(async backend => {
    if (startingInstaller && input?.action === 'install') throw new Error('正在启动更新，请勿开始部署。');
    installingVps = input?.action === 'install';
    try { return await deployment(backend, input); }
    finally { installingVps = false; }
  }));
  handler('health', () => withBackend(async backend => {
    try {
      return await backend.checkManagedHealth({ retry: false });
    } catch (error) {
      const local = await deployment(backend, { action: 'diagnose' }).catch(() => null);
      if (!local) throw new Error(error.message + ' VPS 本机检查也未返回结果。');
      if (!local.reachable) throw new Error('VPS 本机的管理端口 ' + backend.port + ' 未返回健康状态。请核对管理服务状态。');
      if (!local.compatible) throw new Error('VPS 本机的管理端口 ' + backend.port + ' 未运行匹配的 StreamGo 服务。');
      throw new Error('VPS 本机的管理服务已响应，但 SSH 转发检查未通过。' + error.message);
    }
  }));
  for (const action of ['add-task', 'add-target', 'delete-media', 'control','rehearse','account']) {
    handler(action, input => withBackend(backend => backend.operate(action, input)));
  }
  handler('choose-key', async () => {
    const selected = await dialog.showOpenDialog(window, { title: '选择 SSH 私钥', properties: ['openFile'] });
    if (selected.canceled) return null;
    keyPath = selected.filePaths[0];
    return path.basename(keyPath);
  });
  handler('connect', async input => {
    if (switchingVps) throw new Error('正在切换 VPS，请稍候。');
    let profile;
    if (input?.auth === 'key') {
      if (!keyPath) throw new Error('请先从本机选择 SSH 私钥。');
      profile = { auth: 'key', keyPath, passphrase: secret(input.passphrase) };
    } else {
      profile = { auth: input?.auth, password: secret(input?.password) };
    }
    const response = await connection.connect(input, await sshCredential(profile));
    if (response.kind === 'changed') clientLog.add('warning', 'SSH 主机指纹与已保存记录不一致');
    sshProfile = response.kind === 'connected' || response.challenge ? profile : null;
    return response.kind === 'connected' ? { ...response, vpsId: profileId(connection.backend.settings) } : response;
  });
  handler('trust', async input => {
    const response = await connection.trust(input?.challenge, input?.verifiedFingerprint);
    return response.kind === 'connected' ? { ...response, vpsId: profileId(connection.backend.settings) } : response;
  });
  handler('cancel-trust', () => {
    sshProfile = null;
    connection.clearChallenge();
  });
  handler('login', input => withBackend(async backend => {
    backend.selected = null;
    if (input?.totp) {
      const totp = secret(input.totp, 6);
      if (!/^\d{6}$/.test(totp)) throw new Error('请输入 6 位验证码。');
      return backend.login({ totp_code: totp });
    }
    const username = secret(input?.username, 128).trim();
    const password = secret(input?.password);
    if (!username || !password) throw new Error('请输入后台用户名和密码。');
    const response = await backend.login(input.managed ? { username, password, managed:true, code:secret(input.code,6) } : { username, password });
    if (response.kind !== 'logged-in' || !input.managed || !sshProfile || backend !== connection.backend) return response;
    const id = profileId(backend.settings);
    try {
      if (input.remember === 'on') {
        const name = secret(input.vpsName, 60).trim();
        await savedLogin.save({
          settings: backend.settings, name: name || backend.settings.host, fingerprint: backend.fingerprint, ssh: sshProfile,
          session: { token: backend.token, instance: backend.instance }
        });
        return { ...response, remembered: true };
      }
      await savedLogin.clear(id);
      return { ...response, remembered: false };
    } catch {
      return { ...response, notice: input.remember === 'on' ?
        '后台已登录，但本机凭据库未能保存登录记录。' : '后台已登录，但未能清除上次保存的记录。' };
    }
  }));
  handler('snapshot', filter => withBackend(backend => backend.snapshot(filter)));
  handler('disconnect', () => {
    if (switchingVps) throw new Error('正在切换 VPS，请稍候。');
    logUpload(connection.backend, 'warning', '已断开连接，素材未确认入库', { code: 'MANUAL' });
    sshProfile = null;
    keyPath = null;
    return connection.disconnect();
  });
}

app.whenReady().then(async () => {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  const data = app.getPath('userData');
  await fs.mkdir(data, { recursive: true });
  clientLog = new ClientLog(path.join(data, 'client-log.json'), () => {
    if (window && !window.isDestroyed()) window.webContents.send('streambridge:client-log-changed');
  });
  await clientLog.load();
  const preferredClose = await fs.readFile(path.join(data, 'close-preference'), 'utf8').catch(() => '');
  if (['background', 'exit'].includes(preferredClose)) closePreference = preferredClose;
  const rendererSession = session.fromPartition('streambridge-local');
  rendererSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  rendererSession.setPermissionCheckHandler(() => false);
  const icon = nativeImage.createFromPath(iconPath);
  if (process.platform === 'darwin') {
    app.setAboutPanelOptions({ applicationName: productName, applicationVersion: app.getVersion(), iconPath });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: productName, submenu: [
        { role: 'about', label: `关于 ${productName}` }, { type: 'separator' },
        { role: 'services' }, { type: 'separator' },
        { role: 'hide', label: `隐藏 ${productName}` }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' }, { role: 'quit', label: `退出 ${productName}` },
      ] },
      { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
    ]));
  }
  window = new BrowserWindow({
    width: 1080, height: 790, minWidth: 420, minHeight: 500,
    title: productName,
    icon,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      session: rendererSession,
      backgroundThrottling: false
    }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  installCloseActions({
    app, window, dialog, platform: process.platform,
    requestChoice: requestCloseChoice,
    getPreference: () => closePreference,
    savePreference: saveClosePreference,
    currentWork: () => [
      connection?.backend?.processingUpload ? 'VPS 正在转码。退出后可重新登录检查素材库。' :
        connection?.backend?.uploading ? '素材正在上传。退出软件会中断本次上传。' : '',
      installingVps ? 'VPS 正在部署。退出后请重新检查部署状态。' : '',
      updateDownload ? '安装包正在下载。退出软件会中断下载。' : '',
    ].filter(Boolean).join('\n'),
    makeTray(show, quit) {
      if (icon.isEmpty()) throw new Error('Tray icon is unavailable');
      const tray = new Tray(icon.resize({ width: 16, height: 16 }));
      try {
        tray.setToolTip(productName);
        tray.setContextMenu(Menu.buildFromTemplate([
          { label: '显示主窗口', click: show },
          { label: '退出软件…', click: quit }
        ]));
        tray.on('double-click', show);
        return tray;
      } catch (error) {
        tray.destroy();
        throw error;
      }
    }
  });
  connection = new Connection(path.join(data, 'trusted-hosts.json'), (backend, code) => {
    logUpload(backend, 'error', '上传连接中断，素材未确认入库', { code });
    const detail = reason({ code });
    clientLog.add('warning', 'SSH 连接意外断开', detail);
    if (!window?.isDestroyed()) window?.webContents.send('streambridge:closed', detail);
  });
  registerHandlers();
  await window.loadFile(page);
}).catch(error => {
  console.error('StreamGo startup failed:', error.message);
  app.quit();
});

app.on('before-quit', event => {
  if (resettingLocalData) {
    event.preventDefault();
    return;
  }
  updateDownload?.abort();
  if (exiting || !clientLog) return;
  event.preventDefault();
  exiting = true;
  logUpload(connection?.backend, 'warning', '已退出应用，素材未确认入库', { code: 'EXIT' });
  connection?.disconnect();
  void clientLog.pending.finally(() => app.quit());
});
app.on('window-all-closed', () => app.quit());
