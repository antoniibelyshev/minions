// Local integration wired to approval, policy and repair (task-82.3, docs/design/local-auto-integration.md phase 3):
// work record queues the approved head, the integrator (fake verification commands) lands it or hands it back,
// base.merge policy and sensitive paths need a signed merge approval, and the dependency rule follows the switch.
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { filterReady } from '../../src/backlog/ready.js';
import { can } from '../../src/config/capabilities.js';
import { autoMergeConfigReasons, dependencyDoneStatuses, localIntegrationEnabled } from '../../src/config/delivery.js';
import { listUnavailable, validateConfig } from '../../src/config/resolve.js';
import type { MinionsConfig } from '../../src/config/schema.js';
import { signApproval, verifyAnyApproval } from '../../src/core/approval.js';
import { clearDrain, requestDrain } from '../../src/runtime/drain.js';
import { drainHook } from '../../src/runtime/hooks.js';
import { checkMerge } from '../../src/runtime/integration.js';
import { integrationRows, runIntegrator, type IntegratorDeps } from '../../src/runtime/integrator.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { defaults } from '../helpers.js';
import { approvalKeys, commitFile, gitSync, makeEnv, result, type Env } from './fixtures.js';

interface LocalEnv extends Env { keys: ReturnType<typeof approvalKeys>; starts: number }

function localEnv(mutate?: (c: MinionsConfig) => void): LocalEnv {
  const keys = approvalKeys();
  const env = makeEnv((c) => {
    c.delivery.merge = 'auto-when-eligible';
    c.verification.commands = ['true'];
    c.verification.setupCommands = [];
    mutate?.(c);
  });
  const out = { ...env, keys, starts: 0 } as LocalEnv;
  out.sched = new Scheduler({
    db: env.db, backlog: env.backlog, config: env.config, layout: env.layout, approvalPublicKeyFile: keys.publicKeyFile,
    handoff: { briefs: join(env.root, 'state', 'briefs'), results: join(env.root, 'state', 'results') },
    startIntegrator: () => { out.starts++; },
  });
  return out;
}

/** engineer (commits `file`) → tester → reviewer approve. */
async function approveTask(env: Env, id: string, file = `${id}.txt`, content = `work ${Math.random()}`) {
  const eng = await env.sched.claim(id, 'engineer');
  mkdirSync(dirname(join(eng.worktree, file)), { recursive: true });
  const head = commitFile(eng.worktree, file, content);
  await env.sched.record(eng.leaseId, result({ branch: eng.branch, headSha: head, modifiedPaths: [file] }));
  const t = await env.sched.claim(id, 'tester');
  await env.sched.record(t.leaseId, result({ branch: t.branch, headSha: head, modifiedPaths: [file] }));
  const rev = await env.sched.claim(id, 'reviewer');
  const r = await env.sched.record(rev.leaseId, result({ branch: rev.branch, headSha: head, verdict: 'approve', modifiedPaths: [file] }));
  return { r, head, branch: eng.branch };
}

/** Runs the integrator against the env's repository with the scheduler's settle hook (as `work integrate` does). */
function integrate(env: LocalEnv) {
  const deps: IntegratorDeps = {
    db: env.db, repo: env.layout.repo,
    integrationDir: join(env.root, 'integration'), runDir: join(env.root, 'run', 'integration'), rustStore: join(env.root, 'rust'), npmStore: join(env.root, 'npm'), logDir: join(env.root, 'logs', 'integration'),
    team: { agentsDir: env.root, gate: async () => ({ argv: [] }) },
    config: () => env.config, env: { PATH: process.env.PATH },
    timing: { pollMs: 50, killGraceMs: 500, reapGraceMs: 500 },
    approved: (row) => verifyAnyApproval(env.db.approvals(row.task_id, 'merge', row.head_sha).map((a) => a.signature), readFileSync(env.keys.publicKeyFile, 'utf8'),
      { taskId: row.task_id, head: row.head_sha, scope: 'merge' }).ok,
    onSettled: async (row) => { await env.sched.settleIntegration(row); },
  };
  return runIntegrator(deps);
}

const mainOf = (env: Env) => gitSync(env.layout.repo, 'rev-parse', 'refs/heads/main');
const contains = (env: Env, sha: string) => { try { gitSync(env.layout.repo, 'merge-base', '--is-ancestor', sha, 'main'); return true; } catch { return false; } };

