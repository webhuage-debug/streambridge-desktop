'use strict';

const $ = id => document.getElementById(id);
const api = window.streamBridge;
const connectionForm = $('connection-form');
const loginForm = $('login-form');
let challenge = null;
let mode = 'connect';
let busy = false;
let totp = false;
let connected = false;
let lastSnapshot = null;
let connectionGeneration = 0;

function message(text = '') {
  $('message').textContent = text;
  $('message').hidden = !text;
}

function render() {
  $('connection-panel').hidden = mode !== 'connect';
  $('trust-panel').hidden = mode !== 'trust';
  $('login-panel').hidden = mode !== 'login';
  $('dashboard').hidden = mode !== 'dashboard' && !(mode === 'connect' && lastSnapshot);
  $('connection').textContent = connected ? 'SSH 已连接' : '未连接';
  $('refresh').disabled = busy || !connected;
  document.querySelectorAll('[data-disconnect]').forEach(button => {
    button.disabled = busy || !connected;
  });
  const key = $('auth').value === 'key';
  $('password-field').hidden = key;
  const field = connectionForm.elements.password;
  field.disabled = key;
  field.required = !key;
  $('key-fields').hidden = !key;
  $('login-fields').hidden = totp;
  loginForm.elements.username.disabled = totp;
  loginForm.elements.password.disabled = totp;
  $('totp-field').hidden = !totp;
  loginForm.elements.totp.disabled = !totp;
  loginForm.elements.totp.required = totp;
  $('back-to-login').hidden = !totp;
  $('back-to-login').disabled = busy;
  loginForm.querySelector('[type=submit]').textContent = totp ? '验证并登录' : '登录后台';
  for (const id of ['connection-form', 'login-form']) {
    $(id).querySelector('[type=submit]').disabled = busy;
    $(id).querySelector('[type=submit]').setAttribute('aria-busy', String(busy));
  }
  $('trust').disabled = busy;
  $('cancel-trust').disabled = busy;
  $('choose-key').disabled = busy;
}

async function run(operation) {
  if (busy) return;
  busy = true;
  render();
  message();
  try {
    await operation();
  } catch (error) {
    message(error.message || '操作失败。');
  } finally {
    busy = false;
    render();
  }
}

async function result(reply) {
  const response = await reply;
  if (!response.ok) throw new Error(response.message);
  return response.result;
}

function changeConnection(response) {
  if (response.kind === 'untrusted') {
    challenge = response.challenge;
    $('fingerprint').textContent = response.fingerprint;
    mode = 'trust';
    return;
  }
  if (response.kind === 'changed') {
    mode = 'connect';
    throw new Error('主机指纹已变化，连接已终止。已信任 ' + response.expected + '，本次收到 ' + response.fingerprint + '。请先向服务商核实。');
  }
  lastSnapshot = null;
  connectionGeneration++;
  connected = true;
  totp = false;
  mode = 'login';
}

function showSnapshot(data) {
  $('source-count').textContent = data.sourceCount;
  $('live-count').textContent = data.liveCount;
  $('relay-count').textContent = data.relayCount;
  for (const name of ['cpu', 'memory', 'disk', 'swap']) {
    const amount = data.resources?.[name];
    $(name).textContent = amount == null ? '—' : amount + '%';
  }
  const events = $('events');
  events.replaceChildren();
  if (data.events?.length) {
    for (const entry of data.events) {
      const line = document.createElement('li');
      line.textContent = [entry.time, entry.level, entry.action].filter(Boolean).join(' · ');
      events.append(line);
    }
  } else {
    const line = document.createElement('li');
    line.textContent = data.events ? '暂无事件。' : '暂时无法读取。';
    events.append(line);
  }
  const time = new Date(data.syncedAt).toLocaleTimeString('zh-CN');
  $('sync-time').textContent = (connected ? '最后同步 ' : '连接已断开 · 最后同步 ') + time;
}

async function refresh() {
  const generation = connectionGeneration;
  const data = await result(api.snapshot());
  if (generation !== connectionGeneration) return;
  if (data.kind === 'disconnected') return disconnected();
  if (data.kind === 'login-required') {
    mode = 'login';
    totp = false;
    lastSnapshot = null;
    message('后台登录已失效，请重新登录。');
    return;
  }
  lastSnapshot = data;
  mode = 'dashboard';
  showSnapshot(data);
}

function disconnected() {
  connected = false;
  connectionGeneration++;
  challenge = null;
  totp = false;
  mode = 'connect';
  if (lastSnapshot) showSnapshot(lastSnapshot);
  render();
}

$('auth').addEventListener('change', () => {
  connectionForm.elements.password.value = '';
  connectionForm.elements.passphrase.value = '';
  render();
});
$('choose-key').addEventListener('click', () => run(async () => {
  const name = await result(api.chooseKey());
  if (name) $('key-name').textContent = name;
}));
connectionForm.addEventListener('submit', event => {
  event.preventDefault();
  const input = Object.fromEntries(new FormData(connectionForm));
  connectionForm.elements.password.value = '';
  connectionForm.elements.passphrase.value = '';
  run(async () => changeConnection(await result(api.connect(input))));
});
$('trust').addEventListener('click', () => run(async () => {
  try {
    changeConnection(await result(api.trust(challenge)));
  } catch (error) {
    mode = 'connect';
    throw error;
  } finally {
    challenge = null;
  }
}));
$('cancel-trust').addEventListener('click', () => run(async () => {
  await result(api.cancelTrust());
  challenge = null;
  mode = 'connect';
}));
loginForm.addEventListener('submit', event => {
  event.preventDefault();
  const input = Object.fromEntries(new FormData(loginForm));
  loginForm.elements.password.value = '';
  loginForm.elements.totp.value = '';
  run(async () => {
    const generation = connectionGeneration;
    const response = await result(api.login(input));
    if (generation !== connectionGeneration) return;
    if (response.kind === 'disconnected') return disconnected();
    totp = response.kind === 'totp';
    if (!totp) {
      mode = 'dashboard';
      await refresh();
    }
  });
});
$('refresh').addEventListener('click', () => run(refresh));
$('back-to-login').addEventListener('click', () => {
  if (busy) return;
  loginForm.elements.totp.value = '';
  totp = false;
  message();
  render();
  loginForm.elements.username.focus();
});
document.querySelectorAll('[data-disconnect]').forEach(button => {
  button.addEventListener('click', () => run(async () => {
    await result(api.disconnect());
    disconnected();
  }));
});
api.onClosed(() => {
  disconnected();
  message('SSH 连接已断开，可以重新连接 VPS。');
});
setInterval(() => {
  if (connected && mode === 'dashboard' && !busy) run(refresh);
}, 15000);
render();
