// The measured cost and reliability report (`minions work spend --report`) on a fixture DB: fake leases, usage events,
// session states' events, repairs and outcome records. Invented numbers only.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { costReport, costReportMarkdown, MIN_COMPARED, REDESIGN, reportBound, USD_LABEL, type CostReportInput } from '../../src/runtime/cost-report.js';
import { DISPATCH_HOLDER, RuntimeDb } from '../../src/runtime/db.js';
import { tmp } from './fixtures.js';

type T = CostReportInput['tasks'][number];
const task = (id: string, status: T['status'], o: Partial<T> = {}): T => ({ id, title: `Task ${id}`, status, labels: [], ...o });
const NOW = new Date('2026-12-20T00:00:00Z');
const DAY = '2026-12-01';
const db = () => new RuntimeDb(join(tmp('minions-cost-report-'), 'minions.db'));

let n = 0;
interface L { role?: string; tokens?: number; holder?: string; verdict?: string; day?: string; model?: string }
/** One ended lease with its usage event. */
function lease(d: RuntimeDb, taskId: string, o: L = {}): void {
  const id = `lease-${++n}`;
  const at = (s: number) => new Date(Date.parse(`${o.day ?? DAY}T01:00:00Z`) + (n * 60 + s) * 1000).toISOString();
  d.exec(`INSERT INTO leases (id, task_id, role, attempt, holder, config_revision, started_at, ended_at, status, result_json, result_valid)
    VALUES (?, ?, ?, 1, ?, 1, ?, ?, 'completed', ?, 1)`, id, taskId, o.role ?? 'engineer', o.holder ?? DISPATCH_HOLDER, at(0), at(30),
  JSON.stringify({ status: 'complete', ...(o.verdict ? { verdict: o.verdict } : {}) }));
  if (o.tokens !== undefined) d.addEvent('usage', taskId, { key: `lease:${id}`, scope: 'lease', tokens: o.tokens, model: o.model ?? 'opus', source: 'dispatcher' }, at(30));
}
/** Engineer plus reviewer, landed by its backlog status. */
function pair(d: RuntimeDb, taskId: string, tokens: number, o: L = {}): void {
  lease(d, taskId, { ...o, tokens });
  lease(d, taskId, { ...o, role: 'reviewer', tokens: 0, verdict: o.verdict ?? 'approve' });
}
/** A coordinator session's cumulative figure. */
function session(d: RuntimeDb, id: string, role: string, sessionKey: string | null, input: number, at = `${DAY}T23:00:00.000Z`): void {
  d.addEvent('usage', null, { key: `session:${id}`, scope: 'session', session: id, role, ...(sessionKey ? { sessionKey } : {}), tokens: input, model: 'opus', source: 'transcript',
    components: { input, cacheRead: 0, cacheWrite: 0, output: 0 } }, at);
}
const report = (d: RuntimeDb, tasks: T[], o: Partial<CostReportInput> = {}) => costReport({ db: d, tasks, project: 'demo', defaultModel: 'opus', now: NOW, ...o });

