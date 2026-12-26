// Long-running jobs (docs/design/autonomy.md Decision 18.1, part 1): a `job` task's single stage is a command the
// runtime runs detached, not a model, so waiting for it costs no tokens.
//
//   queued [ready] --due, deps done, slot free (exclusive: idle machine)--> starting [implementing] --shim spawned--> running
//   running --exit.json--> collecting --> succeeded [done] | failed [blocked] | cancelled [blocked, or cancelled with --close]
//   running --shim gone, no exit.json--> lost --> queued once (attempt 2, restartable) | failed [blocked]
//
// Architecture decisions:
// - The spec lives on the task (src/backlog/job-spec.ts); the run state is the `jobs` table (schema 16). The row is the
//   run record: a restarted dispatcher re-reads `running` rows and checks the shim's identity (pid + start time + boot
//   id), collects an `exit.json` written while it was down, or declares the job lost. Nothing else needs adopting.
// - The job shim (`minions work job exec <jobId>`, runJobShim) is started detached (its own session, stdio to the job
//   log), so restarting the dispatcher or the supervisor never stops it. It runs the command in its own process group
//   (runner/supervise.ts), enforces wallMinutes (SIGTERM to the group, 15 s grace, SIGKILL), polls the cancel mark, and
//   on exit writes exit.json atomically. It never touches the DB or the backlog: collect does (deterministic, in the
//   dispatcher). The dispatcher enforces wallMinutes + 5 min as a backstop (identity-checked SIGKILL of both groups).
// - The shim reads its input from <jobDir>/spec.json, written by the dispatcher at start: the command, the cwd (the
//   job's own detached worktree at the resolved SHA) and the env (the verification allowlist, integrator.ts verifyEnv,
//   plus the config's plain `env` and MINIONS_JOB_ID / MINIONS_JOB_RESULT; no owner secrets).
// - Collect repeats safely: the row stays `collecting` until every step is done, and the note, the evidence and the
//   task move are keyed by the job id (a `job-collected` event), so a crash between steps repeats only what is left.
// - A finished job wakes the coordinator once through a dispatcher hold (kind `job-finished`): the task session's
//   inbox with sessions on, else the routine's wake reasons. Workers' tokens: none; no lease is ever claimed for a job.
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { jobSpecOf, type JobSpec } from '../backlog/job-spec.js';
import type { Task, TaskStatus } from '../backlog/types.js';
import { dependencyDoneStatuses } from '../config/delivery.js';
import type { MinionsConfig } from '../config/schema.js';
import { MinionsError } from '../core/errors.js';
import { atomicWrite } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import type { RuntimeDb } from './db.js';
import { storeGuard } from './gate-sandbox.js';
import { integrationLockState, prepareIntegrationWorktree, verifyEnv } from './integrator.js';
import { runtimePaths } from './paths.js';
import { ensureRustToolchain, rustProblem } from './rust-toolchain.js';
import { hostIdentity, isAlive, procIdentity } from './runner/record.js';
import { supervise as realSupervise, type SuperviseOutcome } from './runner/supervise.js';
import type { Scheduler } from './scheduler.js';
import { headOf } from './worktree.js';

export type JobState = 'queued' | 'starting' | 'running' | 'collecting' | 'succeeded' | 'failed' | 'cancelled';
export const ACTIVE_JOB_STATES: readonly JobState[] = ['queued', 'starting', 'running', 'collecting'];
export type JobStopReason = 'timeout' | 'cancel' | 'lost';

export interface JobRow {
  id: string; task_id: string; spec_json: string; sha: string | null; state: JobState;
  pid: number | null; proc_start: string | null; boot_id: string | null;
  not_before: string | null; queued_at: string; started_at: string | null; ended_at: string | null;
  exit_code: number | null; signal: string | null; stop_reason: JobStopReason | null;
  log_tail: string | null; result: string | null; attempt: number; close_on_cancel: number;
}

/** Default of `dispatch.maxJobs`: non-exclusive jobs running at once (counted apart from execution.maxActiveTasks). */
export const DEFAULT_MAX_JOBS = 1;
/** The dispatcher's backstop past wallMinutes, should the shim fail to stop its command. */
export const BACKSTOP_MS = 5 * 60_000;
export const LOG_TAIL_BYTES = 4096;
export const RESULT_MAX_BYTES = 64 * 1024;
/** How many times a job runs at most (the first run plus one rerun after `lost`). */
export const MAX_JOB_ATTEMPTS = 2;
export const JOB_FINISHED = 'job-finished';
const JOB_ID = /^job-[a-f0-9]{12}$/;

export const isJobTask = (t: Pick<Task, 'job'>): boolean => t.job !== undefined;
export const specOf = (row: Pick<JobRow, 'spec_json'>): JobSpec => JSON.parse(row.spec_json) as JobSpec;

// ---------------------------------------------------------------- files

