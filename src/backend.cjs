'use strict';

const http = require('node:http');
const { managedAction, managedSnapshot, decode } = require('./managed.cjs');
const { randomUUID } = require('node:crypto');
const { parseWorkspace, multipart, targetForm } = require('./workspace.cjs');

const FORWARD_TIMEOUT = 15000;
const RESPONSE_TIMEOUT = 20000;
const BODY_LIMIT = 512 * 1024;

function requestThroughSsh(client, port, path, form, cookie, token) {
  const upload = form?.stream ? form : null;
  const body = form && !upload ? new URLSearchParams(form).toString() : null;
  return new Promise((resolve, reject) => {
    let settled = false;
    let request;
    let agent;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      upload?.stream.destroy();
      agent?.destroy();
      if (error) reject(error);
      else resolve(result);
    }
    const health = path === '/health/live';
    const login = path === '/v1/login' || path === '/login';
    function timeout(message) {
      finish(Object.assign(new Error(message), { code: 'ETIMEDOUT' }));
      request?.destroy();
    }
    let timer = setTimeout(() => timeout(
      'SSH 转发到 VPS 本机端口 ' + port + ' 超时。请断开 SSH 后重新连接。' +
      (health || login ? '本次未提交后台密码。' : '')
    ), FORWARD_TIMEOUT);

    try {
      client.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (error, channel) => {
        if (settled) {
          channel?.destroy();
          return;
        }
        if (error) {
          finish(Object.assign(new Error('SSH 已连接，但无法转发到 VPS 的 127.0.0.1:' + port + '。请检查后台服务和 SSH 转发权限。'), { code: 'SSH_FORWARD' }));
          return;
        }
        clearTimeout(timer);
        const stage = health ? '后台健康检查超时，本次未提交后台密码。' :
          login ? '后台登录响应超时，登录结果未知。请先检测连接，避免连续重试。' :
          path.startsWith('/v1/snapshot') ? '后台数据同步超时，请稍后点击「同步数据」。' :
          upload ? '上传超时，请先核对服务器素材库。' : '后台响应超时，请先同步数据核对操作结果。';
        timer = setTimeout(() => timeout('管理端口 ' + port + ' 已连通。' + stage),
          upload ? 90000 : path === '/v1/rehearse' ? 40000 : RESPONSE_TIMEOUT);
        agent = new http.Agent({ keepAlive: false });
        agent.createConnection = () => channel;
        const headers = { Accept: 'application/json, text/html', 'Accept-Encoding': 'identity' };
        if (cookie) headers.Cookie = cookie;
        if (path.startsWith('/v1/')) {
          headers['X-StreamBridge'] = '3';
          if (token) headers.Authorization = token;
        }
        if (upload) {
          headers['Content-Type'] = 'multipart/form-data; boundary=' + upload.boundary;
          if (upload.digest) {
            headers['Content-Type'] = 'application/octet-stream';
            headers['X-SHA256'] = upload.digest;
            headers['X-Filename'] = upload.filename;
            if (upload.uploadId) headers['X-Upload-ID'] = upload.uploadId;
            if (upload.liveProfile) headers['X-Live-Profile'] = upload.liveProfile;
            if (upload.mediaImport) headers['X-Media-Import'] = '1';
          }
          headers['Content-Length'] = upload.length;
        } else if (body !== null) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
          headers['Content-Length'] = Buffer.byteLength(body);
        }
        request = http.request({
          host: '127.0.0.1', port, path, method: form ? 'POST' : 'GET', headers, agent
        }, response => {
          const buffers = [];
          let size = 0;
          response.on('data', chunk => {
            size += chunk.length;
            if (size > BODY_LIMIT) {
              finish(new Error('后台响应超过客户端可读取的大小。'));
              request.destroy();
            } else buffers.push(chunk);
          });
          response.once('aborted', () => finish(Object.assign(new Error('后台连接提前关闭。'), { code: 'HTTP_ABORTED' })));
          response.once('error', error => finish(Object.assign(new Error('无法读取后台响应。'), { code: error.code })));
          response.once('end', () => finish(null, {
            status: response.statusCode,
            headers: response.headers,
            text: Buffer.concat(buffers).toString('utf8')
          }));
        });
        request.once('error', error => finish(Object.assign(new Error('无法读取后台响应，请检查远端服务。'), { code: error.code })));
        if (upload) {
          upload.stream.once('error', error => {
            request.destroy();
            const code = error.code === 'UPLOAD_CHANGED' ? error.code : 'LOCAL_READ';
            finish(Object.assign(new Error('无法继续读取视频，请重新选择文件。'), { code }));
          });
          upload.stream.on('data', () => timer.refresh());
          upload.stream.pipe(request);
        } else request.end(body);
      });
    } catch {
      finish(Object.assign(new Error('SSH 连接已断开。'), { code: 'SSH_CLOSED' }));
    }
  });
}

