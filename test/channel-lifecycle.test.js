import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { apply } from '../lib/index.js';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const within = async (promise, label) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 6000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

test('apply wires startup draining and progress cleanup before the answer', { timeout: 8000 }, async (t) => {
  const calls = [];
  const startupPages = [
    [
      { update_id: 1, message: { date: 1, chat: { id: 1, type: 'private' }, from: { id: 1 }, text: 'stale first page' } },
      { update_id: 2, message: { date: Date.now() / 1000, chat: { id: 1, type: 'private' }, from: { id: 1 }, text: 'fresh task' } },
    ],
    [
      { update_id: 3, message: { date: 1, chat: { id: 1, type: 'private' }, from: { id: 1 }, text: 'stale second page' } },
    ],
    [],
  ];
  let startupIndex = 0;
  const progressSeen = deferred();
  const answerSeen = deferred();
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const method = request.url.split('/').at(-1);
    calls.push({ method, payload });
    const json = (result) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, result }));
    };
    if (method === 'deleteWebhook') return json(true);
    if (method === 'getUpdates') {
      if (payload.timeout === 0) {
        const page = startupPages[startupIndex] ?? [];
        startupIndex += 1;
        return json(page);
      }
      // Keep normal long polling open; plugin disposal aborts this request.
      return;
    }
    if (method === 'sendChatAction') return json(true);
    if (method === 'sendMessage') {
      if (payload.text.startsWith('⏳')) {
        json({ message_id: 77 });
        progressSeen.resolve(payload);
        return;
      }
      if (payload.text === '完成') {
        json({ message_id: 78 });
        answerSeen.resolve(payload);
        return;
      }
      return json({ message_id: 79 });
    }
    if (method === 'deleteMessage' || method === 'editMessageText') return json(true);
    throw new Error(`unexpected Bot API method: ${method}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const handlers = new Map();
  const logs = [];
  const warnings = [];
  let disposeEffect;
  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    disposeEffect?.();
  };
  t.after(async () => {
    cleanup();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const followupSeen = deferred();
  const prompts = [];
  const agent = {
    id: 'telegram:1',
    status: 'idle',
    session: { id: 'telegram:1', header: { cwd: '/tmp' } },
    followup: (message) => {
      prompts.push(message);
      followupSeen.resolve();
    },
    cancel: () => {},
  };
  const ctx = {
    agents: {
      get: () => undefined,
      create: async () => ({ agent, dispose: async () => {} }),
      resume: async () => { throw new Error('resume should not be needed'); },
    },
    logger: {
      info: (message) => logs.push(message),
      warn: (message) => warnings.push(message),
    },
    get: () => undefined,
    on: (name, handler) => {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    effect: (callback) => { disposeEffect = callback(); },
  };
  const { port } = server.address();
  apply(ctx, {
    botToken: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    apiBase: `http://127.0.0.1:${port}`,
    allowedChatIds: [],
    allowedUserIds: [],
    allowAllChats: true,
    provider: 'fake',
    model: 'fake',
    reasoningEffort: '',
    agentPreset: '',
    cwd: '/tmp',
    pollTimeoutSeconds: 1,
    requestTimeoutMs: 1000,
    maxUpdateAgeSeconds: 600,
    turnTimeoutMs: 6000,
    maxMessageChars: 4000,
    progressAfterMs: 20,
    progressThrottleMs: 1000,
    proxy: '',
  });

  await within(followupSeen.promise, 'followup');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].content[0].text, 'fresh task');
  const emit = (event) => handlers.get('session/event')(agent.session, event);
  emit({ type: 'turn/start', data: { turn: 1 } });
  emit({ type: 'tool/call', data: { name: 'bash' } });
  const progress = await within(progressSeen.promise, 'progress message');
  assert.match(progress.text, /正在执行 bash/);
  emit({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '完成' }] } },
  });
  emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
  await within(answerSeen.promise, 'answer');
  cleanup();

  assert.deepEqual(calls.slice(0, 2).map(({ method }) => method), ['deleteWebhook', 'getUpdates']);
  const startupPolls = calls.filter(({ method, payload }) => method === 'getUpdates' && payload.timeout === 0);
  assert.deepEqual(startupPolls.map(({ payload }) => payload.offset), [0, 3, 4]);
  assert.ok(logs.some((message) => message.includes('[tg] 忽略 1 条过期消息')));
  assert.deepEqual(warnings, []);
  const deleteIndex = calls.findIndex(({ method }) => method === 'deleteMessage');
  const answerIndex = calls.findIndex(({ method, payload }) => method === 'sendMessage' && payload.text === '完成');
  assert.ok(deleteIndex >= 0 && deleteIndex < answerIndex, 'progress deletion must precede the answer');
  assert.equal(calls.filter(({ method, payload }) => method === 'sendMessage' && payload.text.startsWith('⏳')).length, 1);
});
