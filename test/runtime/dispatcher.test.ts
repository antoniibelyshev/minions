// The autopilot dispatcher (docs/design/autonomy.md Decision 1): stages move dev -> review -> delivered without the
// coordinator; decisions park the task (a hold) and reach the coordinator.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { sandboxRefusal } from '../../src/runtime/advance.js';
import { DISPATCH_HOLDER, Dispatcher, clearHold, readHolds, workerPrompt, type DispatchHold, type DispatcherDeps, type LaunchInput, type WorkerExit, type WorkerHandle } from '../../src/runtime/dispatcher.js';
import { claimWithBrief, submitResult, type HandoffPaths } from '../../src/runtime/handoff.js';
import { Scheduler, VERIFY_FULL_LABEL } from '../../src/runtime/scheduler.js';
import { asWorkerInput, preBashHook, stopHook, WORKER_LEASE_ENV } from '../../src/runtime/hooks.js';
import { parseStreamLine, summarizeWorkerLog, workerEnv } from '../../src/runtime/dispatch-launch.js';
import { clipDetail, verifiedTree, type VerifyResult } from '../../src/runtime/integrator.js';
import { pending } from '../../src/runtime/outbox.js';
import type { MergeTreeResult } from '../../src/runtime/isolated-git.js';
import { saveTeam } from '../../src/runtime/team-base.js';
import { PERIODIC_META, type VerifyRun } from '../../src/runtime/verify-step.js';
import { commitFile, gitSync, makeDefaultEnv, result, type Env } from './fixtures.js';
// Unit tier: git runs on the in-memory fake (./fake-git.ts).
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

const paths = (env: Env): HandoffPaths & { state: string } => ({ briefs: join(env.root, 'state', 'briefs'), results: join(env.root, 'state', 'results'), state: join(env.root, 'state') });

/** What a fake worker does for a role: commit (producers) and submit `over`, or submit nothing. */
type Script = (i: LaunchInput) => Record<string, unknown> | null;

const exit = (over: Partial<WorkerExit> = {}): WorkerExit => ({ code: 0, signal: null, stopped: null, tokens: 1000, model: 'sonnet', sessionId: 'sess-1', stderrTail: '', spawnError: null, ...over });

function setup(script: Script, mutate?: (c: MinionsConfig) => void, exitOf: (i: LaunchInput) => WorkerExit = () => exit(), extra: Partial<DispatcherDeps> = {}) {
  const env = makeDefaultEnv((c) => { mutate?.(c); });
  const launches: LaunchInput[] = [];
  const notified: DispatchHold[] = [];
  const launch = async (i: LaunchInput): Promise<WorkerHandle> => {
    launches.push(i);
    const over = script(i);
    if (over) {
      const head = i.claim.role === 'engineer' ? commitFile(i.claim.worktree, `${i.claim.leaseId}-${launches.length}.txt`, 'work') : env.db.lease(i.claim.leaseId)!.head_sha ?? i.claim.expectedHead;
      await submitResult(env.db, paths(env), i.claim.leaseId, JSON.stringify(result({ branch: i.claim.branch, headSha: head, ...over })), { role: i.claim.role, cwd: i.claim.worktree });
    }
    return { done: Promise.resolve(exitOf(i)), pid: () => 4242, sessionId: () => 'sess-1' };
  };
  const disp = new Dispatcher({
    db: env.db, paths: paths(env), config: async () => structuredClone(env.config),
    // As in production: a scheduler on each pass's fresh config.
    scheduler: async (cfg) => new Scheduler({ db: env.db, backlog: env.backlog, config: cfg, layout: env.layout, handoff: paths(env) }), launch,
    taskStatus: async (_s, id) => (await env.backlog.getTask(id)).status, notify: (h) => { notified.push(h); }, ...extra,
  });
  return { env, disp, launches, notified };
}

/** Passes until nothing starts (each started worker's exit is recorded before the next pass). */
async function drive(disp: Dispatcher, max = 10): Promise<number> {
  let started = 0;
  for (let i = 0; i < max; i++) {
    const r = await disp.pass();
    await disp.settled();
    if (!r.started.length && !r.verifying) break;
    started += r.started.length;
  }
  return started;
}

