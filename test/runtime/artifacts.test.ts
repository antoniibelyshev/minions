// Per-task artifacts dirs (task-339): a deliverable that is not a commit outlives its lease, and goes only some time
// after its task is done or cancelled.
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ARTIFACTS_KEEP_MS, artifactsDirOf, cleanArtifacts, listArtifacts } from '../../src/runtime/artifacts.js';
import { Dispatcher } from '../../src/runtime/dispatcher.js';
import { claimWithBrief, fetchBrief, sweepScratchOnStart } from '../../src/runtime/handoff.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { commitFile, makeEnv, result } from './fixtures.js';
import { bashStateReference, stateGuard } from '../../src/runtime/state-guard.js';
import { shq } from '../helpers.js';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

function setup() {
  const env = makeEnv();
  const paths = runtimePaths({ MINIONS_STATE_DIR: join(env.root, 'state') });
  const sched = new Scheduler({ db: env.db, backlog: env.backlog, config: env.config, layout: env.layout, handoff: paths });
  const claim = async (id: string) => {
    env.backlog.add({ id });
    const brief = await claimWithBrief(sched, paths, id, 'engineer');
    const file = join(brief.artifactsDir!, 'fix.patch');
    writeFileSync(file, 'diff');
    return { brief, file };
  };
  const clean = async (at: number) => cleanArtifacts(env.db, paths, await env.backlog.listTasks(), new Date(at));
  return { env, paths, sched, claim, clean };
}

describe('task artifacts', () => {
  it('has one dir per task beside the scratch root; an id that is no plain name has none', () => {
    const p = runtimePaths({ MINIONS_STATE_DIR: '/x/state' });
    expect(artifactsDirOf(p, 'task-3.4')).toBe('/x/state/cache/artifacts/task-3.4');
    for (const bad of ['..', '.', '', 'a/b', '../task-1']) expect(artifactsDirOf(p, bad), bad).toBeNull();
    expect(artifactsDirOf(runtimePaths({ MINIONS_STATE_DIR: '/x/state', MINIONS_SCRATCH_DIR: '/shared/tmp' }), 'task-1')).toBeNull();
  });

  it('the brief names it, the worker guard leaves it open, and it survives the lease end and the start sweep', async () => {
    const { env, paths, sched, claim } = setup();
    const { brief, file } = await claim('task-1');
    expect(brief.artifactsDir).toBe(join(paths.state, 'cache', 'artifacts', 'task-1'));
    expect((await fetchBrief(env.db, paths, brief.leaseId, { role: 'engineer', cwd: brief.worktree })).artifactsDir).toBe(brief.artifactsDir);
    expect(bashStateReference(`cp fix.patch ${shq(file)}`, stateGuard(paths))).toBeNull();

    const head = commitFile(brief.worktree, 'a.txt', 'work');
    expect(await sched.record(brief.leaseId, JSON.stringify(result({ branch: brief.branch, headSha: head })))).toMatchObject({ valid: true });
    await sweepScratchOnStart(env.db, paths, () => undefined);
    expect(existsSync(brief.scratchDir!)).toBe(false);
    expect(await listArtifacts(paths, 'task-1')).toEqual([file]);
  });

  it('goes a week after the last activity of a done or cancelled task, never for a blocked or leased one', async () => {
    const { env, paths, sched, claim, clean } = setup();
    const files: Record<string, string> = {};
    for (const [id, status] of [['task-1', 'done'], ['task-2', 'cancelled'], ['task-3', 'blocked']] as const) {
      const c = await claim(id);
      files[id] = c.file;
      await sched.release(c.brief.leaseId, 'ended');
      const t = await env.backlog.getTask(id);
      await env.backlog.updateTask(id, t.version, { status });
    }
    const now = Date.now();
    expect(await clean(now)).toEqual([]);
    const later = now + ARTIFACTS_KEEP_MS + 60_000;
    env.db.exec("UPDATE leases SET status = 'active' WHERE task_id = 'task-2'");
    expect(await clean(later)).toEqual(['task-1']);
    env.db.exec("UPDATE leases SET status = 'released' WHERE task_id = 'task-2'");

    // The dispatcher runs it.
    const disp = new Dispatcher({
      db: env.db, paths, config: async () => env.config, scheduler: async () => sched, now: () => new Date(later),
      launch: async () => { throw new Error('nothing to launch'); }, taskStatus: async () => null, notify: () => undefined,
    });
    await disp.pass(); await disp.settled();
    expect(['task-1', 'task-2', 'task-3'].map((t) => existsSync(files[t]!))).toEqual([false, false, true]);
  });

  it('never follows a symlink a worker put in place of the dirs', async () => {
    const { env, paths, claim, clean } = setup();
    const victim = join(env.root, 'victim');
    mkdirSync(join(victim, 'task-9'), { recursive: true });
    writeFileSync(join(victim, 'task-9', 'precious'), 'x');
    const { brief, file } = await claim('task-1');
    symlinkSync(victim, join(brief.artifactsDir!, 'link'));
    expect(await listArtifacts(paths, 'task-1')).toEqual([file]);

    rmSync(paths.artifacts!, { recursive: true });
    symlinkSync(victim, paths.artifacts!);
    env.backlog.add({ id: 'task-9', status: 'done' });
    expect(await clean(Date.now() + 2 * ARTIFACTS_KEEP_MS)).toEqual([]);
    expect(await listArtifacts(paths, 'task-9')).toEqual([]);
    env.backlog.add({ id: 'task-2' });
    expect((await claimWithBrief(new Scheduler({ db: env.db, backlog: env.backlog, config: env.config, layout: env.layout, handoff: paths }), paths, 'task-2', 'engineer')).artifactsDir).toBeUndefined();
    expect(existsSync(join(victim, 'task-9', 'precious'))).toBe(true);
  });
});