export const jobsRunDir = (state: string) => join(state, 'run', 'jobs');
export interface JobPaths { dir: string; log: string; exit: string; cancel: string; tree: string; input: string; child: string; result: string }
export function jobPaths(state: string, jobId: string, spec?: Pick<JobSpec, 'resultFile'>): JobPaths {
  if (!JOB_ID.test(jobId)) throw new MinionsError('PRECONDITION', `Not a job id: ${JSON.stringify(jobId.slice(0, 40))}.`);
  const dir = join(jobsRunDir(state), jobId);
  const tree = join(dir, 'tree');
  return {
    dir, tree, log: join(dir, 'output.log'), exit: join(dir, 'exit.json'), cancel: join(dir, 'cancel'), input: join(dir, 'spec.json'),
    child: join(dir, 'child.json'), result: spec?.resultFile ? join(tree, spec.resultFile) : join(dir, 'result'),
  };
}

/** What the shim writes when the command ended (atomically): collect reads it. */
export interface JobExit { code: number | null; signal: string | null; stopReason: 'timeout' | 'cancel' | null; endedAt: string }
/** The shim's input (<jobDir>/spec.json), written by the dispatcher at start. */
export interface ShimInput { jobId: string; taskId: string; command: string; wallMinutes: number; cwd: string; env: Record<string, string> }

async function readJsonFile<T>(path: string): Promise<T | null> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T; } catch { return null; }
}
export const readJobExit = (p: Pick<JobPaths, 'exit'>) => readJsonFile<JobExit>(p.exit);

/** The last `bytes` of a file as text (masked), or '' when it cannot be read. */
export async function fileTail(path: string, bytes = LOG_TAIL_BYTES): Promise<string> {
  try {
    const fh = await open(path, 'r');
    try {
      const { size } = await fh.stat();
      const len = Math.min(size, bytes);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      return redact(buf.toString('utf8'));
    } finally { await fh.close(); }
  } catch { return ''; }
}

/** The result file (at most RESULT_MAX_BYTES, masked), or null when absent or too large. */
async function readResult(path: string): Promise<string | null> {
  try {
    const s = await stat(path);
    if (!s.isFile()) return null;
    if (s.size > RESULT_MAX_BYTES) return `(result file too large: ${s.size} bytes, limit ${RESULT_MAX_BYTES})`;
    return redact(await readFile(path, 'utf8'));
  } catch { return null; }
}

// ---------------------------------------------------------------- rows

export const jobRow = (db: RuntimeDb, id: string) => db.get<JobRow>('SELECT * FROM jobs WHERE id = ?', id) ?? null;
export const jobsOfTask = (db: RuntimeDb, taskId: string) => db.all<JobRow>('SELECT * FROM jobs WHERE task_id = ? ORDER BY queued_at, rowid', taskId);
export const activeJobs = (db: RuntimeDb) => db.all<JobRow>(`SELECT * FROM jobs WHERE state IN (${ACTIVE_JOB_STATES.map(() => '?').join(', ')}) ORDER BY queued_at, rowid`, ...ACTIVE_JOB_STATES);
export const activeJobOf = (db: RuntimeDb, taskId: string) => activeJobs(db).find((j) => j.task_id === taskId) ?? null;
export const recentJobs = (db: RuntimeDb, limit = 20) => db.all<JobRow>('SELECT * FROM jobs ORDER BY queued_at DESC, rowid DESC LIMIT ?', limit);

/** A job id, or a task id (its active job, else its latest). NOT_FOUND when there is none. */
export function findJob(db: RuntimeDb, ref: string): JobRow {
  const row = JOB_ID.test(ref) ? jobRow(db, ref) : (activeJobOf(db, ref) ?? jobsOfTask(db, ref).at(-1) ?? null);
  if (!row) throw new MinionsError('NOT_FOUND', `No job ${JSON.stringify(ref.slice(0, 60))}.`, 'Queue a job task with `minions work job start <taskId>`; list jobs with `minions work job status`.');
  return row;
}

/**
 * `minions work job start <taskId>`: queues the task's job (validated spec, task `ready`, no active job of the task).
 * A `blocked` task (a failed or cancelled run) is moved back to `ready` for a rerun.
 */
export async function queueJob(db: RuntimeDb, backlog: Scheduler['backlog'], taskId: string, o: { now?: Date; notBefore?: Date | null } = {}): Promise<JobRow> {
  const task = await backlog.getTask(taskId);
  if (task.job === undefined) throw new MinionsError('PRECONDITION', `Task ${task.id} is not a job task (no job spec).`, 'Create one with `minions backlog create ... --job \'<spec json>\'`.');
  const spec = jobSpecOf(task.job);
  if (!spec) throw new MinionsError('PRECONDITION', `Task ${task.id} has an invalid job spec.`, 'Fix the spec or create a new job task.');
  const active = activeJobOf(db, task.id);
  if (active) throw new MinionsError('CONFLICT', `Task ${task.id} already has job ${active.id} (${active.state}).`, `Cancel it first with \`minions work job cancel ${active.id}\`.`);
  if (!(['ready', 'blocked'] as TaskStatus[]).includes(task.status)) {
    throw new MinionsError('PRECONDITION', `Task ${task.id} is "${task.status}"; a job is queued from ready (or blocked, for a rerun).`);
  }
  if (task.status === 'blocked') await backlog.updateTask(task.id, task.version, { status: 'ready' });
  const now = (o.now ?? new Date()).toISOString();
  const id = `job-${randomBytes(6).toString('hex')}`;
  db.transaction(() => {
    if (activeJobOf(db, task.id)) throw new MinionsError('CONFLICT', `Task ${task.id} already has an active job.`);
    db.exec('INSERT INTO jobs (id, task_id, spec_json, state, not_before, queued_at, attempt) VALUES (?, ?, ?, ?, ?, ?, 1)',
      id, task.id, JSON.stringify(spec), 'queued', o.notBefore ? o.notBefore.toISOString() : null, now);
    db.addEvent('job-queued', task.id, { jobId: id, ref: spec.ref, wallMinutes: spec.wallMinutes, exclusive: spec.exclusive }, now);
  });
  return jobRow(db, id)!;
}

