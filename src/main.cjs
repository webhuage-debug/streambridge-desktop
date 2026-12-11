'use strict';

const { app, BrowserWindow, dialog, ipcMain, session, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Connection } = require('./connection.cjs');
const { extensions } = require('./workspace.cjs');
const { deployment } = require('./managed.cjs');
const { checkLatest, releasePage } = require('./updates.cjs');

const page = path.join(__dirname, 'index.html');
let window;
let connection;
let keyPath = null;
let panelBusy = false;

function handler(name, fn) {
  ipcMain.handle('streambridge:' + name, async (event, payload) => {
    if (!window || event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      event.senderFrame.url !== pathToFileURL(page).href) {
      return { ok: false, message: '此页面无权访问连接功能。' };
    }
    try {
      return { ok: true, result: await fn(payload) };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '操作失败。' };
    }
  });
}

function secret(value, length = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= length ? value : '';
}

async function withBackend(fn) {
  if (panelBusy) throw new Error('正在读取后台，请稍候。');
  const backend = connection.backend;
  if (!backend) throw new Error('请先连接 VPS。');
  panelBusy = true;
  try {
    const data = await fn(backend);
    if (backend !== connection.backend) return { kind: 'disconnected' };
    return data;
  } finally {
    panelBusy = false;
  }
}

function registerHandlers() {
  const prefs = path.join(app.getPath('userData'), 'preferences.json');
  const preferences = value => ({
    theme: ['light', 'dark'].includes(value?.theme) ? value.theme : 'system',
    interval: ['0','5','15','30','60'].includes(value?.interval) ? value.interval : '5',
    updateGitHubCli: value?.updateGitHubCli === true
  });
  let updateRequest;
  handler('check-update', useGitHubCli => {
    if (!updateRequest) {
      updateRequest = checkLatest(app.getVersion(), useGitHubCli === true).finally(() => { updateRequest = null; });
    }
    return updateRequest;
  });
  handler('open-release', tag => shell.openExternal(releasePage(tag)));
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
    const choice = await dialog.showOpenDialog(window, {
      title: '选择上传的视频', properties: ['openFile'], filters: [{ name: '视频', extensions }]
    });
    if (choice.canceled) return null;
    const file = choice.filePaths[0];
    const stat = await fs.stat(file);
    if (!stat.isFile() || !stat.size || !extensions.includes(path.extname(file).slice(1).toLowerCase())) {
      throw new Error('请选择有效的视频文件。');
    }
    backend.selected = { name: path.basename(file), path: file, size: stat.size };
    return { name: backend.selected.name, size: stat.size };
  }));
  handler('upload', async () => {
    const backend = connection.backend;
    if (!backend?.selected || !backend.authorized) throw new Error('登录后台并选择视频后再上传。');
    if (backend.uploading) throw new Error('已有视频正在上传。');
    backend.uploading = true;
    try {
      const data = await backend.operate('upload', backend.selected, percent => {
        if (backend === connection.backend && !window.isDestroyed()) window.webContents.send('streambridge:progress', percent);
      });
      backend.selected = null;
      return backend === connection.backend ? data : {kind:'disconnected'};
    } finally {
      backend.uploading = false;
    }
  });
  handler('deployment', input => withBackend(backend => deployment(backend, input)));
  handler('health', () => withBackend(async backend => {
    try {
      return await backend.checkManagedHealth({ retry: false });
    } catch (error) {
      const local = await deployment(backend, { action: 'diagnose' }).catch(() => null);
      if (!local) throw new Error(error.message + ' VPS 本机检查也未返回结果。');
      if (!local.reachable) throw new Error('VPS 本机的管理端口 ' + backend.port + ' 未返回健康状态。请核对管理服务状态。');
      if (!local.compatible) throw new Error('VPS 本机的管理端口 ' + backend.port + ' 未运行匹配的 StreamBridge 服务。');
      throw new Error('VPS 本机的管理服务已响应，但 SSH 转发检查未通过。' + error.message);
    }
  }));
  for (const action of ['add-task', 'add-target', 'control','rehearse','account']) {
    handler(action, input => withBackend(backend => backend.operate(action, input)));
  }
  handler('choose-key', async () => {
    const selected = await dialog.showOpenDialog(window, { title: '选择 SSH 私钥', properties: ['openFile'] });
    if (selected.canceled) return null;
    keyPath = selected.filePaths[0];
    return path.basename(keyPath);
  });
  handler('connect', async input => {
    if (input?.auth === 'key') {
      if (!keyPath) throw new Error('请先从本机选择 SSH 私钥。');
      let key;
      try {
        const info = await fs.stat(keyPath);
        if (!info.isFile() || info.size > 65536) throw new Error();
        key = await fs.readFile(keyPath);
        if (!key.length || key.length > 65536) throw new Error();
      } catch {
        throw new Error('无法读取所选私钥。');
      }
      return connection.connect(input, { privateKey: key, passphrase: secret(input.passphrase) || undefined });
    }
    const password = secret(input?.password);
    if (input?.auth !== 'password' || !password) throw new Error('请输入 VPS 登录密码。');
    return connection.connect(input, { password });
  });
  handler('trust', id => connection.trust(id));
  handler('cancel-trust', () => { connection.clearChallenge(); });
  handler('login', input => withBackend(backend => {
    backend.selected = null;
    if (input?.totp) {
      const totp = secret(input.totp, 6);
      if (!/^\d{6}$/.test(totp)) throw new Error('请输入 6 位验证码。');
      return backend.login({ totp_code: totp });
    }
    const username = secret(input?.username, 128).trim();
    const password = secret(input?.password);
    if (!username || !password) throw new Error('请输入后台用户名和密码。');
    return backend.login(input.managed ? { username, password, managed:true, code:secret(input.code,6) } : { username, password });
  }));
  handler('snapshot', filter => withBackend(backend => backend.snapshot(filter)));
  handler('disconnect', () => connection.disconnect());
}

app.whenReady().then(async () => {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  const data = app.getPath('userData');
  await fs.mkdir(data, { recursive: true });
  const rendererSession = session.fromPartition('streambridge-local');
  rendererSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  rendererSession.setPermissionCheckHandler(() => false);
  window = new BrowserWindow({
    width: 1080, height: 790, minWidth: 420, minHeight: 500,
    title: 'StreamBridge Desktop',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      session: rendererSession
    }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  app.on('second-instance', () => {
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  connection = new Connection(path.join(data, 'trusted-hosts.json'), () => {
    if (!window?.isDestroyed()) window?.webContents.send('streambridge:closed');
  });
  registerHandlers();
  await window.loadFile(page);
}).catch(error => {
  console.error('StreamBridge startup failed:', error.message);
  app.quit();
});

app.on('before-quit', () => connection?.disconnect());
app.on('window-all-closed', () => app.quit());
