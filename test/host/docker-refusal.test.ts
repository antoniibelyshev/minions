// host-only-runtime.md H2/H3: a project.json without runtime (or "docker") is a project set up for Docker.
// Every command that needs the runtime refuses it with INCOMPATIBLE_RUNTIME and one plain sentence.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
vi.mock('../../src/plugin/generate.js', async () => ({ generatePlugin: vi.fn((await import('./setup-fakes.js')).pluginMock().generatePlugin) }));
import { writeJson } from '../../src/core/fsutil.js';
import { projectPaths } from '../../src/core/paths.js';
import { DOCKER_RUNTIME_REFUSED, loadHostProject, requireHostProject, runtimeOf, type ProjectJson } from '../../src/host/project.js';
import { generatePlugin } from '../../src/plugin/generate.js';
import { runDoctor } from '../../src/host/doctor.js';
import { formatUninstall, runUninstall } from '../../src/host/uninstall.js';
import { buildProgram } from '../../src/program.js';
import { runProgram } from '../run-cli.js';
import { initFromTemplate, homeEachTest } from './fixtures.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const project = (runtime?: string): ProjectJson => ({
  version: 1, projectId: ID, repoPath: '/repos/alpha', gitCommonDir: '/repos/alpha/.git', visibility: 'private', mode: 'independent',
  baseBranch: 'main', remoteUrl: null, gitIdentity: { name: 'n', email: 'e@x' },
  ...(runtime ? { runtime } : {}),
});

const home = homeEachTest();

describe('Docker projects are refused (INCOMPATIBLE_RUNTIME, no migration steps)', () => {
  it('runtime missing, "docker" or unknown refuses; only an explicit "host" passes', () => {
    expect(runtimeOf(project())).toBeNull();
    expect(runtimeOf(project('docker'))).toBeNull();
    expect(runtimeOf(project('host'))).toBe('host');
    for (const p of [project(), project('docker'), project('other')]) {
      let err: unknown;
      try { requireHostProject(p); } catch (e) { err = e; }
      expect(err).toMatchObject({ code: 'INCOMPATIBLE_RUNTIME', message: DOCKER_RUNTIME_REFUSED, hint: undefined });
    }
    expect(requireHostProject(project('host')).runtime).toBe('host');
  });

  it('loadHostProject reads project.json and refuses a Docker project before any runtime is touched', async () => {
    const raw = project() as Record<string, unknown>;
    await writeJson(projectPaths(ID).projectJson, raw);
    await expect(loadHostProject(ID)).rejects.toMatchObject({ code: 'INCOMPATIBLE_RUNTIME' });
    await writeJson(projectPaths(ID).projectJson, project('host'));
    expect((await loadHostProject(ID)).runtime).toBe('host');
  });
});

/**
 * Runs the real program and returns what the user sees: the error it throws (the CLI entry prints it as
 * `error: <code>: <message>` with the hint) or, for commands that handle their own errors, the printed output.
 */
async function cli(cwd: string, args: string[]): Promise<string> {
  const spy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const { out, error } = await runProgram(buildProgram(), args);
  spy.mockRestore();
  const e = error as { code?: string; message: string; hint?: string } | undefined;
  return e?.code ? `${out}${e.code}: ${e.message}\n${e.hint ?? ''}` : out;
}

