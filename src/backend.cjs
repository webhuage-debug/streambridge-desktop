'use strict';

const http = require('node:http');

const TIMEOUT = 10000;
const BODY_LIMIT = 512 * 1024;

function requestThroughSsh(client, port, path, form, cookie) {
  const body = form ? new URLSearchParams(form).toString() : null;
  return new Promise((resolve, reject) => {
    let settled = false;
    let request;
    let agent;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      agent?.destroy();
      if (error) reject(error);
      else resolve(result);
    }
    const timer = setTimeout(() => {
      request?.destroy();
      finish(new Error('后台连接超时，请检查服务器上的管理端口。'));
    }, TIMEOUT);

    try {
      client.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (error, channel) => {
        if (settled) {
          channel?.destroy();
          return;
        }
        if (error) {
          finish(new Error('SSH 已连接，但无法访问服务器上的后台端口。'));
          return;
        }
        agent = new http.Agent({ keepAlive: false });
        agent.createConnection = () => channel;
        const headers = { Accept: 'application/json, text/html', 'Accept-Encoding': 'identity' };
        if (cookie) headers.Cookie = cookie;
        if (body !== null) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
          headers['Content-Length'] = Buffer.byteLength(body);
        }
        request = http.request({
          host: '127.0.0.1', port, path, method: body === null ? 'GET' : 'POST', headers, agent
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
          response.once('aborted', () => finish(new Error('后台连接提前关闭。')));
          response.once('error', () => finish(new Error('无法读取后台响应。')));
          response.once('end', () => finish(null, {
            status: response.statusCode,
            headers: response.headers,
            text: Buffer.concat(buffers).toString('utf8')
          }));
        });
        request.once('error', () => finish(new Error('无法读取后台响应，请检查远端服务。')));
        request.end(body);
      });
    } catch {
      finish(new Error('SSH 连接已断开。'));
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
  }

  async request(path, form) {
    const response = await requestThroughSsh(this.client, this.port, path, form, this.cookie);
    for (const header of response.headers['set-cookie'] ?? []) {
      const session = /^session=([A-Za-z0-9_.-]*)(?:;|$)/.exec(header);
      if (session) this.cookie = session[1] ? 'session=' + session[1] : '';
    }
    return response;
  }

  async login(form) {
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

  async snapshot() {
    if (!this.authorized) return { kind: 'login-required' };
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
        events = logs.slice(0, 8).map(entry => ({
          time: String(entry?.timestamp ?? '').slice(0, 32),
          level: String(entry?.level ?? '').slice(0, 16),
          action: String(entry?.action ?? '').slice(0, 48)
        }));
      }
    } catch { /* Recent events can be read again on the next refresh. */ }
    return {
      kind: 'snapshot', syncedAt: new Date().toISOString(),
      sourceCount: status.streamers.length,
      liveCount: status.streamers.filter(item => item?.is_live === true).length,
      relayCount: status.active_streams.length,
      resources, events
    };
  }
}

module.exports = { Backend };
