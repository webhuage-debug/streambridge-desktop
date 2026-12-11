'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

async function check(ext) {
  assert(['dmg', 'exe', 'AppImage'].includes(ext), 'Unknown installer type');
  const files = fs.readdirSync('dist').filter(file => file.endsWith('.' + ext));
  assert.equal(files.length, 1, 'Expected exactly one installer in dist');
  const file = path.join('dist', files[0]);
  const size = fs.statSync(file).size;
  assert(size > 1024 * 1024, 'Installer is too small to contain Electron');
  const handle = fs.openSync(file, 'r');
  try {
    const marker = Buffer.alloc(16);
    fs.readSync(handle, marker, 0, marker.length, ext === 'dmg' ? size - 512 : 0);
    if (ext === 'exe') assert.equal(marker.subarray(0, 2).toString(), 'MZ');
    if (ext === 'dmg') assert.equal(marker.subarray(0, 4).toString(), 'koly');
    if (ext === 'AppImage') {
      assert.equal(marker.subarray(0, 4).toString('hex'), '7f454c46');
      assert.equal(marker.subarray(8, 11).toString('hex'), '414902');
    }
  } finally {
    fs.closeSync(handle);
  }
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  fs.writeFileSync(file + '.sha256', hash.digest('hex') + '  ' + files[0] + '\n');
  console.log('Validated ' + files[0]);
}

check(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
