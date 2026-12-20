import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  const registeredTools = new Map();
  const warnings = [];
  let disposeEffect;
  let disposed = false;
  let updateSeq = 0;
  let nextMessageId = 1000;
  let nextUserMessageId = 1;
  const agentCtx = {
    tools: {
      register: (definition) => {
        registeredTools.set(definition.name, definition);
        return () => registeredTools.delete(definition.name);
      },
    },
  };

  const makeAgent = (sessionId) => {
    const agent = {
      id: sessionId,
      status: 'idle',
      session: {
        id: sessionId,
        header: { cwd: '/tmp' },
        requestHeader: () => undefined,
        readEvents: async () => options.sessionEvents ?? [],
      },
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
    if (method === 'sendDocument' || method === 'sendPhoto') {
      const id = nextMessageId;
      nextMessageId += 1;
      calls.push({ method, payload: { raw: raw.toString('utf8') }, messageId: id });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, result: { message_id: id } }));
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
    if (method === 'sendChatAction' || method === 'deleteMessage' || method === 'editMessageText' || method === 'answerCallbackQuery'
      || method === 'setMyCommands' || method === 'setMessageReaction') {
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
        await request.setup?.(agentCtx);
        createdAgents.set(request.sessionId, undefined);
        return { agent: makeAgent(request.sessionId), dispose: async () => {} };
      },
      resume: async (request) => {
        if (options.resumeError !== undefined) throw options.resumeError;
        await request.setup?.(agentCtx);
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
    ...(options.config ?? {}),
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
  const pushMessage = (message, chatId = 1) => {
    nextUserMessageId += 1;
    return push({
      message: {
        date: Date.now() / 1000,
        message_id: nextUserMessageId,
        chat: { id: chatId, type: 'private' },
        from: { id: chatId },
        ...message,
      },
    });
  };
  const pushCallback = (data, messageId, chatId = 1) => push({
    callback_query: {
      id: `cb-${updateSeq + 1}`,
      from: { id: chatId },
      message: { chat: { id: chatId, type: 'private' }, message_id: messageId },
      data,
    },
  });
  const finishTurn = (agent) => handlers.get('session/event')(agent.session, {
    type: 'turn/end',
    data: { reason: { kind: 'completed' } },
  });

  return { calls, handlers, followups, createdAgents, registeredTools, warnings, push, pushMessage, pushCallback, finishTurn, waitFor };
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
      sessions: { get: (id) => (id === 'telegram:2#cwd-abc' ? { id } : undefined) },
      sessionTitle: { get: () => ({ title: '选股分析' }) },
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
  assert.match(list.payload.text, /【选股分析】/);
  assert.doesNotMatch(list.payload.text, /other:1/);
  const buttons = list.payload.reply_markup.inline_keyboard.flat();
  assert.equal(buttons.length, 2);
  const target = buttons.find((button) => button.text.includes('2.'));
  assert.match(target.text, /选股分析/);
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

test('coalesces a Telegram album into one prompt with every image', async (t) => {
  const saved = [];
  const h = await startHarness(t, {
    config: { mediaGroupDelayMs: 40 },
    services: {
      attachments: {
        saveImage: async (input) => {
          saved.push(input);
          return {
            attachmentId: `img-${saved.length}`,
            mediaType: input.mediaType,
            bytes: input.data.length,
            width: 1,
            height: 1,
            name: input.name,
          };
        },
        saveFile: async () => { throw new Error('not used'); },
      },
    },
  });
  h.pushMessage({ media_group_id: 'album-1', caption: 'first', photo: [{ file_id: 'p1', file_size: 5 }] });
  h.pushMessage({ media_group_id: 'album-1', caption: 'second', photo: [{ file_id: 'p2', file_size: 5 }] });
  const started = Date.now();
  while (h.followups.length === 0 && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(h.followups.length, 1);
  const content = h.followups[0].content;
  assert.deepEqual(content.filter((block) => block.type === 'text').map((block) => block.text), ['first', 'second']);
  assert.equal(content.filter((block) => block.type === 'image').length, 2);
  assert.equal(saved.length, 2);
  assert.ok(h.calls.some(({ method, payload }) => method === 'getFile' && payload.file_id === 'p1'));
  assert.ok(h.calls.some(({ method, payload }) => method === 'getFile' && payload.file_id === 'p2'));
  h.finishTurn(h.createdAgents.get('telegram:1'));
});

test('approval prompt shows tool arguments and auto-rejects after approvalTimeoutMs', async (t) => {
  const h = await startHarness(t, {
    config: { approvalTimeoutMs: 60 },
    sessionEvents: [{
      type: 'tool/call',
      data: { callId: 'call-9', name: 'bash', arguments: '{"command":"rm -rf /tmp/x"}' },
    }],
  });
  h.pushMessage({ text: 'danger' });
  const started = Date.now();
  while (h.followups.length === 0 && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const agent = h.createdAgents.get('telegram:1');
  const pending = h.handlers.get('approval/request')({
    agent,
    toolName: 'bash',
    callId: 'call-9',
    reason: 'risky',
    signal: new AbortController().signal,
  }, async () => 'unavailable');
  const prompt = await within(h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.reply_markup !== undefined,
    'approval prompt',
  ), 'approval prompt');
  assert.match(prompt.payload.text, /参数：/);
  assert.match(prompt.payload.text, /rm -rf/);
  assert.equal(await within(pending, 'approval timeout'), 'rejected');
  const edit = await within(h.waitFor(
    ({ method, payload }) => method === 'editMessageText' && payload.text?.includes('超时自动拒绝'),
    'timeout edit',
  ), 'timeout edit');
  assert.match(edit.payload.text, /已拒绝/);
  h.finishTurn(agent);
});

test('reads the bot token from botTokenEnv', async (t) => {
  const previous = process.env.TG_TEST_TOKEN;
  process.env.TG_TEST_TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  t.after(() => {
    if (previous === undefined) delete process.env.TG_TEST_TOKEN;
    else process.env.TG_TEST_TOKEN = previous;
  });
  const h = await startHarness(t, { config: { botToken: '', botTokenEnv: 'TG_TEST_TOKEN' } });
  await h.waitFor(({ method }) => method === 'deleteWebhook', 'startup');
  h.pushMessage({ text: '/model' });
  await h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.text?.includes('无法在会话内切换模型'),
    'model refusal',
  );
});

test('registers telegram_send_file for channel agents and uploads a photo', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-tg-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, 'chart.png');
  await writeFile(filePath, Buffer.from('fake-png'));
  const h = await startHarness(t, {
    services: {
      agentPresets: { resolve: async () => 'default', mount: async () => {} },
    },
  });
  h.pushMessage({ text: 'make a chart' });
  const started = Date.now();
  while (!h.registeredTools.has('telegram_send_file') && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const tool = h.registeredTools.get('telegram_send_file');
  assert.ok(tool, 'telegram_send_file must be registered on the channel Agent');
  const result = await tool.execute({ path: filePath, caption: 'chart', kind: 'photo' }, { signal: new AbortController().signal });
  assert.equal(result.kind, 'photo');
  assert.ok(result.messageId > 0);
  const upload = await h.waitFor(({ method }) => method === 'sendPhoto', 'sendPhoto');
  assert.match(upload.payload.raw, /name="caption"/);
  assert.match(upload.payload.raw, /chart/);
  assert.match(upload.payload.raw, /filename="chart\.png"/);
  h.finishTurn(h.createdAgents.get('telegram:1'));
});