function json(response) {
  if (response.status !== 200 || !response.headers['content-type']?.includes('application/json')) return null;
  try { return JSON.parse(response.text); }
  catch { return null; }
}

class Backend {
  constructor(client, port) {
    this.client = client;
    this.port = port;
    this.cookie = '';
    this.authorized = false;
    this.pendingTotp = false;
    this.uploads = new Map();
    this.workspace = null;
  }

  async request(path, form) {
    const response = await requestThroughSsh(this.client, this.port, path, form, this.cookie, this.token);
    for (const header of response.headers['set-cookie'] ?? []) {
      const session = /^session=([A-Za-z0-9_.-]*)(?:;|$)/.exec(header);
      if (session) this.cookie = session[1] ? 'session=' + session[1] : '';
    }
    return response;
  }

  async checkManagedHealth({ retry = true } = {}) {
    let response;
    try {
      response = await this.request('/health/live');
    } catch (error) {
      // Only the unauthenticated GET is safe to replay. Never retry a login.
      if (!retry || error.code !== 'ETIMEDOUT') throw error;
      response = await this.request('/health/live');
    }
    const health = json(response);
    if (health?.service !== 'streambridge' || health.version !== '0.3.0') {
      throw new Error('该端口未运行匹配的 v0.3.0 服务，请检查部署或切换为原版后台。');
    }
    return { kind: 'health', port: this.port, online: health.online === true };
  }