describe('local approval queues an integration', () => {
  it('approval → merging, a local publication, a detached start; landing → done with the head on main', async () => {
    const env = localEnv();
    env.backlog.add({ id: 'task-1', title: 'Add thing' });
    const { r, head, branch } = await approveTask(env, 'task-1');
    expect(r).toMatchObject({ approved: true, to: 'merging', publication: { state: 'queued', status: 'merging', headSha: head } });
    expect((await env.backlog.getTask('task-1')).status).toBe('merging');
    expect(env.db.publication('task-1')).toMatchObject({ mode: 'local', state: 'queued', head_sha: head, branch });
    expect(integrationRows(env.db, 'task-1').map((x) => [x.phase, x.head_sha])).toEqual([['queued', head]]);
    expect(env.starts).toBe(1);
    expect(contains(env, head)).toBe(false);

    const rep = await integrate(env);
    expect(rep.settled.map((x) => x.phase)).toEqual(['landed']);
    expect(contains(env, head)).toBe(true);
    expect((await env.backlog.getTask('task-1')).status).toBe('done');
    expect(env.db.publication('task-1')!.state).toBe('published');
    expect(env.backlog.notes.map((n) => n.text).join('\n')).toMatch(/merged into main at [0-9a-f]{40}/);
    // A landed task re-published is a no-op.
    expect(await env.sched.publish('task-1')).toMatchObject({ state: 'published', status: 'done' });
  });

});