describe('success', () => {
  it('counts only started tasks in the denominator, and takes the first review with a verdict', () => {
    const d = db();
    pair(d, 'task-1', 100); // approved at once
    pair(d, 'task-2', 100, { verdict: 'request-changes' });
    lease(d, 'task-2', { role: 'reviewer', verdict: 'approve' }); // the later approval does not count
    d.incrementRepairs('task-2');
    d.addEvent('dispatch-decision', 'task-2', { kind: 'invalid' });
    lease(d, 'task-3'); // cancelled without a review
    lease(d, 'task-4', { role: 'reviewer' }); // a stopped review gave no verdict
    lease(d, 'task-4', { role: 'reviewer', verdict: 'approve' });
    const s = report(d, [
      task('task-1', 'done'), task('task-2', 'delivered'), task('task-3', 'cancelled'), task('task-4', 'blocked'),
      task('task-5', 'done', { regressionOf: 'task-1' }), task('task-6', 'ready'), // never started
    ]).success;
    expect(s.started).toBe(4);
    expect(s.landed).toEqual({ count: 2, n: 4, share: 0.5 });
    expect([s.cancelled.count, s.blocked.count, s.open.count]).toEqual([1, 1, 0]);
    expect(s.firstReviewApproved).toEqual({ count: 2, n: 3, share: 2 / 3 });
    expect(s.landedWithoutRepair).toEqual({ count: 1, n: 2, share: 0.5 });
    expect(s.repairCycles).toEqual({ n: 2, median: 0.5, mean: 0.5, p90: 1 });
    expect(s.interventions).toMatchObject({ n: 4, mean: 0.25 });
    expect(s.regressions).toEqual({ count: 1, n: 2, share: 0.5 });
  });

  it('uses the backlog status over an older outcome record, and counts the tasks without a record', () => {
    const d = db();
    lease(d, 'task-1');
    lease(d, 'task-2');
    d.exec(`INSERT INTO task_outcomes (task_id, outcome, recorded_at, ended_at, wall_ms, tokens, attempts, repair_cycles, holds, questions, integration_retries)
      VALUES ('task-1', 'blocked', ?, ?, 0, 0, 1, 0, 0, 0, 0)`, `${DAY}T23:00:00.000Z`, `${DAY}T23:00:00.000Z`);
    const r = report(d, [task('task-1', 'done'), task('task-2', 'done')]);
    expect(r.success.landed.count).toBe(2);
    expect(r.reconstructed).toBe(1);
  });
});

describe('cost', () => {
  it('gives median, mean and p90 per landed task, and keeps the two kinds of worker total apart', () => {
    const d = db();
    [1, 2, 3, 10].forEach((m, i) => pair(d, `task-${i + 1}`, m * 1e6));
    pair(d, 'task-5', 5000, { holder: 'pid:1' });
    lease(d, 'task-6', { tokens: 1e6 });
    lease(d, 'task-6', { tokens: 5000, holder: 'pid:1' });
    lease(d, 'task-7');
    pair(d, 'task-8', 99e6); // cancelled: not in the cost
    const tasks = [1, 2, 3, 4, 5, 6, 7].map((i) => task(`task-${i}`, 'done'));
    const { workers } = report(d, [...tasks, task('task-8', 'cancelled')]).cost;
    expect(workers.dispatcher.tokens).toEqual({ n: 4, median: 2.5e6, mean: 4e6, p90: 10e6 });
    expect(workers.notification.tokens).toMatchObject({ n: 1, median: 5000 });
    expect([workers.mixed, workers.unmeasured]).toEqual([1, 1]);
  });

  it('attributes task sessions to their task and reports shared sessions only as a share of the landed tasks', () => {
    const d = db();
    session(d, 'g', 'general', 'general', 0, `${DAY}T00:00:00.000Z`); // measured before the tasks landed
    session(d, 'g', 'general', 'general', 600);
    session(d, 'c', 'coordinator', null, 200);
    session(d, 't1', 'task', 'task:task-1', 40);
    session(d, 't2', 'task', 'task:task-1', 60); // after a context reset
    pair(d, 'task-1', 1000);
    pair(d, 'task-2', 3000);
    const r = report(d, [task('task-1', 'done'), task('task-2', 'done')]);
    expect(r.cost.taskSessions.tokens).toMatchObject({ n: 1, median: 100 });
    expect(r.shared).toMatchObject({ landed: 2, tokens: 800, perLandedTask: 400, perRole: { general: 600, coordinator: 200 } });
    expect(r.cost.workers.dispatcher.tokens.median).toBe(2000);
  });

  it('labels every USD figure as an estimate, and gives none for a model without a known price', () => {
    const d = db();
    pair(d, 'task-1', 1e6);
    pair(d, 'task-2', 1e6, { model: 'mystery-1' });
    session(d, 'g', 'general', 'general', 1e6);
    const r = report(d, [task('task-1', 'done'), task('task-2', 'done')]);
    expect(USD_LABEL).toBe('estimate at API prices');
    expect(r.usdLabel).toBe(USD_LABEL);
    expect(r.cost.workers.dispatcher.tokens.n).toBe(2);
    expect(r.cost.workers.dispatcher.usd.n).toBe(1);
    expect(r.unpricedModels).toEqual(['mystery-1']);
    const withUsd = costReportMarkdown(r).split('\n').filter((l) => l.includes('$'));
    expect(withUsd.length).toBeGreaterThan(1);
    for (const l of withUsd) expect(l).toContain(USD_LABEL);
  });
});