test('replies to the user message, reacts, and notices queued prompts', async (t) => {
  const h = await startHarness(t, { config: { reactions: true, queueNotice: true } });
  h.pushMessage({ text: 'first' });
  const started = Date.now();
  while (h.followups.length === 0 && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  h.pushMessage({ text: 'second' });
  await h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.text?.includes('已排队'),
    'queue notice',
  );
  const agent = h.createdAgents.get('telegram:1');
  h.finishTurn(agent);
  const secondStarted = Date.now();
  while (h.followups.length < 2 && Date.now() - secondStarted < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  h.finishTurn(agent);
  const answer = await h.waitFor(
    ({ method, payload }) => method === 'sendMessage'
      && payload.reply_parameters?.message_id === 3
      && payload.text?.includes('本轮没有产出文本'),
    'final reply for the second message',
  );
  assert.equal(answer.payload.reply_parameters.message_id, 3);
  assert.ok(h.calls.some(({ method, payload }) => method === 'setMessageReaction' && payload.reaction?.[0]?.emoji === '👀'));
  assert.ok(h.calls.some(({ method, payload }) => method === 'setMessageReaction' && payload.reaction?.[0]?.emoji === '✅'));
});

test('model switching keeps the current reasoning effort when the target supports it', async (t) => {
  const selections = [];
  const h = await startHarness(t, {
    config: { provider: 'newapi', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'low' },
    services: {
      modelController: { catalog: async () => catalog },
      sessionController: {
        selectModel: async (request) => {
          selections.push(request);
          return {
            selected: {
              provider: request.provider,
              model: request.model,
              ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
            },
          };
        },
      },
    },
  });
  h.pushMessage({ text: '/model 1' });
  await h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.text?.includes('已切换模型'),
    'model switch',
  );
  assert.equal(selections[0].reasoningEffort, 'low');
});

