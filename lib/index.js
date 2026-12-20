/**
 * dsh-channel-telegram — a Telegram channel plugin for DeepSeek Harness.
 *
 * Mounted inside a harness profile, this plugin owns a Telegram long-poll loop
 * and drives ordinary harness agents in-process: one chat maps to one Session,
 * every incoming text becomes a user message on that Session, and assistant
 * text is streamed back to the chat.
 *
 * It deliberately keeps the surface small:
 *   - only text messages are handled;
 *   - an allowlist is mandatory unless `allowAllChats` is set explicitly;
 *   - permissions (sandbox mode, approval policy) come from the deployment
 *     profile, never from this plugin.
 *
 * @module dsh-channel-telegram
 */

import { createHash, randomUUID } from 'node:crypto';
import { appendFile, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';

import { findModelEntries, flattenModelCatalog, formatModelCatalog, parseModelCommand } from './model-command.js';
import { resolveComposition } from './preset.js';
import { createProgressReporter } from './progress.js';
import { createStreamPreviewer } from './stream.js';
import { advanceUpdateOffset, drainPendingUpdates, primeUpdates } from './startup.js';
import { createTelegramClient } from './telegram-client.js';

export const name = 'channel-telegram';

/** Services required before `apply` runs. */
export const inject = ['agents'];

/**
 * Defaults applied to every absent field. Kept inline so the plugin stays
 * dependency-free: any profile can install it from a git URL without a
 * registry round-trip.
 */
const DEFAULTS = {
  apiBase: 'https://api.telegram.org',
  allowedChatIds: [],
  allowedUserIds: [],
  allowAllChats: false,
  // 模型不设默认值：留空即跟随 profile 的 `agent-default-model`，
  // 避免插件把某个具体 provider/model 写死（换模型应该在 profile 里改）。
  provider: '',
  model: '',
  reasoningEffort: '',
  agentPreset: '',
  cwd: '',
  pollTimeoutSeconds: 30,
  requestTimeoutMs: 15000,
  maxUpdateAgeSeconds: 600,
  // 一轮任务最多跑多久；超时会强制取消并把队列放出来。0 表示不超时。
  turnTimeoutMs: 600000,
  maxMessageChars: 4000,
  progressAfterMs: 8000,
  progressThrottleMs: 4000,
  // 流式预览默认关闭：预览是纯文本的近似显示，开启后才会随 text-delta 逐段编辑。
  streamPreview: false,
  streamThrottleMs: 3000,
  // Telegram Bot API getFile 下载上限为 20MB；更大的文件请在 GUI 里上传。
  maxMediaBytes: 20 * 1024 * 1024,
  // 相册（media group）合并窗口：同组消息在这个窗口内合并成一条 prompt。
  mediaGroupDelayMs: 1500,
  // 审批按钮等待上限；超时自动拒绝。0 = 跟随本轮超时。
  approvalTimeoutMs: 300000,
  // 从环境变量读取 botToken（避免把 token 明文写进 profile）。
  botTokenEnv: '',
  // 任务排队时回复一条提示。
  queueNotice: true,
  // 收到/完成时给用户消息加 👀 / ✅ 反应。
  reactions: true,
  // 全局同时运行的 turn 上限；0 = 不限制。
  maxConcurrentTurns: 0,
  proxy: '',
};

/**
 * Opt-in trace: `DSH_CHANNEL_TELEGRAM_DEBUG=/path` appends channel lifecycle
 * steps to a file. Silent (no file, no cost) unless that variable is set.
 */
const debug = (message) => {
  const file = process.env.DSH_CHANNEL_TELEGRAM_DEBUG;
  if (!file) return;
  try {
    appendFile(file, `${new Date().toISOString()} ${message}\n`, () => {});
  } catch { /* 诊断日志失败不影响通道 */ }
};

const isStringArray = (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string');

/**
 * Normalize raw profile YAML into the shape `apply` relies on.
 * @param raw - whatever the profile patch supplied.
 * @returns the config with every default filled in.
 */
function normalizeConfig(raw) {
  const config = {
    botToken: raw.botToken ?? '',
    botTokenEnv: raw.botTokenEnv ?? DEFAULTS.botTokenEnv,
    apiBase: raw.apiBase ?? DEFAULTS.apiBase,
    allowedChatIds: raw.allowedChatIds ? [...raw.allowedChatIds] : DEFAULTS.allowedChatIds,
    allowedUserIds: raw.allowedUserIds ? [...raw.allowedUserIds] : DEFAULTS.allowedUserIds,
    allowAllChats: raw.allowAllChats === true,
    provider: raw.provider ?? DEFAULTS.provider,
    model: raw.model ?? DEFAULTS.model,
    reasoningEffort: raw.reasoningEffort ?? DEFAULTS.reasoningEffort,
    agentPreset: raw.agentPreset ?? DEFAULTS.agentPreset,
    cwd: raw.cwd ?? DEFAULTS.cwd,
    pollTimeoutSeconds: raw.pollTimeoutSeconds ?? DEFAULTS.pollTimeoutSeconds,
    requestTimeoutMs: raw.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    maxUpdateAgeSeconds: raw.maxUpdateAgeSeconds ?? DEFAULTS.maxUpdateAgeSeconds,
    turnTimeoutMs: raw.turnTimeoutMs ?? DEFAULTS.turnTimeoutMs,
    maxMessageChars: raw.maxMessageChars ?? DEFAULTS.maxMessageChars,
    progressAfterMs: raw.progressAfterMs ?? DEFAULTS.progressAfterMs,
    progressThrottleMs: raw.progressThrottleMs ?? DEFAULTS.progressThrottleMs,
    streamPreview: raw.streamPreview === true,
    streamThrottleMs: raw.streamThrottleMs ?? DEFAULTS.streamThrottleMs,
    maxMediaBytes: raw.maxMediaBytes ?? DEFAULTS.maxMediaBytes,
    mediaGroupDelayMs: raw.mediaGroupDelayMs ?? DEFAULTS.mediaGroupDelayMs,
    approvalTimeoutMs: raw.approvalTimeoutMs ?? DEFAULTS.approvalTimeoutMs,
    queueNotice: raw.queueNotice !== false,
    reactions: raw.reactions !== false,
    maxConcurrentTurns: raw.maxConcurrentTurns ?? DEFAULTS.maxConcurrentTurns,
    proxy: raw.proxy ?? DEFAULTS.proxy,
  };
  return Object.freeze(config);
}

/**
 * Standard-Schema config validator. Cordis calls `~standard.validate` before
 * `apply`, so shape errors surface as plugin-load failures instead of as a
 * half-started poll loop.
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-channel-telegram',
    /**
     * @param value - raw patch config.
     * @returns `{ value }` with defaults, or `{ issues }` for a rejected shape.
     */
    validate(value) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'channel-telegram: config 必须是对象', path: [] }] };
      }
      const issues = [];
      const botToken = typeof value.botToken === 'string' ? value.botToken : '';
      const botTokenEnv = typeof value.botTokenEnv === 'string' ? value.botTokenEnv : '';
      if (value.botTokenEnv !== undefined && typeof value.botTokenEnv !== 'string') {
        issues.push({ message: 'botTokenEnv 必须是环境变量名字符串', path: ['botTokenEnv'] });
      }
      if (botToken === '' && botTokenEnv === '') {
        issues.push({ message: 'botToken 或 botTokenEnv 必填（BotFather token 或存放它的环境变量名）', path: ['botToken'] });
      }
      for (const key of ['allowedChatIds', 'allowedUserIds']) {
        if (value[key] !== undefined && !isStringArray(value[key])) {
          issues.push({ message: `${key} 必须是字符串数组（Telegram 的 id 会超出 JS 安全整数范围）`, path: [key] });
        }
      }
      if (value.allowAllChats !== undefined && typeof value.allowAllChats !== 'boolean') {
        issues.push({ message: 'allowAllChats 必须是布尔值', path: ['allowAllChats'] });
      }
      if (value.agentPreset !== undefined && typeof value.agentPreset !== 'string') {
        issues.push({ message: 'agentPreset 必须是字符串（空串 = 跟随 profile 默认）', path: ['agentPreset'] });
      }
      if (value.pollTimeoutSeconds !== undefined && !(typeof value.pollTimeoutSeconds === 'number' && value.pollTimeoutSeconds >= 1)) {
        issues.push({ message: 'pollTimeoutSeconds 必须是 >= 1 的数字', path: ['pollTimeoutSeconds'] });
      }
      if (value.requestTimeoutMs !== undefined && !(Number.isFinite(value.requestTimeoutMs) && value.requestTimeoutMs >= 1000)) {
        issues.push({ message: 'requestTimeoutMs 必须是 >= 1000 的有限数字', path: ['requestTimeoutMs'] });
      }
      if (value.maxUpdateAgeSeconds !== undefined && !(Number.isFinite(value.maxUpdateAgeSeconds) && value.maxUpdateAgeSeconds >= 0)) {
        issues.push({ message: 'maxUpdateAgeSeconds 必须是 >= 0 的有限数字（0 = 不过滤）', path: ['maxUpdateAgeSeconds'] });
      }
      if (value.maxMessageChars !== undefined && !(typeof value.maxMessageChars === 'number' && value.maxMessageChars >= 64)) {
        issues.push({ message: 'maxMessageChars 必须是 >= 64 的数字', path: ['maxMessageChars'] });
      }
      if (value.turnTimeoutMs !== undefined && !(Number.isInteger(value.turnTimeoutMs) && value.turnTimeoutMs >= 0)) {
        issues.push({ message: 'turnTimeoutMs 必须是 >= 0 的整数毫秒（0 = 不超时）', path: ['turnTimeoutMs'] });
      }
      if (value.progressAfterMs !== undefined && !(Number.isFinite(value.progressAfterMs) && value.progressAfterMs >= 0)) {
        issues.push({ message: 'progressAfterMs 必须是 >= 0 的有限数字（0 = 关闭）', path: ['progressAfterMs'] });
      }
      if (value.progressThrottleMs !== undefined && !(Number.isFinite(value.progressThrottleMs) && value.progressThrottleMs >= 1000)) {
        issues.push({ message: 'progressThrottleMs 必须是 >= 1000 的有限数字', path: ['progressThrottleMs'] });
      }
      if (value.streamPreview !== undefined && typeof value.streamPreview !== 'boolean') {
        issues.push({ message: 'streamPreview 必须是布尔值', path: ['streamPreview'] });
      }
      if (value.streamThrottleMs !== undefined && !(Number.isFinite(value.streamThrottleMs) && value.streamThrottleMs >= 1000)) {
        issues.push({ message: 'streamThrottleMs 必须是 >= 1000 的有限数字', path: ['streamThrottleMs'] });
      }
      if (value.maxMediaBytes !== undefined && !(Number.isFinite(value.maxMediaBytes) && value.maxMediaBytes >= 1024)) {
        issues.push({ message: 'maxMediaBytes 必须是 >= 1024 的有限数字', path: ['maxMediaBytes'] });
      }
      if (value.mediaGroupDelayMs !== undefined && !(Number.isFinite(value.mediaGroupDelayMs) && value.mediaGroupDelayMs >= 0)) {
        issues.push({ message: 'mediaGroupDelayMs 必须是 >= 0 的有限数字', path: ['mediaGroupDelayMs'] });
      }
      if (value.approvalTimeoutMs !== undefined && !(Number.isInteger(value.approvalTimeoutMs) && value.approvalTimeoutMs >= 0)) {
        issues.push({ message: 'approvalTimeoutMs 必须是 >= 0 的整数毫秒（0 = 不单独超时）', path: ['approvalTimeoutMs'] });
      }
      if (value.queueNotice !== undefined && typeof value.queueNotice !== 'boolean') {
        issues.push({ message: 'queueNotice 必须是布尔值', path: ['queueNotice'] });
      }
      if (value.reactions !== undefined && typeof value.reactions !== 'boolean') {
        issues.push({ message: 'reactions 必须是布尔值', path: ['reactions'] });
      }
      if (value.maxConcurrentTurns !== undefined && !(Number.isInteger(value.maxConcurrentTurns) && value.maxConcurrentTurns >= 0)) {
        issues.push({ message: 'maxConcurrentTurns 必须是 >= 0 的整数（0 = 不限制）', path: ['maxConcurrentTurns'] });
      }
      if (typeof value.cwd !== 'string' || value.cwd === '') {
        issues.push({ message: 'cwd 必填：Telegram 会话需要在明确的目录里运行（不再回退到宿主进程目录）', path: ['cwd'] });
      }
      const provider = value.provider ?? '';
      const model = value.model ?? '';
      const routingConfigured = provider !== '' || model !== '';
      if (routingConfigured) {
        if (typeof provider !== 'string' || typeof model !== 'string' || provider === '' || model === '') {
          issues.push({ message: 'provider 与 model 要么都配置，要么都省略（省略即跟随 profile 的 agent-default-model）', path: ['provider'] });
        }
        if (value.reasoningEffort !== undefined && typeof value.reasoningEffort !== 'string') {
          issues.push({ message: 'reasoningEffort 必须是字符串', path: ['reasoningEffort'] });
        }
      } else if (typeof value.reasoningEffort === 'string' && value.reasoningEffort !== '') {
        issues.push({ message: 'reasoningEffort 需要同时配置 provider 与 model', path: ['reasoningEffort'] });
      }
      if (value.proxy !== undefined && !(typeof value.proxy === 'string' && (/^http(s)?:\/\//.test(value.proxy) || value.proxy === ''))) {
        issues.push({ message: 'proxy 必须是空字符串或 http(s):// 代理地址', path: ['proxy'] });
      }
      if (issues.length > 0) return { issues };
      return { value: normalizeConfig(value) };
    },
  },
};

