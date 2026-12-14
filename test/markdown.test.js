import test from 'node:test';
import assert from 'node:assert/strict';

import { formatTelegramMessages } from '../lib/markdown.js';

test('renders headings, bold, code, and lists without raw markdown markers', () => {
  const [message] = formatTelegramMessages([
    '### 选股结果',
    '',
    '按**下一交易日**准备，文件为 `buy_prices.json`。',
    '',
    '- 第一项',
    '- [x] 已完成',
    '- [ ] 待处理',
    '1. 编号项',
  ].join('\n'), 4000);
  assert.match(message.text, /<b>▎选股结果<\/b>/);
  assert.match(message.text, /<b>下一交易日<\/b>/);
  assert.match(message.text, /<code>buy_prices\.json<\/code>/);
  assert.match(message.text, /• 第一项/);
  assert.match(message.text, /☑ 已完成/);
  assert.match(message.text, /☐ 待处理/);
  assert.match(message.text, /1\. 编号项/);
  assert.ok(!message.text.includes('**'));
  assert.ok(!message.text.includes('###'));
});

test('turns wide markdown tables into mobile-friendly cards', () => {
  const [message] = formatTelegramMessages([
    '| 标的 | 评级 / 评分 | 最新价 | 当日涨跌 | 模拟配置 |',
    '|---|---:|---:|---:|---:|',
    '| 豪能股份 603809 | S / 100 | 9.09 | +6.94% | ¥10,000 |',
    '| 新澳股份 603889 | S / 97 | 7.47 | +4.04% | ¥10,000 |',
  ].join('\n'), 4000);
  assert.match(message.text, /▪️ <b>豪能股份 603809<\/b>/);
  assert.match(message.text, /评级 \/ 评分：S \/ 100/);
  assert.match(message.text, /最新价：9\.09/);
  assert.match(message.text, /▪️ <b>新澳股份 603889<\/b>/);
  assert.ok(!message.text.includes('|---'));
  assert.ok(!message.text.includes('<table'));
});

test('renders safe external links and keeps local paths as code', () => {
  const [message] = formatTelegramMessages([
    '[HTML 报告](https://example.com/report?a=1&b=2)',
    '[买入价清单](</home/yhc/workspace/每日股票/buy prices.json>)',
  ].join('\n\n'), 4000);
  assert.match(message.text, /<a href="https:\/\/example\.com\/report\?a=1&amp;b=2">HTML 报告<\/a>/);
  assert.ok(!message.text.includes('href="/home'));
  assert.match(message.text, /<code>\/home\/yhc\/workspace\/每日股票\/buy prices\.json<\/code>/);
});

test('escapes raw HTML and fenced code instead of injecting tags', () => {
  const [message] = formatTelegramMessages([
    '<b>不可信 HTML</b> 5 < 6 & 7 > 2',
    '',
    '```js',
    'if (a < b && c > d) alert("x");',
    '```',
  ].join('\n'), 4000);
  assert.match(message.text, /&lt;b&gt;不可信 HTML&lt;\/b&gt;/);
  assert.match(message.text, /5 &lt; 6 &amp; 7 &gt; 2/);
  assert.match(message.text, /<pre>if \(a &lt; b &amp;&amp; c &gt; d\) alert\("x"\);<\/pre>/);
  assert.ok(!message.text.includes('<script'));
});

test('supports italic, strikethrough, and code inside bold', () => {
  const [message] = formatTelegramMessages('*斜体* ~~旧值~~ **`npm test`**', 4000);
  assert.match(message.text, /<i>斜体<\/i>/);
  assert.match(message.text, /<s>旧值<\/s>/);
  assert.match(message.text, /<b><code>npm test<\/code><\/b>/);
});

test('splits long formatted blocks by visible text without leaking markdown', () => {
  const input = `**重要结果**${'，很长的说明'.repeat(60)}`;
  const messages = formatTelegramMessages(input, 120);
  assert.ok(messages.length > 1);
  for (const message of messages) {
    assert.ok(message.text.length <= 120);
    assert.ok(!message.text.includes('**'));
    assert.ok(!message.text.includes('&lt;'));
  }
  assert.ok(messages[0].plain.startsWith('重要结果'));
});

test('splits long code into independently valid pre blocks', () => {
  const code = Array.from({ length: 30 }, (_, index) => `const value${index} = "<${index}&>";`).join('\n');
  const messages = formatTelegramMessages(`\`\`\`js\n${code}\n\`\`\``, 140);
  assert.ok(messages.length > 1);
  for (const message of messages) {
    assert.ok(message.text.length <= 140);
    assert.match(message.text, /^<pre>/);
    assert.match(message.text, /<\/pre>$/);
    assert.equal(message.text.includes('<pre><pre>'), false);
  }
  assert.ok(messages.some((message) => message.text.includes('value0')));
  assert.ok(messages.some((message) => message.text.includes('value29')));
});

test('keeps every short message within the configured HTML budget', () => {
  const input = Array.from({ length: 20 }, (_, index) => `### 第 ${index} 节\n\n**结果 ${index}** 与 \`code-${index}\``).join('\n\n');
  const messages = formatTelegramMessages(input, 160);
  assert.ok(messages.length > 1);
  assert.ok(messages.every((message) => message.text.length <= 160));
  assert.ok(messages.every((message) => !message.text.includes('**') && !message.text.includes('###')));
});