describe('before and after the redesign', () => {
  const side = (d: RuntimeDb, from: number, day: string, tokens: number, count: number) => Array.from({ length: count }, (_, i) => {
    const id = `task-${from + i}`;
    pair(d, id, tokens, { day });
    return task(id, 'done');
  });

  it('splits comparable tasks at the two dates and leaves the others out', () => {
    const d = db();
    session(d, 'c', 'coordinator', null, 1000, '2026-11-01T00:00:00.000Z');
    session(d, 'g', 'general', 'general', 500, '2026-12-02T00:00:00.000Z');
    const tasks = [...side(d, 100, '2026-11-10', 2000, MIN_COMPARED), ...side(d, 200, DAY, 1000, MIN_COMPARED), ...side(d, 300, '2026-11-15', 7, 1)];
    pair(d, 'task-400', 9e6);
    pair(d, 'task-401', 9e6);
    lease(d, 'task-402', { tokens: 9e6 }); // no reviewer
    const r = report(d, [...tasks, task('task-400', 'done', { labels: ['qa-sweep'] }), task('task-401', 'done', { title: 'Design: a thing' }), task('task-402', 'done')]).redesign;
    expect([r.from, r.to]).toEqual([REDESIGN.from, REDESIGN.to]);
    expect(r.before.cost.workers.dispatcher.tokens).toMatchObject({ n: MIN_COMPARED, median: 2000 });
    expect(r.after.cost.workers.dispatcher.tokens).toMatchObject({ n: MIN_COMPARED, median: 1000 });
    expect([r.notComparable, r.between]).toEqual([3, 1]);
    expect(r.limits).toEqual([]);
  });

  it('says that the records do not support a comparison when a side is too small, and shows only the current numbers', () => {
    const d = db();
    const r = report(d, [...side(d, 100, '2026-11-10', 2000, 1), ...side(d, 200, DAY, 1000, MIN_COMPARED)]);
    expect(r.redesign.limits[0]).toContain('n=1 before');
    const md = costReportMarkdown(r);
    expect(md).toContain('do not support a fair before/after comparison');
    expect(md).toContain('| Median per landed task | After |');
  });
});

describe('range', () => {
  it('reads plain dates as UTC days, --until with its day, and refuses anything else', () => {
    expect(reportBound('--since', '2026-12-01')).toBe('2026-12-01T00:00:00.000Z');
    expect(reportBound('--until', '2026-12-01')).toBe('2026-12-02T00:00:00.000Z');
    expect(reportBound('--until', undefined)).toBeUndefined();
    for (const bad of ['2026-02-30', 'yesterday', '2026-12-01T10:00']) expect(() => reportBound('--since', bad)).toThrow('--since is not a date');
  });

  it('selects tasks by their first lease', () => {
    const d = db();
    pair(d, 'task-1', 10, { day: '2026-12-01' });
    pair(d, 'task-2', 10, { day: '2026-12-05' });
    lease(d, 'task-1', { day: '2026-12-05' });
    const r = report(d, [task('task-1', 'done'), task('task-2', 'done')], { since: reportBound('--since', '2026-12-05') });
    expect(r.success.started).toBe(1);
  });
});
