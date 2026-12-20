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

const catalog = {
  default: { provider: 'deepseek-official', model: 'deepseek-flash' },
  routableProviders: ['newapi', 'local'],
  groups: [
    {
      id: 'newapi',
      name: 'New API',
      models: [
        { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'MiniMax-M2.7', name: 'MiniMax-M2.7' },
      ],
    },
    {
      id: 'local',
      name: 'Local',
      models: [{ id: 'qwen4-35b-a3b-compact', name: 'qwen4-35b-a3b-compact' }],
    },
  ],
  failures: [],
};

/**
 * Start the channel against a fake Bot API server, deliver one command as a
 * startup update, and return the first reply text plus captured warnings.
 */
const startChannel = async (t, { text, services }) => {
  const sent = [];
  const replySeen = deferred();
  const startupPages = [
    [{ update_id: 1, message: { date: Date.now() / 1000, chat: { id: 1, type: 'private' }, from: { id: 1 }, text } }],
    [],
  ];
  let startupIndex = 0;
  let nextId = 500;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const method = request.url.split('/').at(-1);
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
      return;
    }
    if (method === 'sendChatAction') return json(true);
    if (method === 'sendMessage') {
      sent.push(payload.text);
      replySeen.resolve(payload.text);
      return json({ message_id: nextId++ });
    }
    if (method === 'setMyCommands' || method === 'setMessageReaction') return json(true);
    throw new Error(`unexpected Bot API method: ${method}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const handlers = new Map();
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

  const sessionId = 'telegram:1';
  const agent = {
    id: sessionId,
    status: 'idle',
    session: { id: sessionId, header: { cwd: '/tmp' }, requestHeader: () => undefined },
    followup: () => {},
    cancel: () => {},
  };
  const ctx = {
    agents: {
      get: () => undefined,
      create: async () => ({ agent, dispose: async () => {} }),
      resume: async () => { throw new Error('resume should not be needed'); },
    },
    logger: { info: () => {}, warn: (message) => warnings.push(message) },
    get: (name) => services[name],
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
    provider: '',
    model: '',
    reasoningEffort: '',
    agentPreset: '',
    cwd: '/tmp',
    pollTimeoutSeconds: 1,
    requestTimeoutMs: 1000,
    maxUpdateAgeSeconds: 600,
    turnTimeoutMs: 6000,
    maxMessageChars: 4000,
    progressAfterMs: 8000,
    progressThrottleMs: 1000,
    proxy: '',
  });

  return { reply: await within(replySeen.promise, 'channel reply'), sent, warnings };
};

const defaultModel = {
  currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
};

test('uses modelController.catalog() on DSH 0.3.0-rc.3 when sessionController has no modelCatalog', async (t) => {
  const { reply, sent, warnings } = await startChannel(t, {
    text: '/model',
    services: {
      agentDefaultModel: defaultModel,
      modelController: { catalog: async () => catalog },
      sessionController: {
        selectModel: async () => { throw new Error('selectModel should not be called for a list'); },
      },
    },
  });
  assert.match(reply, /1\. newapi\/DeepSeek-V4\.1-Flash/);
  assert.match(reply, /3\. local\/qwen4-35b-a3b-compact/);
  assert.match(reply, /默认（新会话）：deepseek-official\/deepseek-flash/);
  assert.equal(sent.length, 1);
  assert.deepEqual(warnings, []);
});

test('falls back to sessionController.modelCatalog() on older DSH releases', async (t) => {
  const { reply, warnings } = await startChannel(t, {
    text: '/model',
    services: {
      agentDefaultModel: defaultModel,
      sessionController: {
        modelCatalog: async () => catalog,
        selectModel: async () => { throw new Error('selectModel should not be called for a list'); },
      },
    },
  });
  assert.match(reply, /可用模型（共 3 个/);
  assert.match(reply, /2\. newapi\/MiniMax-M2\.7/);
  assert.deepEqual(warnings, []);
});

test('/model <index> resolves the modelController catalog and calls sessionController.selectModel', async (t) => {
  const selections = [];
  const { reply, warnings } = await startChannel(t, {
    text: '/model 2',
    services: {
      agentDefaultModel: defaultModel,
      modelController: { catalog: async () => catalog },
      sessionController: {
        selectModel: async (request) => {
          selections.push(request);
          return { selected: { provider: request.provider, model: request.model } };
        },
      },
    },
  });
  assert.deepEqual(selections, [
    { sessionId: 'telegram:1', provider: 'newapi', model: 'MiniMax-M2.7' },
  ]);
  assert.match(reply, /已切换模型：newapi\/MiniMax-M2\.7/);
  assert.deepEqual(warnings, []);
});

test('explains a missing model catalog instead of claiming sessionController is absent', async (t) => {
  const { reply, warnings } = await startChannel(t, {
    text: '/model',
    services: {
      agentDefaultModel: defaultModel,
      sessionController: {
        selectModel: async () => { throw new Error('selectModel should not be called without a catalog'); },
      },
    },
  });
  assert.match(reply, /没有可用的模型目录服务/);
  assert.doesNotMatch(reply, /没有 sessionController/);
  assert.deepEqual(warnings, []);
});
