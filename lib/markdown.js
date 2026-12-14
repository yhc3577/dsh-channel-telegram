/**
 * Small, dependency-free Markdown renderer for Telegram's HTML parse mode.
 * It intentionally supports only the constructs commonly emitted in channel
 * answers; all source HTML is escaped rather than passed through.
 *
 * @module dsh-channel-telegram/markdown
 */

const INLINE_RE = /`([^`\n]+)`|!\[([^\]\n]*)\]\((<[^>\n]+>|[^)\s]+)\)|\[([^\]\n]+)\]\((<[^>\n]+>|[^)\s]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*/g;
const PRE_HTML_LENGTH = '<pre>'.length + '</pre>'.length;

export const escapeTelegramHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

const escapeAttribute = (value) => escapeTelegramHtml(value)
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const inline = (value, mode = 'html', depth = 0) => {
  const input = String(value);
  if (depth > 6) return mode === 'html' ? escapeTelegramHtml(input) : input;
  let output = '';
  let cursor = 0;
  for (const match of input.matchAll(INLINE_RE)) {
    const index = match.index ?? 0;
    const before = input.slice(cursor, index);
    output += mode === 'html' ? escapeTelegramHtml(before) : before;
    const nested = (content) => inline(content, mode, depth + 1);
    if (match[1] !== undefined) {
      output += mode === 'html' ? `<code>${escapeTelegramHtml(match[1])}</code>` : match[1];
    } else if (match[2] !== undefined || match[4] !== undefined) {
      const image = match[2] !== undefined;
      const label = image ? match[2] : match[4];
      const rawDestination = image ? match[3] : match[5];
      const destination = rawDestination.startsWith('<') && rawDestination.endsWith('>')
        ? rawDestination.slice(1, -1)
        : rawDestination;
      const renderedLabel = nested(label);
      const prefix = image ? (mode === 'html' ? '🖼 ' : '[图片] ') : '';
      if (/^https?:\/\//i.test(destination)) {
        output += mode === 'html'
          ? `${prefix}<a href="${escapeAttribute(destination)}">${renderedLabel}</a>`
          : `${prefix}${renderedLabel} (${destination})`;
      } else {
        output += mode === 'html'
          ? `${prefix}${renderedLabel} (<code>${escapeTelegramHtml(destination)}</code>)`
          : `${prefix}${renderedLabel} (${destination})`;
      }
    } else if (match[6] !== undefined || match[7] !== undefined) {
      const content = match[6] ?? match[7];
      output += mode === 'html' ? `<b>${nested(content)}</b>` : nested(content);
    } else if (match[8] !== undefined) {
      output += mode === 'html' ? `<s>${nested(match[8])}</s>` : nested(match[8]);
    } else if (match[9] !== undefined) {
      output += mode === 'html' ? `<i>${nested(match[9])}</i>` : nested(match[9]);
    }
    cursor = index + match[0].length;
  }
  const rest = input.slice(cursor);
  output += mode === 'html' ? escapeTelegramHtml(rest) : rest;
  return output;
};

const isTableSeparator = (line) => /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
const isHorizontalRule = (line) => /^\s{0,3}(?:-{3,}|_{3,}|\*{3,})\s*$/.test(line);
const fenceMatch = (line) => /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
const listMatch = (line) => /^(\s*)(?:([-+*])\s+|(\d+)[.)]\s+)(.*)$/.exec(line);

const tableRow = (line) => {
  let value = line.trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|')) value = value.slice(0, -1);
  return value.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim());
};

const tableCard = (headers, cells, index) => {
  const title = cells[0] || `项目 ${index + 1}`;
  const htmlLines = [`▪️ <b>${inline(title)}</b>`];
  const plainLines = [`▪️ ${inline(title, 'plain')}`];
  for (let column = 1; column < headers.length; column += 1) {
    const value = cells[column] ?? '';
    if (value === '') continue;
    const header = headers[column] || `字段 ${column + 1}`;
    htmlLines.push(`${inline(header)}：${inline(value)}`);
    plainLines.push(`${inline(header, 'plain')}：${inline(value, 'plain')}`);
  }
  return { html: htmlLines.join('\n'), plain: plainLines.join('\n') };
};

const blockStart = (lines, index) => {
  const line = lines[index] ?? '';
  return fenceMatch(line) !== null
    || /^\s{0,3}#{1,6}\s+/.test(line)
    || listMatch(line) !== null
    || /^\s*>/.test(line)
    || isHorizontalRule(line)
    || (line.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1]));
};

/** Parse source into independently renderable blocks before applying a limit. */
function parseBlocks(markdown) {
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === '') {
      index += 1;
      continue;
    }

    const fence = fenceMatch(line);
    if (fence !== null) {
      const marker = fence[1][0];
      const size = fence[1].length;
      const codeLines = [];
      index += 1;
      while (index < lines.length && !new RegExp(`^\\s*\\${marker}{${size},}\\s*$`).test(lines[index])) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      const code = codeLines.join('\n');
      blocks.push({ html: `<pre>${escapeTelegramHtml(code)}</pre>`, plain: code, code });
      continue;
    }

    if (line.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
      const headers = tableRow(line);
      if (headers.length >= 2) {
        index += 2;
        let row = 0;
        while (index < lines.length && lines[index].trim() !== '' && lines[index].includes('|')) {
          const cells = tableRow(lines[index]);
          blocks.push(tableCard(headers, cells, row));
          row += 1;
          index += 1;
        }
        continue;
      }
    }

    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    if (heading !== null) {
      blocks.push({
        html: `<b>▎${inline(heading[1])}</b>`,
        plain: `▎${inline(heading[1], 'plain')}`,
      });
      index += 1;
      continue;
    }

    if (isHorizontalRule(line)) {
      blocks.push({ html: '──────────', plain: '──────────' });
      index += 1;
      continue;
    }

    if (listMatch(line) !== null) {
      const htmlLines = [];
      const plainLines = [];
      while (index < lines.length) {
        const item = listMatch(lines[index]);
        if (item === null) break;
        let content = item[4];
        let prefix = item[3] !== undefined ? `${item[3]}. ` : '• ';
        if (item[2] !== undefined) {
          const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
          if (task !== null) {
            prefix = task[1].toLowerCase() === 'x' ? '☑ ' : '☐ ';
            content = task[2];
          }
        }
        htmlLines.push(`${prefix}${inline(content)}`);
        plainLines.push(`${prefix}${inline(content, 'plain')}`);
        index += 1;
      }
      blocks.push({ html: htmlLines.join('\n'), plain: plainLines.join('\n') });
      continue;
    }

    if (/^\s*>/.test(line)) {
      const htmlLines = [];
      const plainLines = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        const content = lines[index].replace(/^\s*>\s?/, '');
        htmlLines.push(inline(content));
        plainLines.push(inline(content, 'plain'));
        index += 1;
      }
      blocks.push({ html: `<blockquote>${htmlLines.join('\n')}</blockquote>`, plain: plainLines.join('\n') });
      continue;
    }

    const htmlLines = [];
    const plainLines = [];
    while (index < lines.length && lines[index].trim() !== '') {
      if (htmlLines.length > 0 && blockStart(lines, index)) break;
      htmlLines.push(inline(lines[index]));
      plainLines.push(inline(lines[index], 'plain'));
      index += 1;
    }
    blocks.push({ html: htmlLines.join('\n'), plain: plainLines.join('\n') });
  }
  return blocks;
}

/** Split plain text using escaped HTML length, preferring line boundaries. */
function splitPlainText(text, limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error('channel-telegram: 消息分片上限过小');
  if (escapeTelegramHtml(text).length <= limit) return [{ html: escapeTelegramHtml(text), plain: text }];
  const parts = [];
  let rest = text;
  while (escapeTelegramHtml(rest).length > limit) {
    let used = 0;
    let cut = 0;
    for (const character of rest) {
      const size = escapeTelegramHtml(character).length;
      if (used + size > limit) break;
      used += size;
      cut += character.length;
    }
    if (cut === 0) throw new Error('channel-telegram: 消息分片上限无法容纳一个字符');
    let end = cut;
    let next = cut;
    const newline = rest.lastIndexOf('\n', cut - 1);
    if (newline > 0) {
      end = newline;
      next = newline + 1;
    }
    const plain = rest.slice(0, end);
    parts.push({ html: escapeTelegramHtml(plain), plain });
    rest = rest.slice(next).replace(/^\n+/, '');
  }
  if (rest !== '' || parts.length === 0) parts.push({ html: escapeTelegramHtml(rest), plain: rest });
  return parts;
}

function fitBlock(block, limit) {
  if (block.html.length <= limit) return [block];
  if (block.code !== undefined) {
    return splitPlainText(block.code, limit - PRE_HTML_LENGTH).map((part) => ({
      html: `<pre>${part.html}</pre>`,
      plain: part.plain,
      code: part.plain,
    }));
  }
  // Oversized inline constructs are safer as readable plain chunks than as
  // potentially unbalanced HTML tags. Normal messages retain full formatting.
  return splitPlainText(block.plain, limit);
}

/**
 * Render Markdown into one or more independently valid Telegram HTML messages.
 * The conservative raw-HTML budget stays below Telegram's post-entity limit.
 *
 * @returns Array<{ text: string, plain: string }> HTML and a plain fallback.
 */
export function formatTelegramMessages(markdown, limit = 4000) {
  if (!Number.isInteger(limit) || limit < 32) {
    throw new Error('channel-telegram: maxMessageChars 必须是 >= 32 的整数');
  }
  const source = String(markdown ?? '');
  if (source.trim() === '') return [];
  const pieces = parseBlocks(source).flatMap((block) => fitBlock(block, limit));
  const messages = [];
  let current;
  for (const piece of pieces) {
    if (current === undefined) {
      current = { text: piece.html, plain: piece.plain };
      continue;
    }
    if (current.text.length + 2 + piece.html.length <= limit) {
      current.text += `\n\n${piece.html}`;
      current.plain += `\n\n${piece.plain}`;
    } else {
      messages.push(current);
      current = { text: piece.html, plain: piece.plain };
    }
  }
  if (current !== undefined) messages.push(current);
  return messages;
}
