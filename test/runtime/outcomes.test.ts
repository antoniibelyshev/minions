// Task outcome records (docs/design/autonomy.md Decision 19): the row the dispatcher writes once per terminal task, and
// the aggregates status and the retrospective read. A fixed clock; no subprocess.
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeDb } from '../../src/runtime/db.js';
import { enqueue } from '../../src/runtime/outbox.js';
import { recordLeaseUsage } from '../../src/runtime/spend.js';
import { settlePeriodic } from '../../src/runtime/verify-step.js';
import { humanOutcomes, namesBaseConflict, outcomeAggregate, outcomeLine, outcomesStatus, recordOutcomes } from '../../src/runtime/outcomes.js';
import { collectStatus, humanStatus } from '../../src/runtime/commands.js';
import { humanGoalsList } from '../../src/backlog/commands.js';
import { goalsView, readGoalsState, writeGoalsState } from '../../src/runtime/goals.js';
import { MemoryBacklog } from '../backlog/harness.js';
import { makeDbEnv, tmp } from './fixtures.js';

const at = (min: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + min * 60_000);
const iso = (min: number) => at(min).toISOString();
/** Events and outbox rows take the fake clock's time. */
const clock = (min: number) => vi.setSystemTime(at(min));
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: at(0) }); });
afterEach(() => { vi.useRealTimers(); });
const db = () => new RuntimeDb(join(tmp('minions-outcomes-'), 'minions.db'));

let n = 0;
function lease(d: RuntimeDb, taskId: string, role: string, attempt: number, start: number, end: number | null): string {
  const id = `lease-${++n}`;
  d.exec(`INSERT INTO leases (id, task_id, role, attempt, holder, config_revision, started_at, ended_at, status)
    VALUES (?, ?, ?, ?, 'dispatcher', 1, ?, ?, ?)`, id, taskId, role, attempt, iso(start), end === null ? null : iso(end), end === null ? 'active' : 'completed');
  return id;
}
const integration = (d: RuntimeDb, taskId: string, outcome: string, end: number) =>
  d.exec(`INSERT INTO integrations (task_id, branch, head_sha, phase, queued_at, ended_at, outcome) VALUES (?, 'b', 'h', ?, ?, ?, ?)`, taskId, outcome, iso(end - 1), iso(end), outcome);
const row = (d: RuntimeDb, id: string) => d.get<Record<string, unknown>>('SELECT * FROM task_outcomes WHERE task_id = ?', id);

/** task-1: landed after a repair, one owner question, one hold and one integration retry. */
function landedWithRepair(d: RuntimeDb): void {
  const e1 = lease(d, 'task-1', 'engineer', 1, 0, 30);
  clock(30);
  recordLeaseUsage(d, e1, { tokens: 100_000, model: 'opus', source: 'record' });
  recordLeaseUsage(d, e1, { tokens: 150_000, model: 'opus', source: 'record' }); // cumulative: the latest counts
  const r1 = lease(d, 'task-1', 'reviewer', 1, 31, 40);
  clock(40);
  recordLeaseUsage(d, r1, { tokens: 50_000, model: 'sonnet', source: 'record' });
  d.incrementRepairs('task-1');
  const e2 = lease(d, 'task-1', 'engineer', 2, 41, 60);
  clock(60);
  recordLeaseUsage(d, e2, { tokens: 200_000, model: 'opus', source: 'record' });
  enqueue(d, { key: 'question:task-1:1', kind: 'question', taskId: 'task-1', text: 'Which schema?' });
  enqueue(d, { key: 'status:task-1', kind: 'status', taskId: 'task-1', text: 'not a question' });
  d.addEvent('dispatch-decision', 'task-1', { kind: 'invalid' }, iso(45));
  integration(d, 'task-1', 'conflict', 70);
  integration(d, 'task-1', 'landed', 90);
}

