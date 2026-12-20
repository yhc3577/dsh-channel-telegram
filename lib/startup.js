/**
 * Startup-only Telegram update handling. All time and Bot API access is
 * injectable so draining and acknowledgement order can be tested without I/O.
 *
 * @module dsh-channel-telegram/startup
 */

/**
 * Partition updates by message age. Updates without a finite Telegram date are
 * retained: absence of metadata must not be treated as proof that it is stale.
 */
export function filterStaleUpdates(updates, nowMs, maxAgeSeconds) {
  if (maxAgeSeconds <= 0) return { fresh: updates, staleCount: 0 };
  const fresh = [];
  let staleCount = 0;
  for (const update of updates) {
    const date = update?.message?.date ?? update?.edited_message?.date ?? update?.callback_query?.message?.date;
    if (!Number.isFinite(date) || nowMs - date * 1000 <= maxAgeSeconds * 1000) {
      fresh.push(update);
    } else {
      staleCount += 1;
    }
  }
  return { fresh, staleCount };
}

/** Advance past every valid update, including updates that will be dropped. */
export function advanceUpdateOffset(updates, initialOffset) {
  let offset = initialOffset;
  for (const update of updates) {
    const raw = update?.update_id;
    const updateId = Number(raw);
    if (raw !== null && raw !== '' && Number.isFinite(updateId)) {
      offset = Math.max(offset, updateId + 1);
    }
  }
  return offset;
}

/**
 * Clear a previously configured webhook without deleting Telegram's backlog.
 * Startup remains best-effort when this cleanup fails; the subsequent poll will
 * surface a persistent conflict in the host log.
 */
export async function primeUpdates(client) {
  try {
    await client.call('deleteWebhook', { drop_pending_updates: false });
    return true;
  } catch {
    return false;
  }
}

/**
 * Drain every currently pending page with non-blocking getUpdates calls.
 *
 * `onOffset` runs before any dispatch for the batch. If a later page fails, the
 * caller therefore resumes after already acknowledged updates instead of
 * dispatching fresh messages twice. An empty page marks the end of startup.
 */
export async function drainPendingUpdates(client, options) {
  const {
    now = Date.now,
    maxAgeSeconds,
    onOffset,
    onUpdate,
    onStale,
    shouldContinue = () => true,
  } = options;
  let offset = options.offset;
  let staleCount = 0;
  while (shouldContinue()) {
    const result = await client.call('getUpdates', {
      offset,
      timeout: 0,
      allowed_updates: ['message', 'callback_query'],
    });
    const updates = Array.isArray(result) ? result : [];
    offset = advanceUpdateOffset(updates, offset);
    onOffset?.(offset);
    const filtered = filterStaleUpdates(updates, now(), maxAgeSeconds);
    staleCount += filtered.staleCount;
    if (filtered.staleCount > 0) onStale?.(filtered.staleCount);
    for (const update of filtered.fresh) onUpdate?.(update);
    if (updates.length === 0) return { offset, staleCount, done: true };
  }
  return { offset, staleCount, done: false };
}
