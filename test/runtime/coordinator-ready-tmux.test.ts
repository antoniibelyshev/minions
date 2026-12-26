// A coordinator stuck at a Claude Code startup prompt (task-261), end to end: the real wrapper and SessionStart hook in
// a real tmux session on a private socket, with a fake claude that shows prompts and waits. No real claude or home.
// Skipped in a sandboxed run, which has no access to tmux's socket directory.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { BacklogAdapter } from '../../src/backlog/types.js';
import { coordinatorReadyChecks } from '../../src/host/doctor.js';
import { collectStatus, humanStatus } from '../../src/runtime/commands.js';
import { coordinatorReady } from '../../src/runtime/coordinator-ready.js';
import { coordinatorPidAlive, restartCoordinator, shQuote, syncCoordinator } from '../../src/runtime/coordinator.js';
import { openDb, pidAlive } from '../../src/runtime/db.js';
import { pending } from '../../src/runtime/outbox.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { defaults } from '../helpers.js';
import { sandboxed, tmp } from './fixtures.js';

/** What the owner saw (Claude Code 2.1.357), in order. */
const PROMPTS = ['Trust this folder? host/workspace/repo', 'Adding a new directory: host/workspace', 'Adding a new directory: host/state',
  'WARNING: Claude Code running in Bypass Permissions mode. You accept all responsibility.'];

let cli: string;
beforeAll(async () => {
  cli = join(tmp('minions-ready-cli-'), 'cli.mjs');
  await build({ entryPoints: [resolve('test/fixtures/coordinator-ready-cli.ts')], outfile: cli, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'error',
    define: { __MINIONS_VERSION__: '"test"' }, banner: { js: "import { createRequire as r } from 'node:module'; const require = r(import.meta.url);" } });
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0)) await f(); });

