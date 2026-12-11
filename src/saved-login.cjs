'use strict';

const fs = require('node:fs/promises');

class SavedLogin {
  constructor(filename, storage, platform = process.platform) {
    this.filename = filename;
    this.storage = storage;
    this.platform = platform;
  }

  async available() {
    if (this.platform === 'linux') {
      return ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(this.storage.getSelectedStorageBackend()) &&
        this.storage.isEncryptionAvailable();
    }
    return this.storage.isAsyncEncryptionAvailable();
  }

  async save(profile) {
    if (!await this.available()) throw new Error('系统凭据库不可用。');
    const plaintext = JSON.stringify(profile);
    const encrypted = this.platform === 'linux' ? this.storage.encryptString(plaintext) :
      await this.storage.encryptStringAsync(plaintext);
    await fs.writeFile(this.filename + '.new', encrypted, { mode: 0o600 });
    await fs.rename(this.filename + '.new', this.filename);
  }

  async load() {
    let encrypted;
    try { encrypted = await fs.readFile(this.filename); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (!await this.available()) throw new Error('系统凭据库不可用。');
    const decoded = this.platform === 'linux' ? { result: this.storage.decryptString(encrypted) } :
      await this.storage.decryptStringAsync(encrypted);
    const profile = JSON.parse(decoded.result);
    if (!profile?.settings || !profile.ssh || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(profile.fingerprint)) {
      throw new Error('已保存的登录记录不完整。');
    }
    if (decoded.shouldReEncrypt) await this.save(profile);
    return profile;
  }

  async clear() {
    await fs.rm(this.filename, { force: true });
    await fs.rm(this.filename + '.new', { force: true });
  }
}

module.exports = { SavedLogin };
