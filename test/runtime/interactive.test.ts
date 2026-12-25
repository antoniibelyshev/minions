// The terminal session (docs/design/one-coordinator-context.md, option 1, package 2): the wrapper's child is always
// one interactive claude scoped as session:terminal; with Telegram the gateway runs next to it (tmux window 1).
// Fakes only (spawn, tmux runner, claude --version); no tmux, claude, Telegram or network.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import type { RunResult } from '../../src/core/exec.js';
import {
  buildCoordinatorCommand, coordinatorWrapper, GATEWAY_RESPAWN_MAX_MS, GATEWAY_RESPAWN_MS, gatewayWindowArgs, READY_HOOK_COMMAND, NOTICES_HOOK_COMMAND, TURN_END_HOOK_COMMAND, TURN_START_HOOK_COMMAND, runCoordinator, TELEGRAM_TOKEN_ENV, TERMINAL_SESSION, TMUX_SESSION, type SpawnLike,
} from '../../src/runtime/coordinator.js';
import { contextResetCheck, noteTranscript } from '../../src/runtime/context-reset.js';
import { openDb, RuntimeDb } from '../../src/runtime/db.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { parseScope } from '../../src/runtime/session-scope.js';
import { LAUNCH_ENV, MINIONS_TELEGRAM_TOOL_PREFIX, TOKEN_FILE_ENV } from '../../packages/telegram-channel/src/index.js';
import { saveRegistry } from '../../src/host/registry.js';
import { withHome } from '../host/fixtures.js';
import { defaults } from '../helpers.js';
import { PERMISSION_REQUEST_HOOK_COMMAND, PRE_READ_HOOK_COMMAND } from '../../src/runtime/read-block.js';
import { tmp } from './fixtures.js';

