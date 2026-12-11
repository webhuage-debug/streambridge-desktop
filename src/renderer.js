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
let page = 'home';
let selected = null;
let uploads = [];
let syncTimer;
const subtitles = {
  home: '连接 VPS，查看直播数据和服务器状态。',
  media: '上传视频后，可在本次连接中用同一份素材创建多个任务。',
  tasks: '管理 VPS 上的视频推流，查看后台报告的运行状态。',
  targets: '为每个平台账号分别保存推流地址和流密钥。',
  logs: '显示最近 20 条后台事件的时间、级别和类型。',
  settings: '管理桌面外观、同步频率和服务器连接。'
};

function navigate(next) {
  page = next;
  for (const button of document.querySelectorAll('[data-page]')) {
    if (button.dataset.page === page) {
      button.setAttribute('aria-current','page');
      $('page-title').textContent = button.textContent;
    } else button.removeAttribute('aria-current');
  }
  for (const view of document.querySelectorAll('[data-view]')) view.hidden = view.dataset.view !== page;
  $('subtitle').textContent = subtitles[page];
  render();
  window.scrollTo(0, 0);
}

for (const button of document.querySelectorAll('[data-page],[data-go]')) {
  button.onclick = () => navigate(button.dataset.page || button.dataset.go);
}

function message(text = '') {
  $('message').textContent = text;
  $('message').hidden = !text;
}

