import test from 'node:test';
import assert from 'node:assert/strict';

import {
  advanceUpdateOffset,
  drainPendingUpdates,
  filterStaleUpdates,
  primeUpdates,
} from '../lib/startup.js';

const now = 1_700_000_000_000;
const at = (secondsAgo, updateId) => ({
  ...(updateId === undefined ? {} : { update_id: updateId }),
  message: { date: now / 1000 - secondsAgo, chat: { id: 1 } },
});

test('keeps recent updates and drops stale ones', () => {
  const result = filterStaleUpdates([at(5), at(1200), at(600)], now, 600);
  assert.equal(result.fresh.length, 2);
  assert.equal(result.staleCount, 1);
});

test('keeps updates without a date', () => {
  const result = filterStaleUpdates([{ message: { chat: { id: 9 } } }], now, 600);
  assert.equal(result.fresh.length, 1);
  assert.equal(result.staleCount, 0);
});

test('treats a zero max age as disabled', () => {
  const result = filterStaleUpdates([at(99999)], now, 0);
  assert.equal(result.fresh.length, 1);
  assert.equal(result.staleCount, 0);
});

test('reads the edited message date too', () => {
  const result = filterStaleUpdates([{ edited_message: { date: now / 1000 - 1200 } }], now, 600);
  assert.equal(result.staleCount, 1);
});

test('deletes the webhook during startup', async () => {
  const calls = [];
  const deleted = await primeUpdates({
    call: async (method, payload) => {
      calls.push([method, payload]);
      return true;
    },
  });
  assert.equal(deleted, true);
  assert.deepEqual(calls, [['deleteWebhook', { drop_pending_updates: false }]]);
});

test('swallows webhook cleanup failures', async () => {
  const deleted = await primeUpdates({ call: async () => { throw new Error('network down'); } });
  assert.equal(deleted, false);
});

test('advances the offset over every valid update id', () => {
  assert.equal(advanceUpdateOffset([at(1, 4), at(1, 9), at(1, 7)], 0), 10);
  assert.equal(advanceUpdateOffset([{ update_id: 'invalid' }], 10), 10);
});

test('drains every startup page and acknowledges stale updates before dispatch', async () => {
  const pages = new Map([
    [0, [at(1200, 1), at(5, 2)]],
    [3, [at(1800, 3)]],
    [4, []],
  ]);
  const calls = [];
  let offset = 0;
  const dispatched = [];
  const result = await drainPendingUpdates({
    call: async (method, payload) => {
      calls.push([method, payload]);
      return pages.get(payload.offset);
    },
  }, {
    offset: 0,
    now: () => now,
    maxAgeSeconds: 600,
    onOffset: (value) => { offset = value; },
    onUpdate: (update) => dispatched.push([update.update_id, offset]),
  });
  assert.equal(result.offset, 4);
  assert.equal(result.staleCount, 2);
  assert.deepEqual(dispatched, [[2, 3]]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(([method, payload]) => method === 'getUpdates' && payload.timeout === 0));
});

test('keeps all updates when startup filtering is disabled', async () => {
  const updates = [at(99999, 1), at(99999, 2)];
  const fresh = [];
  const result = await drainPendingUpdates({
    call: async (_method, payload) => (payload.offset === 0 ? updates : []),
  }, {
    offset: 0,
    now: () => now,
    maxAgeSeconds: 0,
    onUpdate: (update) => fresh.push(update),
  });
  assert.deepEqual(fresh, updates);
  assert.equal(result.staleCount, 0);
});

test('stops draining when shutdown begins', async () => {
  let calls = 0;
  const result = await drainPendingUpdates({
    call: async () => {
      calls += 1;
      return [at(1, calls)];
    },
  }, {
    offset: 0,
    now: () => now,
    maxAgeSeconds: 600,
    shouldContinue: () => calls === 0,
  });
  assert.equal(calls, 1);
  assert.equal(result.done, false);
});