describe('a Docker project through the CLI', () => {
  async function dockerProject() {
    const { repo, projectId } = await initFromTemplate(home.root);
    const file = projectPaths(projectId).projectJson;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(raw.runtime).toBe('host'); // init writes the host runtime
    delete raw.runtime; delete raw.layout; // a project.json written by a Docker-era release
    await writeJson(file, raw);
    return { repo, projectId };
  }

  it('start, upgrade, down, import, export, status, settings and auth refuse with INCOMPATIBLE_RUNTIME', async () => {
    const { repo, projectId } = await dockerProject();
    for (const args of [['start', '--no-attach'], ['upgrade'], ['down'], ['import', '--state', 'archive.tar.gz'], ['export', '--state'], ['status'],
      ['settings', '--list'], ['auth', 'show'], ['settings', 'set', 'communication.channel', 'terminal']]) {
      const out = await cli(repo, args);
      expect(out, args.join(' ')).toContain('INCOMPATIBLE_RUNTIME');
      expect(out, args.join(' ')).toContain(DOCKER_RUNTIME_REFUSED);
    }
    expect(readFileSync(projectPaths(projectId).projectJson, 'utf8')).not.toContain('"runtime"'); // nothing rewrote it
  });

  it('doctor reports a runtime fail', async () => {
    const { repo } = await dockerProject();
    const r = await runDoctor({ cwd: repo, runner: async () => ({ code: 1, stdout: '', stderr: 'unavailable' }) });
    expect(r.checks.find((c) => c.name === 'runtime')).toEqual({ name: 'runtime', status: 'fail', detail: DOCKER_RUNTIME_REFUSED });
  });

  it('doctor does not check the plugin and channel of a refused project as if it ran on the host runtime', async () => {
    const { repo } = await dockerProject();
    vi.mocked(generatePlugin).mockClear();
    const r = await runDoctor({ cwd: repo, runner: async () => ({ code: 1, stdout: '', stderr: 'unavailable' }) });
    expect(vi.mocked(generatePlugin).mock.calls.map((c) => c[2]?.runtime)).toEqual(['docker']);
    expect(r.checks.find((c) => c.name === 'plugin')).toMatchObject({ status: 'ok' });
    const channel = r.checks.find((c) => c.name === 'communication.channel');
    expect(channel?.detail).toContain('effective terminal');
    expect(channel?.detail).not.toContain('host runtime');
  });

  it('uninstall still works, without stopping a runtime or naming Docker volumes', async () => {
    const { repo, projectId } = await dockerProject();
    const runner = vi.fn(async () => ({ code: 1, stdout: '', stderr: '' }));
    const r = await runUninstall({ cwd: repo, yes: true, runner });
    expect(r).toMatchObject({ projectId, runtime: null });
    expect(r.removed.length).toBeGreaterThan(0);
    expect(runner).not.toHaveBeenCalled();
    expect(formatUninstall(r)).not.toMatch(/docker|volume/i);
  });
});

describe('a project with a removed Claude key method', () => {
  it('start and doctor refuse it and name the login; `auth set login` repairs it and deletes the key file', async () => {
    const { repo, projectId } = await initFromTemplate(home.root);
    const p = projectPaths(projectId);
    const raw = JSON.parse(readFileSync(p.projectJson, 'utf8')) as Record<string, unknown>;
    await writeJson(p.projectJson, { ...raw, claudeAuth: { method: 'helper', preset: 'jbcentral', command: ['central', 'proxy'], env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/x' } } });
    writeFileSync(p.apiKeyFile, 'fixture-key', { mode: 0o600 });
    const started = await cli(repo, ['start', '--no-attach']);
    expect(started).toContain('error [AUTH_REQUIRED]: The Claude authorization method "helper" was removed');
    expect(started).toContain('Run `minions auth set login`');
    const doctor = () => runDoctor({ cwd: repo, runner: async () => ({ code: 1, stdout: '', stderr: 'unavailable' }) });
    const check = async () => (await doctor()).checks.find((c) => c.name === 'claude.auth.method');
    expect(await check()).toMatchObject({ status: 'fail', hint: expect.stringContaining('minions auth set login') });
    await cli(repo, ['auth', 'set', 'login', '--yes']);
    expect(await check()).toMatchObject({ status: 'ok' });
    expect((JSON.parse(readFileSync(p.projectJson, 'utf8')) as { claudeAuth: unknown }).claudeAuth).toEqual({ method: 'login' });
    expect(existsSync(p.apiKeyFile)).toBe(false);
  });
});
