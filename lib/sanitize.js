/**
 * Unicode sanitization for text sent to model providers.
 *
 * Some provider JSON parsers reject lone UTF-16 surrogates (for example a high
 * surrogate left behind when a tool truncates a long line in the middle of an
 * emoji). Replace lone surrogates with U+FFFD while preserving valid pairs.
 *
 * @module dsh-channel-telegram/sanitize
 */

/** Replace lone UTF-16 surrogates with U+FFFD; valid pairs are preserved. */
export function cleanLoneSurrogates(text) {
  if (typeof text !== 'string' || text === '') return text;
  let needsRepair = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      needsRepair = true;
      break;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      needsRepair = true;
      break;
    }
  }
  if (!needsRepair) return text;
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += text[i];
    }
  }
  return out;
}

/** Sanitize text blocks in one tool-result content array. */
export function sanitizeContentBlocks(blocks) {
  if (!Array.isArray(blocks)) return blocks;
  let changed = false;
  const next = blocks.map((block) => {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const text = cleanLoneSurrogates(block.text);
      if (text !== block.text) {
        changed = true;
        return { ...block, text };
      }
    }
    return block;
  });
  return changed ? next : blocks;
}

/** Recursively sanitize string values in a JSON value, preserving identity when clean. */
export function sanitizeJsonValue(value) {
  if (typeof value === 'string') return cleanLoneSurrogates(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const clean = sanitizeJsonValue(item);
      if (clean !== item) changed = true;
      return clean;
    });
    return changed ? next : value;
  }
  if (value !== null && typeof value === 'object') {
    let changed = false;
    const next = {};
    for (const [key, item] of Object.entries(value)) {
      const clean = sanitizeJsonValue(item);
      if (clean !== item) changed = true;
      next[key] = clean;
    }
    return changed ? next : value;
  }
  return value;
}

/**
 * Install an agent-scoped `tools/post-execute` policy that repairs lone
 * surrogates before a tool result is committed to the Session log.
 * @returns true when the agent context supports event registration.
 */
export function installPostExecuteSanitizer(agentCtx) {
  if (typeof agentCtx?.on !== 'function') return false;
  agentCtx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    if (decision?.kind !== 'accept') return decision;
    if (Object.hasOwn(decision, 'value')) {
      const value = sanitizeJsonValue(decision.value);
      return value === decision.value ? decision : { ...decision, value };
    }
    const content = decision.content ?? result?.content;
    if (!Array.isArray(content)) return decision;
    const sanitized = sanitizeContentBlocks(content);
    return sanitized === content ? decision : { ...decision, content: sanitized };
  }, { prepend: true });
  return true;
}
