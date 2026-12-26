// Process experiments (docs/design/autonomy.md Decision 29 point 6): a control change measured over the next landed tasks,
// kept or rolled back by the dispatcher pass. A fixed clock and seeded outcome rows; no subprocess.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { controlApply, controlSet, controlUndo, controlUnset, overlayPath, readJournal, readOverlay, withControl, type ControlDeps } from '../../src/runtime/control.js';
import { collectStatus, humanStatus } from '../../src/runtime/commands.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { Dispatcher, readHolds, type DispatchHold } from '../../src/runtime/dispatcher.js';
import {
  evaluateExperiments, experimentControl, experimentOptions, listExperiments, parseThreshold, type EvaluateDeps, type ExperimentFlags, type MetricValues,
} from '../../src/runtime/experiments.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { defaults } from '../helpers.js';
import { makeDefaultEnv, tmp } from './fixtures.js';
// Unit tier: git runs on the in-memory fake (./fake-git.ts).
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

const iso = (min: number) => new Date(Date.parse('2026-12-01T00:00:00Z') + min * 60_000).toISOString();
/** The change is made at minute 100. */
const CHANGE = 100;
const KEY = 'roles.reviewer.model';
const FLAGS: ExperimentFlags = { experiment: 'h1', landed: '2', metric: 'median_tokens', threshold: 'median_tokens <= 0.8*baseline and repair_rate <= baseline+0.05' };

let n = 0;
function landed(db: RuntimeDb, min: number, x: { tokens?: number; repairs?: number; outcome?: string; verdicts?: string[]; findings?: string[]; integrations?: string[] } = {}): void {
  const id = `task-${100 + ++n}`;
  db.exec(`INSERT INTO task_outcomes (task_id, outcome, recorded_at, ended_at, wall_ms, tokens, attempts, repair_cycles, holds, questions, integration_retries)
    VALUES (?, ?, ?, ?, 1000, ?, 1, ?, 0, 0, ?)`, id, x.outcome ?? 'landed', iso(min), iso(min), x.tokens ?? 1000, x.repairs ?? 0, Math.max(0, (x.integrations?.length ?? 0) - 1));
  for (const phase of x.integrations ?? []) db.exec("INSERT INTO integrations (task_id, branch, head_sha, phase, queued_at) VALUES (?, 'b', 'h', ?, ?)", id, phase, iso(min));
  for (const verdict of x.verdicts ?? []) {
    db.exec(`INSERT INTO leases (id, task_id, role, attempt, config_revision, started_at, ended_at, status, result_json, result_valid)
      VALUES (?, ?, 'reviewer', 1, 1, ?, ?, 'completed', ?, 1)`, `lease-${++n}`, id, iso(min), iso(min), JSON.stringify({ verdict, findings: x.findings ?? [] }));
  }
}

function setup() {
  const state = tmp('minions-experiments-');
  const db = new RuntimeDb(join(state, 'minions.db'));
  const base = defaults();
  const control = (min = CHANGE): ControlDeps => ({ state, base, now: () => new Date(iso(min)) });
  const start = (flags: Partial<ExperimentFlags> = {}, change = (d: ControlDeps) => controlSet(d, KEY, 'sonnet', 'cheaper reviews')) =>
    experimentControl(db, control(), experimentOptions({ ...FLAGS, ...flags }), change);
  const reports: string[] = [];
  const evaluate = (over: Partial<EvaluateDeps> = {}) => evaluateExperiments({
    db, state, base: async () => base, now: () => new Date(iso(300)), log: () => undefined, report: async (_e, m) => { reports.push(m); }, ...over,
  });
  const model = () => withControl(base, state).roles?.reviewer?.model;
  const one = () => listExperiments(db)[0]!;
  return { state, db, base, control, start, reports, evaluate, model, one };
}
/** Two landed tasks before the change: median 1000 tokens, no repair. */
function withBaseline() {
  const s = setup();
  landed(s.db, 10); landed(s.db, 20);
  return s;
}

