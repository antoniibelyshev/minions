// `layout: "checkout"` (docs/design/minions-server.md, S3) on real temporary repositories: the agents' worktrees hang off
// the owner's repository, whose config and hooks stay out of play; unsafe repositories; publishing from minions/main.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';

vi.mock('../../src/plugin/generate.js', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  return { generatePlugin: async (_cfg: unknown, outDir: string) => { await mkdir(outDir, { recursive: true }); await writeFile(join(outDir, 'coordinator.md'), 'x\n'); return []; } };
});

const { EXIT_CODES } = await import('../../src/core/errors.js');
const { hostRuntimePaths, projectPaths, registryPath } = await import('../../src/core/paths.js');
const { projectJsonBytes, runInit, writeGenerated } = await import('../../src/host/install.js');
const { loadProjectJson } = await import('../../src/host/project.js');
const { realOps } = await import('../../src/host/publisher.js');
const { HostRuntime, hostRuntimeEnv, prepareHostRuntime } = await import('../../src/host/runtime.js');
const { exportRepo, importRepo, ownerRepoProblem } = await import('../../src/host/transfer.js');
const { buildProgram } = await import('../../src/program.js');
const { runDoctor } = await import('../../src/host/doctor.js');
const { realAutostartDeps } = await import('../../src/host/autostart.js');
const { setAutostart } = await import('../../src/host/registry.js');
const { RuntimeDb } = await import('../../src/runtime/db.js');
const { enqueueIntegration, runIntegrator } = await import('../../src/runtime/integrator.js');
const { pending } = await import('../../src/runtime/outbox.js');
const { Scheduler } = await import('../../src/runtime/scheduler.js');
const { workerEnv } = await import('../../src/runtime/dispatch-launch.js');
const { cleanWorktreesStep } = await import('../../src/runtime/worktree-cleanup.js');
const { workspaceLayout } = await import('../../src/runtime/worktree.js');
const { defaults } = await import('../helpers.js');
const { FakeBacklog } = await import('../runtime/fixtures.js');
const { git, makeRepo, withHome } = await import('./fixtures.js');

let env: ReturnType<typeof withHome>;
beforeEach(() => {
  env = withHome();
  vi.stubEnv('MINIONS_RUNTIME', 'host');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); env.cleanup(); });

const HOOKS = ['pre-commit', 'commit-msg', 'post-commit', 'post-checkout', 'post-merge', 'reference-transaction', 'pre-push'];

/** A registered checkout project, whose repository has hooks that leave a mark, with the pieces `start` and the dispatcher use. */
async function setup() {
  const repo = makeRepo(env.root);
  const mark = join(env.root, 'hook-ran');
  mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
  for (const h of HOOKS) writeFileSync(join(repo, '.git', 'hooks', h), `#!/bin/sh\necho ${h} >> '${mark}'\n`, { mode: 0o755 });
  const { projectId } = (await runInit({ mode: 'independent', path: repo, yes: true, visibility: 'shared' })).plan;
  await writeGenerated(projectId, projectPaths(projectId).projectJson, projectJsonBytes({ ...await loadProjectJson(projectId), layout: 'checkout' }));
  const project = await loadProjectJson(projectId);
  const hp = hostRuntimePaths(projectId);
  await prepareHostRuntime(project);
  const start = () => importRepo(project, { target: new HostRuntime(project).transferTarget() });
  const db = new RuntimeDb(join(env.root, 'minions.db'));
  const cfg = structuredClone(defaults()) as MinionsConfig;
  cfg.verification.commands = ['true'];
  cfg.verification.setupCommands = [];
  const backlog = new FakeBacklog();
  const layout = workspaceLayout(hp.workspace);
  const sched = new Scheduler({ db, backlog, config: cfg, checkout: true, layout });
  const integrate = () => runIntegrator({ db, repo: hp.repo, integrationDir: join(hp.workspace, 'integration'), runDir: join(env.root, 'run'), logDir: join(env.root, 'logs'),
    team: { agentsDir: hp.workspace, gate: async () => ({ argv: [] }) }, config: () => cfg, env: { PATH: process.env.PATH }, timing: { pollMs: 50, killGraceMs: 500, reapGraceMs: 500 } });
  /** A worker's git, with the environment the dispatcher gives it. */
  const agentGit = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8',
    env: workerEnv(hostRuntimeEnv(project), join(env.root, 'claude'), { method: 'login', envName: 'CLAUDE_CODE_OAUTH_TOKEN', token: 'x', source: 'test' }, { leaseId: 'l', role: 'engineer', tmp: env.root }) }).trim();
  /** Claims a task, commits on it as a worker and queues it for landing. */
  const work = async (id: string) => {
    backlog.add({ id });
    const claim = await sched.claim(id, 'engineer');
    writeFileSync(join(claim.worktree, `${id}.txt`), 'x\n');
    agentGit(claim.worktree, 'add', '-A');
    agentGit(claim.worktree, 'commit', '-q', '-m', id);
    const head = git(claim.worktree, 'rev-parse', 'HEAD');
    enqueueIntegration(db, { taskId: id, branch: claim.branch, head });
    return { ...claim, head };
  };
  const clean = async () => {
    db.exec("UPDATE leases SET status = 'completed'");
    const tasks = (await backlog.listTasks()).map((t) => ({ ...t, status: 'done' as const }));
    await cleanWorktreesStep({ db, layout, checkout: true, baseBranch: 'main', tasks, busy: new Set(), now: new Date(), log: () => undefined });
  };
  return { repo, mark, project, hp, start, db, backlog, sched, integrate, work, clean };
}

