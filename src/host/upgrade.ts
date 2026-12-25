// `minions upgrade` (host): moves a running host runtime onto the installed minions package without losing
// progress. Every runtime command runs through the project's minions shim; lease and pause state stay in the runtime
// DB. Decision records: docs/design/bootstrap.md "Upgrade", docs/design/host-runtime.md, host-only-runtime.md H5.
//
// Order (HOST_UPGRADE_STEPS): source phase -> preflight -> pause starts + request a drain -> wait for the leases to
// wind down -> refresh derived files -> secrets -> regenerate the shim -> workspace setup -> stop the helpers ->
// wait for the terminal coordinator's turn -> resume starts -> coordinator restart --recover -> check the helpers are back.
//
// - Starts are resumed before the coordinator restarts: its recovery prompt dispatches only when starts
//   are not paused. Starts paused by the user before the upgrade stay paused.
// - Any failure before the shim is regenerated (including a secrets failure) resumes starts and leaves the runtime
//   as is. The shim step is the point of no return: after it, every remaining step is still attempted (best effort)
//   and failures are reported.
// - A pause made by an upgrade that did not finish is remembered in <project dir>/upgrade.json with its
//   runtime `controls` event id, so a rerun resumes exactly that pause and never a later one by the user.
// - SIGINT/SIGTERM before the shim step resumes the starts this upgrade paused and prints a rerun hint;
//   after it has started it only prints the hint (the marker makes the rerun finish the job).
// - The drain request (`minions pause --starts --drain --reason upgrade`, durable in the runtime DB) makes
//   running workers commit work in progress (`wip:`) and return partial results (a PreToolUse hook in the
//   plugin); recovery re-dispatches their tasks. Resuming starts clears it; when the starts stay paused
//   (the user's pause) the finish or abort clears it with `minions resume --drain`. A runtime without
//   drain support (an older CLI) is only waited for. --timeout/--now stay the hard fallback.
// - The drain tolerates a few failed status polls (backoff), and a --now release answered with CONFLICT
//   "already ended" means the lease finished on its own.
// - Never re-clones the workspace: the repository clone, worktrees, Backlog.md tasks and runtime DB stay in place.
// - Before all of that, the optional source phase (src/host/upgrade-source.ts) runs: --from-container exports the
//   agents' branches from the runtime workspace and fast-forwards a host branch to the agents' base branch, and an
//   installed CLI that differs from the project's minions checkout is rebuilt/reinstalled (the rest then runs on the
//   new CLI) or the exact command is printed and the upgrade stops before any runtime step.
// - The `shim` step regenerates the minions shim for the installed CLI (prepareHostRuntime). The preflight refuses a
//   CLI that lives in (or links into) the agent-writable host runtime dirs: the shims run it outside the sandbox.
//   The coordinator restart (no --force) is refused while a worker lease is active, so it runs only after the drain.
// - The terminal coordinator's turn is waited for, at most TURN_WAIT_MS, then the upgrade goes on: never an error. The
//   wait comes before the resume, while nothing can start: a worker started during it would make the restart refuse.
//   The restart then does not wait again (--wait 0).
//   --timeout is for the workers only; --now waits for nothing, so not for the turn either.
// - Helpers: the detached session supervisor (`coordinator supervise`) and dispatcher (`work dispatch`)
//   outlive the coordinator restart and keep their old in-memory code (and their locks, so the new wrapper's watches
//   start nothing; an old helper may also reject the regenerated config). The `helpers` step stops them after the shim
//   and workspace steps and before the resume: identity-checked SIGTERM (pid, start time, boot id and command line of
//   the lock holder, never a bare pid), while the drain is still in effect, so coordinator sessions have already ended
//   their turn; the supervisor stops any session still running as on any SIGTERM, and the next supervisor resumes it
//   with a notice. Any respawn (the old wrapper's watch, then the restarted wrapper's) goes through the regenerated shim,
//   so it runs the installed build. Nothing running: skipped, never a failure. After the coordinator restart,
//   `helpers-check` waits (bounded) for each stopped helper to be back under a new pid, or says when it will start.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { readJsonIfExists, writeJson } from '../core/fsutil.js';
import { projectPaths } from '../core/paths.js';
import type { RunOptions, RunResult } from '../core/exec.js';
import { materializeSecrets } from './credentials.js';
import { parseEnvelope } from './transfer.js';
import type { CliCheck, SourcePhase, SourceStep, SourceStop, SyncResult } from './upgrade-source.js';
import type { StatusAllProject } from './status-all.js';
import { isChangeRequestId, ownerApproved, upgradePayloadOf } from '../runtime/change-requests.js';
import type { HelperKind, SupervisorLock } from '../runtime/db.js';
import { pollTurnEnd, READY_TIMEOUT_MS, waitingText, type CoordinatorReady } from '../runtime/coordinator-ready.js';

export const DEFAULT_UPGRADE_TIMEOUT_SEC = 1800;
/** --timeout <seconds>: a whole number >= 0 (empty is refused); default DEFAULT_UPGRADE_TIMEOUT_SEC, or 0 with --now. */
export function upgradeTimeout(raw: string | undefined, now: boolean): number {
  if (raw === undefined) return now ? 0 : DEFAULT_UPGRADE_TIMEOUT_SEC;
  const n = /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n)) throw new MinionsError('PRECONDITION', `--timeout must be a whole number of seconds (got "${raw}").`);
  return n;
}
export const UPGRADE_RELEASE_REASON = 'interrupted by minions upgrade --now (runtime upgraded); re-dispatch on recovery';

export type UpgradeStepId = 'sync' | 'cli' | 'preflight' | 'pause' | 'drain' | 'files' | 'secrets' | 'shim' | 'workspace' | 'helpers' | 'resume' | 'coordinator' | 'helpers-check';
/** The steps of an upgrade (the detached helpers are stopped before the resume and checked after the coordinator restart). */
export const HOST_UPGRADE_STEPS: readonly UpgradeStepId[] = ['sync', 'cli', 'preflight', 'pause', 'drain', 'files', 'secrets', 'shim', 'workspace', 'helpers', 'resume', 'coordinator', 'helpers-check'];

