import { ensureDir } from '../core/fsutil.js';
import { openDb } from './db.js';
import type { RuntimePaths } from './paths.js';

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
