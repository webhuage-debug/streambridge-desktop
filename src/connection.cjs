'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { isIP } = require('node:net');
const { Client } = require('ssh2');
const { Backend } = require('./backend.cjs');
const { sshCloseCode } = require('./client-log.cjs');

function parseSettings(input) {
  const host = String(input?.host ?? '').trim().replace(/^\[([^\]]+)\]$/, '$1').toLowerCase();
  const port = Number(input?.port);
  const panelPort = Number(input?.panelPort);
  const username = String(input?.username ?? '').trim();
  if (!host || host.length > 253 || (!isIP(host) && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host))) {
    throw new Error('请输入有效的 VPS IP 或域名。');
  }
  if (![port, panelPort].every(value => Number.isInteger(value) && value > 0 && value <= 65535)) {
    throw new Error('SSH 端口和后台端口必须在 1 至 65535 之间。');
  }
  if (!username || username.length > 64 || /[\u0000-\u001f\u007f]/.test(username)) {
    throw new Error('请输入有效的 VPS 登录用户名。');
  }
  return { host, port, panelPort, username };
}

function fingerprint(key) {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

function dial(settings, credential, expected) {
  const client = new Client();
  return new Promise((resolve, reject) => {
    let observed;
    let ready = false;
    const timing = setTimeout(() => {
      if (!ready) {
        reject(new Error('SSH 连接超时，请检查服务器地址、端口和网络。'));
        client.destroy();
      }
    }, 17000);
    client.once('ready', () => {
      ready = true;
      clearTimeout(timing);
      resolve({ kind: 'ready', client });
    });
    client.once('close', () => {
      clearTimeout(timing);
      if (!ready) reject(new Error('SSH 握手提前结束。'));
    });
    client.on('error', error => {
      if (ready) return;
      clearTimeout(timing);
      if (observed && observed !== expected) {
        resolve({ kind: expected ? 'changed' : 'untrusted', fingerprint: observed });
      } else if (error.level === 'client-authentication') {
        reject(new Error('SSH 登录失败，请检查用户名、密码或私钥。'));
      } else {
        reject(new Error('SSH 连接未建立，请检查地址、端口和服务器的 SSH 服务。'));
      }
      client.destroy();
    });
    try {
      client.connect({
        host: settings.host,
        port: settings.port,
        username: settings.username,
        ...credential,
        readyTimeout: 15000,
        keepaliveInterval: 10000,
        keepaliveCountMax: 2,
        hostVerifier: key => {
          observed = fingerprint(key);
          return observed === expected;
        }
      });
    } catch {
      clearTimeout(timing);
      client.destroy();
      reject(new Error('无法启动 SSH 连接，请检查私钥格式或登录信息。'));
    }
  });
}

class Connection {
  constructor(trustFile, onClose) {
    this.trustFile = trustFile;
    this.onClose = onClose;
    this.backend = null;
    this.pending = null;
    this.busy = false;
  }

  async trustedHosts() {
    try {
      const entries = JSON.parse(await fs.readFile(this.trustFile, 'utf8'));
      if (!Array.isArray(entries) || !entries.every(entry =>
        typeof entry?.host === 'string' && Number.isInteger(entry.port) &&
        typeof entry.fingerprint === 'string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(entry.fingerprint))) {
        throw new Error();
      }
      return entries;
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new Error('无法读取已信任的主机记录，请在继续前检查本机配置。');
    }
  }

  clearChallenge() {
    clearTimeout(this.pending?.timer);
    this.pending = null;
  }

  activate(client, settings, fingerprint) {
    const backend = new Backend(client, settings.panelPort);
    backend.settings = settings;
    backend.fingerprint = fingerprint;
    this.backend = backend;
    let error;
    let ended = false;
    client.on('error', err => { error = err; });
    client.once('end', () => { ended = true; });
    client.once('close', () => {
      if (this.backend !== backend) return;
      this.backend = null;
      this.onClose(backend, sshCloseCode(error, ended));
    });
    return { kind: 'connected' };
  }

  async connect(input, credential, savedFingerprint, replace = false) {
    if (this.busy || (this.backend && !(replace && savedFingerprint))) {
      throw new Error('请结束当前连接后再连接其他服务器。');
    }
    this.clearChallenge();
    const settings = parseSettings(input);
    this.busy = true;
    try {
      const known = (await this.trustedHosts()).find(entry => entry.host === settings.host && entry.port === settings.port);
      if (savedFingerprint && known?.fingerprint !== savedFingerprint) {
        return { kind: 'changed', expected: savedFingerprint, fingerprint: known?.fingerprint };
      }
      const result = await dial(settings, credential, known?.fingerprint);
      if (result.kind === 'ready') {
        const previous = this.backend;
        const response = this.activate(result.client, settings, known.fingerprint);
        previous?.client.destroy();
        return response;
      }
      if (result.kind === 'changed' && savedFingerprint) {
        return { ...result, expected: known.fingerprint };
      }
      const challenge = randomUUID();
      this.pending = {
        challenge, settings, credential, fingerprint: result.fingerprint, previous: known?.fingerprint,
        timer: setTimeout(() => this.clearChallenge(), 120000).unref()
      };
      return { ...result, challenge, expected: known?.fingerprint, host: settings.host, port: settings.port };
    } finally {
      this.busy = false;
    }
  }

  async trust(challenge, verifiedFingerprint) {
    if (this.busy || this.backend || !this.pending || this.pending.challenge !== challenge) {
      throw new Error('主机确认已失效，请重新连接。');
    }
    const { settings, credential, fingerprint: expected, previous } = this.pending;
    if (previous && (typeof verifiedFingerprint !== 'string' || verifiedFingerprint.trim() !== expected)) {
      throw new Error('请粘贴从服务商控制台核实的完整 SHA256 指纹。');
    }
    this.clearChallenge();
    this.busy = true;
    try {
      const entries = await this.trustedHosts();
      const known = entries.find(entry => entry.host === settings.host && entry.port === settings.port);
      if (known?.fingerprint !== previous) throw new Error('本机的信任记录已变化，请重新连接。');
      const result = await dial(settings, credential, expected);
      if (result.kind !== 'ready') return { ...result, expected };
      try {
        if (known) known.fingerprint = expected;
        else {
          entries.push({ host: settings.host, port: settings.port, fingerprint: expected });
        }
        const temporary = this.trustFile + '.new';
        await fs.writeFile(temporary, JSON.stringify(entries, null, 2), { mode: 0o600 });
        await fs.rename(temporary, this.trustFile);
      } catch {
        result.client.destroy();
        throw new Error('无法保存已信任的主机记录。');
      }
      return { ...this.activate(result.client, settings, expected), replacedHost: Boolean(previous) };
    } finally {
      this.busy = false;
    }
  }

  disconnect() {
    this.clearChallenge();
    const previous = this.backend;
    this.backend = null;
    previous?.client.destroy();
    return { kind: 'disconnected' };
  }
}

module.exports = { Connection };
