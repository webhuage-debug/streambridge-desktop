'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');

function bundle(file) {
  return fs.readFileSync(path.join(__dirname, 'server', file),'utf8').replaceAll('\r\n','\n');
}

async function deployment(backend, input) {
  const diagnostic = input.action === 'diagnose';
  if (backend.authorized && !diagnostic) throw new Error('请重新连接 SSH 后再部署。');
  const payload = { action: diagnostic ? 'diagnose' : 'check', port: backend.port };
  if (!diagnostic) {
    payload.controllerDigest = createHash('sha256').update(bundle('controller.py')).digest('hex');
    payload.workerDigest = createHash('sha256').update(bundle('worker.py')).digest('hex');
  }
  if (input?.action === 'install') {
    const plan = backend.plan;
    if (!plan || input.confirm !== true || (plan.install && !input.allowDocker)) throw new Error('请先检查并确认部署计划。');
    const password = input.password;
    if (!plan.initialized && (typeof password !== 'string' || password.length < 12 || password.length > 256)) {
      throw new Error('后台密码需为 12 至 256 个字符。');
    }
    const files = Object.fromEntries(['store.py','controller.py','worker.py'].map(k => [k,bundle(k)]));
    Object.assign(payload, { action: 'install', password, files, instance: plan.instance, install: plan.install, upgrade: plan.upgrade });
  }
  if (!diagnostic) backend.plan = null;
  // Only the packaged, static installer is executable. The password travels on stdin.
  const code = Buffer.from(bundle('deploy.py')).toString('base64');
  const cmd = 'python3 -I -c "import base64;exec(base64.b64decode(\'' + code + '\'))"';
  const reply = await new Promise((resolve,reject) => {
    let channel;
    let done = false;
    function end(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (value instanceof Error) reject(value);
      else resolve(value);
    }
    const timer = setTimeout(() => {
      channel?.close();
      end(new Error(diagnostic ? 'VPS 本机检查超时。' : '部署检查超时，请重新检测现有服务。'));
    }, diagnostic ? 8000 : input.action === 'install' ? 1800000 : 60000);
    backend.client.exec(cmd, (err, stream) => {
      if (err || done) {
        stream?.close();
        return end(new Error('无法通过 SSH 执行检测。'));
      }
      channel = stream;
      let output = '';
      stream.on('data', data => {
        if (output.length < 16384) output += data.toString();
      });
      stream.stderr.resume();
      stream.on('error', () => end(new Error('部署连接中断，请重新检测。')));
      stream.on('close', () => {
        try { end(JSON.parse(output)); }
        catch { end(new Error('无法运行部署程序，请确认主机已安装 Python 3 并允许 SSH 执行命令。')); }
      });
      stream.end(JSON.stringify(payload));
    });
  });
  if (!reply?.ok) throw new Error(String(reply?.message || '部署失败').slice(0,220));
  if (payload.action === 'check') backend.plan = reply.result;
  return reply.result;
}

async function media(file, progress) {
  if (!file?.size || file.size > 16 * 1024 ** 3) {
    throw Object.assign(new Error('文件应大于 0 且不超过 16 GiB。'), { code: 'UPLOAD_SIZE' });
  }
  const hash = createHash('sha256');
  try {
    for await (const data of fs.createReadStream(file.path)) hash.update(data);
  } catch {
    throw Object.assign(new Error('无法读取待上传的视频。'), { code: 'LOCAL_READ' });
  }
  const digest = hash.digest('hex');
  async function* chunks() {
    let sent = 0;
    let previous = -1;
    for await (const data of fs.createReadStream(file.path, { end:file.size-1 })) {
      sent += data.length;
      yield data;
      const percent = Math.floor(100 * sent / file.size);
      if (previous !== percent) progress(percent);
      previous = percent;
    }
    if (sent !== file.size) throw Object.assign(new Error('文件大小发生变化。'), { code: 'UPLOAD_CHANGED' });
  }
  return { stream:Readable.from(chunks()), length:file.size, digest, filename:encodeURIComponent(file.name),
    mediaImport:file.mediaImport, uploadId:file.uploadId, sourceOnly:file.sourceOnly };
}

