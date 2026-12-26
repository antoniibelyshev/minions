// The footprint section of `minions doctor`: files and bytes of each project's folders, and the leftovers nobody uses
// any more, each with its removal command. Read-only: nothing here deletes or changes a file.
import { existsSync, type Dirent } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { displayText } from '../core/control-chars.js';
import { hostRoot, registryPath } from '../core/paths.js';
import { readJsonIfExists } from '../core/fsutil.js';
import { sharedDepsDir } from '../runtime/paths.js';
import { RegistrySchema, type Registry } from './registry.js';
import { shellQuote } from './setup.js';

export interface Usage {
  files: number;
  /** Sum of the file sizes (not disk blocks). */
  bytes: number;
  /** False: the time cap ended the count, so the folder holds more than `files`. */
  complete: boolean;
  /** Folders and files that could not be read; they are not in the numbers. */
  unreadable: number;
}
export interface FootprintItem extends Usage {
  kind: 'gate' | 'gate-cache' | 'worktrees' | 'state'; path: string;
  /** Of a gate: the folders in its home (`.rustup`, `.npm`, ...), included in the gate's own numbers. */
  parts?: FootprintItem[];
}
export interface Leftover extends Usage {
  kind: 'retired-workspace' | 'unregistered-project' | 'stale-cache'; projectId: string; path: string;
  /** Shell command that removes it. Doctor only prints it. */
  remove: string;
}
export interface Footprint {
  projects: { projectId: string; repoPath: string; items: FootprintItem[] }[];
  leftovers: Leftover[];
  /** Applies to every leftover; null without leftovers. */
  warning: string | null;
  problems: string[];
}
export interface FootprintOptions {
  /** Only this project, without the folders of unregistered ones (doctor inside a repository). */
  projectId?: string;
  capMs?: number;
  now?: number;
  list?: (dir: string) => Promise<Dirent[]>;
}

export const LEFTOVER_WARNING = 'Check a folder before you remove it: files that git ignores (such as .env, local data) and uncommitted work there may be the only copy. The folder of an unregistered project also holds its backlog and notes.';
/**
 * A cache in which no file was written or added for this long is stale. One that is only read may still be in use: a
 * recent access time keeps it off the list, but macOS does not update that time on every read.
 */
export const STALE_CACHE_DAYS = 30;
const CAP_MS = 5000;

const errorCode = (e: unknown) => (e as NodeJS.ErrnoException).code;
const gone = (e: unknown) => errorCode(e) === 'ENOENT' || errorCode(e) === 'ENOTDIR';

type Tally = Usage & { newest: number };

/**
 * Counts what is under `root`, without following symlinks or entering `skip`; null: no such folder (or a symlink).
 * The cap also ends the wait for a file system that does not answer.
 */
async function measure(root: string, skip: ReadonlySet<string>, o: FootprintOptions): Promise<Tally | null> {
  const t: Tally = { files: 0, bytes: 0, complete: true, unreadable: 0, newest: 0 };
  const queue = [root];
  let stopped = false;
  const visit = async (dir: string): Promise<void> => {
    const entries = await (o.list ?? listDir)(dir).catch((e: unknown) => { if (!gone(e) && !stopped) t.unreadable++; return []; });
    for (let i = 0; i < entries.length && !stopped; i += 64) {
      await Promise.all(entries.slice(i, i + 64).map(async (e) => {
        const path = join(dir, e.name);
        if (e.isDirectory()) { if (!skip.has(path)) queue.push(path); return; }
        try {
          const st = await lstat(path);
          if (stopped) return;
          t.files++; t.bytes += st.size; t.newest = Math.max(t.newest, st.mtimeMs, st.ctimeMs, st.atimeMs);
        } catch (err) { if (!gone(err) && !stopped) t.unreadable++; }
      }));
    }
  };
  const walk = async (): Promise<boolean> => {
    // A symlink anywhere below the project folder would lead the count, and the removal command, somewhere else.
    try { if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) return false; } catch (e) {
      if (gone(e)) return false;
      t.unreadable++;
      return true;
    }
    while (queue.length && !stopped) await Promise.all(queue.splice(-16).map(visit));
    return true;
  };
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<true>((r) => { timer = setTimeout(() => { stopped = true; t.complete = false; r(true); }, o.capMs ?? CAP_MS); });
  try { return await Promise.race([walk(), cap]) ? { ...t } : null; } finally { clearTimeout(timer); }
}

