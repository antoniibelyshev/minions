// The stage machine (docs/design/roles-and-workflows.md): configured workflows, repair targets and assignment, and
// (task-33.3) the built-in pipeline without `workflows`, stale or mismatched task_stages rows, removed workflows, the
// changes-requested capture rule and delivery evidence.
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { commitFile, gitSync, makeDefaultEnv, rejection as err, result, runStage, type Env } from './fixtures.js';
// Unit tier: git runs on the in-memory fake (./fake-git.ts).
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

const DOCS = { docs: ['engineer', { role: 'reviewer' as const, model: 'haiku' }] };

const engineer = (env: Env, id: string, file = 'a.txt', over: Record<string, unknown> = {}) => runStage(env, id, 'engineer', [file], over);
const tester = (env: Env, id: string, files: string[] = [], over: Record<string, unknown> = {}) => runStage(env, id, 'tester', files, over);
const reviewer = (env: Env, id: string, over: Record<string, unknown> = {}) => runStage(env, id, 'reviewer', [], { verdict: 'approve', ...over });
const changes = { status: 'needs_changes', verdict: 'request-changes' };
const pos = (env: Env, id: string) => env.db.taskStage(id)?.position;
/** The same runtime (DB, backlog, repo) under a changed config, as after a config reload. */
function reconfigure(env: Env, mutate: (c: MinionsConfig) => void): Env {
  const config = structuredClone(env.config);
  mutate(config);
  const sched = new Scheduler({ db: env.db, backlog: env.backlog, config, layout: env.layout, handoff: { briefs: join(env.root, 'state', 'briefs'), results: join(env.root, 'state', 'results') } });
  return { ...env, config, sched };
}
const stageRow = (env: Env, id: string) => {
  const row = env.db.taskStage(id);
  return row ? { workflow: row.workflow, position: row.position, roles: (JSON.parse(row.stages_json) as { role: string }[]).map((s) => s.role) } : undefined;
};

describe('workflows: the docs workflow', () => {
  it('runs engineer → reviewer (haiku hint) → delivered, with the position stored per stage', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = DOCS; });
    env.backlog.add({ id: 'task-1', workflow: 'docs' });
    const { brief, r } = await engineer(env, 'task-1');
    expect(brief.stage).toEqual({ workflow: 'docs', position: 0, count: 2, role: 'engineer' });
    expect(brief.model).toBe('sonnet');
    expect(r).toMatchObject({ valid: true, from: 'implementing', to: 'reviewing' });
    expect(stageRow(env, 'task-1')).toEqual({ workflow: 'docs', position: 1, roles: ['engineer', 'reviewer'] });
    const rev = await reviewer(env, 'task-1');
    expect(rev.brief.model).toBe('haiku');
    expect(rev.brief.stage).toEqual({ workflow: 'docs', position: 1, count: 2, role: 'reviewer', model: 'haiku' });
    expect(rev.r).toMatchObject({ valid: true, approved: true, to: 'delivered' });
    expect(pos(env, 'task-1')).toBe(2);
  });

  it('claim is validated by the current stage role', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = DOCS; });
    env.backlog.add({ id: 'task-1', workflow: 'docs' });
    await engineer(env, 'task-1');
    const e = await err(env.sched.claim('task-1', 'engineer'));
    expect(e.code).toBe('PRECONDITION');
    expect(e.message).toMatch(/can only be claimed from ready\|changes-requested\. The current stage is reviewer \(workflow docs, stage 2\/2\)/);
    expect((await err(env.sched.claim('task-1', 'tester'))).code).toBe('PRECONDITION');
  });
});

describe('workflows: repair targets and replan', () => {
  it('a reviewer request-changes goes to the engineer (not the committing tester before it) and counts repair cycles', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = { default: ['engineer', 'tester', 'reviewer'] }; c.execution.maxRepairCyclesBeforeReplan = 2; });
    env.backlog.add({ id: 'task-1' });
    await engineer(env, 'task-1');
    await tester(env, 'task-1');
    const first = await reviewer(env, 'task-1', changes);
    expect(first.r).toMatchObject({ to: 'changes-requested', repairCycles: 1, replan: false });
    expect(pos(env, 'task-1')).toBe(0);
    expect((await err(env.sched.claim('task-1', 'tester'))).code).toBe('PRECONDITION');
    await engineer(env, 'task-1');
    await tester(env, 'task-1');
    const second = await reviewer(env, 'task-1', changes);
    expect(second.r).toMatchObject({ to: 'awaiting-human', repairCycles: 2, replan: true });
  });

  it('a tester needs_changes goes to the engineer without counting a repair cycle', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = { default: ['engineer', 'tester', 'reviewer'] }; });
    env.backlog.add({ id: 'task-1' });
    await engineer(env, 'task-1');
    const { r } = await tester(env, 'task-1', [], { status: 'needs_changes' });
    expect(r).toMatchObject({ to: 'changes-requested' });
    expect(r.repairCycles).toBeUndefined();
    expect(env.db.repairCycles('task-1')).toBe(0);
    expect(pos(env, 'task-1')).toBe(0);
    expect((await engineer(env, 'task-1')).r).toMatchObject({ from: 'implementing', to: 'testing' });
  });
});

