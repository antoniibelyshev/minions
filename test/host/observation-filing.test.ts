// Observation filing on the host (docs/design/multi-project.md part 5): the intake mark in the registry, the host
// service's observation pass and the terminal form, with fake runtime handles (no runtime, no Telegram).
import { afterEach, describe, expect, it } from 'vitest';
import type { RunResult } from '../../src/core/exec.js';
import type { ChangeRequestView } from '../../src/runtime/change-requests.js';
import { NO_INTAKE, NO_REPORT_TARGET, observationPass, PROJECT_PASSES, runProjectPasses, type ObservationDeps, type PublisherProject } from '../../src/host/publisher.js';
import { intakeOf, loadRegistry, saveRegistry, setIntake } from '../../src/host/registry.js';
import { observeFromTerminal } from '../../src/host/settings-cli.js';
import { formatDefaults, runDefaultsSet } from '../../src/host/defaults-cli.js';
import type { ProjectJson } from '../../src/host/project.js';
import { withHome } from './fixtures.js';

const SHOP: PublisherProject = { projectId: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'shop', repoPath: '/repo/shop', baseBranch: 'main' };
const MINIONS: PublisherProject = { projectId: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'minions', repoPath: '/repo/minions', baseBranch: 'main', intake: true };

const observation = (id: string, over: Partial<ChangeRequestView> = {}): ChangeRequestView => ({
  id, kind: 'observation', payload: { taskId: 'task-3', bundle: `Observation: stuck hold (${id})\n## Notes (tail)\n...` }, reason: 'the hold never cleared',
  createdAt: '2026-11-19T10:00:00Z', status: 'proposed', updatedAt: '2026-11-19T10:00:00Z', detail: null, summary: 'observation on task-3', ...over,
});

const ok = (data: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: '' });
const err = (message: string): RunResult => ({ code: 1, stdout: `${JSON.stringify({ ok: false, error: { message } })}\n`, stderr: '' });
const opt = (args: string[], name: string) => args[args.indexOf(name) + 1]!;

/** One project's runtime: its change requests, its backlog (by --key), its outbox; every exec recorded. */
function fakeRuntime(requests: ChangeRequestView[] = [], o: { failCreate?: (key: string) => boolean } = {}) {
  const tasks = new Map<string, { id: string; args: string[]; description: string }>();
  const notices = new Map<string, string>();
  const execs: { args: string[]; input?: string }[] = [];
  let n = 40;
  const exec = async (args: string[], input?: string): Promise<RunResult> => {
    execs.push({ args, input });
    const cmd = args.slice(1, 4).join(' ');
    if (cmd === 'settings requests --json') return ok({ requests: requests.filter((r) => ['proposed', 'confirmed', 'failed'].includes(r.status)) });
    if (cmd.startsWith('settings requests mark')) {
      const r = requests.find((x) => x.id === args[4]);
      if (!r) return err('no such request');
      Object.assign(r, { status: opt(args, '--status'), detail: opt(args, '--detail') });
      return ok(r);
    }
    if (cmd.startsWith('settings requests observe')) {
      const r = observation(`cr_000000${(requests.length + 10).toString(16)}`, { reason: input ?? null, payload: { taskId: null, bundle: `Observation: ${input}`, via: 'terminal' } });
      requests.push(r);
      return ok(r);
    }
    if (cmd.startsWith('notify enqueue')) { const key = opt(args, '--key'); if (!notices.has(key)) notices.set(key, input ?? ''); return ok({ created: true }); }
    if (cmd.startsWith('backlog create')) {
      const key = opt(args, '--key');
      if (o.failCreate?.(key)) return err('backlog is locked');
      const t = tasks.get(key) ?? { id: `task-${++n}`, args, description: input ?? '' };
      const created = !tasks.has(key);
      tasks.set(key, t);
      return ok({ created, task: { id: t.id } });
    }
    return err(`unexpected ${args.join(' ')}`);
  };
  return { handle: { exec }, requests, tasks, notices, execs };
}