/** A detached runtime helper of the host runtime: the live holder of its lock in the runtime DB. */
export type { HelperKind };
export interface LiveHelper { kind: HelperKind; lock: SupervisorLock }
/** The host runtime's supervisor and dispatcher (src/host/upgrade-host.ts hostHelperControl; faked in tests). */
export interface HostHelperControl {
  /** The live lock holders, identity-checked (pid, start time, boot id, command line); null when the DB is unreadable. */
  live: () => LiveHelper[] | null;
  /** SIGTERM to the holder only while its identity still matches, then wait for it to exit; true once it is gone. */
  stop: (h: LiveHelper) => Promise<boolean>;
}
const HELPER_LABEL: Record<HelperKind, string> = { supervisor: 'session supervisor', dispatcher: 'dispatcher' };
/** How often the wrapper's watches look for a missing helper (src/runtime/commands.ts, supervisor.ts). */
const HELPER_WATCH: Record<HelperKind, string> = { supervisor: 'within 60 s', dispatcher: 'within 20 s' };
/** How long `helpers-check` waits for the stopped helpers to come back after the coordinator restart. */
export const DEFAULT_HELPER_WAIT_MS = 60_000;
const HELPER_POLL_MS = 2_000;
/** The restarted coordinator's own startup (recovery, probes) before it launches claude, on top of READY_TIMEOUT_MS. */
const READY_MARGIN_MS = 90_000;

/** What an upgrade drives: the host runtime (src/host/upgrade-host.ts builds it; faked in tests). */
export interface HostUpgradeTarget {
  /** Runs `minions ...` through the project's minions shim (HostRuntime.exec). */
  exec: (args: string[], opts?: RunOptions) => Promise<RunResult>;
  /** The host runtime was prepared by `minions start` (its shim exists), so its runtime DB is reachable. */
  prepared: () => Promise<boolean>;
  /** Why the CLI the shims would run is unsafe (inside or linked into the agent-writable dirs); null when it is safe. */
  cliProblem: () => Promise<string | null>;
  /** The dry-run detail of the shim step. */
  shimPlan: string;
  /** Regenerates the minions shim for the installed CLI; returns the step detail. */
  regenerate: () => Promise<string>;
  /** The detached session supervisor and dispatcher (stopped so the wrapper restarts them on the installed build). */
  helpers: HostHelperControl;
}
export type UpgradeStepStatus = 'done' | 'skipped' | 'failed' | 'planned';
export interface UpgradeStep { id: UpgradeStepId; status: UpgradeStepStatus; detail: string }

export interface LeaseInfo { id: string; task_id: string; role: string }

export interface UpgradeResult {
  projectId: string;
  dryRun: boolean;
  /** Every executed step succeeded (dry run: the plan is executable as far as can be told). */
  ok: boolean;
  steps: UpgradeStep[];
  /** Leases released by --now (their tasks are re-dispatched by the coordinator's recovery). */
  interrupted: LeaseInfo[];
  coordinator: { action?: string; running?: boolean; reason?: string; turnWait?: string } | null;
  /** Source phase (present when it ran): the --from-container fast-forward and the installed-CLI check. */
  sync?: SyncResult | null;
  cli?: CliCheck | null;
  /** The upgrade stopped before the runtime steps: run `command`, then `rerun`. */
  stopped?: SourceStop | null;
  /** The runtime steps ran on the newly installed CLI (after a rebuild/reinstall). */
  continued?: boolean;
  /** After the files step: how the plugin the runtime loads compares with the installed package (null: not checked). */
  plugin?: { matches: boolean; detail: string } | null;
  /** Open upgrade requests (proposed or failed) this successful upgrade marked `applied` (absent: none, or not read). */
  requestsApplied?: string[];
  /**
   * The helpers the `helpers` step found running and whether each one exited (`stopped`), and after the
   * coordinator restart the pid each one came back with (`back`; null: not back within the wait).
   */
  helpers?: { kind: HelperKind; pid: number; stopped: boolean; back?: number | null }[];
}

export interface UpgradeOptions {
  projectId: string;
  /** The host runtime: the shims and helpers (task-7). */
  host: HostUpgradeTarget;
  /** Seconds to wait for active leases to end (0: do not wait). */
  timeoutSec: number;
  /** Release the leases still active when the wait ends instead of aborting. */
  now?: boolean;
  dryRun?: boolean;
  /** Regenerates the runtime config and the plugin from the installed package. */
  refresh: () => Promise<string[]>;
  /** After the refresh: how the plugin on disk differs from the installed package (null: it matches). */
  checkPlugin?: () => Promise<string | null>;
  materialize?: () => Promise<unknown>;
  log?: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  pollMs?: number;
  /** How long `helpers-check` waits for the stopped helpers to come back (default DEFAULT_HELPER_WAIT_MS). */
  helperWaitMs?: number;
  /** Source phase run first (--from-container sync and the CLI check); see src/host/upgrade-source.ts. */
  source?: () => Promise<SourcePhase<UpgradeResult>>;
  /** Leaves open `--sync` requests alone instead of marking them applied (`upgrade --all`, which never syncs). */
  keepSyncRequests?: boolean;
  /** SIGINT/SIGTERM handling during the runtime steps (default: the process signals). */
  interrupt?: InterruptHooks;
}

export interface InterruptHooks {
  /** Subscribes `handler` to SIGINT and SIGTERM; returns the unsubscribe. */
  subscribe: (handler: (signal: NodeJS.Signals) => void) => () => void;
  /** Ends the process once the interrupt is handled. */
  exit: (code: number) => void;
  /** The one-line rerun hint (also in --json mode: stdout carries only the envelope). */
  notice: (msg: string) => void;
}

export const processInterrupts: InterruptHooks = {
  subscribe: (handler) => {
    const f = (s: NodeJS.Signals) => handler(s);
    process.on('SIGINT', f); process.on('SIGTERM', f);
    return () => { process.off('SIGINT', f); process.off('SIGTERM', f); };
  },
  exit: (code) => process.exit(code),
  notice: (msg) => { process.stderr.write(msg + '\n'); },
};

/** Waits between the attempts of a failed drain status poll (then the drain gives up). */
export const STATUS_RETRY_MS: readonly number[] = [2_000, 5_000, 10_000];
/** A marker without an event id owns a pause recorded within this window around its timestamp. */
const MARKER_WINDOW_MS = { before: 60_000, after: 180_000 };