const listDir = (dir: string) => readdir(dir, { withFileTypes: true });
const usage = ({ files, bytes, complete, unreadable }: Usage): Usage => ({ files, bytes, complete, unreadable });
const sum = (list: Usage[]): Usage => list.reduce((a, b) => ({
  files: a.files + b.files, bytes: a.bytes + b.bytes, complete: a.complete && b.complete, unreadable: a.unreadable + b.unreadable,
}), { files: 0, bytes: 0, complete: true, unreadable: 0 });

/** The real folders directly in `dir`; none when it is missing, unreadable or reached through a symlink. */
async function subdirs(dir: string): Promise<string[]> {
  if (await realpath(dir).catch(() => null) !== dir) return [];
  return (await listDir(dir).catch(() => [])).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)).sort();
}

export async function collectFootprint(o: FootprintOptions = {}): Promise<Footprint> {
  const out: Footprint = { projects: [], leftovers: [], warning: null, problems: [] };
  const root = join(resolve(hostRoot()), 'projects');
  let registry: Registry | undefined;
  try {
    registry = await readJsonIfExists(registryPath(), RegistrySchema);
    // Without the registry every project would look left behind.
    if (!registry && (await subdirs(await realpath(root).catch(() => root))).length) out.problems.push(`${registryPath()} is missing, so doctor cannot tell which folders in ${root} are leftovers`);
  } catch { out.problems.push(`${registryPath()} cannot be read, so doctor cannot tell which folders in ${root} are leftovers`); }
  if (!registry) return out;

  // The owner's checkouts are never counted, and no removal command covers one.
  const repos = await Promise.all(Object.values(registry.projects).map((e) => realpath(e.repoPath).catch(() => e.repoPath)));
  const skip = new Set(repos);
  const leftover = (kind: Leftover['kind'], projectId: string, path: string, u: Usage) => {
    if (repos.some((r) => `${r}/`.startsWith(`${path}/`))) return;
    // The shared node_modules copies are read-only (src/runtime/shared-deps.ts): `rm -rf` alone fails on them.
    const deps = sharedDepsDir(path);
    const unlock = kind === 'unregistered-project' && existsSync(deps) ? `chmod -R u+w ${shellQuote(deps)} && ` : '';
    out.leftovers.push({ kind, projectId, path, ...usage(u), remove: `${unlock}rm -rf -- ${shellQuote(path)}` });
  };

  for (const [projectId, entry] of Object.entries(registry.projects)) {
    if (o.projectId && projectId !== o.projectId) continue;
    const items: FootprintItem[] = [];
    out.projects.push({ projectId, repoPath: entry.repoPath, items });
    const dir = await realpath(join(root, projectId)).catch(() => null);
    if (!dir) continue;
    const state = join(dir, 'host', 'state');
    /** Measured on their own, so left out of the walk of the rest of the state. */
    const apart = new Set(skip);
    for (const name of ['verify', 'integration']) {
      const path = join(state, 'run', name);
      apart.add(path);
      const homes = await subdirs(join(path, 'home'));
      const rest = await measure(path, new Set([...skip, ...homes]), o);
      if (!rest) continue;
      const parts: FootprintItem[] = [];
      for (const h of homes) { const u = await measure(h, skip, o); if (u) parts.push({ kind: 'gate-cache', path: h, ...usage(u) }); }
      items.push({ kind: 'gate', path, ...sum([rest, ...parts]), parts });
    }
    const worktrees = join(dir, 'host', 'workspace', 'worktrees');
    const w = await measure(worktrees, skip, o);
    if (w) items.push({ kind: 'worktrees', path: worktrees, ...usage(w) });

    const caches: Usage[] = [];
    for (const path of await subdirs(join(state, 'cache'))) {
      // The running workers' temporary files, and deliverables the dispatcher removes itself.
      if (path === join(state, 'cache', 'tmp') || path === join(state, 'cache', 'artifacts')) continue;
      const u = await measure(path, skip, o);
      if (!u) continue;
      apart.add(path);
      caches.push(u);
      const stale = u.complete && !u.unreadable && u.files > 0 && (o.now ?? Date.now()) - u.newest > STALE_CACHE_DAYS * 86_400_000;
      // Agents name these folders: a name the terminal would show differently gets no command to copy.
      if (stale && displayText(path) === path) leftover('stale-cache', projectId, path, u);
    }
    const s = await measure(state, apart, o);
    if (s) items.push({ kind: 'state', path: state, ...sum([s, ...caches]) });

    const retired = join(dir, 'host', 'retired-workspace');
    const r = await measure(retired, skip, o);
    if (r) leftover('retired-workspace', projectId, retired, r);
  }

  if (!o.projectId) {
    await listDir(root).catch((e: unknown) => { if (!gone(e)) out.problems.push(`${root} cannot be read, so leftovers there are not listed`); });
    for (const path of await subdirs(await realpath(root).catch(() => root))) {
      const id = path.slice(path.lastIndexOf('/') + 1);
      if (Object.hasOwn(registry.projects, id) || !z.uuid().safeParse(id).success) continue; // not a project folder
      const u = await measure(path, skip, o);
      if (u) leftover('unregistered-project', id, path, u);
    }
  }
  if (out.leftovers.length) out.warning = LEFTOVER_WARNING;
  return out;
}

