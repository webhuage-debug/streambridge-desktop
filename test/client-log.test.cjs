'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClientLog, reason, sshCloseCode, uploadDetail } = require('../src/client-log.cjs');

test('records an interrupted upload offline and keeps the newest 200 entries across restarts', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'streambridge-client-log-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'client-log.json');
  const log = new ClientLog(file, () => {});
  await log.load();
  for (let i = 0; i < 205; i++) log.add('info', '开始上传视频', `操作 ${i}`);
  const transport = { code: 'ECONNRESET', message: 'sensitive network detail' };
  const upload = { id: 'e'.repeat(32), extension: 'MOV', stage: 'transfer', percent: 28, size: 16 * 1048576 };
  log.add('error', '上传连接中断', uploadDetail(upload, reason(transport)));
  await log.pending;

  const restored = new ClientLog(file, () => {});
  await restored.load();
  const { events, unsaved } = restored.snapshot();
  assert.equal(unsaved, false);
  assert.equal(events.length, 200);
  assert.match(events[0].detail, /MOV · 16\.00 MiB · 传输中 · 客户端传输 28% · 连接被重置/);
  assert(!JSON.stringify(events).includes(transport.message));
});

test('distinguishes known SSH transport reasons from an unclassified close', () => {
  assert.equal(sshCloseCode({ message: 'Keepalive timeout' }, false), 'SSH_KEEPALIVE');
  assert.equal(sshCloseCode(undefined, true), 'SSH_EOF');
  assert.equal(sshCloseCode(undefined, false), 'SSH_CLOSED');
  assert.equal(reason({ status: 400, message: 'private path' }), '后台返回 HTTP 400');
});