function world(projects: PublisherProject[], runtimes: Record<string, ReturnType<typeof fakeRuntime> | null>) {
  const logs: string[] = [];
  const deps: ObservationDeps = { projects: async () => projects, handle: async (p) => runtimes[p.projectId]?.handle ?? null };
  const pass = observationPass(deps);
  return { logs, deps, run: () => runProjectPasses(projects, [pass], { publisher: null, log: (l) => logs.push(l) }) };
}

describe('intake mark (registry)', () => {
  let env: ReturnType<typeof withHome> | undefined;
  afterEach(() => { env?.cleanup(); env = undefined; });

  it('marks one entry and moves the mark when another project takes it', async () => {
    env = withHome();
    const entry = (name: string) => ({ gitCommonDir: `/repo/${name}/.git`, repoPath: `/repo/${name}`, visibility: 'private' as const });
    await saveRegistry({ version: 1, projects: { [SHOP.projectId]: entry('shop'), [MINIONS.projectId]: entry('minions') } });
    expect(intakeOf(await loadRegistry())).toBeUndefined();
    await setIntake(MINIONS.projectId);
    expect(intakeOf(await loadRegistry())?.[0]).toBe(MINIONS.projectId);
    await setIntake(SHOP.projectId);
    const reg = await loadRegistry();
    expect(intakeOf(reg)?.[0]).toBe(SHOP.projectId);
    expect(Object.values(reg.projects).filter((e) => e.intake)).toHaveLength(1);
    expect(reg.projects[MINIONS.projectId]).not.toHaveProperty('intake');
    await expect(setIntake('cccccccc-0000-4000-8000-000000000000')).rejects.toThrow(/not registered/);
  });

  it('the defaults view shows the intake project', async () => {
    env = withHome();
    await saveRegistry({ version: 1, projects: { [MINIONS.projectId]: { gitCommonDir: '/repo/minions/.git', repoPath: '/repo/minions', visibility: 'private', intake: true } } });
    const v = await runDefaultsSet('git.name', 'Bot');
    expect(v.intake).toBe('minions (/repo/minions)');
    expect(formatDefaults(v)).toContain('intake          minions (/repo/minions)');
    expect(formatDefaults({ ...v, intake: null })).toContain('intake          (unset)  (`minions defaults intake here`)');
  });
});