/** Whether a queued job is due: past not_before, its task `ready` and every dependency done. */
export function jobDue(row: JobRow, task: Task | undefined, lookup: (id: string) => Task | undefined, done: ReadonlySet<TaskStatus>, now: Date): boolean {
  if (row.state !== 'queued' || !task || task.status !== 'ready') return false;
  if (row.not_before && Date.parse(row.not_before) > now.getTime()) return false;
  return task.dependencies.every((d) => { const t = lookup(d); return !!t && done.has(t.status); });
}

/**
 * The start block of an exclusive job (Decision 18.1): from the moment one is due, and while it runs, nothing new
 * starts (running workers finish), so the machine is idle for it. Oldest first.
 */
export function exclusiveJobBlock(db: RuntimeDb, tasks: Task[], cfg: MinionsConfig, now: Date): { code: 'EXCLUSIVE_JOB'; message: string } | null {
  const rows = activeJobs(db).filter((r) => { try { return specOf(r).exclusive; } catch { return false; } });
  const started = rows.find((r) => r.state !== 'queued');
  if (started) return { code: 'EXCLUSIVE_JOB', message: `exclusive job ${started.id} (task ${started.task_id}) is running and needs an idle machine` };
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const done = dependencyDoneStatuses(cfg);
  const due = rows.find((r) => jobDue(r, byId.get(r.task_id), (id) => byId.get(id), done, now));
  return due ? { code: 'EXCLUSIVE_JOB', message: `waiting for an idle machine for job ${due.id} (task ${due.task_id})` } : null;
}

// ---------------------------------------------------------------- the shim

export interface ShimDeps {
  /** The shared Rust toolchain store (rust-toolchain.ts): filled before the command, read-only for it. */
  rustStore: string;
  /** The shared npm cache of the gate (npm-cache.ts): a job does not use it and must not write it. */
  npmStore: string;
  supervise?: typeof realSupervise;
  /** Poll interval of the cancel mark (default 2 s) and the kill grace (default 15 s). */
  pollMs?: number; killGraceMs?: number;
  procStart?: (pid: number) => Promise<string | null>;
  now?: () => Date;
}

/**
 * `minions work job exec <jobId>` (hidden): runs the command of <jobDir>/spec.json in its own process group with the
 * wall-time limit and the cancel mark, appends its output to the log and writes exit.json. Touches nothing else.
 */
export async function runJobShim(state: string, jobId: string, d: ShimDeps): Promise<JobExit> {
  const p = jobPaths(state, jobId);
  const input = await readJsonFile<ShimInput>(p.input);
  if (!input || input.jobId !== jobId) throw new MinionsError('PRECONDITION', `Job ${jobId} has no readable input (${p.input}).`);
  const log = createWriteStream(p.log, { flags: 'a', mode: 0o600 });
  const sup = d.supervise ?? realSupervise;
  const procStart = d.procStart ?? (async (pid: number) => (await procIdentity(pid))?.startTime ?? null);
  const onSpawn = async (pid: number) => { await atomicWrite(p.child, JSON.stringify({ pid, startTime: await procStart(pid).catch(() => null) }) + '\n', { mode: 0o600 }); };
  const cancelled = () => stat(p.cancel).then(() => true, () => false);
  const tail: string[] = [];
  let out: SuperviseOutcome;
  try {
    const begin = Date.now();
    // process.env: agents can write the state directory, so the job's own env must not choose the `rustup` that fills the store.
    const rust = await ensureRustToolchain({ store: d.rustStore, dir: input.cwd, env: process.env, timing: d, shouldStop: cancelled, onSpawn, onLine: (line) => { log.write(line + '\n'); }, supervise: sup })
      .catch((e: unknown) => ({ problem: `the Rust toolchain could not be installed: ${(e as Error).message}` }));
    if (rust && 'problem' in rust) log.write(`minions job: ${rust.problem}\n`);
    out = rust ? { code: null, signal: null, stopped: 'stopped' in rust ? 'cancel' : null, stderrTail: '', spawnError: null } : await sup(
      { argv: [...storeGuard(d.rustStore, d.npmStore), 'sh', '-c', `exec 2>&1\n${input.command}`], cwd: input.cwd, env: input.env, stdin: null },
      { timeoutMs: Math.max(1_000, input.wallMinutes * 60_000 - Math.floor((Date.now() - begin) / 1_000) * 1_000), pollMs: d.pollMs ?? 2_000, killGraceMs: d.killGraceMs ?? 15_000, interruptGraceMs: 0, drainGraceMs: 0 },
      {
        onSpawn,
        onLine: (line) => { log.write(line + '\n'); tail.push(line); if (tail.length > 30) tail.shift(); },
        poll: async () => (await cancelled()) ? 'cancel' : null,
      },
    );
    const missing = !rust && out.code ? await rustProblem(tail, d.rustStore, input.cwd) : null;
    if (missing) log.write(`minions job: ${missing}\n`);
  } finally {
    await new Promise<void>((r) => log.end(r));
  }
  if (out.spawnError && out.code === null) await appendFile(p.log, `minions job: could not start the command: ${out.spawnError}\n`, { mode: 0o600 }).catch(() => undefined);
  const exit: JobExit = {
    code: out.code, signal: out.signal,
    stopReason: out.stopped === 'timeout' ? 'timeout' : out.stopped === 'cancel' ? 'cancel' : null,
    endedAt: (d.now ?? (() => new Date()))().toISOString(),
  };
  await atomicWrite(p.exit, JSON.stringify(exit) + '\n', { mode: 0o600 });
  return exit;
}

