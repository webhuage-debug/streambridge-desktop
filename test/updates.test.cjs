'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { gzipSync } = require('node:zlib');
const { checkLatest, downloadUpdate, toUpdateInfo, updateAsset, writeVerifiedPackage } = require('../src/updates.cjs');

const release = (tag, extra) => ({ tag_name: tag, draft: false, prerelease: false, ...extra });

test('version checks compare numeric components, rejecting drafts, prereleases and invalid tags', () => {
  assert.equal(toUpdateInfo('0.3.2', release('v0.10.0')).status, 'available');
  assert.equal(toUpdateInfo('0.3.2', release('v0.3.2')).status, 'current');
  assert.equal(toUpdateInfo('0.3.2', release('v0.3.1')).status, 'current');
  assert.equal(toUpdateInfo('0.3.2', release('v1.0.0', { draft: true })).status, 'unavailable');
  assert.equal(toUpdateInfo('0.3.2', release('v1.0.0-beta.1', { prerelease: true })).status, 'unavailable');
  assert.equal(toUpdateInfo('0.3.2', release('v1.0.0\n')).status, 'unavailable');
});

test('checks the project update source and ignores unreleased builds', async t => {
  t.mock.method(global, 'fetch', async (url, { redirect }) => {
    assert.equal(url, 'https://api.github.com/repos/webhuage-debug/streambridge-desktop/releases/latest');
    assert.equal(redirect, 'error');
    return { ok: true, json: async () => release('v0.3.8') };
  });
  assert.deepEqual(await checkLatest('0.3.10'), {
    status: 'current', current: '0.3.10', tag: 'v0.3.8', title: 'v0.3.8', notes: '', asset: null
  });
});

test('updates choose the exact platform asset and require a SHA-256 digest', () => {
  const tag = 'v0.3.7';
  const sha256 = 'a'.repeat(64);
  const windows = { name: 'StreamBridge-0.3.7-win-x64.exe', state: 'uploaded', size: 128, digest: 'sha256:' + sha256 };
  const branded = { ...windows, name: 'StreamGo-0.3.7-win-x64.exe' };
  assert.deepEqual(updateAsset(tag, [windows], 'win32', 'x64'), { tag, name: windows.name, size: 128, sha256 });
  assert.equal(updateAsset(tag, [windows, branded], 'win32', 'x64').name, branded.name);
  assert.equal(updateAsset(tag, [{ ...branded, digest: null }, windows], 'win32', 'x64').name, windows.name);
  assert.equal(updateAsset(tag, [windows], 'darwin', 'arm64'), null);
  assert.equal(updateAsset(tag, [{ ...windows, digest: null }], 'win32', 'x64'), null);
  assert.equal(updateAsset(tag, [{ ...windows, state: 'starter' }], 'win32', 'x64'), null);
  assert.equal(updateAsset(tag, [windows], 'win32', 'arm64'), null);
});

test('installer download reports progress and rejects altered or truncated content', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'streambridge-test-update-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const asset = { size: 6, sha256: createHash('sha256').update('abcdef').digest('hex') };
  const progress = [];
  const record = event => progress.push(event);
  const output = path.join(temp, 'verified');
  const source = (...chunks) => Readable.from(chunks.map(chunk => Buffer.from(chunk)));
  await writeVerifiedPackage(source('abc', 'def'), output, asset, record);
  assert.equal(await fs.readFile(output, 'utf8'), 'abcdef');
  assert.deepEqual(progress, [
    { phase: 'downloading', percent: 50, received: 3, total: 6, speed: 0 },
    { phase: 'verifying', percent: 100, received: 6, total: 6, speed: 0 },
  ]);
  await assert.rejects(writeVerifiedPackage(source('abcdEf'), path.join(temp, 'changed'), asset, record), /校验失败/);
  await assert.rejects(writeVerifiedPackage(source('abcd'), path.join(temp, 'short'), asset, record), /校验失败/);
  await assert.rejects(writeVerifiedPackage(source('abcdefg'), path.join(temp, 'long'), asset, record), /大小/);
});