describe('repair hand-back', () => {
  it('a conflict leaves main unchanged, sends the task to changes-requested and briefs the engineer; the repaired head lands', async () => {
    const env = localEnv();
    env.backlog.add({ id: 'task-1', title: 'Conflicting' });
    const { head } = await approveTask(env, 'task-1', 'shared.txt', 'from the branch\n');
    // main moves with a conflicting change before the integrator runs.
    const B = commitFile(env.layout.repo, 'shared.txt', 'from main\n');
    await integrate(env);
    expect(mainOf(env)).toBe(B);
    const task = await env.backlog.getTask('task-1');
    expect(task.status).toBe('changes-requested');
    expect(env.db.publication('task-1')).toMatchObject({ state: 'failed', error_code: 'conflict' });
    expect(env.db.evidenceOfKind('task-1', 'integration').some((e) => e.outcome === 'conflict')).toBe(true);

    const eng = await env.sched.claim('task-1', 'engineer');
    const integ = eng.priorFindings.find((f) => f.role === 'integrator');
    expect(integ).toBeDefined();
    expect(integ!.findings.join('\n')).toMatch(/integration conflict: .*shared\.txt/);
    expect(integ!.findings.join('\n')).toContain(B);
    expect(integ!.findings.join('\n')).toContain(head);
    expect(integ!.nextAction).toContain(`Merge main (\`git merge ${B}\`) into the branch, fix the conflicts`);

    // The whole loop (from local-integration-qa): the engineer merges main, the new head is re-approved, queued and lands.
    gitSync(eng.worktree, 'merge', '-q', '-X', 'ours', '-m', 'merge main', 'main');
    const repaired = gitSync(eng.worktree, 'rev-parse', 'HEAD');
    await env.sched.record(eng.leaseId, result({ branch: eng.branch, headSha: repaired, modifiedPaths: ['shared.txt'] }));
    const t = await env.sched.claim('task-1', 'tester');
    await env.sched.record(t.leaseId, result({ branch: t.branch, headSha: repaired, modifiedPaths: ['shared.txt'] }));
    const rev = await env.sched.claim('task-1', 'reviewer');
    const r = await env.sched.record(rev.leaseId, result({ branch: rev.branch, headSha: repaired, verdict: 'approve', modifiedPaths: ['shared.txt'] }));
    expect(r).toMatchObject({ approved: true, to: 'merging', publication: { state: 'queued', headSha: repaired } });
    expect(integrationRows(env.db, 'task-1').map((x) => [x.phase, x.head_sha])).toEqual([['conflict', head], ['queued', repaired]]);
    await integrate(env);
    expect(contains(env, repaired) && contains(env, B)).toBe(true);
    expect((await env.backlog.getTask('task-1')).status).toBe('done');
  });

  /** An approved task-1 whose integration conflicted, after `cycles` earlier repair cycles. */
  async function conflicted(cycles: number, mutate?: (c: MinionsConfig) => void) {
    const env = localEnv(mutate);
    env.backlog.add({ id: 'task-1', title: 'Conflicting' });
    const { head } = await approveTask(env, 'task-1', 'shared.txt', 'from the branch\n');
    for (let i = 0; i < cycles; i++) env.db.incrementRepairs('task-1');
    commitFile(env.layout.repo, 'shared.txt', 'from main\n');
    await integrate(env);
    return { env, head };
  }
  const nextStage = async (env: Env) => (await env.sched.next()).runnable[0]!;
  /** Claims the merge stage, merges main and records the result; then the tester passes the new head. */
  async function mergeMain(env: Env) {
    const eng = await env.sched.claim('task-1', 'engineer');
    gitSync(eng.worktree, 'merge', '-q', '-X', 'ours', '-m', 'merge main', 'main');
    const head = gitSync(eng.worktree, 'rev-parse', 'HEAD');
    await env.sched.record(eng.leaseId, result({ branch: eng.branch, headSha: head, modifiedPaths: ['shared.txt'] }));
    const t = await env.sched.claim('task-1', 'tester');
    await env.sched.record(t.leaseId, result({ branch: t.branch, headSha: head, modifiedPaths: ['shared.txt'] }));
    return { eng, head };
  }

  it('a conflict runs a merge stage: the normal engineer on a later repair cycle, then a review of only the merge', async () => {
    const { env, head } = await conflicted(1);
    const n = await nextStage(env);
    expect(n).toMatchObject({ agentType: 'minions:engineer', modelRule: 'default' });
    expect(n.reason).toContain('merge stage');
    const { eng, head: merged } = await mergeMain(env);
    expect(eng.merge).toMatchObject({ approvedHead: head, conflict: expect.stringContaining('shared.txt') });
    expect(eng.merge!.instruction).toMatch(/Merge main into the branch/);

    const rev = await env.sched.claim('task-1', 'reviewer');
    expect(rev.merge?.approvedHead).toBe(head);
    expect(rev.merge!.instruction).toContain(`${head}..${merged}`);

    // A finding on the merge is a normal repair: the deep engineer without a merge block, then a full review.
    await env.sched.record(rev.leaseId, result({ status: 'needs_changes', verdict: 'request-changes', branch: rev.branch, headSha: merged, modifiedPaths: [] }));
    await env.backlog.updateTask('task-1', (await env.backlog.getTask('task-1')).version, { status: 'changes-requested' });
    expect(await nextStage(env)).toMatchObject({ agentType: 'minions:engineer-deep', modelRule: 'repair-after-failure' });
    expect((await mergeMain(env)).eng.merge).toBeUndefined();
    expect((await env.sched.claim('task-1', 'reviewer')).merge).toBeUndefined();
  });

  it('the check before the review: real conflict paths, no checkout change; after a merge stage the review stays on the merges', async () => {
    const { env, head } = await conflicted(0);
    const check = (h: string) => env.sched.checkConflict('task-1', h, (base, x) => checkMerge(env.layout.repo, base, x));
    const merge = async () => {
      const eng = await env.sched.claim('task-1', 'engineer');
      gitSync(eng.worktree, 'merge', '-q', '-X', 'ours', '-m', 'merge main', 'main');
      const h = gitSync(eng.worktree, 'rev-parse', 'HEAD');
      await env.sched.record(eng.leaseId, result({ branch: eng.branch, headSha: h, modifiedPaths: ['shared.txt'] }));
      return { eng, h };
    };
    const first = await merge();
    commitFile(env.layout.repo, 'shared.txt', 'main again\n'); // the base moved during the merge stage
    const before = [mainOf(env), gitSync(env.layout.repo, 'status', '--porcelain')];
    expect((await check(first.h))!.message).toMatch(/conflict found before the review.*conflicts in: shared\.txt$/);
    expect([mainOf(env), gitSync(env.layout.repo, 'status', '--porcelain')]).toEqual(before);
    const second = await merge();
    expect(second.eng.merge).toMatchObject({ source: 'pre-review' });
    expect((await check(second.h))!.message).toMatch(/merges cleanly/);
    const t = await env.sched.claim('task-1', 'tester');
    await env.sched.record(t.leaseId, result({ branch: t.branch, headSha: second.h, modifiedPaths: ['shared.txt'] }));
    expect((await env.sched.claim('task-1', 'reviewer')).merge).toMatchObject({ source: 'integrator', approvedHead: head });
  });

  it('a failed merge attempt falls back to the deep engineer; a released one stays a merge stage', async () => {
    const { env } = await conflicted(0);
    await env.sched.release((await env.sched.claim('task-1', 'engineer')).leaseId, 'test');
    expect(await nextStage(env)).toMatchObject({ agentType: 'minions:engineer' });
    const eng = await env.sched.claim('task-1', 'engineer');
    expect(eng.merge).toBeDefined();
    await env.sched.record(eng.leaseId, result({ status: 'partial', branch: eng.branch, headSha: eng.expectedHead, modifiedPaths: [] }));
    expect(await nextStage(env)).toMatchObject({ agentType: 'minions:engineer-deep', modelRule: 'repair-after-failure' });
    expect((await env.sched.claim('task-1', 'engineer')).merge).toBeUndefined();
  });

  it('a drained merge attempt stays a merge stage, and the review after it is still of only the merge', async () => {
    const { env, head } = await conflicted(1);
    const flag = { drainFlag: join(env.root, 'state', 'run', 'drain') };
    const eng = await env.sched.claim('task-1', 'engineer');
    requestDrain(env.db, flag, 'upgrade');
    await drainHook({ hook_event_name: 'PreToolUse', agent_id: 'agent-1', agent_type: 'minions:engineer', tool_name: 'Bash', tool_input: {}, cwd: eng.worktree }, () => ({ db: env.db }));
    const r = await env.sched.record(eng.leaseId, result({ status: 'partial', branch: eng.branch, headSha: eng.expectedHead, modifiedPaths: [] }));
    expect(r).toMatchObject({ drain: true, to: 'changes-requested' });
    clearDrain(env.db, flag, 'test');
    env.db.setPaused({ starts: false });

    const n = await nextStage(env);
    expect(n).toMatchObject({ agentType: 'minions:engineer', modelRule: 'default' });
    expect(n.reason).toContain('merge stage');
    expect((await mergeMain(env)).eng.merge?.approvedHead).toBe(head);
    expect((await env.sched.claim('task-1', 'reviewer')).merge?.approvedHead).toBe(head);
  });

  it('an explicit risk:high label still runs the deep engineer in a merge stage', async () => {
    const { env } = await conflicted(0);
    await env.backlog.updateTask('task-1', (await env.backlog.getTask('task-1')).version, { labels: ['risk:high'] });
    const n = await nextStage(env);
    expect(n).toMatchObject({ agentType: 'minions:engineer-deep' });
    expect(n.reason).toContain('merge stage');
  });

  it('the review is a full one when the approval was given under an earlier config revision', async () => {
    const { env } = await conflicted(0);
    env.config.configRevision += 1;
    expect((await mergeMain(env)).eng.merge).toBeDefined();
    expect((await env.sched.claim('task-1', 'reviewer')).merge).toBeUndefined();
  });

  it('the review is a full one when the merge attempt was partial and a later repair completed', async () => {
    const { env } = await conflicted(0);
    const eng = await env.sched.claim('task-1', 'engineer');
    expect(eng.merge).toBeDefined();
    await env.sched.record(eng.leaseId, result({ status: 'partial', branch: eng.branch, headSha: eng.expectedHead, modifiedPaths: [] }));
    await mergeMain(env);
    expect((await env.sched.claim('task-1', 'reviewer')).merge).toBeUndefined();
  });

  it('the review is a full one when the new head no longer contains the approved one', async () => {
    const { env } = await conflicted(0);
    const eng = await env.sched.claim('task-1', 'engineer');
    expect(eng.merge).toBeDefined();
    gitSync(eng.worktree, 'reset', '-q', '--hard', 'main');
    const head = commitFile(eng.worktree, 'shared.txt', 'rewritten\n');
    await env.sched.record(eng.leaseId, result({ branch: eng.branch, headSha: head, modifiedPaths: ['shared.txt'] }));
    const t = await env.sched.claim('task-1', 'tester');
    await env.sched.record(t.leaseId, result({ branch: t.branch, headSha: head, modifiedPaths: ['shared.txt'] }));
    expect((await env.sched.claim('task-1', 'reviewer')).merge).toBeUndefined();
  });

  it('a normal attempt after a replan at the repair limit gets no merge block, and its review is a full one', async () => {
    const { env } = await conflicted(0, (c) => { c.execution.maxRepairCyclesBeforeReplan = 1; });
    const task = await env.backlog.getTask('task-1');
    expect(task.status).toBe('awaiting-human');
    await env.backlog.updateTask('task-1', task.version, { status: 'changes-requested' });
    expect((await mergeMain(env)).eng.merge).toBeUndefined();
    expect((await env.sched.claim('task-1', 'reviewer')).merge).toBeUndefined();
  });

  it('a red verification is no merge stage: the second cycle runs the deep engineer', async () => {
    const env = localEnv((c) => { c.verification.commands = ['exit 3']; });
    env.backlog.add({ id: 'task-1', title: 'Red' });
    await approveTask(env, 'task-1');
    env.db.incrementRepairs('task-1');
    await integrate(env);
    expect(await nextStage(env)).toMatchObject({ agentType: 'minions:engineer-deep', modelRule: 'repair-after-failure' });
    expect((await env.sched.claim('task-1', 'engineer')).merge).toBeUndefined();
  });

  it('base.merge deny (supervised): approval ends delivered and the integrator never runs', async () => {
    const env = localEnv((c) => { c.capabilities['base.merge'] = 'deny'; });
    env.backlog.add({ id: 'task-1', title: 'Supervised' });
    const { r } = await approveTask(env, 'task-1');
    expect(r.to).toBe('delivered');
    expect(integrationRows(env.db, 'task-1')).toEqual([]);
    expect(env.starts).toBe(0);
  });

  it('a red verification counts a repair cycle; at the limit the task goes to awaiting-human', async () => {
    const env = localEnv((c) => { c.verification.commands = ['echo boom-from-tests; exit 3']; c.execution.maxRepairCyclesBeforeReplan = 1; });
    env.backlog.add({ id: 'task-1', title: 'Red' });
    const before = mainOf(env);
    await approveTask(env, 'task-1');
    await integrate(env);
    expect(mainOf(env)).toBe(before);
    expect((await env.backlog.getTask('task-1')).status).toBe('awaiting-human');
    expect(env.backlog.notes.map((n) => n.text).join('\n')).toMatch(/integration red .*repair cycle 1, the limit 1/);
  });

  it('a red verification under the limit is changes-requested with the failing command in the finding', async () => {
    const env = localEnv((c) => { c.verification.commands = ['echo boom-from-tests; exit 3']; });
    env.backlog.add({ id: 'task-1', title: 'Red' });
    await approveTask(env, 'task-1');
    await integrate(env);
    expect((await env.backlog.getTask('task-1')).status).toBe('changes-requested');
    const eng = await env.sched.claim('task-1', 'engineer');
    const integ = eng.priorFindings.find((f) => f.role === 'integrator')!;
    expect(integ.findings[0]).toMatch(/integration red: .*boom-from-tests/s);
    expect(integ.nextAction).toMatch(/failing verification/);
  });
});

