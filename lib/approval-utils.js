/**
 * Pure/async helpers for Telegram approval prompts.
 *
 * @module dsh-channel-telegram/approval-utils
 */

/**
 * Render one approval prompt. `outcome` is undefined while waiting, otherwise
 * a closed ApprovalOutcome (`allowed-once`, `rejected`, `cancelled`).
 */
export function approvalPromptText(req, argsText, outcome, note, timeoutMs = 0) {
  const lines = [`⚠️ 工具 ${req.toolName} 请求执行需要审批`];
  const reason = req.displayReason?.zh ?? req.displayReason?.en ?? req.reason;
  if (reason) lines.push(`原因：${reason}`);
  if (argsText) lines.push(`参数：${argsText}`);
  if (req.callId) lines.push(`调用：${req.callId}`);
  if (outcome === undefined) {
    lines.push('', timeoutMs > 0
      ? `请在下方选择；${Math.round(timeoutMs / 1000)} 秒内未操作会自动拒绝，本轮结束也会取消。`
      : '请在下方选择；本轮结束或超时会自动取消。');
  } else {
    lines.push('', `${outcome === 'allowed-once' ? '✅ 已允许一次' : outcome === 'rejected' ? '❌ 已拒绝' : '⌛ 已取消'}${note ? `（${note}）` : ''}`);
  }
  return lines.join('\n');
}

/**
 * Read the raw arguments of the tool call behind an approval request from the
 * Session log. Returns undefined when the event is not found or has no args.
 */
export async function readToolArguments(session, callId) {
  if (callId === undefined || typeof session?.readEvents !== 'function') return undefined;
  try {
    const events = await session.readEvents();
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event?.type === 'tool/call' && String(event.data?.callId) === String(callId)) {
        const raw = event.data?.arguments;
        if (typeof raw === 'string' && raw !== '') {
          return raw.length > 500 ? `${raw.slice(0, 500)}…` : raw;
        }
        return undefined;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}
