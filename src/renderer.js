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
let savedVps = [];
let activeVps = '';
let lastSnapshot = null;
let connectionGeneration = 0;
let page = 'home';
let selected = null;
let uploading = false;
const rendered = new Map();
let uploads = [];
let selectedClips = [];
let syncTimer;
let service = 'new';
let plan;
let cursor = '';
let managedReady = false;
let checkingUpdate = false;
let releaseTag;
let updateBusy = false;
let readyUpdateTag;
const updateButton = $('apply-update');
const updateStatus = $('update-status');
const updateProgress = $('update-progress');
const updateTransfer = $('update-transfer');
const checkUpdateButton = $('check-update');
let closeRequest;
const managed = () => service !== 'legacy';
const mediaManagement = () => managed() && lastSnapshot?.workspace?.mediaManagement === true;
const subtitles = {
  home: '连接 VPS，查看直播数据和服务器状态。',
  media: '将视频上传到服务器，再选择素材创建推流任务。',
  tasks: '管理 VPS 上的视频推流，查看后台报告的运行状态。',
  targets: '为每个平台账号分别保存推流地址和流密钥。',
  logs: '查看操作记录、运行结果和故障原因。',
  settings: '管理桌面偏好、服务器连接和版本更新。'
};

function navigate(next) {
  if (page === 'settings' && next !== page) clearAccount();
  page = next;
  if (page === 'settings') void readClosePreference();
  if (page === 'logs') void readClientLogs();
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
  managedReady = Boolean(workspace?.managed && workspace.online);
  const usable = ready && (!managed() || managedReady);
  const canUpload = ready && managed() && lastSnapshot?.losslessMedia;
  $('plan').hidden = mode !== 'plan';
  $('managed-code').hidden = !managed();
  $('remember-label').hidden = !managed();
  const savingVps = managed() && loginForm.elements.remember.checked;
  $('vps-name-field').hidden = !savingVps;
  loginForm.elements.vpsName.disabled = !savingVps;
  renderVps();
  $('check-health').hidden = !managed();
  $('check-health').disabled = busy || mode !== 'login';
  $('account').hidden = !workspace?.managed;
  $('log-controls').hidden = !workspace?.managed;
  $('older').disabled = busy || !lastSnapshot?.more;
  $('latest').disabled = busy || !cursor;
  $('single-target').hidden = managed();
  $('target').disabled = managed();
  $('multi-target').hidden = $('resume').hidden = !managed();
  $('task-form').elements.recover.disabled = !managed() || $('task-form').elements.loop.value !== 'on';
  $('library').textContent = managed() ? '服务器素材库' : '本次连接上传的素材';
  $('formats').textContent = ready && !canUpload ? '请连接支持原片校验和保留的 VPS 管理服务。' :
    'MP4、MOV、MKV、WebM、AVI 等 · 原片逐字节校验并保留 · 最多 16 GiB';
  $('originals-panel').hidden = !canUpload;
  $('rehearse').disabled = busy || !managedReady;
  for (const id of ['deploy-now','inspect','skip-plan']) $(id).disabled = busy;
  for (const item of document.querySelectorAll('[data-mode], #account-form button')) item.disabled = busy;
  $('gate').hidden = ['home','settings','logs'].includes(page) || ready;
  $('gate-text').textContent = connected ? '登录 StreamGo 后台后即可同步数据。' : '先在仪表盘连接已部署的 VPS，再登录后台。';
  $('gate-action').textContent = connected ? '去登录' : '去连接';
  $('server-state').textContent = connected ? vpsName() + (ready ? '' : ' · 等待后台登录') : '尚未连接 VPS。';
  $('pick-video').disabled = uploading || busy || !canUpload;
  $('upload-video').disabled = uploading || busy || !canUpload || !selected;
  $('upload-video').textContent = uploading ? '上传处理中…' : '开始上传';
  $('selected-file').textContent = selected ? selected.name + ' · ' + (selected.size / 1048576).toFixed(2) + ' MB' : '选择本机视频文件';
  $('task-fields').disabled = !workspace || !usable;
  const selectingClips = Boolean(workspace?.mediaManagement);
  $('add-clip').hidden = $('sequence').hidden = !selectingClips;
  $('add-clip').disabled = !canUpload || busy || !$('asset').value;
  $('asset').required = !selectingClips || !selectedClips.length;
  const needsServerUpdate = workspace?.managed && !workspace.adaptiveWorker;
  $('create-task').disabled = busy || !usable || !uploads.length || !workspace?.targets.length || Boolean(needsServerUpdate);
  $('task-create-hint').textContent = needsServerUpdate ? '请在推流空闲时升级 VPS 服务。' : workspace?.adaptiveTasks ?
    'VPS 按目标准备推流副本，全部就绪后可手动启动。' : '创建后需手动启动推流。';
  $('platform-field').hidden = !workspace?.adaptiveTasks;
  $('target-fields').disabled = !workspace?.admin;
  $('create-target').disabled = busy || !workspace?.admin;
  $('permission').textContent = workspace && !workspace.admin ? '当前账号仅可查看目标，请用管理员账号添加。' : '由后台管理员添加，流密钥保存在 VPS 上。';
  for (const button of document.querySelectorAll('[data-sync], [data-control], [data-media-delete]')) {
    button.disabled = busy || !ready || button.dataset.blocked === 'true' || (button.dataset.control === 'start' && !usable);
  }
  $('connection-panel').hidden = mode !== 'connect';
  $('vps-recommendation').hidden = service !== 'new';
  $('open-vps-recommendations').disabled = busy;
  $('trust-panel').hidden = mode !== 'trust';
  $('login-panel').hidden = mode !== 'login';
  $('dashboard').hidden = mode !== 'dashboard' && !(mode === 'connect' && lastSnapshot);
  const warning = workspace?.managed && (!workspace.online || workspace.tasks.some(t => t.outputs.some(o =>
    ['error','retry','offline','stalled','hold'].includes(o.state))));
  const connectionStatus = warning ? '运行异常' : ready ? '后台已登录' : 'SSH 已连接';
  $('connection').textContent = connected ? vpsName() + ' · ' + connectionStatus : '未连接';
  $('connection').classList.toggle('warning', Boolean(warning));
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
  $('reset-local-data').disabled = busy || uploading || updateBusy;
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
    activity('');
    render();
  }
}

