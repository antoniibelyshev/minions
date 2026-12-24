// `minions uninstall`: removes only manifest files unchanged since generation; keeps the host runtime data
// (<project>/host: workspace clone, backlog, runtime DB) unless --delete-data is confirmed. A project of the removed
// Docker runtime is not stopped; its data volume names are printed (host-only-runtime.md H3).
import { readdir, readFile, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { sha256 } from '../core/fsutil.js';
import { projectPaths, volumeNames } from '../core/paths.js';
import { clearSecrets, loadCredentialRefs } from './credentials.js';
import { removeApprovalKeys } from './approvals.js';
import type { Runner } from '../core/exec.js';
import { FLEET_FILE } from '../runtime/fleet.js';
import { loadManifest } from './install.js';
import { projectForPath, updateRegistry } from './registry.js';
import { readJsonIfExists } from '../core/fsutil.js';
import { ProjectJsonSchema } from './project.js';
import { HostRuntime, runtimeOf } from './runtime.js';

export interface UninstallOptions {
  cwd: string;
  deleteData?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  confirm?: (question: string) => Promise<boolean>;
  runner?: Runner;
}
export interface UninstallResult {
  projectId: string;
  dryRun: boolean;
  removed: string[];
  kept: { path: string; reason: string }[];
  /** Docker volumes of a project of the removed Docker runtime (never deleted here; printed for `docker volume rm`). */
  volumesKept: string[];
  runtime: 'docker' | 'host';
  /** Host runtime workspace/state (<project>/host): kept unless --delete-data. */
  hostData: { path: string; deleted: boolean } | null;
}

async function pruneEmptyDirs(start: string, stop: string): Promise<void> {
  let dir = start;
  while (dir.startsWith(stop) && dir !== stop) {
    try { if ((await readdir(dir)).length) return; await rmdir(dir); } catch { return; }
    dir = dirname(dir);
  }
}

export async function runUninstall(opts: UninstallOptions): Promise<UninstallResult> {
  const { projectId, entry } = await projectForPath(opts.cwd);
  const paths = projectPaths(projectId);
  const manifest = await loadManifest(projectId);
  const removed: string[] = [];
  const kept: UninstallResult['kept'] = [];
  const project = await readJsonIfExists(paths.projectJson, ProjectJsonSchema).catch(() => undefined);
  const runtime = project ? runtimeOf(project) : 'docker';
  const vols = runtime === 'docker' ? Object.values(volumeNames(projectId)) : [];
  const hostDir = paths.hostDir;
  const hasHostData = await stat(hostDir).then(() => true, () => false);

  if (opts.deleteData && !opts.yes && !opts.dryRun) {
    const what = `Delete ALL host runtime data (${hostDir}: workspace clone with agent branches, backlog, runtime DB)? (y/n)`;
    const ok = opts.confirm ? await opts.confirm(what) : false;
    if (!ok) throw new MinionsError('PRECONDITION', 'Data deletion not confirmed; nothing was changed.', 'Pass --yes to confirm non-interactively.');
  }

  const files = manifest?.files ?? [];
  const toRemove: string[] = [];
  for (const f of files) {
    let cur: string | undefined;
    try { cur = sha256(await readFile(f.path)); } catch { continue; }
    if (cur === f.sha256) toRemove.push(f.path);
    else kept.push({ path: f.path, reason: 'modified since generation' });
  }

  // Credentials are preserved by default (spec: uninstall keeps credentials).
  const refs = await loadCredentialRefs(projectId).catch(() => undefined);
  if (refs?.telegram) kept.push({ path: refs.telegram.ref, reason: 'Telegram bot token kept; run `minions auth telegram --remove` before uninstalling to delete it (or revoke it in BotFather)' });

  let hostDeleted = false;
  if (!opts.dryRun) {
    if (project && runtime === 'host') await new HostRuntime(project, opts.runner).down().catch(() => false);
    if (opts.deleteData && hasHostData) { await rm(hostDir, { recursive: true, force: true }); hostDeleted = true; }
    else if (hasHostData) await rm(join(hostDir, 'bin'), { recursive: true, force: true }); // shims are generated; data stays
    await rm(join(paths.runtimeDir, FLEET_FILE), { force: true }); // host service snapshot, not in the manifest; first, so its dir can be pruned
    for (const p of toRemove) { await rm(p, { force: true }); removed.push(p); await pruneEmptyDirs(dirname(p), p.startsWith(paths.dir) ? paths.dir : entry.repoPath); }
    await rm(paths.manifestJson, { force: true });
    await rm(paths.journalJson, { force: true });
    // The runtime is stopped: drop the materialized token copies, the host-provisioned
    // Claude key copy (its original source is untouched), the mount dir, and the non-secret refresh state.
    await clearSecrets(projectId);
    await removeApprovalKeys(projectId); // host-held approval signing key and its public half
    await rm(paths.secretsDir, { recursive: true, force: true });
    await rm(paths.authStateJson, { force: true });
    await rm(paths.logsDir, { recursive: true, force: true });
    await rm(join(paths.dir, 'assistant-plugin'), { recursive: true, force: true }); // left by the removed setup assistant
    await pruneEmptyDirs(paths.dir, dirname(paths.dir));
    await updateRegistry((reg) => {
      if (!reg.projects[projectId]) return undefined;
      delete reg.projects[projectId];
      return reg;
    });
  } else {
    removed.push(...toRemove);
  }
  if (hasHostData && !opts.deleteData) kept.push({ path: hostDir, reason: 'host runtime workspace and state kept; `minions uninstall --delete-data` deletes them' });
  return {
    projectId, dryRun: !!opts.dryRun, removed, kept, volumesKept: vols,
    runtime, hostData: hasHostData ? { path: hostDir, deleted: hostDeleted } : null,
  };
}

export function formatUninstall(r: UninstallResult): string {
  const L = [`${r.dryRun ? 'Would remove' : 'Removed'} ${r.removed.length} generated file(s) for project ${r.projectId}.`];
  for (const k of r.kept) L.push(`  kept ${k.path} (${k.reason})`);
  if (r.hostData) L.push(r.hostData.deleted ? `Deleted host runtime data ${r.hostData.path}.` : `Host runtime data kept: ${r.hostData.path}.`);
  if (r.volumesKept.length) L.push(`Data volumes kept: ${r.volumesKept.join(', ')}.`, `  To delete them later: docker volume rm ${r.volumesKept.join(' ')}`);
  return L.join('\n');
}