interface PauseChange { id: number; at: string; value: boolean }
interface RuntimeStatus {
  paused: { intake: boolean; starts: boolean };
  activeLeases: LeaseInfo[];
  /** Last event that set each pause flag; absent from runtimes older than task-3.6. */
  pauseChanges?: { starts: PauseChange | null };
  /** Active drain request; absent from runtimes older than task-3.7. */
  draining?: { reason: string; requestedAt: string; eventId: number } | null;
  /** Whether the coordinator's Claude Code session started; absent from older runtimes and when it is not running. */
  coordinatorReady?: CoordinatorReady;
}
export const UPGRADE_DRAIN_REASON = 'upgrade';
const DRAIN_PAUSE = ['minions', 'pause', '--starts', '--drain', '--reason', UPGRADE_DRAIN_REASON, '--json'];
/** The runtime rejected --drain (a CLI from before task-3.7). */
const noDrainSupport = (e: unknown) => /unknown option/i.test(errMsg(e));
/** <project dir>/upgrade.json: the pause this upgrade made (the runtime `controls` event id when known). */
export interface UpgradeMarker { pausedStarts: boolean; at: string; eventId?: number }
const markerPath = (projectId: string) => join(projectPaths(projectId).dir, 'upgrade.json');

/**
 * True when the current starts pause is the one an earlier, unfinished upgrade recorded in its marker.
 * A pause the user made later (for example after resuming by hand) is a different `controls` event and
 * stays the user's. Runtimes that do not report pause events leave only the marker to go by.
 */
export function inheritedPause(marker: UpgradeMarker | undefined, s: RuntimeStatus | null): boolean {
  if (!marker?.pausedStarts || !s?.paused.starts) return false;
  const ch = s.pauseChanges?.starts;
  if (ch === undefined) return true;
  if (!ch || !ch.value) return false;
  if (typeof marker.eventId === 'number') return ch.id === marker.eventId;
  const t = Date.parse(ch.at), m = Date.parse(marker.at);
  return Number.isFinite(t) && Number.isFinite(m) && t >= m - MARKER_WINDOW_MS.before && t <= m + MARKER_WINDOW_MS.after;
}

const lastLine = (r: { stdout: string; stderr: string }) =>
  (r.stderr || r.stdout).trim().split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 300) ?? 'no output';
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const leaseLabel = (l: LeaseInfo) => `${l.id} (${l.task_id}, ${l.role})`;
const helperLabel = (h: LiveHelper) => `${HELPER_LABEL[h.kind]} (pid ${h.lock.pid})`;
const signalExit = (s: NodeJS.Signals) => (s === 'SIGTERM' ? 143 : 130);

/** `work release` refused because the lease already ended (CONFLICT): it finished on its own after the last poll. */
function alreadyEnded(r: { stdout: string; stderr: string }): boolean {
  const line = r.stdout.trim().split('\n').filter(Boolean).at(-1) ?? '';
  try {
    const env = JSON.parse(line) as { ok?: boolean; error?: { code?: string; message?: string } };
    if (env.ok === false) return env.error?.code === 'CONFLICT' && /already ended/.test(env.error.message ?? '');
  } catch { /* not an envelope: fall back to the human message */ }
  return /\balready ended\b/.test(r.stderr);
}

