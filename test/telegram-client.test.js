import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  createTelegramClient,
  isTransientError,
  requestTimeoutMs,
  retryDelayMs,
  splitMessage,
} from '../lib/telegram-client.js';

const config = {
  apiBase: 'https://api.telegram.org',
  botToken: '123456:ABCDEF',
  pollTimeoutSeconds: 30,
  maxMessageChars: 4000,
  requestTimeoutMs: 15000,
  proxy: '',
};
const signal = new AbortController().signal;
const ok = (result) => Promise.resolve({ statusCode: 200, body: JSON.stringify({ ok: true, result }) });

test('retries transient TLS failures then succeeds', async () => {
  let calls = 0;
  const sleeps = [];
  const client = createTelegramClient(config, signal, {
    request: async () => {
      calls += 1;
      if (calls < 3) throw new Error('Client network socket disconnected before secure TLS connection was established');
      return ok('done');
    },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(await client.call('getMe', {}), 'done');
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [400, 800]);
  client.close();
});

test('does not retry business errors', async () => {
  let calls = 0;
  const client = createTelegramClient(config, signal, {
    request: async () => {
      calls += 1;
      return { statusCode: 400, body: JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }) };
    },
  });
  await assert.rejects(client.call('sendMessage', {}), /chat not found/);
  assert.equal(calls, 1);
});

test('waits for retry_after on 429', async () => {
  let calls = 0;
  const sleeps = [];
  const client = createTelegramClient(config, signal, {
    request: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          statusCode: 429,
          body: JSON.stringify({
            ok: false,
            error_code: 429,
            description: 'Too Many Requests',
            parameters: { retry_after: 2 },
          }),
        };
      }
      return ok('ok');
    },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(await client.call('sendMessage', {}), 'ok');
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2000]);
});

test('never retries before a retry_after longer than sixty seconds', async () => {
  let calls = 0;
  const sleeps = [];
  const client = createTelegramClient(config, signal, {
    request: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          statusCode: 429,
          body: JSON.stringify({ ok: false, error_code: 429, description: 'flood', parameters: { retry_after: 120 } }),
        };
      }
      return ok('ok');
    },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(await client.call('sendMessage', {}), 'ok');
  assert.deepEqual(sleeps, [120000]);
});

test('stops after three attempts', async () => {
  let calls = 0;
  const client = createTelegramClient(config, signal, {
    request: async () => {
      calls += 1;
      throw new Error('socket hang up');
    },
    sleep: async () => {},
  });
  await assert.rejects(client.call('getMe', {}), /socket hang up/);
  assert.equal(calls, 3);
});

test('uses a long timeout only for getUpdates', () => {
  assert.equal(requestTimeoutMs('getUpdates', config), 40000);
  assert.equal(requestTimeoutMs('sendMessage', config), 15000);
  assert.equal(requestTimeoutMs('sendMessage', { ...config, requestTimeoutMs: 8000 }), 8000);
  assert.equal(requestTimeoutMs('sendMessage', { ...config, requestTimeoutMs: undefined }), 15000);
});

test('passes the method URL, body, and timeout to the transport', async () => {
  const calls = [];
  const client = createTelegramClient(config, signal, {
    request: async (options) => {
      calls.push(options);
      return ok(true);
    },
  });
  await client.call('sendMessage', { chat_id: '1', text: '你好' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'sendMessage');
  assert.equal(calls[0].url, 'https://api.telegram.org/bot123456:ABCDEF/sendMessage');
  assert.equal(calls[0].body, JSON.stringify({ chat_id: '1', text: '你好' }));
  assert.equal(calls[0].timeoutMs, 15000);
});

test('classifies transient messages and retry delays', () => {
  assert.equal(isTransientError('socket hang up'), true);
  assert.equal(isTransientError('channel-telegram: 请求超时：15000ms'), true);
  assert.equal(isTransientError('Bad Request: chat not found'), false);
  assert.equal(retryDelayMs({ errorCode: 429, retryAfter: 3 }, 0), 3000);
  assert.equal(retryDelayMs({ errorCode: 429 }, 0), 60000);
  assert.equal(retryDelayMs(new Error('ECONNRESET'), 1), 800);
});

test('splits long text on line boundaries', () => {
  assert.deepEqual(splitMessage('short', 10), ['short']);
  const parts = splitMessage('aaa\nbbb\nccc', 7);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => part.length <= 7));
});

test('sends every split part in order', async () => {
  const payloads = [];
  const client = createTelegramClient({ ...config, maxMessageChars: 64 }, signal, {
    request: async (options) => {
      if (options.method === 'sendMessage') payloads.push(JSON.parse(options.body));
      return ok({ message_id: payloads.length });
    },
  });
  await client.sendText('1', `${'a'.repeat(64)}\n${'b'.repeat(64)}`);
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads.map((payload) => payload.chat_id), ['1', '1']);
  assert.ok(payloads.every((payload) => payload.parse_mode === 'HTML'));
});

test('formats markdown replies as Telegram HTML', async () => {
  const payloads = [];
  const client = createTelegramClient(config, signal, {
    request: async (options) => {
      payloads.push(JSON.parse(options.body));
      return ok({ message_id: 1 });
    },
  });
  await client.sendText('1', '### 结果\n\n**完成** `npm test`');
  assert.equal(payloads[0].parse_mode, 'HTML');
  assert.match(payloads[0].text, /<b>▎结果<\/b>/);
  assert.match(payloads[0].text, /<b>完成<\/b> <code>npm test<\/code>/);
});

test('falls back to plain text only when Telegram rejects HTML entities', async () => {
  const payloads = [];
  const client = createTelegramClient(config, signal, {
    request: async (options) => {
      const payload = JSON.parse(options.body);
      payloads.push(payload);
      if (payload.parse_mode === 'HTML') {
        return {
          statusCode: 400,
          body: JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag" }),
        };
      }
      return ok({ message_id: 2 });
    },
  });
  await client.sendText('1', '**完成**');
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[1], { chat_id: '1', text: '完成' });
});

test('does not resend formatted text after other Telegram business errors', async () => {
  const payloads = [];
  const client = createTelegramClient(config, signal, {
    request: async (options) => {
      payloads.push(JSON.parse(options.body));
      return {
        statusCode: 400,
        body: JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }),
      };
    },
  });
  await assert.rejects(client.sendText('1', '**完成**'), /chat not found/);
  assert.equal(payloads.length, 1);
});

test('destroys a real request at the hard deadline', async (t) => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  let attempts = 0;
  server.on('request', () => { attempts += 1; });
  const client = createTelegramClient({
    ...config,
    apiBase: `http://127.0.0.1:${port}`,
    requestTimeoutMs: 20,
  }, signal, { sleep: async () => {} });
  await assert.rejects(client.call('getMe', {}), /请求超时/);
  assert.equal(attempts, 3);
});

test('aborts a real request without retrying', async (t) => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  const controller = new AbortController();
  const client = createTelegramClient({
    ...config,
    apiBase: `http://127.0.0.1:${port}`,
    requestTimeoutMs: 5000,
  }, controller.signal);
  const pending = client.call('getMe', {});
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, /请求已取消/);
});

test('cancels an in-progress retry_after wait', async () => {
  const controller = new AbortController();
  const client = createTelegramClient(config, controller.signal, {
    request: async () => ({
      statusCode: 429,
      body: JSON.stringify({ ok: false, error_code: 429, description: 'flood', parameters: { retry_after: 60 } }),
    }),
  });
  const pending = client.call('getMe', {});
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, /请求已取消/);
});