describe('host service: observation pass', () => {
  it('is one of the per-project passes, after publishing', () => {
    expect(PROJECT_PASSES.map((p) => p.name)).toEqual(['publish', 'sleep', 'autostart', 'observations', 'file-tasks', 'fleet-outcomes', 'fleet-watch', 'approvals', 'update']);
  });

  it('files one task per request into the intake runtime (bundle on stdin), marks it applied and acks in the source thread', async () => {
    const shop = fakeRuntime([observation('cr_0000000a'), observation('cr_0000000b')]);
    const target = fakeRuntime();
    const w = world([SHOP, MINIONS], { [SHOP.projectId]: shop, [MINIONS.projectId]: target });
    await w.run();
    expect([...target.tasks.keys()]).toEqual(['obs-aaaaaaaa-cr_0000000a', 'obs-aaaaaaaa-cr_0000000b']);
    const create = target.tasks.get('obs-aaaaaaaa-cr_0000000a')!;
    expect(create.args).toEqual(expect.arrayContaining(['--label', 'observation', 'source:shop', '--status', 'idea', '--description-file', '-']));
    expect(opt(create.args, '--label')).toBe('observation');
    expect(create.args.indexOf('source:shop') - 1).toBe(create.args.lastIndexOf('--label'));
    expect(create.description).toContain('Observation: stuck hold (cr_0000000a)');
    expect(create.args.join(' ')).not.toContain('stuck hold'); // the bundle never travels as an argument
    expect(shop.requests.map((r) => [r.id, r.status, r.detail])).toEqual([['cr_0000000a', 'applied', 'filed as task-41 in minions'], ['cr_0000000b', 'applied', 'filed as task-42 in minions']]);
    expect([...shop.notices]).toEqual([['observation:cr_0000000a', 'Filed as task-41 in minions'], ['observation:cr_0000000b', 'Filed as task-42 in minions']]);
    // The intake project's own pass reads its (empty) requests and files nothing.
    expect(target.execs.filter((e) => e.args[2] === 'create')).toHaveLength(2);
  });

  it('a repeated pass creates no second task: the request is closed, and a re-file returns the keyed task', async () => {
    const shop = fakeRuntime([observation('cr_0000000a')]);
    const target = fakeRuntime();
    const w = world([SHOP, MINIONS], { [SHOP.projectId]: shop, [MINIONS.projectId]: target });
    await w.run();
    await w.run();
    expect(target.tasks.size).toBe(1);
    // A mark lost after the create (the request still proposed) files again under the same key: same task.
    shop.requests[0]!.status = 'proposed';
    await w.run();
    expect(target.tasks.size).toBe(1);
    expect(shop.requests[0]).toMatchObject({ status: 'applied', detail: 'filed as task-41 in minions' });
  });

  it('a failing create of one request does not stop the others; it is retried next pass', async () => {
    let broken = true;
    const shop = fakeRuntime([observation('cr_0000000a'), observation('cr_0000000b')]);
    const target = fakeRuntime([], { failCreate: (k) => broken && k.endsWith('cr_0000000a') });
    const w = world([SHOP, MINIONS], { [SHOP.projectId]: shop, [MINIONS.projectId]: target });
    await w.run();
    expect(shop.requests.map((r) => r.status)).toEqual(['proposed', 'applied']);
    expect(w.logs.join('\n')).toMatch(/shop: observation cr_0000000a not filed: .*backlog is locked/);
    broken = false;
    await w.run();
    expect(shop.requests.map((r) => r.status)).toEqual(['applied', 'applied']);
    expect(target.tasks.size).toBe(2);
  });

  it('without an intake project: rejected with the stated refusal, said once in the source thread', async () => {
    const shop = fakeRuntime([observation('cr_0000000a')]);
    const other = { ...MINIONS, intake: undefined };
    const target = fakeRuntime();
    const w = world([SHOP, other], { [SHOP.projectId]: shop, [MINIONS.projectId]: target });
    await w.run();
    await w.run();
    expect(shop.requests[0]).toMatchObject({ status: 'rejected', detail: NO_INTAKE });
    expect(NO_INTAKE).toBe('No intake project is set (minions defaults intake here)');
    expect([...shop.notices]).toEqual([['observation:cr_0000000a', NO_INTAKE]]);
    expect(shop.execs.filter((e) => e.args[2] === 'enqueue')).toHaveLength(1);
    expect(target.tasks.size).toBe(0);
  });

  it('a request from the intake project files into its own backlog', async () => {
    const own = fakeRuntime([observation('cr_0000000c')]);
    const w = world([MINIONS], { [MINIONS.projectId]: own });
    await w.run();
    expect([...own.tasks.keys()]).toEqual(['obs-bbbbbbbb-cr_0000000c']);
    expect(own.requests[0]).toMatchObject({ status: 'applied', detail: 'filed as task-41 in minions' });
  });

  it('a result for a task another project filed goes to that project, not to the intake one, without a chat message', async () => {
    const other: PublisherProject = { ...SHOP, projectId: 'cccccccc-3333-4333-8333-333333333333', name: 'blog' };
    const shop = fakeRuntime([observation('cr_0000000a', { payload: { bundle: 'met: -20% tokens', reportTo: other.projectId } }),
      observation('cr_0000000b', { payload: { bundle: 'x', reportTo: 'dddddddd-0000-4000-8000-000000000000' } })]);
    const intake = fakeRuntime();
    const blog = fakeRuntime();
    await world([SHOP, MINIONS, other], { [SHOP.projectId]: shop, [MINIONS.projectId]: intake, [other.projectId]: blog }).run();
    expect([...blog.tasks.values()].map((t) => t.description)).toEqual(['met: -20% tokens']);
    expect(intake.tasks.size).toBe(0);
    expect(shop.requests.map((r) => [r.status, r.detail])).toEqual([['applied', 'filed as task-41 in blog'], ['rejected', NO_REPORT_TARGET]]);
    expect(shop.notices.size).toBe(0);
  });

  it('leaves requests open while the intake runtime is down, and skips terminal-recorded ones', async () => {
    const shop = fakeRuntime([observation('cr_0000000a'), observation('cr_0000000d', { payload: { bundle: 'x', via: 'terminal' } })]);
    const w = world([SHOP, MINIONS], { [SHOP.projectId]: shop, [MINIONS.projectId]: null });
    await w.run();
    expect(shop.requests.map((r) => r.status)).toEqual(['proposed', 'proposed']);
    expect(w.logs).toEqual(['host service: shop: observation cr_0000000a waits: the intake project minions is not running']);
  });
});

