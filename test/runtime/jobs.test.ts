// Long-running jobs (docs/design/autonomy.md Decision 18.1): a job task's command runs detached under the dispatcher
// with no worker and no tokens, is limited by wallMinutes, is recorded by a deterministic collect step, respects the
// exclusive flag and survives a dispatcher restart. A fake JobHost stands in for the shim process and git.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { JOB_LABEL, parseJobSpec, type JobSpec } from '../../src/backlog/job-spec.js';
import { composeDescription, toTask } from '../../src/backlog/backlogmd.js';
import type { MinionsConfig } from '../../src/config/schema.js';
import { Dispatcher, readHolds, type DispatchHold } from '../../src/runtime/dispatcher.js';
import { storeGuard } from '../../src/runtime/gate-sandbox.js';
import { helperKindOf } from '../../src/host/helper-orphans.js';
import { preBashHook } from '../../src/runtime/hooks.js';
import {
  BACKSTOP_MS, cancelJob, findJob, hm, jobPaths, jobRow, queueJob, runJobShim, systemJobHost, type JobExit, type JobHost, type ShimInput,
} from '../../src/runtime/jobs.js';
import type { SuperviseOutcome } from '../../src/runtime/runner/supervise.js';
import { capacityOf, Scheduler } from '../../src/runtime/scheduler.js';
import { saveTeam } from '../../src/runtime/team-base.js';
import type { Task } from '../../src/backlog/types.js';
import { commitFile, gitSync, makeDefaultEnv, tmp } from './fixtures.js';
// Unit tier: git runs on the in-memory fake (./fake-git.ts); the job shim is never spawned (FakeHost).
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

const SPEC = (over: Partial<JobSpec> = {}): JobSpec => ({ command: 'npm run bench', ref: 'base', wallMinutes: 60, exclusive: false, restartable: true, ...over });

/** The shim and git, faked: `procs` are the live shim (and command) process groups. */
class FakeHost implements JobHost {
  procs = new Set<number>();
  kills: { pid: number; sig: string }[] = [];
  spawned: string[] = [];
  integration = false;
  private next = 1000;
  constructor(private readonly sha: string) {}
  async resolveRef(..._: Parameters<JobHost['resolveRef']>) { return this.sha; }
  async prepare(_sha: string, tree: string) { mkdirSync(tree, { recursive: true }); return null; }
  async spawn(jobId: string) { const pid = this.next++; this.procs.add(pid); this.spawned.push(jobId); return pid; }
  async identity(pid: number) { return { startTime: `start-${pid}`, bootId: 'boot-1' }; }
  async alive(pid: number) { return this.procs.has(pid); }
  async killGroup(pid: number, _start: string | null, sig: NodeJS.Signals) { this.kills.push({ pid, sig }); this.procs.delete(pid); }
  async cleanup() { /* the tree stays for inspection */ }
  integrationBusy() { return this.integration; }
}

function setup(mutate?: (c: MinionsConfig) => void) {
  const env = makeDefaultEnv((c) => { c.execution.maxActiveTasks = 2; mutate?.(c); });
  const host = new FakeHost(env.baseSha);
  const notified: DispatchHold[] = [];
  let now = new Date('2026-11-14T10:00:00Z');
  const state = join(env.root, 'state');
  const paths = { briefs: join(state, 'briefs'), results: join(state, 'results'), state };
  const dispatcher = () => new Dispatcher({
    db: env.db, paths, config: async () => structuredClone(env.config),
    scheduler: async (cfg) => new Scheduler({ db: env.db, backlog: env.backlog, config: cfg, layout: env.layout, handoff: paths, now: () => now }),
    launch: async () => ({ done: new Promise(() => undefined), pid: () => 1, sessionId: () => null }),
    taskStatus: async (_s, id) => (await env.backlog.getTask(id)).status, notify: (h) => { notified.push(h); },
    jobs: host, now: () => now,
  });
  return {
    env, host, notified, state, dispatcher,
    advance: (ms: number) => { now = new Date(now.getTime() + ms); },
    now: () => now,
    jobTask: (id: string, spec: JobSpec = SPEC(), over: Partial<Task> = {}) =>
      env.backlog.add({ id, title: `Job ${id}`, status: 'ready', labels: [JOB_LABEL], job: spec, ...over }),
    /** The shim's end: output, a result file, and exit.json. */
    finish: (jobId: string, exit: Partial<JobExit>, o: { log?: string; result?: string; spec?: JobSpec } = {}) => {
      const p = jobPaths(state, jobId, o.spec);
      writeFileSync(p.log, o.log ?? 'working\nscore +12.3 elo\n');
      if (o.result !== undefined) writeFileSync(p.result, o.result);
      writeFileSync(p.exit, JSON.stringify({ code: 0, signal: null, stopReason: null, endedAt: now.toISOString(), ...exit }));
      const row = jobRow(env.db, jobId)!;
      if (row.pid !== null) host.procs.delete(row.pid);
    },
  };
}

