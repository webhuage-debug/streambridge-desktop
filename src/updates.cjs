'use strict';

const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { access, chmod, mkdtemp, rename, rm } = require('node:fs/promises');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const path = require('node:path');
const { MAX_DELTA, rebuildInstaller } = require('./update-delta.cjs');

const repo = 'webhuage-debug/streambridge-desktop';
const endpoint = 'repos/' + repo + '/releases/latest';
const releases = 'https://github.com/' + repo + '/releases';
const stableTag = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

function toUpdateInfo(current, release) {
  const installed = stableTag.exec('v' + current);
  const latest = stableTag.exec(release?.tag_name);
  if (!installed || !latest || release.draft !== false || release.prerelease !== false) {
    return { status: 'unavailable', current, message: '暂时没有可核对的正式版本。' };
  }
  let newer = false;
  for (let i = 1; i <= 3; i++) {
    if (installed[i] === latest[i]) continue;
    newer = Number(latest[i]) > Number(installed[i]);
    break;
  }
  return {
    status: newer ? 'available' : 'current',
    current,
    tag: latest[0],
    title: typeof release.name === 'string' ? release.name.slice(0, 120) : latest[0],
    notes: typeof release.body === 'string' ? release.body.slice(0, 1500) : '',
  };
}

async function githubCli() {
  const candidates = process.platform === 'win32' ?
    [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map(root => path.join(root, 'GitHub CLI', 'gh.exe')) :
    ['/usr/bin/gh', '/usr/local/bin/gh', '/opt/homebrew/bin/gh'];
  for (const executable of candidates) {
    if (!path.isAbsolute(executable)) continue;
    try { await access(executable); } catch { continue; }
    const env = { ...process.env, GH_PROMPT_DISABLED: '1' };
    // Reuse the CLI's own GitHub login. Do not import process tokens into the check.
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    return { executable, env };
  }
  return null;
}

function updateAsset(tag, assets, platform = process.platform, arch = process.arch) {
  const targets = {
    'win32-x64': 'win-x64.exe',
    'darwin-arm64': 'mac-arm64.dmg',
    'darwin-x64': 'mac-x64.dmg',
    'linux-x64': 'linux-x86_64.AppImage',
  };
  const target = targets[`${platform}-${arch}`];
  if (!target || typeof tag !== 'string' || !stableTag.test(tag) || !Array.isArray(assets)) return null;
  const suffix = `${tag.slice(1)}-${target}`;
  const limit = 512 * 1024 * 1024;
  return verifiedAsset(tag, `StreamGo-${suffix}`, assets, limit) ??
    verifiedAsset(tag, `StreamBridge-${suffix}`, assets, limit);
}

function verifiedAsset(tag, name, assets, limit) {
  const asset = assets?.find(entry => entry?.name === name);
  const sha256 = /^sha256:([a-f0-9]{64})$/.exec(asset?.digest);
  if (asset?.state !== 'uploaded' || !sha256 || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > limit) return null;
  return { tag, name, size: asset.size, sha256: sha256[1] };
}

function inspectedRelease(current, release, cli) {
  const info = toUpdateInfo(current, release);
  const asset = info.status === 'available' && updateAsset(info.tag, release.assets);
  if (!asset) return { ...info, asset: null };
  const delta = asset.name.endsWith('-win-x64.exe') ? verifiedAsset(info.tag,
    `${asset.name.slice(0,-4)}-from-${current}.delta.gz`, release.assets, MAX_DELTA) : null;
  return { ...info, asset: { ...asset, cli, delta: delta && { ...delta, cli } } };
}

async function checkLatest(current) {
  let needsAccess = false;
  try {
    const response = await fetch('https://api.github.com/' + endpoint, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(8000),
      redirect: 'error'
    });
    if (response.ok) return inspectedRelease(current, await response.json(), null);
    needsAccess = response.status === 404;
  } catch { /* A network error does not establish that the installed version is current. */ }
  const cli = await githubCli();
  if (cli) {
    try {
      const { stdout } = await promisify(execFile)(cli.executable, ['api', '--hostname', 'github.com', endpoint], {
        env: cli.env, windowsHide: true, timeout: 10000, maxBuffer: 256 * 1024
      });
      return inspectedRelease(current, JSON.parse(stdout), cli);
    } catch { /* Keep CLI diagnostics and credentials out of the UI. */ }
  }
  if (needsAccess) {
    return { status: 'unavailable', current, message: cli ?
      '无法读取私有发布。请确认本机 GitHub CLI 已登录有仓库权限的账号，并重试。' :
      '当前更新源需要仓库权限。请安装 GitHub CLI 并登录有访问权限的账号后重试。' };
  }
  return { status: 'unavailable', current, message: '暂时无法检查更新，请稍后重试。' };
}

function downloadError(code, message, details) {
  return Object.assign(new Error(message), { code, ...details });
}

function networkError() {
  return downloadError('UPDATE_DOWNLOAD_NETWORK', '下载连接已中断。请重试，或打开 GitHub 下载页。', { retryable: true });
}

async function* publicDownload(asset, signal, request) {
  const url = `${releases}/download/${asset.tag}/${asset.name}`;
  let response;
  try {
    response = await request(url, { signal, cache: 'no-store', credentials: 'omit' });
  } catch {
    throw networkError();
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const { status } = response;
    throw downloadError('UPDATE_DOWNLOAD_HTTP', `GitHub 下载返回 HTTP ${status}。请重试，或打开 GitHub 下载页。`, {
      status, retryable: status === 408 || status >= 500 || (response.redirected && status === 403),
    });
  }
  if (!response.body) throw networkError();
  try {
    yield* response.body;
  } catch {
    throw networkError();
  }
}

