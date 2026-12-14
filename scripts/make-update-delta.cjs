'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { gzipSync, gunzipSync } = require('node:zlib');
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
const { MAX_DELTA, rebuildInstaller } = require('../src/update-delta.cjs');

async function blocks(file, output) {
  await buildBlockMap(file, 'gzip', output);
  const { files: [map] } = JSON.parse(gunzipSync(await readFile(output)));
  let offset = map.offset;
  return map.sizes.map((length, i) => {
    const block = { offset, length, key: `${length}:${map.checksums[i]}` };
    offset += length;
    return block;
  });
}

async function makeDelta(base, target) {
  const fileName = /^(?:StreamGo|StreamBridge)-(\d+\.\d+\.\d+)-win-x64\.exe$/;
  const from = fileName.exec(path.basename(base))?.[1];
  const to = fileName.exec(path.basename(target))?.[1];
  assert(from && to && from !== to, 'Expected two different versions of the Windows installer');
  const temp = await mkdtemp(path.join(tmpdir(), 'streambridge-delta-'));
  try {
    const [baseBlocks, targetBlocks, oldBytes, newBytes] = await Promise.all([
      blocks(base, path.join(temp, 'base.map')), blocks(target, path.join(temp, 'target.map')), readFile(base), readFile(target),
    ]);
    const oldOffsets = new Map(baseBlocks.map(block => [block.key, block.offset]));
    const parts = [];
    let added = 0;
    for (const { offset, length, key } of targetBlocks) {
      const copyFrom = oldOffsets.get(key);
      if (copyFrom === undefined || !newBytes.subarray(offset, offset + length).equals(oldBytes.subarray(copyFrom, copyFrom + length))) {
        added += length;
        if (added > MAX_DELTA) return console.log('Delta skipped: too many changed bytes');
        parts.push(newBytes.subarray(offset, offset + length).toString('base64'));
      } else {
        const previous = parts.at(-1);
        if (Array.isArray(previous) && previous[0] + previous[1] === copyFrom) previous[1] += length;
        else parts.push([copyFrom, length]);
      }
    }
    const digest = bytes => createHash('sha256').update(bytes).digest('hex');
    const delta = Buffer.from(JSON.stringify({ baseSize: oldBytes.length, baseSha256: digest(oldBytes), parts }));
    const compressed = gzipSync(delta);
    if (compressed.length > MAX_DELTA || delta.length > 2 * MAX_DELTA || compressed.length >= newBytes.length / 2) {
      return console.log('Delta skipped: full package is preferable');
    }
    const temporary = path.join(temp, 'verified.delta.gz');
    await writeFile(temporary, compressed);
    const hash = createHash('sha256');
    for await (const chunk of rebuildInstaller(base, temporary, newBytes.length)) hash.update(chunk);
    assert.equal(hash.digest('hex'), digest(newBytes), 'Reassembled installer differs from target');
    const output = path.join(path.dirname(target), `${path.basename(target, '.exe')}-from-${from}.delta.gz`);
    await writeFile(output, compressed, { flags: 'wx' });
    console.log(`${from} → ${to}: ${compressed.length} / ${newBytes.length} bytes (${(compressed.length / newBytes.length * 100).toFixed(2)}%)`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

makeDelta(...process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