describe('job spec', () => {
  it('validates limits, ref and keys, with defaults for exclusive and restartable', () => {
    expect(parseJobSpec('{"command":"make sprt","ref":"task:task-12","wallMinutes":600}')).toEqual({ command: 'make sprt', ref: 'task:task-12', wallMinutes: 600, exclusive: false, restartable: true });
    for (const bad of [
      { command: 'x', ref: 'base', wallMinutes: 4 },
      { command: 'x', ref: 'base', wallMinutes: 2881 },
      { command: 'x', ref: 'main', wallMinutes: 60 },
      { command: 'x', ref: 'base', wallMinutes: 60, log: '/etc/passwd' },
      { command: 'x', ref: 'base', wallMinutes: 60, resultFile: '../out.json' },
      { command: 'x', ref: 'base', wallMinutes: 60, resultFile: '/tmp/out.json' },
      { command: 'a\0b', ref: 'base', wallMinutes: 60 },
      { command: 'x'.repeat(4097), ref: 'base', wallMinutes: 60 },
      { ref: 'base', wallMinutes: 60 },
    ]) expect(() => parseJobSpec(bad), JSON.stringify(bad).slice(0, 80)).toThrow(/Invalid job spec/);
    expect(() => parseJobSpec('{not json')).toThrow(/not valid JSON/);
  });

  it('round-trips through the task meta block; an invalid spec reads as null (never a worker task)', () => {
    const raw = (meta: Record<string, unknown>) => ({ id: 'TASK-7', title: 'T', status: 'To Do', description: composeDescription('Run it.', meta) });
    expect(toTask(raw({ job: SPEC({ exclusive: true }) }) as never).job).toEqual(SPEC({ exclusive: true }));
    expect(toTask(raw({ job: { command: 'x' } }) as never).job).toBeNull();
    expect(toTask(raw({}) as never).job).toBeUndefined();
  });
});

