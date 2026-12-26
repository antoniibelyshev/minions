// Per-task artifacts dirs `<artifacts>/<taskId>/`: where a worker leaves a deliverable that is not a commit (a patch for
// another repository, a report). Unlike the lease's scratch dir and worktree, it outlives the lease.
//
// Architecture decision: a finished task's dir is removed ARTIFACTS_KEEP_MS after the task's last recorded activity,
// not at once: a task can land seconds after its review, before the coordinator has handed the files to the owner.
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Task } from '../backlog/types.js';
import type { RuntimeDb } from './db.js';

/** How long the artifacts of a done or cancelled task stay after its last event. */
export const ARTIFACTS_KEEP_MS = 7 * 24 * 3_600_000;

interface ArtifactPaths { artifacts?: string | undefined }

/** The task's artifacts dir, or null when none is configured or the id is not a plain file name. */
export const artifactsDirOf = (p: ArtifactPaths, taskId: string): string | null =>
  (p.artifacts && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(taskId) ? join(p.artifacts, taskId) : null);

/** A real directory; workers can write here, so a symlink is never followed. */
const isDir = (path: string) => lstat(path).then((s) => s.isDirectory(), () => false);

/** Creates the task's artifacts dir (0700). Best-effort: null when unconfigured or not creatable. */
export async function ensureArtifactsDir(p: ArtifactPaths, taskId: string): Promise<string | null> {
  const dir = artifactsDirOf(p, taskId);
  if (!dir) return null;
  try {
    await mkdir(p.artifacts!, { recursive: true, mode: 0o700 });
    if (!await isDir(p.artifacts!)) return null;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return await isDir(dir) ? dir : null;
  } catch { return null; }
}

/** The files and folders at the top of the task's artifacts dir (absolute paths, sorted; symlinks left out). */
export async function listArtifacts(p: ArtifactPaths, taskId: string): Promise<string[]> {
  const dir = artifactsDirOf(p, taskId);
  if (!dir || !await isDir(p.artifacts!) || !await isDir(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile() || e.isDirectory()).map((e) => join(dir, e.name)).sort();
}

/** Removes the artifacts dirs of tasks that ended (done, cancelled) ARTIFACTS_KEEP_MS ago; returns their task ids. */
export async function cleanArtifacts(db: RuntimeDb, p: ArtifactPaths, tasks: readonly Task[], now: Date): Promise<string[]> {
  if (!p.artifacts || !await isDir(p.artifacts)) return [];
  const ended = new Set(tasks.filter((t) => t.status === 'done' || t.status === 'cancelled').map((t) => t.id));
  const removed: string[] = [];
  for (const id of await readdir(p.artifacts)) {
    if (!ended.has(id) || db.activeLeases().some((l) => l.task_id === id)) continue;
    const last = db.get<{ at: string | null }>('SELECT MAX(at) AS at FROM events WHERE task_id = ?', id)?.at;
    if (last && now.getTime() - Date.parse(last) < ARTIFACTS_KEEP_MS) continue;
    await rm(join(p.artifacts, id), { recursive: true, force: true });
    removed.push(id);
  }
  return removed;
}
