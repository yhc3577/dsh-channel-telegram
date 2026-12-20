/**
 * Resolve and mount the channel's agent preset without importing Cordis or DSH
 * modules. The registry contract is structural and supplied by the caller.
 *
 * @module dsh-channel-telegram/preset
 */

const errorText = (error) => (error instanceof Error ? error.message : String(error));

function presetError(presetId, reason, cause) {
  const detail = reason === undefined || reason === '' ? '请检查 profile 配置' : errorText(reason);
  const error = new Error(
    `channel-telegram: agentPreset ${presetId} 无法解析或激活失败：${detail}`,
    cause === undefined ? undefined : { cause },
  );
  error.code = 'ERR_CHANNEL_TELEGRAM_AGENT_PRESET';
  return error;
}

/**
 * Resolve one composition for agents.create/resume.
 *
 * An empty preset id preserves the channel's original best-effort behavior.
 * An explicitly configured id is a correctness contract: missing services,
 * unknown ids, activation diagnostics, and mount failures must never silently
 * fall back to the full profile preset.
 */
export async function resolveComposition(presets, presetId, hooks = {}) {
  const configured = presetId !== '';
  // Even without a preset to mount, the channel's own setup/guard hooks must
  // run (e.g. registering telegram_send_file and guarding ask_user_question).
  const fallback = () => ({
    setup: async (agentCtx) => {
      hooks.setup?.(agentCtx);
      hooks.guard?.(agentCtx);
    },
  });
  if (presets === undefined) {
    if (configured) throw presetError(presetId, 'agentPresets 服务不可用');
    hooks.debug?.('agentPresets 服务不可用，跳过 preset 挂载（工具集会残缺）');
    return fallback();
  }

  let resolved;
  try {
    resolved = await presets.resolve(configured ? presetId : undefined);
  } catch (error) {
    if (configured) throw presetError(presetId, error, error);
    hooks.debug?.(`agentPresets.resolve 失败，跳过挂载：${errorText(error)}`);
    return fallback();
  }

  const id = typeof resolved === 'string' ? resolved : resolved?.id;
  const diagnostic = typeof resolved === 'object' && resolved !== null
    ? resolved.broken ?? resolved.failure
    : undefined;
  if (configured && (typeof id !== 'string' || id === '')) {
    throw presetError(presetId, diagnostic ?? 'preset 服务未返回 id');
  }
  if (configured && diagnostic !== undefined) throw presetError(presetId, diagnostic);
  if (typeof id !== 'string' || id === '') {
    hooks.debug?.('agentPresets.resolve 未返回 preset id，跳过挂载');
    return fallback();
  }

  hooks.debug?.(`挂载 agent preset: ${id}`);
  return {
    agentPreset: id,
    setup: async (agentCtx) => {
      try {
        await presets.mount(agentCtx, id);
      } catch (error) {
        if (configured) throw presetError(id, error, error);
        throw error;
      }
      hooks.setup?.(agentCtx);
      hooks.guard?.(agentCtx);
    },
  };
}