describe('jobs: run detached, collect, zero worker tokens', () => {
  it('starts a queued job without a lease, then collects exit 0: note, evidence, task done, coordinator told once', async () => {
    const s = setup();
    s.jobTask('task-1', SPEC({ resultFile: 'out/result.json' }));
    const row = await queueJob(s.env.db, s.env.backlog, 'task-1', { now: s.now() });
    const disp = s.dispatcher();
    const r1 = await disp.pass();
    expect(r1.jobs?.started).toEqual([row.id]);
    expect(r1.started).toEqual([]); // no worker for a job task
    expect(s.env.backlog.status('task-1')).toBe('implementing');
    expect(jobRow(s.env.db, row.id)).toMatchObject({ state: 'running', sha: s.env.baseSha, pid: 1000, proc_start: 'start-1000', boot_id: 'boot-1' });
    // The shim's input: cwd is the job's own worktree, env the allowlist plus the job variables (no owner secrets).
    const p = jobPaths(s.state, row.id, SPEC({ resultFile: 'out/result.json' }));
    const input = JSON.parse(readFileSync(p.input, 'utf8')) as ShimInput;
    expect(input).toMatchObject({ jobId: row.id, command: 'npm run bench', wallMinutes: 60, cwd: p.tree });
    expect(input.env).toMatchObject({ CI: '1', MINIONS_JOB_ID: row.id, MINIONS_JOB_RESULT: join(p.tree, 'out', 'result.json') });
    expect(Object.keys(input.env).some((k) => /TOKEN|SECRET|ANTHROPIC|GH_/.test(k))).toBe(false);

    // Waiting costs nothing: further passes only check the shim.
    s.advance(30 * 60_000);
    expect((await disp.pass()).jobs).toMatchObject({ started: [], collected: [], lost: [] });

    mkdirSync(join(p.tree, 'out'), { recursive: true });
    s.finish(row.id, { code: 0 }, { result: '{"elo": 12.3}\n', spec: SPEC({ resultFile: 'out/result.json' }) });
    expect((await disp.pass()).jobs?.collected).toEqual([row.id]);
    expect(jobRow(s.env.db, row.id)).toMatchObject({ state: 'succeeded', exit_code: 0, result: '{"elo": 12.3}' });
    expect(jobRow(s.env.db, row.id)!.log_tail).toContain('score +12.3 elo');
    expect(s.env.backlog.status('task-1')).toBe('done');
    const notes = s.env.backlog.notes.filter((n) => n.id === 'task-1');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toMatch(new RegExp(`^job ${row.id} on ${s.env.baseSha.slice(0, 12)}: exit 0 after 0:30; result: \\{"elo": 12.3\\}`));
    expect(s.env.db.evidenceOfKind('task-1', 'job')).toEqual([expect.objectContaining({ head_sha: s.env.baseSha, outcome: 'succeeded' })]);
    expect(s.notified.map((h) => [h.taskId, h.kind])).toEqual([['task-1', 'job-finished']]);
    // The result file's trailing newline is trimmed: the hold text stays one line.
    expect(s.notified[0]!.message).toContain('Result: {"elo": 12.3}. Read the note');
    expect(existsSync(p.input)).toBe(false);
    // Zero worker tokens: no lease was ever claimed, nothing was spent.
    expect(s.env.db.leases({ all: true })).toEqual([]);
    expect(s.env.db.all('SELECT * FROM events WHERE kind = ?', 'usage')).toEqual([]);
    // Collect is idempotent: another pass changes nothing.
    await disp.pass();
    expect(s.env.backlog.notes.filter((n) => n.id === 'task-1')).toHaveLength(1);
    expect(s.notified).toHaveLength(1);
  });

  it('a non-zero exit blocks the task; a shim timeout is recorded as timed out', async () => {
    const s = setup((c) => { c.dispatch = { maxJobs: 2 }; });
    s.jobTask('task-1');
    s.jobTask('task-2');
    const a = await queueJob(s.env.db, s.env.backlog, 'task-1');
    const b = await queueJob(s.env.db, s.env.backlog, 'task-2');
    const disp = s.dispatcher();
    expect((await disp.pass()).jobs?.started).toEqual([a.id, b.id]);
    s.advance(60 * 60_000);
    s.finish(a.id, { code: 3 });
    s.finish(b.id, { code: null, signal: 'SIGTERM', stopReason: 'timeout' });
    await disp.pass();
    expect(jobRow(s.env.db, a.id)).toMatchObject({ state: 'failed', exit_code: 3, stop_reason: null });
    expect(jobRow(s.env.db, b.id)).toMatchObject({ state: 'failed', stop_reason: 'timeout' });
    expect(s.env.backlog.status('task-1')).toBe('blocked');
    expect(s.env.backlog.status('task-2')).toBe('blocked');
    expect(s.env.backlog.notes.find((n) => n.id === 'task-2')!.text).toMatch(/timed out after 1:00 \(limit 60 min\)/);
  });

  it('the backstop kills the shim and the command group past wallMinutes + 5 min and records a timeout', async () => {
    const s = setup();
    s.jobTask('task-1', SPEC({ wallMinutes: 10 }));
    const row = await queueJob(s.env.db, s.env.backlog, 'task-1');
    const disp = s.dispatcher();
    await disp.pass();
    const p = jobPaths(s.state, row.id);
    writeFileSync(p.child, JSON.stringify({ pid: 2000, startTime: 'start-2000' }));
    s.host.procs.add(2000);
    s.advance(10 * 60_000 + BACKSTOP_MS); // exactly at the backstop: still waits
    await disp.pass();
    expect(jobRow(s.env.db, row.id)!.state).toBe('running');
    s.advance(1000);
    await disp.pass();
    expect(s.host.kills).toEqual([{ pid: 2000, sig: 'SIGKILL' }, { pid: 1000, sig: 'SIGKILL' }]);
    expect(jobRow(s.env.db, row.id)).toMatchObject({ state: 'failed', stop_reason: 'timeout', signal: 'SIGKILL' });
    expect(s.env.backlog.status('task-1')).toBe('blocked');
  });

  it('a lost job (shim gone, no exit.json) runs again once, then fails; restartable false fails at once', async () => {
    const s = setup();
    s.jobTask('task-1');
    s.jobTask('task-2', SPEC({ restartable: false }));
    const a = await queueJob(s.env.db, s.env.backlog, 'task-1');
    const disp = s.dispatcher();
    await disp.pass();
    s.host.procs.clear(); // e.g. a host reboot
    const r = await disp.pass();
    expect(r.jobs?.lost).toEqual([a.id]);
    expect(r.jobs?.requeued).toEqual([a.id]);
    expect(r.jobs?.started).toEqual([a.id]); // due again in the same pass
    expect(jobRow(s.env.db, a.id)).toMatchObject({ state: 'running', attempt: 2 });
    expect(s.env.backlog.notes.find((n) => n.id === 'task-1')!.text).toMatch(/lost .*queued again from the start \(attempt 2 of 2\)/);
    s.host.procs.clear();
    await disp.pass();
    expect(jobRow(s.env.db, a.id)).toMatchObject({ state: 'failed', stop_reason: 'lost', attempt: 2 });
    expect(s.env.backlog.status('task-1')).toBe('blocked');

    const b = await queueJob(s.env.db, s.env.backlog, 'task-2');
    await disp.pass();
    s.host.procs.clear();
    await disp.pass();
    expect(jobRow(s.env.db, b.id)).toMatchObject({ state: 'failed', stop_reason: 'lost', attempt: 1 });
  });
});

