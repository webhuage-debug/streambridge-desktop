'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { SavedLogin } = require('../src/saved-login.cjs');

test('remembered login is written through system storage and can be forgotten', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-saved-login-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mock = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from(value, 'utf8').reverse(),
    decryptStringAsync: async value => ({ result: value.reverse().toString('utf8') }),
  };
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
