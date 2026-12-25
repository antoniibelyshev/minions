import { dirname, resolve as resolvePath } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { ensureDir, exists } from '../core/fsutil.js';
import { openDb } from './db.js';
import type { RuntimePaths } from './paths.js';
import { BRANCH_PREFIX, git, workspaceLayout, type WorkspaceLayout } from './worktree.js';

/** Writes a bundle containing the base branch and every agent/* branch. */
export async function exportWorkspace(outPath: string, opts: { base: string; layout?: WorkspaceLayout }): Promise<{ path: string; refs: string[] }> {
  const layout = opts.layout ?? workspaceLayout();
  const repo = layout.repo;
  if (!(await exists(repo))) throw new MinionsError('PRECONDITION', `No workspace repository at ${repo}.`, 'Run `minions start` on the host first.');
  const refs = (await git(repo, ['for-each-ref', '--format=%(refname)', `refs/heads/${BRANCH_PREFIX}`])).stdout.split('\n').filter(Boolean);
  const baseRef = `refs/heads/${opts.base}`;
  const hasBase = (await git(repo, ['rev-parse', '--verify', '--quiet', baseRef], true)).code === 0;
  if (hasBase) refs.unshift(baseRef);
  if (!refs.length) throw new MinionsError('PRECONDITION', 'Nothing to export: no base branch and no agent/* branches.');
  const path = resolvePath(outPath);
  await ensureDir(dirname(path));
  await git(repo, ['bundle', 'create', path, ...refs]);
  return { path, refs };
}

/** A delivered or landed task and its agent branch, for exportRepo (src/host/transfer.ts). */
export interface TaskBranch { taskId: string; branch: string; status: 'delivered' | 'done' }

/**
 * The delivered/done tasks whose agent branch is among the exported refs: each task's latest lease branch (DB) and its
 * backlog status. `statusOf` returning null (unknown task) skips it.
 */
export async function deliveredTaskBranches(leases: readonly { task_id: string; branch: string | null; started_at: string }[], exported: readonly string[], statusOf: (taskId: string) => Promise<string | null>): Promise<TaskBranch[]> {
  const latest = new Map<string, string>();
  for (const l of [...leases].sort((a, b) => a.started_at.localeCompare(b.started_at))) if (l.branch) latest.set(l.task_id, l.branch);
  const out: TaskBranch[] = [];
  for (const [taskId, branch] of latest) {
    if (!exported.includes(`refs/heads/${branch}`)) continue;
    const status = await statusOf(taskId).catch(() => null);
    if (status === 'delivered' || status === 'done') out.push({ taskId, branch, status });
  }
  return out.sort((a, b) => a.taskId.localeCompare(b.taskId, undefined, { numeric: true }));
}

/** Idempotent: creates the /state layout, the runtime DB and the Backlog.md config. */
export async function setupState(paths: RuntimePaths, writeBacklogConfig: (root: string) => Promise<{ path: string; changed: boolean }>): Promise<{ state: string; dirs: string[]; db: string; schemaVersion: number; backlogConfig: { path: string; changed: boolean } }> {
  const dirs = [paths.state, paths.backlog, paths.notes, paths.briefs, paths.results, paths.import, paths.exports, paths.logs];
  for (const d of dirs) await ensureDir(d);
  const db = openDb(paths.db);
  let schemaVersion: number;
  try { schemaVersion = Number(db.getMeta('schema_version')); } finally { db.close(); }
  const backlogConfig = await writeBacklogConfig(paths.backlog);
  return { state: paths.state, dirs, db: paths.db, schemaVersion, backlogConfig };
}
