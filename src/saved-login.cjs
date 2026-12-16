'use strict';

const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');

function profileId({ host, port, panelPort, username }) {
  return createHash('sha256').update(JSON.stringify([host, port, panelPort, username])).digest('hex');
}

class SavedLogin {
  constructor(filename, storage, platform = process.platform) {
    this.filename = filename;
    this.storage = storage;
    this.platform = platform;
    this.pending = Promise.resolve();
  }

  async available() {
    if (this.platform === 'linux') {
      return ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(this.storage.getSelectedStorageBackend()) &&
        this.storage.isEncryptionAvailable();
    }
    return this.storage.isAsyncEncryptionAvailable();
  }

  serial(operation) {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  save(profile) {
    return this.serial(async () => {
      const vault = await this.read();
      const id = profileId(profile.settings);
      vault.profiles = vault.profiles.filter(item => profileId(item.settings) !== id);
      vault.profiles.unshift(profile);
      vault.last = id;
      await this.write(vault);
    });
  }

  async write(vault) {
    if (!await this.available()) throw new Error('系统凭据库不可用。');
    const plaintext = JSON.stringify(vault);
    const encrypted = this.platform === 'linux' ? this.storage.encryptString(plaintext) :
      await this.storage.encryptStringAsync(plaintext);
    await fs.writeFile(this.filename + '.new', encrypted, { mode: 0o600 });
    await fs.rename(this.filename + '.new', this.filename);
  }

  async read() {
    let encrypted;
    try { encrypted = await fs.readFile(this.filename); }
    catch (error) {
      if (error.code === 'ENOENT') return { profiles: [], last: null };
      throw error;
    }
    if (!await this.available()) throw new Error('系统凭据库不可用。');
    const decoded = this.platform === 'linux' ? { result: this.storage.decryptString(encrypted) } :
      await this.storage.decryptStringAsync(encrypted);
    const data = JSON.parse(decoded.result);
    const profiles = data?.profiles ?? [data];
    if (!Array.isArray(profiles) || !profiles.every(profile => profile?.settings?.host && profile.ssh &&
      /^SHA256:[A-Za-z0-9+/]{43}$/.test(profile.fingerprint))) {
      throw new Error('已保存的登录记录不完整。');
    }
    const vault = { profiles, last: data.profiles ? data.last : profileId(data.settings) };
    if (decoded.shouldReEncrypt) await this.write(vault);
    return vault;
  }

  load(id) {
    return this.serial(async () => {
      const vault = await this.read();
      return vault.profiles.find(item => profileId(item.settings) === (id ?? vault.last)) ?? null;
    });
  }

  list() {
    return this.serial(async () => {
      const { profiles } = await this.read();
      return profiles.map(({ settings, name }) => ({
        id: profileId(settings), name: name || settings.host, host: settings.host, panelPort: settings.panelPort
      }));
    });
  }

  clear(id) {
    return this.serial(async () => {
      if (id !== undefined) {
        const vault = await this.read();
        const remaining = vault.profiles.filter(item => profileId(item.settings) !== id);
        if (remaining.length === vault.profiles.length) return;
        if (remaining.length) {
          await this.write({ profiles: remaining, last: vault.last === id ? null : vault.last });
          return;
        }
      }
      await fs.rm(this.filename, { force: true });
      await fs.rm(this.filename + '.new', { force: true });
    });
  }
}

module.exports = { SavedLogin, profileId };