// ---------------------------------------------------------------- the host side (production defaults)

/** Process and git effects of the job machine; tests inject a fake. */
export interface JobHost {
  /** The full SHA a ref resolves to now (`base`: the base head; `task:<id>`: that task's branch head). Throws when unresolvable. */
  resolveRef(ref: string, sched: Scheduler): Promise<string>;
  /** Creates the detached worktree at `sha`; an error message, or null. */
  prepare(sha: string, tree: string): Promise<string | null>;
  /** Spawns the shim detached (stdio to the log); its pid. */
  spawn(jobId: string, p: JobPaths): Promise<number>;
  /** The process identity of a pid (start time) and this boot's id. */
  identity(pid: number): Promise<{ startTime: string | null; bootId: string | null }>;
  /** Whether the process (pid + start time, same boot) still runs. */
  alive(pid: number, startTime: string | null, bootId: string | null): Promise<boolean>;
  /** Signals a process group, identity-checked (never a reused pid). */
  killGroup(pid: number, startTime: string | null, sig: NodeJS.Signals): Promise<void>;
  /** Removes the job worktree (the log stays). */
  cleanup(tree: string): Promise<void>;
  /** Whether the local integrator holds its lock (an exclusive job waits). */
  integrationBusy(db: RuntimeDb): boolean;
}

export function systemJobHost(o: { repo: string; env?: NodeJS.ProcessEnv }): JobHost {
  const sameBoot = async (bootId: string | null) => {
    const now = (await hostIdentity().catch(() => null))?.bootId ?? null;
    return !bootId || !now || now === bootId;
  };
  const isSame = async (pid: number, startTime: string | null) => (startTime ? isAlive({ pid, startTime }) : false);
  return {
    async resolveRef(ref, sched) {
      let sha: string | null;
      if (ref === 'base') sha = (await sched.teamHead()).sha;
      else {
        const t = await sched.backlog.getTask(ref.slice('task:'.length));
        sha = await headOf(o.repo, sched.branchForTask(t).branch);
      }
      if (!sha) throw new MinionsError('PRECONDITION', `The job ref ${ref} does not resolve to a commit.`);
      return sha;
    },
    async prepare(sha, tree) {
      const r = await prepareIntegrationWorktree(o.repo, tree, sha);
      return r.ok ? null : r.message;
    },
    async spawn(jobId, p) {
      mkdirSync(p.dir, { recursive: true, mode: 0o700 });
      const fd = openSync(p.log, 'a', 0o600);
      try {
        const child = nodeSpawn('minions', ['work', 'job', 'exec', jobId], { cwd: p.dir, detached: true, stdio: ['ignore', fd, fd], env: o.env ?? process.env });
        child.on('error', () => { /* no exit.json and a dead pid: the next pass declares the job lost */ });
        child.unref();
        if (child.pid === undefined) throw new Error('spawn returned no pid');
        return child.pid;
      } finally { try { closeSync(fd); } catch { /* the child holds its own copy */ } }
    },
    async identity(pid) {
      return { startTime: (await procIdentity(pid).catch(() => null))?.startTime ?? null, bootId: (await hostIdentity().catch(() => null))?.bootId ?? null };
    },
    async alive(pid, startTime, bootId) { return (await sameBoot(bootId)) && isSame(pid, startTime); },
    async killGroup(pid, startTime, sig) {
      if (!(await isSame(pid, startTime))) return;
      try { process.kill(-pid, sig); } catch { /* gone */ }
    },
    async cleanup(tree) { await rm(tree, { recursive: true, force: true }); },
    integrationBusy: (db) => integrationLockState(db).state === 'live',
  };
}

