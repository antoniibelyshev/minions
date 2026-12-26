// Automatic removal of finished worktrees (docs/design/autonomy.md Decision 28): what goes, what stays and why.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { collectStatus, humanStatus } from '../../src/runtime/commands.js';
import { Dispatcher } from '../../src/runtime/dispatcher.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { ensureBranchWorktree, ensureReviewWorktree, headOf } from '../../src/runtime/worktree.js';
import { cleanWorktreesStep, keptWorktrees, RECHECK_MS } from '../../src/runtime/worktree-cleanup.js';
import { saveTeam } from '../../src/runtime/team-base.js';
import type { TaskStatus } from '../../src/backlog/types.js';
import { commitFile, gitSync, makeDefaultEnv, type Env } from './fixtures.js';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

const T0 = Date.parse('2026-12-23T10:00:00Z');

function setup() {
  const env = makeDefaultEnv();
  const log: string[] = [];
  const step = async (o: { at?: number; busy?: string[]; checkout?: boolean } = {}) => cleanWorktreesStep({
    db: env.db, layout: env.layout, checkout: !!o.checkout, baseBranch: 'main', tasks: await env.backlog.listTasks(), busy: new Set(o.busy ?? []), now: new Date(o.at ?? T0), log: (l) => { log.push(l); },
  });
  const steps = async (n: number) => { for (let i = 0; i < n; i++) await step(); };
  const reasons = () => Object.fromEntries(keptWorktrees(env.db).map((k) => [k.path.slice(env.layout.root.length + 1), k.reason]));
  return { env, log, step, steps, reasons };
}

const lease = (env: Env, id: string, taskId: string, branch: string, worktree: string, status = 'completed') =>
  env.db.exec(`INSERT INTO leases (id, task_id, role, attempt, branch, worktree, config_revision, started_at, status) VALUES (?, ?, 'engineer', 1, ?, ?, 1, '2026-12-01T00:00:00Z', ?)`, id, taskId, branch, worktree, status);

/** A task with an ended lease and its worktree, holding one commit. */
async function task(env: Env, n: number, status: TaskStatus, o: { land?: boolean } = {}) {
  const id = `task-${n}`;
  env.backlog.add({ id, status });
  const wt = await ensureBranchWorktree(env.layout, `${id}-x`, 'main');
  const head = commitFile(wt.worktree, `${id}.txt`, 'work');
  lease(env, `lease-${n}`, id, wt.branch, wt.worktree);
  if (o.land) gitSync(env.layout.repo, 'branch', '-f', 'main', head);
  return { id, head, branch: wt.branch, path: wt.worktree };
}

