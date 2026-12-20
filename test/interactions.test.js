import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { apply } from '../lib/index.js';

const within = async (promise, label, timeoutMs = 6000) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const defaultModel = {
  currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
};

const catalog = {
  default: { provider: 'deepseek-official', model: 'deepseek-flash' },
  routableProviders: ['newapi', 'local'],
  groups: [
    {
      id: 'newapi',
      name: 'New API',
      models: [
        {
          id: 'DeepSeek-V4.1-Flash',
          name: 'DeepSeek V4.1 Flash',
          reasoning: {
            defaultEffort: 'high',
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
          },
        },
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
 * Run the channel against a fake Bot API. `push(update)` injects a Telegram
 * update into the long-poll response, so tests can drive messages, callbacks
 * and approvals in order.
 */
const startHarness = async (t, options = {}) => {
  const calls = [];
  const updates = [];
  const handlers = new Map();
  const followups = [];
  const createdAgents = new Map();
  const warnings = [];
  let disposeEffect;
  let disposed = false;
  let updateSeq = 0;
  let nextMessageId = 1000;

  const makeAgent = (sessionId) => {
    const agent = {
      id: sessionId,
      status: 'idle',
      session: { id: sessionId, header: { cwd: '/tmp' }, requestHeader: () => undefined },
      followup: (message) => {
        followups.push(message);
        options.onFollowup?.(message);
      },
      cancel: () => {},
    };
    createdAgents.set(sessionId, agent);
    return agent;
  };

  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const method = request.url.split('/').at(-1);
    if (request.method === 'GET') {
      calls.push({ method: 'download', url: request.url });
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(options.fileBytes ?? Buffer.from('fake-image-bytes'));
      return;
    }
    const payload = JSON.parse(raw.toString('utf8') || '{}');
    const json = (result) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, result }));
    };
    if (method === 'deleteWebhook') {
      calls.push({ method, payload });
      return json(true);
    }
    if (method === 'getUpdates') {
      calls.push({ method, payload });
      if (payload.timeout === 0) return json([]);
      const started = Date.now();
      while (Date.now() - started < 2000) {
        const update = updates.shift();
        if (update !== undefined) return json([update]);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return json([]);
    }
    if (method === 'sendMessage') {
      const messageId = nextMessageId;
      nextMessageId += 1;
      calls.push({ method, payload, messageId });
      return json({ message_id: messageId });
    }
    if (method === 'getFile') {
      calls.push({ method, payload });
      return json({ file_path: 'files/test.bin', file_size: (options.fileBytes ?? Buffer.from('fake-image-bytes')).length });
    }
    calls.push({ method, payload });
    if (method === 'sendChatAction' || method === 'deleteMessage' || method === 'editMessageText' || method === 'answerCallbackQuery') {
      return json(true);
    }
    throw new Error(`unexpected Bot API method: ${method}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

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

  const services = {
    agentDefaultModel: defaultModel,
    ...(options.services ?? {}),
  };
  const ctx = {
    agents: {
      get: () => undefined,
      create: async (request) => {
        createdAgents.set(request.sessionId, undefined);
        return { agent: makeAgent(request.sessionId), dispose: async () => {} };
      },
      resume: async (request) => {
        createdAgents.set(request.resumeSessionId, undefined);
        return { agent: makeAgent(request.resumeSessionId), dispose: async () => {} };
      },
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
    streamPreview: false,
    streamThrottleMs: 1000,
    maxMediaBytes: 1024 * 1024,
    proxy: '',
  });

  const push = (update) => {
    updateSeq += 1;
    updates.push({ update_id: updateSeq, ...update });
  };
  const waitFor = async (predicate, label) => {
    const started = Date.now();
    while (Date.now() - started < 6000) {
      const found = calls.find(predicate);
      if (found !== undefined) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const pushMessage = (message) => push({
    message: {
      date: Date.now() / 1000,
      chat: { id: 1, type: 'private' },
      from: { id: 1 },
      ...message,
    },
  });
  const pushCallback = (data, messageId) => push({
    callback_query: {
      id: `cb-${updateSeq + 1}`,
      from: { id: 1 },
      message: { chat: { id: 1, type: 'private' }, message_id: messageId },
      data,
    },
  });
  const finishTurn = (agent) => handlers.get('session/event')(agent.session, {
    type: 'turn/end',
    data: { reason: { kind: 'completed' } },
  });

  return { calls, handlers, followups, createdAgents, warnings, push, pushMessage, pushCallback, finishTurn, waitFor };
};

test('ignores edited_message updates instead of replaying them as tasks', async (t) => {
  const h = await startHarness(t);
  h.push({
    edited_message: {
      date: Date.now() / 1000,
      chat: { id: 1, type: 'private' },
      from: { id: 1 },
      text: 'edited task',
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(h.followups.length, 0);
  assert.equal(h.calls.some(({ method, payload }) => method === 'sendMessage' && payload.text.includes('收到')), false);
});

test('answers approval requests with inline buttons and settles on the callback', async (t) => {
  const h = await startHarness(t);
  h.pushMessage({ text: 'run a command' });
  // Wait for the fake Agent to be created and the prompt delivered.
  const started = Date.now();
  while (h.followups.length === 0 && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(h.followups.length, 1);
  const agent = h.createdAgents.get('telegram:1');
  const approval = h.handlers.get('approval/request');
  assert.equal(typeof approval, 'function');

  const pending = approval({
    agent,
    toolName: 'bash',
    callId: 'call-1',
    reason: 'needs to run a command',
    signal: new AbortController().signal,
  }, async () => 'unavailable');
  const prompt = await within(h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.reply_markup !== undefined,
    'approval prompt',
  ), 'approval prompt');
  assert.match(prompt.payload.text, /工具 bash 请求执行需要审批/);
  assert.match(prompt.payload.text, /needs to run a command/);
  const row = prompt.payload.reply_markup.inline_keyboard[0];
  assert.equal(row.length, 2);
  const allow = row.find((button) => button.text.includes('允许'));
  assert.ok(allow.callback_data.length <= 64);

  h.pushCallback(allow.callback_data, prompt.messageId);
  assert.equal(await within(pending, 'approval outcome'), 'allowed-once');
  const edited = await within(h.waitFor(
    ({ method, payload }) => method === 'editMessageText' && payload.message_id === prompt.messageId,
    'approval edit',
  ), 'approval edit');
  assert.match(edited.payload.text, /已允许一次/);
  assert.ok(h.calls.some(({ method, payload }) => method === 'answerCallbackQuery' && payload.callback_query_id !== undefined));
  h.finishTurn(agent);
});

test('/model list offers buttons; clicking one switches model and then offers reasoning efforts', async (t) => {
  const selections = [];
  const h = await startHarness(t, {
    services: {
      modelController: { catalog: async () => catalog },
      sessionController: {
        selectModel: async (request) => {
          selections.push(request);
          return { selected: { provider: request.provider, model: request.model, ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}) } };
        },
      },
    },
  });
  h.pushMessage({ text: '/model' });
  const list = await within(h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.text?.includes('可用模型'),
    '/model list',
  ), '/model list');
  const keyboard = list.payload.reply_markup.inline_keyboard;
  const first = keyboard.flat().find((button) => button.text.startsWith('1.'));
  assert.ok(first.callback_data.startsWith('m:'));
  h.pushCallback(first.callback_data, list.messageId);
  const edit = await within(h.waitFor(
    ({ method, payload }) => method === 'editMessageText' && payload.text?.includes('请选择推理等级'),
    'effort buttons',
  ), 'effort buttons');
  assert.deepEqual(selections[0], {
    sessionId: 'telegram:1',
    provider: 'newapi',
    model: 'DeepSeek-V4.1-Flash',
    reasoningEffort: 'high',
  });
  const effortButtons = edit.payload.reply_markup.inline_keyboard.flat();
  const low = effortButtons.find((button) => button.text === 'Low');
  assert.ok(low.callback_data.startsWith('e:'));
  h.pushCallback(low.callback_data, list.messageId);
  const done = await within(h.waitFor(
    ({ method, payload }) => method === 'editMessageText' && payload.text?.includes('推理等级：low'),
    'effort switch',
  ), 'effort switch');
  assert.match(done.payload.text, /newapi\/DeepSeek-V4\.1-Flash/);
  assert.equal(selections.length, 2);
  assert.equal(selections[1].reasoningEffort, 'low');
});

test('/sessions lists sessions in the channel cwd and switches on button click', async (t) => {
  const items = [
    { sessionId: 'telegram:1', cwd: '/tmp', updatedAt: 1_700_000_000_000, running: false, blank: false, agentAvailable: true },
    { sessionId: 'telegram:2#cwd-abc', cwd: '/tmp', updatedAt: 1_700_000_100_000, running: false, blank: false, agentAvailable: false },
    { sessionId: 'other:1', cwd: '/elsewhere', updatedAt: 1_700_000_200_000, running: false, blank: false, agentAvailable: false },
  ];
  const h = await startHarness(t, {
    services: {
      sessionController: {
        list: async () => ({ items }),
        selectModel: async () => { throw new Error('not used'); },
      },
    },
  });
  h.pushMessage({ text: '/sessions' });
  const list = await within(h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.text?.includes('当前工作目录下的最近会话'),
    '/sessions list',
  ), '/sessions list');
  assert.match(list.payload.text, /telegram:2#cwd-abc/);
  assert.doesNotMatch(list.payload.text, /other:1/);
  const buttons = list.payload.reply_markup.inline_keyboard.flat();
  assert.equal(buttons.length, 2);
  const target = buttons.find((button) => button.text.includes('2.'));
  h.pushCallback(target.callback_data, list.messageId);
  const edit = await within(h.waitFor(
    ({ method, payload }) => method === 'editMessageText' && payload.text?.includes('已切换到会话'),
    'session switch',
  ), 'session switch');
  assert.match(edit.payload.text, /telegram:2#cwd-abc/);
  // The next message resumes the selected Session instead of creating a new one.
  h.pushMessage({ text: '/status' });
  const status = await within(h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.text?.includes('会话：telegram:2#cwd-abc'),
    'status after switch',
  ), 'status after switch');
  assert.match(status.payload.text, /telegram:2#cwd-abc/);
});

test('photo messages are downloaded, stored as image attachments, and sent as image blocks', async (t) => {
  const savedImages = [];
  const h = await startHarness(t, {
    fileBytes: Buffer.from('fake-jpeg'),
    services: {
      attachments: {
        saveImage: async (input) => {
          savedImages.push(input);
          return { attachmentId: 'img-1', mediaType: input.mediaType, bytes: input.data.length, width: 2, height: 2, name: input.name };
        },
        saveFile: async (input) => ({ attachmentId: 'file-1', name: input.name, bytes: input.data.length }),
      },
    },
  });
  h.pushMessage({
    caption: 'what is this?',
    photo: [
      { file_id: 'small', file_size: 10, width: 1, height: 1 },
      { file_id: 'large', file_size: 100, width: 2, height: 2 },
    ],
  });
  const started = Date.now();
  while (h.followups.length === 0 && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(h.followups.length, 1);
  const content = h.followups[0].content;
  assert.equal(content[0].type, 'text');
  assert.equal(content[0].text, 'what is this?');
  assert.equal(content[1].type, 'image');
  assert.equal(content[1].attachment.attachmentId, 'img-1');
  assert.equal(savedImages.length, 1);
  assert.equal(savedImages[0].mediaType, 'image/jpeg');
  assert.equal(savedImages[0].data.toString('utf8'), 'fake-jpeg');
  assert.ok(h.calls.some(({ method, payload }) => method === 'getFile' && payload.file_id === 'large'));
  assert.ok(h.calls.some(({ method, url }) => method === 'download' && url.endsWith('/file/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ/files/test.bin')));
  h.finishTurn(h.createdAgents.get('telegram:1'));
});

test('document messages are stored as file attachments', async (t) => {
  const savedFiles = [];
  const h = await startHarness(t, {
    services: {
      attachments: {
        saveImage: async () => { throw new Error('not an image'); },
        saveFile: async (input) => {
          savedFiles.push(input);
          return { attachmentId: 'file-1', name: input.name, bytes: input.data.length };
        },
      },
    },
  });
  h.pushMessage({
    document: { file_id: 'doc-1', file_name: 'report.pdf', mime_type: 'application/pdf', file_size: 20 },
  });
  const started = Date.now();
  while (h.followups.length === 0 && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(h.followups.length, 1);
  const content = h.followups[0].content;
  assert.equal(content[0].type, 'text');
  assert.match(content[0].text, /用户发送了文件：report\.pdf/);
  assert.equal(content[1].type, 'file');
  assert.equal(content[1].attachment.attachmentId, 'file-1');
  assert.equal(savedFiles[0].name, 'report.pdf');
  h.finishTurn(h.createdAgents.get('telegram:1'));
});
