'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { access } = require('node:fs/promises');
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

async function privateRelease() {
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
    const { stdout } = await promisify(execFile)(executable, ['api', '--hostname', 'github.com', endpoint], {
      env, windowsHide: true, timeout: 10000, maxBuffer: 256 * 1024
    });
    return JSON.parse(stdout);
  }
  return null;
}

async function checkLatest(current, useGitHubCli) {
  try {
    const response = await fetch('https://api.github.com/' + endpoint, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(8000),
      redirect: 'error'
    });
    if (response.ok) return toUpdateInfo(current, await response.json());
    if (response.status === 404) {
      if (useGitHubCli) {
        try {
          const release = await privateRelease();
          if (release) return toUpdateInfo(current, release);
        } catch { /* Keep CLI diagnostics and credentials out of the UI. */ }
      }
      return { status: 'unavailable', current, message: useGitHubCli ?
        '本机 GitHub CLI 暂时无法读取发布记录，点击「查看 GitHub 发布」核对。' :
        '当前发布记录需要 GitHub 权限。可在 GitHub 查看，或使用本机已登录的 GitHub CLI 检查。' };
    }
  } catch { /* A network error does not establish that the installed version is current. */ }
  return { status: 'unavailable', current, message: '暂时无法检查更新，请稍后重试。' };
}

module.exports = { checkLatest, releasePage, toUpdateInfo };