export async function runUpgrade(opts: UpgradeOptions): Promise<UpgradeResult> {
  const { projectId } = opts;
  const { host } = opts;
  const exec = (args: string[], o: RunOptions): Promise<RunResult> => host.exec(args, o);
  const where = 'the host runtime';
  const log = opts.log ?? (() => undefined);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const clock = opts.clock ?? Date.now;
  const pollMs = opts.pollMs ?? 5000;
  const steps: UpgradeStep[] = [];
  const step = (id: UpgradeStepId, status: UpgradeStepStatus, detail: string) => { steps.push({ id, status, detail }); if (!opts.dryRun) log(`${id}: ${detail}`); };
  const result: UpgradeResult = {
    projectId, dryRun: !!opts.dryRun, ok: true, steps, interrupted: [], coordinator: null,
  };

  // ---- source phase (before any runtime step) ----
  if (opts.source) {
    const s = await opts.source();
    steps.push(...s.steps);
    result.sync = s.sync; result.cli = s.cli; result.stopped = s.stop;
    if (!s.ok) result.ok = false;
    if (s.stop) { result.ok = false; return result; }
    if (s.continued) {
      // The continued CLI re-checks itself: its "matches" cli step repeats what this one just did.
      const rest = s.continued.steps.filter((x) => !(x.id === 'cli' && x.status === 'skipped') && !(x.id === 'sync' && x.status === 'skipped'));
      return { ...s.continued, steps: [...steps, ...rest], sync: s.sync, cli: s.cli, stopped: s.continued.stopped ?? null, continued: true };
    }
  }

  // Runtime status: pause state and active leases (runtime DB).
  const status = async (): Promise<RuntimeStatus> => {
    const r = await exec(['minions', 'status', '--json'], { allowFailure: true, timeoutMs: 60_000 });
    if (r.code !== 0 && !r.stdout.trim()) throw new MinionsError('INTERNAL', `status failed in ${where}: ${lastLine(r)}`);
    const d = parseEnvelope<RuntimeStatus>(r.stdout, 'status');
    return { paused: d.paused, activeLeases: d.activeLeases ?? [], ...(d.pauseChanges ? { pauseChanges: d.pauseChanges } : {}), ...(d.draining !== undefined ? { draining: d.draining } : {}), ...(d.coordinatorReady ? { coordinatorReady: d.coordinatorReady } : {}) };
  };
  const execOk = async (args: string[], what: string, timeoutMs = 120_000) => {
    const r = await exec(args, { allowFailure: true, timeoutMs });
    if (r.code !== 0) throw new MinionsError('INTERNAL', `${what} failed in ${where}: ${lastLine(r)}`);
    return r;
  };

  // ---- preflight (read-only) ----
  // "Running" means prepared (the shim reaches the runtime DB; the coordinator need not run).
  const running = await host.prepared();
  const cliProblem = running ? await host.cliProblem() : null;
  const marker = await readJsonIfExists<UpgradeMarker>(markerPath(projectId)).catch(() => undefined);
  let before: RuntimeStatus | null = null;
  let preflightError: string | null = null;
  if (!running) preflightError = 'the host runtime has not been started for this project (run `minions start --no-attach` first)';
  else if (cliProblem) preflightError = cliProblem;
  else {
    try { before = await status(); } catch (e) { preflightError = `cannot read the runtime status: ${errMsg(e)}`; }
  }
  // Starts paused by an unfinished upgrade (the very pause its marker recorded) count as ours; any other
  // pause, including one the user made after a manual resume, is the user's and stays paused.
  const inherited = inheritedPause(marker, before);
  const userPaused = !!before?.paused.starts && !inherited;

  if (opts.dryRun) {
    const p = (id: UpgradeStepId, detail: string) => step(id, 'planned', detail);
    if (preflightError) { step('preflight', 'failed', preflightError); result.ok = false; }
    else step('preflight', 'done', 'host runtime prepared; the installed CLI is outside the agent-writable dirs');
    if (!running) { step('pause', 'skipped', 'host runtime not running'); step('drain', 'skipped', 'host runtime not running'); }
    else {
      if (userPaused) step('pause', 'skipped', 'starts already paused (left paused)');
      else if (inherited) step('pause', 'skipped', 'starts still paused by an unfinished upgrade (resumed at the end)');
      else p('pause', 'pause new starts and request a drain (minions pause --starts --drain)');
      const n = before?.activeLeases.length ?? 0;
      p('drain', n === 0 ? 'no active leases' : opts.now && opts.timeoutSec === 0
        ? `release ${n} active lease(s) now and report them interrupted: ${before!.activeLeases.map(leaseLabel).join(', ')}`
        : `ask ${n} worker(s) to commit work in progress and return partial results, wait up to ${opts.timeoutSec}s, then ${opts.now ? 'release the rest (reported interrupted)' : 'abort and resume starts'}`);
    }
    p('files', 'regenerate the runtime config and plugin from the installed package');
    p('secrets', 'materialize stored tokens into the project secrets dir');
    p('shim', host.shimPlan);
    p('workspace', 'minions workspace setup (through the shim)');
    const live = running ? host.helpers.live() : null;
    const now = live === null ? 'not readable now' : live.length ? `running now: ${live.map(helperLabel).join(', ')}` : 'none running now';
    p('helpers', `stop the project's session supervisor and dispatcher if they run (${now}): identity-checked SIGTERM while the drain holds, so the coordinator wrapper restarts them on the installed build`);
    if (userPaused) step('resume', 'skipped', 'starts were paused before the upgrade; left paused'); else p('resume', 'resume new starts (minions resume --starts)');
    p('coordinator', `minions coordinator restart --recover (through the shim; refused while a worker lease is active, so only after the drain${opts.now ? '' : '; before the resume, the upgrade waits up to 10 min for the terminal coordinator\'s current turn'}), then wait until its Claude Code session started`);
    p('helpers-check', `wait up to ${Math.round((opts.helperWaitMs ?? DEFAULT_HELPER_WAIT_MS) / 1000)}s for the stopped helpers to be back under a new pid (else they start on the wrapper's next watch tick)`);
    return result;
  }

  if (preflightError) {
    step('preflight', 'failed', preflightError);
    throw new MinionsError('PRECONDITION', `Upgrade not started: ${preflightError}.`, 'Fix the cause and rerun `minions upgrade`.', { steps });
  }
  step('preflight', 'done', 'host runtime prepared; the installed CLI is outside the agent-writable dirs');
  // A marker whose pause is gone or is not ours any more is stale: drop it so it cannot claim a later pause.
  if (marker && !inherited) await rm(markerPath(projectId), { force: true });

  // From here until the shim step, a failure (or SIGINT/SIGTERM) resumes what we paused and leaves the
  // runtime as it was.
  let ownPause = inherited;
  // A drain this upgrade asked for, or one left by an earlier run: the finish or abort clears it.
  let drainRequested = !!before?.draining;
  const resume = async () => {
    await execOk(['minions', 'resume', '--starts', '--json'], 'resume');
    ownPause = false;
    drainRequested = false; // resuming starts clears the drain
    await rm(markerPath(projectId), { force: true });
  };
  /** Clears only the drain (the starts stay paused: the user's pause). */
  const clearDrain = async () => {
    await execOk(['minions', 'resume', '--drain', '--json'], 'drain clear');
    drainRequested = false;
  };
  /** Abort/interrupt clean-up: resume our pause (which clears the drain), else clear only the drain. */
  const undo = async (): Promise<string> => {
    if (ownPause) { await resume(); return 'starts resumed'; }
    if (drainRequested) { await clearDrain(); return 'drain request cleared (starts left paused)'; }
    return '';
  };

  // ---- interrupt handling ----
  const hooks = opts.interrupt ?? processInterrupts;
  let pastReturn = false;
  let interrupted: NodeJS.Signals | null = null;
  let handled: Promise<void> = Promise.resolve();
  let pausing: Promise<unknown> | null = null;
  const onSignal = (sig: NodeJS.Signals) => {
    if (interrupted) { hooks.exit(signalExit(sig)); return; } // a second signal: exit now
    interrupted = sig;
    handled = (async () => {
      if (pastReturn) {
        hooks.notice(`minions upgrade interrupted (${sig}) after the shim regeneration started; the workspace is kept. Rerun \`minions upgrade\` to finish (it resumes the starts it paused).`);
        return;
      }
      await pausing?.catch(() => undefined); // an in-flight pause must not land after the resume
      let state = 'the shims were not regenerated';
      if (ownPause || drainRequested) {
        const which = ownPause ? '--starts' : '--drain';
        try { const done = await undo(); if (done) state += done === 'starts resumed' ? ' and starts were resumed' : ` and the ${done}`; }
        catch (e) { state += `; starts are still paused (${errMsg(e)}): run \`minions resume ${which}\`,`; }
      }
      hooks.notice(`minions upgrade interrupted (${sig}): ${state}. Rerun \`minions upgrade\` to upgrade.`);
    })();
    void handled.finally(() => hooks.exit(signalExit(sig)));
  };

  const aborted = new WeakSet<object>();
  /** Stops the main flow once an interrupt was handled (the handler already resumed and printed the hint). */
  const checkpoint = async () => {
    if (!interrupted) return;
    await handled;
    const out = new MinionsError('PRECONDITION', `Upgrade interrupted (${interrupted}).`, 'Rerun `minions upgrade`.', { steps });
    aborted.add(out);
    throw out;
  };
  const abort = async (id: UpgradeStepId, e: unknown): Promise<never> => {
    if (e && typeof e === 'object' && aborted.has(e)) throw e; // already reported by an inner abort
    await checkpoint();
    if (!steps.some((s) => s.id === id)) step(id, 'failed', errMsg(e));
    if (ownPause || drainRequested) {
      const which = ownPause ? '--starts' : '--drain';
      try { step('resume', 'done', `${await undo()} after the aborted upgrade`); }
      catch (re) { step('resume', 'failed', `${errMsg(re)}; run \`minions resume ${which}\``); }
    }
    const err = e instanceof MinionsError ? e : new MinionsError('INTERNAL', errMsg(e));
    const out = new MinionsError(err.code, `Upgrade aborted at ${id}: ${err.message}`, err.hint ?? 'The shims were not regenerated; fix the cause and rerun `minions upgrade`.', { steps });
    aborted.add(out);
    throw out;
  };

  /** A drain poll that tolerates a few failed `status` calls (busy runtime DB, slow exec) before giving up. */
  const pollStatus = async (): Promise<RuntimeStatus> => {
    for (let i = 0; ; i++) {
      try { return await status(); } catch (e) {
        if (i >= STATUS_RETRY_MS.length) throw new MinionsError('INTERNAL', `the status poll failed ${i + 1} times in a row: ${errMsg(e)}`);
        log(`drain: status poll failed (${errMsg(e)}); retrying in ${STATUS_RETRY_MS[i]! / 1000}s`);
        await sleep(STATUS_RETRY_MS[i]!);
        await checkpoint();
      }
    }
  };

  /** Waits until the restarted coordinator's Claude Code session started; throws when it waits at a startup prompt. */
  const awaitReady = async (): Promise<string> => {
    const deadline = clock() + READY_TIMEOUT_MS + READY_MARGIN_MS;
    for (;;) {
      const r = (await pollStatus()).coordinatorReady;
      if (!r) return '';
      if (r.state === 'ready') return '; session ready';
      if (r.state === 'waiting' || clock() >= deadline) throw new MinionsError('PRECONDITION', `restarted, but ${waitingText(r)}`);
      await sleep(HELPER_POLL_MS);
    }
  };

  /** After the coordinator restart: each stopped helper back under a new pid within the wait, or when it will start. */
  const helpersCheck = async (ctl: HostHelperControl, stopped: NonNullable<UpgradeResult['helpers']>, restarted: boolean) => {
    const gone = stopped.filter((h) => h.stopped);
    if (!gone.length) { step('helpers-check', 'skipped', 'no helper was stopped'); return; }
    if (!restarted) {
      step('helpers-check', 'skipped', `the coordinator did not restart; its wrapper starts the ${gone.map((h) => HELPER_LABEL[h.kind]).join(' and ')} when it runs (\`minions start --no-attach\`)`);
      return;
    }
    const backPid = (live: LiveHelper[] | null, h: (typeof gone)[number]) => live?.find((l) => l.kind === h.kind && l.lock.pid !== h.pid)?.lock.pid ?? null;
    const waitMs = opts.helperWaitMs ?? DEFAULT_HELPER_WAIT_MS;
    let live: LiveHelper[] | null = null;
    for (let waited = 0; ; waited += HELPER_POLL_MS) {
      try { live = ctl.live(); } catch { live = null; }
      if (gone.every((h) => backPid(live, h) !== null) || waited >= waitMs) break;
      await sleep(HELPER_POLL_MS);
    }
    for (const h of gone) h.back = backPid(live, h);
    const back = gone.filter((h) => h.back !== null).map((h) => `${HELPER_LABEL[h.kind]} (pid ${h.back})`);
    const missing = gone.filter((h) => h.back === null);
    if (!missing.length) { step('helpers-check', 'done', `back on the installed build: ${back.join(', ')}`); return; }
    const later = missing.map((h) => `the ${HELPER_LABEL[h.kind]} ${HELPER_WATCH[h.kind]}`).join(' and ');
    step('helpers-check', 'skipped', `${back.length ? `back: ${back.join(', ')}; ` : ''}not running yet after ${Math.round(waitMs / 1000)}s: the coordinator wrapper's watch starts ${later}; check with \`minions status\``);
  };

  const runtimeSteps = async (): Promise<UpgradeResult> => {
    // ---- pause + drain ----
    if (userPaused) step('pause', 'skipped', 'starts already paused (left paused after the upgrade)');
    else if (inherited) step('pause', 'skipped', 'starts still paused by an unfinished upgrade (resumed at the end)');
    else {
      try {
        const at = new Date().toISOString();
        await writeJson(markerPath(projectId), { pausedStarts: true, at } satisfies UpgradeMarker);
        ownPause = true;
        // One call pauses starts and records the drain request; an older runtime only pauses.
        const r = await (pausing = execOk(DRAIN_PAUSE, 'pause').then((x) => { drainRequested = true; return x; }, (e: unknown) => {
          if (!noDrainSupport(e)) throw e;
          log('pause: the running runtime does not support drain requests; its workers are only waited for');
          return execOk(['minions', 'pause', '--starts', '--json'], 'pause');
        }));
        // Remember which pause event is ours, so a stale marker can never claim a later user pause.
        let eventId: number | undefined;
        try { eventId = parseEnvelope<{ pauseChanges?: { starts?: PauseChange | null } }>(r.stdout, 'pause').pauseChanges?.starts?.id; } catch { /* older runtime */ }
        if (typeof eventId === 'number') await writeJson(markerPath(projectId), { pausedStarts: true, at, eventId } satisfies UpgradeMarker);
        step('pause', 'done', drainRequested ? 'new starts paused; drain requested' : 'new starts paused');
        await checkpoint();
      } catch (e) { await abort('pause', e); }
    }
    // Starts were already paused: still ask running workers to wind down (the pause itself is kept).
    if ((userPaused || inherited) && before!.activeLeases.length && !before!.draining) {
      try {
        await (pausing = execOk(DRAIN_PAUSE, 'drain request'));
        drainRequested = true;
        log('pause: drain requested (starts were already paused)');
      } catch (e) {
        log(`pause: could not request a drain (${errMsg(e)}); the workers are only waited for`);
      }
      await checkpoint();
    }
    try {
      const deadline = clock() + opts.timeoutSec * 1000;
      let leases = before!.activeLeases;
      let shown = '';
      for (;;) {
        if (leases.length === 0) break;
        const ids = leases.map((l) => l.id).join(',');
        if (ids !== shown) { log(`${drainRequested ? 'winding down' : 'waiting for'} ${leases.length} active lease(s): ${leases.map(leaseLabel).join(', ')}`); shown = ids; }
        if (clock() >= deadline) break;
        await sleep(Math.min(pollMs, Math.max(0, deadline - clock())));
        await checkpoint();
        leases = (await pollStatus()).activeLeases;
      }
      const started = before!.activeLeases.length;
      if (leases.length === 0) step('drain', 'done', started && drainRequested ? `${started} lease(s) wound down; their tasks are re-dispatched after the upgrade` : 'no active leases');
      else if (!opts.now) {
        step('drain', 'failed', `${leases.length} lease(s) still active after ${opts.timeoutSec}s: ${leases.map(leaseLabel).join(', ')}`);
        await abort('drain', new MinionsError('PRECONDITION', `${leases.length} worker lease(s) still active after ${opts.timeoutSec}s (${leases.map((l) => l.task_id).join(', ')})`,
          'Starts were resumed and the runtime was not touched. Rerun with a longer --timeout, or with --now to release them (their tasks are re-dispatched after the upgrade).'));
      } else {
        const ended: LeaseInfo[] = [];
        for (const l of leases) {
          await checkpoint();
          const r = await exec(['minions', 'work', 'release', l.id, '--reason', UPGRADE_RELEASE_REASON, '--json'], { allowFailure: true, timeoutMs: 120_000 });
          if (r.code === 0) { result.interrupted.push({ id: l.id, task_id: l.task_id, role: l.role }); continue; }
          // The lease ended between the last poll and its release: it finished normally, nothing to interrupt.
          if (alreadyEnded(r)) { ended.push(l); continue; }
          const done = result.interrupted.length ? `; already released (re-dispatched after the upgrade): ${result.interrupted.map(leaseLabel).join(', ')}` : '';
          step('drain', 'failed', `work release ${l.id} failed: ${lastLine(r)}${done}`);
          await abort('drain', new MinionsError('INTERNAL', `work release ${l.id} failed in ${where}: ${lastLine(r)}${done}`));
        }
        const parts = [
          ...(result.interrupted.length ? [`released ${result.interrupted.length} lease(s) as interrupted: ${result.interrupted.map(leaseLabel).join(', ')}`] : []),
          ...(ended.length ? [`${ended.length} lease(s) ended on their own before the release: ${ended.map(leaseLabel).join(', ')}`] : []),
        ];
        step('drain', 'done', parts.join('; '));
      }
    } catch (e) { await abort('drain', e); }

    // ---- files ----
    try {
      const warnings = await opts.refresh();
      for (const w of warnings) log(`warning: ${w}`);
      // Report a plugin that still differs (files edited by the user are kept): the runtime loads it as is.
      let plugin = '';
      if (opts.checkPlugin) {
        const mismatch = await opts.checkPlugin().catch((e: unknown) => `could not be compared with the installed package: ${errMsg(e)}`);
        result.plugin = { matches: mismatch === null, detail: mismatch ?? 'matches the installed package' };
        plugin = `; plugin ${result.plugin.detail}`;
        if (mismatch !== null) log(`warning: plugin ${mismatch}`);
      }
      step('files', 'done', `derived files regenerated${plugin}`);
      await checkpoint();
    } catch (e) { await abort('files', e); }

    // ---- secrets + shim ----
    // A token that cannot be read now would be missing after the upgrade: stop while the runtime is unchanged.
    try {
      await (opts.materialize ?? (() => materializeSecrets(projectId)))();
      step('secrets', 'done', 'stored tokens materialized');
      await checkpoint();
    } catch (e) {
      await abort('secrets', aborted.has(e as object) ? e : new MinionsError('PRECONDITION', `a stored token is not available to the runtime: ${errMsg(e)}`,
        'The shims were not regenerated. Check the credentials with `minions doctor` (or `minions auth telegram`), then rerun `minions upgrade`.'));
    }
    pastReturn = true;
    try { step('shim', 'done', await host.regenerate()); } catch (e) {
      step('shim', 'failed', errMsg(e));
      throw new MinionsError('INTERNAL', `Upgrade failed while regenerating the host runtime shims: ${errMsg(e)}`,
        'Rerun `minions upgrade` (it also resumes the starts it paused) or `minions start --no-attach`.', { steps });
    }

    // ---- after the shim step: best effort, every step attempted ----
    const attempt = async (id: UpgradeStepId, fn: () => Promise<string>) => {
      try { step(id, 'done', await fn()); } catch (e) { step(id, 'failed', errMsg(e)); result.ok = false; }
    };
    await attempt('workspace', async () => { await execOk(['minions', 'workspace', 'setup', '--json'], 'workspace setup'); return 'state layout and runtime DB checked'; });
    // ---- stop the detached helpers (they run the old code; the wrapper restarts them on the new) ----
    const stopped: NonNullable<UpgradeResult['helpers']> = [];
    try {
      const live = host.helpers.live();
      if (live === null) step('helpers', 'skipped', 'the runtime DB is not readable; no helper stopped (if a supervisor or dispatcher still runs the old build, `minions doctor` lists it)');
      else if (!live.length) step('helpers', 'skipped', 'no session supervisor or dispatcher running');
      else {
        for (const h of live) stopped.push({ kind: h.kind, pid: h.lock.pid, stopped: await host.helpers.stop(h).catch(() => false) });
        result.helpers = stopped;
        const stuck = stopped.filter((h) => !h.stopped);
        const done = stopped.filter((h) => h.stopped).map((h) => `${HELPER_LABEL[h.kind]} (pid ${h.pid})`);
        if (stuck.length) {
          const pids = stuck.map((h) => h.pid).join(' ');
          step('helpers', 'failed', `${done.length ? `stopped ${done.join(', ')}; ` : ''}${stuck.map((h) => `${HELPER_LABEL[h.kind]} (pid ${h.pid})`).join(', ')} did not exit and keeps running the old build: check \`ps -o pid,lstart,command -p ${stuck.map((h) => h.pid).join(',')}\`, then \`kill ${pids}\``);
          result.ok = false;
        } else step('helpers', 'done', `stopped ${done.join(', ')}; the coordinator wrapper restarts them on the installed build`);
      }
    } catch (e) { step('helpers', 'failed', errMsg(e)); result.ok = false; }
    // ---- the terminal coordinator's turn, while starts are still paused ----
    let turnWait: string | undefined;
    if (!opts.now) {
      try { turnWait = await pollTurnEnd(async () => (await pollStatus()).coordinatorReady?.turnSince ?? null, { sleep, now: clock, log, pollMs }); }
      catch (e) { log(`warning: could not wait for the terminal coordinator's turn: ${errMsg(e)}`); }
    }
    const notOurs = userPaused ? 'starts were paused before the upgrade; left paused' : 'starts were not paused by the upgrade';
    if (ownPause) await attempt('resume', async () => { await resume(); return 'new starts resumed'; });
    else if (drainRequested) await attempt('resume', async () => { await clearDrain(); return `drain request cleared; ${notOurs}`; });
    else step('resume', 'skipped', notOurs);
    let restarted = false;
    await attempt('coordinator', async () => {
      const r = await exec(['minions', 'coordinator', 'restart', '--recover', '--wait', '0', '--json'], { allowFailure: true, timeoutMs: 120_000 });
      const d = parseEnvelope<NonNullable<UpgradeResult['coordinator']>>(r.stdout, 'coordinator restart');
      result.coordinator = { ...d, ...(turnWait ? { turnWait } : {}) };
      restarted = true;
      return `${d.action ?? 'unknown'} (${d.reason ?? ''})${turnWait ? `; ${turnWait}` : ''}${await awaitReady()}`;
    });
    await helpersCheck(host.helpers, stopped, restarted);
    if (result.ok) {
      const applied = await closeOpenRequests(exec, new Date(clock()).toISOString(), opts.keepSyncRequests).catch((e: unknown) => { log(`warning: upgrade requests not marked applied: ${errMsg(e)}`); return []; });
      if (applied.length) { result.requestsApplied = applied; log(`requests: marked ${applied.join(', ')} applied`); }
    }
    return result;
  };

  const off = hooks.subscribe(onSignal);
  try { return await runtimeSteps(); } finally { off(); }
}


