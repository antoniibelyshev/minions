// host-only-runtime.md H2/H3: a project.json without runtime (or "docker") is a project of the removed Docker runtime.
// Every command that needs the runtime refuses it with INCOMPATIBLE_RUNTIME and the migration steps.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeJson } from '../../src/core/fsutil.js';
import { projectPaths, volumeNames } from '../../src/core/paths.js';
import { DOCKER_RUNTIME_REFUSED, LAST_DOCKER_VERSION, loadHostProject, requireHostProject, runtimeOf, type ProjectJson } from '../../src/host/project.js';
import { withHome } from './fixtures.js';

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