describe('policy: sensitive paths and base.merge ask', () => {
  it('a sensitive path waits in awaiting-human; work approve then work publish lands it', async () => {
    const env = localEnv();
    env.backlog.add({ id: 'task-1', title: 'Touch CI' });
    const { head } = await approveTask(env, 'task-1', '.github/workflows/ci.yml', 'on: push\n');
    expect(env.db.publication('task-1')!.mode).toBe('local');
    const before = mainOf(env);
    await integrate(env);
    expect(mainOf(env)).toBe(before);
    expect((await env.backlog.getTask('task-1')).status).toBe('awaiting-human');
    expect(env.db.publication('task-1')!.state).toBe('awaiting-approval');
    expect(env.backlog.notes.map((n) => n.text).join('\n')).toContain(`minions work approve task-1 --head ${head}`);

    // Unsigned or wrong-head approvals are refused; a signed merge approval is recorded.
    expect(() => env.sched.approveMerge('task-1', { head })).toThrow(/signed on the host/);
    expect(() => env.sched.approveMerge('task-1', { head: 'f'.repeat(40), signature: 'x' })).toThrow(/not the approved/);
    const a = env.sched.approveMerge('task-1', { head, signature: signApproval(env.keys.privateKeyPem, { taskId: 'task-1', head, by: 'owner', scope: 'merge' }).token });
    expect(a.message).toMatch(/minions work publish task-1/);

    const p = await env.sched.publish('task-1');
    expect(p).toMatchObject({ state: 'queued', status: 'merging' });
    expect((await env.backlog.getTask('task-1')).status).toBe('merging');
    expect(env.starts).toBe(2);
    await integrate(env);
    expect(contains(env, head)).toBe(true);
    expect((await env.backlog.getTask('task-1')).status).toBe('done');
    expect(() => env.sched.approveMerge('task-1', { head, signature: 'x' })).toThrow(/already integrated/);
  });

});

