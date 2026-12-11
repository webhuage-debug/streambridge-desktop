'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Duplex } = require('node:stream');
const { Backend } = require('../src/backend.cjs');

function reply(body) {
  return { status:200, headers:{'content-type':'application/json'}, text:JSON.stringify(body) };
}
const healthy = reply({service:'streambridge', version:'0.3.0', online:true});
const credentials = {managed:true, username:'sbadmin', password:'fixture-only', code:''};

test('connection check retries one timed-out GET without submitting credentials', async () => {
  const backend = new Backend(null,15301);
  let calls = 0;
  backend.request = async (path, form) => {
    assert.equal(path, '/health/live');
    assert.equal(form, undefined);
    if (!calls++) throw Object.assign(new Error('slow'), {code:'ETIMEDOUT'});
    return healthy;
  };
  assert.deepEqual(await backend.checkManagedHealth(), {kind:'health', port:15301, online:true});
  assert.equal(calls,2);
  assert.equal(backend.authorized,false);
});

test('timeout while opening SSH forwarding closes late channels and never submits a password', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const callbacks = [];
  const backend = new Backend({forwardOut(a,b,c,d,cb){callbacks.push(cb);}},15301);
  const pending = assert.rejects(backend.login(credentials), /SSH 转发.*15301.*未提交后台密码/);
  t.mock.timers.tick(10500);
  assert.equal(callbacks.length,1);
  t.mock.timers.tick(4500);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(callbacks.length,2);
  t.mock.timers.tick(15000);
  await pending;
  let closed = 0;
  for (const callback of callbacks) callback(null, {destroy(){closed++;}});
  assert.equal(closed,2);
});

test('login response timeout after a successful health check does not replay the password', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let opened = 0;
  const channel = new Duplex({read(){},write(data,enc,cb){cb();}});
  const backend = new Backend({forwardOut(a,b,c,d,cb){opened++;cb(null,channel);}},15301);
  backend.checkManagedHealth = async () => ({kind:'health',port:15301,online:true});
  const pending = assert.rejects(backend.login(credentials), /登录响应超时/);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(20000);
  await pending;
  assert.equal(opened,1);
  assert.equal(backend.authorized,false);
});

test('compatible managed service accepts empty code and rejects incompatible services before login', async () => {
  const backend = new Backend(null,15301);
  const calls = [];
  backend.request = async (path,form) => {
    calls.push(path);
    if (path === '/health/live') return healthy;
    assert.equal(form.code,'');
    return reply({ok:true,token:'fixture',instance:'demo'});
  };
  assert.deepEqual(await backend.login(credentials),{kind:'logged-in'});
  assert.deepEqual(calls,['/health/live','/v1/login']);
  backend.request = async path => {
    assert.equal(path,'/health/live');
    return reply({service:'other',version:'0.3.0'});
  };
  await assert.rejects(backend.login(credentials), /未运行匹配/);
  assert.equal(backend.authorized,false);
});

test('a remembered session uses the snapshot endpoint and rejects expired or replaced sessions', async () => {
  const backend = new Backend(null,15301);
  const session = {token:'fixture',instance:'expected'};
  let response = reply({ok:true,instance:'expected',workspace:{managed:true}});
  backend.request = async (path, form) => {
    assert.equal(path, '/v1/snapshot?');
    assert.equal(form, undefined);
    assert.equal(backend.token, session.token);
    return response;
  };
  assert.equal((await backend.restoreSession(session)).kind, 'snapshot');
  assert.equal(backend.authorized, true);
  const expired = new Backend(null,15301);
  expired.request = async () => ({status:401});
  assert.deepEqual(await expired.restoreSession(session), {kind:'login-required'});
  assert.equal(expired.token, null);
  assert.equal(expired.authorized, false);
  const replaced = new Backend(null,15301);
  replaced.request = async () => reply({ok:true,instance:'other'});
  await assert.rejects(replaced.restoreSession(session), /后台实例已变化/);
  assert.equal(replaced.token, null);
});