function render() {
  const ready = connected && mode === 'dashboard';
  const workspace = ready && lastSnapshot?.workspace;
  $('gate').hidden = ['home','settings'].includes(page) || ready;
  $('gate-text').textContent = connected ? '登录 StreamBridge 后台后即可同步数据。' : '先在仪表盘连接已部署的 VPS，再登录后台。';
  $('gate-action').textContent = connected ? '去登录' : '去连接';
  $('server-state').textContent = ready ? 'SSH 已连接，后台已登录。' : connected ? 'SSH 已连接，等待后台登录。' : '尚未连接 VPS。';
  $('pick-video').disabled = busy || !ready;
  $('upload-video').disabled = busy || !ready || !selected;
  $('selected-file').textContent = selected ? selected.name + ' · ' + (selected.size / 1048576).toFixed(2) + ' MB' : '选择本机视频文件';
  $('task-fields').disabled = !workspace;
  $('create-task').disabled = busy || !uploads.length || !workspace?.targets.length;
  $('target-fields').disabled = !workspace?.admin;
  $('create-target').disabled = busy || !workspace?.admin;
  $('permission').textContent = workspace && !workspace.admin ? '当前账号仅可查看目标，请用管理员账号添加。' : '由后台管理员添加，流密钥保存在 VPS 上。';
  for (const button of document.querySelectorAll('[data-sync], [data-control]')) button.disabled = busy || !ready;
  $('connection-panel').hidden = mode !== 'connect';
  $('trust-panel').hidden = mode !== 'trust';
  $('login-panel').hidden = mode !== 'login';
  $('dashboard').hidden = mode !== 'dashboard' && !(mode === 'connect' && lastSnapshot);
  $('connection').textContent = ready ? '后台已登录' : connected ? 'SSH 已连接' : '未连接';
  $('refresh').disabled = busy || !ready;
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
    for (const entry of data.events.slice(0, 5)) {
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
  $('video-count').textContent = data.workspace?.tasks.filter(task => task.status === '推流中').length ?? '—';
  updateLists();
}

async function refresh() {
  const generation = connectionGeneration;
  const data = await result(api.snapshot());
  if (generation !== connectionGeneration) return;
  if (data.kind === 'disconnected') return disconnected();
  if (data.kind === 'login-required') {
    return expired();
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
  clearSession();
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
function refreshInterval() {
  clearInterval(syncTimer);
  const seconds = Number($('interval').value);
  if (seconds) syncTimer = setInterval(() => {
    if (connected && mode === 'dashboard' && !busy && !$('confirm-control').open) run(refresh);
  }, seconds * 1000);
}

function clearSession() {
  selected = null;
  uploads = [];
  $('task-form').reset();
  $('target-form').reset();
  loginForm.reset();
  $('confirm-control').close('cancel');
  updateLists();
}

function expired() {
  mode = 'login';
  totp = false;
  lastSnapshot = null;
  clearSession();
  message('后台登录已失效，请返回仪表盘重新登录。');
}

function element(tag, text, className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function list(id, items, empty, row) {
  const container = $(id);
  container.replaceChildren();
  if (!items?.length) container.append(element('p', empty, 'empty'));
  else for (const item of items) {
    const line = element('div', '', 'row');
    line.append(...row(item));
    container.append(line);
  }
}

function options(id, items, empty) {
  const select = $(id);
  const previous = select.value;
  const choices = items.map(item => new Option(item.name + (id === 'target' ? '  #' + item.id : ''), item.id));
  select.replaceChildren(new Option(items.length ? '请选择' : empty, ''), ...choices);
  if (items.some(item => item.id === previous)) select.value = previous;
}

function updateLogs() {
  const events = connected && mode === 'dashboard' ? lastSnapshot?.events : null;
  const level = $('level').value;
  const visible = events?.filter(entry => !level || entry.level.toLowerCase() === level);
  const labels = { success: '成功', info: '信息', warning: '警告', error: '错误' };
  const empty = events ? '暂无符合条件的事件' : connected && mode === 'dashboard' ? '暂时无法读取日志' : '登录后显示后台事件';
  list('log-list', visible, empty, entry => [
    element('time', entry.time), element('span', labels[entry.level] || entry.level,'badge'), element('strong',entry.action)
  ]);
}

function updateLists() {
  const ready = connected && mode === 'dashboard';
  const workspace = ready && lastSnapshot?.workspace;
  const hint = ready ? '无法读取视频任务和目标，请检查后台版本并刷新。' : '登录后同步服务器数据';
  options('asset', uploads, '请先上传素材');
  options('target', workspace?.targets || [], '请先添加推流目标');
  list('uploads', uploads, '本次连接尚未上传视频', item => {
    const button = element('button','创建任务');
    button.onclick = () => { $('asset').value = item.id; navigate('tasks'); };
    return [element('strong',item.name),button];
  });
  list('targets', workspace?.targets, workspace ? '暂无推流目标' : hint, target => [
    element('span','#' + target.id,'badge'),element('strong', target.name)
  ]);
  list('tasks', workspace?.tasks, workspace ? '暂无视频推流任务' : hint, task => {
    const command = task.status === '推流中' ? 'stop' : 'start';
    const button = element('button', command === 'start' ? '启动推流' : '停止推流');
    button.dataset.control = command;
    button.onclick = () => {
      const dialog = $('confirm-control');
      $('confirm-title').textContent = '确认' + button.textContent + '？';
      $('confirm-text').textContent = '任务 #' + task.id + '「' + task.name + '」 · 目标「' + task.target + '」' +
        (command === 'start' ? '。确认后 VPS 将向该目标发送视频。' : '。确认后将中断该任务。');
      dialog.returnValue = 'cancel';
      dialog.onclose = () => {
        if (dialog.returnValue === 'ok') run(() => operate(api.control({ id: task.id, command })));
      };
      dialog.showModal();
    };
    return [element('strong', '#' + task.id + '  ' + task.name), element('span', task.target), element('span',task.status,'badge'),button];
  });
  updateLogs();
}

async function operate(reply, onSuccess) {
  const generation = connectionGeneration;
  const data = await result(reply);
  if (!data || generation !== connectionGeneration) return;
  if (data.kind === 'login-required') return expired();
  if (data.kind === 'disconnected') return disconnected();
  onSuccess?.(data);
  if (data.kind === 'ok') await refresh();
}

$('level').onchange = updateLogs;
for (const button of document.querySelectorAll('[data-sync]')) button.onclick = () => run(refresh);
$('pick-video').onclick = () => run(() => operate(api.pickVideo(), file => { selected = file; }));
api.onProgress(percent => { $('progress').value = percent; });
$('upload-video').onclick = () => run(async () => {
  $('progress').hidden = false;
  $('progress').value = 0;
  try {
    await operate(api.upload(), item => {
      selected = null;
      uploads.push(item);
      updateLists();
      $('asset').value = item.id;
    });
  } finally { $('progress').hidden = true; }
});
for (const type of ['target', 'task']) {
  const form = $(type + '-form');
  form.onsubmit = event => {
    event.preventDefault();
    run(async () => {
      const input = Object.fromEntries(new FormData(form));
      if (type === 'target') form.elements.key.value = '';
      await operate(type === 'target' ? api.addTarget(input) : api.addTask(input), () => form.reset());
    });
  };
}

async function preferences(save) {
  $('theme').disabled = $('interval').disabled = true;
  try {
    const input = save ? { theme: $('theme').value, interval: $('interval').value } : undefined;
    const settings = await result(api.preferences(input));
    document.documentElement.dataset.theme = $('theme').value = settings.theme;
    $('interval').value = settings.interval;
    if (save) $('saved').textContent = '已保存到本机。';
  } catch {
    $('saved').textContent = '无法读写本机设置。';
  } finally {
    refreshInterval();
    $('theme').disabled = $('interval').disabled = false;
  }
}

$('theme').onchange = $('interval').onchange = () => preferences(true);
navigate('home');
updateLists();
preferences(false);
