/**
 * Telegram Bot API transport. Kept free of Cordis so retry and timeout policy
 * can be tested with injected request and sleep functions.
 *
 * @module dsh-channel-telegram/telegram-client
 */

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';

import { formatTelegramMessages } from './markdown.js';

const TRANSIENT_RE = /ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|socket hang up|socket disconnected|secure TLS connection|Client network socket|timed out|请求超时/i;
const MAX_ATTEMPTS = 3;

const cancelledError = () => {
  const error = new Error('channel-telegram: 请求已取消');
  error.code = 'ABORT_ERR';
  return error;
};

const timeoutError = (timeoutMs) => {
  const error = new Error(`channel-telegram: 请求超时：${timeoutMs}ms`);
  error.code = 'ETIMEDOUT';
  return error;
};

/** Split long replies on line boundaries so Telegram accepts every part. */
export function splitMessage(text, limit) {
  if (text.length <= limit) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut <= 0) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Whether an error represents a connection-level failure worth retrying.
 * Strings are accepted for the original message-based classification; Error
 * objects also expose their `code` without requiring it to appear in text.
 */
export function isTransientError(error) {
  const code = typeof error === 'object' && error !== null ? error.code : undefined;
  if (['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED'].includes(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_RE.test(message);
}

/**
 * Retry delay for one failed attempt. Telegram's retry_after is authoritative:
 * waiting less than requested would just produce another rate-limit response.
 */
export function retryDelayMs(error, attempt) {
  if (error?.errorCode === 429) {
    const seconds = Number.isFinite(error.retryAfter) && error.retryAfter >= 0 ? error.retryAfter : 60;
    return seconds * 1000;
  }
  return 400 * (attempt + 1);
}

/** Long polls need time for Telegram's own timeout plus a network margin. */
export function requestTimeoutMs(method, config) {
  if (method === 'getUpdates') return (config.pollTimeoutSeconds + 10) * 1000;
  return config.requestTimeoutMs ?? 15000;
}

/**
 * HTTPS agent that tunnels through an HTTP CONNECT proxy.
 *
 * Keeping the tunnel local to this plugin avoids process-wide proxy settings.
 * Keep-alive is disabled because proxies commonly close idle CONNECT tunnels;
 * reusing such a socket fails later during the TLS handshake.
 */
class TunnelAgent extends https.Agent {
  constructor(proxyUrl) {
    // Reuse TLS tunnels: a new CONNECT + TLS handshake through a local proxy
    // costs ~0.5s, which is significant for streaming edits and reactions.
    // Stale idle tunnels surface as ECONNRESET and are retried by call().
    super({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 8, maxFreeSockets: 4 });
    this.proxy = new URL(proxyUrl);
  }

  createConnection(options, callback) {
    let settled = false;
    const finish = (error, socket) => {
      if (settled) return;
      settled = true;
      callback(error, socket);
    };
    const tunnel = http.request({
      host: this.proxy.hostname,
      port: Number(this.proxy.port || 80),
      method: 'CONNECT',
      path: `${options.host}:${options.port}`,
      headers: { host: `${options.host}:${options.port}` },
    });
    tunnel.once('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`channel-telegram: 代理 CONNECT 失败：HTTP ${response.statusCode}`));
        return;
      }
      const secure = tls.connect({ socket, servername: options.host }, () => finish(null, secure));
      secure.once('error', (error) => finish(error, undefined));
    });
    tunnel.once('error', (error) => finish(error, undefined));
    tunnel.end();
  }
}

/** Sleep without keeping shutdown hostage to a long Telegram retry_after. */
function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(cancelledError());
  return new Promise((resolveSleep, rejectSleep) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      rejectSleep(cancelledError());
    };
    const timer = setTimeout(() => {
      cleanup();
      resolveSleep();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * One real HTTP(S) request with an absolute per-attempt deadline. Node's
 * socket timeout remains enabled as a second guard, but this timer also covers
 * connection setup and a response that never finishes.
 */
function defaultRequest(options, signal) {
  const { method, url, body, timeoutMs, agent } = options;
  const contentType = options.contentType ?? 'application/json';
  return new Promise((resolveRequest, rejectRequest) => {
    if (signal?.aborted) {
      rejectRequest(cancelledError());
      return;
    }
    const parsedUrl = new URL(url);
    const transport = parsedUrl.protocol === 'http:' ? http : https;
    let request;
    let timer;
    let settled = false;
    let onAbort;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    };
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error !== undefined) rejectRequest(error);
      else resolveRequest(value);
    };

    request = transport.request({
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === 'http:' ? 80 : 443),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        'content-type': contentType,
        'content-length': Buffer.byteLength(body),
      },
      ...(agent === undefined ? {} : { agent }),
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => settle(undefined, {
        statusCode: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      response.on('aborted', () => {
        const error = new Error(`channel-telegram: Telegram ${method} 响应中断`);
        error.code = 'ECONNRESET';
        settle(error);
      });
      response.on('error', (error) => settle(error));
    });

    onAbort = () => request.destroy(cancelledError());
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => request.destroy(timeoutError(timeoutMs)), timeoutMs);
    request.on('timeout', () => request.destroy(timeoutError(timeoutMs)));
    request.on('error', (error) => settle(signal?.aborted ? cancelledError() : error));
    request.end(body);
  });
}

