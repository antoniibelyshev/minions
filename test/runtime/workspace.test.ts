import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportWorkspace, setupState } from '../../src/runtime/workspace.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { workspaceLayout } from '../../src/runtime/worktree.js';
import { commitFile, gitSync, initRepo, tmp } from './fixtures.js';

describe('workspace export', () => {
  it('writes the base branch and the agent branches, and changes no branch of the repository that fetches them', async () => {
    const root = tmp();
    const host = join(root, 'host');
    mkdirSync(host);
    const hostHead = initRepo(host, 'trunk');
    const layout = workspaceLayout(join(root, 'workspace'));
    gitSync(root, 'clone', '-q', host, layout.repo);
    gitSync(layout.repo, 'checkout', '-q', '-b', 'agent/task-1-x');
    const agentHead = commitFile(layout.repo, 'feature.txt', 'feature');

    const out = join(root, 'exports', 'out.bundle');
    const ex = await exportWorkspace(out, { base: 'trunk', layout });
    expect(ex.refs).toEqual(['refs/heads/trunk', 'refs/heads/agent/task-1-x']);
    gitSync(host, 'fetch', '-q', out, '+refs/heads/*:refs/remotes/minions/*');
    expect(gitSync(host, 'rev-parse', 'refs/remotes/minions/agent/task-1-x')).toBe(agentHead);
    expect(gitSync(host, 'rev-parse', 'refs/heads/trunk')).toBe(hostHead);
  });

  it('setup creates the state layout idempotently', async () => {
    const paths = runtimePaths({ MINIONS_STATE_DIR: join(tmp(), 'state') });
    const calls: string[] = [];
    const write = async (r: string) => { calls.push(r); return { path: join(r, 'backlog', 'config.yml'), changed: calls.length === 1 }; };
    const a = await setupState(paths, write);
    const b = await setupState(paths, write);
    for (const d of [paths.backlog, paths.notes, paths.import, paths.exports]) expect(existsSync(d)).toBe(true);
    expect(existsSync(paths.db)).toBe(true);
    expect(a.backlogConfig.changed).toBe(true);
    expect(b.backlogConfig.changed).toBe(false);
    expect(calls).toEqual([paths.backlog, paths.backlog]);
  });
});