async function result(reply) {
  const response = await reply;
  if (!response.ok) throw new Error(response.message);
  return response.result;
}

async function changeConnection(response) {
  navigate('home');
  if (response.challenge && ['untrusted', 'changed'].includes(response.kind)) {
    const changed = response.kind === 'changed';
    challenge = response.challenge;
    $('trust-heading').textContent = changed ? 'VPS 主机指纹已变化' : '首次连接这台 VPS';
    $('trust-host').textContent = response.host + ' · SSH 端口 ' + response.port;
    $('previous-host-key').hidden = $('verify-host-key').hidden = !changed;
    $('previous-fingerprint').textContent = response.expected || '';
    $('fingerprint').textContent = response.fingerprint;
    const verified = $('verified-fingerprint');
    verified.value = '';
    verified.disabled = !changed;
    verified.required = changed;
    $('trust').textContent = changed ? '更新指纹并连接' : '确认指纹并连接';
    mode = 'trust';
    return;
  }
  if (response.kind === 'changed') {
    mode = 'connect';
    throw new Error('核验期间收到另一枚主机指纹。请重新连接，并在服务商控制台核实。');
  }
  lastSnapshot = null;
  connectionGeneration++;
  connected = true;
  activeVps = response.vpsId || '';
  totp = false;
  if (service === 'new' || (service === 'managed' && response.replacedHost)) await inspect();
  else loginScreen();
}

function showSnapshot(data) {
  const labels = data.workspace?.managed ? ['素材总数','发送中','推流目标','需关注'] : ['直播源','正在直播的源','直播源转推','视频任务运行中'];
  document.querySelectorAll('.metric span').forEach((label,i) => {label.textContent = labels[i];});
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
  $('overview').hidden = !data.workspace?.managed;
  if (data.workspace?.managed) showManaged(data);
  updateLists();
}

async function refresh() {
  const generation = connectionGeneration;
  let data;
  try {
    data = await result(api.snapshot(filters()));
  } catch (error) {
    if (generation !== connectionGeneration) return;
    if (lastSnapshot) {
      $('sync-time').textContent = '同步失败 · 以下为历史记录 · ' + new Date(lastSnapshot.syncedAt).toLocaleTimeString('zh-CN');
      if (lastSnapshot.workspace?.managed) {
        lastSnapshot.workspace.online = false;
        for (const t of lastSnapshot.workspace.tasks) for (const o of t.outputs) {
          if (['running','starting','retry','queued','stopping'].includes(o.state)) o.state = 'offline';
        }
        showManaged(lastSnapshot);
        updateLists();
      }
    }
    throw error;
  }
  if (generation !== connectionGeneration) return;
  if (data.kind === 'disconnected') return disconnected();
  if (data.kind === 'login-required') {
    return expired();
  }
  lastSnapshot = data;
  mode = 'dashboard';
  showSnapshot(data);
}