/**
 * One real HTTP(S) GET whose response is binary (a Bot API file download).
 * Shares the proxy tunnel, per-attempt deadline, and abort semantics of
 * {@link defaultRequest}.
 */
function defaultDownload(options, signal) {
  const { url, timeoutMs, agent } = options;
  return new Promise((resolveRequest, rejectRequest) => {
    if (signal?.aborted) {
      rejectRequest(cancelledError());
      return;
    }
    const parsedUrl = new URL(url);
    const transport = parsedUrl.protocol === 'http:' ? http : https;
    let request;
    let timer;
    let settled = false;
    let onAbort;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    };
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error !== undefined) rejectRequest(error);
      else resolveRequest(value);
    };

    request = transport.request({
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === 'http:' ? 80 : 443),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'GET',
      timeout: timeoutMs,
      headers: {},
      ...(agent === undefined ? {} : { agent }),
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => settle(undefined, {
        statusCode: response.statusCode ?? 0,
        body: Buffer.concat(chunks),
      }));
      response.on('aborted', () => {
        const error = new Error('channel-telegram: 下载 Telegram 文件响应中断');
        error.code = 'ECONNRESET';
        settle(error);
      });
      response.on('error', (error) => settle(error));
    });

    onAbort = () => request.destroy(cancelledError());
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => request.destroy(timeoutError(timeoutMs)), timeoutMs);
    request.on('timeout', () => request.destroy(timeoutError(timeoutMs)));
    request.on('error', (error) => settle(signal?.aborted ? cancelledError() : error));
    request.end();
  });
}

/** Telegram rejected our formatting, not the chat or message content itself. */
const isEntityParseError = (error) => error?.errorCode === 400
  && /can't parse entities|can't find end tag|unsupported (?:start|end) tag/i.test(error?.message ?? '');

/**
 * Bind Bot API methods to a JSON-over-HTTP(S) client.
 *
 * `deps.request` receives `{ method, url, body, timeoutMs, agent }` and returns
 * `{ statusCode, body }`. Transient send retries are at-least-once: if a server
 * processed sendMessage but its response was lost, Telegram may show a duplicate.
 */