it('a job on `base` runs on minions/main while main waits, and stays queued without a common base', async () => {
  const { env, host, dispatcher, jobTask, now } = setup();
  const { repo } = env.layout;
  host.resolveRef = systemJobHost({ repo }).resolveRef;
  const wt = join(env.root, 'landed');
  gitSync(repo, 'worktree', 'add', '--detach', wt, 'main');
  const minions = commitFile(wt, 'landed.txt', 'landed');
  gitSync(repo, 'update-ref', 'refs/remotes/minions/main', minions);
  saveTeam(env.db, { shared: env.baseSha, swap: { to: 'x', shared: null } });
  jobTask('task-1');
  const { id } = await queueJob(env.db, env.backlog, 'task-1', { now: now() });
  const disp = dispatcher();
  await disp.pass();
  expect(jobRow(env.db, id)).toMatchObject({ state: 'queued', sha: null });
  saveTeam(env.db, { swap: null });
  await disp.pass();
  expect(jobRow(env.db, id)).toMatchObject({ state: 'running', sha: minions });
});

describe('jobs: restart-safe', () => {
  it('a new dispatcher reattaches to a running shim and collects one that ended while it was down', async () => {
    const s = setup((c) => { c.dispatch = { maxJobs: 2 }; });
    s.jobTask('task-1');
    s.jobTask('task-2');
    const a = await queueJob(s.env.db, s.env.backlog, 'task-1');
    const b = await queueJob(s.env.db, s.env.backlog, 'task-2');
    await s.dispatcher().pass();
    // The dispatcher restarts (a self-update); meanwhile job b ended, job a still runs.
    s.advance(20 * 60_000);
    s.finish(b.id, { code: 0 });
    const next = s.dispatcher();
    const rec = await next.recover();
    expect(rec.jobs).toMatchObject({ collected: [b.id], lost: [] });
    expect(jobRow(s.env.db, a.id)!.state).toBe('running');
    expect(s.host.spawned).toEqual([a.id, b.id]); // never started twice
    expect(s.env.backlog.status('task-2')).toBe('done');
    s.finish(a.id, { code: 0 });
    await next.pass();
    expect(jobRow(s.env.db, a.id)!.state).toBe('succeeded');
  });

  it('a collect interrupted after the note finishes without a second note or a second task move', async () => {
    const s = setup();
    s.jobTask('task-1');
    const row = await queueJob(s.env.db, s.env.backlog, 'task-1');
    await s.dispatcher().pass();
    s.finish(row.id, { code: 0 });
    await s.dispatcher().pass();
    // Simulate the crash: the row never reached its final state.
    s.env.db.exec("UPDATE jobs SET state = 'collecting' WHERE id = ?", row.id);
    await s.dispatcher().recover();
    expect(jobRow(s.env.db, row.id)!.state).toBe('succeeded');
    expect(s.env.backlog.notes.filter((n) => n.id === 'task-1')).toHaveLength(1);
  });
});