const HELP_TEXT = [
  'Telegram ↔ DeepSeek Harness 通道已连接。',
  '',
  '直接发一条消息就是一个任务，Harness 会在 cwd 里执行并回复结果。',
  '也可以发送图片、文档、语音或视频（带说明文字会一起交给 Agent）。',
  '',
  '命令：',
  '/model — 查看可用模型，按序号、按钮或 provider/model 切换',
  '/model <序号> [推理等级] — 切换模型并可选指定推理等级',
  '/model default — 选回 profile 当前的默认模型',
  '/sessions — 列出当前工作目录下的历史会话并切换',
  '/stop — 停止正在跑的任务并清空排队消息',
  '/new — 结束当前会话并开一个新会话',
  '/status — 查看当前会话、模型和工作目录',
  '/help — 显示这段说明',
].join('\n');

/** Whether one allowlist entry matches an id. */
function listed(list, id) {
  return list.some((entry) => String(entry).trim() === String(id));
}

/**
 * Install the Telegram channel: one poll loop plus one agent per chat.
 * @param ctx - harness context with the `agents` service.
 * @param config - resolved and schema-defaulted plugin config.
 */
export function apply(ctx, config) {
  const token = String(
    config.botTokenEnv ? (process.env[config.botTokenEnv] ?? '') : (config.botToken ?? ''),
  ).trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    if (config.botTokenEnv) {
      throw new Error(`channel-telegram: 环境变量 ${config.botTokenEnv} 未提供有效的 BotFather token`);
    }
    throw new Error('channel-telegram: botToken 不是有效的 BotFather token');
  }
  if (!config.allowAllChats && config.allowedChatIds.length === 0 && config.allowedUserIds.length === 0) {
    throw new Error('channel-telegram: 必须配置 allowedChatIds 或 allowedUserIds；确认放开请显式设置 allowAllChats: true');
  }
  if (!Number.isFinite(config.pollTimeoutSeconds) || config.pollTimeoutSeconds < 1) {
    throw new Error('channel-telegram: pollTimeoutSeconds 必须是正数');
  }

  // 模型不是插件常量：显式配置优先，否则读本 profile 的 agent-default-model
  // 服务，与 Web GUI 用的是同一份配置。每次现读而不是缓存服务实例：
  // /model 会改写 profile 默认，配置编辑器重载后拿到的是新服务。
  const lookupDefaultModel = () => ctx.get('agentDefaultModel');
  if (config.provider === '' && typeof lookupDefaultModel()?.currentSelection !== 'function') {
    throw new Error(
      'channel-telegram: 未配置 provider/model，本 profile 也没有 agent-default-model 服务；' +
        '请在插件配置里同时写 provider 与 model，或在 profile 里配置 agent-default-model 条目',
    );
  }
  const cwd = resolve(config.cwd || process.cwd());
  if (!existsSync(cwd)) {
    throw new Error(`channel-telegram: cwd 不存在：${cwd}`);
  }

  const log = (message) => ctx.logger.info(message);
  /** Failures the operator must see in the host log, not only in the chat. */
  const warn = (message) => ctx.logger.warn(message);

  if (config.proxy) {
    log(`Telegram 通道使用代理 ${config.proxy}（插件内自带 CONNECT 隧道，不改宿主环境）`);
  }
  const controller = new AbortController();
  // The client builds Bot API URLs from botToken; pass the resolved value when
  // the token came from botTokenEnv.
  const clientConfig = Object.freeze({ ...config, botToken: token });
  const client = createTelegramClient(clientConfig, controller.signal);
  /** chat id → its Session and the reply buffer for the running turn. */
  const chats = new Map();
  /** Session id → its chat state, for event routing. */
  const bySessionId = new Map();
  /** Short callback ids → the action they stand for. Telegram caps callback_data at 64 bytes. */
  const pendingApprovals = new Map();
  const modelChoices = new Map();
  const effortChoices = new Map();
  const sessionChoices = new Map();
  /** chatId:mediaGroupId → buffered album messages waiting for the coalescing window. */
  const pendingMediaGroups = new Map();
  let choiceSeq = 0;
  const rememberChoice = (map, payload) => {
    choiceSeq += 1;
    const key = String(choiceSeq);
    map.set(key, payload);
    // Bound the maps: old messages stop working after this many newer choices.
    while (map.size > 200) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    return key;
  };

  /** Global turn limiter (`maxConcurrentTurns`); 0 disables it. */
  let activeTurns = 0;
  const turnWaiters = [];
  const acquireTurnSlot = () => {
    const limit = config.maxConcurrentTurns;
    if (!(limit > 0) || activeTurns < limit) {
      activeTurns += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => turnWaiters.push(resolve));
  };
  const releaseTurnSlot = () => {
    const next = turnWaiters.shift();
    if (next !== undefined) {
      // Hand the slot directly to the next waiter.
      next();
      return;
    }
    activeTurns = Math.max(0, activeTurns - 1);
  };

  let offset = 0;
  let disposed = false;

  const chatStateFor = (chatId) => {
    const existing = chats.get(chatId);
    if (existing) return existing;
    const fresh = {
      chatId,
      /** Bumped by /new; part of a fresh Session identity. */
      generation: 0,
      sessionId: `telegram:${chatId}`,
      agent: undefined,
      /** Owned AgentHandle, so /new and session recovery can tear the old agent down. */
      handle: undefined,
      opening: undefined,
      /** Whether this Session is live (created/resumed) in the current host. */
      sessionReady: false,
      /** Serializes prompts for one chat so two messages never interleave. */
      chain: Promise.resolve(),
      /** Prompts queued under an older generation are dropped after /stop or /new. */
      queueGen: 0,
      /** Number of prompts accepted but not yet finished (running + queued). */
      queueDepth: 0,
      /** When the current turn started, for /status. */
      turnStartedAt: undefined,
      /** True from the moment a prompt is accepted until its turn settles. */
      busy: false,
      buffer: [],
      typing: undefined,
      progress: undefined,
      /** Live stream-preview state machine for the running turn (opt-in). */
      stream: undefined,
      failure: undefined,
      /** Deferred resolved by the running turn's `turn/end`. */
      pending: undefined,
    };
    chats.set(chatId, fresh);
    bySessionId.set(fresh.sessionId, fresh);
    return fresh;
  };

  const nextSessionId = (chat) => {
    chat.generation += 1;
    return `telegram:${chat.chatId}#${chat.generation}-${Date.now()}`;
  };

  /**
   * Stable alternate identity for one chat + cwd. Used when the plain
   * `telegram:<chatId>` id is already persisted under another cwd: a random
   * generation would give up history on every restart, while this id is
   * derived again on the next boot and resumes the same Session.
   */
  const cwdSessionSuffix = createHash('sha1').update(cwd).digest('hex').slice(0, 10);
  const stableCwdSessionId = (chatId) => `telegram:${chatId}#cwd-${cwdSessionSuffix}`;

  /** Point the chat (and event routing) at another Session identity. */
  const adoptSessionId = (chat, sessionId) => {
    if (chat.sessionId === sessionId) return;
    bySessionId.delete(chat.sessionId);
    chat.sessionId = sessionId;
    chat.sessionReady = false;
    chat.agent = undefined;
    bySessionId.set(sessionId, chat);
  };

  /** Rotate a chat onto a fresh Session identity. */
  const rotateSession = (chat) => {
    const handle = chat.handle;
    chat.handle = undefined;
    if (handle !== undefined) {
      // Detach the old Agent first: it may still be draining a cancelled turn.
      void handle.dispose().catch((error) => debug(`dispose old agent failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    adoptSessionId(chat, nextSessionId(chat));
  };

  /** Move off a Session whose cwd does not match this channel. */
  const rejectMismatchedSession = (chat) => {
    const stableId = stableCwdSessionId(chat.chatId);
    const handle = chat.handle;
    chat.handle = undefined;
    if (handle !== undefined) {
      void handle.dispose().catch((error) => debug(`dispose mismatched agent failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (chat.sessionId !== stableId) adoptSessionId(chat, stableId);
    else recoverSessionId(chat);
  };

  /** Effective route for new Sessions: explicit override, else the profile default. */
  const activeModel = () => {
    if (config.provider !== '') {
      return { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort };
    }
    const selection = lookupDefaultModel()?.currentSelection?.();
    if (selection === undefined) {
      throw new Error('channel-telegram: 找不到默认模型：profile 未提供 agent-default-model 服务');
    }
    return {
      provider: selection.provider,
      model: selection.model,
      reasoningEffort: config.reasoningEffort || selection.reasoningEffort || '',
    };
  };

  const agentOptions = () => {
    const route = activeModel();
    return {
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
    };
  };

  /** Tools that need a human UI; without one their legacy wait never settles. */
  const INTERACTIVE_TOOLS = new Set(['ask_user_question']);

  /**
   * Deny UI-only tools for channel agents.
   *
   * `ask_user_question` defaults to the legacy blocking wait: with no client
   * attached it never settles, so the turn never ends and the channel never
   * sends the buffered answer (the 2026-12-13 Telegram hang). A guard denial
   * returns an ordinary tool error, so the model can continue and put the
   * question in prose, which the channel does deliver.
   *
   * Restricting the tool schema does not work here: preset tools register
   * under the agent's own subtree, which a scope restriction cannot filter.
   */
  const guardInteractiveTools = (agentCtx) => {
    const tools = agentCtx?.tools ?? agentCtx?.get?.('tools');
    if (tools === undefined || typeof tools.guard !== 'function') {
      debug('tools.guard 不可用，跳过 Telegram 交互工具守卫');
      return;
    }
    tools.guard((exec) => {
      if (!INTERACTIVE_TOOLS.has(exec?.name)) return undefined;
      debug(`denied ${exec.name} for a channel agent`);
      return 'Telegram 通道没有交互式问答界面：把问题直接写进回复正文，让用户用下一条消息回答；不要重复调用 ask_user_question。';
    });
  };

  /**
   * Legacy reinstall of the Session's durable model selection on a newly
   * created or resumed Agent.
   *
   * Older DSH releases (through 0.2.x) keep the mutable selection on the
   * Session controller and need `selectionFor(agent)`. From 0.3.0-rc.3 the
   * Agent's own `AgentModel` reads the durable `modelSelection` projection, so
   * no controller call is needed there and this stays a best-effort no-op.
   */
  const restoreModelSelection = (agent) => {
    const sessionController = ctx.get('sessionController');
    if (sessionController === undefined || typeof sessionController.selectionFor !== 'function') return;
    try {
      sessionController.selectionFor(agent);
      debug(`restored model selection for ${agent.id}`);
    } catch (error) {
      debug(`restore model selection failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /** Working directory recorded on a live Session, from its durable header. */
  const sessionCwdOf = (agent) => agent?.session?.header?.cwd;

  /**
   * Reuse a live Agent for this Session, else create one, else resume the
   * persisted Session (first message after a restart lands here).
   *
   * A resumed Session must still belong to this channel's `cwd`: Session ids
   * are global, and an id persisted by an older profile/config (e.g. the
   * `.test-workspace` test session) would otherwise silently bind the chat to
   * another directory and a foreign history. Mismatches are detached and the
   * chat moves to the stable cwd-derived identity.
   */
  const openAgent = async (chat) => {
    debug(`openAgent start ${chat.sessionId}`);
    const live = ctx.agents.get(chat.sessionId);
    if (live) {
      const liveCwd = sessionCwdOf(live);
      if (liveCwd === undefined || resolve(liveCwd) === cwd) return live;
      warn(`[tg ${chat.chatId}] 会话 ${chat.sessionId} 的 cwd 是 ${liveCwd}，与配置 ${cwd} 不一致；改用新会话`);
      rejectMismatchedSession(chat);
    }
    const composition = await resolveComposition(ctx.get('agentPresets'), config.agentPreset, {
      debug,
      guard: guardInteractiveTools,
      setup: (agentCtx) => installChannelTools(agentCtx, chat),
    });
    try {
      // `agents.create` publishes { agent, dispose }; only `agent` drives the loop.
      const created = await ctx.agents.create({
        sessionId: chat.sessionId,
        meta: {
          cwd,
          ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }),
        },
        agentOptions: agentOptions(),
        ...(composition.setup === undefined ? {} : { setup: composition.setup }),
      });
      debug('agents.create resolved');
      chat.handle = created;
      restoreModelSelection(created.agent);
      return created.agent;
    } catch (createError) {
      if (createError?.code === 'ERR_CHANNEL_TELEGRAM_AGENT_PRESET') throw createError;
      debug(`agents.create threw: ${createError instanceof Error ? createError.message : String(createError)}`);
      // A Session persisted by an earlier process cannot be created again:
      // resume it so a bot restart keeps the same conversation.
      try {
        const resumed = await ctx.agents.resume({
          resumeSessionId: chat.sessionId,
          agentOptions: agentOptions(),
          ...(composition.setup === undefined ? {} : { setup: composition.setup }),
        });
        const resumedCwd = sessionCwdOf(resumed.agent);
        if (resumedCwd === undefined || resolve(resumedCwd) !== cwd) {
          warn(`[tg ${chat.chatId}] 持久会话 ${chat.sessionId} 的 cwd 是 ${resumedCwd ?? '未知'}，与配置 ${cwd} 不一致；改用新会话`);
          await resumed.dispose().catch((error) => debug(`dispose mismatched session failed: ${error instanceof Error ? error.message : String(error)}`));
          rejectMismatchedSession(chat);
          throw Object.assign(new Error(`session id for chat ${chat.chatId} belongs to another cwd, retrying with a fresh identity`), { recoverable: true });
        }
        debug('agents.resume resolved');
        chat.handle = resumed;
        restoreModelSelection(resumed.agent);
        return resumed.agent;
      } catch (resumeError) {
        if (resumeError?.code === 'ERR_CHANNEL_TELEGRAM_AGENT_PRESET') throw resumeError;
        if (resumeError?.recoverable === true) throw resumeError;
        debug(`agents.resume threw: ${resumeError instanceof Error ? resumeError.message : String(resumeError)}`);
        // The id is held by another owner (or left in a state we cannot load):
        // move this chat onto a fresh identity and let the caller retry once.
        recoverSessionId(chat);
        throw Object.assign(new Error(`session id for chat ${chat.chatId} was unusable, retrying with a fresh identity`), { recoverable: true });
      }
    }
  };

  const ensureAgent = async (chat) => {
    debug(`ensureAgent enter agent=${chat.agent === undefined ? 'none' : 'live'}`);
    if (chat.agent) return chat.agent;
    if (!chat.opening) {
      chat.opening = (async () => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const agent = await openAgent(chat);
            chat.agent = agent;
            bySessionId.set(chat.sessionId, chat);
            chat.sessionReady = true;
            log(`[tg ${chat.chatId}] 会话已就绪：${chat.sessionId}`);
            return agent;
          } catch (error) {
            // The id was minted anew inside openAgent: retry once on it.
            if (error?.recoverable === true && attempt === 0) continue;
            throw error;
          }
        }
        throw new Error(`[tg ${chat.chatId}] 无法建立会话`);
      })();
      chat.opening.catch(() => {}).finally(() => { chat.opening = undefined; });
    }
    return chat.opening;
  };

  /**
   * Make the chat's Session live. The Web host exposes `sessionController`,
   * but it is only reachable through Cordis injection, so the low-level
   * `agents` service remains the portable path.
   */
  const ensureSession = async (chat) => {
    debug(`ensureSession enter ready=${chat.sessionReady}`);
    if (chat.sessionReady) return;
    await ensureAgent(chat);
    chat.sessionReady = true;
  };

  const errorText = (error) => (error instanceof Error ? error.message : String(error));

  const setReaction = (chatId, messageId, emoji) => {
    if (config.reactions !== true || messageId === undefined || messageId === null) return;
    void client.call('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: emoji === undefined ? [] : [{ type: 'emoji', emoji }],
    }).catch((error) => debug(`setMessageReaction failed: ${errorText(error)}`));
  };

  /**
   * Pick the reasoning effort for a model switch: explicit wins, else keep the
   * current effort when the target model supports it, else the catalog default.
   */
  const effortForModel = (model, currentEffort, explicitEffort) => {
    if (explicitEffort !== undefined) return explicitEffort;
    const efforts = Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : [];
    if (currentEffort !== undefined && efforts.some((effort) => effort.id === currentEffort)) return currentEffort;
    return model?.reasoning?.defaultEffort;
  };

  /**
   * Give each channel Agent a `telegram_send_file` tool so deliverables can be
   * sent straight to the chat.
   */
  const installChannelTools = (agentCtx, chat) => {
    const tools = agentCtx?.tools ?? agentCtx?.get?.('tools');
    if (tools === undefined || typeof tools.register !== 'function') return;
    const maxMediaBytes = config.maxMediaBytes ?? 20 * 1024 * 1024;
    tools.register({
      name: 'telegram_send_file',
      description: 'Send one existing local file or image to the current Telegram chat so the user receives it directly in the conversation. Use for reports, charts, screenshots, or other deliverables; prefer your final text reply when it suffices.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: {
            type: 'string',
            description: 'Path of an existing regular file. Relative paths use the Session working directory.',
          },
          caption: {
            type: 'string',
            description: 'Optional short caption shown with the file, at most 1024 characters.',
          },
          kind: {
            type: 'string',
            enum: ['document', 'photo'],
            description: 'Use photo for images that should render inline; document for everything else.',
          },
        },
        required: ['path'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            messageId: { type: 'integer' },
            kind: { type: 'string' },
            path: { type: 'string' },
          },
          required: ['messageId', 'kind', 'path'],
        },
        render: (_args, value) => [{ type: 'text', text: `Sent ${value.path} to Telegram (message ${value.messageId}).` }],
      },
      async execute(args) {
        const rawPath = typeof args?.path === 'string' ? args.path.trim() : '';
        if (rawPath === '') throw new Error('path must be a non-empty string');
        const target = resolve(cwd, rawPath);
        const info = await stat(target);
        if (!info.isFile()) throw new Error(`not a regular file: ${rawPath}`);
        if (info.size > maxMediaBytes) {
          throw new Error(`file is too large: ${info.size} bytes (limit ${maxMediaBytes})`);
        }
        const data = await readFile(target);
        const image = /^\.(jpe?g|png|webp|gif)$/i.test(extname(target));
        // Telegram's sendPhoto accepts up to 10MB; larger images go as documents.
        const kind = args?.kind === 'photo' && image && info.size <= 10 * 1024 * 1024 ? 'photo' : 'document';
        const result = await client.uploadFile(chat.chatId, {
          data,
          filename: basename(target),
          caption: typeof args?.caption === 'string' ? args.caption : undefined,
          kind,
        });
        return { messageId: result?.message_id, kind, path: rawPath };
      },
    });
  };

  /** Best-effort edit of a bot message; falls back to a fresh message when editing is impossible. */
  const editOrSend = async (chatId, messageId, text, replyMarkup) => {
    const markup = replyMarkup ?? { inline_keyboard: [] };
    if (messageId !== undefined && messageId !== null) {
      try {
        await client.call('editMessageText', { chat_id: chatId, message_id: messageId, text, reply_markup: markup });
        return;
      } catch (error) {
        debug(`editMessageText failed: ${errorText(error)}`);
      }
    }
    await client.sendText(chatId, text, { replyMarkup: markup });
  };

  /** Switch one chat onto an existing Session (used by /sessions and its buttons). */
  const switchSession = async (chat, sessionId) => {
    abortTurn(chat, 'rotated');
    // Let an in-flight create/resume finish before replacing the identity, so
    // a late resolution cannot attach the old Agent to the new Session id.
    if (chat.opening !== undefined) await chat.opening.catch(() => {});
    const handle = chat.handle;
    chat.handle = undefined;
    if (handle !== undefined) {
      void handle.dispose().catch((error) => debug(`dispose old agent failed: ${errorText(error)}`));
    }
    adoptSessionId(chat, sessionId);
  };

  const approvalPromptText = (req, argsText, outcome, note) => {
    const lines = [`⚠️ 工具 ${req.toolName} 请求执行需要审批`];
    const reason = req.displayReason?.zh ?? req.displayReason?.en ?? req.reason;
    if (reason) lines.push(`原因：${reason}`);
    if (argsText) lines.push(`参数：${argsText}`);
    if (req.callId) lines.push(`调用：${req.callId}`);
    if (outcome === undefined) {
      const timeout = config.approvalTimeoutMs ?? 0;
      lines.push('', timeout > 0
        ? `请在下方选择；${Math.round(timeout / 1000)} 秒内未操作会自动拒绝，本轮结束也会取消。`
        : '请在下方选择；本轮结束或超时会自动取消。');
    } else {
      lines.push('', `${outcome === 'allowed-once' ? '✅ 已允许一次' : outcome === 'rejected' ? '❌ 已拒绝' : '⌛ 已取消'}${note ? `（${note}）` : ''}`);
    }
    return lines.join('\n');
  };

  /**
   * Answer an approval request for one of this channel's Agents with Telegram
   * inline buttons. Requests for any other Agent (e.g. a Web GUI Session) are
   * delegated to the remaining answerers.
   */
  const answerApprovalRequest = async (req, next) => {
    const agent = req?.agent;
    const chat = agent?.session === undefined ? undefined : bySessionId.get(String(agent.session.id));
    if (chat === undefined || chat.agent !== agent) return next();
    let argsText;
    if (req.callId !== undefined && typeof agent.session?.readEvents === 'function') {
      try {
        const events = await agent.session.readEvents();
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const event = events[i];
          if (event?.type === 'tool/call' && String(event.data?.callId) === String(req.callId)) {
            const raw = event.data?.arguments;
            if (typeof raw === 'string' && raw !== '') {
              argsText = raw.length > 500 ? `${raw.slice(0, 500)}…` : raw;
            }
            break;
          }
        }
      } catch (error) {
        debug(`approval args lookup failed: ${errorText(error)}`);
      }
    }
    const id = randomUUID().slice(0, 8);
    let sent;
    try {
      sent = await client.call('sendMessage', {
        chat_id: chat.chatId,
        text: approvalPromptText(req, argsText),
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ 允许一次', callback_data: `ap:${id}:a` },
            { text: '❌ 拒绝', callback_data: `ap:${id}:r` },
          ]],
        },
      });
    } catch (error) {
      debug(`approval prompt failed: ${errorText(error)}`);
      return next();
    }
    const messageId = sent?.message_id;
    const done = Promise.withResolvers();
    const entry = { chat, messageId, settled: false, settle: undefined };
    let timer;
    const settle = (outcome, note) => {
      if (entry.settled) return;
      entry.settled = true;
      if (timer !== undefined) clearTimeout(timer);
      pendingApprovals.delete(id);
      req.signal?.removeEventListener('abort', onAbort);
      done.resolve(outcome);
      void editOrSend(chat.chatId, messageId, approvalPromptText(req, argsText, outcome, note)).catch(() => {});
    };
    const onAbort = () => settle('cancelled');
    entry.settle = settle;
    pendingApprovals.set(id, entry);
    if (req.signal?.aborted) {
      settle('cancelled');
      return done.promise;
    }
    req.signal?.addEventListener('abort', onAbort, { once: true });
    if (req.signal?.aborted) onAbort();
    const timeoutMs = config.approvalTimeoutMs ?? 0;
    if (timeoutMs > 0) timer = setTimeout(() => settle('rejected', '超时自动拒绝'), timeoutMs);
    return done.promise;
  };

  const handleCallbackQuery = async (query) => {
    const chatId = String(query?.message?.chat?.id ?? '');
    const userId = String(query?.from?.id ?? '');
    const answer = (text) => client.call('answerCallbackQuery', {
      callback_query_id: query.id,
      ...(text === undefined ? {} : { text }),
    }).catch(() => {});
    if (!config.allowAllChats && !listed(config.allowedChatIds, chatId) && !listed(config.allowedUserIds, userId)) {
      await answer('未授权');
      return;
    }
    if (query?.message?.chat?.type !== 'private') {
      await answer('仅支持私聊');
      return;
    }
    const chat = chatStateFor(chatId);
    const data = typeof query.data === 'string' ? query.data : '';
    const messageId = query?.message?.message_id;
    if (data.startsWith('ap:')) {
      const [, id, action] = data.split(':');
      const entry = pendingApprovals.get(id);
      if (entry === undefined) {
        await answer('该审批已失效');
        return;
      }
      if (entry.chat.chatId !== chatId) {
        await answer('无权处理');
        return;
      }
      const outcome = action === 'a' ? 'allowed-once' : 'rejected';
      entry.settle(outcome);
      await answer(outcome === 'allowed-once' ? '已允许一次' : '已拒绝');
      return;
    }
    if (data.startsWith('m:')) {
      const entry = modelChoices.get(data.slice(2));
      if (entry === undefined) {
        await answer('模型列表已过期，请重新发 /model');
        return;
      }
      const sessionController = ctx.get('sessionController');
      if (typeof sessionController?.selectModel !== 'function') {
        await answer('当前 profile 不支持切换模型');
        return;
      }
      const efforts = Array.isArray(entry.efforts) ? entry.efforts : [];
      const effort = effortForModel(
        { reasoning: { efforts, ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}) } },
        currentRoute(chat).reasoningEffort,
        undefined,
      );
      const selection = {
        provider: entry.provider,
        model: entry.model,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      };
      try {
        await ensureSession(chat);
        const result = await sessionController.selectModel({ sessionId: chat.sessionId, ...selection });
        const selected = result?.selected ?? selection;
        if (efforts.length > 0) {
          const buttons = efforts.map((effort) => ({
            text: effort.name ?? effort.id,
            callback_data: `e:${rememberChoice(effortChoices, {
              provider: selected.provider,
              model: selected.model,
              effort: effort.id,
            })}`,
          }));
          const rows = [];
          for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
          await editOrSend(
            chat.chatId,
            messageId,
            `已切换模型：${selected.provider}/${selected.model}${selected.reasoningEffort ? `（${selected.reasoningEffort}）` : ''}\n请选择推理等级：`,
            { inline_keyboard: rows },
          );
        } else {
          await editOrSend(chat.chatId, messageId, `已切换模型：${selected.provider}/${selected.model}`);
        }
        await answer('已切换');
      } catch (error) {
        await answer(`切换失败：${errorText(error)}`);
      }
      return;
    }
    if (data.startsWith('e:')) {
      const entry = effortChoices.get(data.slice(2));
      if (entry === undefined) {
        await answer('推理等级列表已过期，请重新发 /model');
        return;
      }
      const sessionController = ctx.get('sessionController');
      if (typeof sessionController?.selectModel !== 'function') {
        await answer('当前 profile 不支持切换模型');
        return;
      }
      try {
        await ensureSession(chat);
        const result = await sessionController.selectModel({
          sessionId: chat.sessionId,
          provider: entry.provider,
          model: entry.model,
          reasoningEffort: entry.effort,
        });
        const selected = result?.selected ?? entry;
        await editOrSend(
          chat.chatId,
          messageId,
          `已切换模型：${selected.provider}/${selected.model}\n推理等级：${selected.reasoningEffort ?? entry.effort}`,
        );
        await answer('已切换');
      } catch (error) {
        await answer(`切换失败：${errorText(error)}`);
      }
      return;
    }
    if (data.startsWith('s:')) {
      const entry = sessionChoices.get(data.slice(2));
      if (entry === undefined) {
        await answer('会话列表已过期，请重新发 /sessions');
        return;
      }
      if (entry.sessionId === chat.sessionId) {
        await answer('已是当前会话');
        return;
      }
      await switchSession(chat, entry.sessionId);
      await editOrSend(chat.chatId, messageId, `已切换到会话：${entry.sessionId}\n下一条消息会继续该会话。`);
      await answer('已切换');
      return;
    }
    await answer('未知操作');
  };

  /**
   * Route this chat is currently using: a pending explicit switch first, then
   * the last request header, then the profile/plugin default.
   */
  const currentRoute = (chat) => {
    const agent = chat.agent;
    if (agent !== undefined) {
      const projections = ctx.get('sessionProjections');
      const state = typeof projections?.stateOf === 'function'
        ? projections.stateOf(agent.session, 'modelSelection')
        : undefined;
      const selected = state?.pending ?? state?.lastUsed;
      if (selected?.provider && selected?.model) {
        return {
          provider: selected.provider,
          model: selected.model,
          ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
        };
      }
      const header = agent.session.requestHeader?.();
      if (header?.config?.provider && header.config.model) {
        return {
          provider: header.config.provider,
          model: header.config.model,
          ...(header.config.reasoningEffort === undefined ? {} : { reasoningEffort: String(header.config.reasoningEffort) }),
        };
      }
    }
    return activeModel();
  };

  const MODEL_USAGE = [
    '用法：',
    '/model — 列出可用模型',
    '/model <序号> [推理等级] — 按列表编号切换',
    '/model provider/model [推理等级] — 直接指定',
    '/model default — 选回 profile 当前的默认模型',
  ].join('\n');

  /**
   * `/model ...`: list the Host catalog or switch this chat's Session route.
   *
   * The catalog moved from `sessionController.modelCatalog()` to
   * `modelController.catalog()` in DSH 0.3.0-rc.3; read whichever the running
   * Host exposes. Switching still goes through the Session controller on
   * purpose: it appends the durable `model/selection` event, installs the
   * selection that request assembly reads on the next step, and refreshes the
   * profile default — the same path the Web GUI model picker uses. Headless
   * profiles without a controller get an explanatory refusal instead of a
   * half-working switch.
   */
  const catalogReader = () => {
    const modelController = ctx.get('modelController');
    if (typeof modelController?.catalog === 'function') return () => modelController.catalog();
    const sessionController = ctx.get('sessionController');
    if (typeof sessionController?.modelCatalog === 'function') return () => sessionController.modelCatalog();
    return undefined;
  };

  const handleModelCommand = async (chat, text) => {
    const sessionController = ctx.get('sessionController');
    if (sessionController === undefined
      || typeof sessionController.selectModel !== 'function') {
      await client.sendText(
        chat.chatId,
        '当前 profile 没有 sessionController，无法在会话内切换模型。\n'
          + '可以改 profile 的 agent-default-model 后重启；headless profile 也可以在插件配置里写 provider/model。',
      );
      return;
    }
    const readCatalog = catalogReader();
    if (readCatalog === undefined) {
      await client.sendText(
        chat.chatId,
        '当前 profile 没有可用的模型目录服务，无法在会话内切换模型。\n'
          + 'Web profile 应同时提供 modelController 与 sessionController；'
          + '也可以改 profile 的 agent-default-model 后重启，或在插件配置里写 provider/model。',
      );
      return;
    }
    const parsed = parseModelCommand(text);
    if (parsed.kind === 'usage') {
      await client.sendText(chat.chatId, `${parsed.reason}\n\n${MODEL_USAGE}`);
      return;
    }
    let catalog;
    try {
      catalog = await readCatalog();
    } catch (error) {
      await client.sendText(chat.chatId, `⚠️ 读取模型目录失败：${errorText(error)}`);
      return;
    }
    if (parsed.kind === 'list') {
      const entries = flattenModelCatalog(catalog);
      const buttons = entries.slice(0, 30).map((entry, index) => {
        const label = `${index + 1}. ${entry.model.name ?? entry.model.id}`.slice(0, 32);
        const key = rememberChoice(modelChoices, {
          provider: entry.provider,
          model: entry.model.id,
          defaultEffort: entry.model.reasoning?.defaultEffort,
          efforts: entry.model.reasoning?.efforts ?? [],
        });
        return { text: label, callback_data: `m:${key}` };
      });
      const rows = [];
      for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
      await client.sendText(chat.chatId, formatModelCatalog(catalog, currentRoute(chat)), {
        replyMarkup: rows.length === 0 ? undefined : { inline_keyboard: rows },
      });
      return;
    }
    const entries = flattenModelCatalog(catalog);
    const currentEffort = currentRoute(chat).reasoningEffort;
    let selection;
    if (parsed.kind === 'default') {
      if (config.provider !== '') {
        await client.sendText(
          chat.chatId,
          `本通道在插件配置里固定为 ${config.provider}/${config.model}；/model default 不能覆盖它。\n`
            + '要恢复固定模型请 /new 开新会话，或改 profile 的 agent-default-model 后重启。',
        );
        return;
      }
      if (!catalog.default?.provider || !catalog.default?.model) {
        await client.sendText(chat.chatId, '当前 profile 没有默认模型，无法恢复默认。');
        return;
      }
      selection = {
        provider: catalog.default.provider,
        model: catalog.default.model,
        ...(catalog.default.reasoningEffort === undefined ? {} : { reasoningEffort: catalog.default.reasoningEffort }),
      };
    } else if (parsed.kind === 'index') {
      const entry = entries[parsed.index - 1];
      if (entry === undefined) {
        await client.sendText(chat.chatId, `序号超出范围：当前有 ${entries.length} 个可用模型，先发 /model 看列表。`);
        return;
      }
      selection = {
        provider: entry.provider,
        model: entry.model.id,
        ...(effortForModel(entry.model, currentEffort, parsed.effort) === undefined
          ? {}
          : { reasoningEffort: effortForModel(entry.model, currentEffort, parsed.effort) }),
      };
    } else if (parsed.kind === 'route') {
      const match = entries.find((entry) => entry.provider === parsed.provider && entry.model.id === parsed.model);
      const effort = effortForModel(match?.model, currentEffort, parsed.effort);
      selection = {
        provider: parsed.provider,
        model: parsed.model,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      };
    } else {
      const matches = findModelEntries(entries, parsed.name);
      if (matches.length === 0) {
        await client.sendText(chat.chatId, `没有找到模型 ${parsed.name}；先发 /model 看列表。`);
        return;
      }
      if (matches.length > 1) {
        await client.sendText(
          chat.chatId,
          `多个 provider 都有 ${parsed.name}：\n`
            + `${matches.map((entry) => `- ${entry.provider}/${entry.model.id}`).join('\n')}\n`
            + '请用 provider/model 指定。',
        );
        return;
      }
      selection = {
        provider: matches[0].provider,
        model: matches[0].model.id,
        ...(effortForModel(matches[0].model, currentEffort, parsed.effort) === undefined
          ? {}
          : { reasoningEffort: effortForModel(matches[0].model, currentEffort, parsed.effort) }),
      };
    }
    try {
      await ensureSession(chat);
      const result = await sessionController.selectModel({ sessionId: chat.sessionId, ...selection });
      const selected = result?.selected ?? selection;
      log(`[tg ${chat.chatId}] 模型切换为 ${selected.provider}/${selected.model}`);
      await client.sendText(
        chat.chatId,
        `已切换模型：${selected.provider}/${selected.model}${selected.reasoningEffort ? `（${selected.reasoningEffort}）` : ''}\n`
          + '本会话后续请求使用新模型；profile 默认也同步更新，GUI 里新建的会话会沿用。',
      );
    } catch (error) {
      await client.sendText(chat.chatId, `⚠️ 切换失败：${errorText(error)}`);
    }
  };

  /**
   * Session ids are globally unique across profiles: a stale or still-owned
   * Session with the same id makes create/resume fail. Falling back to a fresh
   * generation keeps one chat usable instead of wedging it behind that id.
   */
  const recoverSessionId = (chat) => {
    debug(`session id ${chat.sessionId} unusable, minting a new one`);
    rotateSession(chat);
    return chat.sessionId;
  };

  const startTyping = (chat) => {
    if (chat.typing !== undefined) return;
    const tick = () => {
      client.call('sendChatAction', { chat_id: chat.chatId, action: 'typing' }).catch(() => {});
    };
    tick();
    chat.typing = setInterval(tick, 4000);
  };

  const stopTyping = (chat) => {
    if (chat.typing === undefined) return;
    clearInterval(chat.typing);
    chat.typing = undefined;
  };

  /**
   * Cancel the running turn (if any) and make every prompt already queued for
   * this chat a no-op. Without the generation bump a cancelled turn would leave
   * `chat.chain` waiting on a `turn/end` that can no longer arrive (for example
   * after /new moved `bySessionId` to a fresh id), freezing all later messages
   * and keeping the typing indicator alive forever.
   */
  const abortTurn = (chat, outcome) => {
    chat.queueGen += 1;
    const pending = chat.pending;
    chat.pending = undefined;
    stopTyping(chat);
    if (chat.agent !== undefined && typeof chat.agent.cancel === 'function') {
      try {
        chat.agent.cancel({ kind: 'user' });
      } catch (error) {
        debug(`cancel failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    pending?.resolve(outcome);
  };

  /** One prompt → one reply, with the turn's assistant text buffered by events. */
  const runPrompt = async (chat, content, generation, options = {}) => {
    const textLen = content.reduce((sum, block) => sum + (block.type === 'text' ? block.text.length : 0), 0);
    debug(`runPrompt start session=${chat.sessionId} textLen=${textLen} blocks=${content.length}`);
    chat.busy = true;
    chat.turnStartedAt = Date.now();
    const timeoutMs = config.turnTimeoutMs;
    const done = Promise.withResolvers();
    let pendingInstalled = false;
    let timer;
    let progress;
    let progressInterval;
    const finishProgress = async () => {
      if (progressInterval !== undefined) {
        clearInterval(progressInterval);
        progressInterval = undefined;
      }
      const reporter = progress;
      progress = undefined;
      if (chat.progress === reporter) chat.progress = undefined;
      await reporter?.finish();
    };
    let stream;
    let streamInterval;
    let progressRetired = false;
    const finishStream = async () => {
      if (streamInterval !== undefined) {
        clearInterval(streamInterval);
        streamInterval = undefined;
      }
      const previewer = stream;
      stream = undefined;
      if (chat.stream === previewer) chat.stream = undefined;
      await previewer?.finish();
    };
    try {
      if (generation !== chat.queueGen) {
        debug(`runPrompt skipped before opening: generation ${generation} != ${chat.queueGen}`);
        return;
      }
      await ensureSession(chat);
      if (generation !== chat.queueGen) {
        debug(`runPrompt dropped: queued under generation ${generation}, chat is at ${chat.queueGen}`);
        return;
      }
      debug(`session ready ${chat.sessionId}`);
      chat.buffer = [];
      chat.failure = undefined;
      chat.pending = done;
      pendingInstalled = true;
      startTyping(chat);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (chat.pending !== done) return;
          chat.pending = undefined;
          chat.failure = `超过 ${Math.round(timeoutMs / 1000)} 秒没有结束，已请求停止`;
          stopTyping(chat);
          try {
            chat.agent?.cancel?.({ kind: 'user' });
          } catch (error) {
            debug(`timeout cancel failed: ${error instanceof Error ? error.message : String(error)}`);
          }
          done.resolve('timeout');
        }, timeoutMs);
      }
      const agent = chat.agent;
      if (agent === undefined) throw new Error('会话尚未就绪');
      if (config.progressAfterMs > 0) {
        const reporter = createProgressReporter({
          client,
          chatId: chat.chatId,
          afterMs: config.progressAfterMs,
          throttleMs: config.progressThrottleMs,
        });
        progress = reporter;
        chat.progress = reporter;
        progressInterval = setInterval(() => {
          void reporter.tick().catch(() => {});
        }, 1000);
      }
      if (config.streamPreview === true) {
        const previewer = createStreamPreviewer({
          client,
          chatId: chat.chatId,
          // 复用 progressAfterMs 作为首屏门槛：短回复不会闪出一条预览消息。
          gateMs: config.progressAfterMs,
          throttleMs: config.streamThrottleMs,
          maxChars: Math.floor(config.maxMessageChars),
        });
        stream = previewer;
        chat.stream = previewer;
        streamInterval = setInterval(() => {
          void (async () => {
            if (stream === undefined) return;
            // 首屏前先撤掉 ⏳ 进度消息：聊天里只留一条活动的预览消息。
            if (!progressRetired && previewer.previewReady()) {
              await finishProgress();
              progressRetired = true;
            }
            await stream.tick();
          })().catch(() => {});
        }, 1000);
      }
      agent.followup({
        id: randomUUID(),
        role: 'user',
        content,
        source: { kind: 'user' },
      });
      debug(`followup ok session=${chat.sessionId}`);
      const outcome = await done.promise;
      await finishProgress();
      await finishStream();
      setReaction(
        chat.chatId,
        options.reactionMessageId,
        outcome === 'completed' ? '✅' : outcome === 'stopped' || outcome === 'rotated' ? undefined : '⚠️',
      );
      if (outcome === 'stopped' || outcome === 'rotated') {
        // /stop or /new already sent its own confirmation.
        debug(`turn ended by ${outcome}: no message to send`);
        return;
      }
      if (outcome === 'timeout') {
        await client.sendText(
          chat.chatId,
          `⚠️ 本轮超过 ${Math.round(timeoutMs / 1000)} 秒没有结束，已请求停止；后续排队消息会继续处理。`,
          { replyToMessageId: options.replyToMessageId },
        );
        return;
      }
      const answer = chat.buffer.join('\n\n').trim();
      if (outcome === 'error' && !answer) {
        await client.sendText(chat.chatId, `⚠️ 本轮失败：${chat.failure ?? '未知错误'}`, { replyToMessageId: options.replyToMessageId });
        return;
      }
      if (!answer) {
        await client.sendText(chat.chatId, `（本轮没有产出文本，结束原因：${outcome}）`, { replyToMessageId: options.replyToMessageId });
        return;
      }
      await client.sendText(chat.chatId, answer, { replyToMessageId: options.replyToMessageId });
    } catch (error) {
      await finishProgress();
      await finishStream();
      setReaction(chat.chatId, options.reactionMessageId, '⚠️');
      debug(`runPrompt failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      warn(`[tg ${chat.chatId}] 本轮失败：${error instanceof Error ? error.message : String(error)}`);
      await client
        .sendText(chat.chatId, `⚠️ 处理失败：${error instanceof Error ? error.message : String(error)}`)
        .catch((sendError) => warn(`[tg ${chat.chatId}] 失败提示也发不出去：${errorText(sendError)}`));
    } finally {
      await finishProgress();
      await finishStream();
      if (timer !== undefined) clearTimeout(timer);
      stopTyping(chat);
      if (pendingInstalled && chat.pending === done) chat.pending = undefined;
      chat.busy = false;
      chat.turnStartedAt = undefined;
    }
  };

  /**
   * Queue one prompt. `buildContent` runs inside the serialized queue so media
   * downloads and attachment writes keep the same order as the messages.
   */
  const enqueue = (chat, buildContent, options = {}) => {
    const generation = chat.queueGen;
    chat.queueDepth += 1;
    const ahead = chat.busy ? Math.max(1, chat.queueDepth - 1) : Math.max(0, chat.queueDepth - 1);
    if (config.queueNotice !== false && ahead > 0) {
      void client.sendText(chat.chatId, `⏳ 已排队（前面还有 ${ahead} 条）`).catch(() => {});
    }
    if (options.reactionMessageId !== undefined) setReaction(chat.chatId, options.reactionMessageId, '👀');
    chat.chain = chat.chain
      .then(async () => {
        try {
          if (generation !== chat.queueGen) {
            debug(`dropped queued prompt (generation ${generation} != ${chat.queueGen})`);
            return undefined;
          }
          let content;
          try {
            content = await buildContent();
          } catch (error) {
            if (generation === chat.queueGen) {
              await client
                .sendText(chat.chatId, `⚠️ 处理失败：${errorText(error)}`)
                .catch((sendError) => warn(`[tg ${chat.chatId}] 失败提示也发不出去：${errorText(sendError)}`));
              setReaction(chat.chatId, options.reactionMessageId, '⚠️');
            }
            return undefined;
          }
          if (generation !== chat.queueGen) return undefined;
          await acquireTurnSlot();
          try {
            if (disposed || generation !== chat.queueGen) return undefined;
            return await runPrompt(chat, content, generation, options);
          } finally {
            releaseTurnSlot();
          }
        } finally {
          chat.queueDepth = Math.max(0, chat.queueDepth - 1);
        }
      })
      .catch((error) => {
        warn(`[tg ${chat.chatId}] 队列异常：${error instanceof Error ? error.message : String(error)}`);
      });
    return chat.chain;
  };

  /** Telegram media fields → one download description; text-only messages return undefined. */
  const mediaSpecOf = (message) => {
    const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    if (Array.isArray(message.photo) && message.photo.length > 0) {
      const largest = message.photo[message.photo.length - 1];
      if (typeof largest?.file_id !== 'string') return undefined;
      return {
        fileId: largest.file_id,
        kind: 'image',
        mediaType: 'image/jpeg',
        name: 'photo.jpg',
        size: largest.file_size,
      };
    }
    const document = message.document;
    if (document && typeof document.file_id === 'string') {
      const mime = typeof document.mime_type === 'string' ? document.mime_type.toLowerCase() : '';
      const isImage = imageTypes.has(mime);
      return {
        fileId: document.file_id,
        kind: isImage ? 'image' : 'file',
        ...(isImage ? { mediaType: mime } : {}),
        name: typeof document.file_name === 'string' && document.file_name !== '' ? document.file_name : 'document',
        size: document.file_size,
      };
    }
    if (message.voice && typeof message.voice.file_id === 'string') {
      return { fileId: message.voice.file_id, kind: 'file', name: 'voice.ogg', size: message.voice.file_size };
    }
    if (message.audio && typeof message.audio.file_id === 'string') {
      return {
        fileId: message.audio.file_id,
        kind: 'file',
        name: typeof message.audio.file_name === 'string' && message.audio.file_name !== '' ? message.audio.file_name : 'audio',
        size: message.audio.file_size,
      };
    }
    if (message.video && typeof message.video.file_id === 'string') {
      return {
        fileId: message.video.file_id,
        kind: 'file',
        name: typeof message.video.file_name === 'string' && message.video.file_name !== '' ? message.video.file_name : 'video.mp4',
        size: message.video.file_size,
      };
    }
    if (message.video_note && typeof message.video_note.file_id === 'string') {
      return { fileId: message.video_note.file_id, kind: 'file', name: 'video-note.mp4', size: message.video_note.file_size };
    }
    return undefined;
  };

  /**
   * Turn one Telegram message into Agent content blocks. Runs inside the
   * per-chat queue, so downloads and attachment writes keep message order.
   */
  const buildContent = async (input) => {
    const messages = Array.isArray(input) ? input : [input];
    const maxMediaBytes = config.maxMediaBytes ?? 20 * 1024 * 1024;
    const blocks = [];
    for (const message of messages) {
      const text = typeof message.text === 'string' ? message.text.trim() : '';
      const caption = typeof message.caption === 'string' ? message.caption.trim() : '';
      const media = mediaSpecOf(message);
      if (text) blocks.push({ type: 'text', text });
      if (caption) blocks.push({ type: 'text', text: caption });
      if (media === undefined) continue;
      const attachments = ctx.get('attachments');
      if (attachments === undefined) {
        throw new Error('当前 profile 没有附件服务（attachments），无法接收图片或文件');
      }
      if (typeof media.size === 'number' && media.size > maxMediaBytes) {
        throw new Error(`文件过大：${media.size} 字节，超过上限 ${maxMediaBytes} 字节`);
      }
      const file = await client.call('getFile', { file_id: media.fileId });
      if (typeof file?.file_path !== 'string' || file.file_path === '') {
        throw new Error('Telegram getFile 没有返回 file_path');
      }
      const data = await client.downloadFile(file.file_path);
      if (data.length > maxMediaBytes) {
        throw new Error(`文件过大：${data.length} 字节，超过上限 ${maxMediaBytes} 字节`);
      }
      if (media.kind === 'image') {
        const ref = await attachments.saveImage({ data, mediaType: media.mediaType, name: media.name });
        if (!text && !caption) blocks.push({ type: 'text', text: `用户发送了图片：${media.name}` });
        blocks.push({ type: 'image', attachment: ref });
      } else {
        const ref = await attachments.saveFile({ data, name: media.name });
        if (!text && !caption) blocks.push({ type: 'text', text: `用户发送了文件：${media.name}` });
        blocks.push({ type: 'file', attachment: ref });
      }
    }
    return blocks;
  };

  const formatTimestamp = (ms) => {
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '未知时间';
    const pad = (value) => String(value).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };

  /** List recent Sessions in this channel's cwd and let the user switch by button. */
  const handleSessionsCommand = async (chat) => {
    const sessionController = ctx.get('sessionController');
    if (typeof sessionController?.list !== 'function') {
      await client.sendText(chat.chatId, '当前 profile 不支持会话列表（缺少 sessionController.list）。');
      return;
    }
    let result;
    try {
      result = await sessionController.list({}, AbortSignal.timeout(10_000));
    } catch (error) {
      await client.sendText(chat.chatId, `⚠️ 读取会话列表失败：${errorText(error)}`);
      return;
    }
    const items = (Array.isArray(result?.items) ? result.items : [])
      .filter((item) => typeof item?.sessionId === 'string'
        && typeof item.cwd === 'string'
        && resolve(item.cwd) === cwd)
      .slice(0, 10);
    if (items.length === 0) {
      await client.sendText(chat.chatId, `当前工作目录 ${cwd} 下没有可切换的会话。`);
      return;
    }
    const lines = [`当前工作目录下的最近会话（显示 ${items.length} 个）：`];
    const buttons = [];
    const sessionsService = ctx.get('sessions');
    const titleService = ctx.get('sessionTitle');
    items.forEach((item, index) => {
      const flags = [item.running ? '运行中' : '', item.blank ? '空白' : ''].filter(Boolean).join('，');
      const current = item.sessionId === chat.sessionId ? '  ← 当前' : '';
      const live = typeof sessionsService?.get === 'function' ? sessionsService.get(item.sessionId) : undefined;
      const title = live === undefined || typeof titleService?.get !== 'function'
        ? undefined
        : titleService.get(live)?.title;
      lines.push(`${index + 1}) ${title ? `【${title}】` : ''}${item.sessionId}（${formatTimestamp(item.updatedAt)}${flags ? `，${flags}` : ''}）${current}`);
      const key = rememberChoice(sessionChoices, { sessionId: item.sessionId });
      const label = `${index + 1}. ${title ?? item.sessionId.replace(/^telegram:/, '')}`.slice(0, 32);
      buttons.push({ text: label, callback_data: `s:${key}` });
    });
    lines.push('', '点击下方按钮切换会话；切换会中断当前任务并丢弃排队消息。');
    const rows = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    await client.sendText(chat.chatId, lines.join('\n'), { replyMarkup: { inline_keyboard: rows } });
  };

  /** Handle one authorized message: commands locally, everything else as a task. */
  const handleMessage = async (chat, message) => {
    const text = typeof message.text === 'string' ? message.text.trim() : '';
    const caption = typeof message.caption === 'string' ? message.caption.trim() : '';
    const media = mediaSpecOf(message);
    if (!text && !caption && media === undefined) {
      await client.sendText(chat.chatId, '目前只支持文本、图片、文档、语音或视频消息。');
      return;
    }
    if (text !== '') {
      if (text === '/start' || text === '/help') {
        await client.sendText(chat.chatId, HELP_TEXT);
        return;
      }
      if (text === '/stop') {
        const wasRunning = chat.busy;
        abortTurn(chat, 'stopped');
        await client.sendText(chat.chatId, wasRunning ? '⏹ 已停止当前任务，排队消息已丢弃。' : '当前没有运行中的任务。');
        return;
      }
      if (text === '/new') {
        // Cancel first: rotating the Session id while a turn still owns
        // `chat.pending` would orphan its `turn/end` and freeze the queue.
        abortTurn(chat, 'rotated');
        // Let an in-flight create/resume finish, then rotate: otherwise the
        // late resolution would attach the old Agent to the new Session id.
        if (chat.opening !== undefined) await chat.opening.catch(() => {});
        rotateSession(chat);
        await client.sendText(chat.chatId, `已开启新会话：${chat.sessionId}`);
        return;
      }
      if (/^\/model(@[^\s]+)?(\s|$)/i.test(text)) {
        await handleModelCommand(chat, text);
        return;
      }
      if (text === '/sessions') {
        await handleSessionsCommand(chat);
        return;
      }
      if (text === '/status') {
        await client.sendText(
          chat.chatId,
          [
            `会话：${chat.sessionId}`,
            `模型：${(() => {
              const route = currentRoute(chat);
              return `${route.provider} / ${route.model}${route.reasoningEffort ? `（${route.reasoningEffort}）` : ''}${config.provider === '' ? '' : '（插件固定）'}`;
            })()}`,
            `工作目录：${cwd}`,
            `状态：${chat.busy
              ? `运行中（已 ${Math.max(0, Math.floor((Date.now() - (chat.turnStartedAt ?? Date.now())) / 1000))}s）`
              : chat.sessionReady ? (chat.agent?.status ?? '已就绪') : '尚未创建'}`,
            ...(chat.queueDepth > 1 ? [`排队：${chat.queueDepth - 1} 条`] : []),
          ].join('\n'),
        );
        return;
      }
    }
    if (media !== undefined || caption !== '') {
      log(`[tg ${chat.chatId}] 收到媒体任务${caption ? `（说明 ${caption.length} 字）` : ''}`);
      await enqueue(chat, () => buildContent(message), {
        replyToMessageId: message.message_id,
        reactionMessageId: message.message_id,
      });
      return;
    }
    log(`[tg ${chat.chatId}] 收到任务，长度 ${text.length}`);
    await enqueue(chat, async () => [{ type: 'text', text }], {
      replyToMessageId: message.message_id,
      reactionMessageId: message.message_id,
    });
  };

  /** Flush one coalesced album into a single prompt. */
  const flushMediaGroup = (key) => {
    const group = pendingMediaGroups.get(key);
    if (group === undefined) return;
    pendingMediaGroups.delete(key);
    if (group.timer !== undefined) clearTimeout(group.timer);
    const chat = chatStateFor(group.chatId);
    const firstId = group.messages[0]?.message_id;
    log(`[tg ${group.chatId}] 收到媒体组 ${group.messages.length} 条`);
    void enqueue(chat, () => buildContent(group.messages), {
      replyToMessageId: firstId,
      reactionMessageId: firstId,
    });
  };

  const dispatch = async (update) => {
    if (update.callback_query !== undefined) {
      await handleCallbackQuery(update.callback_query);
      return;
    }
    // Edited messages are ignored: re-running a task because its text was
    // edited would duplicate side effects (and could replay commands).
    const message = update.message;
    if (!message?.chat) return;
    const chatId = String(message.chat.id);
    const userId = String(message.from?.id ?? '');
    if (!config.allowAllChats && !listed(config.allowedChatIds, chatId) && !listed(config.allowedUserIds, userId)) {
      log(`[tg ${chatId}] 拒绝未授权用户 ${userId}`);
      await client.sendText(chatId, '这个 bot 未对你的账号开放。').catch(() => {});
      return;
    }
    const chat = chatStateFor(chatId);
    debug(`dispatch chat=${chatId} text=${JSON.stringify(message.text ?? '').slice(0, 40)}`);
    if (message.chat.type !== 'private') {
      await client.sendText(chatId, '目前只支持私聊。');
      return;
    }
    if (message.media_group_id !== undefined) {
      const key = `${chatId}:${message.media_group_id}`;
      const existing = pendingMediaGroups.get(key);
      if (existing !== undefined) {
        existing.messages.push(message);
        return;
      }
      const group = { chatId, messages: [message], timer: undefined };
      pendingMediaGroups.set(key, group);
      const delay = config.mediaGroupDelayMs ?? 0;
      if (delay <= 0) {
        flushMediaGroup(key);
      } else {
        group.timer = setTimeout(() => flushMediaGroup(key), delay);
      }
      return;
    }
    await handleMessage(chat, message);
  };

  const dispatchUpdate = (update) => {
    void dispatch(update).catch((error) => warn(`[tg] 处理更新失败：${String(error)}`));
  };

  /**
   * Await webhook cleanup, drain every pending page with short polls, then
   * switch to ordinary long polling. Age filtering applies only to startup.
   */
  const poll = async () => {
    let backoff = 1000;
    let starting = true;
    while (!disposed) {
      try {
        if (starting) {
          const deleted = await primeUpdates(client);
          if (disposed) return;
          if (deleted) log('[tg] 已清理 webhook 状态');
          else warn('[tg] webhook 清理失败，将继续尝试轮询');
          const result = await drainPendingUpdates(client, {
            offset,
            maxAgeSeconds: config.maxUpdateAgeSeconds,
            onOffset: (nextOffset) => { offset = nextOffset; },
            onUpdate: dispatchUpdate,
            onStale: (count) => log(`[tg] 忽略 ${count} 条过期消息（超过 ${config.maxUpdateAgeSeconds}s）`),
            shouldContinue: () => !disposed,
          });
          offset = result.offset;
          if (disposed) return;
          starting = false;
          backoff = 1000;
          continue;
        }
        const result = await client.call('getUpdates', {
          offset,
          timeout: config.pollTimeoutSeconds,
          allowed_updates: ['message', 'callback_query'],
        });
        const updates = Array.isArray(result) ? result : [];
        offset = advanceUpdateOffset(updates, offset);
        backoff = 1000;
        for (const update of updates) dispatchUpdate(update);
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        if (error?.errorCode === 409 || /409|terminated by other getUpdates/i.test(message)) {
          log('[tg] 轮询冲突（409）：另一个进程正在用同一个 bot token 调用 getUpdates；请确认没有其他 bot 实例或网关。');
        } else {
          log(`[tg] 轮询失败：${message}；${Math.round(backoff / 1000)}s 后重试`);
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, backoff));
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  };

  ctx.effect(() => {
    const offEvent = ctx.on('session/event', (session, event) => {
      const chat = bySessionId.get(String(session.id));
      if (!chat?.pending) return;
      if (event.type === 'turn/start') {
        chat.buffer = [];
      } else if (event.type === 'assistant/message') {
        const blocks = event.data?.message?.content ?? [];
        for (const block of blocks) {
          if (block?.type === 'text' && typeof block.text === 'string') chat.buffer.push(block.text);
        }
      } else if (event.type === 'tool/call') {
        chat.progress?.noteTool(event.data?.name);
      } else if (event.type === 'turn/end') {
        debug(`turn/end ${event.data?.reason?.kind}`);
        const reason = event.data?.reason?.kind ?? 'completed';
        if (reason === 'error') chat.failure = event.data?.reason?.error?.message ?? '未知错误';
        chat.pending.resolve(reason);
      }
    });

    const offError = ctx.on('agent/error', ({ agent, error }) => {
      // Session ids registered by this channel are strings; agent.session is
      // the Session object, so route on its id (the old `sessions` lookup
      // referenced an undefined variable and never ran).
      const chat = bySessionId.get(String(agent?.session?.id ?? ''));
      if (chat?.pending) chat.failure = error?.message ?? String(error);
    });

    // Live assistant text frames, the same stream the Web GUI renders as it
    // arrives. Display-only: the durable `assistant/message` events above stay
    // authoritative for the final reply. Root-mounted plugins receive every
    // agent's frames, so routing goes through the session-id map (subagents
    // have their own ids and are ignored).
    const offStream = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const previewer = bySessionId.get(String(agent?.session?.id ?? ''))?.stream;
      if (!previewer) return;
      if (frame?.type === 'start') {
        previewer.attemptStart();
        return;
      }
      if (frame?.type !== 'chunk') return;
      const chunk = frame.chunk;
      if (chunk?.type === 'text-delta') {
        if (typeof chunk.text === 'string' && chunk.text !== '') previewer.pushText(chunk.text);
      } else if (chunk?.type === 'block-end' && chunk.block?.type === 'text') {
        previewer.blockEnd();
      }
    });

    // Answer approval prompts for this channel's Agents with Telegram inline
    // buttons. Prepended so a channel Agent's own approval is offered in the
    // chat first; other Agents delegate straight through to the Web GUI.
    const offApproval = ctx.on('approval/request', answerApprovalRequest, { prepend: true });

    const startupRoute = activeModel();
    log(
      `Telegram 通道已启动：模型 ${startupRoute.provider}/${startupRoute.model}` +
        `${config.provider === '' ? '（跟随 profile 默认）' : ''}，工作目录 ${cwd}`,
    );
    void client.call('setMyCommands', {
      commands: [
        { command: 'model', description: '查看并切换模型' },
        { command: 'sessions', description: '切换历史会话' },
        { command: 'new', description: '开新会话' },
        { command: 'stop', description: '停止当前任务' },
        { command: 'status', description: '查看会话、模型与状态' },
        { command: 'help', description: '帮助' },
      ],
    }).catch((error) => debug(`setMyCommands failed: ${errorText(error)}`));
    void poll();

    return () => {
      disposed = true;
      controller.abort();
      client.close();
      offEvent();
      offError();
      offStream();
      offApproval();
      for (const entry of pendingApprovals.values()) entry.settle('cancelled');
      pendingApprovals.clear();
      modelChoices.clear();
      effortChoices.clear();
      sessionChoices.clear();
      for (const group of pendingMediaGroups.values()) {
        if (group.timer !== undefined) clearTimeout(group.timer);
      }
      pendingMediaGroups.clear();
      while (turnWaiters.length > 0) {
        const waiter = turnWaiters.shift();
        waiter?.();
      }
      for (const chat of chats.values()) {
        stopTyping(chat);
        chat.pending?.resolve('disposed');
      }
    };
  });
}