function privateDownload(asset, signal) {
  const child = spawn(asset.cli.executable, [
    'release', 'download', asset.tag, '--repo', 'github.com/' + repo, '--pattern', asset.name, '--output', '-'
  ], { env: asset.cli.env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], signal });
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('GitHub CLI download failed')));
  });
  return { stream: child.stdout, completed, stop: () => child.kill() };
}

async function writeVerifiedPackage(source, destination, asset, onProgress, signal, onChunk) {
  const hash = createHash('sha256');
  let received = 0;
  let lastPercent = -1;
  let lastReport = 0;
  const start = Date.now();
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > asset.size) return callback(downloadError('UPDATE_DOWNLOAD_VERIFY', '安装包大小与发布记录不符，请重新下载。'));
      hash.update(chunk);
      onChunk?.();
      const percent = Math.floor(100 * received / asset.size);
      const now = Date.now();
      if (percent !== lastPercent || now - lastReport >= 1000) {
        lastPercent = percent;
        lastReport = now;
        const secs = (now - start) / 1000;
        const speed = secs >= 2 ? Math.round(received / secs) : 0;
        onProgress({ phase: percent === 100 ? 'verifying' : 'downloading', percent, received, total: asset.size, speed });
      }
      callback(null, chunk);
    },
  });
  await pipeline(source, meter, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  if (received < asset.size) {
    throw downloadError('UPDATE_DOWNLOAD_INCOMPLETE', '安装包校验失败，下载的数据不完整。请重试，或打开 GitHub 下载页。', { retryable: true });
  }
  if (hash.digest('hex') !== asset.sha256) {
    throw downloadError('UPDATE_DOWNLOAD_VERIFY', '安装包校验失败，请重新下载。');
  }
}

async function downloadAttempt(asset, temp, onProgress, abortSignal, request) {
  const stalled = new AbortController();
  const signal = AbortSignal.any([abortSignal, stalled.signal]);
  let directory;
  let child;
  let transfer;
  const timeout = setTimeout(() => stalled.abort(), 120000);
  try {
    directory = await mkdtemp(path.join(temp, 'streambridge-update-'));
    const file = path.join(directory, asset.name);
    const partial = file + '.part';
    if (asset.cli) child = privateDownload(asset, signal);
    const stream = child ? child.stream : publicDownload(asset, signal, request);
    transfer = writeVerifiedPackage(stream, partial, asset, onProgress, signal, () => timeout.refresh());
    await Promise.all([transfer, child?.completed]);
    await rename(partial, file);
    if (process.platform === 'linux') await chmod(file, 0o700);
    return { directory, file };
  } catch (error) {
    child?.stop();
    await Promise.allSettled([transfer, child?.completed]);
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    abortSignal.throwIfAborted();
    if (stalled.signal.aborted) {
      throw downloadError('UPDATE_DOWNLOAD_TIMEOUT', '下载已有两分钟未收到数据。请重试，或打开 GitHub 下载页。', { retryable: true });
    }
    if (error.code?.startsWith('UPDATE_DOWNLOAD_')) throw error;
    if (error.code === 'ENOSPC') {
      throw downloadError('UPDATE_DOWNLOAD_DISK', '磁盘空间不足。请释放空间后重试。');
    }
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw downloadError('UPDATE_DOWNLOAD_DISK', '无法写入安装包。请检查本机下载目录的权限，或打开 GitHub 下载页。');
    }
    throw downloadError('UPDATE_DOWNLOAD_FAILED', '安装包下载失败。请重试，或打开 GitHub 下载页。');
  } finally {
    clearTimeout(timeout);
  }
}

async function downloadFile(asset, temp, onProgress, signal, retryFetch) {
  signal.throwIfAborted();
  try {
    return await downloadAttempt(asset, temp, onProgress, signal, fetch);
  } catch (error) {
    if (asset.cli || !error.retryable) throw error;
    signal.throwIfAborted();
    onProgress({ phase: 'retrying', percent: 0, received: 0, total: asset.size });
    return downloadAttempt(asset, temp, onProgress, signal, retryFetch ?? fetch);
  }
}

async function downloadUpdate(asset, temp, onProgress, signal, cachedInstaller, retryFetch) {
  if (asset.delta && cachedInstaller && await access(cachedInstaller).then(() => true, () => false)) {
    let delta;
    try {
      delta = await downloadFile(asset.delta, temp, progress => onProgress({ ...progress, delta: true }), signal, retryFetch);
      onProgress({ phase: 'rebuilding', percent: 100, received: asset.delta.size, total: asset.delta.size, delta: true });
      const file = path.join(delta.directory, asset.name);
      await writeVerifiedPackage(rebuildInstaller(cachedInstaller, delta.file, asset.size, signal), file, asset, () => {}, signal);
      await rm(delta.file, { force: true });
      return { directory: delta.directory, file };
    } catch {
      if (delta) await rm(delta.directory, { recursive: true, force: true }).catch(() => {});
      signal.throwIfAborted();
      onProgress({ phase: 'fallback', percent: 0, received: 0, total: asset.size });
    }
  }
  return downloadFile(asset, temp, onProgress, signal, retryFetch);
}

module.exports = { checkLatest, downloadUpdate, releases, toUpdateInfo, updateAsset, writeVerifiedPackage };