describe('starting an experiment', () => {
  it('stores the baseline of the last landed tasks before the change, the old and new value and the control revision', async () => {
    const s = setup();
    landed(s.db, 1, { tokens: 9_000_000 }); // older than the baseline window
    landed(s.db, 10, { tokens: 1000, verdicts: ['request-changes', 'approve'] });
    landed(s.db, 20, { tokens: 3000, repairs: 1, verdicts: ['approve', 'approve'] });
    landed(s.db, 30, { tokens: 7, outcome: 'cancelled' });
    await controlSet(s.control(), 'execution.maxActiveTasks', 2, 'earlier change');
    const c = await s.start({ projectNote: 'H1' });
    expect(c.experiment).toMatchObject({
      id: 'h1', result: 'running', revision: 2, n: 2, landed: 0, baselineLanded: 2, note: 'H1', reason: 'cheaper reviews', startedAt: iso(CHANGE), numbers: null,
      baseline: { median_tokens: 2000, median_wall_ms: 1000, repair_rate: 0.5, approval_rate: 0.75, landed_count: 2, integration_retries: 0, conflicts: 0 },
    });
    expect(c.experiment!.keys).toEqual([{ key: KEY, after: 'sonnet', new: 'sonnet' }]);
    expect(readJournal(s.state).at(-1)).toMatchObject({ revision: 2, op: 'set', experiment: 'h1' });
    expect(s.model()).toBe('sonnet');
  });

  it('refuses a baseline with too few landed tasks; --baseline-landed sets its size', async () => {
    const s = setup();
    landed(s.db, 10);
    await expect(s.start()).rejects.toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/Only 1 task/) });
    expect(s.model()).toBeUndefined();
    expect((await s.start({ baselineLanded: '1' })).experiment).toMatchObject({ n: 2, baselineLanded: 1 });
  });

  it('refuses every key off the allow list with PRECONDITION and changes nothing', async () => {
    const s = withBaseline();
    const refused: Record<string, unknown>[] = [
      { capabilities: { 'git.commit': 'ask' } }, { delivery: { merge: 'disabled' } }, { sensitivePaths: ['x/**'] }, { architecture: 'ask' },
      { coordinator: { permissionMode: 'default' } }, { verification: { reviewerRequired: false } }, { verification: { periodic: { commands: ['true'] } } }, { roles: { reviewer: { promptText: 'x' } } },
      { routine: { planWhenIdle: false } }, { budgets: { dailyTokens: 5 } }, { publish: { mode: 'direct' } }, { models: { effort: 'low' }, delivery: { integrationTimeoutMinutes: 5 } },
    ];
    for (const partial of refused) {
      await expect(s.start({}, (d) => controlApply(d, partial, 'x')), JSON.stringify(partial)).rejects.toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/may not change/) });
    }
    expect(readOverlay(s.state).revision).toBe(0);
    expect(listExperiments(s.db)).toEqual([]);
  });

  it('accepts the allow-listed keys', async () => {
    for (const [key, value] of [['models.effort', 'low'], ['workflows.quick', ['engineer', 'reviewer']], ['verification.commands', ['true']], ['dispatch.maxJobs', 2], ['execution.maxActiveTasks', 5], ['roles.reviewer.effort', 'low']] as const) {
      const s = withBaseline();
      expect((await s.start({}, (d) => controlSet(d, key, value, 'x'))).experiment!.keys.map((k) => k.key)).toEqual([key]);
    }
  });

  it('checks the options', () => {
    const bad = (f: ExperimentFlags) => expect(() => experimentOptions(f)).toThrow(expect.objectContaining({ code: 'PRECONDITION' }));
    bad({ landed: '3' });
    bad({ experiment: 'h1' });
    bad({ ...FLAGS, landed: '0' });
    bad({ ...FLAGS, metric: 'happiness' });
    bad({ ...FLAGS, metric: 'approval_rate' }); // the threshold does not use it
    expect(experimentOptions({})).toEqual({});
  });
});