describe('jobs: exclusive', () => {
  it('waits for an idle machine and blocks new worker starts from its due time until it ended', async () => {
    const s = setup();
    s.env.backlog.add({ id: 'task-w' });
    s.env.backlog.add({ id: 'task-x' });
    const worker = await s.env.sched.claim('task-w');
    s.jobTask('task-1', SPEC({ exclusive: true }));
    const row = await queueJob(s.env.db, s.env.backlog, 'task-1');
    const disp = s.dispatcher();
    const r1 = await disp.pass();
    expect(r1.jobs?.started).toEqual([]); // a worker runs
    expect(r1.started).toEqual([]); // and nothing new starts (task-x waits)
    expect(r1.blocked).toMatch(new RegExp(`waiting for an idle machine for job ${row.id} \\(task task-1\\)`));
    const next = await s.env.sched.next();
    expect(next.startsBlocked).toMatchObject({ code: 'EXCLUSIVE_JOB' });
    await expect(s.env.sched.claim('task-x')).rejects.toThrow(/exclusive job/);

    await s.env.sched.release(worker.leaseId, 'done');
    s.host.integration = true;
    expect((await disp.pass()).jobs?.started).toEqual([]); // the integrator holds its lock
    s.host.integration = false;
    expect((await disp.pass()).jobs?.started).toEqual([row.id]);
    const running = await disp.pass();
    expect(running.started).toEqual([]);
    expect(running.blocked).toMatch(/is running and needs an idle machine/);

    s.finish(row.id, { code: 0 });
    await disp.pass();
    expect((await s.env.sched.next()).startsBlocked).toBeNull();
  });

  it('only one exclusive job at a time, oldest first, and no other job starts beside it', async () => {
    const s = setup((c) => { c.dispatch = { maxJobs: 3 }; });
    s.jobTask('task-1', SPEC({ exclusive: true }));
    s.jobTask('task-2', SPEC({ exclusive: true }));
    s.jobTask('task-3');
    const a = await queueJob(s.env.db, s.env.backlog, 'task-1');
    const b = await queueJob(s.env.db, s.env.backlog, 'task-2');
    await queueJob(s.env.db, s.env.backlog, 'task-3');
    const disp = s.dispatcher();
    expect((await disp.pass()).jobs?.started).toEqual([a.id]);
    expect((await disp.pass()).jobs?.started).toEqual([]);
    s.finish(a.id, { code: 0 });
    expect((await disp.pass()).jobs?.started).toEqual([b.id]);
  });

  it('pause stops new job starts; running jobs keep running', async () => {
    const s = setup();
    s.jobTask('task-1');
    await queueJob(s.env.db, s.env.backlog, 'task-1');
    s.env.db.setPaused({ starts: true });
    expect((await s.dispatcher().pass()).jobs?.started).toEqual([]);
  });
});

