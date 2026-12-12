'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { checkLatest, toUpdateInfo, updateAsset, writeVerifiedPackage } = require('../src/updates.cjs');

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
  assert.deepEqual(updateAsset(tag, [windows], 'win32', 'x64'), { tag, name: windows.name, size: 128, sha256 });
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
    { phase: 'downloading', percent: 50, received: 3, total: 6 },
    { phase: 'verifying', percent: 100, received: 6, total: 6 },
  ]);
  await assert.rejects(writeVerifiedPackage(source('abcdEf'), path.join(temp, 'changed'), asset, record), /校验失败/);
  await assert.rejects(writeVerifiedPackage(source('abcd'), path.join(temp, 'short'), asset, record), /校验失败/);
  await assert.rejects(writeVerifiedPackage(source('abcdefg'), path.join(temp, 'long'), asset, record), /大小/);
});