let sockets = 0;
function world(start: { prompts?: string[]; delayMs?: number }, timeoutMs: number) {
  const root = tmp('minions-ready-');
  for (const d of ['bin', 'plugin', 'secrets', 'state', 'ws/repo', 'home', 'claude-a', 'claude-b']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'plugin', 'coordinator.md'), 'You are the coordinator.');
  writeFileSync(join(root, 'start.json'), JSON.stringify(start));
  const cfg = defaults();
  cfg.communication.channel = 'terminal';
  cfg.coordinator = { ...cfg.coordinator, permissionMode: 'bypassPermissions' };
  writeFileSync(join(root, 'config.json'), JSON.stringify(cfg));
  const bin = (name: string, script: string) => { const f = join(root, 'bin', name); writeFileSync(f, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`); chmodSync(f, 0o755); };
  bin('minions', cli);
  bin('claude', resolve('test/fixtures/fake-claude-prompts.mjs'));
  const socket = `minions-test-ready-${process.pid}-${++sockets}`;
  const env: NodeJS.ProcessEnv = {
    PATH: `${join(root, 'bin')}:${process.env.PATH}`, HOME: join(root, 'home'), TERM: 'xterm-256color', TMPDIR: process.env.TMPDIR, CLAUDE_CONFIG_DIR: join(root, 'claude-a'),
    MINIONS_STATE_DIR: join(root, 'state'), MINIONS_WORKSPACE: join(root, 'ws'), MINIONS_SECRETS_DIR: join(root, 'secrets'), MINIONS_PLUGIN_DIR: join(root, 'plugin'),
    MINIONS_CONFIG: join(root, 'config.json'), MINIONS_TMUX_SOCKET: socket, FAKE_CLAUDE_DIR: root, READY_TIMEOUT: String(timeoutMs),
  };
  const paths = runtimePaths(env);
  const db = openDb(paths.db);
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] });
  cleanups.push(async () => {
    const pid = db.coordinatorLock()?.pid;
    try { tmux('kill-server'); } catch { /* already gone */ }
    // The wrapper writes its exit record last: the temp dir is removed only after it.
    if (pid) await until('the wrapper to exit', () => !pidAlive(pid));
    db.close();
  });
  const deps = (over: NodeJS.ProcessEnv = {}) => ({ paths, env: { ...env, ...over }, activeLeases: () => [], lock: db, settleMs: 200 });
  const ready = () => { const l = db.coordinatorLock(); return coordinatorReady(paths, l && coordinatorPidAlive(l.pid, l) ? l : null, { timeoutMs }); };
  return {
    root, socket, paths, db, ready,
    start: (over?: NodeJS.ProcessEnv) => syncCoordinator(cfg, deps(over), { startDetached: true }),
    restart: (over?: NodeJS.ProcessEnv) => restartCoordinator(cfg, deps(over)),
    status: () => collectStatus({ db, config: cfg, backlog: async () => ({ listTasks: async () => [] }) as unknown as BacklogAdapter, ready }),
    screen: () => tmux('capture-pane', '-p', '-t', 'coordinator'),
    answer: (text: string) => tmux('send-keys', '-t', 'coordinator', text, 'Enter'),
    stop: () => tmux('kill-server'),
    alerts: () => pending(db, { includeWaiting: true }).filter((i) => i.key.startsWith('coordinator-waiting:')),
    log: () => (existsSync(join(root, 'log.jsonl')) ? readFileSync(join(root, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { ev: string; prompt?: string; configDir?: string }) : []),
  };
}

async function until(what: string, ok: () => boolean): Promise<void> {
  for (const end = Date.now() + 15_000; ; await new Promise((r) => setTimeout(r, 50))) {
    if (ok()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
  }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(sandboxed())('a coordinator at a Claude Code startup prompt', () => {
  it.each([['the known prompts', PROMPTS], ['an unknown prompt', ['Zorp the frobnicator before continuing']]])('%s: shown, one alert, never answered, cleared by the owner', async (_name, prompts) => {
    const w = world({ prompts }, 1_000);
    await w.start();
    await until('the first prompt', () => w.screen().includes(prompts[0]!));
    const shown = w.screen();
    await until('the alert', () => w.alerts().length > 0);
    const attach = `tmux -L ${w.socket} attach -t coordinator`;
    expect(w.alerts()).toEqual([expect.objectContaining({ kind: 'blocker', text: expect.stringContaining(attach) })]);

    const s = await w.status();
    expect(s.coordinatorReady).toMatchObject({ state: 'waiting', attach });
    expect(humanStatus(s)).toMatch(new RegExp(`coordinator: NOT READY: .*${attach}`));
    expect(coordinatorReadyChecks({ code: 0, stdout: JSON.stringify({ ok: true, data: s }) }))
      .toEqual([expect.objectContaining({ name: 'coordinator.ready', status: 'fail', hint: expect.stringContaining(attach) })]);
    // The wrapper's own lines go to its log file, not over the prompt; nothing answered it.
    await until('the wrapper log', () => existsSync(join(w.paths.logs, 'coordinator-wrapper.log')));
    expect(readFileSync(join(w.paths.logs, 'coordinator-wrapper.log'), 'utf8')).toMatch(/did not start in time/);
    expect(w.screen()).toBe(shown);
    expect(w.log().filter((l) => l.ev === 'answer')).toEqual([]);

    for (const [i, p] of prompts.entries()) {
      await until(`prompt ${i + 1}`, () => w.screen().includes(p.slice(0, 60))); // the pane is 80 columns wide
      expect(w.ready()?.state).toBe('waiting'); // an answered prompt is not a started session
      w.answer('y');
    }
    await until('ready', () => w.ready()?.state === 'ready');
    expect(humanStatus(await w.status())).not.toContain('NOT READY');
    expect(w.alerts()).toHaveLength(1);
  });

  it('a slow but healthy start is starting, then ready, without an alert', async () => {
    const w = world({ delayMs: 1_500 }, 6_000);
    await w.start();
    expect(w.ready()?.state).toBe('starting');
    await until('ready', () => w.ready()?.state === 'ready');
    await pause(Math.max(0, Date.parse(w.ready()!.since) + 6_500 - Date.now())); // past the watch's deadline
    expect(w.alerts()).toEqual([]);
  });

  it('a restart under another CLAUDE_CONFIG_DIR keeps the running one and says so; a fresh start uses the new one with a warning', async () => {
    const w = world({}, 10_000);
    const [a, b] = [join(w.root, 'claude-a'), join(w.root, 'claude-b')];
    expect((await w.start()).warning).toBeUndefined();
    await until('ready', () => w.ready()?.state === 'ready');
    const r = await w.restart({ CLAUDE_CONFIG_DIR: b });
    expect(r).toMatchObject({ action: 'restarted', warning: expect.stringContaining(`kept CLAUDE_CONFIG_DIR ${a}`) });
    await until('the second launch', () => w.log().length === 2 && w.ready()?.state === 'ready');
    expect(w.log().map((l) => l.configDir)).toEqual([a, a]);

    w.stop();
    await until('stopped', () => w.ready() === null);
    expect((await w.start({ CLAUDE_CONFIG_DIR: b })).warning).toContain(`changed from ${a} to ${b}`);
    await until('the third launch', () => w.log().length === 3 && w.ready()?.state === 'ready');
    expect(w.log().at(-1)!.configDir).toBe(b);
    expect(humanStatus(await w.status())).toContain(`warning: CLAUDE_CONFIG_DIR changed from ${a} to ${b}`);
  });
});
