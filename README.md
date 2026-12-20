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
- **富媒体输入**：图片（含文档里的图片）存为 durable image attachment 交给模型；文档、语音、音频、视频存为 file attachment，带 caption 一并发送。
- **相册合并**：同一 `media_group_id` 的多条图片/文件在 `mediaGroupDelayMs` 窗口内合并成一条 prompt，不会逐张打断 Agent。
- **文件回传**：通道 Agent 自带 `telegram_send_file` 工具，可把报告、图表、截图等本地文件直接发到当前聊天（图片可内联预览）。
- **白名单兜底**：未配置白名单直接拒绝启动；陌生账号发消息会被拒绝。
- **命令**：`/model` 查看并切换模型（支持按钮与推理等级）、`/sessions` 列出并切换当前目录下的历史会话、`/new` 开新会话、`/status` 看模型与工作目录、`/help` 说明。
- **审批按钮**：profile 的 approval 策略为 `ask` 时，本通道 Agent 的工具审批请求会发到 Telegram，带工具参数、inline 按钮「允许一次 / 拒绝」，超时自动拒绝。
- **排队与反馈**：任务排队时提示前面还有几条；`/status` 显示运行时长与排队数；回复引用用户原消息，消息带 👀/✅/⚠️ 反应（可关闭）。
- **凭据**：`botTokenEnv` 可从环境变量读取 token，避免明文写进 profile。
- **零额外依赖**：只用 Node 内置 `http/https/tls`，不需要 grammY / telegraf 之类的库。
- **自带代理隧道**：`proxy` 配置让插件自己在宿主里翻墙，不要求重启时加启动参数。
- **连接复用**：Bot API 请求复用 TLS 隧道（keep-alive），本地代理下每次调用约 0.22s（新建连接约 0.75s）。
- **模型不写死**：默认跟随 profile 的 `agent-default-model`，与 Web GUI 同一份配置；聊天里也能用 `/model` 临时切换。
- **精简 preset**：可用 `agentPreset` 只挂载 bash、文件与搜索等必要能力，减少工具与技能描述占用的 token。
- **启动积压保护**：0.4.0 起默认丢弃停机期间超过 10 分钟的积压更新，避免重启后重放旧任务。
- **网络与进度反馈**：Bot API 请求有硬超时和 429/瞬时错误重试；长任务会显示并节流更新进度消息。
- **流式预览（可选）**：`streamPreview: true` 时，长回复以一条纯文本消息随生成逐段增长（复用 harness 的
  `agent/assistant-stream` 事件，即 Web GUI 实时渲染同款数据源）；结束时该消息原地编辑为正式 HTML 排版回复，
  多余预览页删除。`⏳` 进度消息也会被复用为预览首条。
- **Telegram 原生格式**：常见 Markdown 自动转换为 HTML 粗体、代码、链接和列表；宽表格转为手机可读的条目卡片。

## 安装

插件装进 profile（不污染全局）：

