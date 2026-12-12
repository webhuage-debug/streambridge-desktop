'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { checkMediaCodec } = require('../src/media-check.cjs');

function box(name, ...children) {
  const body = Buffer.concat(children);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length);
  header.write(name,4,'latin1');
  return Buffer.concat([header,body]);
}

function track(handler, codec) {
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32BE(1,4);
  return box('trak',box('mdia',
    box('hdlr',Buffer.alloc(8),Buffer.from(handler)),
    box('minf',box('stbl',box('stsd',prefix,box(codec))))
  ));
}

test('preflight recognizes HEVC and non-AAC audio, leaving other media to the server', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'sb-media-check-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const filename = path.join(dir,'video.mp4');
  async function check(...parts) {
    const data = Buffer.concat(parts);
    await fs.writeFile(filename,data);
    return checkMediaCodec(filename,data.length);
  }
  assert.match(await check(box('mdat',Buffer.alloc(500)),box('moov',track('vide','hvc1'),track('soun','mp4a'))),/H\.265/);
  assert.match(await check(box('moov',track('vide','avc1'),track('soun','Opus'))),/Opus/);
  assert.equal(await check(box('moov',track('vide','avc1'),track('soun','mp4a'))),'');
  assert.equal(await check(Buffer.from('malformed media')),'');
});