describe('dispatcher: the automatic flow', () => {
  it('takes a ready task through engineer and reviewer to delivered without the coordinator', async () => {
    const { env, disp, launches, notified } = setup((i) => (i.claim.role === 'reviewer' ? { verdict: 'approve' } : {}));
    env.backlog.add({ id: 'task-1' });
    expect(await drive(disp)).toBe(2);
    expect(launches.map((l) => `${l.stage.taskId}:${l.stage.role}`)).toEqual(['task-1:engineer', 'task-1:reviewer']);
    expect(launches[0]!.stage.agentType).toBe('minions:engineer');
    expect((await env.backlog.getTask('task-1')).status).toBe('delivered');
    expect(env.db.all<{ holder: string }>('SELECT holder FROM leases').every((l) => l.holder === DISPATCH_HOLDER)).toBe(true);
    expect(notified).toEqual([]);
    expect(readHolds(env.db)).toEqual({});
  });

  it('records the task outcome once the task reaches a terminal status, once (Decision 19)', async () => {
    let env!: Env;
    const { env: e, disp } = setup((i) => (i.claim.role === 'reviewer' ? { verdict: 'approve' } : {}), undefined, undefined,
      { terminalTasks: async (tasks) => tasks.map((t) => ({ id: t.id, status: t.status })) });
    env = e;
    env.backlog.add({ id: 'task-1' });
    env.backlog.add({ id: 'task-9', status: 'done' }); // done before the runtime saw it: no record
    await drive(disp);
    await disp.pass();
    const rows = env.db.all<{ task_id: string; outcome: string; attempts: number; tokens: number }>('SELECT task_id, outcome, attempts, tokens FROM task_outcomes');
    expect(rows).toEqual([{ task_id: 'task-1', outcome: 'landed', attempts: 1, tokens: expect.any(Number) }]);
  });

  it('lists the backlog once per pass and shares the fresh list with the scheduler, the idle metrics and the outcomes', async () => {
    const seen: { idle: string[][]; terminal: string[][] } = { idle: [], terminal: [] };
    const { env, disp, launches } = setup(() => null, undefined, undefined, {
      idleFacts: async (tasks) => { seen.idle.push(tasks.map((t) => t.id)); return { openGoals: [], exhausted: false, queued: 0 }; },
      terminalTasks: async (tasks) => { seen.terminal.push(tasks.map((t) => t.id)); return []; },
    });
    const list = vi.spyOn(env.backlog, 'listTasks');
    env.backlog.add({ id: 'task-1' });
    await disp.pass(); await disp.settled();
    // The pass's one listing, plus the claim's own (capacity and dependencies are re-read at claim time).
    expect(list).toHaveBeenCalledTimes(2);
    expect(launches.map((l) => l.stage.taskId)).toEqual(['task-1']); // the scheduler worked from the shared list
    env.backlog.add({ id: 'task-2', status: 'done' });
    list.mockClear();
    await disp.pass(); await disp.settled();
    expect(list).toHaveBeenCalledTimes(1);
    // Each pass sees the backlog as it is at that tick.
    expect(seen.idle).toEqual([['task-1'], ['task-1', 'task-2']]);
    expect(seen.terminal).toEqual(seen.idle);
  });

  it('a workflow change applies to the next stage: dropping the tester while the engineer runs', async () => {
    let env!: Env;
    const { env: e, disp, launches } = setup((i) => {
      if (i.claim.role === 'engineer') env.config.workflows = { default: ['engineer', 'reviewer'] }; // `minions control set ...`
      return i.claim.role === 'reviewer' ? { verdict: 'approve' } : {};
    }, (c) => { c.workflows = { default: ['engineer', 'tester', 'reviewer'] }; });
    env = e;
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer']);
    expect((await env.backlog.getTask('task-1')).status).toBe('delivered');
  });

  it('a task already waiting for a removed stage moves on to the next one', async () => {
    let env!: Env;
    const { env: e, disp, launches } = setup((i) => (i.claim.role === 'reviewer' ? { verdict: 'approve' } : {}), (c) => { c.workflows = { default: ['engineer', 'tester', 'reviewer'] }; });
    env = e;
    env.backlog.add({ id: 'task-1' });
    await disp.pass(); await disp.settled(); // engineer -> testing
    expect((await env.backlog.getTask('task-1')).status).toBe('testing');
    env.config.workflows = { default: ['engineer', 'reviewer'] };
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer']);
    expect((await env.backlog.getTask('task-1')).status).toBe('delivered');
  });

  it('the flow decides whether the work lands: with local integration on, a flow without merge stops at delivered', async () => {
    const { env, disp } = setup((i) => (i.claim.role === 'reviewer' ? { verdict: 'approve' } : {}), (c) => {
      c.delivery.merge = 'auto-when-eligible'; c.verification.commands = ['npm test'];
      c.workflows = { review: ['engineer', 'reviewer', 'ci'], land: ['engineer', 'reviewer', 'ci', 'merge'] };
    });
    env.backlog.add({ id: 'task-1', workflow: 'review' } as never);
    env.backlog.add({ id: 'task-2', workflow: 'land' } as never);
    env.config.execution.maxActiveTasks = 2; env.config.execution.maxEngineers = 2;
    await drive(disp);
    expect((await env.backlog.getTask('task-1')).status).toBe('delivered');
    expect((await env.backlog.getTask('task-2')).status).toBe('merging');
  });

  it('runs a repair cycle on its own: reviewer request-changes -> engineer -> reviewer', async () => {
    let reviews = 0;
    const { env, disp, launches } = setup((i) => {
      if (i.claim.role !== 'reviewer') return {};
      return ++reviews === 1 ? { status: 'needs_changes', verdict: 'request-changes', findings: ['add a test'] } : { verdict: 'approve' };
    });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer', 'engineer', 'reviewer']);
    expect((await env.backlog.getTask('task-1')).status).toBe('delivered');
  });

  it('a worker that ends without a result parks the task for the coordinator and frees the lease', async () => {
    const { env, disp, notified } = setup(() => null);
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(env.db.activeLeases()).toEqual([]);
    expect(readHolds(env.db)['task-1']).toMatchObject({ kind: 'no-result', leaseId: expect.stringMatching(/^lease-/) });
    expect(notified.map((h) => h.kind)).toEqual(['no-result']);
    // Held: never claimed again until the coordinator acts.
    expect((await disp.pass()).started).toEqual([]);
    expect(clearHold(env.db, 'task-1', 'handled')).toBe(true);
    expect((await disp.pass()).started.map((s) => s.taskId)).toEqual(['task-1']);
  });

  it('a worker stopped for a drain is released without a decision; the stage stays runnable', async () => {
    const { env, disp, notified } = setup(() => null, undefined, () => exit({ stopped: 'drain', code: null, signal: 'SIGINT' }));
    env.backlog.add({ id: 'task-1' });
    await disp.pass(); await disp.settled();
    expect(env.db.activeLeases()).toEqual([]);
    expect(readHolds(env.db)).toEqual({});
    expect(notified).toEqual([]);
  });

  it('a failure while recording never leaves the lease active: it is released and the task held', async () => {
    const { env, disp } = setup(() => ({}));
    env.backlog.add({ id: 'task-1' });
    let n = 0;
    // The pass reads the config once; the exit handling's first read fails.
    (disp as unknown as { d: { config: () => Promise<MinionsConfig> } }).d.config = async () => { if (n++ === 1) throw new Error('config unreadable'); return structuredClone(env.config); };
    await disp.pass();
    await disp.settled();
    expect(env.db.activeLeases()).toEqual([]);
    expect(readHolds(env.db)['task-1']).toMatchObject({ kind: 'no-result' });
  });

  it('a hold clears itself when the coordinator changes the task status', async () => {
    const { env, disp } = setup((i) => (i.claim.role === 'engineer' ? { status: 'blocked', findings: ['needs a key'] } : { verdict: 'approve' }));
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    const h = readHolds(env.db)['task-1'];
    expect(h?.kind).toBe('blocked');
    expect(h?.message).not.toContain('Sandbox refusal');
    expect(pending(env.db, { includeWaiting: true })).toEqual([]);
    const t = await env.backlog.getTask('task-1');
    await env.backlog.updateTask('task-1', t.version, { status: 'ready' }); // the coordinator unblocked it
    const r = await disp.pass();
    expect(r.cleared).toEqual(['task-1']);
  });

  it('blocked by a sandbox refusal: the hold names it and the ways to the evidence, the owner is told once per task', async () => {
    const refusal = 'listen EPERM: operation not permitted /tmp/hub.sock';
    const { env, disp, notified } = setup(() => ({ status: 'blocked', findings: ['25 socket tests skipped', refusal] }));
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    const head = env.db.all<{ head_sha: string }>('SELECT head_sha FROM leases')[0]!.head_sha;
    expect(notified).toHaveLength(1); // the coordinator is woken
    expect(notified[0]!.kind).toBe('blocked');
    for (const part of ['Sandbox refusal', refusal, head, '"ref":"task:task-1"', 'minions work job start', 'the owner runs the command on the host']) expect(notified[0]!.message).toContain(part);
    const notices = () => pending(env.db, { includeWaiting: true }).filter((n) => n.taskId === 'task-1');
    expect(notices()).toEqual([expect.objectContaining({ key: 'sandbox-refusal:task-1', kind: 'blocker', text: expect.stringContaining(refusal) })]);
    // The next attempt is refused too: held again, but no second notice.
    await env.backlog.updateTask('task-1', (await env.backlog.getTask('task-1')).version, { status: 'ready' });
    await drive(disp);
    expect(notified).toHaveLength(2);
    expect(notices()).toHaveLength(1);
  });

  it('a review that waits only for sandbox evidence is held, not repaired; with the record noted it runs again on the same head', async () => {
    const pendingLine = 'evidence pending: npx vitest run test/host/topic-hub.test.ts at the head';
    let reviews = 0;
    const { env, disp, launches, notified } = setup((i) => {
      if (i.claim.role !== 'reviewer') return {};
      return ++reviews === 1 ? { status: 'needs_changes', verdict: 'request-changes', findings: [pendingLine] } : { verdict: 'approve' };
    });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer']);
    expect(notified).toEqual([expect.objectContaining({ kind: 'blocked', status: 'changes-requested' })]);
    for (const part of ['Sandbox refusal', pendingLine, launches[1]!.claim.expectedHead, 'set its status to `reviewing`']) expect(notified[0]!.message).toContain(part);
    expect(pending(env.db, { includeWaiting: true }).map((n) => n.key)).toContain('sandbox-refusal:task-1');
    await env.backlog.updateTask('task-1', (await env.backlog.getTask('task-1')).version, { status: 'reviewing' });
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer', 'reviewer']);
    expect(launches[2]!.claim.expectedHead).toBe(launches[1]!.claim.expectedHead);
    expect((await env.backlog.getTask('task-1')).status).toBe('delivered');
  });

  it('a review with a code finding next to pending evidence goes to the normal repair, not to a hold', async () => {
    const findings = ['src/a.ts:3 drops the error', 'evidence pending: npm test at the head'];
    let reviews = 0;
    const { env, disp, launches, notified } = setup((i) => {
      if (i.claim.role !== 'reviewer') return {};
      return ++reviews === 1 ? { status: 'needs_changes', verdict: 'request-changes', findings } : { verdict: 'approve' };
    });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer', 'engineer', 'reviewer']);
    expect(notified).toEqual([]);
    expect(pending(env.db, { includeWaiting: true }).map((n) => n.key)).not.toContain('sandbox-refusal:task-1');
  });

  it('sandboxRefusal: a blocked result that names a refusal, or a request that waits for evidence', () => {
    const of = (finding: string, status = 'blocked') => sandboxRefusal({ status, summary: 'stuck', findings: [finding], nextAction: 'decide' });
    for (const f of ['bind: Operation not permitted', 'Error: listen EPERM 127.0.0.1:0', 'the macOS sandbox refuses listen on Unix sockets']) expect(of(f), f).toBe(f);
    for (const f of ['needs a key', 'EACCES: permission denied, open config', 'the sandbox docs contradict the brief']) expect(of(f), f).toBeNull();
    expect(of('listen EPERM', 'partial')).toBeNull();
    expect(of('evidence pending: npm test at abc', 'needs_changes')).toBe('evidence pending: npm test at abc');
    expect(sandboxRefusal({ status: 'needs_changes', summary: 'evidence pending: npm test', findings: [] })).toBeNull();
    expect(of('add a test for listen EPERM', 'needs_changes')).toBeNull(); // an ordinary repair
    expect(of(`EPERM ${'x'.repeat(400)}`)).toHaveLength(300);
  });

  it('an invalid result gets one automatic correction on the same lease, with the errors', async () => {
    let n = 0;
    const { env, disp, launches } = setup((i) => {
      if (i.claim.role === 'reviewer') return { verdict: 'approve' };
      n++;
      return n === 1 ? { checks: [{ command: 'npm test', outcome: 'fail' }] } : {};
    });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(launches[1]).toMatchObject({ correction: { resume: 'sess-1' } });
    expect(launches[1]!.claim.leaseId).toBe(launches[0]!.claim.leaseId);
    expect(launches[1]!.correction!.errors.length).toBeGreaterThan(0);
    expect(workerPrompt(launches[1]!.claim, launches[1]!.correction)).toMatch(/rejected[\s\S]*only correction/);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'engineer', 'reviewer']);
  });

  it('recovers a previous dispatcher\'s lease: a submitted result is recorded, one without is released', async () => {
    const { env, disp } = setup((i) => (i.claim.role === 'reviewer' ? { verdict: 'approve' } : {}), (c) => { c.execution.maxActiveTasks = 2; c.execution.maxEngineers = 2; });
    env.backlog.add({ id: 'task-1' });
    env.backlog.add({ id: 'task-2' });
    const a = await claimWithBrief(env.sched, paths(env), 'task-1', undefined, { holder: DISPATCH_HOLDER });
    const head = commitFile(a.worktree, 'x.txt', 'x');
    await submitResult(env.db, paths(env), a.leaseId, JSON.stringify(result({ branch: a.branch, headSha: head })), { role: a.role, cwd: a.worktree });
    const b = await claimWithBrief(env.sched, paths(env), 'task-2', undefined, { holder: DISPATCH_HOLDER });
    const r = await disp.recover();
    expect(r).toEqual({ recorded: [a.leaseId], released: [b.leaseId], adopted: [] });
    expect((await env.backlog.getTask('task-1')).status).toBe('reviewing');
    expect(env.db.activeLeases()).toEqual([]);
  });
});

