// Whether the terminal coordinator got past Claude Code's startup prompts (task-261). Claude Code can stop at a prompt
// nobody sees (trust this folder, an added directory, bypass permissions) while the wrapper, its lock and the tmux
// session all look healthy.
//
// Architecture decisions:
// - The signal is positive: the terminal session's SessionStart hook (`minions hook session-start`) writes
//   <state>/coordinator-ready.json with this launch's start id. Prompt texts are never matched (they change between
//   Claude Code versions) and never answered in the terminal. What the owner already decided is passed on before the
//   launch (startup-prompts.ts).
// - A launch that is not ready READY_TIMEOUT_MS after claude was spawned is `waiting`. The wrapper then queues one
//   notification (dedup key: the start id); status, doctor and the upgrade read the same two files.
// - The CLAUDE_CONFIG_DIR of the last launch is kept outside the agent-writable state dir on the host (runtimePaths
//   coordinatorConfigDir): a restart passes it to claude, so an agent must not be able to choose it.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { atomicWrite } from '../core/fsutil.js';
import type { CoordinatorLock } from './db.js';
import type { EnqueueInput } from './outbox.js';
import type { RuntimePaths } from './paths.js';

/** The start id of a launch, in the terminal session's environment (its SessionStart hook reports it back). */
export const START_ID_ENV = 'MINIONS_COORDINATOR_START_ID';
/** From spawning claude to a started session; a slow start under load stays below it. */
export const READY_TIMEOUT_MS = 90_000;
const RETRY_MS = 30_000;

const readJson = (path: string): Record<string, unknown> | null => {
  try { const v = JSON.parse(readFileSync(path, 'utf8')) as unknown; return v && typeof v === 'object' ? v as Record<string, unknown> : null; } catch { return null; }
};

/** SessionStart of the terminal session: this launch is ready. False without a start id (not a coordinator launch). */
export async function markReady(paths: Pick<RuntimePaths, 'coordinatorReady'>, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const startId = env[START_ID_ENV];
  if (!startId) return false;
  await atomicWrite(paths.coordinatorReady, JSON.stringify({ version: 1, startId, at: new Date().toISOString() }) + '\n');
  return true;
}

export const isReady = (paths: Pick<RuntimePaths, 'coordinatorReady'>, startId: string): boolean => readJson(paths.coordinatorReady)?.startId === startId;

export const attachCommand = (paths: Pick<RuntimePaths, 'tmuxSocket'>): string => `tmux ${paths.tmuxSocket ? `-L ${paths.tmuxSocket} ` : ''}attach -t coordinator`;

// ---------------------------------------------------------------- CLAUDE_CONFIG_DIR

export interface ConfigDirChange { from: string | null; to: string | null }

/** Unset and `~/.claude` differ for Claude Code (where .claude.json lives), so unset stays null. */
const configDirOf = (env: NodeJS.ProcessEnv): string | null => (env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : null);
const validDir = (v: unknown): v is string | null => v === null || (typeof v === 'string' && isAbsolute(v));

/** How `env` differs from the config dir of the last launch; null when it does not, or no launch recorded one. */
export function configDirChange(paths: Pick<RuntimePaths, 'coordinatorConfigDir'>, env: NodeJS.ProcessEnv): ConfigDirChange | null {
  const from = readJson(paths.coordinatorConfigDir)?.dir;
  const to = configDirOf(env);
  return validDir(from) && from !== to ? { from, to } : null;
}

/** Records the config dir of this launch, with the previous one when it changed (status shows it until the next launch). */
export async function recordConfigDir(paths: Pick<RuntimePaths, 'coordinatorConfigDir'>, env: NodeJS.ProcessEnv): Promise<void> {
  const change = configDirChange(paths, env);
  await atomicWrite(paths.coordinatorConfigDir, JSON.stringify({ version: 1, dir: configDirOf(env), ...(change ? { changedFrom: change.from } : {}) }) + '\n');
}

/** `env` with the config dir `dir` (null: unset). */
export function withConfigDir(env: NodeJS.ProcessEnv, dir: string | null): NodeJS.ProcessEnv {
  const { CLAUDE_CONFIG_DIR: _, ...rest } = env;
  return dir === null ? rest : { ...rest, CLAUDE_CONFIG_DIR: dir };
}

const dirName = (d: string | null) => d ?? 'the default (~/.claude)';
export const configDirChanged = (c: ConfigDirChange): string =>
  `CLAUDE_CONFIG_DIR changed from ${dirName(c.from)} to ${dirName(c.to)}: Claude Code keeps its login and trusted folders per config directory, so it may ask again`;