it('start, claim, commit and landing use worktrees of the owner\'s repository; its config stays as it was and no hook runs', async () => {
  const s = await setup();
  const config = readFileSync(join(s.repo, '.git', 'config'));
  const main = git(s.repo, 'rev-parse', 'main');

  expect(await s.start()).toMatchObject({ commit: main, container: { imported: true } });
  expect((await s.start()).container.imported).toBe(false);
  expect(git(s.hp.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(join(s.repo, '.git'));
  expect(git(s.hp.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');

  const c = await s.work('task-1');
  expect(c.worktree.startsWith(join(s.hp.workspace, 'worktrees'))).toBe(true);
  expect(git(s.repo, 'worktree', 'list')).toContain(c.worktree);
  expect(git(s.repo, 'log', '-1', '--format=%an <%ae>', c.branch)).toBe(`${s.project.gitIdentity.name} <${s.project.gitIdentity.email}>`);

  expect((await s.integrate()).settled).toMatchObject([{ taskId: 'task-1', phase: 'landed' }]);
  const landed = git(s.repo, 'rev-parse', 'minions/main');
  expect(git(s.repo, 'rev-parse', 'main')).toBe(landed);

  await s.clean();
  expect(existsSync(c.worktree)).toBe(false);
  expect(git(s.repo, 'branch', '--list', 'agent/*')).toBe('');
  expect(git(s.hp.repo, 'rev-parse', 'HEAD')).toBe(landed); // refreshed to the team base
  expect(git(s.repo, 'merge-base', '--is-ancestor', c.head, 'main')).toBe('');

  expect(readFileSync(join(s.repo, '.git', 'config')).equals(config)).toBe(true);
  expect(existsSync(s.mark)).toBe(false);
});

it('a landing keeps the record of an owner\'s worktree that is missing at the moment (an unmounted volume)', async () => {
  const s = await setup();
  await s.start();
  const volume = join(env.root, 'volume');
  git(s.repo, 'worktree', 'add', '-q', '--detach', volume);
  writeFileSync(join(volume, 'staged.txt'), 'mine\n');
  git(volume, 'add', 'staged.txt');
  renameSync(volume, `${volume}-away`);

  await s.work('task-1');
  expect((await s.integrate()).settled).toMatchObject([{ taskId: 'task-1', phase: 'landed' }]);
  await s.clean();
  // The integration worktree is missing too: it is made again under its old record.
  rmSync(join(s.hp.workspace, 'integration'), { recursive: true });
  await s.work('task-2');
  expect((await s.integrate()).settled).toMatchObject([{ taskId: 'task-2', phase: 'landed' }]);

  renameSync(`${volume}-away`, volume);
  expect(git(volume, 'status', '--porcelain')).toBe('A  staged.txt');
});

it('start and doctor refuse an unusable repository with the reason and the hint', async () => {
  const s = await setup();
  git(s.repo, 'branch', '-m', 'main', 'trunk');
  const bad = (await ownerRepoProblem(s.project))!;
  vi.stubEnv('MINIONS_RUNTIME', undefined); // the owner's terminal
  vi.spyOn(process, 'cwd').mockReturnValue(s.repo);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  let err = '';
  vi.spyOn(process.stderr, 'write').mockImplementation(((t: string) => { err += t; return true; }) as never);
  await expect(buildProgram().parseAsync(['node', 'minions', 'start', '--no-attach'])).rejects.toThrow(`exit ${EXIT_CODES.PRECONDITION}`);
  expect(err).toContain(`Not started: ${bad.message}.`);
  expect(err).toContain(bad.hint);
  expect(existsSync(s.hp.repo)).toBe(false);
  const { checks } = await runDoctor({ cwd: s.repo, runner: async () => ({ code: 1, stdout: '', stderr: 'unavailable' }), helperProcesses: async () => [] });
  expect(checks.find((c) => c.name === 'repository')).toEqual({ name: 'repository', status: 'fail', detail: bad.message, hint: bad.hint });
  // The runner is also what applies the gate's profile.
  expect(checks.find((c) => c.name === 'verification.sandbox')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/cannot be applied: unavailable; nothing is verified or landed/) });
});

it('an unmerged branch and its worktree stay', async () => {
  const s = await setup();
  await s.start();
  const c = await s.work('task-1');
  await s.clean();
  expect(existsSync(c.worktree)).toBe(true);
  expect(git(s.repo, 'rev-parse', c.branch)).toBe(c.head);
});

it('a missing repository starts nothing, holds claims and landings with one notice, and changes no registry entry; init --attach repairs a move', async () => {
  const s = await setup();
  await s.start();
  await setAutostart(s.project.projectId, true); // awake: an asleep project is not started at all
  const registry = readFileSync(registryPath(), 'utf8');
  const moved = join(env.root, 'moved');
  renameSync(s.repo, moved);

  expect(await ownerRepoProblem(s.project)).toMatchObject({ state: 'missing', message: `repo not found at ${s.repo}` });
  expect(await realAutostartDeps().start({ projectId: s.project.projectId, name: 'repo', repoPath: s.repo, baseBranch: 'main' })).toMatchObject({ ok: false, detail: expect.stringContaining('repo not found at') });
  s.backlog.add({ id: 'task-1' });
  await expect(s.sched.claim('task-1', 'engineer')).rejects.toMatchObject({ code: 'CAPACITY', message: expect.stringContaining(`repo not found at ${s.repo}`) });
  expect((await s.integrate()).exit).toBe('held');
  expect((await s.integrate()).exit).toBe('held');
  expect(pending(s.db, { includeWaiting: true }).map((n) => n.text)).toEqual([expect.stringContaining('minions init --attach')]);
  expect(existsSync(s.repo)).toBe(false);
  expect(readFileSync(registryPath(), 'utf8')).toBe(registry);

  await runInit({ mode: 'independent', path: moved, yes: true, attach: true });
  expect(await ownerRepoProblem(await loadProjectJson(s.project.projectId))).toBeNull();
  expect((await s.sched.claim('task-1', 'engineer')).baseSha).toBe(git(moved, 'rev-parse', 'main'));
});

it('repoState names another repository, a shallow clone and a missing base branch', async () => {
  const s = await setup();
  const state = async (over: object = {}) => (await ownerRepoProblem({ ...s.project, ...over }))?.state ?? null;
  expect(await state()).toBeNull();
  expect(await state({ gitCommonDir: join(env.root, 'elsewhere', '.git') })).toBe('other');
  expect(await state({ baseBranch: 'trunk' })).toBe('no-branch');
  const shallow = join(env.root, 'shallow');
  git(env.root, 'clone', '-q', '--depth', '1', `file://${s.repo}`, shallow);
  expect(await state({ repoPath: shallow, gitCommonDir: join(shallow, '.git') })).toBe('unsupported');
  // A clone left in workspace/repo is not replaced.
  git(env.root, 'clone', '-q', s.repo, s.hp.repo);
  await expect(s.start()).rejects.toMatchObject({ code: 'PRECONDITION', message: expect.stringContaining('is not a worktree of') });
});

it('publishes from minions/main and moves the owner\'s main with moveMain(); there is nothing to pull', async () => {
  const s = await setup();
  const origin = join(env.root, 'origin.git');
  git(env.root, 'clone', '-q', '--bare', s.repo, origin);
  git(s.repo, 'remote', 'add', 'origin', origin);
  await s.start();
  writeFileSync(join(s.repo, 'README.md'), 'mine\n'); // main waits
  await s.work('task-1');
  await s.integrate();
  const landed = git(s.repo, 'rev-parse', 'minions/main');
  expect(git(s.repo, 'rev-parse', 'main')).not.toBe(landed);

  const ops = realOps();
  const p = { projectId: s.project.projectId, name: 'repo', repoPath: s.repo, baseBranch: 'main', project: s.project };
  const { plan, tasks } = await ops.prepare(p, null);
  expect(plan).toMatchObject({ sha: landed, refusal: null });
  expect(tasks).toEqual(['task-1']);
  // The old path would skip a checkout that is on another branch; moveMain() moves the free ref.
  git(s.repo, 'checkout', '-q', '-b', 'mine');
  expect(await ops.publish(p, plan!, 'direct', {} as never)).toMatchObject({ sha: landed, checkout: { applied: true } });
  expect(git(origin, 'rev-parse', 'main')).toBe(landed);
  expect(git(s.repo, 'rev-parse', 'main')).toBe(landed);
  expect(readFileSync(join(s.repo, 'README.md'), 'utf8')).toBe('mine\n');

  await expect(exportRepo(s.project, { target: new HostRuntime(s.project).transferTarget() })).rejects.toMatchObject({ code: 'PRECONDITION' });
  expect(git(s.repo, 'rev-parse', 'minions/main')).toBe(landed);
});
