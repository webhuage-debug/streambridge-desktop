'use strict';

const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const { stat, readFile } = require('node:fs/promises');
const { gunzip } = require('node:zlib');
const { promisify } = require('node:util');

const MAX_DELTA = 12 * 1024 * 1024;
const unzip = promisify(gunzip);

async function installerHash(file, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

async function* rebuildInstaller(basePath, deltaPath, targetSize, signal) {
  const compressed = await readFile(deltaPath, { signal });
  const { baseSize, baseSha256, parts } = JSON.parse(await unzip(compressed, { maxOutputLength: 2 * MAX_DELTA }));
  const base = await stat(basePath);
  if (!base.isFile() || !Number.isSafeInteger(baseSize) || baseSize !== base.size || baseSize > 512 * 1024 * 1024 ||
    !/^[0-9a-f]{64}$/.test(baseSha256) || !Array.isArray(parts) || parts.length > 50000 ||
    await installerHash(basePath, signal) !== baseSha256) throw new Error('Invalid update base');

  let written = 0;
  for (const part of parts) {
    signal?.throwIfAborted();
    if (typeof part === 'string') {
      const bytes = Buffer.from(part, 'base64');
      written += bytes.length;
      if (!bytes.length || written > targetSize) throw new Error('Invalid update data');
      yield bytes;
    } else {
      if (!Array.isArray(part) || part.length !== 2) throw new Error('Invalid update range');
      const [offset, length] = part;
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0 ||
        offset + length > baseSize || written + length > targetSize) throw new Error('Invalid update range');
      written += length;
      yield* createReadStream(basePath, { start: offset, end: offset + length - 1, signal });
    }
  }
  if (written !== targetSize) throw new Error('Invalid update size');
}

module.exports = { MAX_DELTA, installerHash, rebuildInstaller };