function disconnected(keepSnapshot = true) {
  connected = false;
  activeVps = '';
  connectionGeneration++;
  challenge = null;
  totp = false;
  mode = 'connect';
  if (!keepSnapshot) lastSnapshot = null;
  clearSession();
  $('key-name').textContent = '未选择';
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
$('open-vps-recommendations').onclick = () => run(() => result(api.openVpsRecommendations()));
connectionForm.addEventListener('submit', event => {
  event.preventDefault();
  const input = Object.fromEntries(new FormData(connectionForm));
  connectionForm.elements.password.value = '';
  connectionForm.elements.passphrase.value = '';
  run(async () => changeConnection(await result(api.connect(input))));
});
$('trust-form').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    const verified = $('verified-fingerprint');
    const verifiedFingerprint = verified.disabled ? undefined : verified.value.trim();
    if (!verified.disabled && verifiedFingerprint !== $('fingerprint').textContent) {
      throw new Error('填写的指纹与本次收到的指纹不匹配，请重新核对服务商控制台。');
    }
    try {
      await changeConnection(await result(api.trust({ challenge, verifiedFingerprint })));
    } catch (error) {
      if (!connected) mode = 'connect';
      throw error;
    } finally {
      challenge = null;
      verified.value = '';
    }
  });
});
$('cancel-trust').addEventListener('click', () => run(async () => {
  await result(api.cancelTrust());
  challenge = null;
  $('verified-fingerprint').value = '';
  mode = 'connect';
}));
$('managed-code').ontoggle = () => {
  const field = loginForm.elements.code;
  field.disabled = !managed() || !$('managed-code').open;
  if (field.disabled) field.value = '';
};
loginForm.elements.remember.onchange = render;
$('check-health').onclick = () => run(async () => {
  activity('正在通过 SSH 检测管理服务，未提交后台密码…');
  const status = await result(api.health());
  if (status.kind === 'disconnected') return disconnected();
  $('login-hint').textContent = '管理端口 ' + status.port + ' 已连通，' +
    (status.online ? '执行服务在线。' : '执行服务心跳异常。') + '可以输入后台密码登录。';
});
loginForm.addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  const input = Object.fromEntries(new FormData(loginForm));
  input.managed = managed();
  loginForm.elements.code.value = '';
  loginForm.elements.password.value = '';
  loginForm.elements.totp.value = '';
  run(async () => {
    const generation = connectionGeneration;
    activity(managed() ? '正在检查管理服务并登录，请勿重复提交…' : '正在登录后台…');
    const response = await result(api.login(input));
    if (generation !== connectionGeneration) return;
    if (response.kind === 'disconnected') return disconnected();
    totp = response.kind === 'totp';
    if (!totp) {
      mode = 'dashboard';
      await refresh();
      if (response.remembered !== undefined) await refreshSavedVps();
      if (response.notice) message(response.notice);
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
api.onClosed(detail => {
  disconnected();
  message(`${detail || 'SSH 连接已断开'}。可以重新连接 VPS。`);
});
function refreshInterval() {
  clearInterval(syncTimer);
  const seconds = Number($('interval').value);
  if (seconds) syncTimer = setInterval(() => {
    if (connected && mode === 'dashboard' && !busy && !$('confirm-control').open) run(refresh);
  }, seconds * 1000);
}

function clearSession() {
  rendered.clear();
  if (uploading) uploadStatus('error', '上传连接已结束。重新连接后请先查看「已校验原片」，再决定是否重新上传。');
  uploading = false;
  $('progress').hidden = true;
  clearAccount();
  editTarget();
  cursor = '';
  plan = null;
  $('install-form').reset();
  $('choices').replaceChildren();
  $('log-job').replaceChildren(new Option('全部任务',''));
  $('level').value = '';
  $('install-form').hidden = true;
  $('period').value = '0';
  selected = null;
  uploads = [];
  selectedClips = [];
  $('media-change').hidden = true;
  $('task-form').reset();
  $('target-form').reset();
  loginForm.reset();
  $('managed-code').open = false;
  loginForm.elements.code.disabled = true;
  $('confirm-control').close('cancel');
  updateLists();
}

function expired() {
  mode = 'login';
  totp = false;
  lastSnapshot = null;
  clearSession();
  loginScreen();
  message('后台登录已失效，请返回仪表盘重新登录。');
}

function vpsName() {
  return savedVps.find(vps => vps.id === activeVps)?.name || connectionForm.elements.host.value;
}

function renderVps() {
  const picker = $('vps-select');
  if (!unchanged('vps-picker', [savedVps, activeVps])) {
    const recent = picker.value;
    picker.replaceChildren(new Option('选择已保存的 VPS', ''), ...savedVps.map(vps => {
      const host = vps.host.includes(':') ? '[' + vps.host + ']' : vps.host;
      const address = host + ':' + vps.panelPort;
      return new Option(vps.name === vps.host ? address : vps.name + ' · ' + address, vps.id);
    }));
    picker.value = savedVps.some(vps => vps.id === activeVps) ? activeVps :
      savedVps.some(vps => vps.id === recent) ? recent : '';
  }
  $('vps-panel').hidden = !savedVps.length && !connected;
  picker.hidden = $('vps-switch').hidden = !savedVps.length;
  $('vps-new').hidden = !connected;
  $('vps-current').textContent = connected ? '当前：' + vpsName() : '当前未连接';
  picker.disabled = busy || uploading;
  $('vps-switch').textContent = connected ? '切换 VPS' : '连接 VPS';
  $('vps-switch').disabled = picker.disabled || !picker.value || picker.value === activeVps;
  $('vps-new').disabled = busy || uploading;
  list('saved-vps-list', savedVps, '在新版后台登录时，可保存这台 VPS。', vps => {
    const remove = element('button', '移除登录');
    remove.onclick = () => confirmAction('移除此 VPS 的登录？', '将移除「' + vps.name + '」在本机的登录记录。', '移除登录', true, async () => {
      await result(api.forgetLogin(vps.id));
      if (vps.id === activeVps) loginForm.elements.remember.checked = false;
      await refreshSavedVps();
    });
    return [element('strong', vps.name), element('span', vps.host + ' · 管理端口 ' + vps.panelPort, 'muted'), remove];
  });
  for (const button of $('saved-vps-list').querySelectorAll('button')) button.disabled = busy;
}

async function refreshSavedVps() {
  try { savedVps = await result(api.savedVps()); }
  catch (error) { message(error.message); }
  render();
}

async function restoreLogin(id) {
  activity(id ? '正在连接所选 VPS…' : '正在检查此设备保存的登录…');
  const restored = await result(api.restoreLogin(id));
  if (restored.kind === 'none') return;
  if (restored.kind === 'connected' || restored.switched) disconnected(false);
  if (restored.settings && !connected) {
    setService('managed');
    connectionForm.reset();
    for (const [key, value] of Object.entries(restored.settings)) connectionForm.elements[key].value = value;
    render();
  }
  if (restored.kind !== 'connected') {
    message(restored.message + (connected ? ' 当前仍连接 ' + vpsName() + '。' : ''));
    return;
  }
  await changeConnection(restored);
  if (restored.snapshot?.kind === 'snapshot') {
    lastSnapshot = restored.snapshot;
    mode = 'dashboard';
    showSnapshot(lastSnapshot);
  } else if (restored.message) {
    $('login-hint').textContent = restored.message;
  }
}

$('vps-select').onchange = render;
$('vps-switch').onclick = () => run(() => restoreLogin($('vps-select').value));
$('reset-local-data').onclick = () => confirmAction('重置本机数据？',
  '这将断开 SSH，并清除所有已保存的 VPS 登录、主机指纹、桌面偏好和本机日志。VPS 上的素材和任务会保留，正在推流的任务会继续运行。',
  '清除本机数据', true, async () => {
    const reset = await result(api.resetLocalData());
    if (reset.complete) return;
    disconnected(false);
    connectionForm.reset();
    setService('new');
    await refreshSavedVps();
    throw new Error('部分本机数据无法清除。请关闭其他正在使用这些文件的程序，再尝试重置。');
  });
$('vps-new').onclick = () => run(async () => {
  await result(api.disconnect());
  disconnected(false);
  connectionForm.reset();
  setService('new');
  connectionForm.elements.host.focus();
});

function element(tag, text, className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function unchanged(id, items) {
  const key = JSON.stringify(items);
  if (rendered.get(id) === key) return true;
  rendered.set(id,key);
  return false;
}

function list(id, items, empty, row) {
  if (id !== 'streams' && unchanged(id,[items,empty,service])) return;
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
  if (unchanged(id, items)) return;
  const select = $(id);
  const previous = select.value;
  const choices = items.map(item => new Option(item.name + (id === 'target' ? '  #' + item.id : ''), item.id));
  select.replaceChildren(new Option(items.length ? '请选择' : empty, ''), ...choices);
  if (items.some(item => item.id === previous)) select.value = previous;
}

const legacyPlatformOptions = [...$('target-platform').options].slice(1);

function updatePlatformChoices(choices) {
  if (unchanged('platform-choices', choices)) return;
  const select = $('target-platform');
  const previous = select.value;
  const items = choices ? choices.map(item => new Option(item.name, item.id)) : legacyPlatformOptions;
  select.replaceChildren(new Option('根据推流地址自动识别', ''), ...items);
  if (items.some(item => item.value === previous)) select.value = previous;
}

function updateLogs() {
  const live = connected && mode === 'dashboard';
  const events = lastSnapshot?.events;
  const status = $('server-log-status');
  status.hidden = live || !events;
  status.textContent = '以下是本次打开软件后最后同步的后台事件。重新连接后可刷新。';
  const level = $('level').value;
  const visible = events?.filter(entry => !level || entry.level.toLowerCase() === level);
  const labels = { success: '成功', info: '信息', warning: '警告', error: '错误' };
  const empty = events ? '暂无符合条件的事件' : live ? '暂时无法读取日志' : '登录后同步后台事件';
  list('log-list', visible, empty, entry => {
    const [action, ...details] = entry.action.split('\n');
    const title = [entry.job && '任务 #' + entry.job, action, entry.run].filter(Boolean).join(' · ');
    const summary = details.length ? element('details') : element('strong', title);
    if (details.length) {
      summary.append(element('summary', title), element('pre', details.join('\n'), 'log-diagnostics'));
    }
    return [element('time', entry.time), element('span', labels[entry.level] || entry.level,'badge'), summary];
  });
}

let clientLogRead = 0;
async function readClientLogs() {
  const request = ++clientLogRead;
  try {
    const { events, unsaved } = await result(api.clientLogs());
    if (request !== clientLogRead) return;
    const issues = $('client-log-level').value === 'issues';
    const visible = issues ? events.filter(entry => ['warning','error'].includes(entry.level)) : events;
    const labels = { success:'成功', info:'信息', warning:'警告', error:'错误' };
    $('client-log-status').textContent = unsaved ? '本机日志文件暂时无法读写，本次记录仍可查看。' :
      '记录保存在本机，断开 VPS 后也可以查看。';
    list('client-log-list', visible, '暂无符合条件的本机记录', entry => {
      const time = element('time', new Date(entry.time).toLocaleString('zh-CN', { hour12:false }));
      time.dateTime = entry.time;
      const badge = element('span', labels[entry.level] || '信息',
        ['warning','error'].includes(entry.level) ? 'badge warning' : 'badge');
      const summary = element('div', '', 'client-log-summary');
      summary.append(element('strong', entry.action));
      if (entry.detail) summary.append(element('small', entry.detail));
      return [time, badge, summary];
    });
  } catch {
    if (request === clientLogRead) $('client-log-status').textContent = '暂时无法读取本机记录。';
  }
}

$('client-log-level').onchange = readClientLogs;
api.onClientLogChanged(() => { if (page === 'logs') void readClientLogs(); });

function updateLists() {
  const ready = connected && mode === 'dashboard';
  const workspace = ready && lastSnapshot?.workspace;
  const hint = ready ? '无法读取视频任务和目标，请检查后台版本并刷新。' : '登录后同步服务器数据';
  updatePlatformChoices(workspace?.platformChoices);
  if (workspace?.managed) {
    uploads = workspace.assets;
    updateChoices(workspace);
  }
  options('asset', uploads, '请先上传素材');
  selectedClips = selectedClips.filter(id => uploads.some(asset => asset.id === id));
  renderClipOrder();
  options('target', workspace?.targets || [], '请先添加推流目标');
  list('uploads', uploads, '尚未上传视频', item => {
    const button = element('button','创建任务');
    button.onclick = () => { selectedClips = []; renderClipOrder(); $('asset').value = item.id; navigate('tasks'); };
    const refs = item.usedBy?.map(task => '#' + task.id + ' ' + task.name).join('、');
    return [element('strong',item.name),...(item.digest ? [element('span',(item.size/1048576).toFixed(2)+' MiB · SHA-256 '+item.digest.slice(0,12),'muted')] : []),button,
      ...(mediaManagement() ? [mediaDeleteButton(item, 'asset', refs)] : [])];
  });
  list('originals', workspace?.originals, '暂无已校验原片', item => {
    const asset = workspace.assets.find(asset => asset.id === item.assetId);
    const state = !asset ? '素材库未登记' : workspace.adaptiveTasks ? '可创建平台适配任务' :
      asset.digest === item.digest ? '可直接推流' : '推流副本已就绪';
    return [element('strong', item.name), element('span', state, 'badge'),
      element('span', (item.size/1048576).toFixed(2) + ' MiB · SHA-256 ' + item.digest, 'muted'),
      ...(mediaManagement() ? [mediaDeleteButton(item, 'original')] : [])];
  });
  list('targets', workspace?.targets, workspace ? '暂无推流目标' : hint, target => [
    element('span','#' + target.id,'badge'),element('strong', target.name),
    ...(target.profile && !target.internal ? [element('span', target.profile, 'muted')] : []),
    ...(workspace.managed ? [targetButton(target)] : [])
  ]);
  list('tasks', workspace?.tasks, workspace ? '暂无视频推流任务' : hint, task => {
    const command = (workspace.managed ? task.active : task.status === '推流中') ? 'stop' : 'start';
    const button = element('button', command === 'start' ? '启动推流' : '停止推流');
    button.dataset.control = command;
    if (command === 'start' && (task.canStart === false || (task.playlist && task.playlist.state !== 'ready'))) {
      button.dataset.blocked = 'true';
    }
    button.onclick = () => confirmTaskAction(task, command, button.textContent,
      '目标「' + task.target + '」。' + (command === 'start' ? '确认后将向以上目标发送视频。' +
        (task.recover ? '异常或服务重启后将自动从头重播。' : '') : '确认后将停止所有输出并取消重试。'));
    if (workspace.managed) {
      const actions = [button];
      if (task.outputs.some(output => output.preparation?.state === 'failed')) {
        const retry = element('button', '重试准备');
        retry.dataset.control = 'prepare';
        retry.onclick = () => run(() => operate(api.control({ id:task.id, command:'prepare', revision:task.revision })));
        actions.push(retry);
      }
      if (task.canDelete) {
        const remove = element('button', '删除任务', 'danger');
        remove.dataset.control = 'delete';
        remove.onclick = () => confirmTaskAction(task, 'delete', '删除任务', '将从直播任务列表移除。素材、推流目标和历史日志仍可使用。');
        actions.push(remove);
      }
      const playlist = task.playlist ? [element('p', task.playlist.state === 'preparing' ? 'VPS 正在准备片单' :
        task.playlist.state === 'failed' ? task.playlist.message : '片单已就绪', 'playlist-details muted'),
        element('p', task.playlist.names.map((name,index) => `${index+1}. ${name}`).join(' → '), 'playlist-details muted')] :
        task.playlistNames?.length ? [element('p', task.playlistNames.join(' → '), 'playlist-details muted')] : [];
      return [element('strong','#'+task.id+'  '+task.name),element('span', task.loop ? (task.recover ? '循环 · 自动恢复' : '循环 · 手动恢复') : '播放一次','badge'),...actions,...playlist,outputList(task.outputs)];
    }
    return [element('strong', '#' + task.id + '  ' + task.name), element('span', task.target), element('span',task.status,'badge'),button];
  });
  updateLogs();
}

function confirmTaskAction(task, command, title, description) {
  confirmAction('确认' + title + '？', '任务 #' + task.id + '「' + task.name + '」。' + description,
    command === 'delete' ? '删除任务' : '确认', command === 'delete',
    () => operate(api.control({ id: task.id, command, revision:task.revision })));
}

function mediaDeleteButton(item, kind, references) {
  const isOriginal = kind === 'original';
  if (references) return element('span', '任务引用 · ' + references, 'muted');
  const label = isOriginal ? '删除原片' : '删除推流素材';
  const shared = isOriginal ? item.keepsAsset : item.keepsOriginal;
  const size = (item.size/1048576).toFixed(2) + ' MiB';
  const effect = shared ? (isOriginal ? '同一文件还用于推流，删除原片登记后推流素材仍可使用。' :
    '同一文件已保留为原片，删除推流素材后仍可在已校验原片中找到。') : '从 VPS 删除文件，预计释放 ' + size + '。';
  const button = element('button', label, 'danger');
  button.dataset.mediaDelete = kind;
  button.onclick = () => confirmAction('确认' + label + '？', '「' + item.name + '」。' + effect, label, true, async () => {
    $('media-change').hidden = true;
    await operate(api.deleteMedia({kind, digest:item.digest}), response => {
      const notice = $('media-change');
      notice.textContent = response.cleanupPending ? '已从列表移除，VPS 稍后清理存盘文件。' : '已删除「' + item.name + '」。';
      notice.hidden = false;
    });
  });
  return button;
}

function confirmAction(title, description, label, destructive, operation) {
  const dialog = $('confirm-control');
  const confirm = dialog.querySelector('[value=ok]');
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = description;
  confirm.textContent = label;
  confirm.className = destructive ? 'danger' : 'primary';
  dialog.returnValue = 'cancel';
  dialog.onclose = () => {
    if (dialog.returnValue === 'ok') run(operation);
  };
  dialog.showModal();
}

function renderClipOrder() {
  if (unchanged('selected-clips', [selectedClips, uploads.map(({id,name}) => [id,name])])) return;
  const names = new Map(uploads.map(({id,name}) => [id,name]));
  const order = $('selected-clips');
  order.replaceChildren();
  for (const [index,id] of selectedClips.entries()) {
    const item = element('li', names.get(id));
    const actions = element('span', '', 'actions');
    const up = element('button', '上移');
    const down = element('button', '下移');
    const remove = element('button', '移除');
    for (const control of [up,down,remove]) {
      control.type = 'button';
      control.setAttribute('aria-label', control.textContent + '第 ' + (index+1) + ' 段 ' + names.get(id));
    }
    up.disabled = index === 0;
    down.disabled = index === selectedClips.length-1;
    up.onclick = () => moveClip(index, -1);
    down.onclick = () => moveClip(index, 1);
    remove.onclick = () => { selectedClips.splice(index,1); renderClipOrder(); render(); };
    actions.append(up,down,remove);
    item.append(actions);
    order.append(item);
  }
}

function moveClip(index, direction) {
  const next = index + direction;
  [selectedClips[index],selectedClips[next]] = [selectedClips[next],selectedClips[index]];
  renderClipOrder();
  $('selected-clips').children[next].querySelector(direction < 0 ? 'button:first-child' : 'button:nth-child(2)').focus();
}

$('asset').onchange = render;
$('add-clip').onclick = () => {
  const asset = $('asset');
  if (!asset.value) return;
  selectedClips.push(asset.value);
  asset.value = '';
  renderClipOrder();
  render();
  asset.focus();
};

async function operate(reply, onSuccess) {
  const generation = connectionGeneration;
  const data = await result(reply);
  if (!data || generation !== connectionGeneration) return;
  if (data.kind === 'login-required') return expired();
  if (data.kind === 'disconnected') return disconnected();
  await onSuccess?.(data);
  if (data.kind === 'ok') await refresh();
}

$('level').onchange = () => managed() ? filterLogs() : updateLogs();
for (const button of document.querySelectorAll('[data-sync]')) button.onclick = () => run(refresh);
function uploadStatus(state, text) {
  const failed = state === 'error';
  const status = $('upload-state');
  const alert = $('upload-error');
  status.dataset.state = state;
  status.textContent = failed ? '' : text;
  status.hidden = failed || !text;
  alert.textContent = failed ? text : '';
  alert.hidden = !failed;
  $('view-upload-log').hidden = !failed;
}

$('pick-video').onclick = () => run(() => operate(api.pickVideo(), file => {
  selected = file;
  uploadStatus('', '');
}));
api.onProgress(percent => {
  if (!uploading) return;
  if (percent === 'processing') {
    $('progress').removeAttribute('value');
    $('progress').setAttribute('aria-label', '服务器转码中');
    uploadStatus('active', '原片已校验并保留，VPS 正在生成推流副本…');
    return;
  }
  $('progress').value = percent;
  uploadStatus('active', percent === 100 ? '传输完成，VPS 正在核对原片的 SHA-256…' : '已传输 ' + percent + '%');
});
$('upload-video').onclick = async () => {
  if (uploading || busy || !selected) return;
  const generation = connectionGeneration;
  uploading = true;
  render();
  message();
  uploadStatus('active', '正在准备视频并计算校验值…');
  $('progress').hidden = false;
  $('progress').setAttribute('aria-label', '上传进度');
  $('progress').value = 0;
  try {
    const item = await result(api.upload());
    if (generation !== connectionGeneration || mode !== 'dashboard') return;
    if (item.kind === 'login-required') return expired();
    if (item.kind === 'disconnected') return disconnected();
    selected = null;
    if (item.kind === 'uploaded') uploadStatus('success', '原片已校验并保留，可创建推流任务 · ' + item.name);
    else uploadStatus('error', '原片已校验并保留。推流素材未就绪。' + item.message);
    while (busy && generation === connectionGeneration) await new Promise(resolve => setTimeout(resolve,100));
    if (generation !== connectionGeneration || mode !== 'dashboard') return;
    await run(async () => {
      await refresh();
      updateLists();
      if (item.kind === 'uploaded') $('asset').value = item.id;
    });
  } catch (error) {
    if (generation === connectionGeneration) {
      uploadStatus('error', '上传失败。' + (error.message || '请重试。'));
    }
  } finally {
    if (generation === connectionGeneration) {
      uploading = false;
      $('progress').hidden = true;
      render();
    }
  }
};
for (const type of ['target', 'task']) {
  const form = $(type + '-form');
  form.onsubmit = event => {
    event.preventDefault();
    run(async () => {
      const input = Object.fromEntries(new FormData(form));
      if (managed() && type === 'task') {
        input.targets = new FormData(form).getAll('targets');
        if (!input.targets.length || input.targets.length > 4) throw new Error('请选择 1 至 4 个推流目标。');
        if (mediaManagement() && selectedClips.length) {
          if (input.asset) throw new Error('请将当前选中的素材添加到播放顺序，或清空当前选择。');
          input.assets = [...selectedClips];
        }
      }
      if (type === 'target') form.elements.key.value = '';
      await operate(type === 'target' ? api.addTarget(input) : api.addTask(input), () => {
        if (type === 'target') editTarget();
        else { form.reset(); selectedClips = []; renderClipOrder(); }
      });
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

async function readClosePreference() {
  try { $('close-preference').value = await result(api.closePreference()); }
  catch { $('saved').textContent = '无法读取关闭窗口设置。'; }
}

$('close-preference').onchange = async event => {
  const field = event.target;
  field.disabled = true;
  try {
    field.value = await result(api.closePreference(field.value));
    $('saved').textContent = '已保存关闭窗口设置。';
  } catch {
    await readClosePreference();
    $('saved').textContent = '无法保存关闭窗口设置。';
  } finally {
    field.disabled = false;
  }
};

const closeOptions = $('close-options');
api.onCloseOptions(options => {
  closeRequest = options.id;
  closeOptions.returnValue = 'cancel';
  $('close-work').textContent = options.work;
  $('close-work').hidden = !options.work;
  $('close-background-text').textContent = options.minimizes ?
    '保留登录和连接，从任务栏恢复窗口' : '保留登录和连接，从系统托盘恢复窗口';
  $('close-remember').checked = false;
  if (!closeOptions.open) closeOptions.showModal();
});
async function chooseClose(action) {
  if (!closeRequest) return;
  const id = closeRequest;
  const remember = $('close-remember').checked;
  closeRequest = null;
  try {
    await result(api.chooseClose({ id, action, remember }));
    if (remember && action !== 'cancel') $('close-preference').value = action;
  } catch {
    message('无法完成关闭操作，请再试一次。');
  } finally {
    closeOptions.close();
  }
}
closeOptions.querySelector('form').addEventListener('submit', event => {
  event.preventDefault();
  void chooseClose(event.submitter?.value || 'cancel');
});
closeOptions.addEventListener('cancel', event => {
  event.preventDefault();
  void chooseClose('cancel');
});

async function checkUpdate() {
  if (checkingUpdate || updateBusy) return;
  checkingUpdate = true;
  checkUpdateButton.disabled = true;
  checkUpdateButton.textContent = '检查中…';
  updateButton.disabled = true;
  updateStatus.textContent = '正在检查更新…';
  let info;
  try {
    info = await result(api.checkUpdate());
  } catch {
    info = { status: 'unavailable', message: '暂时无法检查更新，请稍后重试。' };
  }
  const available = info.status === 'available';
  const ready = Boolean(readyUpdateTag && (info.tag === readyUpdateTag || info.status === 'unavailable'));
  releaseTag = ready ? readyUpdateTag : info.tag;
  if (info.status === 'unavailable') {
    updateStatus.textContent = ready ? info.message + ' 已下载的 ' + readyUpdateTag + ' 可以安装。' : info.message;
  } else if (ready) {
    updateStatus.textContent = releaseTag + ' 已下载并通过校验。';
  } else if (available) {
    updateStatus.textContent = info.canDownload ? '发现新版本 ' + info.tag + '。' :
      '发现 ' + info.tag + '，当前系统的安装包暂不可下载。';
  } else {
    updateStatus.textContent = 'v' + info.current === info.tag ? '当前已是最新版本。' :
      '当前没有可更新的版本。发布渠道最新为 ' + info.tag + '。';
  }
  const actionable = ready || info.canDownload;
  $('update-indicator').hidden = !actionable;
  document.querySelector('[data-page=settings]').setAttribute('aria-label', actionable ? '设置，发现新版本' : '设置');
  $('update-details').hidden = !available || !info.notes;
  $('update-notes').textContent = available ? info.notes : '';
  updateButton.hidden = !actionable;
  updateButton.textContent = ready ? '安装 ' + releaseTag : '下载 ' + releaseTag;
  if (!ready) updateTransfer.hidden = true;
  $('update-checked').textContent = '上次检查 ' + new Date().toLocaleTimeString('zh-CN');
  checkingUpdate = false;
  checkUpdateButton.disabled = false;
  checkUpdateButton.textContent = '检查更新';
  updateButton.disabled = false;
}

function showUpdateProgress(percent, received, total, speed) {
  updateProgress.style.setProperty('--download-angle', `${percent * 3.6}deg`);
  updateProgress.setAttribute('aria-valuenow', percent);
  $('update-percent').textContent = percent + '%';
  const mb = bytes => (bytes / 1024 ** 2).toFixed(1);
  const sizes = total ? `${mb(received)} / ${mb(total)} MiB` : '';
  const rate = percent < 100 && speed ? ` · ${Math.round(speed / 1024)} KiB/s` : '';
  $('update-bytes').textContent = sizes + rate;
}

api.onUpdateProgress(({ phase, percent, received, total, speed, delta }) => {
  if (!updateBusy) return;
  showUpdateProgress(percent, received, total, speed);
  if (phase === 'fallback') updateStatus.textContent = '差分更新无法应用，正在下载完整安装包…';
  else if (phase === 'retrying') updateStatus.textContent = '下载连接异常，正在自动重试…';
  else if (phase === 'rebuilding') updateStatus.textContent = '差分包已下载，正在合成并校验安装包…';
  else if (phase === 'verifying') updateStatus.textContent = delta ? '正在校验差分包…' : '下载完成，正在校验安装包…';
  else if (delta) updateStatus.textContent = '正在下载 ' + releaseTag + ' 的差分包…';
});

updateButton.onclick = async () => {
  if (updateBusy || checkingUpdate || !releaseTag) return;
  updateBusy = true;
  updateButton.disabled = true;
  checkUpdateButton.disabled = true;
  const installing = readyUpdateTag === releaseTag;
  try {
    if (installing) {
      updateStatus.textContent = '正在打开安装包…';
      const response = await result(api.installUpdate(releaseTag));
      if (response?.message) updateStatus.textContent = response.message;
      if (response?.retry) {
        readyUpdateTag = undefined;
        updateTransfer.hidden = true;
        updateButton.textContent = '重试下载 ' + releaseTag;
      }
      return;
    }
    showUpdateProgress(0);
    updateTransfer.hidden = false;
    updateStatus.textContent = '正在下载 ' + releaseTag + '…';
    await result(api.downloadUpdate(releaseTag));
    readyUpdateTag = releaseTag;
    updateStatus.textContent = releaseTag + ' 已下载并通过校验。';
    updateButton.textContent = '安装 ' + releaseTag;
  } catch (error) {
    updateStatus.textContent = error.message;
    if (!installing) {
      updateTransfer.hidden = true;
      updateButton.textContent = '重试下载 ' + releaseTag;
    }
  } finally {
    updateBusy = false;
    updateButton.disabled = false;
    checkUpdateButton.disabled = false;
  }
};

checkUpdateButton.onclick = checkUpdate;
$('open-update-releases').onclick = async () => {
  try { await result(api.openUpdateReleases()); }
  catch (error) { updateStatus.textContent = error.message; }
};
function activity(text) {
  $('activity').textContent = text;
  $('activity').hidden = !text;
}

function setService(next) {
  service = next;
  lastSnapshot = null;
  connectionForm.elements.panelPort.value = managed() ? '15301' : '15300';
  for (const item of document.querySelectorAll('[data-mode]')) item.setAttribute('aria-pressed', String(next === item.dataset.mode));
  $('intro').textContent = {
    new:'首次使用请以 root 连接。先只读检查系统和可用资源，确认计划后再部署。',
    managed:'连接已部署的服务，重新同步素材、输出与任务。',
    legacy:'兼容原版 v20261011-1。支持单目标任务，未提供自动恢复或跨会话素材库。'
  }[next];
  $('connect-now').textContent = next === 'new' ? '连接并检查' : '连接';
  message();
  render();
}

function loginScreen(hint) {
  mode = 'login';
  loginForm.elements.username.value = managed() ? 'sbadmin' : '';
  const profile = savedVps.find(vps => vps.id === activeVps);
  loginForm.elements.remember.checked = Boolean(profile);
  loginForm.elements.vpsName.value = profile?.name || '';
  $('login-hint').textContent = hint || '请输入这台服务器的后台账号与密码。';
  render();
}

async function inspect() {
  mode = 'plan';
  plan = null;
  $('install-form').reset();
  $('install-form').hidden = true;
  $('skip-plan').hidden = true;
  $('plan-status').textContent = '正在检查 Linux、Docker、可用内存、磁盘和端口…';
  render();
  const generation = connectionGeneration;
  try {
    const info = await result(api.deployment({action:'check'}));
    if (generation !== connectionGeneration || info.kind === 'disconnected') return disconnected();
    plan = info;
    const lines = [
      connectionForm.elements.host.value + ' · ' + info.system + ' · ' + info.cpus + ' 核',
      '可用内存 ' + info.memory + ' MiB · 可用磁盘 ' + (info.free/1024).toFixed(1) + ' GiB',
      info.install ? '需从官方软件源安装 Docker Engine、Compose 及相关组件。' : '复用 Docker ' + info.engine,
      (info.upgrade ? '升级管理服务以启用新版客户端功能，随后需重新登录。' :
        info.existing ? '检查并启动已有实例，保留账号和数据。' : '新建独立后台与推流服务。') + '目录 ' + info.path,
      '管理端口 127.0.0.1:' + info.port + ' · 容器随 Docker 启动 · 已授权的任务可能恢复',
      '镜像 ' + info.image
    ];
    $('plan-status').textContent = lines.join('\n');
    $('new-password').hidden = info.initialized;
    for (const field of $('new-password').querySelectorAll('input')) field.disabled = info.initialized;
    $('docker-confirm').hidden = !info.install;
    $('install-form').elements.docker.required = info.install;
    $('install-form').hidden = false;
    $('skip-plan').hidden = !info.initialized;
    $('deploy-now').textContent = info.upgrade ? '确认升级管理服务' : info.existing ? '确认检查并启动' : '确认部署';
  } catch (error) {
    $('plan-status').textContent = '检测未通过，可重新检查或返回连接页面。';
    throw error;
  }
}

function filters() {
  if (!managed() || page !== 'logs') return {};
  const hours = Number($('period').value);
  return {job:$('log-job').value, level:$('level').value, id:cursor,
          stamp: hours ? Math.floor(Date.now()/1000-hours*3600) : ''};
}

function filterLogs(older = false) {
  if (busy || mode !== 'dashboard') return;
  cursor = older ? lastSnapshot?.events.at(-1)?.id : '';
  run(refresh);
}

function updateChoices(workspace) {
  const jobNames = workspace.tasks.map(t => [t.id,t.name]);
  if (unchanged('choices',[workspace.targets,jobNames])) return;
  const chosen = new Set(new FormData($('task-form')).getAll('targets'));
  $('choices').replaceChildren();
  for (const item of workspace.targets) {
    const label = element('label','','check');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.name = 'targets';
    box.value = item.id;
    box.checked = chosen.has(item.id);
    label.append(box, item.profile && !item.internal ? item.name + ' · ' + item.profile : item.name);
    $('choices').append(label);
  }
  if (!workspace.targets.length) $('choices').textContent = '请先添加目标或在仪表盘准备双路试播。';
  const old = $('log-job').value;
  $('log-job').replaceChildren(new Option('全部任务',''), ...workspace.tasks.map(t=>new Option(t.name, t.id)));
  if (workspace.tasks.some(t => t.id === old)) $('log-job').value = old;
}

function outputList(outputs) {
  const wrap = element('div','','outputs');
  const names = {queued:'等待启动',starting:'正在连接',running:'发送中',retry:'等待重试',stopped:'已停止',
    done:'已播完',hold:'待确认',error:'失败',offline:'状态未知',stalled:'进度停滞',finishing:'正在收尾',stopping:'正在停止'};
  for (const out of outputs) {
    const row = element('div','','output');
    const state = connected ? out.state : 'offline';
    const progress = [out.run && '运行 ' + out.run, out.seconds + ' 秒',
      state === 'running' && out.kbps != null && out.kbps+' kbps',
      out.seen && '最近进度 '+new Date(out.seen*1000).toLocaleTimeString('zh-CN'),
      state === 'retry' && '第 '+out.attempts+' 次重试 '+new Date(out.due*1000).toLocaleTimeString('zh-CN'),
      out.reason].filter(Boolean).join(' · ');
    const evidence = state !== 'running' ? '' : out.received ? '已确认收流 '+new Date(out.received*1000).toLocaleTimeString('zh-CN') :
      out.internal ? '等待收流' : '请在平台核对收流';
    row.dataset.state = state;
    row.append(element('strong',out.name),element('span',names[state] || '未知','badge'),
      element('span',evidence,'muted'),element('small',progress));
    if (out.preparation) {
      const {label, state: preparation, reason} = out.preparation;
      const stages = { queued:'等待 VPS 空闲', preparing:'正在生成', ready:'已就绪', failed:'准备失败' };
      row.append(element('small', label + ' · ' + stages[preparation] + (reason ? ' · ' + reason : '')));
    }
    wrap.append(row);
  }
  return wrap;
}

function showManaged(data) {
  const info = data.workspace;
  const outputs = info.tasks.flatMap(task=>task.outputs);
  const issues = outputs.filter(o=>['error','retry','offline','stalled','hold'].includes(o.state));
  $('source-count').textContent = info.assets.length;
  $('live-count').textContent = connected && info.online ? outputs.filter(o=>o.state==='running').length : '—';
  $('relay-count').textContent = info.targets.length;
  $('video-count').textContent = issues.length;
  $('worker').textContent = !connected ? '离线快照' : info.online ? '执行服务在线' : '心跳异常';
  $('alert').hidden = connected && info.online && !issues.length;
  $('alert').textContent = !connected ? '连接已断开，以下为上次同步记录。' : !info.online ?
    '执行服务心跳中断，请检查 VPS。仍可提交停止指令。' : issues.length+' 路输出需关注，请检查下方原因与重试时间。';
  list('streams',info.tasks,'还没有任务。可先准备双路试播，验证服务器收流。',task=>[
    element('strong',task.name),element('span',task.recover ? '允许自动恢复' : '手动恢复','muted'),outputList(task.outputs)
  ]);
  $('mfa-state').textContent = (data.twoFactor ? '已启用二步验证。' : '未启用二步验证。') + '密码或二步验证变更后需重新登录。';
  $('disable').hidden = !data.twoFactor;
}

function editTarget(target) {
  const form = $('target-form');
  form.reset();
  form.elements.id.value = target?.id || '';
  $('target-heading').textContent = target ? '更新目标 · 重新填写地址与密钥' : '添加平台账号';
  $('create-target').textContent = target ? '保存更新' : '添加目标';
  $('cancel-edit').hidden = !target;
  if (target) {
    form.elements.name.value = target.name;
    form.elements.platform.value = target.platformOverride || '';
    form.elements.url.focus();
  }
}

function targetButton(target) {
  if (target.internal) return element('span','仅限试播','badge');
  const button = element('button','更新地址与密钥');
  button.onclick = () => editTarget(target);
  return button;
}

function clearAccount() {
  $('account-form').reset();
  $('seed').textContent = '';
  $('seed').hidden = $('new-code').hidden = $('bind').hidden = true;
}

for (const item of document.querySelectorAll('[data-mode]')) item.onclick = () => setService(item.dataset.mode);
$('task-form').elements.loop.onchange = render;
$('cancel-edit').onclick = () => editTarget();
$('log-job').onchange = $('period').onchange = $('latest').onclick = () => filterLogs();
$('older').onclick = () => filterLogs(true);
$('inspect').onclick = () => run(inspect);
$('skip-plan').onclick = () => { $('install-form').reset(); message(); loginScreen(); };
$('install-form').onsubmit = event => {
  event.preventDefault();
  const form = event.target.elements;
  run(async () => {
    if (!plan || form.password.value !== form.repeat.value) throw new Error('请确认两次输入的密码一致。');
    activity('正在部署并等待服务心跳。首次下载镜像可能需要数分钟，请保持连接。');
    const resultData = await result(api.deployment({action:'install',confirm:form.agree.checked,
      allowDocker:form.docker.checked,password:form.password.value}).finally(() => {
        $('install-form').reset();
        $('install-form').hidden = true;
        plan = null;
      }));
    if (resultData.kind === 'disconnected') return disconnected();
    if (resultData.ready) loginScreen('VPS 本机检查通过。请使用 sbadmin 和部署时设置的后台密码登录。可先点「检测连接」验证 SSH 转发。');
  });
};
$('rehearse').onclick = () => run(async () => {
  activity('正在准备测试素材与两个隔离目标…');
  await operate(api.rehearse());
  if (mode === 'dashboard') navigate('tasks');
});
$('account-form').onsubmit = event => {
  event.preventDefault();
  const action = event.submitter.value;
  run(async () => {
    const input = Object.fromEntries(new FormData(event.target));
    if (action==='password' && input.new.length<12) throw new Error('请填写至少 12 个字符的新密码。');
    if (action==='disable' && !window.confirm('确认关闭二步验证并退出所有会话？')) return;
    await operate(api.account({...input,action}), data => {
      if (data.kind==='bind' && page==='settings') {
        $('seed').hidden = $('new-code').hidden = $('bind').hidden = false;
        $('seed').textContent = '请在 5 分钟内将此密钥输入验证器，请勿分享或截图。 ' + data.seed;
      }
    });
    if (mode==='login') {navigate('home');message('账号设置已更新，请重新登录。');}
  });
};

setService('new');
navigate('home');
updateLists();
result(api.appVersion()).then(version => {
  $('app-version').textContent = 'v' + version;
  $('update-version').textContent = 'v' + version;
  $('app-version').hidden = $('update-version').hidden = false;
}).catch(() => {});
preferences(false).then(checkUpdate);
run(async () => {
  await refreshSavedVps();
  await restoreLogin();
});
setInterval(checkUpdate, 60 * 60 * 1000);
