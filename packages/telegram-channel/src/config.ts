// The one configuration object of the Telegram channel package (docs/design/telegram-plugin.md section 3; task-182).
// Everything the package needs from its host (minions today, a plain claude plugin next) comes through ChannelConfig:
// the server, its factory and the launch helpers read no process.env and no fixed path. resolveConfig is the only
// place that fills defaults from the env it is given; minions builds the object from its own settings and paths.
//
// - The token source names where the server reads the bot token (a file, or an env variable); the value itself never
//   appears in the config, argv or logs.
// - Invalid values fail with ChannelError('INVALID_CONFIG') naming the option, before anything is served.
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { BOT_API_FILE_MAX_BYTES, type BotMenuCommand } from './bot-api.js';
import { SERVER_COMMANDS, type ChannelGroups, type DmPolicy } from './channel/core.js';
import { ChannelError } from './util/errors.js';

/** Where the server reads the bot token at start: a file (0600, the default) or an environment variable. */
export type TokenSource = { file: string } | { env: string };
/** `lock`: one poller per state dir (channel.lock); `none`: no lock file and no eligibility check. */
export type PollerPolicy = 'lock' | 'none';
export const POLLER_POLICIES: readonly PollerPolicy[] = ['lock', 'none'];
/** `html`: outbound text rendered as Telegram HTML (a safe markdown subset, src/html.ts); `plain`: sent as typed. */
export type Formatting = 'html' | 'plain';
export const FORMATTINGS: readonly Formatting[] = ['html', 'plain'];
export const DM_POLICIES: readonly DmPolicy[] = ['pairing', 'allowlist', 'disabled'];

/** Host-specific hints of the server's errors (what the owner runs to fix them). */
export interface ChannelHints {
  /** The token file or variable is missing, unreadable or holds no bot token. */
  token: string;
  /** Telegram rejected the token (401). */
  auth: string;
  /** Another process polls the bot (409). */
  conflict: string;
  /** How a stranger's pairing code is approved, sent with the code; `{code}` stands for the code. */
  pair: string;
}

export interface ChannelConfig {
  token: TokenSource;
  stateDir: string;
  logFile: string;
  /** The DM policy while `<stateDir>/access.json` is absent; once written, the file's value wins. */
  access: { policy: DmPolicy };
  serverName: string;
  toolPrefix: string;
  refFooter: boolean;
  /** Split an outbound text longer than 4,000 characters into several threaded messages (off: one message, cut hard at Telegram's limit). */
  messageSplit: boolean;
  /** How outbound text is rendered (`html`: **bold**, `code`, fenced blocks, headings, bullets; plain fallback when Telegram rejects the markup). */
  formatting: Formatting;
  botCommands: BotMenuCommand[];
  extraCommands: BotMenuCommand[];
  pollerPolicy: PollerPolicy;
  pollSeconds: number;
  hints: ChannelHints;
  /** Where owner photos and documents are downloaded (dir 0700, files 0600) and the size cap (at most the Bot API's 20 MB). */
  inbox: { dir: string; maxBytes: number };
  /** Serve one owner in one group chat or forum topic instead of a private chat; access.json and pairing are then not used. */
  groups?: ChannelGroups;
}

/** What a caller may pass: every field optional; `access` and `hints` may be partial. */
export type ChannelConfigInput = Partial<Omit<ChannelConfig, 'access' | 'hints' | 'inbox'>> & { access?: Partial<ChannelConfig['access']>; hints?: Partial<ChannelHints>; inbox?: Partial<ChannelConfig['inbox']> };

export const DEFAULT_SERVER_NAME = 'telegram';
export const STATE_DIR_ENV = 'TELEGRAM_CHANNEL_STATE_DIR';
export const DEFAULT_POLL_SECONDS = 25;
export const DEFAULT_HINTS: ChannelHints = {
  token: 'Store the bot token with `telegram-channel token set` (it reads the token from stdin).',
  auth: 'Store the token again with `telegram-channel token set`.',
  conflict: 'Stop the other poller or remove the webhook.',
  pair: 'approve it in a terminal on the computer running Claude Code: `telegram-channel access pair {code}` (never over Telegram).',
};

/** Prefix of a server's MCP tools as Claude Code names them: `mcp__<server>__`. */
export const toolPrefix = (serverName: string) => `mcp__${serverName}__`;

const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COMMAND = /^[a-z0-9_]{1,32}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const invalid = (option: string, why: string) => new ChannelError('INVALID_CONFIG', `Telegram channel option ${option}: ${why}.`, 'See the option table in packages/telegram-channel/README.md.');

function absPath(option: string, v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw invalid(option, 'must be a non-empty path');
  if (!isAbsolute(v)) throw invalid(option, 'must be an absolute path');
  return v;
}

function oneOf<T extends string>(option: string, v: unknown, allowed: readonly T[]): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) throw invalid(option, `must be one of ${allowed.join(', ')}`);
  return v as T;
}

function bool(option: string, v: unknown): boolean {
  if (typeof v !== 'boolean') throw invalid(option, 'must be true or false');
  return v;
}

function tokenSource(v: unknown): TokenSource {
  if (!isObj(v)) throw invalid('token', 'must be { file: <path> } or { env: <variable name> }');
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === 'file') return { file: absPath('token.file', v.file) };
  if (keys.length === 1 && keys[0] === 'env') {
    if (typeof v.env !== 'string' || !ENV_NAME.test(v.env)) throw invalid('token.env', 'must be an environment variable name');
    return { env: v.env };
  }
  throw invalid('token', 'must be { file: <path> } or { env: <variable name> } (exactly one; never the token itself)');
}