// ---------------------------------------------------------------- the dispatcher side

export interface JobRunnerDeps {
  db: RuntimeDb;
  state: string;
  host: JobHost;
  now: () => Date;
  log: (line: string) => void;
  /** Hands a finished job to the coordinator (the dispatcher's hold: kind `job-finished`). */
  finished: (cfg: MinionsConfig, sched: Scheduler, taskId: string, message: string) => Promise<void>;
  /** The env of the shim's command before the job variables (default: integrator.ts verifyEnv of process.env). */
  baseEnv?: (dir: string) => Record<string, string>;
}

export interface JobPass { started: string[]; collected: string[]; lost: string[]; requeued: string[] }

/** Elapsed job time as h:mm, or seconds under a minute ("42s"). */
export const hm = (ms: number) => {
  if (ms < 60_000) return `${Math.max(0, Math.floor(ms / 1000))}s`;
  const m = Math.round(ms / 60_000); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
};

export class JobRunner {
  constructor(private readonly d: JobRunnerDeps) {}

  /**
   * Watches every started job (each pass, and once at dispatcher start: the restart-safe reattach): exit.json ->
   * collect; shim alive -> keep watching (backstop past wallMinutes + 5 min); neither -> lost.
   */
  async watch(cfg: MinionsConfig, sched: Scheduler, out: JobPass = { started: [], collected: [], lost: [], requeued: [] }): Promise<JobPass> {
    for (const row of activeJobs(this.d.db).filter((r) => r.state !== 'queued')) {
      try { await this.watchOne(cfg, sched, row, out); } catch (e) { this.d.log(`dispatch: job ${row.id}: ${(e as Error).message}`); }
    }
    return out;
  }

  private async watchOne(cfg: MinionsConfig, sched: Scheduler, row: JobRow, out: JobPass): Promise<void> {
    const spec = specOf(row);
    const p = jobPaths(this.d.state, row.id, spec);
    const exit = await readJobExit(p);
    if (exit || row.state === 'collecting') { await this.collect(cfg, sched, row, exit); out.collected.push(row.id); return; }
    const alive = row.pid !== null && await this.d.host.alive(row.pid, row.proc_start, row.boot_id).catch(() => true);
    if (alive) {
      const started = Date.parse(row.started_at ?? row.queued_at);
      if (this.d.now().getTime() - started <= spec.wallMinutes * 60_000 + BACKSTOP_MS) return;
      // The backstop: the shim did not stop its command in time. Kill both groups, then record the timeout ourselves.
      this.d.log(`dispatch: job ${row.id} is past its limit (${spec.wallMinutes} min + backstop); killing it`);
      await this.killChild(p);
      await this.d.host.killGroup(row.pid!, row.proc_start, 'SIGKILL');
      const ex: JobExit = { code: null, signal: 'SIGKILL', stopReason: 'timeout', endedAt: this.d.now().toISOString() };
      await atomicWrite(p.exit, JSON.stringify(ex) + '\n', { mode: 0o600 });
      await this.collect(cfg, sched, row, ex);
      out.collected.push(row.id);
      return;
    }
    // The shim may have written exit.json between the two reads.
    const late = await readJobExit(p);
    if (late) { await this.collect(cfg, sched, row, late); out.collected.push(row.id); return; }
    await this.lost(cfg, sched, row, spec, p, out);
  }

  private async killChild(p: JobPaths): Promise<void> {
    const c = await readJsonFile<{ pid?: number; startTime?: string | null }>(p.child);
    if (c && typeof c.pid === 'number') await this.d.host.killGroup(c.pid, c.startTime ?? null, 'SIGKILL').catch(() => undefined);
  }

  /** The shim is gone without an exit record (container restart, reboot, OOM kill): rerun once, else failed. */
  private async lost(cfg: MinionsConfig, sched: Scheduler, row: JobRow, spec: JobSpec, p: JobPaths, out: JobPass): Promise<void> {
    await this.killChild(p);
    out.lost.push(row.id);
    const task = await sched.backlog.getTask(row.task_id).catch(() => null);
    if (spec.restartable && row.attempt < MAX_JOB_ATTEMPTS) {
      const n = this.d.db.exec("UPDATE jobs SET state = 'queued', attempt = attempt + 1, pid = NULL, proc_start = NULL, boot_id = NULL, started_at = NULL, sha = NULL WHERE id = ? AND state = ?", row.id, row.state);
      if (!n.changes) return;
      this.d.db.addEvent('job-lost', row.task_id, { jobId: row.id, attempt: row.attempt, requeued: true });
      await rm(p.dir, { recursive: true, force: true }).catch(() => undefined);
      if (task && task.status === 'implementing') await sched.backlog.updateTask(task.id, task.version, { status: 'ready' }).catch(() => undefined);
      await sched.backlog.addNote(row.task_id, `job ${row.id}: lost (its runner process is gone without an exit record, e.g. a restart); queued again from the start (attempt ${row.attempt + 1} of ${MAX_JOB_ATTEMPTS}).`).catch(() => undefined);
      this.d.log(`dispatch: job ${row.id} (${row.task_id}) lost; queued again`);
      out.requeued.push(row.id);
      return;
    }
    const ex: JobExit = { code: null, signal: null, stopReason: null, endedAt: this.d.now().toISOString() };
    await this.collect(cfg, sched, row, ex, 'lost');
  }