describe('base.merge capability and mode-aware auto-merge reasons', () => {
  it('mode defaults: independent allow, supervised deny; a sensitive path upgrades allow to ask', () => {
    expect(can(defaults('independent'), 'base.merge')).toBe('allow');
    expect(can(defaults('supervised'), 'base.merge')).toBe('deny');
    expect(can(defaults('independent'), 'base.merge', { paths: ['.github/workflows/ci.yml'] })).toBe('ask');
    expect(can(defaults('independent'), 'base.merge', { paths: ['src/a.ts'] })).toBe('allow');
  });

  it('an effective config written before base.merge existed still validates, with local integration off (fail closed)', () => {
    const old = structuredClone(local()) as unknown as { capabilities: Record<string, unknown> };
    delete old.capabilities['base.merge'];
    const cfg = validateConfig(old);
    expect(cfg.capabilities['base.merge']).toBe('deny');
    expect(localIntegrationEnabled(cfg)).toBe(false);
    expect(dependencyDoneStatuses(cfg)).toEqual(new Set(['done', 'delivered']));
  });

  const local = (mutate?: (c: MinionsConfig) => void) => {
    const c = defaults('independent');
    c.delivery.merge = 'auto-when-eligible';
    c.verification.commands = ['npm test'];
    mutate?.(c);
    return c;
  };

  it('integration readiness reasons, and listUnavailable reports what keeps it off', () => {
    expect(autoMergeConfigReasons(local())).toEqual([]);
    expect(localIntegrationEnabled(local())).toBe(true);
    expect(listUnavailable(local()).find((u) => u.path === 'delivery.merge')).toBeUndefined();
    expect(autoMergeConfigReasons(local((c) => { c.capabilities['base.merge'] = 'deny'; }))).toEqual([expect.stringMatching(/base\.merge is denied/)]);
    expect(autoMergeConfigReasons(local((c) => { c.verification.commands = []; }))).toEqual([expect.stringMatching(/verification\.commands is empty/)]);
    expect(listUnavailable(local((c) => { c.verification.commands = []; })).find((u) => u.path === 'delivery.merge')?.reason).toMatch(/verification\.commands is empty/);
    expect(localIntegrationEnabled(local((c) => { c.delivery.merge = 'disabled'; }))).toBe(false);
    // Without commands integration stays on and the integrator refuses each landing (Decision 12): nothing ends delivered unverified.
    expect(localIntegrationEnabled(local((c) => { c.verification.commands = []; }))).toBe(true);
  });
});