test('uses a verified Windows delta when the cached installer matches and otherwise downloads the full installer', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'streambridge-test-delta-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const base = Buffer.from('old installer body');
  const target = Buffer.from('new installer body');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const delta = gzipSync(JSON.stringify({ baseSize: base.length, baseSha256: hash(base),
    parts: [Buffer.from('new').toString('base64'), [3, base.length - 3]] }));
  const file = path.join(temp, 'installer.exe');
  await fs.writeFile(file, base);
  const name = 'StreamBridge-0.3.12-win-x64';
  const asset = { name: name + '.exe', tag: 'v0.3.12', size: target.length, sha256: hash(target),
    delta: { name: name + '-from-0.3.11.delta.gz', tag: 'v0.3.12', size: delta.length, sha256: hash(delta) } };
  const downloads = [];
  t.mock.method(global, 'fetch', async url => {
    downloads.push(path.posix.basename(url));
    return new Response(url.endsWith('.gz') ? delta : target);
  });
  const phases = [];
  const record = progress => phases.push(progress.phase);
  const signal = new AbortController().signal;
  const patched = await downloadUpdate(asset, temp, record, signal, file);
  assert.deepEqual(await fs.readFile(patched.file), target);
  assert.deepEqual(downloads, [asset.delta.name]);
  assert(phases.includes('rebuilding'));
  await fs.writeFile(file, Buffer.from('bad installer body'));
  const fallback = await downloadUpdate(asset, temp, record, signal, file);
  assert.deepEqual(await fs.readFile(fallback.file), target);
  assert.deepEqual(downloads.slice(1), [asset.delta.name, asset.name]);
  assert(phases.includes('fallback'));
});

test('retries an interrupted public download with the alternate downloader and cleans up the incomplete file', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'streambridge-test-retry-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const payload = Buffer.from('verified installer');
  const asset = { tag: 'v1.0.9', name: 'StreamGo-1.0.9-win-x64.exe', size: payload.length,
    sha256: createHash('sha256').update(payload).digest('hex') };
  const url = 'https://github.com/webhuage-debug/streambridge-desktop/releases/download/v1.0.9/' + asset.name;
  let interrupt;
  const request = t.mock.method(global, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(payload.subarray(0, 5));
      interrupt = () => controller.error(new Error('Connection reset'));
    },
  })));
  const retryFetch = t.mock.fn(async () => new Response(payload));
  const phases = [];
  const saved = await downloadUpdate(asset, temp, event => {
    phases.push(event.phase);
    if (event.received === 5) interrupt();
  }, new AbortController().signal, null, retryFetch);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(retryFetch.mock.callCount(), 1);
  const [retryUrl, options] = retryFetch.mock.calls[0].arguments;
  assert.equal(retryUrl, url);
  assert.equal(options.cache, 'no-store');
  assert.equal(options.credentials, 'omit');
  assert.deepEqual(phases, ['downloading', 'retrying', 'verifying']);
  assert.deepEqual(await fs.readFile(saved.file), payload);
  assert.deepEqual(await fs.readdir(temp), [path.basename(saved.directory)]);
});

test('does not retry a missing public asset or a complete installer with the wrong hash', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'streambridge-test-download-failure-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const asset = { tag: 'v1.0.9', name: 'StreamGo-1.0.9-win-x64.exe', size: 3,
    sha256: createHash('sha256').update('abc').digest('hex') };
  const replies = [new Response(null, { status: 404 }), new Response('bad')];
  t.mock.method(global, 'fetch', async () => replies.shift());
  const retryFetch = t.mock.fn();
  const download = () => downloadUpdate(asset, temp, () => {}, new AbortController().signal, null, retryFetch);
  await assert.rejects(download, { code: 'UPDATE_DOWNLOAD_HTTP', status: 404 });
  await assert.rejects(download, { code: 'UPDATE_DOWNLOAD_VERIFY' });
  assert.equal(retryFetch.mock.callCount(), 0);
  assert.deepEqual(await fs.readdir(temp), []);
});
