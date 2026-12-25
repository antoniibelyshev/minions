// `minions coordinator restart [--recover] [--force]`: kill + detached relaunch with a recovery startup
// prompt. Everything runs with fakes (tmux runner, spawn); no tmux, claude, or network.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunResult } from '../../src/core/exec.js';
import { Command } from 'commander';
import type { MinionsConfig } from '../../src/config/schema.js';
import { coordinatorRestartRecorder, register } from '../../src/runtime/commands.js';
import {
  buildClaudeCommand, buildCoordinatorCommand, buildTerminalCommand, channelServerLaunch, RECOVERY_PROMPT, restartCoordinator, runCoordinator, syncCoordinator, type SpawnLike,
} from '../../src/runtime/coordinator.js';
import type { TelegramProbeReport } from '../../src/telegram/probe.js';
import { hostChannelServerProbe } from '../../packages/telegram-channel/src/index.js';
import { markTurnEnd, markTurnStart, START_ID_ENV } from '../../src/runtime/coordinator-ready.js';
import { openDb } from '../../src/runtime/db.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { defaults } from '../helpers.js';
import { tmp } from './fixtures.js';

function layout() {
  const root = tmp('minions-restart-');
  for (const d of ['plugin', 'secrets', 'state']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'plugin', 'coordinator.md'), 'You are the coordinator.');
  return {
    ...runtimePaths({ MINIONS_WORKSPACE: join(root, 'ws'), MINIONS_STATE_DIR: join(root, 'state'), MINIONS_SECRETS_DIR: join(root, 'secrets') }),
    pluginDir: join(root, 'plugin'), coordinatorPrompt: join(root, 'plugin', 'coordinator.md'),
  };
}