describe('recordOutcomes: one row per terminal task', () => {
  it('records a landed task with its tokens, wall time, attempts, repair, hold, question and integration retry', () => {
    const d = db();
    landedWithRepair(d);
    expect(recordOutcomes(d, [{ id: 'task-1', status: 'done' }], at(100))).toEqual(['task-1']);
    expect(row(d, 'task-1')).toEqual({
      task_id: 'task-1', outcome: 'landed', recorded_at: iso(100), started_at: iso(0), ended_at: iso(90), wall_ms: 90 * 60_000,
      tokens: 400_000, attempts: 2, repair_cycles: 1, holds: 1, questions: 1, integration_retries: 1, model: 'opus',
      data_json: JSON.stringify({ status: 'done', leases: 3, holdKinds: { invalid: 1 } }),
    });
  });

  it('records a cancelled task; skips tasks the runtime never saw and tasks that are not terminal', () => {
    const d = db();
    lease(d, 'task-2', 'engineer', 1, 0, 10);
    lease(d, 'task-3', 'engineer', 1, 0, null);
    const got = recordOutcomes(d, [
      { id: 'task-2', status: 'cancelled' }, { id: 'task-3', status: 'implementing' }, { id: 'task-old', status: 'done' },
    ], at(20));
    expect(got).toEqual(['task-2']);
    expect(row(d, 'task-2')).toMatchObject({ outcome: 'cancelled', tokens: 0, attempts: 1, repair_cycles: 0, holds: 0, questions: 0, integration_retries: 0, wall_ms: 10 * 60_000, model: null });
    expect(row(d, 'task-3')).toBeUndefined();
    expect(row(d, 'task-old')).toBeUndefined();
  });

  it('a task seen only through events counts from its first event; wall time never runs past the recording', () => {
    const d = db();
    d.addEvent('claim-refused', 'task-4', null, iso(5));
    recordOutcomes(d, [{ id: 'task-4', status: 'blocked' }], at(8));
    expect(row(d, 'task-4')).toMatchObject({ outcome: 'blocked', started_at: iso(5), ended_at: iso(5), wall_ms: 0 });
  });

  it('job-finished and experiment-finished holds (a result handed to the coordinator) are not counted as holds or interventions', () => {
    const d = db();
    for (const id of ['task-6', 'task-7']) {
      lease(d, id, 'engineer', 1, 0, 5);
      d.addEvent('dispatch-decision', id, { kind: 'job-finished', message: 'job done' }, iso(6));
      d.addEvent('dispatch-decision', id, { kind: 'experiment-finished', message: 'kept' }, iso(6));
    }
    d.addEvent('dispatch-decision', 'task-7', { kind: 'no-result', message: 'x' }, iso(7));
    recordOutcomes(d, [{ id: 'task-6', status: 'done' }, { id: 'task-7', status: 'done' }], at(10));
    expect(row(d, 'task-6')).toMatchObject({ holds: 0 });
    expect(row(d, 'task-7')).toMatchObject({ holds: 1 });
    const a = outcomeAggregate(d, iso(0));
    expect(a).toMatchObject({ holds: 1, interventionRate: 0.5 });
    expect(outcomeLine(a)).toMatch(/, 1 hold \(top: no-result 1\)$/);
  });

  it('is idempotent: later passes neither rewrite nor duplicate the row', () => {
    const d = db();
    landedWithRepair(d);
    recordOutcomes(d, [{ id: 'task-1', status: 'done' }], at(100));
    const first = row(d, 'task-1');
    d.incrementRepairs('task-1');
    d.addEvent('dispatch-decision', 'task-1', { kind: 'late' }, iso(120));
    expect(recordOutcomes(d, [{ id: 'task-1', status: 'done' }], at(130))).toEqual([]);
    expect(recordOutcomes(d, [{ id: 'task-1', status: 'cancelled' }], at(140))).toEqual([]);
    expect(row(d, 'task-1')).toEqual(first);
    expect(d.get<{ n: number }>('SELECT COUNT(*) AS n FROM task_outcomes')!.n).toBe(1);
  });
});