function decode(response, sourceDigest) {
  if (response.status === 401) return { kind:'login-required' };
  if (response.status === 413) throw Object.assign(new Error('上传文件过大。'), { status: 413 });
  let data;
  try { data = JSON.parse(response.text); } catch { /* not a compatible response */ }
  if (sourceDigest && response.status >= 400 && data?.originalSaved === true && data.sourceDigest === sourceDigest) {
    return { kind:'original-only', message: String(data.message || '推流副本未能生成。').slice(0,160),
      code: typeof data.uploadFailure === 'string' ? data.uploadFailure : undefined, status: response.status };
  }
  if (response.status !== 200 || data?.ok !== true) {
    throw Object.assign(new Error(String(data?.message || '后台操作失败，请检查服务器状态。').slice(0,160)),
      { status: response.status, code: typeof data?.uploadFailure === 'string' ? data.uploadFailure : undefined });
  }
  return data;
}

async function managedAction(backend, action, input, progress) {
  let route, body;
  if (action === 'upload') {
    route = 'media/lossless';
    body = await media(input, progress);
  } else if (action === 'add-task') {
    if (!backend.workspace?.adaptiveWorker) throw new Error('请在推流空闲时升级 VPS 服务，再创建直播任务。');
    route = 'job';
    body = new URLSearchParams({name:input.name,loop:input.loop,recover:input.recover || 'off',adaptive:'on'});
    for (const id of input.assets || [input.asset]) body.append('asset', id);
    for (const id of input.targets || []) body.append('target', id);
  } else if (action === 'delete-media') {
    route = 'media/delete';
    body = {kind:input.kind, digest:input.digest};
  } else if (action === 'add-target') {
    route = 'target';
    body = {name:input.name, url:input.url, key:input.key, id:input.id || ''};
    if (backend.workspace?.adaptiveTasks) body.platform = input.platform || '';
    if (backend.workspace?.platformChoices) body.platformChoices = 'on';
  } else if (action === 'control') {
    route = 'control';
    body = {id:input.id, command:input.command, revision:input.revision};
  } else if (action === 'account' || action === 'rehearse') {
    route = action;
    body = input || {};
  } else throw new Error('未知操作。');
  const sourceDigest = action === 'upload' ? body.digest : undefined;
  let data = decode(await backend.request('/v1/' + route, body), sourceDigest);
  if (action === 'upload' && data.importId) {
    if (data.originalSaved !== true || data.sourceDigest !== sourceDigest) {
      throw Object.assign(new Error('服务器未确认保留原片。'), { code:'UPLOAD_DIGEST' });
    }
    if (!/^[a-f0-9]{32}$/.test(data.importId)) {
      throw Object.assign(new Error('服务器返回的转码编号无效。'), { code:'UPLOAD_RESPONSE' });
    }
    const route = '/v1/media/import/' + data.importId;
    progress('processing');
    do {
      await delay(3000, undefined, { ref: false });
      data = decode(await backend.request(route), sourceDigest);
    } while (data.processing === true);
  }
  if (data.kind === 'login-required') {
    backend.authorized = false;
    return data;
  }
  if (action === 'account' && data.seed) return { kind:'bind',seed:data.seed };
  if (action === 'account') {
    backend.authorized = false;
    backend.token = null;
    return { kind:'login-required' };
  }
  if (action === 'upload') {
    if (data.kind === 'original-only') return data;
    if (data.originalSaved !== true || data.sourceDigest !== sourceDigest) {
      throw Object.assign(new Error('上传后摘要校验失败。'), { code: 'UPLOAD_DIGEST' });
    }
    return { kind:'uploaded', id:data.id, name:data.name };
  }
  if (action === 'delete-media') return {kind:'ok', cleanupPending:data.cleanupPending === true};
  return { kind:'ok' };
}

async function managedSnapshot(backend, filter = {}) {
  const query = new URLSearchParams();
  for (const key of ['level','id','stamp','job']) {
    if (filter?.[key]) query.set(key, String(filter[key]).slice(0,24));
  }
  const data = decode(await backend.request('/v1/snapshot?' + query));
  if (data.kind === 'login-required') {
    backend.authorized = false;
    return data;
  }
  if (backend.instance !== data.instance) throw new Error('后台实例已变化，请重新连接。');
  const {workspace, events, more, resources, twoFactor, losslessMedia} = data;
  backend.losslessMedia = losslessMedia === true;
  backend.workspace = workspace;
  return {kind:'snapshot', workspace, resources, events, more, twoFactor, losslessMedia:backend.losslessMedia, syncedAt:new Date().toISOString()};
}

module.exports = { deployment, managedAction, managedSnapshot, decode };
