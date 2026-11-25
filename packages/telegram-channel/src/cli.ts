// The `telegram-channel` command of the plugin face (docs/design/telegram-plugin.md sections 2a and 3; task-183):
// `serve` (the stdio MCP channel server a plain claude loads from the plugin's .mcp.json), `access ...` (pairing, only
// from a terminal), `token set` (stdin into the token file) and `print-launch` (the claude flags). src/bin.ts runs it.
//
// - The config comes from one JSON file (`--config <path>`, else $TELEGRAM_CHANNEL_CONFIG, else <stateDir>/config.json
//   when present) and the env, through resolveConfig. Precedence, lowest first: defaults < file < env; the env layer is
//   TELEGRAM_CHANNEL_STATE_DIR (and CLAUDE_CONFIG_DIR/HOME for the default state dir). Minions never runs this file.
// - Everything outside the process (env, stdio, terminal, process facts, the Bot API transport) comes through CliIo,
//   so tests run it in-process against a fake Bot API.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Fetch } from './bot-api.js';
import { formatAccessResult, runAccessCommand, type AccessAction } from './channel/access-cli.js';
import { DEV_CHANNELS_FLAG } from './channel/launch.js';
import { runChannelServer, type ChannelProc } from './channel/server.js';
import { resolveConfig, STATE_DIR_ENV, type ChannelConfig } from './config.js';
import { checkTelegramTokenFormat } from './token.js';
import { ChannelError, isChannelError } from './util/errors.js';
import { atomicWrite, ensureDir } from './util/fsutil.js';

export const CONFIG_ENV = 'TELEGRAM_CHANNEL_CONFIG';
/** The plugin's name (plugin/.claude-plugin/plugin.json); `@inline` is how Claude Code names a `--plugin-dir` plugin. */
export const PLUGIN_NAME = 'telegram-channel';
export const PLUGIN_CHANNEL_SPEC = `plugin:${PLUGIN_NAME}@inline`;

export interface CliIo {
  env: Record<string, string | undefined>;
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  /** Both stdin and stdout are a terminal (access changes need one). */
  isTty: boolean;
  /** Asks one line on the terminal; null when there is none. */
  ask: (question: string) => Promise<string | null>;
  proc: ChannelProc;
  /** The Bot API transport (tests); default the global fetch. */
  fetch?: Fetch;
  /** The running cli.js (print-launch derives the plugin dir from it); default this module's file. */
  cliPath?: string;
}

const USAGE = `Usage: telegram-channel <command> [--config <file>]

  serve                    Serve the Telegram channel on stdin/stdout (Claude Code starts it from the plugin)
  access pair <code>       Approve the pairing code the bot sent you in a DM (interactive terminal)
  access policy <policy>   Set the DM policy: allowlist (recommended once paired), pairing or disabled
  access remove <id>       Remove a sender from the allowlist
  access list              Show the DM policy and the allowlisted senders
  token set                Store the bot token read from stdin in the token file (0600)
  print-launch [--mcp-config]
                           Print the claude command that loads the channel (--mcp-config: the server: fallback)

Config: --config <file>, else $${CONFIG_ENV}, else <stateDir>/config.json; see the README.`;

const usage = (why: string) => new ChannelError('INVALID_CONFIG', why, USAGE);

/** Splits `--config <path>` (or `--config=<path>`) off the arguments. */
function takeConfigFlag(argv: string[]): { args: string[]; configPath?: string } {
  const args: string[] = [];
  let configPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--config') {
      configPath = argv[++i];
      if (!configPath) throw usage('--config needs a file path.');
    } else if (a.startsWith('--config=')) configPath = a.slice('--config='.length);
    else args.push(a);
  }
  return { args, ...(configPath !== undefined ? { configPath } : {}) };
}

/**
 * The ChannelConfig of the bin: the config file (when there is one) under the env. A missing file named by --config or
 * the env is an error; a missing default <stateDir>/config.json is not.
 */
export async function loadCliConfig(configPath: string | undefined, env: Record<string, string | undefined>,
  readText: (p: string) => Promise<string> = (p) => readFile(p, 'utf8')): Promise<ChannelConfig> {
  const named = configPath ?? (env[CONFIG_ENV] || undefined);
  const path = named ? resolve(named) : join(resolveConfig({}, env).stateDir, 'config.json');
  let text: string | null;
  try { text = await readText(path); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (!named && code === 'ENOENT') text = null;
    else throw new ChannelError('INVALID_CONFIG', `The Telegram channel config file ${path} is unreadable (${code ?? 'error'}).`);
  }
  let file: Record<string, unknown> = {};
  if (text !== null) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new ChannelError('INVALID_CONFIG', `The Telegram channel config file ${path} is not valid JSON.`); }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new ChannelError('INVALID_CONFIG', `The Telegram channel config file ${path} must hold a JSON object.`);
    file = { ...(parsed as Record<string, unknown>) };
  }
  // The env layer wins over the file: resolveConfig lets explicit fields win, so drop the file's value it replaces.
  if (env[STATE_DIR_ENV]) delete file.stateDir;
  return resolveConfig(file, env);
}