describe('threshold expressions', () => {
  const v = (over: Partial<MetricValues>): MetricValues => ({ median_tokens: 800, median_wall_ms: 1, repair_rate: 0.3, approval_rate: null, landed_count: 10, integration_retries: 0.2, conflicts: 0.5, ...over });
  const base = v({ median_tokens: 1000, repair_rate: 0.25, integration_retries: 0.4 });
  it.each([
    ['median_tokens <= 0.8*baseline', true],
    ['median_tokens < 0.8*baseline', false],
    ['repair_rate <= baseline+0.05', true], // equal despite binary fractions
    ['median_tokens <= baseline - 2*150', false], // * binds tighter than -
    ['median_tokens > 5000 and repair_rate < 1 or landed_count >= 10', true], // and binds tighter than or
    ['landed_count >= 10 and median_tokens > 5000', false],
    ['integration_retries <= 0.65*baseline and conflicts <= baseline', true],
    ['integration_retries < 0.5*baseline or conflicts < 0.5', false],
    ['approval_rate >= 0', false], // no data is never met
  ])('%s -> %s', (text, met) => { expect(parseThreshold(text).met(v({}), base)).toBe(met); });

  it.each(['', 'median_tokens', 'median_tokens <=', '1 <= 2', 'tokens <= 5', 'median_tokens <= repair_rate', 'median_tokens <= 5 and', 'median_tokens <= 5; x', 'median_tokens <= 5 5', 'median_tokens <= constructor'])(
    'refuses %j', (text) => { expect(() => parseThreshold(text)).toThrow(expect.objectContaining({ code: 'PRECONDITION' })); });
});

describe('evaluation', () => {
  it('waits until n tasks landed after the change (cancelled ones do not count)', async () => {
    const s = withBaseline();
    await s.start();
    landed(s.db, 110, { tokens: 1 }); landed(s.db, 120, { outcome: 'cancelled' });
    await s.evaluate();
    expect(s.one()).toMatchObject({ result: 'running', landed: 1, numbers: null });
    expect(s.reports).toEqual([]);
  });

  it('threshold met: keeps the change, measured over the first n tasks and the stored baseline', async () => {
    const s = withBaseline();
    await s.start();
    landed(s.db, 110, { tokens: 700 }); landed(s.db, 120, { tokens: 800 });
    landed(s.db, 130, { tokens: 1_000_000 }); // after the n tasks
    landed(s.db, 5, { tokens: 1 }); // a late row never shifts the baseline
    await s.evaluate();
    await s.evaluate();
    expect(s.one()).toMatchObject({ result: 'kept', numbers: { median_tokens: 750 }, baseline: { median_tokens: 1000 }, finishedAt: iso(300), reportedAt: iso(300) });
    expect(s.model()).toBe('sonnet');
    expect(s.reports).toEqual([expect.stringMatching(/h1 finished: kept.*median_tokens 750 \(baseline 1000\)/)]);
    expect(s.db.eventsOfKindSince('experiment-finished', iso(0)).map((e) => e.data)).toEqual([expect.objectContaining({ id: 'h1', result: 'kept' })]);
  });

  it('measures integration retries and conflicts (integrator and reviewer) per landed task', async () => {
    const s = setup();
    landed(s.db, 10, { integrations: ['awaiting-approval', 'conflict', 'landed'] });
    landed(s.db, 20, { integrations: ['landed'], verdicts: ['request-changes'], findings: ['The branch conflicts with main in docs/cli.md.'] });
    await s.start({ metric: 'integration_retries', threshold: 'integration_retries <= 0.65*baseline and conflicts <= baseline' });
    landed(s.db, 110, { integrations: ['conflict', 'landed'] }); landed(s.db, 120, { integrations: ['landed'] });
    await s.evaluate();
    expect(s.one()).toMatchObject({ result: 'kept', baseline: { integration_retries: 1, conflicts: 1 }, numbers: { integration_retries: 0.5, conflicts: 0.5 } });
  });

  it('threshold missed: restores the previous value of exactly that change and keeps later changes', async () => {
    const s = withBaseline();
    await controlSet(s.control(), KEY, 'opus', 'before');
    await s.start();
    await controlSet(s.control(150), 'execution.maxActiveTasks', 5, 'later, unrelated');
    landed(s.db, 110); landed(s.db, 120);
    await s.evaluate();
    await s.evaluate();
    expect(s.one()).toMatchObject({ result: 'rolled-back', detail: 'undone in control revision 4', keys: [{ key: KEY, old: 'opus', new: 'sonnet' }] });
    expect(readOverlay(s.state)).toMatchObject({ revision: 4, config: { roles: { reviewer: { model: 'opus' } }, execution: { maxActiveTasks: 5 } } });
    expect(readJournal(s.state).at(-1)).toMatchObject({ op: 'undo', undid: 2, keys: [KEY], actor: 'dispatcher', experiment: 'h1' });
    expect(s.reports).toHaveLength(1);
  });

  it('verification.preReview (H2): accepted, evaluated and restored to its previous value', async () => {
    const s = withBaseline();
    await controlSet(s.control(), 'verification.preReview', 'always', 'before');
    await s.start({ experiment: 'h2' }, (d) => controlSet(d, 'verification.preReview', 'trust-engineer', 'H2'));
    expect(withControl(s.base, s.state).verification.preReview).toBe('trust-engineer');
    landed(s.db, 110); landed(s.db, 120);
    await s.evaluate();
    expect(s.one()).toMatchObject({ id: 'h2', result: 'rolled-back', keys: [{ key: 'verification.preReview', old: 'always', new: 'trust-engineer' }] });
    expect(withControl(s.base, s.state).verification.preReview).toBe('always');
  });

  it('rolls back an unset, and removes a key that was not set before', async () => {
    const s = withBaseline();
    await controlSet(s.control(), KEY, 'opus', 'before');
    await s.start({}, (d) => controlUnset(d, KEY, 'try the default'));
    await s.start({ experiment: 'h2' }, (d) => controlSet(d, 'models.effort', 'low', 'x'));
    landed(s.db, 110); landed(s.db, 120);
    await s.evaluate();
    expect(readOverlay(s.state).config).toEqual({ roles: { reviewer: { model: 'opus' } } });
  });

  it('is continued after a crash before the rollback, after it, and before the report', async () => {
    const s = withBaseline();
    await s.start();
    landed(s.db, 110); landed(s.db, 120);
    // Marked, not undone.
    await s.evaluate({ base: async () => { throw new Error('crash'); } });
    expect(s.one()).toMatchObject({ result: 'rolling-back', finishedAt: null });
    expect(s.model()).toBe('sonnet');
    // Undone, the report fails.
    await s.evaluate({ report: async () => { throw new Error('crash'); } });
    expect(s.one()).toMatchObject({ result: 'rolled-back', reportedAt: null });
    expect(s.model()).toBeUndefined();
    // Undone, but the state was not marked.
    s.db.exec("UPDATE experiments SET state = 'rolling-back', finished_at = NULL");
    await s.evaluate();
    await s.evaluate();
    expect(s.one()).toMatchObject({ result: 'rolled-back', reportedAt: iso(300) });
    expect(readOverlay(s.state).revision).toBe(2); // one undo
    expect(s.reports).toHaveLength(1);
  });

  it('ends as aborted when the change never reached the overlay, or when its old value is no longer valid', async () => {
    const s = withBaseline();
    await s.start();
    writeFileSync(overlayPath(s.state), JSON.stringify({ revision: 0, updatedAt: null, config: {} }));
    landed(s.db, 110); landed(s.db, 120);
    await s.evaluate();
    expect(s.one()).toMatchObject({ result: 'aborted', detail: expect.stringMatching(/not in the control overlay/) });
    expect(s.reports).toHaveLength(1);

    const t = withBaseline();
    await t.start();
    landed(t.db, 110); landed(t.db, 120);
    await t.evaluate({ base: async () => ({ ...t.base, execution: {} }) as unknown as MinionsConfig });
    expect(t.one()).toMatchObject({ result: 'aborted', detail: expect.stringMatching(/rollback is invalid/) });
    expect(t.model()).toBe('sonnet');
  });
});