describe('workflows: legacy tasks and assignment', () => {
  it('tasks without a stage row derive the position from their status', async () => {
    const env = makeDefaultEnv();
    env.backlog.add({ id: 'task-1' });
    const { brief } = await engineer(env, 'task-1');
    env.db.exec('DELETE FROM task_stages');
    // Forced to testing (e.g. an older runtime put it there): the tester stage is current.
    env.backlog.tasks.get('task-1')!.status = 'testing';
    const t = await env.sched.claim('task-1', 'tester');
    expect(t.stage).toMatchObject({ workflow: 'default', position: 1, role: 'tester' });
    expect((await env.sched.record(t.leaseId, result({ branch: t.branch, headSha: t.expectedHead }))).to).toBe('reviewing');
    env.db.exec('DELETE FROM task_stages');
    const rv = await reviewer(env, 'task-1');
    expect(rv.brief.stage).toMatchObject({ position: 1, role: 'reviewer' });
    expect(rv.r).toMatchObject({ approved: true, to: 'delivered' });
    expect(brief.stage!.position).toBe(0);
  });

  it('a stale stage row (status changed outside the stage machine) yields to the status', async () => {
    const env = makeDefaultEnv();
    env.backlog.add({ id: 'task-1' });
    await engineer(env, 'task-1');
    expect(pos(env, 'task-1')).toBe(1);
    env.backlog.tasks.get('task-1')!.status = 'ready';
    expect((await env.sched.claim('task-1', 'engineer')).stage!.position).toBe(0);
  });

  it('a workflow changed between stages takes effect at the next claim', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = { ...DOCS, default: ['engineer', 'tester', 'reviewer'] }; });
    env.backlog.add({ id: 'task-1' });
    await engineer(env, 'task-1');
    expect(env.backlog.status('task-1')).toBe('testing');
    const t = env.backlog.tasks.get('task-1')!;
    await env.backlog.updateTask('task-1', t.version, { workflow: 'docs', status: 'reviewing' });
    const rv = await reviewer(env, 'task-1');
    expect(rv.brief.stage).toMatchObject({ workflow: 'docs', position: 1 });
  });
});

describe('no workflows configured: the built-in pipeline is unchanged', () => {
  it('the default: engineer goes straight to reviewing, then delivered; brief.model stays models.default', async () => {
    const env = makeDefaultEnv();
    env.backlog.add({ id: 'task-1' });
    const e = await engineer(env, 'task-1');
    expect(e.brief.model).toBe(env.config.models.default);
    expect(e.brief.stage).toEqual({ workflow: 'default', position: 0, count: 2, role: 'engineer' });
    expect(e.r).toMatchObject({ valid: true, from: 'implementing', to: 'reviewing' });
    expect(e.r.message ?? '').not.toMatch(/QA required/);
    expect((await err(env.sched.claim('task-1', 'tester'))).code).toBe('PRECONDITION');
    const rv = await reviewer(env, 'task-1');
    expect(rv.brief.model).toBe(env.config.models.default);
    expect(rv.r).toMatchObject({ approved: true, to: 'delivered' });
    expect(rv.r.message).toMatch(/^Approved at [0-9a-f]{40}; delivered locally/);
  });

  it('reviewerRequired false: engineer → delivered without approval (as before)', async () => {
    const env = makeDefaultEnv((c) => { c.verification.reviewerRequired = false; });
    env.backlog.add({ id: 'task-1' });
    const e = await engineer(env, 'task-1');
    expect(e.brief.stage!.count).toBe(1);
    expect(e.r).toMatchObject({ to: 'delivered', approved: false });
  });

  it('reviewerRequired false: an optional reviewer on a reviewing task still runs (appended stage) and approves', async () => {
    const env = makeDefaultEnv((c) => { c.verification.reviewerRequired = false; });
    env.backlog.add({ id: 'task-1' });
    await engineer(env, 'task-1');
    env.backlog.tasks.get('task-1')!.status = 'reviewing';
    const rv = await reviewer(env, 'task-1');
    expect(rv.brief.stage).toMatchObject({ workflow: 'default', position: 1, count: 2, role: 'reviewer' });
    expect(rv.r).toMatchObject({ approved: true, to: 'delivered' });
  });

  it('engineer needs_changes returns the task to its pre-claim status (ready / changes-requested), not a repair', async () => {
    const env = makeDefaultEnv();
    env.backlog.add({ id: 'task-1' });
    const first = await engineer(env, 'task-1', 'a.txt', { status: 'needs_changes' });
    expect(first.r).toMatchObject({ to: 'ready' });
    expect(first.r.repairCycles).toBeUndefined();
    await engineer(env, 'task-1');
    await reviewer(env, 'task-1', changes);
    const again = await engineer(env, 'task-1', 'a.txt', { status: 'needs_changes' });
    expect(again.r).toMatchObject({ from: 'implementing', to: 'changes-requested' });
    expect(env.db.repairCycles('task-1')).toBe(1);
  });

  it('a lease claimed before task_stages existed (no row at record) records as before', async () => {
    const env = makeDefaultEnv();
    env.backlog.add({ id: 'task-1' });
    await engineer(env, 'task-1');
    const b = await env.sched.claim('task-1', 'reviewer');
    env.db.exec('DELETE FROM task_stages');
    const r = await env.sched.record(b.leaseId, result({ branch: b.branch, headSha: b.expectedHead, modifiedPaths: [], ...changes }));
    expect(r).toMatchObject({ to: 'changes-requested', repairCycles: 1 });
    expect(pos(env, 'task-1')).toBe(0);
  });
});

