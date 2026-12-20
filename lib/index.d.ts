import type { Context } from '@deepseek-ai/cordis';

export interface Config {
  botToken: string;
  apiBase?: string;
  allowedChatIds?: string[];
  allowedUserIds?: string[];
  allowAllChats?: boolean;
  /** Set together with `model` to pin this channel to one model; omit both to follow the profile. */
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  /** Explicit agent preset for this channel; empty follows the profile default. */
  agentPreset?: string;
  /** Required: every Telegram Session needs an explicit working directory. */
  cwd: string;
  pollTimeoutSeconds?: number;
  /** Absolute timeout for each non-polling Bot API request attempt. */
  requestTimeoutMs?: number;
  /** Drop older updates only while draining startup backlog. 0 disables. */
  maxUpdateAgeSeconds?: number;
  /** Hard cap for one turn; the turn is cancelled and the queue continues. 0 disables. */
  turnTimeoutMs?: number;
  maxMessageChars?: number;
  /** Show a progress message after this delay; 0 disables progress messages. */
  progressAfterMs?: number;
  /** Minimum delay between progress message edits. */
  progressThrottleMs?: number;
  /** Show a live plain-text preview while the model writes; off by default. */
  streamPreview?: boolean;
  /** Minimum delay between stream preview edits. */
  streamThrottleMs?: number;
  /** Maximum bytes accepted for one downloaded Telegram image or file. */
  maxMediaBytes?: number;
  /** HTTP CONNECT proxy used only by this channel. */
  proxy?: string;
}

export declare const name: 'channel-telegram';
export declare const inject: ['agents'];
/** Standard-Schema validator that fills defaults before `apply` runs. */
export declare const Config: {
  '~standard': {
    version: 1;
    vendor: 'dsh-channel-telegram';
    validate(value: unknown): { value: Config } | { issues: unknown[] };
  };
};
export declare function apply(ctx: Context, config: Config): void;
