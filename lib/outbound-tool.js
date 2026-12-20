/**
 * The `telegram_send_file` Agent tool: send one local file or image back to
 * the Telegram chat that owns the Agent.
 *
 * @module dsh-channel-telegram/outbound-tool
 */

import { readFile, stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';

/**
 * Build the tool definition registered on a channel Agent's scoped tools.
 * @param {object} options
 * @param {object} options.client - Telegram client with `uploadFile`.
 * @param {string} options.chatId - Telegram chat that receives the file.
 * @param {string} options.cwd - Channel working directory for relative paths.
 * @param {number} [options.maxMediaBytes] - per-file byte cap.
 */
export function createSendFileTool({ client, chatId, cwd, maxMediaBytes = 20 * 1024 * 1024 }) {
  return {
    name: 'telegram_send_file',
    description: 'Send one existing local file or image to the current Telegram chat so the user receives it directly in the conversation. Use for reports, charts, screenshots, or other deliverables; prefer your final text reply when it suffices.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          description: 'Path of an existing regular file. Relative paths use the Session working directory.',
        },
        caption: {
          type: 'string',
          description: 'Optional short caption shown with the file, at most 1024 characters.',
        },
        kind: {
          type: 'string',
          enum: ['document', 'photo'],
          description: 'Use photo for images that should render inline; document for everything else.',
        },
      },
      required: ['path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messageId: { type: 'integer' },
          kind: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['messageId', 'kind', 'path'],
      },
      render: (_args, value) => [{ type: 'text', text: `Sent ${value.path} to Telegram (message ${value.messageId}).` }],
    },
    async execute(args) {
      const rawPath = typeof args?.path === 'string' ? args.path.trim() : '';
      if (rawPath === '') throw new Error('path must be a non-empty string');
      const target = resolve(cwd, rawPath);
      const info = await stat(target);
      if (!info.isFile()) throw new Error(`not a regular file: ${rawPath}`);
      if (info.size > maxMediaBytes) {
        throw new Error(`file is too large: ${info.size} bytes (limit ${maxMediaBytes})`);
      }
      const data = await readFile(target);
      const image = /^\.(jpe?g|png|webp|gif)$/i.test(extname(target));
      // Telegram's sendPhoto accepts up to 10MB; larger images go as documents.
      const kind = args?.kind === 'photo' && image && info.size <= 10 * 1024 * 1024 ? 'photo' : 'document';
      const result = await client.uploadFile(chatId, {
        data,
        filename: basename(target),
        caption: typeof args?.caption === 'string' ? args.caption : undefined,
        kind,
      });
      return { messageId: result?.message_id, kind, path: rawPath };
    },
  };
}