/**
 * After a successful upgrade: the runtime's open upgrade requests (proposed, failed, or confirmed by the owner's
 * approval; recorded by the coordinator with `settings requests add upgrade`) are covered by it, so they are marked
 * `applied`. A request the host service took (confirmed with its own detail) reports its own outcome: left
 * alone. `keepSync`: `--sync` requests stay open (the upgrade synced nothing). Best effort.
 */
export async function closeOpenRequests(exec: (args: string[], o: RunOptions) => Promise<RunResult>, at: string, keepSync = false): Promise<string[]> {
  const ids = await openUpgradeRequests(exec, keepSync);
  const done: string[] = [];
  for (const id of ids) {
    const m = await exec(['minions', 'settings', 'requests', 'mark', id, '--status', 'applied', '--detail', `applied by \`minions upgrade\` on the host at ${at}`, '--json'], { allowFailure: true, timeoutMs: 60_000 });
    if (m.code === 0) done.push(id);
  }
  return done;
}

/** The runtime's open upgrade requests (proposed, failed or owner-approved), the ones a successful upgrade marks `applied`. */
export async function openUpgradeRequests(exec: (args: string[], o: RunOptions) => Promise<RunResult>, keepSync = false): Promise<string[]> {
  const r = await exec(['minions', 'settings', 'requests', '--json'], { allowFailure: true, timeoutMs: 60_000 });
  if (r.code !== 0) throw new MinionsError('INTERNAL', `settings requests failed: ${lastLine(r)}`);
  const d = parseEnvelope<{ requests?: { id?: unknown; kind?: unknown; status?: unknown; detail?: unknown; payload?: Record<string, unknown> }[] }>(r.stdout, 'settings requests');
  return (Array.isArray(d.requests) ? d.requests : [])
    .filter((q) => q.kind === 'upgrade' && (q.status === 'proposed' || q.status === 'failed' || ownerApproved(q)) && typeof q.id === 'string' && isChangeRequestId(q.id)
      && !(keepSync && upgradePayloadOf(q.payload ?? {}).sync))
    .map((q) => q.id as string);
}