const TOKEN = '123456789:AAHfakefakefakefakefakefakefake_-0123';
const saved = { ...process.env };
afterEach(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

function hostLayout(token: string | null) {
  const root = tmp('minions-terminal-');
  const project = join(root, 'projects', 'p1');
  const env = {
    MINIONS_RUNTIME: 'host', MINIONS_HOME: root, MINIONS_PROJECT_DIR: project,
    MINIONS_WORKSPACE: join(project, 'host', 'workspace'), MINIONS_STATE_DIR: join(project, 'host', 'state'), MINIONS_SECRETS_DIR: join(project, 'host', 'secrets'),
  };
  for (const d of [env.MINIONS_WORKSPACE, env.MINIONS_STATE_DIR, env.MINIONS_SECRETS_DIR, join(project, 'host', 'bin'), join(root, 'plugin')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, 'plugin', 'coordinator.md'), 'You are the coordinator.');
  if (token !== null) writeFileSync(join(env.MINIONS_SECRETS_DIR, 'telegram-bot-token'), token + '\n', { mode: 0o600 });
  for (const k of Object.keys(process.env)) if (k.startsWith('MINIONS_') || k === 'TELEGRAM_STATE_DIR' || k === 'CLAUDE_CONFIG_DIR') delete process.env[k];
  Object.assign(process.env, env);
  return { ...runtimePaths(process.env), pluginDir: join(root, 'plugin'), coordinatorPrompt: join(root, 'plugin', 'coordinator.md') };
}

type Call = { cmd: string; args: string[]; env: NodeJS.ProcessEnv; stdio: unknown; detached?: boolean; killed: NodeJS.Signals[] };
/** Fake spawn: the claude child exits 0 on the next turn; the gateway stays until it is killed. */
function fakeSpawn() {
  const calls: Call[] = [];
  const spawn: SpawnLike = (cmd, args, opts) => {
    const call: Call = { cmd, args, env: opts.env, stdio: opts.stdio, detached: opts.detached, killed: [] };
    calls.push(call);
    const gateway = args[0] === 'telegram';
    return {
      on(event: string, cb: (...a: unknown[]) => void) { if (event === 'exit' && !gateway) setImmediate(() => cb(0, null)); return this; },
      kill(s: NodeJS.Signals) { call.killed.push(s); },
      unref() { /* fake */ },
    } as ReturnType<SpawnLike>;
  };
  return { calls, spawn };
}

/** Fake spawn whose children exit only when the test says so (the latest child of each kind). */
function controlledSpawn() {
  const calls: Call[] = [];
  const exits = new Map<string, (code: number | null, signal: NodeJS.Signals | null) => void>();
  const spawn: SpawnLike = (cmd, args, opts) => {
    const call: Call = { cmd, args, env: opts.env, stdio: opts.stdio, detached: opts.detached, killed: [] };
    calls.push(call);
    const kind = args[0] === 'telegram' ? 'gateway' : 'claude';
    return {
      on(event: string, cb: (...a: unknown[]) => void) { if (event === 'exit') exits.set(kind, cb); return this; },
      kill(s: NodeJS.Signals) { call.killed.push(s); },
      unref() { /* fake */ },
    } as ReturnType<SpawnLike>;
  };
  return { spawn, h: { calls, exit: (kind: 'gateway' | 'claude', code: number | null, signal: NodeJS.Signals | null) => exits.get(kind)?.(code, signal) } };
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

const modes = async () => ['acceptEdits', 'auto', 'default'];
const argAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1]!;
type Settings = { permissions: { allow: string[] }; hooks?: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
const settingsOf = (args: string[]) => JSON.parse(argAfter(args, '--settings')) as Settings;
const cfgFor = (channel: MinionsConfig['communication']['channel']): MinionsConfig => { const c = defaults(); c.communication.channel = channel; return c; };
const version = { claudeVersion: async () => '2.1.308 (Claude Code)', exists: () => true };

function tmuxRunner() {
  const calls: string[][] = [];
  const runner = async (_cmd: string, args: string[]): Promise<RunResult> => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; };
  return { calls, runner };
}

const group = (command: string) => ({ hooks: [expect.objectContaining({ type: 'command', command })] });
const readBlockHooks = {
  PreToolUse: [{ matcher: 'Bash', ...group(PRE_READ_HOOK_COMMAND) }],
  PermissionRequest: [{ matcher: 'Bash', ...group(PERMISSION_REQUEST_HOOK_COMMAND) }],
};
/** The terminal session's hooks with and without Telegram. */
const sessionHooks = { SessionStart: [group(READY_HOOK_COMMAND)], Stop: [group(TURN_END_HOOK_COMMAND)], Notification: [{ matcher: 'idle_prompt', ...group(TURN_END_HOOK_COMMAND) }] };

describe('the terminal session launch', () => {
  it('without Telegram: one claude scoped as session:terminal, no gateway, the notices hook, no Telegram tools', async () => {
    const paths = hostLayout(null);
    const { calls, spawn } = fakeSpawn();
    const t = tmuxRunner();
    const code = await runCoordinator(cfgFor('terminal'), { paths, spawn, permissionModes: modes, env: { PATH: '/usr/bin', TMUX: '/t,1,0', [TELEGRAM_TOKEN_ENV]: TOKEN }, log: () => undefined, runner: t.runner });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    const { cmd, args, env, stdio } = calls[0]!;
    expect(cmd).toBe('claude');
    expect(stdio).toBe('inherit');
    expect(env).toMatchObject({ MINIONS_SESSION: TERMINAL_SESSION, PATH: '/usr/bin' });
    expect(env).not.toHaveProperty(TELEGRAM_TOKEN_ENV);
    expect(env).not.toHaveProperty(LAUNCH_ENV);
    expect(args.join(' ')).not.toContain('--channels');
    expect(argAfter(args, '--append-system-prompt')).toContain(`## The terminal session (${TERMINAL_SESSION})`);
    const s = settingsOf(args);
    expect(s.hooks).toEqual({
      ...readBlockHooks,
      UserPromptSubmit: [group(TURN_START_HOOK_COMMAND), group(NOTICES_HOOK_COMMAND)], ...sessionHooks,
    });
    // Fail open: a broken hook never blocks the owner's prompt.
    for (const c of [TURN_START_HOOK_COMMAND, TURN_END_HOOK_COMMAND]) expect(c).toMatch(/minions hook turn-.*\|\| exit 0$/);
    expect(NOTICES_HOOK_COMMAND).toContain('minions hook prompt');
    expect(s.permissions.allow.some((r) => r.startsWith(MINIONS_TELEGRAM_TOOL_PREFIX))).toBe(false);
    expect(t.calls).toEqual([]); // no gateway window
  });

  it('with a bot token: the gateway is the wrapper\'s detached child with the channel env, its log in tmux window 1; claude stays the terminal session', async () => {
    const paths = hostLayout(TOKEN);
    const { calls, spawn } = fakeSpawn();
    const t = tmuxRunner();
    const code = await runCoordinator(cfgFor('telegram'), {
      paths, spawn, permissionModes: modes, env: { PATH: '/usr/bin', TMUX: '/t,1,0', [TELEGRAM_TOKEN_ENV]: TOKEN }, log: () => undefined,
      ...version, newLaunchId: () => 'launch-t', runner: t.runner,
    });
    expect(code).toBe(0);
    expect(calls.map((c) => c.args[0] === 'telegram' ? 'gateway' : c.cmd)).toEqual(['gateway', 'claude']);
    const [gw, claude] = calls as [Call, Call];
    expect(gw.args).toEqual(['telegram', 'gateway']);
    expect(gw.detached).toBe(true);
    expect(gw.stdio).toEqual(['ignore', expect.any(Number), expect.any(Number)]);
    expect(gw.env).toMatchObject({ [LAUNCH_ENV]: 'launch-t', [TOKEN_FILE_ENV]: paths.telegramTokenFile, TELEGRAM_STATE_DIR: paths.telegramStateDir });
    expect(gw.env).not.toHaveProperty(TELEGRAM_TOKEN_ENV);
    expect(gw.env).not.toHaveProperty('MINIONS_SESSION');
    // claude exited: the wrapper stops the gateway.
    expect(gw.killed).toEqual(['SIGTERM']);
    expect(claude.env).toMatchObject({ MINIONS_SESSION: TERMINAL_SESSION });
    for (const k of [TELEGRAM_TOKEN_ENV, LAUNCH_ENV, TOKEN_FILE_ENV, 'TELEGRAM_STATE_DIR']) expect(claude.env).not.toHaveProperty(k);
    expect(claude.args.join(' ')).not.toContain('--channels');
    // The gateway sends the notifications: no notices hook.
    expect(settingsOf(claude.args).hooks).toEqual({ ...readBlockHooks, UserPromptSubmit: [group(TURN_START_HOOK_COMMAND)], ...sessionHooks });
    expect(t.calls).toEqual([gatewayWindowArgs(paths, join(paths.logs, 'telegram-gateway.out'), process.pid)]);
  });

  it('with a topic: the gateway starts without a token, its file or its variable', async () => {
    const home = withHome();
    try {
      const paths = hostLayout(null);
      const cfg = cfgFor('auto');
      await saveRegistry({ version: 1, projects: { [cfg.projectId]: { gitCommonDir: '/r/.git', repoPath: '/r', visibility: 'private', topicId: 11 } } });
      const { calls, spawn } = fakeSpawn();
      await runCoordinator(cfg, { paths, spawn, permissionModes: modes, env: {}, log: () => undefined, ...version, runner: tmuxRunner().runner });
      expect(calls.map((c) => c.args[0] === 'telegram' ? 'gateway' : c.cmd)).toEqual(['gateway', 'claude']);
      expect(calls[0]!.env[TOKEN_FILE_ENV]).toBeUndefined();
      // `status` reads the poller state only of a launch with Telegram.
      expect(JSON.parse(readFileSync(paths.coordinatorLaunch, 'utf8'))).toMatchObject({ telegram: { enabled: true, reason: expect.stringMatching(/the project has a topic/) } });
    } finally { home.cleanup(); }
  });

  it('the gateway window is a new window of the coordinator tmux session that ends with the wrapper', () => {
    const a = gatewayWindowArgs({ tmuxSocket: 'minions-p1' }, '/logs/gw.out', 4242);
    expect(a.slice(0, 9)).toEqual(['-L', 'minions-p1', 'new-window', '-d', '-t', `${TMUX_SESSION}:`, '-n', 'gateway', '--']);
    expect(a.slice(-3)).toEqual(['gateway-log', '/logs/gw.out', '4242']);
    expect(a.join(' ')).toMatch(/tail -n 200 -F "\$1".*kill -0 "\$2"/);
  });

  it('outside tmux no window is opened (the gateway still runs)', async () => {
    const paths = hostLayout(TOKEN);
    const { calls, spawn } = fakeSpawn();
    const t = tmuxRunner();
    await runCoordinator(cfgFor('telegram'), { paths, spawn, permissionModes: modes, env: {}, log: () => undefined, ...version, runner: t.runner });
    expect(calls).toHaveLength(2);
    expect(t.calls).toEqual([]);
  });

  it('a gateway that exits while claude runs is logged and respawned with backoff; never after claude exits', async () => {
    const paths = hostLayout(TOKEN);
    const { h, spawn } = controlledSpawn();
    const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
    const timer = (fn: () => void, ms: number) => { const t = { ms, fn, cancelled: false }; timers.push(t); return () => { t.cancelled = true; }; };
    const lines: string[] = [];
    const t = tmuxRunner();
    const done = runCoordinator(cfgFor('telegram'), { paths, spawn, permissionModes: modes, env: { TMUX: '/t,1,0' }, log: (l) => lines.push(l), ...version, timer, runner: t.runner });
    await until(() => h.calls.some((c) => c.cmd === 'claude'));
    writeFileSync(join(paths.logs, 'telegram-gateway.out'), 'first run\n');
    h.exit('gateway', 1, null);
    expect(lines.join('\n')).toMatch(/Telegram gateway exited \(code 1\); restarting it in 5 s/);
    expect(timers.map((x) => x.ms)).toEqual([GATEWAY_RESPAWN_MS]);
    timers[0]!.fn();
    expect(h.calls.filter((c) => c.args[0] === 'telegram')).toHaveLength(2);
    expect(t.calls).toHaveLength(1); // the window follows the same file: opened once
    expect(readFileSync(join(paths.logs, 'telegram-gateway.out'), 'utf8')).toBe('first run\n'); // appended on respawn, not truncated
    h.exit('gateway', null, 'SIGKILL');
    expect(timers.map((x) => x.ms)).toEqual([GATEWAY_RESPAWN_MS, GATEWAY_RESPAWN_MS * 2]);
    // claude exits before the backoff ends: the pending respawn is cancelled and nothing more starts.
    h.exit('claude', 0, null);
    expect(await done).toBe(0);
    expect(timers[1]!.cancelled).toBe(true);
    h.exit('gateway', 0, null);
    expect(h.calls.filter((c) => c.args[0] === 'telegram')).toHaveLength(2);
    expect(timers).toHaveLength(2);
    expect(GATEWAY_RESPAWN_MAX_MS).toBeGreaterThan(GATEWAY_RESPAWN_MS);
  });

  it('after a forwarded SIGTERM the gateway is stopped and its exit is not respawned', async () => {
    const paths = hostLayout(TOKEN);
    const { h, spawn } = controlledSpawn();
    const handlers = new Map<string, () => void>();
    const signals = { on: (s: NodeJS.Signals, f: () => void) => { handlers.set(s, f); }, removeListener: () => undefined };
    const timers: number[] = [];
    const timer = (_fn: () => void, ms: number) => { timers.push(ms); return () => undefined; };
    const done = runCoordinator(cfgFor('telegram'), { paths, spawn, permissionModes: modes, env: {}, log: () => undefined, ...version, timer, signals });
    await until(() => h.calls.some((c) => c.cmd === 'claude'));
    handlers.get('SIGTERM')!();
    expect(h.calls.find((c) => c.args[0] === 'telegram')!.killed).toEqual(['SIGTERM']);
    h.exit('gateway', null, 'SIGTERM');
    h.exit('claude', null, 'SIGTERM');
    await done;
    expect(timers).not.toContain(GATEWAY_RESPAWN_MS);
    expect(h.calls.filter((c) => c.args[0] === 'telegram')).toHaveLength(1);
  });

  it('a new launch truncates the gateway output file', async () => {
    const paths = hostLayout(TOKEN);
    mkdirSync(paths.logs, { recursive: true });
    writeFileSync(join(paths.logs, 'telegram-gateway.out'), 'old launch output\n');
    const { spawn } = fakeSpawn();
    await runCoordinator(cfgFor('telegram'), { paths, spawn, permissionModes: modes, env: {}, log: () => undefined, ...version });
    expect(readFileSync(join(paths.logs, 'telegram-gateway.out'), 'utf8')).toBe('');
  });

  it('the wrapper, not the session, holds the coordinator lock; `minions start` attaches with the same tmux command', async () => {
    const paths = hostLayout(null);
    let during: unknown;
    const { calls } = fakeSpawn();
    const spawn: SpawnLike = (cmd, args, opts) => {
      const db = new RuntimeDb(paths.db); during = db.coordinatorLock(); db.close();
      calls.push({ cmd, args, env: opts.env, stdio: opts.stdio, killed: [] });
      return { on(event: string, cb: (...a: unknown[]) => void) { if (event === 'exit') setImmediate(() => cb(0, null)); return this; } } as ReturnType<SpawnLike>;
    };
    const signals = { on: () => undefined, removeListener: () => undefined };
    expect(await coordinatorWrapper(async () => cfgFor('terminal'), { paths, spawn, permissionModes: modes, env: { TMUX: '/t,1,0' }, log: () => {}, signals, lockWait: { start: null, alive: () => false } })).toBe(0);
    expect(during).toMatchObject({ pid: process.pid, session: TMUX_SESSION });
    expect(calls[0]!.env.MINIONS_SESSION).toBe(TERMINAL_SESSION);
    const c = await buildCoordinatorCommand(cfgFor('terminal'), paths);
    expect(c.args.slice(-10)).toEqual(['new-session', '-A', '-s', TMUX_SESSION, '-c', paths.repo, '--', 'minions', 'coordinator', 'run']);
  });
});

describe('the terminal session is never reset automatically', () => {
  it('a reset trigger that holds (context over the threshold) gives no reset for session:terminal, unlike a headless session', () => {
    const db = openDb(join(tmp('minions-terminal-reset-'), 'runtime.db'));
    const cfg = defaults();
    cfg.coordinator = { contextReset: { enabled: true, afterDelivery: false, handoffs: null } };
    const big = JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 10, cache_read_input_tokens: 900_000, cache_creation_input_tokens: 0, output_tokens: 0 } } }) + '\n';
    const check = (key: string) => {
      const scope = parseScope(key);
      noteTranscript(db, { transcript_path: `/tmp/${key}.jsonl`, session_id: key }, new Date('2026-11-01T00:00:00Z'), scope);
      return contextResetCheck({ db, config: cfg, session: scope, readTranscript: () => big });
    };
    expect(check('general')).toMatchObject({ due: true, triggers: ['context'] });
    const c = check(TERMINAL_SESSION);
    expect(c.due).toBe(false);
    expect(c.blockers.join(' ')).toMatch(/terminal conversation.*never reset automatically/);
    expect(c.steps).toBeUndefined();
  });
});
