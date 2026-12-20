import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cleanLoneSurrogates,
  installPostExecuteSanitizer,
  sanitizeContentBlocks,
  sanitizeJsonValue,
} from '../lib/sanitize.js';

test('cleanLoneSurrogates replaces lone surrogates and preserves valid pairs', () => {
  const emoji = '😀';
  assert.equal(cleanLoneSurrogates(`a${emoji}b`), `a${emoji}b`);
  assert.equal(cleanLoneSurrogates('a\uD83Cb'), 'a\uFFFDb');
  assert.equal(cleanLoneSurrogates('a\uDE00b'), 'a\uFFFDb');
  assert.equal(cleanLoneSurrogates('plain'), 'plain');
});

test('sanitizeContentBlocks and sanitizeJsonValue repair nested strings', () => {
  const blocks = [{ type: 'text', text: 'ok' }, { type: 'text', text: 'x\uD83C' }];
  const cleaned = sanitizeContentBlocks(blocks);
  assert.equal(cleaned[1].text, 'x\uFFFD');
  const cleanBlocks = [{ type: 'text', text: 'ok' }];
  assert.equal(sanitizeContentBlocks(cleanBlocks), cleanBlocks);
  const value = { a: 'x\uD83C', b: ['y', { c: '\uDE00' }] };
  const clean = sanitizeJsonValue(value);
  assert.equal(clean.a, 'x\uFFFD');
  assert.equal(clean.b[1].c, '\uFFFD');
  assert.equal(sanitizeJsonValue('plain'), 'plain');
  const same = { a: 'ok' };
  assert.equal(sanitizeJsonValue(same), same);
});

test('installPostExecuteSanitizer repairs accepted content and values', async () => {
  let listener;
  const agentCtx = {
    on: (name, fn, options) => {
      assert.equal(name, 'tools/post-execute');
      assert.equal(options.prepend, true);
      listener = fn;
      return () => {};
    },
  };
  assert.equal(installPostExecuteSanitizer(agentCtx), true);
  assert.equal(installPostExecuteSanitizer({}), false);

  const contentDecision = await listener({}, { content: [] }, async () => ({
    kind: 'accept',
    content: [{ type: 'text', text: 'bad\uD83C' }],
  }));
  assert.equal(contentDecision.content[0].text, 'bad\uFFFD');

  const valueDecision = await listener({}, { content: [] }, async () => ({
    kind: 'accept',
    value: { text: 'bad\uD83C' },
  }));
  assert.equal(valueDecision.value.text, 'bad\uFFFD');

  const cleanDecision = { kind: 'accept', content: [{ type: 'text', text: 'ok' }] };
  assert.equal(await listener({}, { content: [] }, async () => cleanDecision), cleanDecision);
  const blocked = { kind: 'block', feedback: [] };
  assert.equal(await listener({}, { content: [] }, async () => blocked), blocked);
});