describe('worktree cleanup', () => {
  it('a landed task loses its task and review worktrees one step at a time; the branch stays and a reopened task gets a new worktree', async () => {
    const { env, log, step, reasons } = setup();
    const t = await task(env, 1, 'done', { land: true });
    const review = (await ensureReviewWorktree(env.layout, 'task-1-x', t.head)).worktree;
    await step();
    expect([existsSync(t.path), existsSync(review)]).toEqual([false, true]);
    await step();
    expect(existsSync(review)).toBe(false);
    expect(reasons()).toEqual({});
    expect(log).toEqual([expect.stringContaining(`removed worktree ${t.path} (task-1; ${t.head.slice(0, 12)} in main)`), expect.stringContaining(`removed worktree ${review}`)]);
    expect(env.db.events('task-1', 'worktree-removed').map((e) => (e.data as { path: string }).path)).toEqual([t.path, review]);
    expect(await headOf(env.layout.repo, t.branch)).toBe(t.head);
    expect(await ensureBranchWorktree(env.layout, 'task-1-x', 'main')).toMatchObject({ worktree: t.path, head: t.head, created: true });
  });

  it('a checkout project: work on minions/main counts as landed while main waits; without the layout it does not', async () => {
    const { env, log, step, reasons } = setup();
    const { repo } = env.layout;
    const t = await task(env, 1, 'done');
    gitSync(repo, 'update-ref', 'refs/remotes/minions/main', t.head);
    saveTeam(env.db, { shared: gitSync(repo, 'rev-parse', 'main') });
    await step();
    expect(reasons()).toEqual({ 'worktrees/task-1-x': `unmerged: ${t.head.slice(0, 12)} is not in main` });
    await step({ checkout: true, at: T0 + RECHECK_MS });
    expect(existsSync(t.path)).toBe(false);
    expect(log).toEqual([expect.stringContaining('in minions/main)')]);
  });

  it('keeps dirty, unmerged, leased, open, moved, foreign and unregistered directories with a reason; a second round changes nothing', async () => {
    const { env, log, steps, step, reasons } = setup();
    const dirty = await task(env, 1, 'done', { land: true });
    writeFileSync(join(dirty.path, 'note.txt'), 'x');
    const unmerged = await task(env, 2, 'cancelled');
    const leased = await task(env, 3, 'done');
    lease(env, 'lease-now', 'task-3', leased.branch, leased.path, 'active');
    await task(env, 4, 'changes-requested');
    mkdirSync(join(env.layout.worktrees, 'stray'));
    gitSync(env.layout.repo, 'branch', 'agent/foreign', 'main');
    gitSync(env.layout.repo, 'worktree', 'add', join(env.layout.worktrees, 'foreign'), 'agent/foreign');
    await steps(6);
    const expected = {
      'worktrees/task-1-x': 'uncommitted or untracked files',
      'worktrees/task-2-x': `unmerged: ${unmerged.head.slice(0, 12)} is not in main`,
      'worktrees/task-3-x': 'leased (lease-now, task-3)',
      'worktrees/task-4-x': 'task-4 is changes-requested',
      'worktrees/stray': 'not a registered git worktree',
      'worktrees/foreign': 'not created by minions (no lease names it)',
    };
    expect(reasons()).toEqual(expected);
    const meta = JSON.stringify(keptWorktrees(env.db));
    await steps(6);
    expect(JSON.stringify(keptWorktrees(env.db))).toBe(meta);
    for (let i = 0; i < 6; i++) await step({ at: T0 + RECHECK_MS });
    expect(reasons()).toEqual(expected);
    for (const p of Object.keys(expected)) expect(existsSync(join(env.layout.root, p))).toBe(true);
    expect(log).toEqual([]);
  });

  it('removes a squash-merged head only with a recorded landing; an old "published" row (a pushed PR) is none', async () => {
    const { env, step, reasons } = setup();
    const t = await task(env, 1, 'done');
    env.db.upsertPublication({ task_id: t.id, branch: t.branch, head_sha: t.head, mode: 'pull-request', config_revision: 1 });
    env.db.setPublicationState(t.id, 'published');
    await step();
    expect(reasons()).toEqual({ 'worktrees/task-1-x': expect.stringContaining('unmerged') });
    env.db.addEvidence({ task_id: t.id, head_sha: t.head, kind: 'merge', config_revision: 1, outcome: 'merged', details_json: null });
    await step({ at: T0 + RECHECK_MS });
    expect(existsSync(t.path)).toBe(false);
  });

  it('a job or a run that is still ending keeps the worktree', async () => {
    const { env, step, reasons } = setup();
    const t = await task(env, 1, 'done', { land: true });
    await step({ busy: ['task-1'] });
    expect(reasons()['worktrees/task-1-x']).toBe('a run of task-1 is still ending');
    env.db.exec("INSERT INTO jobs (id, task_id, spec_json, state, queued_at) VALUES ('job-1', 'task-1', '{}', 'running', '2026-12-23T00:00:00Z')");
    await step();
    expect(reasons()['worktrees/task-1-x']).toBe('job job-1 of task-1 is active');
    env.db.exec("UPDATE jobs SET state = 'succeeded'");
    await step();
    expect(existsSync(t.path)).toBe(false);
  });

  it('a task that just ended goes before older leftovers', async () => {
    const { env, step } = setup();
    const fresh = await task(env, 9, 'merging', { land: true });
    await step();
    const old = await task(env, 1, 'done', { land: true });
    await env.backlog.closeTask('task-9', 'done');
    await step();
    expect([existsSync(fresh.path), existsSync(old.path)]).toEqual([false, true]);
  });

  it('the dispatcher cleans in the background, one worktree per pass, and not during a drain', async () => {
    const { env } = setup();
    const a = await task(env, 1, 'done', { land: true });
    const b = await task(env, 2, 'done', { land: true });
    const paths = { briefs: join(env.root, 'state', 'briefs'), results: join(env.root, 'state', 'results'), state: join(env.root, 'state') };
    const disp = new Dispatcher({
      db: env.db, paths, config: async () => env.config, scheduler: async (cfg) => new Scheduler({ db: env.db, backlog: env.backlog, config: cfg, layout: env.layout, handoff: paths }),
      launch: async () => { throw new Error('nothing to launch'); }, taskStatus: async () => null, notify: () => undefined,
    });
    const left = () => [a, b].filter((t) => existsSync(t.path)).length;
    env.db.setDrain('upgrade');
    await disp.pass(); await disp.settled();
    expect(left()).toBe(2);
    env.db.clearDrain('test');
    await disp.pass(); await disp.settled();
    expect(left()).toBe(1);
    await disp.pass(); await disp.settled();
    expect(left()).toBe(0);
  });

  it('minions status lists kept worktrees with size and reason, without those in use', async () => {
    const { env, steps } = setup();
    const kept = await task(env, 1, 'cancelled');
    await task(env, 2, 'reviewing');
    await steps(2);
    const s = await collectStatus({ db: env.db, config: env.config, backlog: async () => env.backlog });
    expect(s.worktrees?.map((k) => [k.tasks[0], k.inUse])).toEqual([['task-1', false], ['task-2', true]]);
    expect(s.worktrees![0]!.bytes).toBeGreaterThan(0);
    expect(humanStatus(s)).toContain('worktrees kept: 1 (1 MB)');
    expect(humanStatus(s)).toContain(`  ${kept.path}  1 MB  unmerged: ${kept.head.slice(0, 12)} is not in main`);
    expect(humanStatus(s)).not.toContain('task-2-x');
  });
});