export function createTelegramClient(config, signal, deps = {}) {
  const agent = config.proxy ? new TunnelAgent(config.proxy) : undefined;
  const request = deps.request ?? ((options) => defaultRequest(options, signal));
  const downloadRequest = deps.download ?? ((options) => defaultDownload(options, signal));
  const sleep = deps.sleep ?? ((ms) => abortableSleep(ms, signal));

  const callBody = async (method, body, contentType, timeoutOverrideMs) => {
    let lastError;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      try {
        const response = await request({
          method,
          url: `${config.apiBase}/bot${config.botToken}/${method}`,
          body,
          contentType,
          timeoutMs: timeoutOverrideMs ?? requestTimeoutMs(method, config),
          agent,
        });
        let parsed;
        try {
          parsed = JSON.parse(response.body);
        } catch {
          parsed = undefined;
        }
        if (parsed?.ok === true) return parsed.result;
        const description = parsed?.description ?? `HTTP ${response.statusCode}`;
        const error = new Error(`channel-telegram: Telegram ${method} 失败：${description}`);
        error.errorCode = parsed?.error_code ?? response.statusCode;
        error.retryAfter = parsed?.parameters?.retry_after;
        error.statusCode = response.statusCode;
        throw error;
      } catch (error) {
        lastError = error;
        if (signal?.aborted || attempt === MAX_ATTEMPTS - 1) throw error;
        const serverFailure = Number.isFinite(error?.errorCode) && error.errorCode >= 500 && error.errorCode <= 599;
        const retryable = error?.errorCode === 429 || serverFailure || isTransientError(error);
        if (!retryable) throw error;
        await sleep(retryDelayMs(error, attempt));
        if (signal?.aborted) throw cancelledError();
      }
    }
    throw lastError;
  };
  const call = (method, payload) => callBody(method, JSON.stringify(payload ?? {}), 'application/json');

  /** Guess a content type for a file upload from its extension. */
  const contentTypeFor = (filename) => {
    const lower = String(filename ?? '').toLowerCase();
    if (/\.(jpe?g)$/.test(lower)) return 'image/jpeg';
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.pdf')) return 'application/pdf';
    if (lower.endsWith('.txt')) return 'text/plain';
    if (lower.endsWith('.json')) return 'application/json';
    return 'application/octet-stream';
  };

  /**
   * Upload one file as a Telegram photo or document via multipart/form-data.
   * Retries use the same transient/429 policy as ordinary Bot API calls.
   */
  const uploadFile = async (chatId, { data, filename, caption, kind = 'document' }) => {
    const boundary = `----dshTelegram${randomUUID().replaceAll('-', '')}`;
    const field = kind === 'photo' ? 'photo' : 'document';
    const safeName = String(filename || 'file').replace(/["\r\n]/g, '_');
    const mime = contentTypeFor(safeName);
    const parts = [];
    const fieldPart = (name, value) => Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    );
    parts.push(fieldPart('chat_id', String(chatId)));
    if (caption !== undefined && String(caption).trim() !== '') {
      parts.push(fieldPart('caption', String(caption).slice(0, 1024)));
    }
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`,
    ));
    parts.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    return callBody(
      kind === 'photo' ? 'sendPhoto' : 'sendDocument',
      Buffer.concat(parts),
      `multipart/form-data; boundary=${boundary}`,
      Math.max(requestTimeoutMs(kind === 'photo' ? 'sendPhoto' : 'sendDocument', config), 120_000),
    );
  };

  /**
   * Download a Bot API file by its `getFile` path. The URL carries the bot
   * token, so it is never logged. Uses the same proxy tunnel and hard timeout
   * as ordinary Bot API calls.
   */
  const downloadFile = async (filePath) => {
    const url = `${config.apiBase}/file/bot${config.botToken}/${filePath}`;
    let lastError;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      try {
        const response = await downloadRequest({ url, timeoutMs: requestTimeoutMs('getFile', config), agent });
        if (response.statusCode === 200) return response.body;
        const error = new Error(`channel-telegram: 下载 Telegram 文件失败：HTTP ${response.statusCode}`);
        error.errorCode = response.statusCode;
        error.statusCode = response.statusCode;
        throw error;
      } catch (error) {
        lastError = error;
        if (signal?.aborted || attempt === MAX_ATTEMPTS - 1) throw error;
        const serverFailure = Number.isFinite(error?.errorCode) && error.errorCode >= 500 && error.errorCode <= 599;
        const retryable = error?.errorCode === 429 || serverFailure || isTransientError(error);
        if (!retryable) throw error;
        await sleep(retryDelayMs(error, attempt));
        if (signal?.aborted) throw cancelledError();
      }
    }
    throw lastError;
  };

  const formatMessages = (text, limit) => {
    try {
      return formatTelegramMessages(text, limit);
    } catch {
      // Delivery is more important than presentation: a formatter regression
      // must never suppress the answer itself.
      return [{ text: undefined, plain: String(text) }];
    }
  };

  const sendFormattedChunk = async (chatId, message, limit, extra = {}) => {
    if (message.text !== undefined) {
      try {
        await call('sendMessage', { chat_id: chatId, text: message.text, parse_mode: 'HTML', ...extra });
        return;
      } catch (error) {
        if (!isEntityParseError(error)) throw error;
      }
    }
    // Telegram entity errors mean the formatted message was not accepted.
    // Retry only that part without parse_mode; other 400 errors still throw.
    const parts = splitMessage(message.plain, limit);
    for (let index = 0; index < parts.length; index += 1) {
      await call('sendMessage', { chat_id: chatId, text: parts[index], ...(index === 0 ? extra : {}) });
    }
  };

  const sendText = async (chatId, text, options = {}) => {
    const limit = Math.floor(config.maxMessageChars);
    const messages = formatMessages(text, limit);
    let first = true;
    for (const message of messages) {
      // Reply markup belongs to the first chunk only; later chunks are a
      // continuation of the same answer.
      const extra = first
        ? {
            ...(options.replyMarkup === undefined ? {} : { reply_markup: options.replyMarkup }),
            ...(options.replyToMessageId === undefined
              ? {}
              : { reply_parameters: { message_id: options.replyToMessageId } }),
          }
        : {};
      first = false;
      await sendFormattedChunk(chatId, message, limit, extra);
    }
  };

  const editFormattedChunk = async (chatId, messageId, message, limit) => {
    if (message.text !== undefined) {
      try {
        await call('editMessageText', { chat_id: chatId, message_id: messageId, text: message.text, parse_mode: 'HTML' });
        return;
      } catch (error) {
        if (!isEntityParseError(error)) {
          if (/message is not modified/i.test(error?.message ?? '')) return;
          throw error;
        }
      }
    }
    const parts = splitMessage(message.plain, limit);
    await call('editMessageText', { chat_id: chatId, message_id: messageId, text: parts[0] });
    for (let index = 1; index < parts.length; index += 1) {
      await call('sendMessage', { chat_id: chatId, text: parts[index] });
    }
  };

  /**
   * Replace an existing (preview) message with the formatted final answer.
   * The first chunk edits that message; remaining chunks are sent as new
   * messages. Returns false when the existing message cannot be edited, so the
   * caller can delete it and fall back to sendText.
   */
  const replaceMessage = async (chatId, messageId, text) => {
    const limit = Math.floor(config.maxMessageChars);
    const messages = formatMessages(text, limit);
    if (messages.length === 0) return true;
    try {
      await editFormattedChunk(chatId, messageId, messages[0], limit);
    } catch {
      return false;
    }
    for (let index = 1; index < messages.length; index += 1) {
      await sendFormattedChunk(chatId, messages[index], limit, {});
    }
    return true;
  };

  const close = () => agent?.destroy();
  return { call, sendText, replaceMessage, downloadFile, uploadFile, close };
}