export function formatUpgrade(r: UpgradeResult): string {
  const mark: Record<UpgradeStepStatus, string> = { done: 'ok  ', skipped: 'skip', failed: 'FAIL', planned: 'plan' };
  return [
    r.dryRun ? `Upgrade plan for ${r.projectId} (dry run; nothing changed):` : `Upgrade of ${r.projectId}: ${r.stopped ? 'stopped' : r.ok ? 'complete' : 'finished with failures'}.`,
    ...r.steps.map((s) => `  [${mark[s.status]}] ${s.id}: ${s.detail}`),
    ...(r.stopped ? [`Stopped before the runtime steps (nothing in the runtime changed): ${r.stopped.reason}.`, 'Run:', `  ${r.stopped.command}`, 'then:', `  ${r.stopped.rerun}`] : []),
    ...(r.continued ? ['The runtime steps ran on the newly installed CLI.'] : []),
    ...(r.interrupted.length ? [`Interrupted leases (re-dispatched by the coordinator's recovery): ${r.interrupted.map(leaseLabel).join(', ')}`] : []),
    ...(r.requestsApplied?.length ? [`Upgrade request(s) marked applied: ${r.requestsApplied.join(', ')}`] : []),
  ].join('\n');
}

// `minions upgrade` outside a repository, or with --all (docs/design/multi-project.md Part 1): the CLI source phase once, then the per-project
// upgrade (runUpgrade, unchanged) for every registered project, one after another, never two at once. Each project
// runs in its own try/catch: a failure is reported with its step and the next project still runs. A stopped runtime
// is skipped, never started; a drain that times out without --now is `busy` (runUpgrade's abort already resumed the
// starts it paused and left the runtime as it was).
export type FleetOutcome = 'upgraded' | 'already current' | 'busy' | 'skipped' | 'failed' | 'planned';
export interface FleetUpgradeProject {
  projectId: string; name: string; outcome: FleetOutcome; detail: string;
  /** failed: the step that failed (`missing`: the repository is gone; `upgrade`: no step reported). */
  step?: string;
  steps?: UpgradeStep[];
  requestsApplied?: string[];
  /** The upgrade waited for the terminal coordinator's turn: how that ended. */
  turnWait?: string;
}
export interface FleetUpgradeReport { ok: boolean; dryRun: boolean; source: SourceStep[]; stopped: SourceStop | null; projects: FleetUpgradeProject[] }
export interface FleetUpgradeOps {
  projects(): Promise<StatusAllProject[]>;
  exists(path: string): Promise<boolean>;
  currentProjectId(): Promise<string | null>;
  /** The CLI source phase (no --from-container sync, no rebuild), run once before any project; null: none. */
  source(): Promise<SourcePhase<unknown> | null>;
  /** The project's runtime is running (a stopped one is skipped, never started). */
  running(p: StatusAllProject): Promise<boolean>;
  /** Nothing to do: the runtime matches the installed minions and has no open upgrade request. */
  current(p: StatusAllProject): Promise<boolean>;
  /** The single-project upgrade for p (its project passed explicitly, never the current directory's). */
  upgrade(p: StatusAllProject): Promise<UpgradeResult>;
  log?: (msg: string) => void;
}