test('/sessions switch reports a writer lock and keeps the current session', async (t) => {
  const h = await startHarness(t, {
    resumeError: Object.assign(new Error('SessionAlreadyOwnedError: writer held'), { name: 'SessionAlreadyOwnedError' }),
    services: {
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'telegram:1', cwd: '/tmp', updatedAt: 1, running: false, blank: false },
            { sessionId: 'telegram:9', cwd: '/tmp', updatedAt: 2, running: false, blank: false },
          ],
        }),
        selectModel: async () => { throw new Error('not used'); },
      },
    },
  });
  h.pushMessage({ text: '/sessions' });
  const list = await within(h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.text?.includes('当前工作目录下的最近会话'),
    '/sessions list',
  ), '/sessions list');
  const target = list.payload.reply_markup.inline_keyboard.flat().find((button) => button.text.startsWith('2.'));
  h.pushCallback(target.callback_data, list.messageId);
  const failure = await within(h.waitFor(
    ({ method, payload }) => method === 'editMessageText' && payload.text?.includes('切换失败'),
    'switch failure',
  ), 'switch failure');
  assert.match(failure.payload.text, /writer held/);
  h.pushMessage({ text: '/status' });
  const status = await within(h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.text?.includes('会话：telegram:1'),
    'status after failed switch',
  ), 'status after failed switch');
  assert.match(status.payload.text, /会话：telegram:1/);
});

test('provider JSON failure explains that broken history needs /new', async (t) => {
  const h = await startHarness(t);
  h.pushMessage({ text: 'hello' });
  const started = Date.now();
  while (h.followups.length === 0 && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const agent = h.createdAgents.get('telegram:1');
  h.handlers.get('session/event')(agent.session, {
    type: 'turn/end',
    data: {
      reason: {
        kind: 'error',
        error: {
          message: 'Failed to parse the request body as JSON: messages[20].content[0].content[0].text: unexpected end of hex escape at line 1 column 133180',
        },
      },
    },
  });
  const failure = await within(h.waitFor(
    ({ method, payload }) => method === 'sendMessage' && payload.text?.includes('本轮失败'),
    'failure message',
  ), 'failure message');
  assert.match(failure.payload.text, /\/new/);
  assert.match(failure.payload.text, /Unicode/);
});
