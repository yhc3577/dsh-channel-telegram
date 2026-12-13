# dsh-channel-telegram

把 **DeepSeek Harness** 接进 Telegram 的通道插件：在 Telegram 里发一条消息，就是一个跑在你本机 harness 里的任务。

> 📖 **只想装好就用？看 [用户手册](docs/user-guide.md)**（安装步骤、配置项、命令、排错、升级卸载）。
> 本 README 侧重设计取舍与开发。

它不是"再起一个子进程跑 SDK"，而是**进程内的 Cordis 插件**——挂进某个 profile 后，直接复用该 profile 的 `agents` / `sessions` 服务，所以你看到的会话、权限、模型路由、工具和 Web GUI 里完全一致。

```text
Telegram  ──长轮询──▶  channel-telegram (插件)
                              │  ctx.agents.create / followup
                              ▼
                       Harness Agent ──▶ 工具（bash / fs / web …）
                              │  session/event
                              ▼
                       回复文本 ──▶ Telegram
```

## 特性

- **一对一映射**：一个 Telegram chat = 一个 Harness Session（`telegram:<chatId>`），重启进程会自动 `resume`，对话不断。
- **串行队列**：同一个 chat 的多条消息按顺序执行，不会互相打断。
- **只回文本**：模型 reasoning / thinking 块不会漏到聊天窗口，只发送 `text` 块。
- **白名单兜底**：未配置白名单直接拒绝启动；陌生账号发消息会被拒绝。
- **命令**：`/model` 查看并切换模型、`/new` 开新会话、`/status` 看模型与工作目录、`/help` 说明。
- **零额外依赖**：只用 Node 内置 `http/https/tls`，不需要 grammY / telegraf 之类的库。
- **自带代理隧道**：`proxy` 配置让插件自己在宿主里翻墙，不要求重启时加启动参数。
- **模型不写死**：默认跟随 profile 的 `agent-default-model`，与 Web GUI 同一份配置；聊天里也能用 `/model` 临时切换。

## 安装

插件装进 profile（不污染全局）：

```bash
# 从 npm（发布后）
dsh plugin --profile tg add dsh-channel-telegram

# 从本仓库
dsh plugin --profile tg add github:yhc3577/dsh-channel-telegram

# 本地目录（开发用）
dsh plugin --profile tg add /path/to/dsh-channel-telegram
```

然后在 `~/.dsh/profiles/tg/cordis.patch.yml` 里挂载，参考 [`examples/cordis.patch.example.yml`](examples/cordis.patch.example.yml)：

```yaml
- insert:
    - id: channel-telegram
      name: dsh-channel-telegram
      config:
        botToken: "123456:ABCDEF..."
        allowedChatIds: ["8637406466"]
        cwd: /data/code/playground   # 必填
        proxy: http://127.0.0.1:7890
```

启动：

```bash
dsh tg          # 独立 profile
# 或重启你自己的宿主（Web profile 走 systemd 的话）
systemctl --user restart dsh-web.service
```

配置改完不重启也能生效（HMR 只热挂载配置）；但**升级插件版本**必须重启，HMR 换不了模块代码。

国内直连 `api.telegram.org` 基本不可达，插件因此自带 HTTP CONNECT 隧道：

```yaml
config:
  proxy: http://127.0.0.1:7890
```

这样写的好处是**不需要**用 `--use-env-proxy` 重启宿主，也不会把宿主的全局 `fetch` 拖进代理——隧道只属于这个通道自己的连接。（Node 的 `fetch` 只在启动时认代理变量，长期运行的 Web 宿主里再设环境变量通常已经不生效，所以插件不用 `fetch`。）

## 配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `botToken` | 必填 | BotFather 的 token |
| `apiBase` | `https://api.telegram.org` | 换成自建 Bot API server 时用 |
| `allowedChatIds` | `[]` | 允许的 chat id 字符串列表 |
| `allowedUserIds` | `[]` | 允许的 user id，与 chat 白名单取并集 |
| `allowAllChats` | `false` | 显式放开白名单（仅限本地一次性测试） |
| `provider` | 空（跟随 profile） | 想把这个通道固定到某个模型时，与 `model` 一起写 |
| `model` | 空（跟随 profile） | 同上；只写一个会直接报配置错误 |
| `reasoningEffort` | 空 | 透传给模型路由，需同时配置 `provider`/`model` |
| `cwd` | **必填** | Agent 的工作目录，必须是已存在的绝对路径 |
| `pollTimeoutSeconds` | `30` | getUpdates 长轮询超时 |
| `turnTimeoutMs` | `600000` | 一轮任务最多跑多久；超时会取消该轮并把队列放出来。`0` 表示不超时 |
| `maxMessageChars` | `4000` | 长回复按行拆分发送的上限 |
| `proxy` | 空 | 如 `http://127.0.0.1:7890`。插件自带 CONNECT 隧道，**不需要**宿主带 `--use-env-proxy`，也不会改宿主的全局环境 |

## 模型：跟随 profile，不写死在插件里

通道插件不定义默认模型。省略 `provider` / `model` 时，Harness 会按本 profile 的
`agent-default-model` 条目给 Session 选模型，也就是和 Web GUI 用的是同一份配置：

```yaml
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: newapi
    model: DeepSeek-V4.1-Flash
```

所以想换模型，改 profile 里这一条目即可，Telegram 侧自动跟着变；只有当你希望
「这个通道固定用别的模型、不随 GUI 默认变化」时，才在插件配置里同时写
`provider` 和 `model`（写在插件块里的是**覆盖**，不是默认值）。

