# 用户手册：在 Telegram 里用 DeepSeek Harness

这份手册面向**使用者**：怎么装、怎么配、怎么日常用、坏了怎么查。
想改代码或了解实现，请看 [README](../README.md)。

---

## 1. 它是什么

装好之后，你在 Telegram 里给 bot 发一条消息，等于在本机 harness 里开了一个任务：

```text
Telegram  ──长轮询──▶  channel-telegram（进程内插件）
                              │  ctx.agents.create / followup
                              ▼
                       Harness Agent ──▶ 工具（bash / 文件 / 搜索 …）
                              │  session/event
                              ▼
                       回复文本 ──▶ Telegram
```

三个要点：

1. **不是另起一个进程**。插件挂在你现有 profile 里，用的是同一套会话、权限、模型和工具；
2. **一个私聊 = 一个会话**，你在 GUI 里也能看到这些会话；
3. **权限就是 profile 的权限**，插件不开任何后门。

---

## 2. 前置条件

| 需要 | 说明 |
|---|---|
| DeepSeek Harness | `dsh` 命令可用（本手册按 Web profile 写法，其它 profile 同理） |
| 一个 Telegram bot | 找 [@BotFather](https://t.me/BotFather) 发 `/newbot`，拿到 `123456:ABC...` 形式的 token |
| 网络 | 能访问 `api.telegram.org`；境内一般需要本地代理（如 `http://127.0.0.1:7890`） |
| 你的 Telegram id | 私聊里发一条消息给 bot 后可从日志看；常见做法是用 `getUpdates` 查 `chat.id` |

---

## 3. 五分钟上手

### 3.1 装进 profile

```bash
# 从 GitHub（推荐，锁定 commit 才不会漂移）
dsh plugin --profile web add "github:yhc3577/dsh-channel-telegram#657afca"

# 或从本地目录（改代码时用，装成 link）
dsh plugin --profile web add /path/to/dsh-channel-telegram
```

> 注意：npm 上的 `dsh-channel-telegram` 是另一个项目（ToxicantX/dsh-channel-telegram），
> 不是本插件；不要用 `dsh plugin add dsh-channel-telegram` 安装，请使用上面的 GitHub 或本地目录方式。

`web` 换成你自己的 profile 名即可；`dsh plugin` 只改 profile 自己的依赖，不动全局环境。

### 3.2 写配置

编辑 `~/.dsh/profiles/web/cordis.patch.yml`，**末尾追加**（新条目必须写在 `- insert:` 下面，
直接写 `- id:` 会被判成「未知条目」）：

```yaml
- insert:
    - id: channel-telegram
      name: dsh-channel-telegram
      config:
        botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        allowedChatIds: ["<你的 chat id>"]
        cwd: /data/code/notes          # 必填：bot 在这个目录里干活
        proxy: http://127.0.0.1:7890   # 境内需要；插件自带隧道，不用改宿主启动参数
```

模型**不用写**——默认跟随 profile 的 `agent-default-model`（第 5 节）。

### 3.3 生效

| 你的宿主 | 做法 |
|---|---|
| systemd 托管的 Web profile | `systemctl --user restart dsh-web.service` |
| 手动 `dsh web` / `dsh tg` | 直接重启进程（或让 HMR 自行重挂载配置） |

> HMR 能热替换**配置**，但**换不了模块代码**：`dsh plugin add` 升级补丁后要重启一次服务，
> 否则跑的还是旧代码。

### 3.4 验证

先确认 bot 身份对得上：

```bash
curl -sS --proxy http://127.0.0.1:7890 \
  "https://api.telegram.org/bot<token>/getMe"
```

然后**用你自己的账号**私聊 bot 发一句「你好」。约几秒内会看到「正在输入…」和回复。
没反应就跳到第 8 节排错。

---

## 4. 配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `botToken` | 必填（或改用 `botTokenEnv`） | BotFather 给的 token |
| `apiBase` | `https://api.telegram.org` | 自建 Bot API server 时替换 |
| `allowedChatIds` | `[]` | 允许的 chat id（字符串数组，超大整数用引号） |
| `allowedUserIds` | `[]` | 允许的 user id，与 chat id 取并集 |
| `allowAllChats` | `false` | 临时放开白名单，**只建议排查时短暂打开** |
| `provider` | 空 | 与 `model` 一起写才有意义（见第 5 节） |
| `model` | 空 | 同上 |
| `reasoningEffort` | 空 | 需同时配 `provider`/`model` |
| `agentPreset` | 空（跟随 profile） | 通道专用 agent preset id；瘦 preset 配置见 4.2 |
| `cwd` | **必填** | agent 的工作目录，必须是已存在的绝对路径 |
| `pollTimeoutSeconds` | `30` | getUpdates 长轮询超时时长 |
| `requestTimeoutMs` | `15000` | 普通 Bot API 请求每次尝试的硬超时；getUpdates 自动再加长轮询余量 |
| `maxUpdateAgeSeconds` | `600` | 启动时丢弃超过该年龄的积压；`0` = 全部重放，见 4.1 |
| `turnTimeoutMs` | `600000` | 一轮任务最多跑多久；超时会取消该轮并继续处理排队消息。`0` = 不超时 |
| `maxMessageChars` | `4000` | 长回复的格式化 HTML 分片预算；代码块与实体不会被从中间截断 |
| `progressAfterMs` | `8000` | 长任务显示进度消息前的等待时间；`0` = 关闭 |
| `progressThrottleMs` | `4000` | 进度消息最小编辑间隔，最小 `1000` |
| `previewGateMs` | `1000` | 流式预览首屏门槛；与进度消息分开，`0` = 立即显示 |
| `streamPreview` | `false` | 流式预览开关：开启后长回复会以一条纯文本消息逐段增长（见 7 节） |
| `streamThrottleMs` | `3000` | 流式预览最小编辑间隔，最小 `1000`；过小容易被 Telegram 限流 |
| `maxMediaBytes` | `20971520`（20MB） | 单个图片/文件附件的下载上限 |
| `mediaGroupDelayMs` | `1500` | 相册（多张图片）合并窗口；`0` 关闭 |
| `approvalTimeoutMs` | `300000` | 审批按钮等待上限，超时自动拒绝；`0` 跟随本轮超时 |
| `botTokenEnv` | 空 | 从环境变量读取 botToken，避免明文写 profile |
| `queueNotice` | `true` | 任务排队时提示前面还有几条 |
| `reactions` | `true` | 收到消息加 👀、完成加 ✅/⚠️ |
| `maxConcurrentTurns` | `0` | 全局同时运行的 turn 上限；`0` 不限制 |
| `proxy` | 空 | 如 `http://127.0.0.1:7890`；插件自带 CONNECT 隧道 |

几条硬规则（写错会直接**拒绝加载**，日志里能看到原因）：

- `cwd` 缺失或目录不存在 → 拒绝启动。**不会**退回到宿主进程目录，避免会话落在 `/home/yhc`。
- 只写 `provider` 不写 `model`（或反之）→ 拒绝启动。
- 白名单三项全空且没开 `allowAllChats` → 拒绝启动（防止裸奔）。
- `botToken` 形态必须是 `数字:字符串`。

### 4.1 0.4.0 升级注意：积压、超时与重试

**默认不再重放全部停机消息。** 启动时插件先清理旧 webhook（不删除 Telegram 待处理更新），再逐页排空积压；超过 `maxUpdateAgeSeconds`（默认 600 秒）的消息会被丢弃，日志出现：

```text
[tg] 忽略 N 条过期消息（超过 600s）
```

没有 `date` 的更新不会被误删；过滤只用于启动排空，运行中正常收到的新消息不按年龄过滤。若你希望恢复 0.3.3 的行为，把停机期间的消息全部重新执行：

```yaml
maxUpdateAgeSeconds: 0
```

普通 Bot API 请求默认每次尝试有 15 秒硬超时；连接错误、5xx 和 429 最多尝试三次，429 会遵守 Telegram 的 `retry_after`。注意：如果 Telegram 已发出消息但响应在网络中丢失，自动重试可能让同一条回复出现两次。本插件选择优先降低丢回答概率，不保证 exactly-once。

### 4.2 推荐：给 Telegram 配一个瘦 preset

完整 preset 的工具、技能和提示词都会增加模型上下文。下面声明一个只含 persona、bash、文件与文件搜索工具的 preset；把这一新条目加入 profile 的 patch，**不要覆盖你已有的 channel 配置条目**：

```yaml
- insert:
    - id: preset-telegram-slim
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: telegram-slim
        name: Telegram Slim
        description: Bash, file and search tools for Telegram.
        order: 10
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are a concise coding assistant responding through Telegram.
              complete: true
              includeRuntimeContext: false
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
          - id: tool-fs-search
            name: '@deepseek-ai/dsh-tool-fs-search'
            config:
              sampleOverCapGlobResults: false
```

然后在已有的 `channel-telegram` 配置中增加：

```yaml
agentPreset: telegram-slim
```

重载配置后发 `/new` 再验证，因为已经运行的 Agent 会继续使用原来的 preset。显式 preset 不存在、激活失败或服务不可用时会直接返回带 `agentPreset telegram-slim` 的错误，**不会静默退回完整 preset**。设回 `agentPreset: ''` 即恢复跟随 profile 默认。

### 4.3 Markdown 回复显示（0.4.1）

正文会自动使用 Telegram HTML 格式，不需要修改模型提示词或增加配置：

- `**粗体**`、`code`、代码块、标题和列表会显示为原生格式，不再出现原始 `**` / `###` 标记。
- HTTP/HTTPS 链接可点击；本机文件路径显示为等宽代码，因为手机无法直接打开宿主机路径。
- 宽表格会改成逐条卡片。例如每只股票依次显示名称、评分、最新价、涨跌和模拟配置，避免手机上横向滚动。
- 原始 HTML 会被转义。长回复按完整块分片；若 Telegram 拒绝 HTML 实体，仅该分片自动改用纯文本重发，不会直接丢回复。

---

## 5. 模型：跟随 profile，不在插件里另立一份

插件**不定义默认模型**。省略 `provider` / `model` 时，它运行时读取 profile 的
`agent-default-model` 服务——和 Web GUI 用的是同一份配置：

```yaml
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: newapi
    model: DeepSeek-V4.1-Flash
```

- 想换模型 → 只改这一处，Telegram 侧下次新建会话自动跟进；
- 想让**这个通道**固定用别的模型 → 在插件配置里同时写 `provider` + `model`（这是覆盖，不是默认值）；
- 两边都没配 → 加载时报 `未配置 provider/model，本 profile 也没有 agent-default-model 服务`。

### 5.1 在聊天里切换模型（Web profile）

Web profile 同时提供模型目录（DSH 0.3.0-rc.3 起是 `modelController.catalog()`，更早版本是
`sessionController.modelCatalog()`）和会话内切换（`sessionController.selectModel`），
Telegram 里可以直接切，不用改文件、不用重启：

| 发什么 | 效果 |
|---|---|
| `/model` | 列出可用模型（带序号、当前模型标记、查询失败的 provider） |
| `/model 3` | 切到列表第 3 个模型 |
| `/model 3 high` | 切到列表第 3 个模型并指定推理等级 |
| `/model newapi/DeepSeek-V4.1-Flash` | 直接指定 provider/model |
| `/model newapi/DeepSeek-V4.1-Flash low` | 直接指定模型和推理等级 |
| `/model default` | 选回 profile 当前的默认模型 |

`/model` 列表还带 inline 按钮：点选模型即可切换，带推理等级的模型切换后会继续给出等级按钮。

切换和 GUI 里的模型选择器走同一条路径：Session 里追加 `model/selection`，
本轮之后的下一次请求生效；同时把 profile 的 `agent-default-model` 更新成这个模型
（**会改写** `cordis.patch.yml`），所以 GUI 里新建的会话也会沿用。重启宿主后，
Session 的模型选择会被恢复（DSH 0.3.0-rc.3 起由 Agent 自己读取 `modelSelection` 投影；
更老的 DSH 由插件在 `resume` 时调用 `selectionFor`），不会退回默认。

因为默认模型已经跟着切换更新了，`/model default` 通常就是你上一次切到的模型；
想回旧模型，直接 `/model <序号>` 选它。

没有会话控制器或模型目录的 headless profile（例如 `dsh tg`）会直接回
「无法在会话内切换模型」；那种部署请改 profile 默认并重启，或在插件配置里固定模型。
插件配置里写了 `provider`/`model` 时，`/model default` 不会覆盖这个固定值。

会话里真正下发的模型可以在会话日志里核对（见第 8.6 节）。

> 若出现 `⚠️ 本轮失败：Failed to parse the request body as JSON ... unexpected end of hex escape`，
> 说明当前会话历史里有一段损坏的 Unicode 文本（常见于工具输出截断半个 emoji）。插件会修复新产生的
> 工具结果并提示 `/new`；已损坏的旧会话无法原地改写，请发 `/new` 开新会话，旧会话仍可在 `/sessions` 找到。

### 5.2 切换历史会话

`/sessions` 列出当前工作目录（`cwd`）下最近的 10 个会话，附带时间、运行状态和 inline 按钮；
点按钮即可把当前私聊切到那个会话，下一条消息会继续它的历史。切换会中断正在跑的任务并丢弃
排队消息。只列出 `cwd` 与插件配置一致的会话，避免误切到别的项目。

### 5.3 工具审批

如果 profile 的 approval 策略是 `ask`，本通道 Agent 发起需要审批的工具调用时，Telegram 会收到
一条带「允许一次 / 拒绝」按钮的消息。审批随本轮结束或超时自动取消。其他 Agent（例如 Web GUI
会话）的审批不受影响，仍由 Web GUI 处理。

### 5.4 图片与文件

直接发送图片、文档、语音、音频或视频即可，说明文字（caption）会一起交给 Agent：

- 图片（以及 MIME 为图片的文档）存为 durable image attachment，支持视觉的模型可以直接看；
- 其他文件存为 file attachment，Agent 拿到只读路径和文件名，可自行用工具处理；
- 超过 `maxMediaBytes`（默认 20MB）的文件会被拒绝，请改在 GUI 上传；
- 编辑已发送的消息不会触发重跑（`edited_message` 被忽略）。

一次发送多张图片（Telegram 相册）时，插件会在 `mediaGroupDelayMs`（默认 1.5 秒）窗口内
合并成一条 prompt，不会每张图片各触发一轮任务。

Agent 也可以把本地文件发回聊天：通道 Agent 自带 `telegram_send_file` 工具，参数
`path`（相对路径按 Session 工作目录解析）、可选 `caption` 和 `kind`（`photo` / `document`）。
图片超过 10MB 会自动改按 document 发送。

---

## 6. 权限

插件**不设置权限**，Agent 完全继承 profile：

- `sandbox-policy.mode` = `read-only` / `workspace-write` / `danger-full-access`
- `approval.policy`  = `ask` / `never`

> ⚠️ 若 profile 是 `danger-full-access` + approval `never`，白名单里任何人发消息 = 在你机器上直接跑命令。
> 白名单只放自己，别把 bot 拉进群、别把 token 发给别人。

---

## 7. 日常使用

| 操作 | 行为 |
|---|---|
| 直接发文字 | 一个任务，回复里是最终文本 |
| `/start`、`/help` | 通道说明 |
| `/model`、`/model <序号>`、`/model provider/model` | 查看 / 切换当前会话模型（见第 5.1 节） |
| `/model default` | 选回 profile 当前的默认模型 |
| `/stop` | 停止正在跑的任务，并丢弃之后排队、尚未开始的消息 |
| `/new` | 先停掉当前任务，再轮换会话 id（`telegram:<chatId>#<n>-<时间戳>`），开一段干净历史 |
| `/status` | 当前 session id、模型、cwd、运行状态 |
| 连发多条 | 同一 chat 串行排队，不会互相打断 |
| 长任务 | 持续「正在输入…」；8 秒后出现 `⏳` 进度消息并显示最近工具，结束后清理进度再发正文 |

行为约定：

- **只处理文本**；图片、语音、文件目前忽略。
- **只支持私聊**；群组消息会回「目前只支持私聊」。
- 非白名单账号会收到「这个 bot 未对你的账号开放」。
- 回复只发模型产出的文本，reasoning/thinking 不会漏到聊天窗口。
- 长回复按 4000 字符切分，会看到多条消息。
- 交互式问答（`ask_user_question`）在通道里会被拒绝，模型会改成在正文里提问；
  否则没有 UI 的无限等待会把这一轮永久挂住、后面的消息全部排队。
- 一轮任务受 `turnTimeoutMs` 限制（默认 10 分钟）；超时会取消这一轮并继续处理排队消息。
- 进度消息默认 8 秒后出现、每 4 秒最多编辑一次，结束时会尽力删除；删除失败不影响正文。设 `progressAfterMs: 0` 可完全关闭。
- **流式预览**（`streamPreview: true` 时）：模型开始产出文本后，聊天里会出现一条**纯文本预览**，
  随生成逐段增长（默认每 3 秒最多编辑一次）；结束时这条消息原地编辑成正式的 HTML 排版回复。
  细节见第 7.2 节。

### 7.1 发了消息一直没回复

先看 `/status` 的「状态」：`运行中` 说明还有 turn 在跑，`尚未创建`/`已就绪` 说明队列空闲。
`/status`、`/model` 这类命令是立即处理的，不会被卡住的任务阻塞。

常见原因和处理：

- 停在 `tool/call` 且工具是 `ask_user_question` → 被无限等待挂住（0.3.0 及更早版本）。
  升级到 0.3.1+ 并重启；急用可以先 `/stop`（0.3.2+）或在 Web GUI 里打开该会话点停止。
- 一直显示「正在输入…」但会话日志没有新事件 → 上一轮被 `/new` 之类的操作换了 Session id，
  `turn/end` 再也匹配不到；0.3.2 起 `/new` 会先取消当前轮并清空队列。
- 停在 `step/start` / `request/header` 之后 → 模型请求还在跑或卡在网络，看宿主日志里的 provider 报错；
  超过 `turnTimeoutMs` 会被自动取消。

升级插件后**必须重启宿主**才会换掉模块代码。

### 7.2 流式预览（0.4.2，可选）

在配置里加 `streamPreview: true` 重载后生效。开启后的一个长任务时间线：

```text
任务开始 ──▶ ⏳ 进度消息（8s 后，和原来一样）
        ──▶ 模型开始产出文本 ──▶ ⏳ 消息原地变成纯文本预览
        ──▶ 预览随 text-delta 逐段增长（streamThrottleMs 节流）
        ──▶ 轮次结束 ──▶ 首条预览原地编辑为正式 HTML，多余预览页删除
```

设计取舍（也是它的边界）：

- **预览是纯文本**：生成中的 Markdown 尚未定稿（可能有未闭合的代码块），直接按 HTML
  解析会报实体错误；所以预览只做转义纯文本，排版留给最终回复。
- **复用 `progressAfterMs` 作为首屏门槛**：短回复（8 秒内结束）不会闪出一条预览消息；
  门槛前积攒的文本会在首屏时一次性显示。`progressAfterMs: 0` 时预览从第一个字符就开始。
- **超过 4000 字符自动翻页**：旧页定格、新起一条继续；结束时首条预览原地编辑为最终 HTML，
  多余预览页删除。
- **多段回复**：agentic 循环里模型"先说明→调工具→再总结"时，预览会按段落拼接所有
  文本块（与最终回复的拼接方式一致）；工具执行期间预览保持不动，进度交给 `⏳` 或
  「正在输入…」。
- 只影响显示，不影响落盘：最终回复仍以 session 里的 `assistant/message` 事件为准，
  `/stop`、超时、插件卸载都会安全清理预览；正常完成时保留首条预览原地编辑，避免闪烁和重复消息。

不想用了把 `streamPreview: false`（或删掉这一行）重载即可，行为回到 0.4.1。

---

## 8. 排错手册

### 8.1 完全没反应（连"未开放/只支持私聊"都没有）

按顺序查：

1. **消息真的到 Telegram 了吗**——查待投递数：
   ```bash
   curl -sS --proxy http://127.0.0.1:7890 "https://api.telegram.org/bot<token>/getWebhookInfo"
   ```
   `pending_update_count` 长期为 `0` 而你也确实发过消息 → 消息没到服务器（客户端网络/代理问题），与插件无关。
2. **bot token 是不是同一只**：`getMe` 看 `username` 是否是你私聊的那个。
3. **插件是否在轮询**：向同一 token 发一次 `getUpdates`，返回 `409 Conflict: terminated by other getUpdates request`
   说明**已有**一个轮询者（正常）；能正常返回 200 说明插件没在轮询。
4. **插件是否加载成功**：`dsh --profile web --dump-config` 里应能看到 `channel-telegram` 条目；
   启动日志里若有 `warning: 1 entry did not activate`，后面会跟原因（常见：cwd 不存在、provider/model 半配）。
5. **打开诊断日志**（需要重启宿主）：
   ```bash
   # systemd：加 drop-in
   systemctl --user edit dsh-web.service   # 加一行 Environment=DSH_CHANNEL_TELEGRAM_DEBUG=/tmp/dsh-channel-telegram.log
   systemctl --user restart dsh-web.service
   ```
   日志会按 `dispatch → runPrompt → create/resume → followup → turn/end → reply` 记录每一步。

### 8.2 `409 Conflict: terminated by other getUpdates request`

同一 bot token **只能有一个长轮询者**。典型冲突源：

- 以前搭的独立 bridge / 旧脚本仍在跑；
- 另一个 profile（例如测试用 profile）也挂了同一 token；
- OpenClaw 等 gateway 与它共用 token。

处理：留一个、停其它。`pgrep -af bot-token` 不一定有效，按进程/服务逐个确认更可靠。

### 8.3 收到「这个 bot 未对你的账号开放」

你用的账号 id 不在白名单。把 `chat.id` 加进 `allowedChatIds`（注意 YAML 用引号），
或临时 `allowAllChats: true` 定位身份后立刻改回。

### 8.4 收到「目前只支持私聊」

消息来自群组/频道。当前版本只支持私聊。

### 8.5 回复是 `⚠️ 本轮失败：prompt variable "{{model}}" has no value`

说明这个 profile 既没配 `agent-default-model`，插件配置里也没有显式模型。
二选一：补 profile 的 `agent-default-model` 条目，或在插件配置里同时写 `provider` + `model`。

### 8.6 想核对某条消息到底用了什么模型 / 有没有跑完

会话文件在 `~/.dsh/sessions/<cwd 编码>/<会话目录>/session.v4.jsonl.zstd`，解压后看：

- `session`：会话 id 与 cwd；
- `request/header`：本次实际下发的 `provider` / `model`；
- `turn/end`：`completed` 表示正常结束，`error` 时后面带原因。

```bash
f=~/.dsh/sessions/--data-code-notes--/telegram~003A8637406466/session.v4.jsonl.zstd
zstd -dc "$f" | grep -o '"type":"turn/end"[^}]*}'
```

### 8.7 会话 id 被占用（`already owned by an active write handle`）

harness 的会话 id 全局唯一。旧进程（旧 bridge、旧 profile）若还以写锁持有同名会话，
插件会**自动换一个新身份**并重试一次（日志里能看到 `minting a new one`），不需要你手工处理。
若反复发生，说明确实有另一个进程在跑（见 8.2）。

### 8.8 升级后行为没变

`dsh plugin add` 只换磁盘上的代码；运行中的宿主不会重载模块代码。
必须重启服务（第 3.3 节）。配置改动可以靠 HMR 热挂载，代码不行。

### 8.9 宿主要不要加 `--use-env-proxy` / `NODE_USE_ENV_PROXY`

**不需要**。插件用自己的 `http/https` + CONNECT 隧道走 `proxy` 配置。
Node 的 `fetch` 只在进程启动时读代理环境变量，长期运行的 Web 宿主里再设往往不生效，
这也是插件不用 `fetch` 的原因。

### 8.10 重启后旧消息没有执行

0.4.0 默认丢弃超过 10 分钟的启动积压，先看宿主日志是否有 `[tg] 忽略 N 条过期消息`。这是防止旧任务集中重放的预期行为；需要全量重放时设 `maxUpdateAgeSeconds: 0`。过滤仅限启动阶段，运行中收到的新消息不受影响。

---

## 9. 升级 / 回滚 / 卸载

```bash
# 升级到某个 commit
dsh plugin --profile web add "github:yhc3577/dsh-channel-telegram#<new-sha>"
systemctl --user restart dsh-web.service

# 回滚：装回旧 commit 即可
dsh plugin --profile web add "github:yhc3577/dsh-channel-telegram#<old-sha>"
systemctl --user restart dsh-web.service

# 卸载
dsh plugin --profile web remove dsh-channel-telegram
# 再删掉 cordis.patch.yml 里那段 insert，然后重启
```

改 patch 前建议先备份：

```bash
cp ~/.dsh/profiles/web/cordis.patch.yml ~/.dsh/profiles/web/cordis.patch.yml.bak-$(date +%Y%m%d-%H%M%S)
```

---

## 10. FAQ

**会影响 Web GUI 吗？** 不会。两个入口共用会话与权限，只是多了一个发起方。

**能多人共用吗？** 可以，把他们的 chat id 加进白名单；但每个人 = 一个独立会话、同一份 profile 权限。

**能发图片/文件吗？** 当前版本只处理文本。

**token 放 YAML 里安全吗？** `cordis.patch.yml` 是本机文件（建议 `chmod 600`）。
更稳妥的做法是让 profile 从环境变量取 token，别提交进 git 仓库。

**一个 chat 能换模型吗？** 会话创建时就定了路由。想换：改 profile 默认模型 + `/new`，
或在插件配置里固定另一组 `provider`/`model` 后重启。