describe('other changes while an experiment runs', () => {
  it('refuses a change of its keys, undo and a second experiment included; other keys stay free', async () => {
    const s = withBaseline();
    await controlSet(s.control(), 'execution.maxActiveTasks', 2, 'earlier');
    await s.start();
    const plain = (change: (d: ControlDeps) => ReturnType<typeof controlSet>) => experimentControl(s.db, s.control(150), {}, change);
    const refused = { code: 'CONFLICT', hint: expect.stringContaining('--end-experiment h1') };
    await expect(plain((d) => controlSet(d, KEY, 'opus', 'x'))).rejects.toMatchObject(refused);
    await expect(plain((d) => controlUnset(d, 'roles.reviewer', 'x'))).rejects.toMatchObject(refused);
    await expect(plain((d) => controlUndo(d, 'x', 1))).rejects.toMatchObject(refused);
    await expect(s.start({ experiment: 'h2' }, (d) => controlSet(d, KEY, 'opus', 'x'))).rejects.toMatchObject(refused);
    expect(s.model()).toBe('sonnet');
    await plain((d) => controlSet(d, 'execution.maxActiveTasks', 5, 'x'));
    expect(listExperiments(s.db).map((e) => e.id)).toEqual(['h1']);
  });

  it('--end-experiment ends it as aborted and applies the change; it is never evaluated or reported', async () => {
    const s = withBaseline();
    await s.start();
    const ending = (id: string, model: string) => experimentControl(s.db, s.control(150), { end: id }, (d) => controlSet(d, KEY, model, 'x'));
    await expect(ending('nope', 'opus')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // An invalid change leaves the experiment running.
    await expect(ending('h1', '')).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect(s.one().result).toBe('running');
    await ending('h1', 'opus');
    landed(s.db, 160); landed(s.db, 170);
    await s.evaluate();
    expect(s.one()).toMatchObject({ result: 'aborted', finishedAt: iso(150) });
    expect(s.model()).toBe('opus');
    expect(s.reports).toEqual([]);
    await expect(ending('h1', 'sonnet')).rejects.toMatchObject({ code: 'PRECONDITION' });
  });
});

describe('the dispatcher pass and status', () => {
  function dispatcher() {
    const env = makeDefaultEnv();
    const state = join(env.root, 'state');
    mkdirSync(dirname(overlayPath(state)), { recursive: true });
    const notified: DispatchHold[] = [];
    const woken: string[] = [];
    const paths = { briefs: join(state, 'briefs'), results: join(state, 'results'), state };
    const disp = new Dispatcher({
      db: env.db, paths, config: async () => env.config,
      scheduler: async (cfg) => new Scheduler({ db: env.db, backlog: env.backlog, config: cfg, layout: env.layout, handoff: paths }),
      launch: async () => { throw new Error('nothing to launch'); },
      taskStatus: async (_s, id) => (await env.backlog.getTask(id)).status, notify: (h) => { notified.push(h); },
      experiments: { base: async () => env.config, wake: (m) => { woken.push(m); } }, now: () => new Date(iso(300)),
    });
    landed(env.db, 10); landed(env.db, 20);
    const start = (flags: ExperimentFlags) => experimentControl(env.db, { state, base: env.config, now: () => new Date(iso(CHANGE)) }, experimentOptions({ ...FLAGS, ...flags }), (d) => controlSet(d, KEY, 'sonnet', 'x'));
    return { env, state, disp, notified, woken, start };
  }

  it('a paused pass still evaluates: a note and one hold on the experiment task', async () => {
    const t = dispatcher();
    t.env.backlog.add({ id: 'task-7', status: 'idea' });
    t.env.db.setPaused({ intake: true, starts: true });
    await t.start({ task: 'TASK-7' });
    const status = await collectStatus({ db: t.env.db, config: t.env.config, backlog: async () => t.env.backlog });
    expect(status.experiments).toEqual([expect.objectContaining({ id: 'h1', result: 'running' })]);
    expect(humanStatus(status)).toMatch(/^experiment h1: running, 0\/2 landed; roles\.reviewer\.model unset -> "sonnet"/m);
    landed(t.env.db, 110); landed(t.env.db, 120);
    await t.disp.pass(); await t.disp.settled();
    await t.disp.pass(); await t.disp.settled();
    expect(readOverlay(t.state).config).toEqual({});
    expect(t.env.backlog.notes).toEqual([{ id: 'task-7', text: expect.stringMatching(/^minions: Experiment h1 finished: rolled-back/) }]);
    expect(t.notified).toEqual([expect.objectContaining({ taskId: 'task-7', kind: 'experiment-finished' })]);
    expect(readHolds(t.env.db)['task-7']).toMatchObject({ kind: 'experiment-finished' });
    expect(t.woken).toEqual([]);
    expect((await collectStatus({ db: t.env.db, config: t.env.config, backlog: async () => t.env.backlog })).experiments).toBeUndefined();
  });

  it('without a task the result wakes the general session once', async () => {
    const t = dispatcher();
    await t.start({});
    landed(t.env.db, 110, { tokens: 1 }); landed(t.env.db, 120, { tokens: 1 });
    await t.disp.pass(); await t.disp.pass(); await t.disp.settled();
    expect(t.woken).toEqual([expect.stringMatching(/Experiment h1 finished: kept/)]);
    expect(t.notified).toEqual([]);
  });
});