export const configDirKept = (c: ConfigDirChange): string =>
  `kept CLAUDE_CONFIG_DIR ${dirName(c.from)} of the running coordinator (this command has ${dirName(c.to)}); to change it, run \`minions down\`, then \`minions start\` with the new one`;

// ---------------------------------------------------------------- status

export interface CoordinatorReady {
  /** `starting`: claude has not reported a session yet; `waiting`: not within the timeout, so most likely at a prompt. */
  state: 'ready' | 'starting' | 'waiting';
  since: string;
  attach: string;
  /** This launch uses another CLAUDE_CONFIG_DIR than the one before. */
  configDirChange?: ConfigDirChange;
}

/** The running coordinator's readiness (`lock`: its live lock, else null); null when it is not running or was started by a minions without start ids. */
export function coordinatorReady(paths: Pick<RuntimePaths, 'coordinatorReady' | 'coordinatorLaunch' | 'coordinatorConfigDir' | 'tmuxSocket'>, lock: Pick<CoordinatorLock, 'pid' | 'acquiredAt'> | null,
  o: { now?: number; timeoutMs?: number } = {}): CoordinatorReady | null {
  if (!lock) return null;
  const attach = attachCommand(paths);
  const rec = readJson(paths.coordinatorLaunch);
  // The wrapper holds the lock but has not launched claude yet.
  if (rec?.pid !== lock.pid) return { state: 'starting', since: lock.acquiredAt, attach };
  if (typeof rec.startId !== 'string' || typeof rec.startedAt !== 'string') return null;
  const dirs = readJson(paths.coordinatorConfigDir);
  const change = dirs && validDir(dirs.changedFrom) && validDir(dirs.dir) ? { configDirChange: { from: dirs.changedFrom, to: dirs.dir } } : {};
  const state = isReady(paths, rec.startId) ? 'ready' : (o.now ?? Date.now()) - Date.parse(rec.startedAt) >= (o.timeoutMs ?? READY_TIMEOUT_MS) ? 'waiting' : 'starting';
  return { state, since: rec.startedAt, attach, ...change };
}

export const waitingText = (r: Pick<CoordinatorReady, 'since' | 'attach'>): string =>
  `the coordinator's Claude Code (launched ${r.since}) has not started its session; it most likely waits for your answer at a startup prompt (folder trust, added directory, permission mode, login). Attach and answer: ${r.attach}`;

export function humanReady(r: CoordinatorReady): string[] {
  return [
    ...(r.state === 'waiting' ? [`coordinator: NOT READY: ${waitingText(r)}`] : r.state === 'starting' ? [`coordinator: starting since ${r.since}`] : []),
    ...(r.configDirChange ? [`warning: ${configDirChanged(r.configDirChange)}`] : []),
  ];
}

// ---------------------------------------------------------------- the wrapper's watch

/** The one alert of a launch (the outbox drops a second one with the same key). */
export function waitingNotice(startId: string, r: Pick<CoordinatorReady, 'since' | 'attach' | 'configDirChange'>): EnqueueInput {
  const text = waitingText(r);
  return { key: `coordinator-waiting:${startId}`, kind: 'blocker',
    text: `${text[0]!.toUpperCase()}${text.slice(1)}${r.configDirChange ? `\n${configDirChanged(r.configDirChange)}.` : ''}` };
}

export interface ReadyWatchDeps {
  ready: () => boolean;
  /** Queues the alert; a throw (a busy DB) is tried again. */
  alert: () => void;
  timeoutMs?: number;
  timer?: (fn: () => void, ms: number) => () => void;
  log?: (line: string) => void;
}
const realTimer = (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); };

/** Alerts once when the launch is not ready after the timeout. Returns its stop function. */
export function startReadyWatch(d: ReadyWatchDeps): () => void {
  const timer = d.timer ?? realTimer;
  const check = () => {
    if (d.ready()) return;
    try { d.alert(); } catch (e) {
      d.log?.(`minions: could not queue the startup prompt alert: ${(e as Error).message.slice(0, 300)}`);
      cancel = timer(check, RETRY_MS);
    }
  };
  let cancel = timer(check, d.timeoutMs ?? READY_TIMEOUT_MS);
  return () => cancel();
}

// ---------------------------------------------------------------- the wrapper's output

/** The wrapper's log: the terminal until claude owns the screen, then `file` (a line there would cover claude's prompt). */
export function wrapperLog(file: string, terminal: (line: string) => void = (l) => { process.stderr.write(l + '\n'); }): { log: (line: string) => void; claudeRuns: (running: boolean) => void } {
  let running = false;
  return {
    log: (line) => {
      if (!running) { terminal(line); return; }
      try { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); } catch { /* never on claude's screen */ }
    },
    claudeRuns: (r) => { running = r; },
  };
}