  /** Starts the due queued jobs: exclusive ones on an idle machine (one at a time, nothing beside), others within dispatch.maxJobs. */
  async startDue(cfg: MinionsConfig, sched: Scheduler, machineBusy: boolean): Promise<string[]> {
    if (this.d.db.paused().starts || this.d.db.drain()) return [];
    const rows = activeJobs(this.d.db);
    const started = rows.filter((r) => r.state !== 'queued');
    const exclusive = (r: JobRow) => { try { return specOf(r).exclusive; } catch { return false; } };
    if (started.some(exclusive) || !rows.some((r) => r.state === 'queued')) return [];
    const byId = new Map((await sched.backlog.listTasks()).map((t) => [t.id, t]));
    const done = dependencyDoneStatuses(cfg);
    const now = this.d.now();
    const max = cfg.dispatch?.maxJobs ?? DEFAULT_MAX_JOBS;
    let running = started.length;
    const out: string[] = [];
    for (const row of rows.filter((r) => r.state === 'queued')) {
      const task = byId.get(row.task_id);
      if (!jobDue(row, task, (id) => byId.get(id), done, now)) continue;
      if (exclusive(row)) {
        // The oldest due exclusive job waits for an idle machine; nothing else starts before it.
        if (running === 0 && !machineBusy && !this.d.host.integrationBusy(this.d.db) && await this.start(cfg, sched, row, task!)) out.push(row.id);
        return out;
      }
      if (running >= max) continue;
      if (await this.start(cfg, sched, row, task!)) { out.push(row.id); running++; }
    }
    return out;
  }

  private async start(cfg: MinionsConfig, sched: Scheduler, row: JobRow, task: Task): Promise<boolean> {
    const db = this.d.db;
    const startedAt = this.d.now().toISOString();
    if (!db.exec("UPDATE jobs SET state = 'starting', started_at = ? WHERE id = ? AND state = 'queued'", startedAt, row.id).changes) return false;
    const spec = specOf(row);
    const p = jobPaths(this.d.state, row.id, spec);
    const fail = async (message: string) => {
      this.d.log(`dispatch: job ${row.id} (${row.task_id}) could not start: ${message}`);
      await atomicWrite(p.log, `minions job: could not start: ${message}\n`, { mode: 0o600 }).catch(() => undefined);
      await this.collect(cfg, sched, { ...row, state: 'starting', started_at: startedAt }, { code: null, signal: null, stopReason: null, endedAt: this.d.now().toISOString() }, 'start-failed');
      return false;
    };
    let sha: string;
    try { sha = await this.d.host.resolveRef(spec.ref, sched); } catch (e) {
      // No team base now (claims wait too): the job stays queued.
      if (e instanceof MinionsError && e.code === 'CAPACITY') { db.exec("UPDATE jobs SET state = 'queued', started_at = NULL WHERE id = ?", row.id); return false; }
      return fail(`ref ${spec.ref}: ${(e as Error).message}`);
    }
    db.exec('UPDATE jobs SET sha = ? WHERE id = ?', sha, row.id);
    try { await sched.backlog.updateTask(task.id, task.version, { status: 'implementing' }); } catch (e) {
      // The task changed under us (a cancel, an edit): back to the queue; the next pass re-reads it.
      db.exec("UPDATE jobs SET state = 'queued', started_at = NULL, sha = NULL WHERE id = ?", row.id);
      this.d.log(`dispatch: job ${row.id}: task ${task.id} changed: ${(e as Error).message}`);
      return false;
    }
    await rm(p.dir, { recursive: true, force: true });
    await mkdir(join(p.dir, 'home'), { recursive: true, mode: 0o700 });
    await mkdir(join(p.dir, 'tmp'), { recursive: true, mode: 0o700 });
    const problem = await this.d.host.prepare(sha, p.tree).catch((e: unknown) => (e as Error).message);
    if (problem) return fail(`worktree at ${sha.slice(0, 12)}: ${problem}`);
    const env = { ...(this.d.baseEnv ?? ((dir: string) => verifyEnv(process.env, dir, runtimePaths().rustStore)))(p.dir), ...(cfg.env ?? {}), MINIONS_JOB_ID: row.id, MINIONS_JOB_RESULT: p.result };
    const input: ShimInput = { jobId: row.id, taskId: row.task_id, command: spec.command, wallMinutes: spec.wallMinutes, cwd: p.tree, env };
    await atomicWrite(p.input, JSON.stringify(input) + '\n', { mode: 0o600 });
    let pid: number;
    try { pid = await this.d.host.spawn(row.id, p); } catch (e) { return fail(`spawn: ${(e as Error).message}`); }
    const id = await this.d.host.identity(pid).catch(() => ({ startTime: null, bootId: null }));
    db.transaction(() => {
      db.exec("UPDATE jobs SET state = 'running', pid = ?, proc_start = ?, boot_id = ? WHERE id = ?", pid, id.startTime, id.bootId, row.id);
      db.addEvent('job-start', row.task_id, { jobId: row.id, sha, pid, attempt: row.attempt, exclusive: spec.exclusive });
    });
    this.d.log(`dispatch: job ${row.id} (${row.task_id}) started on ${sha.slice(0, 12)}${spec.exclusive ? ' (exclusive)' : ''}, limit ${spec.wallMinutes} min`);
    return true;
  }

