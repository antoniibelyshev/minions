// realOps: one project.json read per project per pass (QA task-191 #6), reloaded by the next pass.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ files: new Map<string, { repoPath: string; runtime?: 'host' }>(), loads: [] as string[] }));
vi.mock('../../src/host/registry.js', async (orig) => ({
  ...(await orig<typeof import('../../src/host/registry.js')>()),
  loadRegistry: async () => ({ version: 1, projects: Object.fromEntries([...h.files.keys()].map((id) => [id, { gitCommonDir: '/g', repoPath: '/r', visibility: 'shared' }])) }),
}));
vi.mock('../../src/host/project.js', async (orig) => ({
  ...(await orig<typeof import('../../src/host/project.js')>()),
  // Docker runtime (no `runtime`): runtimeHandle is null without touching the filesystem.
  loadProjectJson: async (id: string) => { h.loads.push(id); return { projectId: id, baseBranch: 'main', visibility: 'shared', ...h.files.get(id)! }; },
  loadEffectiveConfig: async () => ({ config: { publish: { mode: 'pr' } }, sources: {} }),
}));

const { applyFromTerminal, realOps } = await import('../../src/host/publisher.js');
const { LAST_CLONE_COMMIT, loadProjectJson } = await import('../../src/host/project.js');

beforeEach(() => { h.files.clear(); h.loads.length = 0; });

describe('realOps project.json loading', () => {
  it('loads each project.json once per pass and reuses it in requests/prepare/mode', async () => {
    h.files.set('p1', { repoPath: '/repos/one' });
    h.files.set('p2', { repoPath: '/repos/two' });
    const ops = realOps();
    const projects = await ops.projects();
    expect(projects.map((p) => p.repoPath)).toEqual(['/repos/one', '/repos/two']);
    for (const p of projects) {
      expect(await ops.requests(p)).toBeNull();
      expect((await ops.prepare(p, null)).plan).toBeNull();
      expect(await ops.mode(p)).toBe('pr');
    }
    expect(h.loads).toEqual(['p1', 'p2']);
  });

  it('reloads project.json on the next pass', async () => {
    h.files.set('p1', { repoPath: '/repos/old' });
    const ops = realOps();
    const [first] = await ops.projects();
    expect(first!.project?.repoPath).toBe('/repos/old');
    h.files.set('p1', { repoPath: '/repos/new' });
    const [second] = await ops.projects();
    expect(second!.repoPath).toBe('/repos/new');
    expect(second!.project?.repoPath).toBe('/repos/new');
    expect(h.loads).toEqual(['p1', 'p1']);
  });

  it('still loads project.json for a project built without one', async () => {
    h.files.set('p1', { repoPath: '/repos/one' });
    await realOps().mode({ projectId: 'p1', name: 'one', repoPath: '/repos/one', baseBranch: 'main' });
    expect(h.loads).toEqual(['p1']);
  });
});

describe('a leftover project without the checkout layout', () => {
  it('is not published: the refusal names the move and the last version able to do it, in chat and in the terminal', async () => {
    h.files.set('p1', { repoPath: '/repos/one', runtime: 'host' });
    const ops = realOps();
    const [p] = await ops.projects();
    const r = await ops.prepare(p!, 'a'.repeat(40));
    expect(r.plan).toBeNull();
    expect(LAST_CLONE_COMMIT).toMatch(/^[0-9a-f]{40}$/);
    expect(r.error).toContain('`minions upgrade --server`');
    expect(r.error).toContain(`The last minions version able to do that is github:antoniibelyshev/minions#${LAST_CLONE_COMMIT}`);

    const marked: string[] = [];
    const request = { id: 'cr_1', kind: 'publish', status: 'proposed', reason: null, payload: { sha: 'a'.repeat(40), base: 'main', tasks: [] } };
    await expect(applyFromTerminal(await loadProjectJson('p1'), 'cr_1', {
      confirm: async () => true, ops: { ...ops, requests: async () => [request as never], mark: async (_p, _id, status) => { marked.push(status); } },
    })).rejects.toMatchObject({ code: 'PRECONDITION', message: expect.stringContaining(LAST_CLONE_COMMIT) });
    expect(marked).toEqual([]);
  });
});