describe('jobs: surface and boundaries', () => {
  it('a job task is never claimed by a worker nor counted against maxActiveTasks', async () => {
    const s = setup();
    s.jobTask('task-1');
    await expect(s.env.sched.claim('task-1')).rejects.toThrow(/job task/);
    expect((await s.env.sched.next()).runnable).toEqual([]);
    s.jobTask('task-2', SPEC(), { status: 'implementing' });
    expect(capacityOf(s.env.config, [], await s.env.backlog.listTasks()).activeTaskIds).toEqual([]);
  });

  it('queue refuses a non-job task and a second active job; findJob takes a job or task id', async () => {
    const s = setup();
    s.env.backlog.add({ id: 'task-9' });
    await expect(queueJob(s.env.db, s.env.backlog, 'task-9')).rejects.toThrow(/not a job task/);
    s.jobTask('task-1');
    const row = await queueJob(s.env.db, s.env.backlog, 'task-1');
    await expect(queueJob(s.env.db, s.env.backlog, 'task-1')).rejects.toThrow(/already has job/);
    expect(findJob(s.env.db, 'task-1').id).toBe(row.id);
    expect(findJob(s.env.db, row.id).task_id).toBe('task-1');
    expect(() => findJob(s.env.db, 'task-9')).toThrow(/No job/);
  });

  it('cancel: a queued job ends at once; a running one gets the mark and is collected as cancelled (--close cancels the task)', async () => {
    const s = setup((c) => { c.dispatch = { maxJobs: 2 }; });
    s.jobTask('task-1');
    s.jobTask('task-2');
    const q = await queueJob(s.env.db, s.env.backlog, 'task-1', { notBefore: new Date('2027-01-01T00:00:00Z') });
    const disp = s.dispatcher();
    await disp.pass();
    expect(jobRow(s.env.db, q.id)!.state).toBe('queued'); // not due yet
    await cancelJob(s.env.db, s.state, s.env.backlog, jobRow(s.env.db, q.id)!, false);
    expect(jobRow(s.env.db, q.id)!.state).toBe('cancelled');
    expect(s.env.backlog.status('task-1')).toBe('blocked');

    const r = await queueJob(s.env.db, s.env.backlog, 'task-2');
    await disp.pass();
    await cancelJob(s.env.db, s.state, s.env.backlog, jobRow(s.env.db, r.id)!, true);
    expect(existsSync(jobPaths(s.state, r.id).cancel)).toBe(true);
    s.finish(r.id, { code: null, signal: 'SIGTERM', stopReason: 'cancel' });
    await disp.pass();
    expect(jobRow(s.env.db, r.id)!.state).toBe('cancelled');
    expect(s.env.backlog.status('task-2')).toBe('cancelled');
    // A blocked job task can be queued again (a rerun).
    expect((await queueJob(s.env.db, s.env.backlog, 'task-1')).state).toBe('queued');
    expect(s.env.backlog.status('task-1')).toBe('ready');
  });

  it('workers are refused `work job`; the orphan stop never matches the job shim', () => {
    const sub = (command: string) => preBashHook({ tool_name: 'Bash', tool_input: { command }, agent_id: 'a1', agent_type: 'minions:engineer' });
    for (const c of ['minions work job start task-1', 'minions work job cancel job-0123456789ab', 'minions work job exec job-0123456789ab']) {
      expect(sub(c).reason, c).toMatch(/^deny: `minions work job` is coordinator-only/);
    }
    expect(helperKindOf('node /usr/local/bin/minions work job exec job-0123456789ab')).toBeNull();
    expect(helperKindOf('node /usr/local/bin/minions work dispatch')).toBe('dispatcher');
  });
});