### 在 Telegram 里切换模型

Web profile 里还挂了 `sessionController`，所以聊天里可以直接切：

```text
/model                     # 列出当前可用模型和序号
/model 3                   # 按列表序号切换
/model newapi/DeepSeek-V4.1-Flash   # 直接指定 provider/model
/model default             # 选回 profile 当前的默认模型
```

`/model` 走的是和 Web GUI 模型选择器同一条路径：

1. 在 Session 里追加 `model/selection` 事件，本轮之后的下一次请求生效；
2. 更新 profile 的 `agent-default-model`（和 GUI 切模型一样，**会改写**
   `cordis.patch.yml`），所以之后新建的会话也用这个模型；
3. 重启宿主后，插件在 `resume` 时会重新安装 Session 的模型选择，不会悄悄退回 profile 默认。

要注意的是：`/model default` 选的是**当前**的 profile 默认，而它已经被切换更新过，
所以通常就是你上一次切到的模型；想回旧模型，直接 `/model <序号>` 选它。

没有 `sessionController` 的 headless profile（例如 `dsh tg`）会直接说明无法切换；
那种部署请在插件配置里写死 `provider`/`model`，或改 profile 默认后重启。

## 权限

插件本身**不设置任何权限**，也拿不到权限决定权——它创建的 Agent 完全继承部署 profile 的策略：

- `sandbox-policy.mode`（`read-only` / `workspace-write` / `danger-full-access`）
- `approval.policy`（`ask` / `never`）

也就是说：想让 bot 能改文件、跑命令，是在 profile 里把 sandbox 调宽，而不是在插件里开开关。这样 Web GUI 里同一个会话的权限与 Telegram 侧永远一致。

> ⚠️ 一旦 profile 是 `danger-full-access` + `approval.policy: never`，任何在白名单里的人发消息就等于在你机器上跑命令。白名单务必只放自己的账号。

## 命令

| 命令 | 行为 |
|---|---|
| `/start`、`/help` | 通道说明 |
| `/model` | 列出可用模型（带序号和当前标记） |
| `/model <序号>` | 按列表序号切换本会话模型 |
| `/model provider/model` | 直接指定模型 |
| `/model default` | 选回 profile 当前的默认模型（插件里固定了 provider/model 时不可用） |
| `/stop` | 停止正在跑的任务，并丢弃这条任务之后排队、尚未开始的消息 |
| `/new` | 先停掉当前任务，再轮换 Session id 开一段干净历史 |
| `/status` | 当前 session id、模型、cwd、运行状态 |

## 诊断

排查「消息没反应」时，用环境变量把关键步骤写到文件：

```bash
DSH_CHANNEL_TELEGRAM_DEBUG=/tmp/dsh-channel-telegram.log dsh web
```

日志会记录 `dispatch → runPrompt → create/resume → followup → turn/end → reply` 每一步，
以及失败原因。不设置该变量时插件不写任何文件。

## Session 身份

每个私聊对应一个 Session，id 为 `telegram:<chatId>`，`/new` 后变成
`telegram:<chatId>#<generation>-<时间戳>`。

harness 的会话 id 是**全局唯一**的：若该 id 已被其它进程（例如旧脚本、另一个 profile）
以写锁占用，插件会自动换一个新身份并重试一次，而不是卡死。持久会话的 `cwd` 还会和
插件配置的 `cwd` 对比：不一致（例如旧的 `.test-workspace` 测试会话）时不会复用，
而是改用稳定的 `telegram:<chatId>#cwd-<hash>` 身份——这个 id 由 cwd 推导，重启后
仍然指向同一个 Session，不会每次重启都丢历史。

## 限制

- 只处理文本消息；图片/语音/文件会被忽略（后续可以走 attachment seam）。
- 只支持私聊；群组消息直接拒绝（避免多人群聊里误触发本机命令）。
- 同一 bot token 只能有一个轮询者：**不要**同时让本插件和别的 gateway（例如 OpenClaw、另一个机器人的桥接）用同一个 token，否则互相 `409 Conflict`。
- 长回复按 4000 字符切分，Telegram 侧会看到多条消息。
- `ask_user_question` 在通道里被守卫拒绝：它默认是无限等待，没有 UI 时会把整个 turn 挂住。
  模型会收到工具错误，改为在正文里提问（下一条消息就是回答）。
- 一轮任务受 `turnTimeoutMs` 限制（默认 10 分钟）；超时会取消这一轮并继续处理排队消息，
  避免一个卡住的 turn 把整个聊天队列冻住。

## 开发

纯 ESM、无构建步骤、无运行时依赖：

```bash
npm test                 # 24 个 node:test 用例，覆盖 Config 校验、/model 解析与目录格式化
npm run check            # node --check lib/index.js
# 装到测试 profile 后先看组合结果，再启动：
dsh --profile tg --dump-config | grep -n -A8 channel-telegram
```

代码结构两个文件：

- [`lib/index.js`](lib/index.js)：`Config` Standard Schema、`apply(ctx, config)`（校验配置 → 解析模型 → 建 Agent 映射 → 启动长轮询 → `ctx.on('session/event')` 收集回答）、`/model` 与会话控制器的对接、`ctx.effect(() => …)` 清理；
- [`lib/model-command.js`](lib/model-command.js)：纯函数——`/model` 参数解析、模型目录展平与格式化、按名字查模型（零 I/O，可单测）。

## License

MIT
