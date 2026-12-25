// A remote URL that holds a token: agents can read the git config, so `new project` and `setup` refuse it and doctor reports it.
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeRuntime } from './setup-fakes.js';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
vi.mock('../../src/host/publisher-service.js', async (orig) => (await import('./setup-fakes.js')).withFakeService(await orig()));
vi.mock('../../src/plugin/generate.js', async () => (await import('./setup-fakes.js')).pluginMock());

const { saveDefaults } = await import('../../src/host/auth.js');
const { realFleetDoctorOps, runDoctor, runFleetDoctor } = await import('../../src/host/doctor.js');
const { runInit } = await import('../../src/host/install.js');
const { newProject } = await import('../../src/host/new-project.js');
const { loadRegistry } = await import('../../src/host/registry.js');
const { runSetup } = await import('../../src/host/setup.js');
const { makeRepo, withHome } = await import('./fixtures.js');
const { addOrigin } = await import('./fs-git.js');

const TOKEN = 'ghp_fakefakefake';
const URL_WITH_TOKEN = `https://${TOKEN}@example.com/o/r.git`;
const FIX = /credential helper or SSH: `git remote set-url/;

let env: ReturnType<typeof withHome>;
beforeEach(() => { env = withHome(); vi.stubEnv('MINIONS_CREDENTIAL_STORE', 'file'); });
afterEach(() => { vi.unstubAllEnvs(); env.cleanup(); });

const unused = async (): Promise<never> => { throw new Error('unused'); };
const send = async (args: string) => {
  let queued = 0;
  const answer = await newProject(args, { queue: { add: () => { queued++; }, busy: () => false }, tell: unused, api: null, deps: { start: unused, handle: unused } });
  return { answer, queued };
};

it('new project <name> <path> refuses it, names the remote and the fix, and accepts the repository without it', async () => {
  await saveDefaults({ claudeAuth: { method: 'login' }, git: { name: 'Owner', email: 'o@example.test' }, telegram: { owner: '42', group: '-1001234567890' } });
  const bad = makeRepo(env.root, 'bad'), good = makeRepo(env.root, 'good');
  addOrigin(bad, URL_WITH_TOKEN);
  addOrigin(good, 'ssh://git@example.com/o/r.git');
  const { answer, queued } = await send(`shop ${bad}`);
  expect(answer).toMatch(/^Not created: the URL of remote origin contains a password or token/);
  expect(answer).toMatch(FIX);
  expect(answer).not.toContain(TOKEN);
  expect(queued).toBe(0);
  expect(await send(`shop ${good}`)).toEqual({ answer: expect.stringMatching(/^Creating shop/), queued: 1 });
});

it.each([false, true])('setup refuses it before any write (dry run: %s)', async (dryRun) => {
  const repo = makeRepo(env.root);
  addOrigin(repo, URL_WITH_TOKEN);
  const e = await runSetup({ mode: 'independent', path: repo, yes: true, dryRun, runtime: fakeRuntime().runtime }).catch((x: unknown) => x);
  expect(e).toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/^Not set up: the URL of remote origin contains/), hint: expect.stringMatching(FIX) });
  expect(JSON.stringify(e) + (e as Error).message).not.toContain(TOKEN);
  expect((await loadRegistry()).projects).toEqual({});
  expect(existsSync(`${repo}/.minions`)).toBe(false);
});

it('doctor reports it for every registered project: a failure in the checkout layout, else a warning', async () => {
  for (const name of ['a-checkout', 'b-clone', 'c-clean']) {
    const repo = makeRepo(env.root, name);
    if (name !== 'c-clean') addOrigin(repo, URL_WITH_TOKEN);
    await runInit({ path: repo, mode: 'independent', visibility: 'private', yes: true, skipIntegrations: true, ...(name === 'a-checkout' ? { layout: 'checkout' as const } : {}) });
  }
  const runner = async () => ({ code: 1, stdout: '', stderr: 'unavailable' });
  const r = await runFleetDoctor({ ...realFleetDoctorOps(env.root), doctor: (p) => runDoctor({ cwd: p.repoPath, runner, helperProcesses: async () => [] }) });
  expect(r.projects.map((p) => [p.name, p.checks.find((c) => c.name === 'remote.credentials')?.status])).toEqual([['a-checkout', 'fail'], ['b-clone', 'warn'], ['c-clean', undefined]]);
  expect(r.projects[0]!.checks.find((c) => c.name === 'remote.credentials')).toMatchObject({ detail: expect.stringContaining('remote origin'), hint: expect.stringMatching(FIX) });
  expect(JSON.stringify(r)).not.toContain(TOKEN);
});
