// host-only-runtime.md H2/H3: a project.json without runtime (or "docker") is a project of the removed Docker runtime.
// Every command that needs the runtime refuses it with INCOMPATIBLE_RUNTIME and the migration steps.
import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
vi.mock('../../src/plugin/generate.js', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join: j } = await import('node:path');
  return {
    generatePlugin: async (_cfg: unknown, outDir: string) => {
      await mkdir(j(outDir, '.claude-plugin'), { recursive: true });
      await writeFile(j(outDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'minions' }) + '\n');
      return [];
    },
  };
});
vi.mock('../../src/runtime/paths.js', async (orig) => ({ ...await orig<typeof import('../../src/runtime/paths.js')>(), inMinionsContainer: () => false }));
import { writeJson } from '../../src/core/fsutil.js';
import { projectPaths, volumeNames } from '../../src/core/paths.js';
import { DOCKER_RUNTIME_REFUSED, LAST_DOCKER_VERSION, loadHostProject, requireHostProject, runtimeOf, type ProjectJson } from '../../src/host/project.js';
import { runDoctor } from '../../src/host/doctor.js';
import { formatUninstall, runUninstall } from '../../src/host/uninstall.js';
import { buildProgram } from '../../src/program.js';
import { initFromTemplate, withHome } from './fixtures.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const project = (runtime?: 'host' | 'docker'): ProjectJson => ({
  version: 1, projectId: ID, repoPath: '/repos/alpha', gitCommonDir: '/repos/alpha/.git', visibility: 'private', mode: 'independent',
  imageTag: 'minions:test', baseBranch: 'main', remoteUrl: null, gitIdentity: { name: 'n', email: 'e@x' },
  container: { cpus: 2, memoryMiB: 2048, pidsLimit: 256, publishPorts: [], network: 'outbound-internet' },
  ...(runtime ? { runtime } : {}),
});

let home: ReturnType<typeof withHome>;
beforeEach(() => { home = withHome(); });
afterEach(() => home.cleanup());

describe('Docker projects are refused (INCOMPATIBLE_RUNTIME with the migration steps)', () => {
  it('runtime missing or "docker" refuses; only an explicit "host" passes', () => {
    expect(runtimeOf(project())).toBe('docker');
    expect(runtimeOf(project('docker'))).toBe('docker');
    expect(runtimeOf(project('host'))).toBe('host');
    for (const p of [project(), project('docker')]) {
      let err: unknown;
      try { requireHostProject(p); } catch (e) { err = e; }
      expect(err).toMatchObject({ code: 'INCOMPATIBLE_RUNTIME', message: DOCKER_RUNTIME_REFUSED });
      const hint = (err as { hint: string }).hint;
      expect(hint).toMatch(new RegExp(`^Move it to the host runtime .*npm install -g minions@${LAST_DOCKER_VERSION.replace(/\./g, '\\.')}`));
      for (const step of ['minions pause --drain', 'minions pull', 'minions export --state', 'minions down', 'minions runtime set host --yes',
        'minions start --no-attach', 'minions import --state <archive>', 'minions resume', 'minions upgrade']) expect(hint).toContain(step);
      expect(hint).toContain(`docker volume rm ${Object.values(volumeNames(ID)).join(' ')}`);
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
  vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const program = buildProgram();
  let out = '';
  const capture = (cmd: Command) => { cmd.exitOverride().configureOutput({ writeOut: (t) => { out += t; }, writeErr: (t) => { out += t; } }); cmd.commands.forEach(capture); };
  capture(program);
  const w = process.stdout.write.bind(process.stdout), we = process.stderr.write.bind(process.stderr), exit = process.exit.bind(process), before = process.exitCode;
  const sink = ((t: string | Uint8Array) => { out += String(t); return true; }) as typeof process.stdout.write;
  process.stdout.write = sink; process.stderr.write = sink;
  process.exit = ((c?: number) => { throw Object.assign(new Error('exit'), { exitCode: c ?? 0 }); }) as typeof process.exit;
  try { await program.parseAsync(['node', 'minions', ...args]); }
  catch (e) { const m = e as { code?: string; message: string; hint?: string }; if (m.code) out += `${m.code}: ${m.message}\n${m.hint ?? ''}`; }
  finally { process.stdout.write = w; process.stderr.write = we; process.exit = exit; process.exitCode = before; vi.restoreAllMocks(); }
  return out;
}

describe('a Docker project through the CLI', () => {
  async function dockerProject() {
    const { repo, projectId } = await initFromTemplate(home.root);
    const file = projectPaths(projectId).projectJson;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(raw.runtime).toBe('host'); // init writes the host runtime
    delete raw.runtime; // a project.json written by a Docker-era release
    await writeJson(file, raw);
    return { repo, projectId };
  }

  it('start, upgrade, down, import, export, pull, status, settings, auth, channel and mode refuse with INCOMPATIBLE_RUNTIME and the hint', async () => {
    const { repo, projectId } = await dockerProject();
    for (const args of [['start', '--no-attach'], ['upgrade'], ['down'], ['import', '--state', 'archive.tar.gz'], ['export', '--state'], ['pull'], ['status'],
      ['settings', '--list'], ['auth', 'show'], ['channel', 'set', 'terminal', '--yes'], ['mode', 'set', 'supervised']]) {
      const out = await cli(repo, args);
      expect(out, args.join(' ')).toContain('INCOMPATIBLE_RUNTIME');
      expect(out, args.join(' ')).toContain(DOCKER_RUNTIME_REFUSED);
      expect(out, args.join(' ')).toContain(`npm install -g minions@${LAST_DOCKER_VERSION}`);
      expect(out, args.join(' ')).toContain('minions export --state');
    }
    expect(readFileSync(projectPaths(projectId).projectJson, 'utf8')).not.toContain('"runtime"'); // nothing rewrote it
  });

  it('doctor reports a runtime fail with the migration hint', async () => {
    const { repo, projectId } = await dockerProject();
    const r = await runDoctor({ cwd: repo, runner: async () => ({ code: 1, stdout: '', stderr: 'unavailable' }) });
    expect(r.checks.find((c) => c.name === 'runtime')).toMatchObject({ status: 'fail', detail: DOCKER_RUNTIME_REFUSED, hint: expect.stringContaining(`docker volume rm ${Object.values(volumeNames(projectId)).join(' ')}`) });
  });

  it('uninstall still works and prints the data volume names', async () => {
    const { repo, projectId } = await dockerProject();
    const r = await runUninstall({ cwd: repo, yes: true, runner: async () => ({ code: 1, stdout: '', stderr: 'docker: not found' }) });
    expect(r).toMatchObject({ runtime: 'docker', volumesKept: Object.values(volumeNames(projectId)) });
    expect(formatUninstall(r)).toContain(`docker volume rm ${Object.values(volumeNames(projectId)).join(' ')}`);
  });
});
