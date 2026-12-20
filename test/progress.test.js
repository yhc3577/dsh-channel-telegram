import test from 'node:test';
import assert from 'node:assert/strict';

import { createProgressReporter, progressText } from '../lib/progress.js';

const fakeClient = (failDelete = false) => {
  const calls = [];
  return {
    calls,
    call: async (method, payload) => {
      calls.push([method, payload]);
      if (method === 'sendMessage') return { message_id: 77 };
      if (method === 'deleteMessage' && failDelete) throw new Error('message to delete not found');
      return true;
    },
  };
};

const clock = (start = 0) => {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => { value += ms; },
  };
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

test('formats progress text with and without a tool name', () => {
  assert.equal(progressText('bash', 12), '⏳ 正在执行 bash…（已 12s）');
  assert.equal(progressText(undefined, 5), '⏳ 正在处理…（已 5s）');
});

test('afterMs zero disables every operation', async () => {
  const client = fakeClient();
  const clocked = clock();
  const reporter = createProgressReporter({ client, chatId: '1', afterMs: 0, throttleMs: 4000, now: clocked.now });
  clocked.advance(10000);
  reporter.noteTool('bash');
  await reporter.tick();
  await reporter.finish();
  assert.equal(client.calls.length, 0);
});

test('retire returns the progress message id without deleting it', async () => {
  const client = fakeClient();
  const clocked = clock();
  const reporter = createProgressReporter({ client, chatId: '1', afterMs: 1000, throttleMs: 1000, now: clocked.now });
  clocked.advance(1000);
  await reporter.tick();
  const id = await reporter.retire();
  assert.equal(id, 77);
  assert.equal(client.calls.some(([method]) => method === 'deleteMessage'), false);
  await reporter.finish();
  assert.equal(client.calls.some(([method]) => method === 'deleteMessage'), false);
});

test('nextDelay reports the gate, then the throttle window', async () => {
  const client = fakeClient();
  const clocked = clock();
  const reporter = createProgressReporter({ client, chatId: '1', afterMs: 1000, throttleMs: 1000, now: clocked.now });
  assert.equal(reporter.nextDelay(), 1000);
  clocked.advance(1000);
  await reporter.tick();
  assert.equal(reporter.nextDelay(), 1000);
  clocked.advance(400);
  assert.equal(reporter.nextDelay(), 600);
  await reporter.finish();
  assert.equal(reporter.nextDelay(), undefined);
});

test('does nothing before afterMs', async () => {
  const client = fakeClient();
  const clocked = clock();
  const reporter = createProgressReporter({ client, chatId: '1', afterMs: 8000, throttleMs: 4000, now: clocked.now });
  clocked.advance(7999);
  await reporter.tick();
  assert.equal(client.calls.length, 0);
});

test('sends once then edits at most once per throttle window', async () => {
  const client = fakeClient();
  const clocked = clock();
  const reporter = createProgressReporter({ client, chatId: '1', afterMs: 8000, throttleMs: 4000, now: clocked.now });
  clocked.advance(8000);
  await reporter.tick();
  assert.equal(client.calls[0][0], 'sendMessage');
  assert.equal(client.calls[0][1].chat_id, '1');
  assert.match(client.calls[0][1].text, /正在处理…（已 8s）/);

  clocked.advance(1000);
  reporter.noteTool('bash');
  await reporter.tick();
  assert.equal(client.calls.length, 1);

  clocked.advance(4000);
  await reporter.tick();
  assert.equal(client.calls[1][0], 'editMessageText');
  assert.equal(client.calls[1][1].message_id, 77);
  assert.match(client.calls[1][1].text, /正在执行 bash…（已 13s）/);

  clocked.advance(1000);
  await reporter.tick();
  assert.equal(client.calls.length, 2, 'the last edit also starts a new throttle window');
});

test('deletes the progress message once on finish', async () => {
  const client = fakeClient();
  const clocked = clock();
  const reporter = createProgressReporter({ client, chatId: '1', afterMs: 1, throttleMs: 4000, now: clocked.now });
  clocked.advance(2);
  await reporter.tick();
  await Promise.all([reporter.finish(), reporter.finish()]);
  await reporter.tick();
  const deleted = client.calls.filter(([method]) => method === 'deleteMessage');
  assert.equal(deleted.length, 1);
  assert.deepEqual(deleted[0][1], { chat_id: '1', message_id: 77 });
});

test('swallows delete failures', async () => {
  const client = fakeClient(true);
  const clocked = clock();
  const reporter = createProgressReporter({ client, chatId: '1', afterMs: 1, throttleMs: 4000, now: clocked.now });
  clocked.advance(2);
  await reporter.tick();
  await assert.doesNotReject(reporter.finish());
});

test('serializes concurrent ticks and deletes a send that finishes during finish', async () => {
  const calls = [];
  const sending = deferred();
  const sendStarted = deferred();
  const client = {
    call: async (method, payload) => {
      calls.push([method, payload]);
      if (method === 'sendMessage') {
        sendStarted.resolve();
        return sending.promise;
      }
      return true;
    },
  };
  const clocked = clock();
  const reporter = createProgressReporter({ client, chatId: '1', afterMs: 1, throttleMs: 4000, now: clocked.now });
  clocked.advance(2);
  const first = reporter.tick();
  const second = reporter.tick();
  await sendStarted.promise;
  const finishing = reporter.finish();
  sending.resolve({ message_id: 88 });
  await Promise.all([first, second, finishing]);
  assert.equal(calls.filter(([method]) => method === 'sendMessage').length, 1);
  assert.equal(calls.filter(([method]) => method === 'editMessageText').length, 0);
  assert.deepEqual(calls.at(-1), ['deleteMessage', { chat_id: '1', message_id: 88 }]);
});

test('waits for an in-flight edit before deleting', async () => {
  const calls = [];
  const editing = deferred();
  const editStarted = deferred();
  const client = {
    call: async (method, payload) => {
      calls.push([method, payload]);
      if (method === 'sendMessage') return { message_id: 99 };
      if (method === 'editMessageText') {
        editStarted.resolve();
        return editing.promise;
      }
      return true;
    },
  };
  const clocked = clock();
  const reporter = createProgressReporter({ client, chatId: '1', afterMs: 1, throttleMs: 4000, now: clocked.now });
  clocked.advance(2);
  await reporter.tick();
  clocked.advance(4000);
  const ticking = reporter.tick();
  await editStarted.promise;
  const finishing = reporter.finish();
  editing.resolve(true);
  await Promise.all([ticking, finishing]);
  assert.deepEqual(calls.map(([method]) => method), ['sendMessage', 'editMessageText', 'deleteMessage']);
});

test('throttles retries after a send failure', async () => {
  let sends = 0;
  const client = {
    call: async (method) => {
      if (method === 'sendMessage') {
        sends += 1;
        throw new Error('network down');
      }
      return true;
    },
  };
  const clocked = clock();
  const reporter = createProgressReporter({ client, chatId: '1', afterMs: 1, throttleMs: 4000, now: clocked.now });
  clocked.advance(2);
  await assert.rejects(reporter.tick(), /network down/);
  clocked.advance(1000);
  await reporter.tick();
  assert.equal(sends, 1);
  clocked.advance(4000);
  await assert.rejects(reporter.tick(), /network down/);
  assert.equal(sends, 2);
  await assert.doesNotReject(reporter.finish());
});