describe('settings requests observe (terminal form)', () => {
  const pj = { projectId: SHOP.projectId, repoPath: SHOP.repoPath, baseBranch: 'main' } as ProjectJson;

  it('records the request in the source runtime (text on stdin) and files it directly, returning both ids', async () => {
    const shop = fakeRuntime();
    const target = fakeRuntime();
    const w = world([SHOP, MINIONS], { [SHOP.projectId]: shop, [MINIONS.projectId]: target });
    const r = await observeFromTerminal(pj, 'retry storm on task-9', 'task-9', w.deps);
    expect(r).toEqual({ requestId: shop.requests[0]!.id, taskId: 'task-41', intake: 'minions' });
    const rec = shop.execs.find((e) => e.args[3] === 'observe')!;
    expect(rec.args).toEqual(['minions', 'settings', 'requests', 'observe', '--task', 'task-9', '--json']);
    expect(rec.input).toBe('retry storm on task-9');
    expect(shop.requests[0]).toMatchObject({ status: 'applied' });
    expect([...target.tasks.keys()]).toEqual([`obs-aaaaaaaa-${r.requestId}`]);
    // The service never files a terminal-recorded request again.
    shop.requests[0]!.status = 'proposed';
    await w.run();
    expect(target.tasks.size).toBe(1);
  });

  it('without text or --task records a project observation (empty stdin, no --task) and files it', async () => {
    const shop = fakeRuntime();
    const target = fakeRuntime();
    const w = world([SHOP, MINIONS], { [SHOP.projectId]: shop, [MINIONS.projectId]: target });
    const r = await observeFromTerminal(pj, '', undefined, w.deps);
    const rec = shop.execs.find((e) => e.args[3] === 'observe')!;
    expect(rec.args).toEqual(['minions', 'settings', 'requests', 'observe', '--json']);
    expect(rec.input).toBe('');
    expect(r).toMatchObject({ requestId: shop.requests[0]!.id, intake: 'minions' });
    expect(target.tasks.size).toBe(1);
  });

  it('refuses without an intake project before recording anything', async () => {
    const shop = fakeRuntime();
    const w = world([SHOP], { [SHOP.projectId]: shop });
    await expect(observeFromTerminal(pj, 'x', undefined, w.deps)).rejects.toThrow(NO_INTAKE);
    expect(shop.execs).toHaveLength(0);
  });

  it('marks the request rejected when the filing fails', async () => {
    const shop = fakeRuntime();
    const target = fakeRuntime([], { failCreate: () => true });
    const w = world([SHOP, MINIONS], { [SHOP.projectId]: shop, [MINIONS.projectId]: target });
    await expect(observeFromTerminal(pj, 'x', undefined, w.deps)).rejects.toThrow(/backlog is locked/);
    expect(shop.requests[0]).toMatchObject({ status: 'rejected', detail: expect.stringMatching(/^not filed: .*backlog is locked/) });
  });
});