describe('stale or mismatched task_stages rows', () => {
  it('a corrupt stages_json, or a row for another workflow name, falls back to the status', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = { docs: ['engineer', 'reviewer'] }; });
    env.backlog.add({ id: 'task-1' });
    await engineer(env, 'task-1');
    const plan = () => env.sched.stagePlan(env.backlog.tasks.get('task-1')!);
    for (const json of ['not json', '[{"x":1}]']) {
      env.db.exec('UPDATE task_stages SET stages_json = ?', json);
      expect(plan(), json).toMatchObject({ workflow: 'default', position: 1 });
    }
    env.db.setTaskStage('task-1', 'docs', [{ role: 'engineer' }, { role: 'reviewer' }], 1);
    expect(plan()).toMatchObject({ workflow: 'default', position: 1 });
    expect((await reviewer(env, 'task-1')).r).toMatchObject({ approved: true, to: 'delivered' });
  });

  it('a workflow whose stages changed in config ignores the stored row and derives from the status', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = { docs: ['engineer', 'reviewer'] }; });
    env.backlog.add({ id: 'task-1', workflow: 'docs' });
    await engineer(env, 'task-1');
    expect(pos(env, 'task-1')).toBe(1);
    const env2 = reconfigure(env, (c) => { c.workflows = { docs: ['engineer', 'tester', 'reviewer'] }; });
    const plan = env2.sched.stagePlan(env2.backlog.tasks.get('task-1')!)!;
    expect(plan.stages.map((s) => s.role)).toEqual(['engineer', 'tester', 'reviewer']);
    expect(plan.position).toBe(2);
    expect((await reviewer(env2, 'task-1')).r).toMatchObject({ approved: true, to: 'delivered' });
  });

  it.each([['tester', ['engineer', 'tester', 'reviewer']], ['reviewer', ['engineer', 'reviewer', 'engineer', 'reviewer']]])(
    'changes-requested set outside the stage machine (CI sync) on a %s stage routes to the first engineer', async (role, stages) => {
      const env = makeDefaultEnv((c) => { c.workflows = { default: stages }; });
      env.backlog.add({ id: 'task-1' });
      await engineer(env, 'task-1');
      expect(pos(env, 'task-1')).toBe(1);
      env.backlog.tasks.get('task-1')!.status = 'changes-requested';
      expect((await err(env.sched.claim('task-1', role))).code).toBe('PRECONDITION');
      expect((await env.sched.claim('task-1', 'engineer')).stage!.position).toBe(0);
    });

  it('statuses no stage runs from (blocked, awaiting-human, idea) have no plan and refuse every role', async () => {
    const env = makeDefaultEnv();
    for (const status of ['blocked', 'awaiting-human', 'idea'] as const) {
      env.backlog.add({ id: `t-${status}`, status });
      expect(env.sched.stagePlan(env.backlog.tasks.get(`t-${status}`)!)).toBeNull();
      for (const role of ['engineer', 'tester', 'reviewer'] as const) {
        expect((await err(env.sched.claim(`t-${status}`, role))).code, `${status} ${role}`).toBe('PRECONDITION');
      }
    }
  });
});