```bash
# 注意：npm 上的 `dsh-channel-telegram` 是另一个项目（ToxicantX/dsh-channel-telegram），
# 不要用该名字安装本插件。请从 GitHub 或本地目录安装：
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
| `botToken` | 必填（或改用 `botTokenEnv`） | BotFather 的 token |
| `apiBase` | `https://api.telegram.org` | 换成自建 Bot API server 时用 |
| `allowedChatIds` | `[]` | 允许的 chat id 字符串列表 |
| `allowedUserIds` | `[]` | 允许的 user id，与 chat 白名单取并集 |
| `allowAllChats` | `false` | 显式放开白名单（仅限本地一次性测试） |
| `provider` | 空（跟随 profile） | 想把这个通道固定到某个模型时，与 `model` 一起写 |
| `model` | 空（跟随 profile） | 同上；只写一个会直接报配置错误 |
| `reasoningEffort` | 空 | 透传给模型路由，需同时配置 `provider`/`model` |
| `agentPreset` | 空（跟随 profile） | 本通道使用的 agent preset id；显式配置失效时会报错，不会静默回退 |
| `cwd` | **必填** | Agent 的工作目录，必须是已存在的绝对路径 |
| `pollTimeoutSeconds` | `30` | getUpdates 长轮询超时 |
| `requestTimeoutMs` | `15000` | 非轮询 Bot API 请求每次尝试的硬超时；getUpdates 固定使用 `pollTimeoutSeconds + 10s` |
| `maxUpdateAgeSeconds` | `600` | 仅启动排空期间丢弃超过该年龄的更新；`0` 表示重放全部积压 |
| `turnTimeoutMs` | `600000` | 一轮任务最多跑多久；超时会取消该轮并把队列放出来。`0` 表示不超时 |
| `maxMessageChars` | `4000` | 长回复按行拆分发送的上限 |
| `progressAfterMs` | `8000` | 一轮任务运行这么久后显示进度消息；`0` 表示关闭 |
| `progressThrottleMs` | `4000` | 进度消息两次编辑之间的最小间隔，最小 `1000` |
| `previewGateMs` | `1000` | 流式预览首屏门槛；与进度消息分开，`0` 表示立即显示 |
| `streamPreview` | `false` | 流式预览开关，见[流式预览（0.4.2）](#流式预览042) |
| `streamThrottleMs` | `3000` | 流式预览两次编辑之间的最小间隔，最小 `1000` |
| `maxMediaBytes` | `20971520`（20MB） | 单个图片/文件附件的大小上限（Telegram Bot API 下载上限） |
| `mediaGroupDelayMs` | `1500` | 相册（media group）合并窗口；`0` 关闭合并 |
| `approvalTimeoutMs` | `300000` | 审批按钮等待上限，超时自动拒绝；`0` 跟随本轮超时 |
| `botTokenEnv` | 空 | 从该环境变量读取 botToken；与 `botToken` 二选一 |
| `queueNotice` | `true` | 任务排队时回复「已排队（前面还有 N 条）」 |
| `reactions` | `true` | 收到消息加 👀、完成加 ✅/⚠️（需要 Bot API 支持） |
| `maxConcurrentTurns` | `0` | 全局同时运行的 turn 上限；`0` 不限制 |
| `proxy` | 空 | 如 `http://127.0.0.1:7890`。插件自带 CONNECT 隧道，**不需要**宿主带 `--use-env-proxy`，也不会改宿主的全局环境 |

## 0.4.0 升级注意

### 默认会丢弃过期启动积压

启动时插件先执行 `deleteWebhook(drop_pending_updates: false)`，再用短轮询排空全部积压页。**超过 `maxUpdateAgeSeconds`（默认 600 秒）的更新会被确认并丢弃，不会执行**，日志会出现 `[tg] 忽略 N 条过期消息`。没有 `message.date` 的更新会保留；年龄过滤只发生在启动排空阶段，不影响正常运行期间收到的新消息。

这意味着停机十分钟后用户补发的消息可能不会再得到回复，属于本次明确引入的默认行为变化。若要恢复 0.3.3 的全量重放行为：

```yaml
maxUpdateAgeSeconds: 0
```

### 网络重试与重复消息边界

普通 Bot API 请求每次尝试默认有 15 秒硬超时，getUpdates 使用长轮询时间再加 10 秒。连接类错误、HTTP 5xx 和 429 最多尝试三次；429 会完整等待 Telegram 返回的 `retry_after`，关闭插件会中断等待。

`sendMessage` 在“服务器已处理、但响应丢失”的情况下重试，可能产生重复回复。这里选择优先降低丢回答概率，不承诺端到端 exactly-once。

### 默认开启进度消息

任务超过 8 秒会发一条 `⏳` 消息，之后最多每 4 秒按最近工具名编辑一次；轮次结束时先清理进度消息再发送正文。删除是尽力而为，失败不会阻断正文。设置 `progressAfterMs: 0` 可关闭。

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

Web profile 同时提供模型目录（DSH 0.3.0-rc.3 起由 `modelController.catalog()` 提供，
更早版本是 `sessionController.modelCatalog()`）和会话内模型切换
（`sessionController.selectModel`），所以聊天里可以直接切：

```text
/model                     # 列出当前可用模型和序号
/model 3                   # 按列表序号切换
/model 3 high              # 按列表序号切换，并指定推理等级
/model newapi/DeepSeek-V4.1-Flash   # 直接指定 provider/model
/model default             # 选回 profile 当前的默认模型
```

`/model` 列表同时附带 inline 按钮：点选模型即可切换；带推理等级的模型切换后会再给出等级按钮。
也可以直接写 `/model <序号> [推理等级]` 或 `/model provider/model [推理等级]`。

`/model` 走的是和 Web GUI 模型选择器同一条路径：

1. 在 Session 里追加 `model/selection` 事件，本轮之后的下一次请求生效；
2. 更新 profile 的 `agent-default-model`（和 GUI 切模型一样，**会改写**
   `cordis.patch.yml`），所以之后新建的会话也用这个模型；
3. 重启宿主后，Session 的模型选择会被恢复（DSH 0.3.0-rc.3 起由 Agent 自己读取
   `modelSelection` 投影；更老的 DSH 由插件在 `resume` 时调用 `selectionFor`），
   不会悄悄退回 profile 默认。

要注意的是：`/model default` 选的是**当前**的 profile 默认，而它已经被切换更新过，
所以通常就是你上一次切到的模型；想回旧模型，直接 `/model <序号>` 选它。

没有会话控制器或模型目录的 headless profile（例如 `dsh tg`）会直接说明无法切换；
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
| `/model <序号> [推理等级]` | 按列表序号切换本会话模型，可选指定推理等级 |
| `/model provider/model [推理等级]` | 直接指定模型 |
| `/model default` | 选回 profile 当前的默认模型（插件里固定了 provider/model 时不可用） |
| `/sessions` | 列出当前工作目录下的最近会话，点击按钮切换（会中断当前任务并丢弃排队消息） |
| `/stop` | 停止正在跑的任务，并丢弃这条任务之后排队、尚未开始的消息 |
| `/new` | 先停掉当前任务，再轮换 Session id 开一段干净历史 |
| `/status` | 当前 session id、模型、cwd、运行状态 |

## 诊断

若回复出现 `⚠️ 本轮失败：Failed to parse the request body as JSON ... unexpected end of hex escape`：

- 通常是会话历史里有孤立的 UTF-16 代理字符（常见于 `read` 工具按 2000 字符截断一行时切开了 emoji）。
- 插件已对通道 Agent 新产生的工具结果、用户文本和 caption 做修复（替换为 U+FFFD），避免再次产生损坏历史。
- 已损坏的旧会话无法原地改写，请发 `/new` 开新会话；旧会话仍保留在 `/sessions` 中。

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

## 回复格式（0.4.1）

正文不再把 Markdown 原样发给 Telegram，而是通过 `parse_mode: HTML` 渲染常见格式：

- `**粗体**`、`*斜体*`、`~~删除线~~`、行内代码和 fenced code block；
- `### 标题` 转为加粗分节，无序/有序/任务列表转为 Telegram 易读的符号；
- HTTP/HTTPS 链接可点击；本机路径保留为等宽代码，避免生成打不开的链接；
- Markdown 表格转为逐条卡片，每行记录显示标题及“列名：值”，不再横向挤压；
- 原始 HTML 一律转义，长代码和超长段落独立分片，不截断 HTML 标签。

如果 Telegram 明确返回实体解析错误，仅该分片会去掉 Markdown 标记并用纯文本重发；其他业务错误不会触发重复发送。

## 流式预览（0.4.2）

默认关闭；在插件配置里写 `streamPreview: true` 后，一个长任务的时间线变成：

```text
任务开始 ──▶ ⏳ 进度消息（progressAfterMs 后）
        ──▶ 模型开始产出文本 ──▶ ⏳ 消息原地变成纯文本预览
        ──▶ 预览随 text-delta 逐段增长（streamThrottleMs 节流）
        ──▶ 轮次结束 ──▶ 首条预览原地编辑为正式 HTML，多余预览页删除
```

实现要点：

- **数据源是 `agent/assistant-stream`**：agent loop 在消费 LLM 流时逐 chunk emit 的 Cordis 事件
  （`text-delta` / `block-start` / `block-end` / `finish` 等），Web GUI 的实时渲染和 headless 的
  reasoning 输出用的同一条流。插件按 `agent.session.id` 路由到自己 chat 的预览状态机；
  subagent 的 session id 不在映射里，天然被忽略。
- **预览只是显示层**：最终回复仍以 session 的 `assistant/message` 结算事件为准（`chat.buffer` 路径完全不变），
  预览与正文的任何偏差都只存在于预览阶段。
- **预览发纯文本**：生成中的 Markdown 可能带着未闭合的代码块，不能按 HTML 解析；
  `block-end` / 新 attempt 边界处惰性插入空行，与最终回复的 `\n\n` 拼接保持一致，
  纯工具调用（无文本产出）不会留下悬空分隔符。
- **按 `maxMessageChars` 翻页**：页面写满即定格，剩余文本开新页继续；
  每次 API 调用的载荷都不超过预算， flooding 时也不会超 Telegram 的 4096 上限。
- **复用 `progressAfterMs` 做首屏门槛**：短回复不闪预览；首屏前把 `⏳` 进度消息
  直接改造成预览消息，聊天里始终只有一条活动的消息。
- **节流与失败保护**：与进度消息同一套 promise 队列串行化，单次 tick 最多一个 API 调用，
  失败后按 `streamThrottleMs` 退避；`/stop`、超时、dispose 会把整条预览链删干净再继续。
  正常完成时保留首条预览并调用 `replaceMessage` 原地编辑为最终 HTML；只有无法编辑时才删除后重发。

## 限制

- 图片/文档/语音/音频/视频会先经 Telegram `getFile` 下载再存入 DSH 附件库；超过 `maxMediaBytes`（默认 20MB）的文件会被拒绝，请改在 GUI 上传。
- 语音/音频/视频以 file attachment 交给 Agent，本身不会自动转写；DSH 的 `speechToText` 服务需要 WAV 输入，而 Telegram 语音是 OGG/Opus，宿主又没有 ffmpeg，所以暂未自动接入。模型需要借助可用工具处理。图片由支持视觉的模型直接读取。
- `edited_message` 会被忽略，不会因编辑旧消息而重跑任务。
- 只支持私聊；群组消息直接拒绝（避免多人群聊里误触发本机命令）。
- 同一 bot token 只能有一个轮询者：**不要**同时让本插件和别的 gateway（例如 OpenClaw、另一个机器人的桥接）用同一个 token，否则互相 `409 Conflict`。
- 长回复按 4000 字符的 HTML 预算切分，Telegram 侧会看到多条消息；分片不会截断标签。
- `ask_user_question` 在通道里被守卫拒绝：它默认是无限等待，没有 UI 时会把整个 turn 挂住。
  模型会收到工具错误，改为在正文里提问（下一条消息就是回答）。
- 一轮任务受 `turnTimeoutMs` 限制（默认 10 分钟）；超时会取消这一轮并继续处理排队消息，
  避免一个卡住的 turn 把整个聊天队列冻住。

## 开发

纯 ESM、无构建步骤、无运行时依赖：

```bash
npm test                 # node:test：配置、命令、传输、启动、preset、进度与流式预览状态机
npm run test:coverage    # 带覆盖率报告（行 ≥80%、分支 ≥70%、函数 ≥75%）
npm run check            # node --check lib/index.js
# 装到测试 profile 后先看组合结果，再启动：
dsh --profile tg --dump-config | grep -n -A8 channel-telegram
```

代码结构：

- [`lib/index.js`](lib/index.js)：Cordis 接线、配置校验、Session/命令路由、轮询与 turn 生命周期；
- [`lib/telegram-client.js`](lib/telegram-client.js)：CONNECT 隧道、硬超时、429/瞬时重试与发送降级；
- [`lib/markdown.js`](lib/markdown.js)：Markdown → Telegram HTML、表格卡片化与安全分片；
- [`lib/startup.js`](lib/startup.js)：webhook 清理、启动多页排空、过期过滤与 offset 确认；
- [`lib/preset.js`](lib/preset.js)：preset 解析、显式配置失败保护与挂载；
- [`lib/progress.js`](lib/progress.js)：注入时钟的串行进度消息状态机；
- [`lib/stream.js`](lib/stream.js)：注入时钟的流式预览状态机（节流编辑、翻页与整链清理）；
- [`lib/model-command.js`](lib/model-command.js)：纯函数——`/model` 参数解析、模型目录展平与格式化、按名字查模型。
- [`lib/media.js`](lib/media.js)：Telegram 媒体字段识别与附件内容构建；
- [`lib/outbound-tool.js`](lib/outbound-tool.js)：`telegram_send_file` 工具定义；
- [`lib/approval-utils.js`](lib/approval-utils.js)：审批提示文案与工具参数读取。

## License

MIT
