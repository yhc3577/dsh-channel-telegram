import test from 'node:test';
import assert from 'node:assert/strict';

import { approvalPromptText, readToolArguments } from '../lib/approval-utils.js';

test('renders waiting and settled approval prompts with timeout text', () => {
  const req = { toolName: 'bash', callId: 'c1', reason: 'why' };
  const waiting = approvalPromptText(req, '{"command":"ls"}', undefined, undefined, 120000);
  assert.match(waiting, /工具 bash/);
  assert.match(waiting, /参数：/);
  assert.match(waiting, /120 秒/);
  assert.match(approvalPromptText(req, undefined, 'allowed-once', undefined, 0), /已允许一次/);
  assert.match(approvalPromptText(req, undefined, 'rejected', '超时自动拒绝', 0), /已拒绝.*超时自动拒绝/);
  assert.match(approvalPromptText(req, undefined, 'cancelled', undefined, 0), /已取消/);
});

test('reads tool arguments from the latest matching tool/call event', async () => {
  const session = {
    readEvents: async () => [
      { type: 'tool/call', data: { callId: 'c1', arguments: 'old' } },
      { type: 'tool/call', data: { callId: 'c2', arguments: 'x'.repeat(600) } },
    ],
  };
  assert.equal(await readToolArguments(session, 'c1'), 'old');
  const long = await readToolArguments(session, 'c2');
  assert.equal(long.length, 501);
  assert.equal(await readToolArguments(session, 'nope'), undefined);
  assert.equal(await readToolArguments({}, 'c1'), undefined);
  assert.equal(await readToolArguments({ readEvents: async () => { throw new Error('x'); } }, 'c1'), undefined);
});
