/**
 * Telegram media → Agent content blocks.
 *
 * The Bot API client and attachment lookup are injected so this module stays
 * free of Cordis and can be tested with fakes.
 *
 * @module dsh-channel-telegram/media
 */

import { cleanLoneSurrogates } from './sanitize.js';

/** Telegram media fields → one download description; text-only messages return undefined. */
export function mediaSpecOf(message) {
  const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    if (typeof largest?.file_id !== 'string') return undefined;
    return {
      fileId: largest.file_id,
      kind: 'image',
      mediaType: 'image/jpeg',
      name: 'photo.jpg',
      size: largest.file_size,
    };
  }
  const document = message.document;
  if (document && typeof document.file_id === 'string') {
    const mime = typeof document.mime_type === 'string' ? document.mime_type.toLowerCase() : '';
    const isImage = imageTypes.has(mime);
    return {
      fileId: document.file_id,
      kind: isImage ? 'image' : 'file',
      ...(isImage ? { mediaType: mime } : {}),
      name: typeof document.file_name === 'string' && document.file_name !== '' ? document.file_name : 'document',
      size: document.file_size,
    };
  }
  if (message.voice && typeof message.voice.file_id === 'string') {
    return { fileId: message.voice.file_id, kind: 'file', name: 'voice.ogg', size: message.voice.file_size };
  }
  if (message.audio && typeof message.audio.file_id === 'string') {
    return {
      fileId: message.audio.file_id,
      kind: 'file',
      name: typeof message.audio.file_name === 'string' && message.audio.file_name !== '' ? message.audio.file_name : 'audio',
      size: message.audio.file_size,
    };
  }
  if (message.video && typeof message.video.file_id === 'string') {
    return {
      fileId: message.video.file_id,
      kind: 'file',
      name: typeof message.video.file_name === 'string' && message.video.file_name !== '' ? message.video.file_name : 'video.mp4',
      size: message.video.file_size,
    };
  }
  if (message.video_note && typeof message.video_note.file_id === 'string') {
    return { fileId: message.video_note.file_id, kind: 'file', name: 'video-note.mp4', size: message.video_note.file_size };
  }
  return undefined;
}

/**
 * Create the content builder for one channel. `buildContent(input)` accepts
 * one Telegram message or an array (an album) and returns Agent content blocks.
 * It runs inside the per-chat queue, so downloads and attachment writes keep
 * message order.
 *
 * @param {object} options
 * @param {object} options.client - Telegram client with `call` and `downloadFile`.
 * @param {() => object | undefined} options.getAttachments - Attachment store lookup.
 * @param {number} [options.maxMediaBytes] - per-file byte cap.
 */
export function createContentBuilder({ client, getAttachments, maxMediaBytes = 20 * 1024 * 1024 }) {
  return async function buildContent(input) {
    const messages = Array.isArray(input) ? input : [input];
    // Albums arrive as several messages: fetch/store them concurrently, then
    // flatten in message order so the prompt keeps the user's order.
    const perMessage = await Promise.all(messages.map(async (message) => {
      const blocks = [];
      const text = typeof message.text === 'string' ? cleanLoneSurrogates(message.text).trim() : '';
      const caption = typeof message.caption === 'string' ? cleanLoneSurrogates(message.caption).trim() : '';
      const media = mediaSpecOf(message);
      if (text) blocks.push({ type: 'text', text });
      if (caption) blocks.push({ type: 'text', text: caption });
      if (media === undefined) return blocks;
      const attachments = getAttachments();
      if (attachments === undefined) {
        throw new Error('当前 profile 没有附件服务（attachments），无法接收图片或文件');
      }
      if (typeof media.size === 'number' && media.size > maxMediaBytes) {
        throw new Error(`文件过大：${media.size} 字节，超过上限 ${maxMediaBytes} 字节`);
      }
      const file = await client.call('getFile', { file_id: media.fileId });
      if (typeof file?.file_path !== 'string' || file.file_path === '') {
        throw new Error('Telegram getFile 没有返回 file_path');
      }
      const data = await client.downloadFile(file.file_path);
      if (data.length > maxMediaBytes) {
        throw new Error(`文件过大：${data.length} 字节，超过上限 ${maxMediaBytes} 字节`);
      }
      if (media.kind === 'image') {
        const ref = await attachments.saveImage({ data, mediaType: media.mediaType, name: media.name });
        if (!text && !caption) blocks.push({ type: 'text', text: `用户发送了图片：${media.name}` });
        blocks.push({ type: 'image', attachment: ref });
      } else {
        const ref = await attachments.saveFile({ data, name: media.name });
        if (!text && !caption) blocks.push({ type: 'text', text: `用户发送了文件：${media.name}` });
        blocks.push({ type: 'file', attachment: ref });
      }
      return blocks;
    }));
    return perMessage.flat();
  };
}
