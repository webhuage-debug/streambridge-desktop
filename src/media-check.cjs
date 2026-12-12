'use strict';

const fs = require('node:fs/promises');
const unsupportedVideo = new Map([
  ['hvc1','H.265 / HEVC'], ['hev1','H.265 / HEVC'], ['dvh1','Dolby Vision / HEVC'], ['dvhe','Dolby Vision / HEVC'],
  ['av01','AV1'], ['vp09','VP9'], ['vp08','VP8'], ['vvc1','H.266 / VVC'], ['vvi1','H.266 / VVC'], ['mp4v','MPEG-4 Part 2'],
]);
const unsupportedAudio = new Map([
  ['ac-3','AC-3'], ['ec-3','E-AC-3'], ['ac-4','AC-4'], ['alac','ALAC'], ['Opus','Opus'], ['fLaC','FLAC'], ['.mp3','MP3'],
]);

// Identify known unsupported codecs without loading the media payload or claiming
// that a recognized container is decodable. The VPS still validates each upload.
async function checkMediaCodec(filename, size) {
  const file = await fs.open(filename, 'r');
  let boxesRemaining = 1024;
  async function read(offset, length) {
    const data = Buffer.alloc(length);
    if ((await file.read(data, 0, length, offset)).bytesRead !== length) throw new Error('Incomplete MP4 box');
    return data;
  }
  async function* boxes(start, end) {
    while (start + 8 <= end) {
      if (--boxesRemaining < 0) throw new Error('MP4 box limit reached');
      const header = await read(start, 8);
      let length = header.readUInt32BE(0);
      let headerSize = 8;
      if (length === 1) {
        const largeSize = (await read(start + 8, 8)).readBigUInt64BE();
        if (largeSize > BigInt(end - start)) throw new Error('Invalid MP4 box length');
        length = Number(largeSize);
        headerSize = 16;
      } else if (length === 0) {
        length = end - start;
      }
      if (length < headerSize || length > end - start) throw new Error('Invalid MP4 box length');
      yield { type:header.toString('latin1',4), start:start + headerSize, end:start + length };
      start += length;
    }
  }
  async function child(parent, name) {
    if (!parent) return null;
    for await (const box of boxes(parent.start,parent.end)) {
      if (box.type === name) return box;
    }
    return null;
  }
  try {
    const movie = await child({start:0,end:size},'moov');
    if (!movie) return '';
    for await (const track of boxes(movie.start,movie.end)) {
      if (track.type !== 'trak') continue;
      const media = await child(track,'mdia');
      const handler = await child(media,'hdlr');
      if (!handler || handler.start + 12 > handler.end) continue;
      const kind = (await read(handler.start + 8,4)).toString('latin1');
      if (kind !== 'vide' && kind !== 'soun') continue;
      const table = await child(await child(media,'minf'),'stbl');
      const descriptions = await child(table,'stsd');
      if (!descriptions || descriptions.start + 8 > descriptions.end) continue;
      const count = (await read(descriptions.start + 4,4)).readUInt32BE();
      let index = 0;
      for await (const entry of boxes(descriptions.start + 8,descriptions.end)) {
        if (index++ >= count) break;
        if (kind === 'vide' && unsupportedVideo.has(entry.type)) {
          return '检测到 ' + unsupportedVideo.get(entry.type) + ' 视频。请把视频编码转换为 H.264 后再上传。';
        }
        if (kind === 'soun' && unsupportedAudio.has(entry.type)) {
          return '检测到 ' + unsupportedAudio.get(entry.type) + ' 音轨。请改为 AAC 音轨或导出无声视频。';
        }
      }
    }
    return '';
  } catch {
    return '';
  } finally {
    await file.close();
  }
}

module.exports = { checkMediaCodec };
