/**
 * Throttled Telegram progress message state machine. Time and Bot API calls are
 * injected; the host owns the interval and turn lifecycle.
 *
 * @module dsh-channel-telegram/progress
 */

export function progressText(tool, elapsedSeconds) {
  return tool
    ? `⏳ 正在执行 ${tool}…（已 ${elapsedSeconds}s）`
    : `⏳ 正在处理…（已 ${elapsedSeconds}s）`;
}

/**
 * Create one reporter per turn. Operations are serialized through a promise
 * queue: ticks that arrive during a slow request re-check current state when
 * they run, while finish prevents later ticks and waits for earlier operations.
 */
export function createProgressReporter({ client, chatId, afterMs, throttleMs, now = Date.now }) {
  const disabled = afterMs <= 0;
  const startedAt = now();
  let tool;
  let messageId;
  let lastUpdateAt;
  let lastAttemptAt;
  let stopped = false;
  let finishPromise;
  let tail = Promise.resolve();

  const enqueue = (operation) => {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  };

  const noteTool = (name) => {
    if (disabled || stopped) return;
    tool = typeof name === 'string' && name !== '' ? name : undefined;
  };

  const tick = () => {
    if (disabled || stopped) return Promise.resolve();
    return enqueue(async () => {
      if (stopped) return;
      const current = now();
      const attemptAllowed = lastAttemptAt === undefined || current - lastAttemptAt >= throttleMs;
      if (messageId === undefined) {
        if (current - startedAt < afterMs || !attemptAllowed) return;
        lastAttemptAt = current;
        const sent = await client.call('sendMessage', {
          chat_id: chatId,
          text: progressText(tool, Math.max(0, Math.floor((current - startedAt) / 1000))),
        });
        if (sent?.message_id === undefined || sent?.message_id === null) {
          throw new Error('channel-telegram: 进度消息 sendMessage 未返回 message_id');
        }
        // Assign even when finish was requested during the await: the queued
        // finish operation needs this id to avoid orphaning the sent message.
        messageId = sent.message_id;
        lastUpdateAt = now();
        return;
      }

      if (current - lastUpdateAt < throttleMs || !attemptAllowed) return;
      lastAttemptAt = current;
      await client.call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: progressText(tool, Math.max(0, Math.floor((current - startedAt) / 1000))),
      });
      lastUpdateAt = now();
    });
  };

  const finish = () => {
    if (finishPromise !== undefined) return finishPromise;
    stopped = true;
    if (disabled) {
      finishPromise = Promise.resolve();
      return finishPromise;
    }
    finishPromise = enqueue(async () => {
      try {
        if (messageId !== undefined) {
          try {
            await client.call('deleteMessage', { chat_id: chatId, message_id: messageId });
          } catch { /* 进度删除失败不能影响正文发送。 */ }
        }
      } finally {
        messageId = undefined;
        lastUpdateAt = undefined;
        lastAttemptAt = undefined;
        tool = undefined;
      }
    });
    return finishPromise;
  };

  /**
   * Stop future edits without deleting the message, returning its id so a
   * stream preview can take over the same message.
   */
  const retire = () => {
    if (finishPromise !== undefined) return finishPromise;
    stopped = true;
    if (disabled) {
      finishPromise = Promise.resolve(undefined);
      return finishPromise;
    }
    finishPromise = enqueue(async () => {
      const id = messageId;
      messageId = undefined;
      lastUpdateAt = undefined;
      lastAttemptAt = undefined;
      tool = undefined;
      return id;
    });
    return finishPromise;
  };

  /** Milliseconds until the next tick could do work; undefined when disabled/stopped. */
  const nextDelay = () => {
    if (disabled || stopped) return undefined;
    const current = now();
    if (messageId === undefined) return Math.max(0, startedAt + afterMs - current);
    const last = Math.max(lastAttemptAt ?? 0, lastUpdateAt ?? 0);
    return Math.max(0, last + throttleMs - current);
  };

  return { noteTool, tick, finish, retire, nextDelay };
}
