'use strict';

const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Server, utils } = require('ssh2');
const { Connection } = require('../src/connection.cjs');

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

function localSsh(panelPort, onPassword, authorizedKey) {
  const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  const peers = new Set();
  const server = new Server({ hostKeys: [hostKey] }, peer => {
    peers.add(peer);
    peer.on('error', () => {});
    peer.once('close', () => peers.delete(peer));
    peer.on('authentication', auth => {
      if (auth.method === 'password') onPassword();
      if (auth.username === 'fixture' && auth.method === 'password' && auth.password === 'fixture-ssh') auth.accept();
      else if (auth.username === 'fixture' && auth.method === 'publickey' &&
        authorizedKey?.getPublicSSH().equals(auth.key.data) &&
        (!auth.signature || authorizedKey.verify(auth.blob, auth.signature, auth.hashAlgo) === true)) auth.accept();
      else auth.reject(['password', 'publickey']);
    });
    peer.on('tcpip', (accept, reject, info) => {
      if (info.destIP !== '127.0.0.1' || info.destPort !== panelPort) return reject();
      const channel = accept();
      const destination = net.connect(panelPort, '127.0.0.1');
      destination.on('error', () => channel.destroy());
      channel.on('error', () => destination.destroy());
      channel.pipe(destination).pipe(channel);
    });
  });
  return {
    server,
    async shutdown() {
      for (const peer of peers) peer.end();
      await close(server);
    }
  };
}

test('SSH opens the panel only after trust, synchronizes authenticated data, and rejects a changed key', { timeout: 20000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'streambridge-fixture-'));
  const trusted = path.join(directory, 'trusted.json');
  const connection = new Connection(trusted, () => {});
  let passwordAttempts = 0;
  const requests = [];
  const panel = http.createServer(async (request, response) => {
    requests.push(request.method + ' ' + request.url);
    if (request.method === 'POST' && request.url === '/login') {
      const parts = [];
      for await (const part of request) parts.push(part);
      const form = new URLSearchParams(Buffer.concat(parts).toString());
      if (form.get('username') === 'owner' && form.get('password') === 'fixture-panel') {
        response.writeHead(200, { 'Set-Cookie': 'session=pending.2fa; HttpOnly' });
        response.end('<input name="totp_code">');
        return;
      }
      if (form.get('totp_code') === '123456' && request.headers.cookie === 'session=pending.2fa') {
        response.writeHead(302, { 'Set-Cookie': 'session=confirmed; HttpOnly', Location: '/' });
        response.end();
        return;
      }
    }
    if (request.headers.cookie !== 'session=confirmed') {
      response.writeHead(302, { Location: '/login' });
      response.end();
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/status') {
      response.end(JSON.stringify({ streamers: [{ is_live: true }, { is_live: false }], active_streams: [{}] }));
    } else if (request.url === '/api/server-stats') response.end('{"ok":true,"cpu":{"percent":18}}');
    else if (request.url === '/api/logs/recent') response.end('[{"level":"info","action":"push","message":"fixture-secret"}]');
    else response.end('{}');
  });
  let ssh;
  const credential = { password: 'fixture-ssh' };
  const loginKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  const authorizedKey = utils.parseKey(loginKey);
  try {
    const panelPort = await listen(panel);
    ssh = localSsh(panelPort, () => passwordAttempts++, authorizedKey);
    const port = await listen(ssh.server);
    const settings = { host: '127.0.0.1', port, panelPort, username: 'fixture' };
    const first = await connection.connect(settings, credential);
    assert.equal(first.kind, 'untrusted');
    assert.equal(passwordAttempts, 0);
    assert.equal(requests.length, 0);
    assert.equal((await connection.trust(first.challenge)).kind, 'connected');
    assert.equal(passwordAttempts, 1);
    assert.equal((await connection.backend.login({ username: 'owner', password: 'fixture-panel' })).kind, 'totp');
    assert.equal((await connection.backend.login({ totp_code: '123456' })).kind, 'logged-in');
    const snapshot = await connection.backend.snapshot();
    assert.deepEqual([snapshot.sourceCount, snapshot.liveCount, snapshot.relayCount], [2, 1, 1]);
    assert.equal(snapshot.resources.cpu, 18);
    assert.deepEqual(snapshot.events, [{ time: '', level: 'info', action: 'push' }]);
    connection.disconnect();
    assert.equal((await connection.connect(settings, credential)).kind, 'connected');
    assert.equal((await connection.backend.snapshot()).kind, 'login-required');
    assert.equal(passwordAttempts, 2);
    connection.disconnect();
    assert.equal((await connection.connect(settings, { privateKey: loginKey })).kind, 'connected');
    assert.equal(passwordAttempts, 2);
    connection.disconnect();
    const changedSavedPin = await connection.connect(settings, credential, 'other-saved-fingerprint');
    assert.equal(changedSavedPin.kind, 'changed');
    assert.equal(passwordAttempts, 2);
    await ssh.shutdown();
    ssh = localSsh(panelPort, () => passwordAttempts++);
    await listen(ssh.server, port);
    const changed = await connection.connect(settings, credential);
    assert.equal(changed.kind, 'changed');
    assert.equal(changed.expected, first.fingerprint);
    assert.equal(passwordAttempts, 2);
    assert(!String(await fs.readFile(trusted)).includes('fixture-ssh'));
  } finally {
    connection.disconnect();
    if (ssh?.server.address()) await ssh.shutdown();
    if (panel.listening) await close(panel);
    await fs.rm(trusted, { force: true });
    await fs.rm(trusted + '.new', { force: true });
    await fs.rmdir(directory);
  }
});
