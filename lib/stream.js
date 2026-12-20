/**
 * Throttled Telegram stream-preview state machine: turns live assistant
 * `text-delta` frames into one continuously edited plain-text message.
 *
 * Telegram has no native streaming, so the preview is an approximation by
 * design: plain text only (partial Markdown is not valid HTML yet), edited at
 * most once per throttle window, paged at `maxChars` when a reply outgrows one
 * message, and deleted before the formatted final answer is sent.
 *
 * Time and Bot API calls are injected; the host owns the interval and the turn
 * lifecycle, mirroring `progress.js`.
 *
 * @module dsh-channel-telegram/stream
 */

/**
 * Create one previewer per turn. Operations are serialized through a promise
 * queue (same pattern as the progress reporter): pushes are synchronous buffer
 * appends, while `tick` performs at most one Bot API call per invocation and
 * `finish` prevents later work and deletes every page it sent.
 *
 * @param {object} options
 * @param {object} options.client - Telegram client with a `call` method.
 * @param {string} options.chatId - chat the preview message belongs to.
 * @param {number} options.gateMs - delay before the first page may be sent
 *   (reuses `progressAfterMs`, so short turns never flash a preview).
 * @param {number} options.throttleMs - minimum interval between preview API
 *   calls, failed attempts included.
 * @param {number} options.maxChars - per-page budget in UTF-16 units; every
 *   Bot API payload stays within it even while the buffer floods.
 * @param {() => number} [options.now] - injectable clock.
 * @param {() => void} [options.onChange] - called when new text is buffered,
 *   so the host can schedule a tick exactly at the throttle boundary.
 */
export function createStreamPreviewer({ client, chatId, gateMs, throttleMs, maxChars, now = Date.now, onChange }) {
  const startedAt = now();
  /** Unshown text waiting for the next page or edit. */
  let buffer = '';
  /** Text already visible on the current page (empty between pages). */
  let pageText = '';
  /** Text visible on the first page, returned when the final answer reuses it. */
  let firstPageText = '';
  let messageId;
  /** Every page ever sent, so finish can delete the whole preview trail. */
  const pageIds = [];
  let lastAttemptAt;
  /** The last text block ended: the next text-delta starts a new paragraph. */
  let blockClosed = false;
  let stopped = false;
  let finishPromise;
  let tail = Promise.resolve();

  const enqueue = (operation) => {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  };

  const throttleOpen = (current) => lastAttemptAt === undefined || current - lastAttemptAt >= throttleMs;

  /**
   * The last text block ended (or a new attempt began): the next text-delta
   * starts a new paragraph. Lazy on purpose — nothing is appended until text
   * actually arrives, so tool-only attempts never leave a dangling separator.
   */
  const markBlockBoundary = () => {
    if (stopped) return;
    blockClosed = true;
  };

  /** A new assistant attempt begins: separate consecutive message texts. */
  const attemptStart = markBlockBoundary;

  /** Append live text. Paragraph separation matches the final join of blocks. */
  const pushText = (text) => {
    if (stopped || typeof text !== 'string' || text === '') return;
    if (blockClosed && buffer !== '') buffer += '\n\n';
    blockClosed = false;
    buffer += text;
    onChange?.();
  };

  /** A text block settled; the following text-delta (if any) starts a new block. */
  const blockEnd = markBlockBoundary;

  /**
   * Whether the preview is about to send (gate passed with content waiting).
   * The host retires the ⏳ progress message before the first page appears.
   */
  const previewReady = () => !stopped && buffer !== '' && now() - startedAt >= gateMs;

  /**
   * Adopt an existing bot message (the ⏳ progress message) as the first
   * preview page instead of sending a new one.
   */
  const adoptMessage = (id) => {
    if (stopped || id === undefined || id === null || pageIds.length > 0) return;
    messageId = id;
    pageIds.push(id);
    pageText = '';
    firstPageText = '';
    lastAttemptAt = undefined;
  };

  /** Milliseconds until the next tick could send/edit; undefined when idle/stopped. */
  const nextDelay = () => {
    if (stopped || buffer === '') return undefined;
    const current = now();
    if (messageId === undefined && current - startedAt < gateMs) {
      return gateMs - (current - startedAt);
    }
    const throttleAt = lastAttemptAt === undefined ? 0 : lastAttemptAt + throttleMs;
    return Math.max(0, throttleAt - current);
  };

  /** Send the first page, grow it, or seal a full page and start the next. */
  const tick = () => {
    if (stopped) return Promise.resolve();
    return enqueue(async () => {
      if (stopped || buffer === '') return;
      const current = now();
      if (!throttleOpen(current)) return;
      if (messageId === undefined) {
        // The gate only delays the very first page; once past it (or on later
        // pages) content flows immediately.
        if (current - startedAt < gateMs) return;
        lastAttemptAt = current;
        const part = buffer.slice(0, maxChars);
        const sent = await client.call('sendMessage', { chat_id: chatId, text: part });
        if (sent?.message_id === undefined || sent?.message_id === null) {
          throw new Error('channel-telegram: 流式预览 sendMessage 未返回 message_id');
        }
        buffer = buffer.slice(part.length);
        pageText = part;
        if (pageIds.length === 0) firstPageText = part;
        messageId = sent.message_id;
        pageIds.push(messageId);
        return;
      }
      const desired = pageText + buffer;
      if (desired.length <= maxChars) {
        lastAttemptAt = current;
        await client.call('editMessageText', { chat_id: chatId, message_id: messageId, text: desired });
        pageText = desired;
        if (messageId === pageIds[0]) firstPageText = desired;
        buffer = '';
        return;
      }
      const fill = maxChars - pageText.length;
      if (fill <= 0) {
        // Page already full: seal it without a wasted no-op edit.
        messageId = undefined;
        pageText = '';
        return;
      }
      lastAttemptAt = current;
      const nextText = pageText + buffer.slice(0, fill);
      await client.call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: nextText,
      });
      if (messageId === pageIds[0]) firstPageText = nextText;
      // Seal: keep the page on screen, let the remainder open the next one.
      buffer = buffer.slice(fill);
      pageText = '';
      messageId = undefined;
    });
  };

  /**
   * Stop accepting text. By default every preview page is deleted; with
   * `keepFirst`, the first page is kept and returned so the caller can edit it
   * into the final formatted answer, deleting only the extra pages.
   */
  const finish = (options = {}) => {
    if (finishPromise !== undefined) return finishPromise;
    stopped = true;
    const keepFirst = options.keepFirst === true;
    finishPromise = enqueue(async () => {
      let kept;
      try {
        const ids = keepFirst && pageIds.length > 0 ? pageIds.slice(1) : pageIds;
        if (keepFirst && pageIds.length > 0) {
          kept = { messageId: pageIds[0], text: firstPageText };
        }
        for (const id of ids) {
          try {
            await client.call('deleteMessage', { chat_id: chatId, message_id: id });
          } catch { /* 预览删除失败不能影响正文发送。 */ }
        }
      } finally {
        pageIds.length = 0;
        buffer = '';
        pageText = '';
        firstPageText = '';
        messageId = undefined;
        lastAttemptAt = undefined;
        blockClosed = false;
      }
      return kept;
    });
    return finishPromise;
  };

  return { attemptStart, pushText, blockEnd, previewReady, adoptMessage, nextDelay, tick, finish };
}
