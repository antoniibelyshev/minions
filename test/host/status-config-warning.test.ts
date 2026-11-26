// `minions status` on the host (task-199 c): it delegates to the running team, which reads the config snapshot of its
// last start, so it warns (stderr) when the project config fails the strict loader that doctor and settings use.
// Temp MINIONS_HOME; no Docker, no runtime.
import { readFileSync, writeFileSync } from 'node:fs';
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

const { loadEffectiveConfig, loadProjectJson, projectConfigPath } = await import('../../src/host/project.js');
const { invalidConfigWarning } = await import('../../src/host/delegate.js');
const { initFromTemplate, withHome } = await import('./fixtures.js');

let env: ReturnType<typeof withHome>;
beforeEach(() => { env = withHome(); });
afterEach(() => env.cleanup());

describe('status: invalid project config warning', () => {
  it('is null for a valid config, and names the unknown key the strict loader rejects', async () => {
    const { repo, projectId } = await initFromTemplate(env.root);
    expect(await invalidConfigWarning(repo)).toBeNull();
    const project = await loadProjectJson(projectId);
    const file = projectConfigPath(project);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), noSuchKey: 1 }, null, 2));
    await expect(loadEffectiveConfig(project)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    const w = await invalidConfigWarning(repo);
    expect(w).toMatch(/^warning: Invalid configuration/);
    expect(w).toContain('noSuchKey: unknown field');
  });

  it('is null outside a registered project (the delegated command reports that)', async () => {
    expect(await invalidConfigWarning(env.root)).toBeNull();
  });
});