/** The source-phase flags belong to one checkout: refused for the whole fleet. */
export function refuseFleetFlags(o: { fromContainer?: unknown; rebuildCli?: boolean }): void {
  const bad = [o.fromContainer !== undefined ? '--from-container' : null, o.rebuildCli ? '--rebuild-cli' : null].filter(Boolean);
  if (bad.length) {
    throw new MinionsError('PRECONDITION', `${bad.join(', ')}: not available for every project at once (they belong to one checkout).`,
      'Run `minions upgrade` with them in that repository first, then `minions upgrade` outside a repository.');
  }
}

/** Current directory's project first, then by repository name. */
export function fleetOrder<T extends { projectId: string; name: string }>(list: T[], current: string | null): T[] {
  return [...list].sort((a, b) => Number(b.projectId === current) - Number(a.projectId === current) || a.name.localeCompare(b.name));
}

/** A throw of runUpgrade: `busy` when the drain timed out (and the pause was lifted), else `failed` at its step. */
function thrownOutcome(e: unknown): Pick<FleetUpgradeProject, 'outcome' | 'detail' | 'step' | 'steps'> {
  const raw = e instanceof MinionsError ? (e.details as { steps?: unknown } | undefined)?.steps : undefined;
  const steps = Array.isArray(raw) ? raw as UpgradeStep[] : undefined;
  const drain = steps?.find((s) => s.id === 'drain' && s.status === 'failed' && /still active after/.test(s.detail));
  const resume = steps?.find((s) => s.id === 'resume');
  if (drain && resume?.status !== 'failed') {
    return { outcome: 'busy', detail: `not upgraded: ${drain.detail}; ${resume ? resume.detail : 'starts were already paused'}; nothing changed (rerun later, or with --now)`, ...(steps ? { steps } : {}) };
  }
  return { outcome: 'failed', step: steps?.filter((s) => s.status === 'failed').at(-1)?.id ?? 'upgrade', detail: errMsg(e), ...(steps ? { steps } : {}) };
}

