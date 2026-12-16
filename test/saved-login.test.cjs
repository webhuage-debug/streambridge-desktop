'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { SavedLogin, profileId } = require('../src/saved-login.cjs');

const mock = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async value => Buffer.from(value, 'utf8').reverse(),
  decryptStringAsync: async value => ({ result: value.reverse().toString('utf8') }),
};

test('remembered login is written through system storage and can be forgotten', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-saved-login-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'login.bin');
  const vault = new SavedLogin(file, mock, 'win32');
  const fixture = { settings:{host:'127.0.0.1'}, fingerprint:'SHA256:'+'A'.repeat(43),
    ssh:{auth:'password',password:'fixture-ssh-password'}, session:{token:'fixture-token',instance:'fixture'} };
  assert.equal(await vault.load(), null);
  await vault.save(fixture);
  assert(!String(await fs.readFile(file)).includes(fixture.ssh.password));
  assert.deepEqual(await vault.load(),fixture);
  const weakLinux = new SavedLogin(file, {getSelectedStorageBackend:() => 'basic_text'}, 'linux');
  await assert.rejects(weakLinux.save(fixture), /系统凭据库不可用/);
  await vault.clear();
  assert.equal(await vault.load(), null);
});

test('migrates a single remembered VPS and keeps credentials and removal independent', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-saved-vps-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'login.bin');
  const vault = new SavedLogin(file, mock, 'win32');
  const first = { settings: { host: 'first.example', port: 22, panelPort: 15301, username: 'root' },
    fingerprint: 'SHA256:' + 'A'.repeat(43), ssh: { auth: 'password', password: 'first-ssh' },
    session: { token: 'first-session' } };
  const second = { settings: { ...first.settings, host: 'second.example' }, name: '公司 VPS',
    fingerprint: 'SHA256:' + 'B'.repeat(43), ssh: { auth: 'password', password: 'second-ssh' },
    session: { token: 'second-session' } };
  const third = { ...second, name: '第二套服务', settings: { ...second.settings, panelPort: 15302 } };
  const firstId = profileId(first.settings);
  const secondId = profileId(second.settings);
  await fs.writeFile(file, await mock.encryptStringAsync(JSON.stringify(first)));
  assert.deepEqual(await vault.load(), first);
  await Promise.all([vault.save(second), vault.save(third)]);
  assert.deepEqual(await vault.load(firstId), first);
  assert.deepEqual(await vault.load(secondId), second);
  assert.deepEqual(await vault.load(), third);
  assert.deepEqual(await vault.list(), [third, second, first].map(({ settings, name }) => ({
    id: profileId(settings), name: name || settings.host, host: settings.host, panelPort: settings.panelPort
  })));
  await vault.clear(secondId);
  assert.equal(await vault.load(secondId), null);
  assert.deepEqual(await vault.load(firstId), first);
  assert.deepEqual(await vault.load(), third);
  await vault.clear(profileId(third.settings));
  assert.equal(await vault.load(), null);
  assert.deepEqual(await vault.load(firstId), first);
});