describe('aggregates since the last retrospective', () => {
  function three(d: RuntimeDb): void {
    lease(d, 'task-0', 'engineer', 1, 0, 5);
    recordOutcomes(d, [{ id: 'task-0', status: 'done' }], at(10)); // before the retro
    landedWithRepair(d);
    recordOutcomes(d, [{ id: 'task-1', status: 'done' }], at(100));
    const e = lease(d, 'task-2', 'engineer', 1, 100, 130);
    clock(130);
    recordLeaseUsage(d, e, { tokens: 600_000, model: 'opus', source: 'record' });
    recordOutcomes(d, [{ id: 'task-2', status: 'done' }, { id: 'task-5', status: 'cancelled' }], at(140));
    lease(d, 'task-5', 'engineer', 1, 130, 135);
    recordOutcomes(d, [{ id: 'task-5', status: 'cancelled' }], at(150));
  }

  it('counts by outcome, medians and maxima, repair and intervention rates over the rows since the retro', () => {
    const d = db();
    three(d);
    const a = outcomeAggregate(d, iso(50));
    expect(a).toEqual({
      since: iso(50), count: 3, byOutcome: { landed: 2, cancelled: 1, blocked: 0 },
      tokens: { median: 400_000, max: 600_000 }, wallMs: { median: 30 * 60_000, max: 90 * 60_000 },
      repairs: 1, repairRate: 0.33, holds: 1, holdKinds: { invalid: 1 }, questions: 1, integrationRetries: 1, retryCauses: { conflict: 1, approvalRequeue: 0 }, reviewerConflicts: 0, preReviewConflicts: 0, conflictRepairs: { count: 0, medianTokens: 0, maxTokens: 0 }, interventionRate: 0.33, periodicFailures: 0,
    });
    expect(outcomeLine(a)).toBe('2 landed, 1 cancelled, median 400k tokens, median 0h30m, 1 repair, 1 owner question, 1 hold (top: invalid 1)');
    expect(outcomeAggregate(d, iso(0)).count).toBe(4);
    expect(outcomeLine(outcomeAggregate(d, iso(200)))).toBeNull();
  });

  it('breaks holds down by kind over the window; other kinds count as other, a record from before the kinds as none', () => {
    const d = db();
    const land = (id: string, min: number, kinds: string[]) => {
      lease(d, id, 'engineer', 1, min - 5, min - 1);
      for (const kind of kinds) d.addEvent('dispatch-decision', id, { kind }, iso(min - 1));
      recordOutcomes(d, [{ id, status: 'done' }], at(min));
    };
    land('task-0', 10, ['replan']); // before the window
    land('task-1', 60, ['needs-split', 'partial', 'claim-failed', 'job-finished']);
    land('task-2', 70, ['partial', 'budget-cap', 'publication']);
    land('task-3', 80, []);
    land('task-old', 90, ['blocked', 'blocked']);
    d.exec("UPDATE task_outcomes SET data_json = ? WHERE task_id = 'task-old'", JSON.stringify({ status: 'done', leases: 1 }));
    const { recent, sinceRetro: a } = outcomesStatus(d, iso(50));
    expect(Object.fromEntries(recent.map((r) => [r.taskId, r.holdKinds]))).toEqual({
      'task-0': { replan: 1 }, 'task-1': { 'needs-split': 1, partial: 1, other: 1 }, 'task-2': { partial: 1, 'budget-cap': 1, other: 1 }, 'task-3': {}, 'task-old': {},
    });
    expect(a.holds).toBe(8);
    expect(a.holdKinds).toEqual({ 'needs-split': 1, partial: 2, 'budget-cap': 1, other: 2 });
    expect(outcomeLine(a)).toMatch(/, 8 holds \(top: partial 2\)$/); // a tie with other: the named kind
    // An aggregate from an older runtime (status --all) or a window of old records only: the total alone.
    for (const holdKinds of [undefined, {}]) expect(outcomeLine({ ...a, holdKinds })).toMatch(/, 8 holds$/);
  });

  it('conflict repairs: the tokens of the leases between a conflict and the next integration', () => {
    const d = db();
    const spend = (role: string, start: number, tokens: number) => recordLeaseUsage(d, lease(d, 'task-1', role, 1, start, start + 5), { tokens, model: 'opus', source: 'record' });
    spend('engineer', 0, 900_000);
    integration(d, 'task-1', 'conflict', 20);
    spend('engineer', 21, 200_000);
    spend('reviewer', 30, 50_000);
    integration(d, 'task-1', 'conflict', 50);
    spend('engineer', 51, 100_000);
    integration(d, 'task-1', 'red', 70);
    spend('engineer', 71, 800_000);
    integration(d, 'task-1', 'landed', 90);
    recordOutcomes(d, [{ id: 'task-1', status: 'done' }], at(100));
    const a = outcomeAggregate(d, iso(0));
    expect(a.conflictRepairs).toEqual({ count: 2, medianTokens: 175_000, maxTokens: 250_000 });
    expect(outcomeLine(a)).toContain('2 conflict repairs (median 175k tokens)');
  });

  it('splits retries by cause and counts reviewer conflicts, for rows recorded before the split existed too', () => {
    const d = db();
    const run = (taskId: string, phase: string, head: string, end: number) => d.exec(
      'INSERT INTO integrations (task_id, branch, head_sha, phase, queued_at, ended_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?)', taskId, 'b', head, phase, iso(end - 1), iso(end), phase);
    const review = (taskId: string, verdict: string, findings: unknown[], valid = 1) => d.exec('UPDATE leases SET result_json = ?, result_valid = ? WHERE id = ?',
      JSON.stringify({ verdict, findings }), valid, lease(d, taskId, 'reviewer', 1, 1, 2));
    // Approved by the owner, then a conflict, then red, then a new head after a wait for approval: 4 retries.
    [['awaiting-approval', 'h1'], ['conflict', 'h1'], ['red', 'h2'], ['awaiting-approval', 'h3'], ['landed', 'h4']].forEach(([p, h], i) => run('task-1', p!, h!, 10 * (i + 1)));
    review('task-1', 'request-changes', ['The branch conflicts with main in docs/cli.md.', 'Merging main conflicts in docs/guide.md.']); // one result, one count
    review('task-1', 'request-changes', [{ text: 'It conflicts with the current base 8747be9c in three files.', severity: 'major' }]);
    review('task-1', 'request-changes', ['A test is missing.']);
    review('task-1', 'approve', ['The branch conflicts with main in docs/cli.md.']);
    review('task-1', 'request-changes', ['The branch conflicts with main in docs/cli.md.'], 0);
    // Found before the review: neither a retry nor a reviewer conflict.
    for (const outcome of ['conflict', 'clean', 'error', 'conflict']) d.addEvidence({ task_id: 'task-1', head_sha: 'h1', kind: 'conflict-check', config_revision: 1, outcome, details_json: null });
    run('task-2', 'conflict', 'h', 20); // cancelled after its only run: nothing was retried
    recordOutcomes(d, [{ id: 'task-1', status: 'done' }], at(100));
    lease(d, 'task-2', 'engineer', 1, 0, 5);
    recordOutcomes(d, [{ id: 'task-2', status: 'cancelled' }], at(100));
    const a = outcomeAggregate(d, iso(0));
    expect(a).toMatchObject({ integrationRetries: 4, retryCauses: { conflict: 1, approvalRequeue: 1 }, reviewerConflicts: 2, preReviewConflicts: 2 });
  });

  it.each([
    ["the branch conflicts with the brief's base and omits the experiments", true],
    ['The base moved to 210d751d (task-255): the branch conflicts with it in four files', true],
    ["The head cannot land: the brief's base 299918b3 (task-256) conflicts with it in two docs files", true],
    ['The branch is based on 47f01b52 and conflicts with main (908e96d7) in src/host/status-all.ts', true],
    ['Merge conflict with `main`.', true],
    ['The branch conflicts with minions/main in docs/cli.md', true],
    ['Merge main and resolve the conflict in docs/cli.md', true],
    ['The conflicts with main must be resolved first.', true],
    ['docs/cli.md:12 still has <<<<<<< HEAD', true],
    ['A conflict marker is left in docs/cli.md', true],
    ['No conflict with main.', false],
    ['The head does not conflict with main', false],
    ['The conflict with main was resolved by dropping a test', false],
    ['No conflict markers are left', false],
    ['The text conflicts with the main design goal', false],
    ['The override conflicts with the base class', false],
    ['The option conflicts with main.ts', false],
    ['In main, the two flags conflict with each other', false],
    ['Two tests conflict over a port. Rebuild after main moves.', false],
  ])('reviewer conflict rule: %j -> %s', (text, hit) => { expect(namesBaseConflict(text)).toBe(hit); });

  it('formats short durations in seconds and tokens below 1M in k', () => {
    const base = outcomeAggregate(db(), iso(0));
    const line = (tokens: number, wallMs: number) => outcomeLine({ ...base, count: 1, byOutcome: { landed: 1, cancelled: 0, blocked: 0 }, tokens: { median: tokens, max: tokens }, wallMs: { median: wallMs, max: wallMs } });
    expect(line(150_000, 42_000)).toBe('1 landed, median 150k tokens, median 42s, 0 repairs, 0 owner questions');
    expect(line(950, 0)).toContain('median 950 tokens, median 0s');
    expect(line(999_400, 59_999)).toContain('median 999k tokens, median 59s');
    expect(line(999_600, 60_000)).toContain('median 1M tokens, median 0h01m');
    expect(line(2_140_000, 80 * 60_000)).toContain('median 2.1M tokens, median 1h20m');
  });

  it('status: the last records newest first and the aggregate since the retro', () => {
    const d = db();
    three(d);
    const s = outcomesStatus(d, iso(50));
    expect(s.recent.map((r) => r.taskId)).toEqual(['task-5', 'task-2', 'task-1', 'task-0']);
    expect(s.sinceRetro.count).toBe(3);
    expect(humanOutcomes(s)).toBe('task outcomes since the last retrospective: 2 landed, 1 cancelled, median 400k tokens, median 0h30m, 1 repair, 1 owner question, 1 hold (top: invalid 1)');
    expect(outcomesStatus(d, null).sinceRetro.count).toBe(4);
  });

  it('minions status carries the outcomes block and its line: only the outcomes after the retro recorded in goals.json (the CLI passes no backlog to the goals view)', async () => {
    const env = makeDbEnv();
    three(env.db);
    const state = join(env.root, 'state');
    const before = await collectStatus({ db: env.db, config: env.config, state, backlog: async () => env.backlog, goals: () => goalsView('## Elo\n', readGoalsState(state), undefined) });
    expect(before.outcomes?.sinceRetro.count).toBe(4);
    await writeGoalsState(state, { ...readGoalsState(state), retro: { at: iso(50), done: 0, summary: 'r' } });
    const s = await collectStatus({ db: env.db, config: env.config, state, backlog: async () => env.backlog, goals: () => goalsView('## Elo\n', readGoalsState(state), undefined) });
    expect(s.outcomes?.recent).toHaveLength(4);
    expect(s.outcomes?.sinceRetro).toMatchObject({ since: iso(50), count: 3, retryCauses: { conflict: 1, approvalRequeue: 0 }, reviewerConflicts: 0 });
    expect(humanStatus(s)).toContain('task outcomes since the last retrospective: 2 landed, 1 cancelled');
    const noGoals = await collectStatus({ db: env.db, config: env.config, state, backlog: async () => env.backlog });
    expect(noGoals.outcomes?.sinceRetro).toMatchObject({ since: iso(50), count: 3 });
  });

  it('minions status shows the next weekly review, counted from the mark in goals.json', async () => {
    const env = makeDbEnv();
    env.config.routine = { enabled: true };
    three(env.db);
    const state = join(env.root, 'state');
    const last = { at: iso(50), landed: 4, finding: null };
    await writeGoalsState(state, { ...readGoalsState(state), review: last });
    const s = await collectStatus({ db: env.db, config: env.config, state, backlog: async () => env.backlog });
    expect(s.review).toEqual({ last, dueAt: '2026-11-08T07:00:00.000Z', landedSince: 2 });
    expect(humanStatus(s)).toContain(`review: last ${iso(50)}; next from 2026-11-08T07:00:00.000Z, once 3 tasks landed (2 since the last)`);
    env.config.routine = { enabled: true, reviewEveryDays: 0 };
    expect(humanStatus(await collectStatus({ db: env.db, config: env.config, state, backlog: async () => env.backlog }))).not.toContain('review: last');
  });

  it('counts regressions from the backlog on each read: a fix filed later still counts on its cause', () => {
    const d = db();
    three(d);
    const stored = row(d, 'task-1');
    expect(outcomeAggregate(d, iso(50), [{}])).toMatchObject({ regressions: 0, regressionRate: 0 });
    const tasks = [{ regressionOf: 'task-1' }, { regressionOf: 'task-1' }, { regressionOf: 'task-0' }, {}]; // task-0 landed before the retro
    const s = outcomesStatus(d, iso(50), tasks);
    expect(Object.fromEntries(s.recent.map((r) => [r.taskId, r.regressions]))).toEqual({ 'task-0': 1, 'task-1': 2, 'task-2': 0, 'task-5': 0 });
    expect(s.sinceRetro).toMatchObject({ regressions: 2, regressionRate: 0.5 }); // one cause of the two landed
    expect(humanOutcomes(s)).toMatch(/, 2 regressions$/);
    expect(row(d, 'task-1')).toEqual(stored);
    // The backlog was not read: no number rather than a false 0.
    expect(outcomeAggregate(d, iso(50))).not.toHaveProperty('regressions');
  });

  it('counts periodic failures by the verify:periodic tasks created in the window', async () => {
    const env = makeDbEnv();
    const backlog = new MemoryBacklog(env.db.idempotency); // keys in the DB, as in the runtime
    const settle = (base: string, min: number, state: 'red' | 'green') => {
      clock(min);
      return settlePeriodic({ db: env.db, backlog, cfg: env.config, now: at(min) }, base,
        (state === 'red' ? { state, command: 'npm run test:integration', detail: 'boom' } : { state }) as Parameters<typeof settlePeriodic>[2]);
    };
    const close = async (id: string | null) => { await backlog.closeTask(id!, 'done'); };
    await close(await settle('aaa', 10, 'red')); // before the window
    const second = await settle('bbb', 60, 'red');
    expect(await settle('ccc', 70, 'red')).toBeNull(); // bbb's task is still open: no new task
    await close(second);
    await settle('ddd', 80, 'green');
    expect(outcomeAggregate(env.db, iso(50)).periodicFailures).toBe(1);
    expect(outcomeAggregate(env.db, iso(0)).periodicFailures).toBe(2);

    // `minions status` carries the last run while periodic commands are configured, and the dispatcher's lock state.
    const status = () => collectStatus({ db: env.db, config: env.config, backlog: async () => backlog });
    expect(await status()).toMatchObject({ dispatcher: 'none' });
    expect(await status()).not.toHaveProperty('periodic');
    env.config.verification.periodic = { commands: ['npm run test:integration'] };
    expect((await status()).periodic).toEqual({ base: 'ddd', at: iso(80), outcome: 'green' });
  });

  it('backlog goals shows the retro aggregates', () => {
    const d = db();
    three(d);
    const g = goalsView('## Elo\n', { marks: {}, exhausted: null, blocked: {}, skips: [], retro: { at: iso(50), done: 0, summary: 'r' }, log: [] }, []);
    const outcomes = outcomeAggregate(d, iso(50));
    expect(humanGoalsList({ ...g, retro: { ...g.retro!, outcomes } })).toContain('task outcomes since the last retrospective: 2 landed, 1 cancelled');
  });
});