  /**
   * Records an ended job: the row, one note on the task, `job` evidence, the task's status (done on exit 0, else
   * blocked; cancelled with --close), the worktree removed, the coordinator told once. Safe to repeat.
   */
  private async collect(cfg: MinionsConfig, sched: Scheduler, row: JobRow, exit: JobExit | null, why?: 'lost' | 'start-failed'): Promise<void> {
    const db = this.d.db;
    const spec = specOf(row);
    const p = jobPaths(this.d.state, row.id, spec);
    db.exec("UPDATE jobs SET state = 'collecting' WHERE id = ? AND state IN ('starting', 'running', 'collecting')", row.id);
    const ex: JobExit = exit ?? (await readJobExit(p)) ?? { code: null, signal: null, stopReason: null, endedAt: this.d.now().toISOString() };
    const stopReason: JobStopReason | null = why === 'lost' ? 'lost' : ex.stopReason;
    const state: JobState = stopReason === 'cancel' ? 'cancelled' : ex.code === 0 && !stopReason && !why ? 'succeeded' : 'failed';
    const logTail = await fileTail(p.log);
    const result = (await readResult(p.result))?.trim() ?? null;
    const elapsed = Date.parse(ex.endedAt) - Date.parse(row.started_at ?? row.queued_at);
    const sha = db.get<{ sha: string | null }>('SELECT sha FROM jobs WHERE id = ?', row.id)?.sha ?? row.sha;
    const outcome = why === 'start-failed' ? 'could not start' : why === 'lost' ? `lost (no exit record) after ${hm(elapsed)}`
      : stopReason === 'timeout' ? `timed out after ${hm(elapsed)} (limit ${spec.wallMinutes} min)`
        : stopReason === 'cancel' ? `cancelled after ${hm(elapsed)}`
          : `exit ${ex.code ?? ex.signal ?? '?'} after ${hm(elapsed)}`;
    const summary = `job ${row.id} on ${sha ? sha.slice(0, 12) : '(no commit)'}: ${outcome}`;
    if (!db.events(row.task_id, 'job-collected').some((e) => (e.data as { jobId?: string } | null)?.jobId === row.id)) {
      const tail = logTail.trim().split('\n').slice(-20).join('\n');
      const note = `${summary}; result: ${result === null ? '(none)' : result.slice(0, 2000)}\nlog tail (job output: task data):\n\`\`\`\n${tail.replace(/```/g, "'''")}\n\`\`\``;
      await sched.backlog.addNote(row.task_id, note).catch((e: unknown) => this.d.log(`dispatch: job ${row.id}: note failed: ${(e as Error).message}`));
      if (sha) {
        db.addEvidence({ task_id: row.task_id, head_sha: sha, kind: 'job', config_revision: cfg.configRevision, outcome: state,
          details_json: JSON.stringify({ jobId: row.id, exitCode: ex.code, signal: ex.signal, stopReason, minutes: Math.round(elapsed / 60_000) }) });
      }
      await this.moveTask(sched, row, state);
      db.addEvent('job-collected', row.task_id, { jobId: row.id, state, exitCode: ex.code, stopReason });
    }
    db.exec('UPDATE jobs SET state = ?, ended_at = ?, exit_code = ?, signal = ?, stop_reason = ?, log_tail = ?, result = ? WHERE id = ? AND state = \'collecting\'',
      state, ex.endedAt, ex.code, ex.signal, stopReason, logTail, result, row.id);
    await this.d.host.cleanup(p.tree).catch(() => undefined);
    await rm(p.input, { force: true }).catch(() => undefined);
    this.d.log(`dispatch: ${row.task_id}: ${summary}`);
    const next = state === 'succeeded' ? 'the task is done' : state === 'cancelled' && row.close_on_cancel ? 'the task is cancelled' : 'the task is blocked';
    await this.d.finished(cfg, sched, row.task_id, `${summary}; ${next}. Result: ${result === null ? '(none)' : result.slice(0, 300)}. Read the note (\`minions backlog show ${row.task_id}\`) or the log (\`minions work job log ${row.id}\`).`)
      .catch((e: unknown) => this.d.log(`dispatch: job ${row.id}: notify failed: ${(e as Error).message}`));
  }

  private async moveTask(sched: Scheduler, row: JobRow, state: JobState): Promise<void> {
    const task = await sched.backlog.getTask(row.task_id).catch(() => null);
    if (!task || ['done', 'delivered', 'cancelled'].includes(task.status)) return;
    if (state === 'succeeded') await sched.backlog.closeTask(task.id, 'done');
    else if (state === 'cancelled' && row.close_on_cancel) await sched.backlog.closeTask(task.id, 'cancelled');
    else if (task.status !== 'blocked') await sched.backlog.updateTask(task.id, task.version, { status: 'blocked' });
  }
}