describe('dispatcher: the verify step and periodic verification (docs/design/autonomy.md Decision 12)', () => {
  /** A fake verifier: answers each run from `answer` and records it. */
  function verifier(answer: (r: VerifyRun) => VerifyResult = () => ({ state: 'passed' })) {
    const runs: VerifyRun[] = [];
    return { runs, verify: async (r: VerifyRun) => { runs.push(r); return answer(r); } };
  }
  const approve: Script = (i) => (i.claim.role === 'reviewer' ? { verdict: 'approve' } : {});
  const unit = (c: MinionsConfig) => { c.verification.commands = ['npm run test:unit']; };

  it('verifies the engineer head before the reviewer starts; green records the tree and the reviewer runs on that head', async () => {
    const v = verifier();
    const { env, disp, launches } = setup(approve, unit, undefined, { verify: v.verify });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer']);
    const head = env.db.leases({ taskId: 'task-1', all: true })[0]!.head_sha!;
    expect(v.runs).toEqual([expect.objectContaining({ key: 'task-1', head, commands: ['npm run test:unit'] })]);
    expect(launches[1]!.claim.expectedHead).toBe(head);
    const ev = env.db.evidenceFor('task-1', head, 'verify');
    expect(ev).toEqual([expect.objectContaining({ outcome: 'pass' })]);
    expect(JSON.parse(ev[0]!.details_json!)).toMatchObject({ tree: expect.stringMatching(/^[0-9a-f]{40}$/), commands: ['npm run test:unit'] });
    expect((await env.backlog.getTask('task-1')).status).toBe('delivered');
  });

  describe('verification.preReview', () => {
    const commands = ['npm run typecheck', 'MINIONS_TEST_MAX_WORKERS=2 npm run test:unit'];
    const green = [{ command: 'npm run typecheck', outcome: 'pass' }, { command: 'TMPDIR=/x npm run test:unit', outcome: 'pass' }];
    async function run(preReview: MinionsConfig['verification']['preReview'], checks: unknown[], labels: string[] = []) {
      const v = verifier();
      const s = setup((i) => (i.claim.role === 'reviewer' ? { verdict: 'approve' } : { checks }), (c) => {
        c.verification.commands = commands;
        if (labels.length) c.verification.periodic = { commands: ['npm run test:integration'] };
        if (preReview) c.verification.preReview = preReview;
      }, undefined, { verify: v.verify, now: () => new Date('2026-01-01T00:00:00Z') });
      s.env.db.setMeta(PERIODIC_META, JSON.stringify({ base: s.env.baseSha, at: '2026-01-01T00:00:00Z', outcome: 'passed' })); // not due
      s.env.backlog.add({ id: 'task-1', labels });
      await drive(s.disp);
      expect(s.launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer']);
      const head = s.env.db.leases({ taskId: 'task-1', all: true })[0]!.head_sha!;
      return { ...s, head, runs: v.runs, skips: s.env.db.events('task-1', 'verify-skipped') };
    }

    it('trust-engineer: skipped on a green engineer report, recorded once and never as a pass', async () => {
      const { env, head, runs, skips } = await run('trust-engineer', green);
      expect(runs).toEqual([]);
      expect(skips.map((e) => e.data)).toEqual([{ head, commands, reason: 'trusted-engineer' }]);
      // Repeated checks (a gate waiting for a slot) add nothing.
      const sched = new Scheduler({ db: env.db, backlog: env.backlog, config: env.config, layout: env.layout, handoff: paths(env) });
      expect(await sched.verificationDue('task-1', 'reviewer')).toBeNull();
      expect(env.db.events('task-1', 'verify-skipped')).toHaveLength(1);
      expect(verifiedTree(env.db, 'task-1', head, commands)).toBeNull(); // the integrator verifies the merged tree
      // A head the engineer did not report on is verified.
      const moved = commitFile(env.db.leases({ taskId: 'task-1', all: true })[0]!.worktree!, 'later.txt', 'work');
      expect(await sched.verificationDue('task-1', 'reviewer')).toEqual({ head: moved, commands });
    });

    it('trust-engineer: runs when the report misses or skips a command', async () => {
      for (const checks of [green.slice(1), [green[0], { command: 'npm run test:unit -- a.test.ts', outcome: 'pass' }], [...green.slice(0, 1), { command: 'npm test', outcome: 'pass' }, { command: 'npm run test:unit', outcome: 'skipped' }]]) {
        const { runs, skips } = await run('trust-engineer', checks);
        expect(runs).toHaveLength(1);
        expect(skips).toEqual([]);
      }
      // verify:full: the periodic commands were not reported.
      expect((await run('trust-engineer', green, [VERIFY_FULL_LABEL])).runs).toHaveLength(1);
    });

    it('trust-engineer: runs when the report has a failing check', async () => {
      const { env, head } = await run('trust-engineer', green);
      const lease = env.db.leases({ taskId: 'task-1', all: true })[0]!;
      const failing = { ...JSON.parse(lease.result_json!), checks: [...green, { command: 'npm run lint', outcome: 'fail' }] };
      env.db.exec('UPDATE leases SET result_json = ? WHERE id = ?', JSON.stringify(failing), lease.id);
      const sched = new Scheduler({ db: env.db, backlog: env.backlog, config: env.config, layout: env.layout, handoff: paths(env) });
      expect(await sched.verificationDue('task-1', 'reviewer')).toEqual({ head, commands });
    });

    it('always (the default): runs on a green engineer report too', async () => {
      for (const mode of [undefined, 'always'] as const) {
        const { runs, skips } = await run(mode, green);
        expect(runs).toHaveLength(1);
        expect(skips).toEqual([]);
      }
    });
  });

  it('a task at its per-task spend cap is still verified; its reviewer waits and the owner is told once', async () => {
    vi.stubEnv('MINIONS_AUTH_METHOD', 'api-key');
    try {
      const v = verifier();
      // 3M sonnet tokens: ~$9 at the input rate, over the $5 cap.
      const { env, disp, launches } = setup(approve, (c) => { unit(c); c.budgets = { dailyUsd: null, taskUsd: 5 }; }, () => exit({ tokens: 3_000_000 }), { verify: v.verify });
      env.backlog.add({ id: 'task-1' });
      await drive(disp);
      await disp.pass(); await disp.settled();
      expect(launches.map((l) => l.stage.role)).toEqual(['engineer']);
      expect(v.runs.map((r) => r.key)).toEqual(['task-1']);
      const notices = pending(env.db, { includeWaiting: true }).filter((n) => n.key.startsWith('budget-cap:'));
      expect(notices.map((n) => [n.key, n.taskId])).toEqual([['budget-cap:task:task-1:5', 'task-1']]);
      expect(notices[0]!.text).toMatch(/^task-1 reached the per-task spend cap: ~\$9\.00 of \$5 \(estimated\)\. Its reviewer stage waits/);
      env.config.budgets = { dailyUsd: null, taskUsd: 20 }; // the owner's /budget task 20
      await drive(disp);
      expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer']);
      expect(v.runs).toHaveLength(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it('per-task token cap on a subscription: the stage waits, the owner is told and the task is held for the coordinator once', async () => {
    const v = verifier();
    const { env, disp, launches, notified } = setup(approve, (c) => { unit(c); c.budgets = { dailyUsd: null, taskUsd: null, taskTokens: 2_000_000 }; }, () => exit({ tokens: 3_000_000 }), { verify: v.verify });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    await disp.pass(); await disp.settled();
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer']);
    expect(v.runs.map((r) => r.key)).toEqual(['task-1']); // verification spends no tokens: still runs
    const notices = pending(env.db, { includeWaiting: true }).filter((n) => n.key.startsWith('budget-cap:'));
    expect(notices.map((n) => [n.key, n.taskId])).toEqual([['budget-cap:task:task-1:tokens:2000000', 'task-1']]);
    expect(notices[0]!.text).toMatch(/^task-1 reached the per-task spend cap: 3M of 2M tokens\. Its reviewer stage waits .*Raise it with e\.g\. \/budget task 4M \(or off\)\.$/);
    expect(notified.map((h) => [h.taskId, h.kind])).toEqual([['task-1', 'budget-cap']]);
    expect(readHolds(env.db)['task-1']).toMatchObject({ kind: 'budget-cap', message: expect.stringContaining('ask the owner for a higher cap') });
    // The coordinator resumes it without a higher cap: the stage still waits and the task is not held again.
    clearHold(env.db, 'task-1', 'test');
    await disp.pass(); await disp.settled();
    expect(launches).toHaveLength(1);
    expect(notified).toHaveLength(1);
    expect(readHolds(env.db)).toEqual({});
    // The owner raises the cap: the stage runs.
    env.config.budgets = { dailyUsd: null, taskUsd: null, taskTokens: 10_000_000 };
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer']);
  });

  it('a cap hold clears itself when the owner raises the cap', async () => {
    const { env, disp, launches } = setup(approve, (c) => { unit(c); c.budgets = { dailyUsd: null, taskUsd: null, taskTokens: 2_000_000 }; }, () => exit({ tokens: 3_000_000 }));
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(readHolds(env.db)['task-1']?.kind).toBe('budget-cap');
    env.config.budgets = { dailyUsd: null, taskUsd: null, taskTokens: null };
    await drive(disp);
    expect(readHolds(env.db)).toEqual({});
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer']);
  });

  it('daily token cap on a subscription: a notice at 50% and 80%, then nothing starts at the cap', async () => {
    const { env, disp, launches } = setup(approve, (c) => { unit(c); c.budgets = { dailyUsd: null, taskUsd: null, dailyTokens: 10_000_000 }; });
    const coordinator = (tokens: number) => env.db.addEvent('usage', null, { key: 'session:s1', scope: 'session', session: 's1', tokens, model: 'sonnet', source: 'transcript' });
    const caps = () => pending(env.db, { includeWaiting: true }).filter((n) => n.key.startsWith('budget-cap:')).map((n) => [n.key.replace(/\d{4}-\d{2}-\d{2}/, 'DAY'), n.kind]);
    coordinator(4_000_000);
    await disp.pass();
    expect(caps()).toEqual([]);
    coordinator(5_500_000);
    await disp.pass(); await disp.pass();
    expect(caps()).toEqual([['budget-cap:day-warn:DAY:tokens:10000000:50', 'status']]);
    coordinator(8_500_000);
    await disp.pass();
    expect(caps()).toEqual([['budget-cap:day-warn:DAY:tokens:10000000:50', 'status'], ['budget-cap:day-warn:DAY:tokens:10000000:80', 'status']]);
    coordinator(10_000_000);
    env.backlog.add({ id: 'task-1' });
    const r = await disp.pass(); await disp.settled();
    expect(launches).toEqual([]);
    expect(r.blocked).toMatch(/^Daily spend cap reached: 10M of 10M tokens today/);
    expect(caps().at(-1)).toEqual(['budget-cap:day:DAY:tokens:10000000', 'blocker']);
  });

  it('at the daily cap: nothing starts, a stage waiting for verification is still verified, one notice per day', async () => {
    vi.stubEnv('MINIONS_AUTH_METHOD', 'api-key');
    try {
      const v = verifier();
      const { env, disp, launches } = setup(approve, (c) => { unit(c); c.budgets = { dailyUsd: 5, taskUsd: null }; }, () => exit({ tokens: 3_000_000 }), { verify: v.verify });
      env.backlog.add({ id: 'task-1' });
      await drive(disp);
      await disp.pass(); await disp.settled();
      expect(launches.map((l) => l.stage.role)).toEqual(['engineer']);
      expect(v.runs.map((r) => r.key)).toEqual(['task-1']);
      const notices = pending(env.db, { includeWaiting: true }).filter((n) => n.key.startsWith('budget-cap:'));
      expect(notices.map((n) => n.key)).toEqual([expect.stringMatching(/^budget-cap:day:\d{4}-\d{2}-\d{2}:5$/)]);
      expect(notices[0]!.text).toMatch(/^Daily spend cap reached: ~\$9\.00 of \$5 \(estimated\) today .*Raise it with \/budget day \$<amount> \(or off\)\.$/);
    } finally { vi.unstubAllEnvs(); }
  });

  it('at the daily cap: a gate stage behind a blocked dependency is not verified', async () => {
    vi.stubEnv('MINIONS_AUTH_METHOD', 'api-key');
    try {
      const v = verifier();
      const { env, disp } = setup(approve, (c) => { unit(c); c.workflows = { ...c.workflows, review: ['reviewer'] }; c.budgets = { dailyUsd: 5, taskUsd: null }; }, () => exit({ tokens: 3_000_000 }), { verify: v.verify });
      env.backlog.add({ id: 'task-1' });
      await drive(disp); // reaches the cap
      v.runs.length = 0;
      env.backlog.add({ id: 'task-2', status: 'blocked' });
      env.backlog.add({ id: 'task-3', workflow: 'review', branch: env.db.leases({ taskId: 'task-1', all: true })[0]!.branch, dependencies: ['task-2'] });
      const pass = async () => { const r = await disp.pass(); await disp.settled(); return r; };
      expect((await pass()).blocked).toMatch(/^Daily spend cap reached/);
      expect(v.runs).toEqual([]);
      // The same stage is verified once only the cap holds it.
      await env.backlog.closeTask('task-2', 'done');
      await pass();
      expect(v.runs.map((r) => r.key)).toEqual(['task-3']);
    } finally { vi.unstubAllEnvs(); }
  });

  it('red: back to the engineer as a counted repair with the failing command and output tail in its brief', async () => {
    let n = 0;
    const v = verifier(() => (++n === 1 ? { state: 'red', command: 'npm run test:unit', detail: '`npm run test:unit` failed twice\nexpected 2 to be 3' } : { state: 'passed' }));
    const briefs: { priorFindings: { role: string; findings: unknown[] }[] }[] = [];
    const { env, disp, launches, notified } = setup((i) => {
      if (i.claim.role === 'engineer') briefs.push(JSON.parse(readFileSync(join(paths(env).briefs, `${i.claim.leaseId}.json`), 'utf8')));
      return approve(i);
    }, unit, undefined, { verify: v.verify });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'engineer', 'reviewer']);
    expect(env.db.repairCycles('task-1')).toBe(1);
    const finding = briefs[1]!.priorFindings.find((f) => f.role === 'verify')!;
    expect(finding.findings.join('\n')).toMatch(/verification failed at [0-9a-f]{40}: `npm run test:unit`[\s\S]*expected 2 to be 3/);
    expect(briefs[0]!.priorFindings.some((f) => f.role === 'verify')).toBe(false);
    expect(notified).toEqual([]);
    expect((await env.backlog.getTask('task-1')).status).toBe('delivered');
  });

  it('red at the repair limit: awaiting-human and a replan hold', async () => {
    const v = verifier(() => ({ state: 'red', command: 'npm run test:unit', detail: 'boom' }));
    const { env, disp, notified } = setup(approve, (c) => { unit(c); c.execution.maxRepairCyclesBeforeReplan = 1; }, undefined, { verify: v.verify });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect((await env.backlog.getTask('task-1')).status).toBe('awaiting-human');
    expect(notified.map((h) => h.kind)).toEqual(['replan']);
  });

  it('transient (a setup problem): blocked with a setup hint and a hold, no repair cycle', async () => {
    const v = verifier(() => ({ state: 'transient', detail: '`npm run test:unit` failed (exit 127: command not found): a setup problem' }));
    const { env, disp, launches, notified } = setup(approve, unit, undefined, { verify: v.verify });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer']);
    expect((await env.backlog.getTask('task-1')).status).toBe('blocked');
    expect(env.db.repairCycles('task-1')).toBe(0);
    expect(notified).toEqual([expect.objectContaining({ kind: 'blocked', message: expect.stringMatching(/a setup problem, not a code failure.*verification\.setupCommands/) })]);
  });

  it('the reason of a transient detail stays its first line, whole, when the output tail is longer than the limit', () => {
    const d = clipDetail('`npm run test:unit` timed out after 30 min', [...Array.from({ length: 30 }, () => 'x'.repeat(300)), 'the end']);
    expect(d.split('\n')[0]).toBe('`npm run test:unit` timed out after 30 min');
    expect(d).toMatch(/\nthe end$/);
    expect(d).toHaveLength(3_000);
  });

  it('transient (a timeout): blocked with the command, the limit and the last output lines, not a setup problem', async () => {
    const v = verifier(() => ({ state: 'transient', detail: '`npm run test:unit` timed out after 30 min\nold line\n\u2713 a.test.ts\n\n\u2713 b.test.ts\n\u2713 c.test.ts',
      timeout: { command: 'npm run test:unit', after: '30 min' } }));
    const { env, disp, notified } = setup(approve, unit, undefined, { verify: v.verify });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect((await env.backlog.getTask('task-1')).status).toBe('blocked');
    expect(env.db.repairCycles('task-1')).toBe(0);
    expect(notified.map((h) => h.kind)).toEqual(['blocked']);
    expect(notified[0]!.message).toMatch(/the verification of [0-9a-f]{12} timed out after 30 min on `npm run test:unit` \(the last output lines: \u2713 a\.test\.ts \| \u2713 b\.test\.ts \| \u2713 c\.test\.ts\)/);
    expect(notified[0]!.message).not.toMatch(/setup/);
  });

  it('no verification commands: no verify step; verify:full adds the periodic commands', async () => {
    const v = verifier();
    const { env, disp, launches } = setup(approve, (c) => { c.verification.commands = []; }, undefined, { verify: v.verify });
    env.backlog.add({ id: 'task-1' });
    await drive(disp);
    expect(launches.map((l) => l.stage.role)).toEqual(['engineer', 'reviewer']);
    expect(v.runs).toEqual([]);

    const w = verifier();
    const full = setup(approve, (c) => { unit(c); c.verification.periodic = { commands: ['npm run test:integration'] }; c.execution.maxActiveTasks = 2; c.execution.maxEngineers = 2; },
      undefined, { verify: w.verify, now: () => new Date('2026-01-01T00:00:00Z') });
    full.env.db.setMeta(PERIODIC_META, JSON.stringify({ base: full.env.baseSha, at: '2026-01-01T00:00:00Z', outcome: 'passed' })); // not due
    full.env.backlog.add({ id: 'task-1', labels: [VERIFY_FULL_LABEL] });
    await drive(full.disp);
    expect(w.runs.map((r) => r.commands)).toEqual([['npm run test:unit', 'npm run test:integration']]);
  });

  it('periodic: runs on the base head when due and moved; a failure files one verify:periodic task and a notice, never a duplicate', async () => {
    let now = new Date('2026-01-01T00:00:00Z');
    const v = verifier((r) => (r.key === 'periodic' ? { state: 'red', command: 'npm run test:integration', detail: 'it broke' } : { state: 'passed' }));
    const { env, disp } = setup(approve, (c) => { unit(c); c.verification.periodic = { commands: ['npm run test:integration'], everyHours: 24 }; }, undefined, { verify: v.verify, now: () => now });
    const periodic = () => v.runs.filter((r) => r.key === 'periodic');
    await drive(disp);
    expect(periodic()).toEqual([expect.objectContaining({ key: 'periodic', head: env.baseSha, commands: ['npm run test:integration'] })]);
    const filed = [...env.backlog.tasks.values()].filter((t) => t.labels.includes('verify:periodic'));
    expect(filed.map((t) => t.title)).toEqual([`Periodic verification failed on ${env.baseSha.slice(0, 12)}: npm run test:integration`]);
    expect(pending(env.db, { includeWaiting: true }).filter((n) => n.key.startsWith('verify-periodic:'))).toHaveLength(1);

    // Due but the base did not move, or moved but not due yet: no run.
    now = new Date('2026-01-02T01:00:00Z');
    await drive(disp);
    now = new Date('2026-01-01T12:00:00Z');
    commitFile(env.layout.repo, 'later.txt', 'merged');
    await drive(disp);
    expect(periodic()).toHaveLength(1);
    // Due and moved: runs again; the open (here delivered, not yet on the base) task is not duplicated.
    now = new Date('2026-01-02T01:00:00Z');
    await drive(disp);
    expect(periodic()).toHaveLength(2);
    expect([...env.backlog.tasks.values()].filter((t) => t.labels.includes('verify:periodic'))).toHaveLength(1);
  });
});

describe('dispatcher: the conflict check before the review (docs/design/local-auto-integration.md, Merge stage)', () => {
  interface Brief { merge?: { source: string; approvedHead?: string; conflict: string; instruction: string }; priorFindings: { role: string; nextAction?: string }[] }
  /** Runs task-1 with a merge check that gives `answers` in turn (then clean), and records the order of what ran. */
  function checked(answers: (() => MergeTreeResult)[], mutate?: (c: MinionsConfig) => void, script: Script = (i) => (i.claim.role === 'reviewer' ? { verdict: 'approve' } : {})) {
    const order: string[] = [], log: string[] = [], calls: [string, string][] = [];
    const briefs: Brief[] = [];
    const s = setup((i) => {
      order.push(i.stage.agentType);
      briefs.push(JSON.parse(readFileSync(join(paths(s.env).briefs, `${i.claim.leaseId}.json`), 'utf8')) as Brief);
      return script(i);
    }, (c) => { c.verification.commands = ['npm run test:unit']; mutate?.(c); }, undefined, {
      verify: async () => { order.push('verify'); return { state: 'passed' }; },
      mergeCheck: async (base, head) => { order.push('check'); calls.push([base, head]); return (answers.shift() ?? (() => ({ state: 'clean' as const, tree: 't' })))(); },
      log: (l) => { log.push(l); },
    });
    s.env.backlog.add({ id: 'task-1' });
    const outcomes = () => s.env.db.evidenceOfKind('task-1', 'conflict-check').map((e) => e.outcome);
    return { ...s, order, log, calls, briefs, outcomes };
  }
  const conflict = () => ({ state: 'conflict' as const, files: ['src/a.ts', 'docs/b.md'] });

  it('a conflicting head goes to the merge stage before any verification or review, even on a later repair cycle', async () => {
    const s = checked([conflict]);
    s.env.db.incrementRepairs('task-1');
    await drive(s.disp);
    // The normal engineer: the conflict is no failed attempt.
    expect(s.order).toEqual(['minions:engineer', 'check', 'minions:engineer', 'check', 'verify', 'minions:reviewer']);
    const [first] = s.env.db.leases({ taskId: 'task-1', all: true });
    expect(s.calls[0]).toEqual([gitSync(s.env.layout.repo, 'rev-parse', 'main'), first!.head_sha]);
    expect(s.briefs[1]!.merge).toMatchObject({ source: 'pre-review', conflict: expect.stringMatching(/conflicts in: src\/a\.ts, docs\/b\.md$/), instruction: expect.stringContaining('git merge main') });
    expect(s.briefs[1]!.merge).not.toHaveProperty('approvedHead');
    // Nothing was approved before the merge: a full review, without the resolved finding.
    expect(s.briefs[2]!.merge).toBeUndefined();
    expect(s.briefs[2]!.priorFindings.map((f) => f.role)).not.toContain('conflict-check');
    expect(s.outcomes()).toEqual(['conflict', 'clean']);
    expect(s.log.join('\n')).toMatch(/task-1: conflict found before the review.*src\/a\.ts, docs\/b\.md/);
    expect(s.env.db.repairCycles('task-1')).toBe(2);
    expect((await s.env.backlog.getTask('task-1')).status).toBe('delivered');
  });

  it.each([
    ['clean', () => ({ state: 'clean' as const, tree: 't' }), /merges cleanly into main/],
    ['error', () => ({ state: 'error' as const, message: 'git merge-tree failed: boom' }), /conflict check of \w+ failed, the normal path goes on: git merge-tree failed: boom/],
    ['error', () => { throw new Error('no object store'); }, /the normal path goes on: no object store/],
  ])('%s: logged and recorded, then verify and review as before', async (outcome, answer, line) => {
    const s = checked([answer]);
    await drive(s.disp);
    expect(s.order).toEqual(['minions:engineer', 'check', 'verify', 'minions:reviewer']);
    expect(s.outcomes()).toEqual([outcome]);
    expect(s.log.join('\n')).toMatch(line);
    expect(s.env.db.repairCycles('task-1')).toBe(0);
  });

  it('a merge stage whose head conflicts again is sent back once more; the repair limit still ends it with a replan hold', async () => {
    const s = checked([conflict, conflict, conflict], (c) => { c.execution.maxRepairCyclesBeforeReplan = 3; });
    await drive(s.disp);
    expect(s.order).toEqual(['minions:engineer', 'check', 'minions:engineer', 'check', 'minions:engineer', 'check']);
    expect(s.briefs[2]!.merge?.source).toBe('pre-review');
    expect((await s.env.backlog.getTask('task-1')).status).toBe('awaiting-human');
    expect(s.notified.map((h) => h.kind)).toEqual(['replan']);
  });

  /** A checkout project whose minions/main has a landed commit that the owner's main does not have yet. */
  function checkoutProject(mergeCheck: DispatcherDeps['mergeCheck'], onLaunch: (env: Env) => void = () => {}, mutate?: (c: MinionsConfig) => void, more: Partial<DispatcherDeps> = {}) {
    const briefs: Brief[] = [];
    const s = setup((i) => {
      briefs.push(JSON.parse(readFileSync(join(paths(s.env).briefs, `${i.claim.leaseId}.json`), 'utf8')) as Brief);
      onLaunch(s.env);
      return {};
    }, mutate, undefined, {
      ...more, mergeCheck,
      scheduler: async (cfg) => new Scheduler({ db: s.env.db, backlog: s.env.backlog, config: cfg, layout: s.env.layout, handoff: paths(s.env), checkout: true }),
    });
    const { repo } = s.env.layout;
    const main = gitSync(repo, 'rev-parse', 'main');
    const wt = join(s.env.root, 'landed');
    gitSync(repo, 'worktree', 'add', '--detach', wt, main);
    const minions = commitFile(wt, 'landed.txt', 'landed');
    gitSync(repo, 'update-ref', 'refs/remotes/minions/main', minions);
    saveTeam(s.env.db, { shared: main, landed: minions });
    s.env.backlog.add({ id: 'task-1' });
    return { ...s, briefs, main, minions };
  }

  it('a checkout project: the check uses minions/main when it is ahead of main, and the merge stage names that commit', async () => {
    const bases: string[] = [];
    const s = checkoutProject(async (base) => {
      bases.push(base);
      // Only the landed commit conflicts; main itself merges cleanly.
      return base === s.minions ? { state: 'conflict', files: ['landed.txt'] } : { state: 'clean', tree: 't' };
    });
    await s.disp.pass(); await s.disp.settled();
    expect(s.minions).not.toBe(s.main);
    expect(bases).toEqual([s.minions]);
    expect(s.env.db.evidenceOfKind('task-1', 'conflict-check').map((e) => e.outcome)).toEqual(['conflict']);
    await s.disp.pass(); await s.disp.settled();
    expect(s.briefs[1]!.merge).toMatchObject({ source: 'pre-review', instruction: expect.stringContaining(`git merge ${s.minions}`) });
    expect(s.briefs[1]!.priorFindings.find((f) => f.role === 'conflict-check')!.nextAction).toContain(`Merge minions/main (\`git merge ${s.minions}\`) into the branch`);
  });

  it('a checkout project: periodic verification runs on minions/main while main waits, and not without a common base', async () => {
    const runs: VerifyRun[] = [];
    const verify: DispatcherDeps['verify'] = async (r) => { runs.push(r); return { state: 'red', command: 'npm run slow', detail: 'it broke' }; };
    const s = checkoutProject(undefined, undefined, (c) => { c.verification.periodic = { commands: ['npm run slow'] }; }, { verify });
    saveTeam(s.env.db, { swap: { to: 'x', shared: null } }); // a landing is being recorded
    await s.disp.pass(); await s.disp.settled();
    expect(runs).toEqual([]);
    saveTeam(s.env.db, { swap: null });
    await s.disp.pass(); await s.disp.settled();
    expect(runs.filter((r) => r.key === 'periodic').map((r) => r.head)).toEqual([s.minions]);
    const filed = [...s.env.backlog.tasks.values()].find((t) => t.labels.includes('verify:periodic'));
    expect(filed!.description).toContain(`failed on minions/main at ${s.minions}`);
  });

  it('a checkout project without a common base: recorded as an error, the task goes on to the review', async () => {
    let checks = 0;
    const s = checkoutProject(async () => { checks++; return { state: 'clean', tree: 't' }; },
      (env) => saveTeam(env.db, { swap: { to: 'x', shared: null } })); // a landing is being recorded when the engineer ends
    await s.disp.pass(); await s.disp.settled();
    expect(checks).toBe(0);
    expect(s.env.db.evidenceOfKind('task-1', 'conflict-check').map((e) => e.outcome)).toEqual(['error']);
    expect((await s.env.backlog.getTask('task-1')).status).toBe('reviewing');
    expect(s.env.db.repairCycles('task-1')).toBe(0);
  });

  it('a partial result is not checked, and a failed merge attempt is a normal repair that still names the conflict', async () => {
    let n = 0;
    const s = checked([conflict], undefined, () => (++n === 2 ? { status: 'partial' } : {}));
    await s.disp.pass(); await s.disp.settled();
    await s.disp.pass(); await s.disp.settled();
    expect(s.order).toEqual(['minions:engineer', 'check', 'minions:engineer']);
    clearHold(s.env.db, 'task-1', 'test');
    await s.disp.pass(); await s.disp.settled();
    expect(s.order[3]).toBe('minions:engineer-deep');
    expect(s.briefs[2]!.merge).toBeUndefined();
    expect(s.briefs[2]!.priorFindings.map((f) => f.role)).toContain('conflict-check');
  });
});

describe('dispatcher: idle with open goals (docs/design/autonomy.md Decision 18.3)', () => {
  type Row = { started_at: string; ended_at: string | null; reason: string; open_goals: number };
  const rows = (env: Env) => env.db.all<Row>('SELECT started_at, ended_at, reason, open_goals FROM idle_intervals ORDER BY id');

  it('opens an interval when nothing runs with open goals, switches on a pause, and closes it once work runs', async () => {
    let now = new Date('2026-01-01T00:00:00Z');
    const facts = { openGoals: ['elo', 'nps'], exhausted: false, queued: 0 };
    const { env, disp } = setup((i) => (i.claim.role === 'reviewer' ? { verdict: 'approve' } : {}), undefined, undefined, { now: () => now, idleFacts: async () => facts });
    await disp.pass();
    expect(rows(env)).toEqual([{ started_at: '2026-01-01T00:00:00.000Z', ended_at: null, reason: 'pending', open_goals: 2 }]);
    now = new Date('2026-01-01T00:10:00Z');
    await disp.pass(); // unchanged: no new row
    expect(rows(env)).toHaveLength(1);
    env.db.setPaused({ starts: true });
    await disp.pass();
    expect(rows(env).map((r) => [r.reason, r.ended_at])).toEqual([['pending', '2026-01-01T00:10:00.000Z'], ['paused', null]]);
    env.db.setPaused({ starts: false });
    env.backlog.add({ id: 'task-1' });
    facts.queued = 1;
    now = new Date('2026-01-01T00:20:00Z');
    expect((await disp.pass()).started.map((s) => s.taskId)).toEqual(['task-1']);
    await disp.settled();
    expect(rows(env).map((r) => [r.reason, r.ended_at])).toEqual([['pending', '2026-01-01T00:10:00.000Z'], ['paused', '2026-01-01T00:20:00.000Z']]);
  });

  it('a new dispatcher closes the interval its predecessor left open at the last pass it saw (downtime is not idle)', async () => {
    let now = new Date('2026-01-01T00:00:00Z');
    const idleFacts = async () => ({ openGoals: ['elo'], exhausted: true, queued: 0 });
    const { env, disp } = setup(() => ({}), undefined, undefined, { now: () => now, idleFacts });
    await disp.pass();
    now = new Date('2026-01-01T00:05:00Z');
    await disp.pass();
    // The dispatcher stops; a new one starts an hour later.
    now = new Date('2026-01-01T01:05:00Z');
    const next = new Dispatcher({ db: env.db, paths: paths(env), config: async () => structuredClone(env.config),
      scheduler: async (cfg) => new Scheduler({ db: env.db, backlog: env.backlog, config: cfg, layout: env.layout, handoff: paths(env) }),
      launch: async () => { throw new Error('no launch'); }, taskStatus: async () => null, notify: () => undefined, now: () => now, idleFacts });
    await next.pass();
    expect(rows(env)).toEqual([
      { started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:05:00.000Z', reason: 'exhausted', open_goals: 1 },
      { started_at: '2026-01-01T01:05:00.000Z', ended_at: null, reason: 'exhausted', open_goals: 1 },
    ]);
  });

  it('records nothing without idleFacts, and a failing idleFacts never fails the pass', async () => {
    const { env, disp } = setup(() => ({}));
    await disp.pass();
    const broken = setup(() => ({}), undefined, undefined, { idleFacts: async () => { throw new Error('no goals'); } });
    await expect(broken.disp.pass()).resolves.toMatchObject({ started: [] });
    expect(rows(env)).toEqual([]);
    expect(rows(broken.env)).toEqual([]);
  });
});

describe('headless worker plumbing', () => {
  it('hooks treat a headless worker as a worker, never as the coordinator', async () => {
    const input = { tool_name: 'Bash', tool_input: { command: 'minions work claim task-9' }, cwd: '/workspace/repo' };
    expect(asWorkerInput(input, {})).toBe(input);
    const w = asWorkerInput(input, { [WORKER_LEASE_ENV]: 'lease-1', MINIONS_WORKER_ROLE: 'engineer' }) as Record<string, unknown>;
    expect(w).toMatchObject({ agent_id: 'headless-lease-1', agent_type: 'minions:engineer' });
    expect(preBashHook(input).reason).toMatch(/^allow/);
    expect(preBashHook(w).reason).toMatch(/^deny/);
    const stop = await stopHook({}, async () => { throw new Error('not loaded'); }, { [WORKER_LEASE_ENV]: 'lease-1' });
    expect(stop.reason).toMatch(/allow: headless worker/);
  });

  it('the worker env carries the lease marker and never the coordinator\'s Telegram or credentials', () => {
    const env = workerEnv({ PATH: '/bin', TELEGRAM_BOT_TOKEN: 'x', GH_TOKEN: 'y', ANTHROPIC_API_KEY: 'z', MINIONS_SESSION: 'general', SECRET_THING: 's' }, '/state/run/dispatch/config/lease-1',
      { method: 'login', envName: 'CLAUDE_CODE_OAUTH_TOKEN', token: 'tok', source: 'f' }, { leaseId: 'lease-1', role: 'engineer', tmp: '/tmp/x', scratchDir: '/scratch/lease-1' });
    expect(env).toMatchObject({ PATH: '/bin', MINIONS_WORKER_LEASE: 'lease-1', MINIONS_WORKER_ROLE: 'engineer', CLAUDE_CODE_OAUTH_TOKEN: 'tok', TMPDIR: '/scratch/lease-1', CLAUDE_CONFIG_DIR: '/state/run/dispatch/config/lease-1' });
    for (const k of ['TELEGRAM_BOT_TOKEN', 'GH_TOKEN', 'ANTHROPIC_API_KEY', 'MINIONS_SESSION', 'SECRET_THING']) expect(env).not.toHaveProperty(k);
  });

  it('reads usage and the session id from the stream-json log', () => {
    const log = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc-123', model: 'claude-sonnet' }),
      'some stderr line',
      JSON.stringify({ type: 'result', session_id: 'abc-123', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 1 } }),
    ].join('\n');
    expect(parseStreamLine('not json')).toBeNull();
    expect(summarizeWorkerLog(log)).toEqual({ tokens: 116, model: 'claude-sonnet', sessionId: 'abc-123', tail: 'some stderr line' });
  });
});