export function formatBytes(n: number): string {
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 999.5 && i < units.length - 1) { n /= 1000; i++; }
  return `${i && n < 9.95 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

function usageText(u: Usage): string {
  if (!u.files && u.unreadable) return 'unreadable';
  const files = `${u.files.toLocaleString('en-US')} file${u.files === 1 ? '' : 's'}`;
  return `${u.complete ? `${files}, ${formatBytes(u.bytes)}` : `more than ${files}, ${formatBytes(u.bytes)}, still counting when the time limit ended it`}${u.unreadable ? ` (${u.unreadable} unreadable)` : ''}`;
}

export function formatFootprint(f: Footprint): string {
  const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
  const label = (i: FootprintItem) => i.kind === 'gate' ? `gate home run/${base(i.path)}` : i.kind === 'worktrees' ? 'task worktrees' : i.kind === 'state' ? 'state without the gate homes' : base(i.path);
  const L = ['Footprint:'];
  for (const p of f.projects) {
    L.push(`  ${displayText(base(p.repoPath))} (${p.projectId})${p.items.length ? '' : ': no runtime folders'}`);
    for (const i of p.items) {
      L.push(`    ${label(i)}: ${usageText(i)}`);
      for (const c of i.parts ?? []) L.push(`      ${displayText(label(c))}: ${usageText(c)}`);
    }
  }
  for (const p of f.problems) L.push(`  [warn] ${p}`);
  if (!f.leftovers.length) { if (!f.problems.length) L.push('  No leftovers found.'); return L.join('\n'); }
  const names = { 'retired-workspace': 'retired workspace', 'unregistered-project': 'folder of an unregistered project', 'stale-cache': `cache with nothing written for ${STALE_CACHE_DAYS} days, may still be in use` };
  L.push('', 'Leftovers (doctor deletes nothing):', `  ${f.warning}`);
  for (const l of f.leftovers) L.push(`  ${names[l.kind]} (${l.projectId}): ${usageText(l)}`, `    ${l.remove}`);
  return L.join('\n');
}
