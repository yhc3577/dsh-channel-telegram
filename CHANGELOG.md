# Changelog

## 0.6.0

- Add `telegram_send_file` tool so channel Agents can send local files/photos to the chat.
- Coalesce Telegram albums (`media_group_id`) into one prompt (`mediaGroupDelayMs`).
- Approval prompts now show the tool call arguments and auto-reject after `approvalTimeoutMs`.
- `/sessions` shows live session titles when available.
- Support reading the bot token from an environment variable (`botTokenEnv`).
- Register Telegram command menu on startup (`setMyCommands`).
- Reply to the user message, add 👀/✅/⚠️ reactions, and notice queued prompts.
- Preserve the current reasoning effort when switching to a model that supports it; use catalog defaults for `provider/model` routes.
- Add global turn concurrency limit (`maxConcurrentTurns`).
- Detect polling 409 conflicts with a clear log message.
- Write diagnostic logs asynchronously.

## 0.5.0

- Telegram inline approval buttons (`approval/request` answerer) for channel Agents.
- Rich media input: photos, documents, voice, audio, video stored as attachments.
- `/sessions` lists and switches Sessions in the channel cwd.
- `/model` inline buttons and reasoning-effort selection.
- Ignore `edited_message`; add `engines.dsh` and GitHub Actions CI.

## 0.4.3

- Read the model catalog from `modelController.catalog()` on DSH 0.3 with a legacy fallback.

## 0.4.2

- Opt-in streaming preview over `agent/assistant-stream`.

## 0.4.1

- Render Markdown replies as Telegram HTML with safe splitting.

## 0.4.0

- Startup backlog draining, progress messages, and Bot API retry/timeout policy.