describe('job shim', () => {
  async function shim(outcome: Partial<SuperviseOutcome>, o: { cancel?: boolean; toolchain?: string; output?: string[] } = {}) {
    const s = setup();
    const rustStore = join(s.env.root, 'rust');
    const npmStore = join(s.env.root, 'npm');
    const id = 'job-0123456789ab';
    const p = jobPaths(s.state, id);
    mkdirSync(p.dir, { recursive: true });
    writeFileSync(p.input, JSON.stringify({ jobId: id, taskId: 'task-1', command: 'make sprt', wallMinutes: 7, cwd: p.tree, env: { PATH: '/bin' } } satisfies ShimInput));
    if (o.cancel) writeFileSync(p.cancel, '{}');
    if (o.toolchain) { mkdirSync(p.tree); writeFileSync(join(p.tree, 'rust-toolchain'), o.toolchain); }
    const calls: { argv: string[]; cwd: string; timeoutMs: number; poll: string | null }[] = [];
    const exit = await runJobShim(s.state, id, {
      rustStore, npmStore,
      procStart: async () => 'st',
      now: () => new Date('2026-11-14T12:00:00Z'),
      supervise: async (spec, timing, hooks) => {
        await hooks.onSpawn(4321, null);
        for (const l of o.output ?? ['line 1', 'line 2']) hooks.onLine(l);
        calls.push({ argv: spec.argv, cwd: spec.cwd, timeoutMs: timing.timeoutMs, poll: await hooks.poll() });
        return { code: 0, signal: null, stopped: null, stderrTail: '', spawnError: null, ...outcome };
      },
    });
    return { exit, calls, p, rustStore, npmStore };
  }

  it('runs the command as sh -c in the job tree with the wall limit, logs its output and writes exit.json', async () => {
    const { exit, calls, p, rustStore, npmStore } = await shim({});
    expect(calls).toEqual([{ argv: [...storeGuard(rustStore, npmStore), 'sh', '-c', 'exec 2>&1\nmake sprt'], cwd: p.tree, timeoutMs: 7 * 60_000, poll: null }]);
    expect(readFileSync(p.log, 'utf8')).toBe('line 1\nline 2\n');
    expect(JSON.parse(readFileSync(p.child, 'utf8'))).toEqual({ pid: 4321, startTime: 'st' });
    expect(exit).toEqual({ code: 0, signal: null, stopReason: null, endedAt: '2026-11-14T12:00:00.000Z' });
    expect(JSON.parse(readFileSync(p.exit, 'utf8'))).toEqual(exit);
  });

  it('runs under a profile that denies writes to the Rust store and the npm cache even before it exists, and names the install command when a toolchain is missing', async () => {
    const { calls, p, rustStore } = await shim({ code: 1 }, { output: ["error: toolchain '1.70.0' is not installed"] });
    expect(existsSync(rustStore)).toBe(false);
    expect(calls[0]!.argv.slice(0, 2)).toEqual(['/usr/bin/sandbox-exec', '-p']);
    expect(calls[0]!.argv[2]).toMatch(/\(deny file-write\* \(subpath ".*\/rust"\) \(subpath ".*\/npm"\)\)$/);
    expect(calls[0]!.argv.slice(3)).toEqual(['sh', '-c', 'exec 2>&1\nmake sprt']);
    expect(readFileSync(p.log, 'utf8')).toContain(`install it with \`RUSTUP_HOME='${rustStore}' rustup toolchain install 1.70.0 --profile minimal`);
  });

  it('does not run the command when the Rust toolchain cannot be installed', async () => {
    const bin = join(tmp('minions-job-bin-'), 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'rustup'), '');
    vi.stubEnv('PATH', bin);
    try {
      const { exit, calls, p } = await shim({ code: 1 }, { toolchain: '1.70.0\n' });
      expect(calls.map((c) => c.argv.slice(4))).toEqual([[join(bin, 'rustup'), 'toolchain', 'install', '1.70.0', '--profile', 'minimal', '--no-self-update']]);
      expect(exit).toMatchObject({ code: null, stopReason: null });
      expect(readFileSync(p.log, 'utf8')).toMatch(/minions job: the Rust toolchain could not be installed \(a setup problem/);
    } finally { vi.unstubAllEnvs(); }
  });

  it('records a timeout and honours the cancel mark', async () => {
    expect((await shim({ code: null, signal: 'SIGTERM', stopped: 'timeout' })).exit.stopReason).toBe('timeout');
    const c = await shim({ code: null, signal: 'SIGINT', stopped: 'cancel' }, { cancel: true });
    expect(c.calls[0]!.poll).toBe('cancel');
    expect(c.exit.stopReason).toBe('cancel');
  });
});

describe('job elapsed time', () => {
  it('prints seconds under a minute and h:mm from a minute', () => {
    expect([hm(0), hm(42_000), hm(59_999), hm(60_000), hm(30 * 60_000), hm(61 * 60_000)]).toEqual(['0s', '42s', '59s', '0:01', '0:30', '1:01']);
  });
});

describe('job holds', () => {
  it('the finished hold reaches the coordinator like any dispatcher hold', async () => {
    const s = setup();
    s.jobTask('task-1');
    const row = await queueJob(s.env.db, s.env.backlog, 'task-1');
    const disp = s.dispatcher();
    await disp.pass();
    s.finish(row.id, { code: 1 });
    await disp.pass();
    expect(readHolds(s.env.db)['task-1']).toMatchObject({ kind: 'job-finished', message: expect.stringMatching(/exit 1 .*the task is blocked/) });
  });
});
