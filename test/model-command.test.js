import test from 'node:test';
import assert from 'node:assert/strict';

import {
  findModelEntries,
  flattenModelCatalog,
  formatModelCatalog,
  parseModelCommand,
} from '../lib/model-command.js';

const catalog = {
  default: { provider: 'deepseek-official', model: 'deepseek-flash' },
  routableProviders: ['newapi', 'local'],
  groups: [
    {
      id: 'newapi',
      name: 'New API',
      models: [
        { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'MiniMax-M2.7', name: 'MiniMax-M2.7' },
      ],
    },
    {
      id: 'local',
      name: 'Local',
      models: [{ id: 'qwen4-35b-a3b-compact', name: 'qwen4-35b-a3b-compact' }],
    },
  ],
  failures: [],
};

test('parses a bare /model as a list request', () => {
  assert.deepEqual(parseModelCommand('/model'), { kind: 'list' });
  assert.deepEqual(parseModelCommand('  /model   '), { kind: 'list' });
  assert.deepEqual(parseModelCommand('/model list'), { kind: 'list' });
  assert.deepEqual(parseModelCommand('/model@my_bot'), { kind: 'list' });
});

test('parses default and reset aliases case-insensitively', () => {
  assert.deepEqual(parseModelCommand('/model default'), { kind: 'default' });
  assert.deepEqual(parseModelCommand('/model@my_bot Reset'), { kind: 'default' });
});

test('parses a one-based catalog index', () => {
  assert.deepEqual(parseModelCommand('/model 3'), { kind: 'index', index: 3 });
  assert.equal(parseModelCommand('/model 0').kind, 'usage');
  assert.equal(parseModelCommand('/model -1').kind, 'name');
});

test('parses an optional reasoning effort after an index or route', () => {
  assert.deepEqual(parseModelCommand('/model 3 high'), { kind: 'index', index: 3, effort: 'high' });
  assert.deepEqual(parseModelCommand('/model newapi/DeepSeek-V4.1-Flash low'), {
    kind: 'route',
    provider: 'newapi',
    model: 'DeepSeek-V4.1-Flash',
    effort: 'low',
  });
  assert.equal(parseModelCommand('/model 3 high extra').kind, 'usage');
  assert.equal(parseModelCommand('/model newapi/DeepSeek-V4.1-Flash high extra').kind, 'usage');
});

test('parses an explicit provider/model route', () => {
  assert.deepEqual(parseModelCommand('/model newapi/DeepSeek-V4.1-Flash'), {
    kind: 'route',
    provider: 'newapi',
    model: 'DeepSeek-V4.1-Flash',
  });
  assert.equal(parseModelCommand('/model newapi/').kind, 'usage');
  assert.equal(parseModelCommand('/model /DeepSeek-V4.1-Flash').kind, 'usage');
});

test('treats a bare token as a model name to resolve against the catalog', () => {
  assert.deepEqual(parseModelCommand('/model DeepSeek-V4.1-Flash'), {
    kind: 'name',
    name: 'DeepSeek-V4.1-Flash',
  });
});

test('flattens groups in the display order used by /model <n>', () => {
  const entries = flattenModelCatalog(catalog);
  assert.deepEqual(entries.map((entry) => `${entry.provider}/${entry.model.id}`), [
    'newapi/DeepSeek-V4.1-Flash',
    'newapi/MiniMax-M2.7',
    'local/qwen4-35b-a3b-compact',
  ]);
  assert.equal(entries[0].providerName, 'New API');
});

test('flattening tolerates a missing or malformed catalog', () => {
  assert.deepEqual(flattenModelCatalog(undefined), []);
  assert.deepEqual(flattenModelCatalog({ groups: [{ id: 'x' }] }), []);
});

test('formats the catalog with numbering, the current marker, and the default', () => {
  const text = formatModelCatalog(catalog, { provider: 'newapi', model: 'MiniMax-M2.7' });
  assert.match(text, /当前模型：newapi\/MiniMax-M2\.7/);
  assert.match(text, /1\) newapi\/DeepSeek-V4\.1-Flash（DeepSeek V4\.1 Flash）/);
  assert.match(text, /2\) newapi\/MiniMax-M2\.7  ← 当前/);
  assert.match(text, /3\) local\/qwen4-35b-a3b-compact/);
  assert.match(text, /默认（新会话）：deepseek-official\/deepseek-flash/);
  assert.match(text, /\/model default/);
});

test('formats provider failures instead of hiding them', () => {
  const text = formatModelCatalog({
    ...catalog,
    groups: [],
    failures: [{ id: 'minimax-cn', name: 'MiniMax', message: 'missing API key' }],
  });
  assert.match(text, /没有查到可用模型/);
  assert.match(text, /minimax-cn：missing API key/);
});

test('resolves a bare model name by id or display name', () => {
  const entries = flattenModelCatalog(catalog);
  assert.equal(findModelEntries(entries, 'minimax-m2.7').length, 1);
  assert.equal(findModelEntries(entries, 'DeepSeek V4.1 Flash').length, 1);
  assert.equal(findModelEntries(entries, 'qwen4-35b-a3b-compact')[0].provider, 'local');
  assert.equal(findModelEntries(entries, 'nope').length, 0);
});

test('reports ambiguity when two providers offer the same model', () => {
  const entries = [
    { provider: 'a', providerName: 'A', model: { id: 'shared', name: 'shared' } },
    { provider: 'b', providerName: 'B', model: { id: 'shared', name: 'shared' } },
  ];
  assert.equal(findModelEntries(entries, 'shared').length, 2);
});
