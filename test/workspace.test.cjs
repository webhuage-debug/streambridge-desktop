'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseWorkspace, targetForm } = require('../src/workspace.cjs');
const { Backend } = require('../src/backend.cjs');

const fixture = `<a href="/targets">目标</a>
  <form id="upload-form"><select name="push_target_id">
    <option value="">请选择</option><option value="42">A &amp; B</option>
  </select></form>
  <table><tr data-id="7" id="vp-7">
    <td>7</td><td>测试</td><td>private-source</td><td>本地文件</td><td>A &amp; B</td>
    <td>-</td><td><span id="vp-status-7">已停止</span></td>
  </tr></table><script>throw Error('unsafe')</script>`;

test('extract only display fields from the upstream form and task table', () => {
  assert.deepEqual(parseWorkspace(fixture), {
    tasks: [{ id: '7', name: '测试', target: 'A & B', status: '已停止' }],
    targets: [{ id: '42', name: 'A & B' }], admin: true
  });
  assert.equal(parseWorkspace(fixture.replace('/targets','/')).admin, false);
  assert.throws(() => parseWorkspace('<h1>Sign in</h1>'));
  assert.throws(() => targetForm({ name: 't', url: 'file:///test', key: 'example' }));
});

test('only known tasks, targets and uploads can be operated after login', async () => {
  const backend = new Backend(null, 0);
  assert.equal((await backend.operate('add-task', {})).kind, 'login-required');
  backend.authorized = true;
  backend.workspace = parseWorkspace(fixture);
  await assert.rejects(backend.operate('control', { id: '7', command: 'delete' }));
  await assert.rejects(backend.operate('control', { id: '8', command: 'start' }));
  await assert.rejects(backend.operate('add-task', { asset: '/tmp/file', target: '42', name: 'test' }));
  const calls = [];
  backend.request = async (url, body) => {
    calls.push({ url, body });
    if (url.endsWith('/add')) return { status: 302, headers: { location: '/video-push' } };
    return { status: 200, headers: { 'content-type': 'application/json' }, text: '{"ok":true}' };
  };
  backend.uploads.set('asset-id', { path: '/app/data/uploads/test.mp4' });
  await backend.operate('add-task', { asset: 'asset-id', target: '42', name: 'test', loop: 'on' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.file_path, '/app/data/uploads/test.mp4');
  for (const command of ['start', 'stop']) {
    await backend.operate('control', { id: '7', command });
    assert.equal(calls.at(-1).url, '/video-push/7/' + command);
  }
  backend.request = async () => ({ status: 302, headers: { location: '/login?next=/video-push' } });
  assert.equal((await backend.operate('control', { id: '7', command: 'start' })).kind, 'login-required');
  assert.equal(backend.authorized, false);
});
