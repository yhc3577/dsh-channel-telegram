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
import { appendFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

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
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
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
      if (typeof value.botToken !== 'string' || value.botToken === '') {
        issues.push({ message: 'botToken 必填，且必须是 BotFather token 字符串', path: ['botToken'] });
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
  '',
  '命令：',
  '/model — 查看可用模型，并按序号或 provider/model 切换',
  '/model default — 选回 profile 当前的默认模型',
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
  const token = String(config.botToken ?? '').trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) {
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
  const client = createTelegramClient(config, controller.signal);
  /** chat id → its Session and the reply buffer for the running turn. */
  const chats = new Map();
  /** Session id → its chat state, for event routing. */
  const bySessionId = new Map();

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
    '/model <序号> — 按列表编号切换',
    '/model provider/model — 直接指定',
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
      await client.sendText(chat.chatId, formatModelCatalog(catalog, currentRoute(chat)));
      return;
    }
    const entries = flattenModelCatalog(catalog);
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
      selection = { provider: entry.provider, model: entry.model.id };
    } else if (parsed.kind === 'route') {
      selection = { provider: parsed.provider, model: parsed.model };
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
      selection = { provider: matches[0].provider, model: matches[0].model.id };
    }
    try {
      await ensureSession(chat);
      const result = await sessionController.selectModel({ sessionId: chat.sessionId, ...selection });
      const selected = result?.selected ?? selection;
      log(`[tg ${chat.chatId}] 模型切换为 ${selected.provider}/${selected.model}`);
      await client.sendText(
        chat.chatId,
        `已切换模型：${selected.provider}/${selected.model}\n`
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
  const runPrompt = async (chat, text, generation) => {
    debug(`runPrompt start session=${chat.sessionId} textLen=${text.length}`);
    chat.busy = true;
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
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      });
      debug(`followup ok session=${chat.sessionId}`);
      const outcome = await done.promise;
      await finishProgress();
      await finishStream();
      if (outcome === 'stopped' || outcome === 'rotated') {
        // /stop or /new already sent its own confirmation.
        debug(`turn ended by ${outcome}: no message to send`);
        return;
      }
      if (outcome === 'timeout') {
        await client.sendText(
          chat.chatId,
          `⚠️ 本轮超过 ${Math.round(timeoutMs / 1000)} 秒没有结束，已请求停止；后续排队消息会继续处理。`,
        );
        return;
      }
      const answer = chat.buffer.join('\n\n').trim();
      if (outcome === 'error' && !answer) {
        await client.sendText(chat.chatId, `⚠️ 本轮失败：${chat.failure ?? '未知错误'}`);
        return;
      }
      if (!answer) {
        await client.sendText(chat.chatId, `（本轮没有产出文本，结束原因：${outcome}）`);
        return;
      }
      await client.sendText(chat.chatId, answer);
    } catch (error) {
      await finishProgress();
      await finishStream();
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
    }
  };

  const enqueue = (chat, text) => {
    const generation = chat.queueGen;
    chat.chain = chat.chain
      .then(() => {
        if (generation !== chat.queueGen) {
          debug(`dropped queued prompt (generation ${generation} != ${chat.queueGen})`);
          return undefined;
        }
        return runPrompt(chat, text, generation);
      })
      .catch((error) => {
        warn(`[tg ${chat.chatId}] 队列异常：${error instanceof Error ? error.message : String(error)}`);
      });
    return chat.chain;
  };

  /** Handle one authorized message: commands locally, everything else as a task. */
  const handleMessage = async (chat, message) => {
    const text = typeof message.text === 'string' ? message.text.trim() : '';
    if (!text) {
      await client.sendText(chat.chatId, '目前只支持文本消息。');
      return;
    }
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
    if (text === '/status') {
      await client.sendText(
        chat.chatId,
        [
          `会话：${chat.sessionId}`,
          `模型：${(() => { const route = currentRoute(chat); return `${route.provider} / ${route.model}${config.provider === '' ? '' : '（插件固定）'}`; })()}`,
          `工作目录：${cwd}`,
          `状态：${chat.busy ? '运行中' : chat.sessionReady ? (chat.agent?.status ?? '已就绪') : '尚未创建'}`,
        ].join('\n'),
      );
      return;
    }
    log(`[tg ${chat.chatId}] 收到任务，长度 ${text.length}`);
    await enqueue(chat, text);
  };

  const dispatch = async (update) => {
    const message = update.message ?? update.edited_message;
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
          allowed_updates: ['message'],
        });
        const updates = Array.isArray(result) ? result : [];
        offset = advanceUpdateOffset(updates, offset);
        backoff = 1000;
        for (const update of updates) dispatchUpdate(update);
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        log(`[tg] 轮询失败：${message}；${Math.round(backoff / 1000)}s 后重试`);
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

    const startupRoute = activeModel();
    log(
      `Telegram 通道已启动：模型 ${startupRoute.provider}/${startupRoute.model}` +
        `${config.provider === '' ? '（跟随 profile 默认）' : ''}，工作目录 ${cwd}`,
    );
    void poll();

    return () => {
      disposed = true;
      controller.abort();
      client.close();
      offEvent();
      offError();
      offStream();
      for (const chat of chats.values()) {
        stopTyping(chat);
        chat.pending?.resolve('disposed');
      }
    };
  });
}
