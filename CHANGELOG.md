# Changelog

## 0.8.1

- Repair lone UTF-16 surrogates in tool results for channel Agents (`tools/post-execute`), user text and captions, preventing provider JSON errors such as `unexpected end of hex escape`.
- Explain the `/new` recovery path when a provider JSON failure comes from already-broken session history.

## 0.8.0

- Reuse TLS tunnels for Bot API calls (keep-alive), cutting ~0.5s per request through the local proxy (measured 0.75s → 0.22s).
- Add `previewGateMs` (default 1000ms), separate from `progressAfterMs`, so streaming text appears without waiting for the progress gate.
- Replace the 1-second progress/preview polling intervals with event-driven timers scheduled at the exact throttle boundary.
- Start the Telegram typing indicator as soon as a task is accepted, before session creation/media download.
- Answer inline-button callbacks immediately with “处理中…” and report failures by editing the message.
- Cache the `/model` catalog for 5 seconds and invalidate it after a model switch.
- Download/store album media concurrently while preserving message order.
- Recommended profile values applied: `progressAfterMs: 1500`, `progressThrottleMs: 1500`, `previewGateMs: 1000`, `streamThrottleMs: 1500`, `mediaGroupDelayMs: 800`.

## 0.7.0

- Stream preview now reuses the `⏳` progress message as its first page and edits the first preview page into the final HTML answer instead of deleting and resending (extra preview pages are deleted).
- `/sessions` switching now resumes/validates the target Session first; a writer lock reports an error and keeps the current Session.
- Split `media`, `outbound-tool` and `approval-utils` helpers out of `lib/index.js`.
- Add `npm run test:coverage` (Node built-in coverage with line/branch/function thresholds) and run it in CI.
- Document that the npm name `dsh-channel-telegram` belongs to a different project; install from GitHub or a local directory.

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