/** Fake tmux: tracks whether the session exists. */
function tmux(running: boolean) {
  const calls: string[][] = [];
  let alive = running;
  const runner = async (_cmd: string, args: string[]): Promise<RunResult> => {
    calls.push(args);
    if (args[0] === 'has-session') return { code: alive ? 0 : 1, stdout: '', stderr: '' };
    if (args[0] === 'kill-session') { alive = false; return { code: 0, stdout: '', stderr: '' }; }
    if (args.includes('new-session')) { alive = true; return { code: 0, stdout: '', stderr: '' }; }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { calls, runner };
}

const noSleep = async () => {};
/** --permission-mode choices of the installed Claude Code: never the real `claude --help` (task-38). */
const autoModes = async () => ['acceptEdits', 'auto'];

describe('coordinator restart --recover', () => {
  it('kills the running session and relaunches it detached with the recovery wrapper flag', async () => {
    const paths = layout();
    const t = tmux(true);
    const recorded: unknown[] = [];
    const r = await restartCoordinator(defaults(), { paths, runner: t.runner, activeLeases: () => [], recordRestart: (i) => recorded.push(i), sleep: noSleep }, { recover: true });
    expect(r).toMatchObject({ action: 'restarted', running: true });
    expect(r.reason).toBe('restart requested; coordinator relaunched detached with the recovery prompt');
    expect(t.calls.map((a) => a.slice(0, 3))).toEqual([
      ['has-session', '-t', 'coordinator'], ['kill-session', '-t', 'coordinator'], ['-u', 'new-session', '-d'], ['has-session', '-t', 'coordinator'],
    ]);
    expect(t.calls[2]!.slice(-4)).toEqual(['minions', 'coordinator', 'run', '--recover']);
    expect(recorded).toEqual([expect.objectContaining({ reason: 'restart requested', leases: [], recover: true })]);
  });

  it('restarts even when the launch fingerprint is unchanged; without --recover the wrapper gets no flag', async () => {
    const paths = layout();
    const { spawn } = fakeSpawn();
    await runCoordinator(defaults(), { paths, spawn, permissionModes: autoModes, env: {}, log: () => {} }); // writes a current launch record
    const t = tmux(true);
    const r = await restartCoordinator(defaults(), { paths, runner: t.runner, activeLeases: () => [], sleep: noSleep });
    expect(r.action).toBe('restarted');
    expect(t.calls[2]!.slice(-3)).toEqual(['minions', 'coordinator', 'run']);
  });

  it('refuses while worker leases are active in a running session unless --force', async () => {
    const paths = layout();
    const t = tmux(true);
    let recorded = 0;
    const deps = { paths, runner: t.runner, activeLeases: () => [{ id: 'lease-1' }], recordRestart: () => { recorded++; }, sleep: noSleep };
    await expect(restartCoordinator(defaults(), deps, { recover: true })).rejects.toMatchObject({
      code: 'PRECONDITION', message: expect.stringMatching(/restart refused: .*1 active worker lease\(s\) \(lease-1\)/),
    });
    expect(t.calls).toEqual([['has-session', '-t', 'coordinator']]);
    expect(recorded).toBe(0);
    const forced = await restartCoordinator(defaults(), deps, { recover: true, force: true });
    expect(forced.action).toBe('restarted');
    expect(recorded).toBe(1);
  });

  it('plain restart still runs during a drain: the host upgrade relies on it (only --detach refuses, task-49)', async () => {
    const db = openDb(join(tmp('minions-restart-db-'), 'runtime.db'));
    db.setDrain('upgrade');
    const t = tmux(true);
    const r = await restartCoordinator(defaults(), { paths: layout(), runner: t.runner, activeLeases: () => db.activeLeases(), recordRestart: coordinatorRestartRecorder(db), sleep: noSleep }, { recover: true });
    expect(r).toMatchObject({ action: 'restarted', running: true });
    expect(t.calls.some((a) => a[0] === 'kill-session')).toBe(true);
    expect(db.drain()).toMatchObject({ reason: 'upgrade' }); // the drain is left to the upgrade
  });
});

function fakeSpawn() {
  const calls: { cmd: string; args: string[] }[] = [];
  const spawn: SpawnLike = (cmd, args) => {
    calls.push({ cmd, args });
    return { on(event: string, cb: (...a: unknown[]) => void) { if (event === 'exit') setImmediate(() => cb(0, null)); return this; } } as ReturnType<SpawnLike>;
  };
  return { calls, spawn };
}

describe('recovery startup prompt', () => {
  it('the wrapper passes the recovery prompt to claude as the first user message, after --', async () => {
    const paths = layout();
    const { calls, spawn } = fakeSpawn();
    await runCoordinator(defaults(), { paths, spawn, permissionModes: autoModes, env: {}, log: () => {}, startupPrompt: RECOVERY_PROMPT });
    expect(calls[0]!.args.slice(-2)).toEqual(['--', RECOVERY_PROMPT]);
    // The terminal session's launch (no Telegram: the notices hook is on), with the prompt appended.
    const plain = await buildTerminalCommand(defaults(), paths, { permissionModes: await autoModes(), notices: true });
    expect(plain.args).not.toContain(RECOVERY_PROMPT);
    expect(calls[0]!.args.slice(0, -2)).toEqual(plain.args);
  });
});

// Tester additions: Telegram argv ordering, unchanged plain launch, early death on the restart path,
// --force without a session, secret-free restart events, and CLI wiring.
const TOKEN = '123456789:AAHfakefakefakefakefakefakefake_-0123';
const okRun = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
const available = (): TelegramProbeReport => hostChannelServerProbe({ claudeVersion: '2.1.308 (Claude Code)', token: 'ok', command: true });
const telegramCfg = (): MinionsConfig => { const c = defaults(); c.communication.channel = 'telegram'; return c; };
function tgLayout() {
  const paths = layout();
  writeFileSync(paths.telegramTokenFile, TOKEN + '\n', { mode: 0o600 });
  return paths;
}

// runCoordinator with Telegram starts the gateway; these are the claude commands with the channel server.
describe('recovery prompt with Telegram enabled', () => {
  const tgClaude = async (startupPrompt?: string) => {
    const paths = tgLayout();
    return (await buildClaudeCommand(telegramCfg(), paths, { telegram: true, permissionModes: await autoModes(), channelServer: channelServerLaunch(paths, 'launch-1')!, ...(startupPrompt ? { startupPrompt } : {}) })).args;
  };

  it('puts `--` and the prompt after every option, including --channels; the token is not in argv', async () => {
    const args = await tgClaude(RECOVERY_PROMPT);
    expect(args.slice(-2)).toEqual(['--', RECOVERY_PROMPT]);
    expect(args).toContain('--mcp-config');
    const dashdash = args.indexOf('--');
    expect(args.filter((a, i) => i < dashdash && a === '--')).toEqual([]);
    expect(args.slice(dashdash + 1)).toEqual([RECOVERY_PROMPT]);
    expect(args.join(' ')).not.toContain(TOKEN);
  });

  it('a plain launch (no startup prompt) has no `--`, and --settings comes last', async () => {
    const args = await tgClaude();
    expect(args).not.toContain('--');
    expect(args.at(-2)).toBe('--settings');
  });

  it('attached and detached tmux argv without recover are unchanged', async () => {
    const paths = layout();
    const attached = await buildCoordinatorCommand(defaults(), paths);
    expect(attached.args).toEqual(['-u', 'new-session', '-A', '-s', 'coordinator', '-c', paths.repo, '--', 'minions', 'coordinator', 'run']);
    const detached = await buildCoordinatorCommand(defaults(), paths, { detached: true });
    expect(detached.args).toEqual(['-u', 'new-session', '-d', '-s', 'coordinator', '-c', paths.repo, '--', 'minions', 'coordinator', 'run']);
  });
});

describe('a restart waits for the terminal session\'s turn (task-303)', () => {
  const T0 = Date.parse('2026-12-25T10:00:00.000Z');
  const me = { [START_ID_ENV]: 's-1' };
  const MIN = 60_000;

  /** A running coordinator in a turn since T0 - 30 min (longer than the wait limit); `onSleep` sees the fake clock in ms. */
  async function busy(onSleep: (ms: number, paths: ReturnType<typeof layout>, end: () => void) => Promise<unknown> | void = () => undefined) {
    const paths = layout();
    writeFileSync(paths.coordinatorLaunch, JSON.stringify({ version: 1, pid: 42, startedAt: 'x', startId: 's-1', fingerprint: 'old', channel: 'terminal', telegram: { enabled: false } }));
    await markTurnStart(paths, me, T0 - 30 * MIN);
    const t = tmux(true);
    const lines: string[] = [];
    let now = T0;
    let killedAt: number | null = null;
    const runner = async (cmd: string, args: string[]) => { if (args[0] === 'kill-session') killedAt = now - T0; return t.runner(cmd, args); };
    const deps = {
      paths, runner, env: {} as NodeJS.ProcessEnv, activeLeases: (): { id: string }[] => [], log: (l: string) => { lines.push(l); }, now: () => now,
      sleep: async (ms: number) => { now += ms; if (killedAt === null) await onSleep(now - T0, paths, () => { void t.runner('tmux', ['kill-session']); }); },
    };
    return { deps, lines, killedAt: () => killedAt };
  }
  const endsAt = (at: number) => busy((ms, paths) => (ms >= at ? markTurnEnd(paths, me) : undefined));

  it('busy, then the turn ends: restarts right after it', async () => {
    const b = await endsAt(2 * MIN);
    const r = await restartCoordinator(defaults(), b.deps, { recover: true });
    expect(b.killedAt()).toBe(2 * MIN);
    expect(b.lines).toEqual(['the terminal coordinator is in a turn since 2026-12-25T09:30:00.000Z; waiting up to 10 min for it to end']);
    expect(r).toMatchObject({ action: 'restarted', turnWait: 'waited 2 min for the terminal coordinator\'s turn to end', reason: expect.stringContaining('; waited 2 min for') });
  });

  it('busy past the limit: restarts then and says so; --wait sets the limit', async () => {
    for (const [waitMs, at] of [[undefined, 10 * MIN], [MIN, MIN]] as const) {
      const b = await busy();
      const r = await restartCoordinator(defaults(), b.deps, { waitMs });
      expect(b.killedAt()).toBe(at);
      expect(r.action).toBe('restarted');
      expect(b.lines).toEqual([expect.stringContaining('is in a turn since'), expect.stringMatching(new RegExp(`limit of ${at / MIN} min reached, restarting now; .*handoff`))]);
      expect(r.turnWait).toBe(b.lines[1]);
    }
  });

  it('coordinator sync with a changed Telegram configuration waits too', async () => {
    const b = await endsAt(MIN);
    expect((await syncCoordinator(defaults(), b.deps, { startDetached: true })).action).toBe('restarted');
    expect(b.killedAt()).toBe(MIN);
    expect(b.lines).toHaveLength(1);
  });

  it('at once: --force, --wait 0, an idle session, and a restart from within that turn', async () => {
    const now = async (over: { force?: boolean; waitMs?: number }, prepare?: (b: Awaited<ReturnType<typeof busy>>) => unknown) => {
      const b = await busy();
      await prepare?.(b);
      const r = await restartCoordinator(defaults(), b.deps, over);
      expect([b.killedAt(), b.lines, r.turnWait]).toEqual([0, [], undefined]);
    };
    await now({ force: true });
    await now({ waitMs: 0 });
    await now({}, (b) => markTurnEnd(b.deps.paths, me));
    await now({}, (b) => { b.deps.env = me; });
  });

  it('a session that ends during the wait stops it; a worker that started meanwhile refuses the restart', async () => {
    const gone = await busy((ms, _p, end) => { if (ms >= MIN) end(); });
    expect((await restartCoordinator(defaults(), gone.deps)).action).toBe('restarted');
    expect(gone.killedAt()).toBe(MIN);
    const b = await endsAt(MIN);
    let reads = 0;
    b.deps.activeLeases = () => (reads++ ? [{ id: 'lease-1' }] : []);
    await expect(restartCoordinator(defaults(), b.deps)).rejects.toMatchObject({ code: 'PRECONDITION', message: expect.stringContaining('lease-1') });
    expect(b.killedAt()).toBeNull();
  });
});

describe('coordinator restart edge cases', () => {
  /** tmux whose new session dies right away (the wrapper failed); optionally writes an exit record. */
  function dyingTmux(running: boolean, onStart?: () => void) {
    const calls: string[][] = [];
    let alive = running;
    const runner = async (_cmd: string, args: string[]): Promise<RunResult> => {
      calls.push(args);
      if (args[0] === 'has-session') return { code: alive ? 0 : 1, stdout: '', stderr: '' };
      if (args[0] === 'kill-session') { alive = false; return okRun(''); }
      if (args.includes('new-session')) { onStart?.(); alive = false; return okRun(''); }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
    return { calls, runner };
  }

  it('settle check still applies: a wrapper that dies right after a restart fails with its exit error', async () => {
    const paths = layout();
    const t = dyingTmux(true, () => writeFileSync(paths.coordinatorExit, JSON.stringify({ version: 1, pid: 1, at: 'x', code: 1, error: 'coordinator prompt missing' })));
    let slept = -1;
    await expect(restartCoordinator(defaults(), { paths, runner: t.runner, activeLeases: () => [], sleep: async (ms) => { slept = ms; } }, { recover: true }))
      .rejects.toMatchObject({ code: 'INCOMPATIBLE_RUNTIME', message: expect.stringMatching(/exited right after starting: coordinator prompt missing/) });
    expect(slept).toBe(2000);
    expect(t.calls.map((a) => a[0] === 'has-session' || a[0] === 'kill-session' ? a[0] : 'new-session')).toEqual(['has-session', 'kill-session', 'new-session', 'has-session']);
  });

  it('a stale exit record from an earlier session is cleared before the restart launch', async () => {
    const paths = layout();
    writeFileSync(paths.coordinatorExit, JSON.stringify({ version: 1, pid: 1, at: 'old', code: 7, error: 'stale old error' }));
    const t = dyingTmux(false);
    await expect(restartCoordinator(defaults(), { paths, runner: t.runner, activeLeases: () => [], sleep: noSleep }, { recover: true }))
      .rejects.toMatchObject({ message: expect.stringMatching(/no exit record was written/) });
  });

  it('a failing tmux new-session is reported, not treated as started', async () => {
    const paths = layout();
    const runner = async (_cmd: string, args: string[]): Promise<RunResult> =>
      args[0] === 'has-session' ? { code: 1, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'duplicate session: coordinator' };
    await expect(restartCoordinator(defaults(), { paths, runner, activeLeases: () => [], sleep: noSleep }))
      .rejects.toMatchObject({ code: 'INCOMPATIBLE_RUNTIME', message: expect.stringMatching(/duplicate session: coordinator/) });
  });

  it('--force without a running session just starts detached (no kill) and records the stale leases', async () => {
    const paths = layout();
    const t = tmux(false);
    const recorded: { reason: string; leases: string[]; recover?: boolean }[] = [];
    const r = await restartCoordinator(defaults(), { paths, runner: t.runner, activeLeases: () => [{ id: 'stale-1' }, { id: 'stale-2' }], recordRestart: (i) => recorded.push(i), sleep: noSleep }, { force: true });
    expect(r).toMatchObject({ action: 'started', running: true, reason: 'coordinator started detached' });
    expect(t.calls.some((a) => a[0] === 'kill-session')).toBe(false);
    expect(t.calls.find((a) => a.includes('new-session'))!.slice(-3)).toEqual(['minions', 'coordinator', 'run']);
    expect(recorded).toEqual([expect.objectContaining({ reason: 'restart requested; coordinator was not running', leases: ['stale-1', 'stale-2'] })]);
    expect(recorded[0]).not.toHaveProperty('recover');
  });

  it('the forced restart event lists lease ids but never the bot token', async () => {
    const paths = tgLayout();
    const { spawn } = fakeSpawn();
    await runCoordinator(telegramCfg(), { paths, spawn, permissionModes: autoModes, env: {}, claudeVersion: async () => '2.1.308 (Claude Code)', log: () => {} });
    const db = openDb(join(tmp('minions-restart-db-'), 'runtime.db'));
    const t = tmux(true);
    const r = await restartCoordinator(telegramCfg(), { paths, runner: t.runner, activeLeases: () => [{ id: 'lease-9' }], recordRestart: coordinatorRestartRecorder(db), sleep: noSleep }, { recover: true, force: true });
    expect(r.action).toBe('restarted');
    const rows = db.all<{ data_json: string }>("SELECT data_json FROM events WHERE kind = 'coordinator-restart'");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.data_json)).toMatchObject({ reason: 'restart requested', leases: ['lease-9'], recover: true });
    const stored = rows[0]!.data_json + db.getMeta('coordinator_restart')! + JSON.stringify(t.calls);
    expect(stored).not.toContain(TOKEN);
    expect(stored).not.toContain(TOKEN.split(':')[1]!.slice(0, 10));
  });

  it('a running session with a changed fingerprint keeps the config-change reason', async () => {
    const paths = tgLayout();
    const { spawn } = fakeSpawn();
    await runCoordinator(telegramCfg(), { paths, spawn, permissionModes: autoModes, env: {}, claudeVersion: async () => '2.1.308 (Claude Code)', log: () => {} });
    const t = tmux(true);
    const r = await restartCoordinator(defaults(), { paths, env: {}, runner: t.runner, activeLeases: () => [], sleep: noSleep });
    expect(r).toMatchObject({ action: 'restarted', reason: 'communication.channel changed (telegram -> auto); coordinator relaunched detached' });
  });
});

describe('CLI wiring', () => {
  it('registers `coordinator restart --recover --force` and `coordinator run --recover`', () => {
    const program = new Command();
    register(program);
    const coord = program.commands.find((c) => c.name() === 'coordinator')!;
    const flags = (name: string) => coord.commands.find((c) => c.name() === name)!.options.map((o) => o.long);
    // No --wake: the routine never restarts a claude to wake it (task-152.3).
    expect(flags('restart').sort()).toEqual(['--detach', '--force', '--recover', '--wait']);
    expect(flags('run')).toEqual(['--recover']);
    expect(flags('sync').sort()).toEqual(['--force', '--start-detached', '--wait']);
  });
});