export async function runFleetUpgrade(ops: FleetUpgradeOps, opts: { dryRun?: boolean } = {}): Promise<FleetUpgradeReport> {
  const dryRun = !!opts.dryRun;
  const log = ops.log ?? (() => undefined);
  const src = await ops.source();
  const report: FleetUpgradeReport = { ok: !src || src.ok, dryRun, source: src?.steps ?? [], stopped: src?.stop ?? null, projects: [] };
  if (report.stopped) { // the installed CLI must be updated first: no project is touched
    report.ok = false;
    // --all refuses --rebuild-cli: point the rebuild at the checkout, then the plain --all rerun.
    const rerun = report.stopped.rerun.replace(/ --rebuild-cli\b/g, '');
    if (rerun !== report.stopped.rerun) report.stopped = { ...report.stopped, rerun: `minions upgrade --rebuild-cli (in the minions checkout), then ${rerun}` };
    return report;
  }
  const list = fleetOrder(await ops.projects(), await ops.currentProjectId());
  for (const p of list) {
    const add = (x: Omit<FleetUpgradeProject, 'projectId' | 'name'>) => { report.projects.push({ projectId: p.projectId, name: p.name, ...x }); if (x.outcome === 'failed') report.ok = false; };
    if (!dryRun) log(`== ${p.name} (${p.projectId}) ==`);
    try {
      if (p.error || !(await ops.exists(p.repoPath))) { add({ outcome: 'failed', step: 'missing', detail: `${p.repoPath}: ${p.error ?? 'repository not found'}` }); continue; }
      if (!(await ops.running(p))) {
        add({ outcome: 'skipped', detail: `stopped: host runtime not running; its next \`minions start\` uses the installed CLI` });
        continue;
      }
      if (await ops.current(p)) { add({ outcome: 'already current', detail: 'the running runtime matches the installed minions; no open upgrade request' }); continue; }
      const r = await ops.upgrade(p);
      const failed = r.steps.filter((s) => s.status === 'failed').at(-1);
      if (!r.ok) add({ outcome: 'failed', step: failed?.id ?? 'upgrade', detail: failed?.detail ?? 'the upgrade did not finish', steps: r.steps });
      else if (dryRun) add({ outcome: 'planned', detail: 'would be upgraded', steps: r.steps });
      else {
        add({ outcome: 'upgraded', steps: r.steps, ...(r.requestsApplied?.length ? { requestsApplied: r.requestsApplied } : {}), ...(r.coordinator?.turnWait ? { turnWait: r.coordinator.turnWait } : {}),
          detail: [r.interrupted.length ? `${r.interrupted.length} lease(s) interrupted (re-dispatched)` : '', r.requestsApplied?.length ? `request(s) ${r.requestsApplied.join(', ')} marked applied` : '', r.coordinator?.turnWait ?? ''].filter(Boolean).join('; ') || 'done' });
      }
    } catch (e) { add(thrownOutcome(e)); }
  }
  return report;
}

export function formatFleetUpgrade(r: FleetUpgradeReport): string {
  const mark: Record<UpgradeStepStatus, string> = { done: 'ok  ', skipped: 'skip', failed: 'FAIL', planned: 'plan' };
  const L = r.source.filter((s) => s.status !== 'skipped').map((s) => `[${mark[s.status]}] ${s.id}: ${s.detail}`);
  if (r.stopped) {
    L.push(`Stopped before any project (nothing changed): ${r.stopped.reason}.`, 'Run:', `  ${r.stopped.command}`, 'then:', `  ${r.stopped.rerun}`);
    return L.join('\n');
  }
  if (!r.projects.length) L.push('No projects registered on this machine (`minions init` in a repository registers one).');
  for (const p of r.projects) {
    const head = `${displayText(p.name)} (${p.projectId}): `;
    L.push(head + (p.outcome === 'failed' ? `failed at ${p.step}: ${p.detail}` : p.outcome === 'busy' ? `busy: ${p.detail}` : p.outcome === 'skipped' ? `skipped: ${p.detail}` : `${p.outcome} (${p.detail})`));
    if (r.dryRun && p.steps) L.push(...p.steps.map((s) => `  [${mark[s.status]}] ${s.id}: ${s.detail}`));
  }
  const n = (o: FleetOutcome) => r.projects.filter((p) => p.outcome === o).length;
  const counts = (['upgraded', 'planned', 'already current', 'busy', 'skipped', 'failed'] as const).filter((o) => n(o)).map((o) => `${n(o)} ${o}`);
  L.push('', `${r.dryRun ? 'Upgrade plan (dry run; nothing changed)' : 'Upgrade'}: ${counts.join(', ') || 'nothing to do'}.`);
  return L.join('\n');
}
