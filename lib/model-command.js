/**
 * `/model` command surface for dsh-channel-telegram.
 *
 * Parsing and presentation live here so the transport file only has to talk to
 * Telegram and the Session controller. Everything in this module is pure: no
 * I/O, no harness services, no dependencies.
 *
 * @module dsh-channel-telegram/model-command
 */

/** Aliases that mean "go back to the profile default selection". */
const DEFAULT_WORDS = new Set(['default', 'reset']);
/** Aliases that mean "show the catalog". */
const LIST_WORDS = new Set(['list', 'ls']);

/**
 * Parse the argument text of one `/model` command.
 *
 * Accepted forms:
 * - `/model` or `/model list` → `{ kind: 'list' }`
 * - `/model default` / `/model reset` → `{ kind: 'default' }`
 * - `/model 3` → `{ kind: 'index', index: 3 }`
 * - `/model 3 high` → `{ kind: 'index', index: 3, effort: 'high' }`
 * - `/model newapi/DeepSeek-V4.1-Flash` → `{ kind: 'route', provider, model }`
 * - `/model newapi/DeepSeek-V4.1-Flash high` → route plus effort
 * - `/model DeepSeek-V4.1-Flash` → `{ kind: 'name', name }`
 *
 * @param text - full Telegram message, e.g. `/model@my_bot 3`.
 * @returns the parsed action; `usage` carries a user-facing reason.
 */
export function parseModelCommand(text) {
  const raw = String(text).trim().replace(/^\/model(@[^\s]+)?/i, '').trim();
  if (raw === '' || LIST_WORDS.has(raw.toLowerCase())) return { kind: 'list' };
  if (DEFAULT_WORDS.has(raw.toLowerCase())) return { kind: 'default' };
  const parts = raw.split(/\s+/);
  if (/^\d+$/.test(parts[0])) {
    const index = Number(parts[0]);
    if (index < 1) return { kind: 'usage', reason: '序号从 1 开始。' };
    if (parts.length > 2) {
      return { kind: 'usage', reason: '用法：/model <序号> [推理等级]，例如 /model 3 high。' };
    }
    return { kind: 'index', index, ...(parts[1] === undefined ? {} : { effort: parts[1] }) };
  }
  const slash = parts[0].indexOf('/');
  if (slash >= 0) {
    const provider = parts[0].slice(0, slash).trim();
    const model = parts[0].slice(slash + 1).trim();
    if (provider === '' || model === '') {
      return { kind: 'usage', reason: '直接指定要写成 provider/model，例如 newapi/DeepSeek-V4.1-Flash。' };
    }
    if (parts.length > 2) {
      return { kind: 'usage', reason: '用法：/model provider/model [推理等级]，例如 /model newapi/DeepSeek-V4.1-Flash high。' };
    }
    return { kind: 'route', provider, model, ...(parts[1] === undefined ? {} : { effort: parts[1] }) };
  }
  return { kind: 'name', name: raw };
}

/**
 * Flatten the controller catalog into the exact order shown to the user, so
 * `/model 3` always means the third line of the preceding list.
 *
 * @param catalog - `{ groups, default, failures }` from `modelCatalog()`.
 * @returns entries in display order, each with its provider and model record.
 */
export function flattenModelCatalog(catalog) {
  const entries = [];
  for (const group of catalog?.groups ?? []) {
    for (const model of group?.models ?? []) {
      entries.push({
        provider: group.id,
        providerName: group.name ?? group.id,
        model,
      });
    }
  }
  return entries;
}

/**
 * Render the catalog as one Telegram-safe text block.
 *
 * @param catalog - `{ groups, default, failures }` from `modelCatalog()`.
 * @param current - provider/model the chat is using now, when known.
 * @returns the message body; callers split it on Telegram's size limit.
 */
export function formatModelCatalog(catalog, current) {
  const entries = flattenModelCatalog(catalog);
  const lines = [];
  if (current?.provider && current?.model) {
    lines.push(`当前模型：${current.provider}/${current.model}`, '');
  }
  if (entries.length === 0) {
    lines.push('没有查到可用模型。请检查 profile 里 provider 的配置和凭据。');
  } else {
    lines.push(`可用模型（共 ${entries.length} 个，发 /model <序号> 切换）：`);
    entries.forEach((entry, index) => {
      const { id, name } = entry.model;
      const displayName = name && name !== id ? `（${name}）` : '';
      const marker = current?.provider === entry.provider && current?.model === id ? '  ← 当前' : '';
      lines.push(`${index + 1}) ${entry.provider}/${id}${displayName}${marker}`);
    });
  }
  const fallback = catalog?.default;
  if (fallback?.provider && fallback?.model) {
    lines.push('', `默认（新会话）：${fallback.provider}/${fallback.model}`);
  }
  const failures = catalog?.failures ?? [];
  if (failures.length > 0) {
    lines.push('', '这些 provider 查不到模型：');
    for (const failure of failures) lines.push(`- ${failure.id}：${failure.message}`);
  }
  lines.push(
    '',
    '/model default 选回 profile 当前的默认模型；/model provider/model [推理等级] 直接指定。',
  );
  return lines.join('\n');
}

/**
 * Find catalog entries whose model id or display name matches a bare name.
 *
 * @param entries - flattened catalog entries.
 * @param name - user-supplied model id or display name.
 * @returns every match; more than one means the caller must ask for a provider.
 */
export function findModelEntries(entries, name) {
  const needle = String(name).trim().toLowerCase();
  return entries.filter((entry) => (
    String(entry.model?.id ?? '').toLowerCase() === needle
    || String(entry.model?.name ?? '').toLowerCase() === needle
  ));
}

/**
 * Pick the reasoning effort for a model switch: explicit wins, else keep the
 * current effort when the target model supports it, else the catalog default.
 */
export function effortForModel(model, currentEffort, explicitEffort) {
  if (explicitEffort !== undefined) return explicitEffort;
  const efforts = Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : [];
  if (currentEffort !== undefined && efforts.some((effort) => effort.id === currentEffort)) return currentEffort;
  return model?.reasoning?.defaultEffort;
}