describe('dependency rule and capacity', () => {
  it('with local integration on only done satisfies a dependency, in listReady and the claim check', async () => {
    const env = localEnv();
    env.backlog.add({ id: 'task-1', title: 'Dep', status: 'delivered' });
    env.backlog.add({ id: 'task-2', title: 'Dependent', dependencies: ['task-1'] });
    expect(dependencyDoneStatuses(env.config)).toEqual(new Set(['done']));
    const tasks = await env.backlog.listTasks();
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const ready = (completed: ReadonlySet<string>) => filterReady(tasks, { leased: new Set(), scope: { milestone: null, requiredLabels: [] } as never, lookup: (id) => byId.get(id), completed: completed as never }, 10).map((t) => t.id);
    expect(ready(dependencyDoneStatuses(env.config))).not.toContain('task-2');
    await expect(env.sched.claim('task-2', 'engineer')).rejects.toThrow(/depends on task-1, which is "delivered"/);
    env.backlog.tasks.get('task-1')!.status = 'merging';
    await expect(env.sched.claim('task-2', 'engineer')).rejects.toThrow(/which is "merging"/);
    env.backlog.tasks.get('task-1')!.status = 'done';
    await expect(env.sched.claim('task-2', 'engineer')).resolves.toMatchObject({ role: 'engineer' });
  });

});
