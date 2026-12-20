import test from 'node:test';
import assert from 'node:assert/strict';

import { createStreamPreviewer } from '../lib/stream.js';

const fakeClient = () => {
  const calls = [];
  let nextId = 100;
  return {
    calls,
    sent: (method) => calls.filter(([name]) => name === method).map(([, payload]) => payload),
    call: async (method, payload) => {
      calls.push([method, payload]);
      if (method === 'sendMessage') return { message_id: nextId++ };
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

test('holds the first page until the gate passes, then sends plain text', async () => {
  const client = fakeClient();
  const clocked = clock();
  const previewer = createStreamPreviewer({ client, chatId: '1', gateMs: 8000, throttleMs: 3000, maxChars: 4000, now: clocked.now });
  previewer.pushText('早');
  assert.equal(previewer.previewReady(), false);
  await previewer.tick();
  assert.equal(client.calls.length, 0);

  clocked.advance(8000);
  assert.equal(previewer.previewReady(), true);
  await previewer.tick();
  const sent = client.sent('sendMessage');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, '1');
  assert.equal(sent[0].text, '早');
  assert.equal('parse_mode' in sent[0], false, 'preview pages stay plain text');
});

test('grows one page with throttled edits and empties the buffer', async () => {
  const client = fakeClient();
  const clocked = clock();
  const previewer = createStreamPreviewer({ client, chatId: '1', gateMs: 0, throttleMs: 3000, maxChars: 4000, now: clocked.now });
  previewer.pushText('第一段');
  await previewer.tick();
  previewer.pushText('，第二段');

  clocked.advance(2999);
  await previewer.tick();
  assert.equal(client.sent('editMessageText').length, 0, 'throttle window still open');

  clocked.advance(3000);
  await previewer.tick();
  const edits = client.sent('editMessageText');
  assert.equal(edits.length, 1);
  assert.equal(edits[0].text, '第一段，第二段');

  await previewer.tick();
  assert.equal(client.sent('editMessageText').length, 1, 'nothing left to show');
});

test('seals a full page and rolls over to the next one', async () => {
  const client = fakeClient();
  const clocked = clock();
  const previewer = createStreamPreviewer({ client, chatId: '1', gateMs: 0, throttleMs: 1000, maxChars: 10, now: clocked.now });
  previewer.pushText('123456');
  await previewer.tick(); // page 1 = "123456" (id 100)
  previewer.pushText('789ABCDEF'); // desired 15 chars > 10
  clocked.advance(1000);
  await previewer.tick(); // page 1 edited to exactly "123456789A", remainder buffered
  assert.deepEqual(client.sent('editMessageText').map(({ text }) => text), ['123456789A']);

  clocked.advance(1000);
  await previewer.tick(); // page 2 = "BCDEF" (id 101)
  const sent = client.sent('sendMessage');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, 'BCDEF');
  assert.notEqual(sent[0], sent[1], 'page 2 is a distinct message');

  // The next page grows from the remainder, never from the sealed prefix.
  previewer.pushText('XY');
  clocked.advance(1000);
  await previewer.tick();
  assert.deepEqual(client.sent('editMessageText')[1].text, 'BCDEFXY');
});

test('finish({ keepFirst: true }) keeps the first page and deletes the rest', async () => {
  const client = fakeClient();
  const clocked = clock();
  const previewer = createStreamPreviewer({ client, chatId: '1', gateMs: 0, throttleMs: 1000, maxChars: 10, now: clocked.now });
  previewer.pushText('123456');
  await previewer.tick();
  previewer.pushText('789ABCDEF');
  clocked.advance(1000);
  await previewer.tick();
  clocked.advance(1000);
  await previewer.tick();
  const kept = await previewer.finish({ keepFirst: true });
  assert.deepEqual(kept, { messageId: 100, text: '123456789A' });
  assert.deepEqual(client.sent('deleteMessage').map(({ message_id }) => message_id), [101]);
});

test('nextDelay follows the gate and throttle window, and onChange fires on text', async () => {
  const client = fakeClient();
  const clocked = clock();
  let changes = 0;
  const previewer = createStreamPreviewer({
    client,
    chatId: '1',
    gateMs: 500,
    throttleMs: 1000,
    maxChars: 100,
    now: clocked.now,
    onChange: () => { changes += 1; },
  });
  assert.equal(previewer.nextDelay(), undefined);
  previewer.pushText('hi');
  assert.equal(changes, 1);
  assert.equal(previewer.nextDelay(), 500);
  clocked.advance(500);
  await previewer.tick();
  assert.equal(previewer.nextDelay(), undefined);
  previewer.pushText('more');
  assert.equal(previewer.nextDelay(), 1000);
  clocked.advance(300);
  assert.equal(previewer.nextDelay(), 700);
  await previewer.finish();
});

test('every Bot API payload stays within maxChars during a flood', async () => {
  const client = fakeClient();
  const clocked = clock();
  const previewer = createStreamPreviewer({ client, chatId: '1', gateMs: 0, throttleMs: 1000, maxChars: 10, now: clocked.now });
  previewer.pushText('x'.repeat(40));
  for (let round = 0; round < 8; round += 1) {
    clocked.advance(1000);
    await previewer.tick();
  }
  for (const [method, payload] of client.calls) {
    if (method !== 'sendMessage' && method !== 'editMessageText') continue;
    assert.ok(payload.text.length <= 10, `${method} payload exceeded maxChars`);
  }
});

test('inserts paragraph separators between attempts and closed blocks', async () => {
  const client = fakeClient();
  const clocked = clock();
  const previewer = createStreamPreviewer({ client, chatId: '1', gateMs: 0, throttleMs: 1000, maxChars: 4000, now: clocked.now });
  previewer.pushText('先说明');
  previewer.blockEnd();
  previewer.pushText('再执行');
  previewer.attemptStart();
  previewer.pushText('结论');

  clocked.advance(1000);
  await previewer.tick();
  assert.equal(client.sent('sendMessage')[0].text, '先说明\n\n再执行\n\n结论');
});

test('empty attempts and whitespace pushes do not fabricate separators', async () => {
  const client = fakeClient();
  const clocked = clock();
  const previewer = createStreamPreviewer({ client, chatId: '1', gateMs: 0, throttleMs: 1000, maxChars: 4000, now: clocked.now });
  previewer.attemptStart();
  previewer.pushText('正文');
  previewer.attemptStart();
  previewer.pushText('');
  previewer.blockEnd();
  previewer.pushText('');

  clocked.advance(1000);
  await previewer.tick();
  assert.equal(client.sent('sendMessage')[0].text, '正文');
});

test('finish deletes every page once and swallows delete failures', async () => {
  const calls = [];
  let nextId = 100;
  const client = {
    calls,
    call: async (method, payload) => {
      calls.push([method, payload]);
      if (method === 'sendMessage') return { message_id: nextId++ };
      if (method === 'deleteMessage') throw new Error('message to delete not found');
      return true;
    },
  };
  const clocked = clock();
  const previewer = createStreamPreviewer({ client, chatId: '1', gateMs: 0, throttleMs: 1000, maxChars: 10, now: clocked.now });
  previewer.pushText('123456789ABC');
  await previewer.tick();
  clocked.advance(1000);
  await previewer.tick(); // seals page 1 with "123456789A"
  clocked.advance(1000);
  await previewer.tick(); // page 2 = "BC"
  await Promise.all([previewer.finish(), previewer.finish()]);
  previewer.pushText('ignored');
  clocked.advance(1000);
  await previewer.tick();

  const deletes = calls.filter(([method]) => method === 'deleteMessage');
  assert.deepEqual(deletes.map(([, payload]) => payload.message_id), [100, 101]);
  assert.deepEqual(calls.filter(([method]) => method === 'sendMessage').map(([, payload]) => payload.text), ['123456789A', 'BC']);
});

test('deletes a page whose send settles during finish', async () => {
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
  const previewer = createStreamPreviewer({ client, chatId: '1', gateMs: 0, throttleMs: 1000, maxChars: 4000, now: clocked.now });
  previewer.pushText('慢慢来');
  const ticking = previewer.tick();
  await sendStarted.promise;
  const finishing = previewer.finish();
  sending.resolve({ message_id: 88 });
  await Promise.all([ticking, finishing]);
  assert.deepEqual(calls.at(-1), ['deleteMessage', { chat_id: '1', message_id: 88 }]);
});

test('throttles retries after a failed send', async () => {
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
  const previewer = createStreamPreviewer({ client, chatId: '1', gateMs: 0, throttleMs: 3000, maxChars: 4000, now: clocked.now });
  previewer.pushText('正文');
  await assert.rejects(previewer.tick(), /network down/);
  clocked.advance(2999);
  await previewer.tick();
  assert.equal(sends, 1, 'failed send starts a new throttle window');
  clocked.advance(3000);
  await assert.rejects(previewer.tick(), /network down/);
  assert.equal(sends, 2);
  await assert.doesNotReject(previewer.finish());
});
