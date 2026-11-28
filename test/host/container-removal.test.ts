// The removed `container` settings section and the recreate class (docs/design/host-only-runtime.md F-3): old configs
// and project.json files still load, git.identity is a restart setting, and `settings restart` runs workspace setup.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunResult } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { classifyKey } from '../../src/config/setting-classes.js';
import { appliesOn } from '../../src/runtime/control.js';
import type { ProjectJson } from '../../src/host/project.js';
import { restartCoordinator, type SettingsRuntime } from '../../src/host/settings-cli.js';
import { withHome } from './fixtures.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const OLD_CONTAINER = { workspace: 'named-volume', cpus: 4, memoryMiB: 6144, pidsLimit: 512, publishPorts: [], network: 'outbound-internet' };

describe('old configs with a container section', () => {
  let env: ReturnType<typeof withHome>;
  beforeEach(() => { env = withHome(); vi.resetModules(); });
  afterEach(() => { env.cleanup(); vi.restoreAllMocks(); });

  it('a shared .minions/config.json and a local layer with container.cpus still load, with one warning', async () => {
    const { modeDefaults } = await import('../../src/config/modes.js');
    const { CONTAINER_SECTION_WARNING } = await import('../../src/config/resolve.js');
    const { loadEffectiveConfig } = await import('../../src/host/project.js');
    const repo = join(env.root, 'repo');
    const project: ProjectJson = {
      version: 1, projectId: ID, repoPath: repo, gitCommonDir: join(repo, '.git'), visibility: 'shared', mode: 'independent',
      baseBranch: 'main', remoteUrl: null, gitIdentity: { name: 'Ada', email: 'ada@example.com' }, runtime: 'host',
    };
    const shared = modeDefaults('independent', { baseBranch: 'main', identity: project.gitIdentity, projectId: ID, packageVersion: '0.1.0' });
    mkdirSync(join(repo, '.minions'), { recursive: true });
    writeFileSync(join(repo, '.minions', 'config.json'), JSON.stringify({ ...shared, container: { ...OLD_CONTAINER, cpus: 2 } }));
    mkdirSync(projectPaths(ID).dir, { recursive: true });
    writeFileSync(projectPaths(ID).configLocalJson, JSON.stringify({ container: { cpus: 3 } }));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { config, provenance } = await loadEffectiveConfig(project);
    await loadEffectiveConfig(project);
    expect(config).not.toHaveProperty('container');
    expect(Object.keys(provenance).filter((k) => k.startsWith('container'))).toEqual([]);
    const warnings = stderr.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('`container`'));
    expect(warnings).toEqual([`warning: ${CONTAINER_SECTION_WARNING}\n`]);
  });

  it('project.json drops imageTag and container on read', async () => {
    const { loadProjectJson } = await import('../../src/host/project.js');
    mkdirSync(projectPaths(ID).dir, { recursive: true });
    writeFileSync(projectPaths(ID).projectJson, JSON.stringify({
      version: 1, projectId: ID, repoPath: '/r', gitCommonDir: '/r/.git', visibility: 'private', mode: 'supervised',
      imageTag: 'minions-runtime:0.1.0', baseBranch: 'main', remoteUrl: null, gitIdentity: { name: 'Ada', email: 'ada@example.com' },
      container: { cpus: 4, memoryMiB: 6144, pidsLimit: 512, publishPorts: [], network: 'outbound-internet' }, runtime: 'host',
    }));
    const p = await loadProjectJson(ID);
    expect(p).not.toHaveProperty('imageTag');
    expect(p).not.toHaveProperty('container');
    expect(p).toMatchObject({ projectId: ID, runtime: 'host' });
  });
});

describe('git.identity is a restart setting (H4)', () => {
  it('classifies as restart and applies on the coordinator restart', () => {
    expect(classifyKey('git.identity')?.class).toBe('restart');
    expect(classifyKey('git.identity.email')?.class).toBe('restart');
    expect(appliesOn('git.identity')).toEqual({ appliesOn: 'coordinator-restart', hostOwned: false });
  });

  const project = { projectId: ID } as ProjectJson;
  const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
  const fakeRuntime = (setup: RunResult) => {
    const calls: string[][] = [];
    const runtime: SettingsRuntime = {
      running: async () => true,
      exec: async (_p, args) => {
        calls.push(args);
        return args[1] === 'workspace' ? setup : ok(JSON.stringify({ ok: true, data: { action: 'restarted', reason: 'recover' } }));
      },
    };
    return { runtime, calls };
  };

  it('settings restart runs the workspace setup step before the coordinator restart', async () => {
    const f = fakeRuntime(ok('{"ok":true}'));
    expect(await restartCoordinator(project, f.runtime)).toMatchObject({ action: 'restarted' });
    expect(f.calls).toEqual([
      ['minions', 'workspace', 'setup', '--json'],
      ['minions', 'coordinator', 'restart', '--recover', '--json'],
    ]);
  });

  it('a failed workspace setup stops before the coordinator restart', async () => {
    const f = fakeRuntime({ code: 1, stdout: JSON.stringify({ ok: false, error: { message: 'git config failed' } }), stderr: '' });
    expect(await restartCoordinator(project, f.runtime)).toEqual({ action: 'failed', detail: 'workspace setup failed: git config failed' });
    expect(f.calls).toEqual([['minions', 'workspace', 'setup', '--json']]);
  });
});