describe('a workflow removed from the config', () => {
  it('an in-flight lease still records; the next claim is refused until a configured workflow is assigned', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = { docs: ['engineer', 'reviewer'] }; });
    env.backlog.add({ id: 'task-1', workflow: 'docs' });
    const b = await env.sched.claim('task-1', 'engineer');
    const head = commitFile(b.worktree, 'a.txt', 'x');
    const env2 = reconfigure(env, (c) => { delete c.workflows; });
    const r = await env2.sched.record(b.leaseId, result({ branch: b.branch, headSha: head }));
    expect(r).toMatchObject({ valid: true, to: 'reviewing' });
    const e = await err(env2.sched.claim('task-1', 'reviewer'));
    expect(e.code).toBe('PRECONDITION');
    expect(e.message).toMatch(/workflow "docs", which is not configured \(configured: default\)/);
    expect(e.hint).toMatch(/--workflow/);
    const t = env2.backlog.tasks.get('task-1')!;
    await env2.backlog.updateTask('task-1', t.version, { workflow: null });
    const rv = await reviewer(env2, 'task-1');
    expect(rv.brief.stage).toMatchObject({ workflow: 'default', position: 1 });
    expect(rv.r).toMatchObject({ approved: true, to: 'delivered' });
  });
});

describe('changes-requested capture rule', () => {
  const TWICE = { twice: ['engineer', 'reviewer', 'engineer', 'reviewer'] };

  it('a later producer that a later gate repairs to is claimed from changes-requested at its own position', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = TWICE; });
    env.backlog.add({ id: 'task-1', workflow: 'twice' });
    await engineer(env, 'task-1');
    expect((await reviewer(env, 'task-1')).r).toMatchObject({ approved: false, to: 'implementing' });
    expect(pos(env, 'task-1')).toBe(2);
    const second = await engineer(env, 'task-1', 'b.txt');
    expect(second.brief.stage).toMatchObject({ workflow: 'twice', position: 2 });
    expect(second.r).toMatchObject({ to: 'reviewing' });
    const rv = await reviewer(env, 'task-1', changes);
    expect(rv.r).toMatchObject({ to: 'changes-requested', repairCycles: 1 });
    expect(pos(env, 'task-1')).toBe(2);
    expect((await env.sched.claim('task-1', 'engineer')).stage!.position).toBe(2);
  });

  it('the first gate request-changes repairs to the first engineer', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = TWICE; });
    env.backlog.add({ id: 'task-1', workflow: 'twice' });
    await engineer(env, 'task-1');
    expect((await reviewer(env, 'task-1', changes)).r).toMatchObject({ to: 'changes-requested', repairCycles: 1 });
    expect(pos(env, 'task-1')).toBe(0);
  });
});

describe('delivery evidence is for the current head', () => {
  const AFTER = { after: ['engineer', 'reviewer', 'tester'] };

  it('a stage after the gate that commits: the earlier approval does not approve the new head', async () => {
    const env = makeDefaultEnv((c) => { c.verification.reviewerRequired = false; c.workflows = AFTER; });
    env.backlog.add({ id: 'task-1', workflow: 'after' });
    await engineer(env, 'task-1');
    const rv = await reviewer(env, 'task-1');
    expect(rv.r).toMatchObject({ approved: false, to: 'testing' });
    const t = await tester(env, 'task-1', ['test.txt']);
    expect(t.head).not.toBe(rv.brief.expectedHead);
    expect(t.r).toMatchObject({ valid: true, approved: false, to: 'delivered' });
    expect(t.r.message ?? '').not.toMatch(/Approved at/);
    expect(env.db.publication('task-1')).toBeUndefined();
  });

  it('a stage after the gate that does not commit: delivered with the gate approval for that same head', async () => {
    const env = makeDefaultEnv((c) => { c.verification.reviewerRequired = false; c.workflows = AFTER; });
    env.backlog.add({ id: 'task-1', workflow: 'after' });
    await engineer(env, 'task-1');
    const rv = await reviewer(env, 'task-1');
    const t = await tester(env, 'task-1');
    expect(t.r).toMatchObject({ approved: true, to: 'delivered' });
    expect(t.r.message).toContain(`Approved at ${rv.brief.expectedHead}`);
  });

  it('an approval recorded for an old head is not reused once the branch moves (reviewer pinned to its head)', async () => {
    const env = makeDefaultEnv();
    env.backlog.add({ id: 'task-1' });
    const e = await engineer(env, 'task-1');
    const b = await env.sched.claim('task-1', 'reviewer');
    // The branch moves while the review runs: the approval names the old head and is rejected.
    const moved = commitFile(e.brief.worktree, 'late.txt', 'late');
    expect(gitSync(env.layout.repo, 'rev-parse', b.branch)).toBe(moved);
    const r = await env.sched.record(b.leaseId, result({ branch: b.branch, headSha: b.expectedHead, verdict: 'approve', modifiedPaths: [] }));
    expect(r.valid).toBe(false);
    expect(r.errors!.join(' ')).toMatch(/stale head/);
    expect(env.backlog.status('task-1')).not.toBe('delivered');
  });
});
