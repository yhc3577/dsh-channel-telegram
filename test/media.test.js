import test from 'node:test';
import assert from 'node:assert/strict';

import { createContentBuilder, mediaSpecOf } from '../lib/media.js';

test('describes photo, image document, voice, audio, video and video note', () => {
  assert.equal(mediaSpecOf({ photo: [{ file_id: 'a', file_size: 1 }, { file_id: 'b', file_size: 2 }] }).fileId, 'b');
  assert.equal(mediaSpecOf({ document: { file_id: 'd', mime_type: 'image/png', file_name: 'x.png' } }).kind, 'image');
  assert.equal(mediaSpecOf({ document: { file_id: 'd', mime_type: 'application/pdf' } }).kind, 'file');
  assert.equal(mediaSpecOf({ voice: { file_id: 'v' } }).name, 'voice.ogg');
  assert.equal(mediaSpecOf({ audio: { file_id: 'a' } }).name, 'audio');
  assert.equal(mediaSpecOf({ video: { file_id: 'v' } }).name, 'video.mp4');
  assert.equal(mediaSpecOf({ video_note: { file_id: 'n' } }).name, 'video-note.mp4');
  assert.equal(mediaSpecOf({ text: 'hi' }), undefined);
});

test('builds text and media blocks in order and rejects missing attachments or oversize files', async () => {
  const client = {
    call: async () => ({ file_path: 'files/x' }),
    downloadFile: async () => Buffer.from('data'),
  };
  const saved = [];
  const attachments = {
    saveImage: async (input) => {
      saved.push(['image', input]);
      return { attachmentId: 'img', mediaType: input.mediaType, bytes: 4, width: 1, height: 1 };
    },
    saveFile: async (input) => {
      saved.push(['file', input]);
      return { attachmentId: 'file', name: input.name, bytes: 4 };
    },
  };
  const build = createContentBuilder({ client, getAttachments: () => attachments, maxMediaBytes: 100 });
  const blocks = await build([
    { caption: 'cap', photo: [{ file_id: 'p', file_size: 4 }] },
    { document: { file_id: 'd', file_name: 'x.pdf' } },
  ]);
  assert.equal(blocks[0].text, 'cap');
  assert.equal(blocks[1].type, 'image');
  assert.equal(blocks[2].type, 'text');
  assert.equal(blocks[3].type, 'file');
  assert.equal(saved.length, 2);

  const missing = createContentBuilder({ client, getAttachments: () => undefined, maxMediaBytes: 100 });
  await assert.rejects(() => missing({ photo: [{ file_id: 'p' }] }), /attachments/);
  const tooBig = createContentBuilder({ client, getAttachments: () => attachments, maxMediaBytes: 2 });
  await assert.rejects(() => tooBig({ photo: [{ file_id: 'p', file_size: 10 }] }), /文件过大/);
});
