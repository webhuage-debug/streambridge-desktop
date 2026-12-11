'use strict';

const { parse } = require('parse5');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const extensions = ['mp4','mov','mkv','flv','avi','ts','webm','m4v'];
const attr = (node, key) => node.attrs?.find(item => item.name === key)?.value;
function* elements(root, tag) {
  for (const child of root.childNodes ?? []) {
    if (child.tagName === tag) yield child;
    yield* elements(child, tag);
  }
}
function label(node) {
  return node.childNodes.filter(child => child.nodeName === '#text')
    .map(child => child.value).join('').trim().slice(0, 120);
}

// Read only display fields from the upstream video form. Never execute its scripts.
function parseWorkspace(html) {
  const doc = parse(html);
  const form = [...elements(doc, 'form')].find(node => attr(node, 'id') === 'upload-form');
  const select = form && [...elements(form, 'select')].find(node => attr(node, 'name') === 'push_target_id');
  if (!select) throw new Error('后台未返回视频任务表单。');
  const targets = [...elements(select, 'option')].map(node => ({ id: attr(node,'value'), name: label(node) }))
    .filter(item => /^[1-9]\d*$/.test(item.id));
  const tasks = [];
  for (const row of elements(doc, 'tr')) {
    const id = attr(row, 'data-id');
    if (!/^[1-9]\d*$/.test(id) || attr(row,'id') !== 'vp-' + id) continue;
    const cells = row.childNodes.filter(child => child.tagName === 'td');
    const status = [...elements(row,'span')].find(node => attr(node,'id') === 'vp-status-' + id);
    if (!status || cells.length < 7) throw new Error('无法识别任务行。');
    tasks.push({ id, name: label(cells[1]), target: label(cells[4]), status: label(status) });
  }
  const admin = [...elements(doc, 'a')].some(node => attr(node,'href') === '/targets');
  return { tasks, targets, admin };
}

function multipart(file, onProgress) {
  const ext = path.extname(file.name).slice(1).toLowerCase();
  if (!extensions.includes(ext) || !Number.isSafeInteger(file.size) || file.size < 1) {
    throw new Error('请选择有效的视频文件。');
  }
  const boundary = 'streambridge-' + randomUUID();
  const head = Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="video.' +
    ext + '"\r\nContent-Type: application/octet-stream\r\n\r\n');
  const tail = Buffer.from('\r\n--' + boundary + '--\r\n');
  async function* chunks() {
    yield head;
    let sent = 0;
    let previous = -1;
    for await (const chunk of fs.createReadStream(file.path, { end: file.size - 1 })) {
      sent += chunk.length;
      yield chunk;
      const percent = Math.floor(sent * 100 / file.size);
      if (previous !== percent) onProgress(percent);
      previous = percent;
    }
    if (sent !== file.size) throw new Error('视频文件已变化。');
    yield tail;
  }
  return { stream: Readable.from(chunks()), length: head.length + file.size + tail.length, boundary };
}

function targetForm(input) {
  const name = input?.name?.trim();
  const rtmp_url = input?.url?.trim();
  const stream_key = input?.key?.trim();
  if (!name || name.length > 100 || !stream_key || stream_key.length > 4096 ||
      !rtmp_url || rtmp_url.length > 2048 || !/^rtmps?:\/\/[^\s]+$/i.test(rtmp_url) || !URL.canParse(rtmp_url)) {
    throw new Error('请填写目标名称、有效的 RTMP 或 RTMPS 地址及流密钥。');
  }
  return { name, rtmp_url, stream_key };
}

module.exports = { parseWorkspace, extensions, multipart, targetForm };
