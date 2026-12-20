import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveComposition } from '../lib/preset.js';

const fakePresets = (resolved, resolveError) => {
  const calls = { resolve: [], mount: [], guard: [] };
  return {
    calls,
    service: {
      resolve: async (id) => {
        calls.resolve.push(id);
        if (resolveError !== undefined) throw resolveError;
        return resolved;
      },
      mount: async (agentCtx, id) => {
        calls.mount.push([agentCtx, id]);
        return { id };
      },
    },
  };
};

test('keeps setup/guard hooks without the preset service by default', async () => {
  const calls = [];
  const composition = await resolveComposition(undefined, '', {
    setup: (agentCtx) => calls.push(['setup', agentCtx]),
    guard: (agentCtx) => calls.push(['guard', agentCtx]),
  });
  assert.equal(composition.agentPreset, undefined);
  const agentCtx = {};
  await composition.setup(agentCtx);
  assert.deepEqual(calls, [['setup', agentCtx], ['guard', agentCtx]]);
});

test('rejects an explicit preset when the service is unavailable', async () => {
  await assert.rejects(resolveComposition(undefined, 'slim'), /agentPreset slim/);
});

test('mounts the profile default when no preset is configured', async () => {
  const { service, calls } = fakePresets({ id: 'default-preset' });
  const composition = await resolveComposition(service, '');
  assert.equal(composition.agentPreset, 'default-preset');
  assert.deepEqual(calls.resolve, [undefined]);
  const agentCtx = { id: 'agent-1' };
  await composition.setup(agentCtx);
  assert.deepEqual(calls.mount, [[agentCtx, 'default-preset']]);
});

test('mounts a configured preset and runs the guard', async () => {
  const { service, calls } = fakePresets({ id: 'slim' });
  const guarded = [];
  const composition = await resolveComposition(service, 'slim', { guard: (agentCtx) => guarded.push(agentCtx) });
  assert.deepEqual(calls.resolve, ['slim']);
  const agentCtx = { id: 'agent-2' };
  await composition.setup(agentCtx);
  assert.deepEqual(calls.mount, [[agentCtx, 'slim']]);
  assert.deepEqual(guarded, [agentCtx]);
});

test('uses the resolved id rather than the requested alias', async () => {
  const { service, calls } = fakePresets({ id: 'canonical' });
  const composition = await resolveComposition(service, 'alias');
  assert.equal(composition.agentPreset, 'canonical');
  await composition.setup({});
  assert.equal(calls.mount[0][1], 'canonical');
});

test('fails fast when a configured preset is missing or broken', async () => {
  await assert.rejects(resolveComposition(fakePresets({}).service, 'nope'), /agentPreset nope/);
  await assert.rejects(
    resolveComposition(fakePresets({ id: 'broken', broken: 'missing row' }).service, 'broken'),
    /agentPreset broken.*missing row/,
  );
  await assert.rejects(
    resolveComposition(fakePresets({ id: 'legacy', failure: 'old diagnostic' }).service, 'legacy'),
    /agentPreset legacy.*old diagnostic/,
  );
});

test('wraps configured resolution errors with the preset id and cause', async () => {
  const cause = new Error('Unknown agent preset: nope');
  const promise = resolveComposition(fakePresets(undefined, cause).service, 'nope');
  await assert.rejects(promise, (error) => {
    assert.match(error.message, /agentPreset nope/);
    assert.match(error.message, /Unknown agent preset/);
    assert.equal(error.cause, cause);
    assert.equal(error.code, 'ERR_CHANNEL_TELEGRAM_AGENT_PRESET');
    return true;
  });
});

test('stays best-effort when the default preset cannot resolve', async () => {
  const missing = await resolveComposition(fakePresets(null).service, '');
  assert.equal(missing.agentPreset, undefined);
  assert.equal(typeof missing.setup, 'function');
  const failed = await resolveComposition(fakePresets(undefined, new Error('missing default')).service, '');
  assert.equal(failed.agentPreset, undefined);
  assert.equal(typeof failed.setup, 'function');
});

test('retains support for a string preset identity', async () => {
  const composition = await resolveComposition(fakePresets('slim').service, 'slim');
  assert.equal(composition.agentPreset, 'slim');
});

test('does not hide an explicit mount failure behind the agent recovery path', async () => {
  const service = {
    resolve: async () => ({ id: 'slim' }),
    mount: async () => { throw new Error('mount exploded'); },
  };
  const composition = await resolveComposition(service, 'slim');
  await assert.rejects(composition.setup({}), (error) => {
    assert.match(error.message, /agentPreset slim/);
    assert.match(error.message, /mount exploded/);
    assert.equal(error.code, 'ERR_CHANNEL_TELEGRAM_AGENT_PRESET');
    return true;
  });
});