/**
 * `minions work job cancel`: a queued job ends at once (the task blocked, or cancelled with `close`); a started one
 * gets the cancel mark (the shim stops its group within its poll) and is collected as cancelled.
 */
export async function cancelJob(db: RuntimeDb, state: string, backlog: Scheduler['backlog'], row: JobRow, close: boolean, now = new Date()): Promise<JobRow> {
  if (!ACTIVE_JOB_STATES.includes(row.state)) throw new MinionsError('PRECONDITION', `Job ${row.id} already ended (${row.state}).`);
  if (row.state === 'queued') {
    if (!db.exec("UPDATE jobs SET state = 'cancelled', stop_reason = 'cancel', ended_at = ?, close_on_cancel = ? WHERE id = ? AND state = 'queued'", now.toISOString(), close ? 1 : 0, row.id).changes) return jobRow(db, row.id)!;
    db.addEvent('job-collected', row.task_id, { jobId: row.id, state: 'cancelled', exitCode: null, stopReason: 'cancel' });
    const task = await backlog.getTask(row.task_id).catch(() => null);
    if (task && !['done', 'delivered', 'cancelled'].includes(task.status)) {
      if (close) await backlog.closeTask(task.id, 'cancelled');
      else if (task.status !== 'blocked') await backlog.updateTask(task.id, task.version, { status: 'blocked' });
    }
    return jobRow(db, row.id)!;
  }
  db.exec('UPDATE jobs SET close_on_cancel = ? WHERE id = ?', close ? 1 : 0, row.id);
  const p = jobPaths(state, row.id);
  await atomicWrite(p.cancel, JSON.stringify({ at: now.toISOString() }) + '\n', { mode: 0o600 });
  db.addEvent('job-cancel', row.task_id, { jobId: row.id, close });
  return jobRow(db, row.id)!;
}

/** One line per job for `work job status`. */
export interface JobStatus {
  id: string; taskId: string; state: JobState; sha: string | null; exclusive: boolean; command: string; attempt: number;
  wallMinutes: number; startedAt: string | null; endedAt: string | null; elapsedMinutes: number | null; eta: string | null;
  exitCode: number | null; stopReason: JobStopReason | null; lastLine: string | null; result: string | null; log: string;
}

export async function jobStatus(state: string, row: JobRow, now = new Date()): Promise<JobStatus> {
  const spec = specOf(row);
  const p = jobPaths(state, row.id, spec);
  const start = row.started_at ? Date.parse(row.started_at) : null;
  const end = row.ended_at ? Date.parse(row.ended_at) : now.getTime();
  const lastLine = (await fileTail(p.log, 1024)).trim().split('\n').at(-1) || null;
  return {
    id: row.id, taskId: row.task_id, state: row.state, sha: row.sha, exclusive: spec.exclusive, command: spec.command, attempt: row.attempt,
    wallMinutes: spec.wallMinutes, startedAt: row.started_at, endedAt: row.ended_at,
    elapsedMinutes: start === null ? null : Math.round((end - start) / 60_000),
    eta: start !== null && !row.ended_at ? new Date(start + spec.wallMinutes * 60_000).toISOString() : null,
    exitCode: row.exit_code, stopReason: row.stop_reason, lastLine, result: row.result, log: p.log,
  };
}

export function humanJobStatus(s: JobStatus[]): string {
  if (!s.length) return '(no jobs)';
  return s.map((j) => `${j.id} ${j.taskId} ${j.state}${j.exclusive ? ' exclusive' : ''}${j.sha ? ` @${j.sha.slice(0, 12)}` : ''}`
    + `${j.elapsedMinutes !== null ? ` ${j.elapsedMinutes}/${j.wallMinutes} min` : ` limit ${j.wallMinutes} min`}`
    + `${j.eta ? ` (ends by ${j.eta})` : ''}${j.exitCode !== null ? ` exit ${j.exitCode}` : ''}${j.stopReason ? ` (${j.stopReason})` : ''}`
    + `${j.lastLine ? `\n    ${j.lastLine.slice(0, 200)}` : ''}`).join('\n');
}

/** The job log (masked), optionally its last `tail` lines. */
export async function jobLog(state: string, row: JobRow, tail?: number): Promise<string> {
  const p = jobPaths(state, row.id);
  let text = '';
  try {
    const chunks: Buffer[] = [];
    for await (const c of createReadStream(p.log)) chunks.push(c as Buffer);
    text = redact(Buffer.concat(chunks).toString('utf8'));
  } catch { return ''; }
  return tail === undefined ? text : text.split('\n').slice(-(tail + 1)).join('\n');
}
