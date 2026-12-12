'use strict';

const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { access, chmod, mkdtemp, rename, rm } = require('node:fs/promises');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const path = require('node:path');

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

function releasePage(tag) {
  return typeof tag === 'string' && stableTag.test(tag) ? releases + '/tag/' + tag : releases;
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
  const name = `StreamBridge-${tag.slice(1)}-${target}`;
  const asset = assets.find(entry => entry?.name === name);
  const sha256 = /^sha256:([a-f0-9]{64})$/.exec(asset?.digest);
  if (asset?.state !== 'uploaded' || !sha256 || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 512 * 1024 * 1024) return null;
  return { tag, name, size: asset.size, sha256: sha256[1] };
}

function inspectedRelease(current, release, cli) {
  const info = toUpdateInfo(current, release);
  const asset = info.status === 'available' && updateAsset(info.tag, release.assets);
  return { ...info, asset: asset ? { ...asset, cli } : null };
}

async function checkLatest(current, useGitHubCli) {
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
  if (useGitHubCli) {
    try {
      const cli = await githubCli();
      if (cli) {
        const { stdout } = await promisify(execFile)(cli.executable, ['api', '--hostname', 'github.com', endpoint], {
          env: cli.env, windowsHide: true, timeout: 10000, maxBuffer: 256 * 1024
        });
        return inspectedRelease(current, JSON.parse(stdout), cli);
      }
    } catch { /* Keep CLI diagnostics and credentials out of the UI. */ }
    return { status: 'unavailable', current, message: '本机 GitHub CLI 暂时无法读取发布记录。请确认已登录并有仓库权限。' };
  }
  if (needsAccess) {
    return { status: 'unavailable', current, message: '当前发布记录需要 GitHub 权限。可使用本机已登录的 GitHub CLI 检查。' };
  }
  return { status: 'unavailable', current, message: '暂时无法检查更新，请稍后重试。' };
}

async function publicDownload(asset, signal) {
  const url = `${releases}/download/${asset.tag}/${asset.name}`;
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error('Download failed');
  return response.body;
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
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > asset.size) return callback(new Error('安装包大小与发布记录不符，请重新下载。'));
      hash.update(chunk);
      onChunk?.();
      const percent = Math.floor(100 * received / asset.size);
      const now = Date.now();
      if (percent !== lastPercent || now - lastReport >= 1000) {
        lastPercent = percent;
        lastReport = now;
        onProgress({ phase: percent === 100 ? 'verifying' : 'downloading', percent, received, total: asset.size });
      }
      callback(null, chunk);
    },
  });
  await pipeline(source, meter, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  if (received !== asset.size || hash.digest('hex') !== asset.sha256) {
    throw new Error('安装包校验失败，请重新下载。');
  }
}

async function downloadUpdate(asset, temp, onProgress, abortSignal) {
  const stalled = new AbortController();
  const signal = AbortSignal.any([abortSignal, stalled.signal]);
  const directory = await mkdtemp(path.join(temp, 'streambridge-update-'));
  const file = path.join(directory, asset.name);
  const partial = file + '.part';
  let child;
  let transfer;
  const timeout = setTimeout(() => stalled.abort(), 120000);
  try {
    if (asset.cli) child = privateDownload(asset, signal);
    const stream = child ? child.stream : await publicDownload(asset, signal);
    transfer = writeVerifiedPackage(stream, partial, asset, onProgress, signal, () => timeout.refresh());
    await Promise.all([transfer, child?.completed]);
    await rename(partial, file);
    if (process.platform === 'linux') await chmod(file, 0o700);
    return { directory, file };
  } catch (error) {
    child?.stop();
    await Promise.allSettled([transfer, child?.completed]);
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    if (stalled.signal.aborted) throw new Error('下载已有两分钟未收到数据，请检查网络后重试。');
    throw new Error(error.message === '安装包校验失败，请重新下载。' || error.message === '安装包大小与发布记录不符，请重新下载。' ?
      error.message : '安装包下载失败。请检查网络、GitHub 权限和本机磁盘空间后重试。');
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { checkLatest, downloadUpdate, releasePage, toUpdateInfo, updateAsset, writeVerifiedPackage };
