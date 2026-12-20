import test from 'node:test';
import assert from 'node:assert/strict';

import { Config } from '../lib/index.js';

/** Config is a Standard Schema; `validate` is the surface Cordis calls. */
const validate = (value) => Config['~standard'].validate(value);

/** Every accepted config needs a token and an existing working directory. */
const base = { botToken: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ', cwd: '/tmp' };

test('rejects a missing botToken', () => {
  const result = validate({});
  assert.ok(Array.isArray(result.issues));
  assert.ok(result.issues.some((issue) => issue.path[0] === 'botToken'));
});

test('rejects a non-object config', () => {
  for (const value of [null, 'token', 42, ['token']]) {
    const result = validate(value);
    assert.ok(Array.isArray(result.issues), `expected issues for ${JSON.stringify(value)}`);
  }
});

test('rejects allowlists that are not string arrays', () => {
  const result = validate({ ...base, allowedChatIds: [8637406466] });
  assert.ok(Array.isArray(result.issues));
  assert.deepEqual(result.issues[0].path, ['allowedChatIds']);
});

test('rejects an unusable poll timeout', () => {
  const result = validate({ ...base, pollTimeoutSeconds: 0 });
  assert.ok(Array.isArray(result.issues));
  assert.deepEqual(result.issues[0].path, ['pollTimeoutSeconds']);
});

test('fills every default and freezes the result', () => {
  const result = validate(base);
  assert.equal(result.value.apiBase, 'https://api.telegram.org');
  assert.deepEqual(result.value.allowedChatIds, []);
  assert.deepEqual(result.value.allowedUserIds, []);
  assert.equal(result.value.allowAllChats, false);
  assert.equal(result.value.provider, '');
  assert.equal(result.value.model, '');
  assert.equal(result.value.reasoningEffort, '');
  assert.equal(result.value.cwd, '/tmp');
  assert.equal(result.value.pollTimeoutSeconds, 30);
  assert.equal(result.value.maxMessageChars, 4000);
  assert.ok(Object.isFrozen(result.value));
});

test('requires cwd instead of falling back to the host process directory', () => {
  const result = validate({ botToken: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ' });
  assert.ok(Array.isArray(result.issues));
  assert.deepEqual(result.issues.map((issue) => issue.path), [['cwd']]);
});

test('leaves the model unset so the profile default applies', () => {
  const result = validate(base);
  assert.equal(result.value.provider, '');
  assert.equal(result.value.model, '');
});

test('defaults and validates previewGateMs and botTokenEnv', () => {
  const result = validate(base);
  assert.equal(result.value.previewGateMs, 1000);
  assert.equal(result.value.botTokenEnv, '');
  assert.equal(result.value.mediaGroupDelayMs, 1500);
  assert.equal(result.value.approvalTimeoutMs, 300000);
  assert.equal(result.value.queueNotice, true);
  assert.equal(result.value.reactions, true);
  assert.equal(result.value.maxConcurrentTurns, 0);
  const bad = validate({ ...base, previewGateMs: -1 });
  assert.ok(Array.isArray(bad.issues));
  assert.deepEqual(bad.issues[0].path, ['previewGateMs']);
  const envOnly = validate({ botTokenEnv: 'TG_TOKEN', cwd: '/tmp' });
  assert.equal(envOnly.value.botToken, '');
  assert.equal(envOnly.value.botTokenEnv, 'TG_TOKEN');
});

test('keeps explicit values and copies caller arrays', () => {
  const allowedChatIds = ['8637406466'];
  const result = validate({
    ...base,
    allowedChatIds,
    provider: 'newapi',
    model: 'DeepSeek-V4.1-Flash',
    pollTimeoutSeconds: 20,
  });
  assert.deepEqual(result.value.allowedChatIds, ['8637406466']);
  assert.notEqual(result.value.allowedChatIds, allowedChatIds);
  assert.equal(result.value.provider, 'newapi');
  assert.equal(result.value.model, 'DeepSeek-V4.1-Flash');
  assert.equal(result.value.pollTimeoutSeconds, 20);
});

test('rejects a half-configured model override', () => {
  const providerOnly = validate({ ...base, provider: 'newapi' });
  assert.ok(Array.isArray(providerOnly.issues));
  assert.deepEqual(providerOnly.issues[0].path, ['provider']);

  const modelOnly = validate({ ...base, model: 'DeepSeek-V4.1-Flash' });
  assert.ok(Array.isArray(modelOnly.issues));
  assert.deepEqual(modelOnly.issues[0].path, ['provider']);
});

test('rejects reasoningEffort without an explicit model', () => {
  const result = validate({ ...base, reasoningEffort: 'high' });
  assert.ok(Array.isArray(result.issues));
  assert.deepEqual(result.issues[0].path, ['reasoningEffort']);
});

test('treats a non-true allowAllChats as false', () => {
  const result = validate({ ...base, allowAllChats: 'yes' });
  assert.ok(Array.isArray(result.issues));
  assert.deepEqual(result.issues[0].path, ['allowAllChats']);
});

test('defaults the turn timeout to ten minutes', () => {
  const result = validate(base);
  assert.equal(result.value.turnTimeoutMs, 600000);
});

test('accepts 0 to disable the turn timeout and rejects invalid values', () => {
  assert.equal(validate({ ...base, turnTimeoutMs: 0 }).value.turnTimeoutMs, 0);
  for (const value of [-1, 1.5, '60']) {
    const result = validate({ ...base, turnTimeoutMs: value });
    assert.ok(Array.isArray(result.issues), `expected issues for ${String(value)}`);
    assert.deepEqual(result.issues[0].path, ['turnTimeoutMs']);
  }
});

test('defaults the request timeout to fifteen seconds', () => {
  const { value } = validate(base);
  assert.equal(value.requestTimeoutMs, 15000);
});

test('rejects unusable request timeouts', () => {
  for (const requestTimeoutMs of [100, Infinity, NaN, '15000']) {
    const result = validate({ ...base, requestTimeoutMs });
    assert.ok(result.issues.some((issue) => issue.path[0] === 'requestTimeoutMs'));
  }
});

test('defaults the stale-update window to ten minutes', () => {
  const { value } = validate(base);
  assert.equal(value.maxUpdateAgeSeconds, 600);
});

test('accepts disabled startup filtering and rejects invalid windows', () => {
  assert.equal(validate({ ...base, maxUpdateAgeSeconds: 0 }).value.maxUpdateAgeSeconds, 0);
  for (const maxUpdateAgeSeconds of [-1, Infinity, NaN, '600']) {
    const result = validate({ ...base, maxUpdateAgeSeconds });
    assert.ok(result.issues.some((issue) => issue.path[0] === 'maxUpdateAgeSeconds'));
  }
});

test('defaults agentPreset to the profile default', () => {
  const { value } = validate(base);
  assert.equal(value.agentPreset, '');
});

test('accepts an explicit agentPreset and rejects non-strings', () => {
  assert.equal(validate({ ...base, agentPreset: 'telegram-slim' }).value.agentPreset, 'telegram-slim');
  const result = validate({ ...base, agentPreset: 42 });
  assert.ok(result.issues.some((issue) => issue.path[0] === 'agentPreset'));
});

test('defaults progress reporting to eight seconds with four-second edits', () => {
  const { value } = validate(base);
  assert.equal(value.progressAfterMs, 8000);
  assert.equal(value.progressThrottleMs, 4000);
});

test('validates progress reporting and allows disabling it', () => {
  assert.equal(validate({ ...base, progressAfterMs: 0 }).value.progressAfterMs, 0);
  for (const progressAfterMs of [-1, Infinity, NaN, '8000']) {
    const result = validate({ ...base, progressAfterMs });
    assert.ok(result.issues.some((issue) => issue.path[0] === 'progressAfterMs'));
  }
  for (const progressThrottleMs of [999, Infinity, NaN, '4000']) {
    const result = validate({ ...base, progressThrottleMs });
    assert.ok(result.issues.some((issue) => issue.path[0] === 'progressThrottleMs'));
  }
});

test('defaults the stream preview to off with three-second edits', () => {
  const { value } = validate(base);
  assert.equal(value.streamPreview, false);
  assert.equal(value.streamThrottleMs, 3000);
});

test('validates stream preview settings', () => {
  assert.equal(validate({ ...base, streamPreview: true }).value.streamPreview, true);
  assert.equal(validate({ ...base, streamPreview: 'yes' }).issues.some((issue) => issue.path[0] === 'streamPreview'), true);
  assert.equal(validate({ ...base, streamThrottleMs: 1500 }).value.streamThrottleMs, 1500);
  for (const streamThrottleMs of [999, Infinity, NaN, '3000']) {
    const result = validate({ ...base, streamThrottleMs });
    assert.ok(result.issues.some((issue) => issue.path[0] === 'streamThrottleMs'));
  }
});
