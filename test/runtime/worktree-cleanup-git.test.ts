// Worktree cleanup on real git: ignored files do not keep a worktree, untracked ones do, a locked one is refused by git.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ensureBranchWorktree } from '../../src/runtime/worktree.js';
import { cleanWorktreesStep, keptWorktrees } from '../../src/runtime/worktree-cleanup.js';
import { commitFile, gitSync, makeDefaultEnv } from './fixtures.js';

it('removes a merged worktree with ignored node_modules; keeps an untracked file and a locked worktree', async () => {
  const env = makeDefaultEnv();
  const { repo } = env.layout;
  commitFile(repo, '.gitignore', 'node_modules/\n');
  const paths: string[] = [];
  for (const n of [1, 2, 3]) {
    env.backlog.add({ id: `task-${n}`, status: 'done' });
    const wt = await ensureBranchWorktree(env.layout, `task-${n}-x`, { branch: 'main', sha: gitSync(repo, 'rev-parse', 'main') });
    env.db.exec(`INSERT INTO leases (id, task_id, role, attempt, branch, worktree, config_revision, started_at, status) VALUES (?, ?, 'engineer', 1, ?, ?, 1, '2026-12-01T00:00:00Z', 'completed')`, `lease-${n}`, `task-${n}`, wt.branch, wt.worktree);
    mkdirSync(join(wt.worktree, 'node_modules', 'a'), { recursive: true });
    writeFileSync(join(wt.worktree, 'node_modules', 'a', 'index.js'), '1');
    paths.push(wt.worktree);
  }
  writeFileSync(join(paths[1]!, 'notes.md'), 'x');
  gitSync(repo, 'worktree', 'lock', paths[2]!);
  const tasks = await env.backlog.listTasks();
  for (let i = 0; i < 3; i++) await cleanWorktreesStep({ db: env.db, layout: env.layout, baseBranch: 'main', tasks, busy: new Set(), now: new Date(), log: () => undefined });
  expect(paths.map((p) => existsSync(p))).toEqual([false, true, true]);
  expect(keptWorktrees(env.db).map((k) => k.reason)).toEqual(['uncommitted or untracked files', expect.stringContaining('git worktree remove failed')]);
  expect(existsSync(join(paths[2]!, 'node_modules', 'a', 'index.js'))).toBe(true);
  expect(gitSync(repo, 'branch', '--list', 'agent/task-1-x')).toBe('');
});
