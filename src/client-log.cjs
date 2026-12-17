'use strict';

const fs = require('node:fs/promises');

const MAX_EVENTS = 200;
const reasons = {
  ECONNRESET: '连接被重置', EPIPE: '连接已关闭', ETIMEDOUT: '等待响应超时',
  ENETUNREACH: '网络不可达', EHOSTUNREACH: '主机不可达', ECONNREFUSED: '连接被拒绝',
  SSH_KEEPALIVE: 'SSH 保活超时', SSH_EOF: '远端结束 SSH 连接',
  SSH_FORWARD: '无法建立 SSH 转发', SSH_CLOSED: 'SSH 已断开，未收到具体原因',
  HTTP_ABORTED: '后台在返回结果前关闭连接', LOCAL_READ: '无法读取本机素材',
  UPLOAD_SIZE: '文件为空或超过 16 GiB', UPLOAD_CHANGED: '文件大小在上传期间发生变化',
  UPLOAD_DIGEST: '上传摘要校验失败', UPLOAD_RESPONSE: '收到无效的转码编号',
  MEDIA_DECODE: 'VPS 无法解码这份素材', MEDIA_SPACE: '素材为空或 VPS 转码空间不足',
  MEDIA_TIMEOUT: 'VPS 转码超时', MEDIA_SAVE: 'VPS 无法保存素材', MEDIA_BUSY: 'VPS 正在处理另一份素材',
  MEDIA_START: 'VPS 无法启动转码', MEDIA_CLIENT: '当前客户端版本不支持此素材',
  LOGIN_REQUIRED: '后台登录已过期', MANUAL: '手动断开 SSH', EXIT: '退出桌面应用',
  UPDATE_DOWNLOAD_NETWORK: '安装包下载连接中断', UPDATE_DOWNLOAD_TIMEOUT: '安装包下载长时间无数据',
  UPDATE_DOWNLOAD_INCOMPLETE: '安装包下载数据不完整', UPDATE_DOWNLOAD_VERIFY: '安装包未通过校验',
  UPDATE_DOWNLOAD_DISK: '本机磁盘空间不足或无法写入', UPDATE_DOWNLOAD_FAILED: '安装包下载或保存失败',
};

function reason(error) {
  if (!error) return '';
  if (Object.hasOwn(reasons, error.code)) return `${reasons[error.code]}（${error.code}）`;
  if (error.code === 'UPDATE_DOWNLOAD_HTTP') return `GitHub 下载返回 HTTP ${error.status}`;
  if (Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) return `后台返回 HTTP ${error.status}`;
  return '操作未再提供可记录的故障原因';
}

function sshCloseCode(error, ended) {
  if (error?.code && Object.hasOwn(reasons, error.code)) return error.code;
  if (error?.message === 'Keepalive timeout') return 'SSH_KEEPALIVE';
  return ended ? 'SSH_EOF' : 'SSH_CLOSED';
}

class ClientLog {
  constructor(file, onChange) {
    this.file = file;
    this.onChange = onChange;
    this.events = [];
    this.pending = Promise.resolve();
    this.unsaved = false;
  }

  async load() {
    try {
      const info = await fs.stat(this.file);
      if (info.size > 512 * 1024) throw new Error('Client log exceeds limit');
      const entries = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (!Array.isArray(entries)) throw new Error('Invalid client log');
      this.events = entries.slice(0, MAX_EVENTS).filter(entry =>
        typeof entry?.time === 'string' && typeof entry?.action === 'string' && typeof entry?.detail === 'string');
    } catch (error) {
      this.unsaved = error.code !== 'ENOENT';
    }
  }

  snapshot() {
    return { events: this.events, unsaved: this.unsaved };
  }

  add(level, action, detail = '') {
    const now = Date.now();
    if (this.events.some(entry => entry.action === action && entry.level === level && entry.detail === detail &&
      now - Date.parse(entry.time) < 15000)) return;
    const event = { time: new Date(now).toISOString(), level, action, detail };
    this.events = [event, ...this.events.slice(0, MAX_EVENTS - 1)];
    this.onChange();
    const temporary = this.file + '.new';
    this.pending = this.pending.then(async () => {
      try {
        await fs.writeFile(temporary, JSON.stringify(this.events), { mode: 0o600 });
        await fs.rename(temporary, this.file);
        this.unsaved = false;
      } catch {
        this.unsaved = true;
      }
      this.onChange();
    });
  }
}

function uploadDetail(upload, outcome = '') {
  const stages = { hashing:'计算校验值', transfer:'传输中', sent:'等待服务器确认', processing:'VPS 转码中' };
  const mib = (upload.size / 1048576).toFixed(2);
  return [`编号 ${upload.id}`, `${upload.extension || '未知格式'} · ${mib} MiB`,
    stages[upload.stage], upload.stage === 'hashing' ? '' : `客户端传输 ${upload.percent}%`, outcome].filter(Boolean).join(' · ');
}

module.exports = { ClientLog, reason, sshCloseCode, uploadDetail };