/** A single-quoted shell word. */
const sh = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/**
 * The claude command that loads the channel. Default: the plugin directory (skill + its .mcp.json server) and the
 * plugin's tagged spec. `mcpConfig`: the verified `server:` path (inline --mcp-config with only this server, no plugin).
 */
export function launchCommand(o: { cliPath: string; nodePath: string; serverName: string; mcpConfig?: boolean }): string[] {
  if (o.mcpConfig) {
    const config = { mcpServers: { [o.serverName]: { command: o.nodePath, args: [o.cliPath, 'serve'] } } };
    return ['claude', '--mcp-config', JSON.stringify(config), '--strict-mcp-config', DEV_CHANNELS_FLAG, `server:${o.serverName}`];
  }
  return ['claude', '--plugin-dir', resolve(dirname(o.cliPath), '..'), DEV_CHANNELS_FLAG, PLUGIN_CHANNEL_SPEC];
}

async function readAll(input: Readable): Promise<string> {
  let s = '';
  for await (const chunk of input) s += typeof chunk === 'string' ? chunk : (chunk as Buffer).toString('utf8');
  return s;
}

function accessAction(args: string[]): AccessAction {
  const [verb, arg] = args;
  if (verb === 'list' && args.length === 1) return { kind: 'list' };
  if (args.length === 2 && arg) {
    if (verb === 'pair') return { kind: 'pair', code: arg };
    if (verb === 'policy') return { kind: 'policy', policy: arg };
    if (verb === 'remove') return { kind: 'remove', senderId: arg };
  }
  throw usage('Use: telegram-channel access pair <code> | policy <policy> | remove <id> | list');
}

/** Runs one command; resolves to the exit code. Errors go to stderr (message and hint), never a token. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const line = (w: Writable, s: string) => { w.write(s + '\n'); };
  try {
    const { args, configPath } = takeConfigFlag(argv);
    const [cmd, ...rest] = args;
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { line(cmd ? io.stdout : io.stderr, USAGE); return cmd ? 0 : 2; }
    const config = await loadCliConfig(configPath, io.env);
    if (cmd === 'serve' && rest.length === 0) {
      await runChannelServer(config, { proc: io.proc, input: io.stdin, output: io.stdout, env: io.env, ...(io.fetch ? { fetch: io.fetch } : {}) });
      return 0;
    }
    if (cmd === 'access') {
      const r = await runAccessCommand(config.stateDir, accessAction(rest), { isTty: io.isTty, ask: io.ask });
      line(io.stdout, formatAccessResult(r));
      return 0;
    }
    if (cmd === 'token' && rest.length === 1 && rest[0] === 'set') {
      if (!('file' in config.token)) throw new ChannelError('PRECONDITION', `The token source is the environment variable ${config.token.env}; there is no token file to write.`, 'Set that variable yourself, or use a { "file": <path> } token source.');
      const raw = await readAll(io.stdin);
      let token: string;
      try { ({ token } = checkTelegramTokenFormat(raw)); } catch {
        throw new ChannelError('INVALID_CONFIG', 'stdin does not hold a bot token (the format is <digits>:<secret>, as @BotFather prints it); nothing was written.');
      }
      const file = config.token.file;
      await ensureDir(dirname(file), 0o700);
      await atomicWrite(file, token + '\n', { mode: 0o600 });
      line(io.stdout, `Stored the bot token in ${file} (0600).`);
      return 0;
    }
    if (cmd === 'print-launch' && (rest.length === 0 || (rest.length === 1 && rest[0] === '--mcp-config'))) {
      const cliPath = io.cliPath ?? fileURLToPath(import.meta.url);
      line(io.stdout, launchCommand({ cliPath, nodePath: process.execPath, serverName: config.serverName, mcpConfig: rest[0] === '--mcp-config' }).map(sh).join(' '));
      return 0;
    }
    throw usage(`Unknown command: ${args.join(' ')}`);
  } catch (e) {
    if (!isChannelError(e)) throw e;
    line(io.stderr, `telegram-channel: ${e.message}${e.hint ? `\n  hint: ${e.hint}` : ''}`);
    return e.code === 'INVALID_CONFIG' ? 2 : 1;
  }

}