function commands(option: string, v: unknown): BotMenuCommand[] {
  if (!Array.isArray(v)) throw invalid(option, 'must be a list of { command, description }');
  return v.map((c, i) => {
    if (!isObj(c) || typeof c.command !== 'string' || !COMMAND.test(c.command)) throw invalid(`${option}[${i}].command`, 'must be 1-32 lowercase letters, digits or _');
    if (typeof c.description !== 'string' || !c.description.trim()) throw invalid(`${option}[${i}].description`, 'must be a non-empty string');
    return { command: c.command, description: c.description };
  });
}

function hint(option: string, v: unknown, fallback: string): string {
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || !v.trim()) throw invalid(option, 'must be a non-empty string');
  return v;
}

function pairHint(v: unknown): string {
  const h = hint('hints.pair', v, DEFAULT_HINTS.pair);
  if (!h.includes('{code}')) throw invalid('hints.pair', 'must contain {code}');
  return h;
}

function groupsOption(v: unknown): ChannelGroups {
  if (!isObj(v)) throw invalid('groups', 'must be { chatId, threadId, ownerId }');
  const { chatId, threadId = null, ownerId } = v;
  if (!Number.isSafeInteger(chatId) || chatId === 0) throw invalid('groups.chatId', 'must be a numeric chat id');
  if (threadId !== null && !(Number.isSafeInteger(threadId) && (threadId as number) > 1)) throw invalid('groups.threadId', 'must be a topic id, or null for General');
  if (!(Number.isSafeInteger(ownerId) && (ownerId as number) > 0)) throw invalid('groups.ownerId', 'must be a numeric user id');
  return { chatId: chatId as number, threadId: threadId as number | null, ownerId: ownerId as number };
}

/**
 * The full config: explicit fields of `partial` win over the env layer (`TELEGRAM_CHANNEL_STATE_DIR`, `CLAUDE_CONFIG_DIR`,
 * `HOME`), which wins over the built-in defaults. Throws INVALID_CONFIG naming the first bad option.
 */
export function resolveConfig(partial: ChannelConfigInput = {}, env: Record<string, string | undefined> = {}): ChannelConfig {
  if (!isObj(partial)) throw invalid('config', 'must be an object');
  const p = partial as Record<string, unknown>;
  const stateDir = absPath('stateDir', p.stateDir ?? (env[STATE_DIR_ENV]
    || join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'), 'channels', 'telegram-channel')));
  const serverName = p.serverName ?? DEFAULT_SERVER_NAME;
  if (typeof serverName !== 'string' || !SERVER_NAME.test(serverName)) throw invalid('serverName', 'must be 1-64 letters, digits, _ or -');
  const prefix = p.toolPrefix ?? toolPrefix(serverName);
  if (typeof prefix !== 'string' || !/^mcp__[A-Za-z0-9_-]+__$/.test(prefix)) throw invalid('toolPrefix', 'must look like mcp__<name>__');
  const pollSeconds = p.pollSeconds ?? DEFAULT_POLL_SECONDS;
  if (typeof pollSeconds !== 'number' || !Number.isInteger(pollSeconds) || pollSeconds < 0 || pollSeconds > 50) throw invalid('pollSeconds', 'must be a whole number from 0 to 50');
  if (p.access !== undefined && !isObj(p.access)) throw invalid('access', 'must be { policy }');
  if (p.hints !== undefined && !isObj(p.hints)) throw invalid('hints', 'must be { token, auth, conflict, pair }');
  if (p.inbox !== undefined && !isObj(p.inbox)) throw invalid('inbox', 'must be { dir, maxBytes }');
  const inbox = (p.inbox ?? {}) as Record<string, unknown>;
  const maxBytes = inbox.maxBytes ?? BOT_API_FILE_MAX_BYTES;
  if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > BOT_API_FILE_MAX_BYTES) throw invalid('inbox.maxBytes', `must be a whole number of bytes from 1 to ${BOT_API_FILE_MAX_BYTES}`);
  const access = (p.access ?? {}) as Record<string, unknown>;
  const hints = (p.hints ?? {}) as Record<string, unknown>;
  return {
    token: tokenSource(p.token ?? { file: join(stateDir, 'bot-token') }),
    stateDir,
    logFile: absPath('logFile', p.logFile ?? join(stateDir, 'channel.log')),
    access: { policy: oneOf('access.policy', access.policy ?? 'pairing', DM_POLICIES) },
    serverName,
    toolPrefix: prefix,
    refFooter: bool('refFooter', p.refFooter ?? true),
    messageSplit: bool('messageSplit', p.messageSplit ?? true),
    formatting: oneOf('formatting', p.formatting ?? 'html', FORMATTINGS),
    botCommands: commands('botCommands', p.botCommands ?? SERVER_COMMANDS),
    extraCommands: commands('extraCommands', p.extraCommands ?? []),
    pollerPolicy: oneOf('pollerPolicy', p.pollerPolicy ?? 'lock', POLLER_POLICIES),
    pollSeconds,
    inbox: { dir: absPath('inbox.dir', inbox.dir ?? join(stateDir, 'inbox')), maxBytes },
    hints: { token: hint('hints.token', hints.token, DEFAULT_HINTS.token), auth: hint('hints.auth', hints.auth, DEFAULT_HINTS.auth), conflict: hint('hints.conflict', hints.conflict, DEFAULT_HINTS.conflict), pair: pairHint(hints.pair) },
    ...(p.groups !== undefined ? { groups: groupsOption(p.groups) } : {}),
  };
}