  async login(form) {
    this.uploads.clear();
    this.workspace = null;
    if (form.managed) {
      this.authorized = false;
      this.token = this.cookie = '';
      await this.checkManagedHealth();
      const data = decode(await this.request('/v1/login', {username:form.username,password:form.password,code:form.code}));
      if (!data.token) throw new Error('未收到有效的登录凭证。');
      this.token = data.token;
      this.instance = data.instance;
      this.authorized = true;
      return {kind:'logged-in'};
    }
    this.token = null;
    if (form.totp_code) {
      if (!this.pendingTotp) throw new Error('请先输入后台用户名和密码。');
    } else {
      this.cookie = '';
      this.pendingTotp = false;
    }
    this.authorized = false;
    const response = await this.request('/login', form);
    if (response.status === 429) throw new Error('后台暂时限制登录尝试，请稍后重试。');
    this.pendingTotp = response.status === 200 && /\bname=["']totp_code["']/.test(response.text);
    if (this.pendingTotp && !form.totp_code) return { kind: 'totp' };
    if (this.pendingTotp) throw new Error('验证码错误或已过期，请重试。');
    const status = json(await this.request('/api/status'));
    if (!Array.isArray(status?.streamers) || !Array.isArray(status.active_streams)) {
      throw new Error('后台登录未通过，请确认管理端口、账号和密码。');
    }
    this.authorized = true;
    return { kind: 'logged-in' };
  }

  async restoreSession(session) {
    if (!session?.token || !session.instance) return { kind: 'login-required' };
    this.token = session.token;
    this.instance = session.instance;
    try {
      const result = await managedSnapshot(this);
      if (result.kind === 'snapshot') {
        this.authorized = true;
        return result;
      }
      return { kind: 'login-required' };
    } finally {
      if (!this.authorized) this.token = this.instance = null;
    }
  }

  async operate(action, input, progress) {
    if (!this.authorized) return { kind: 'login-required' };
    if (this.token) return managedAction(this, action, input, progress);
    let response;
    let expected;
    if (action === 'upload') {
      response = await this.request('/video-push/upload', multipart(input, progress));
    } else if (action === 'add-target') {
      if (!this.workspace?.admin) throw new Error('请使用管理员账号添加目标。');
      response = await this.request('/targets/add', targetForm(input));
      expected = '/targets';
    } else if (action === 'add-task') {
      const file = this.uploads.get(input.asset);
      const name = input.name?.trim();
      if (!file || !name || name.length > 100 || !this.workspace?.targets.some(t => t.id === input.target)) {
        throw new Error('请填写任务名称并选择已上传的素材和有效目标。');
      }
      response = await this.request('/video-push/add', {
        name, source_type: 'file', file_path: file.path, push_target_id: input.target,
        loop: input.loop === 'on' ? 'on' : 'off'
      });
      expected = '/video-push';
    } else if (action === 'control') {
      const task = this.workspace?.tasks.find(t => t.id === input.id);
      if (!task || !['start','stop'].includes(input.command)) throw new Error('无法识别任务或操作。');
      response = await this.request('/video-push/' + task.id + '/' + input.command, {});
    } else throw new Error('未知操作。');
    if (response.status === 401 || response.headers.location?.startsWith('/login')) {
      this.authorized = false;
      return { kind: 'login-required' };
    }
    const data = json(response);
    if (expected ? response.status !== 302 || response.headers.location !== expected : data?.ok !== true) {
      throw new Error('后台未确认操作成功，请刷新列表并检查后台权限或服务状态。');
    }
    if (action === 'upload') {
      if (typeof data.filepath !== 'string' || !data.filepath) throw new Error('后台未返回素材位置。');
      const id = randomUUID();
      this.uploads.set(id, { name: input.name, path: data.filepath });
      return { kind: 'uploaded', id, name: input.name };
    }
    return { kind: 'ok' };
  }

  async snapshot(filter) {
    if (!this.authorized) return { kind: 'login-required' };
    if (this.token) return managedSnapshot(this, filter);
    const statusResponse = await this.request('/api/status');
    if (statusResponse.status === 302 || statusResponse.status === 401) {
      this.authorized = false;
      return { kind: 'login-required' };
    }
    const status = json(statusResponse);
    if (!Array.isArray(status?.streamers) || !Array.isArray(status.active_streams)) {
      throw new Error('后台状态接口响应异常。');
    }
    let resources = null;
    let events = null;
    try {
      const stats = json(await this.request('/api/server-stats'));
      if (stats?.ok === true) {
        resources = Object.fromEntries(['cpu', 'memory', 'disk', 'swap'].map(name => {
          const value = stats[name]?.percent;
          return [name, Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null];
        }));
      }
    } catch { /* The live-source response remains usable. */ }
    try {
      const logs = json(await this.request('/api/logs/recent'));
      if (Array.isArray(logs)) {
        events = logs.slice(0, 20).map(entry => ({
          time: String(entry?.timestamp ?? '').slice(0, 32),
          level: String(entry?.level ?? '').slice(0, 16),
          action: String(entry?.action ?? '').slice(0, 48)
        }));
      }
    } catch { /* Recent events can be read again on the next refresh. */ }
    this.workspace = null;
    try {
      const video = await this.request('/video-push');
      if (video.status === 302 && video.headers.location?.startsWith('/login')) {
        this.authorized = false;
        return { kind: 'login-required' };
      }
      if (video.status === 200) this.workspace = parseWorkspace(video.text);
    } catch { /* Older panels can still display the status API. */ }
    return {
      kind: 'snapshot', syncedAt: new Date().toISOString(),
      workspace: this.workspace,
      sourceCount: status.streamers.length,
      liveCount: status.streamers.filter(item => item?.is_live === true).length,
      relayCount: status.active_streams.length,
      resources, events
    };
  }
}

module.exports = { Backend };
