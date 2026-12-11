'use strict';

const { app, BrowserWindow, dialog, ipcMain, session } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Connection } = require('./connection.cjs');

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
    if (input?.totp) {
      const totp = secret(input.totp, 6);
      if (!/^\d{6}$/.test(totp)) throw new Error('请输入 6 位验证码。');
      return backend.login({ totp_code: totp });
    }
    const username = secret(input?.username, 128).trim();
    const password = secret(input?.password);
    if (!username || !password) throw new Error('请输入后台用户名和密码。');
    return backend.login({ username, password });
  }));
  handler('snapshot', () => withBackend(backend => backend.snapshot()));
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
