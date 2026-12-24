// Automatic removal of worktrees no task needs any more (docs/design/autonomy.md Decision 28). The dispatcher runs one
// step per pass, in the background; each step checks at most one directory of `worktrees/` or `review/`, so a backlog
// of leftovers is worked off slowly and never holds up the dispatcher.
//
// Architecture decisions:
// - One mechanism for both triggers: a directory is due when its task's status changed since the last check (a landing,
//   seen by the next pass), when it was never checked (older leftovers), or when the last check is RECHECK_MS old.
// - Removed only when every condition holds: a lease names it (minions created it) and git has it registered on the
//   expected branch (a review one detached); no lease, job or worker uses it and its task is over; nothing is
//   uncommitted or untracked; its HEAD is in the base branch, or in a head recorded as landed (a squash merge).
//   `git worktree remove` runs without --force, so git checks the tree once more. The branch stays, except in a checkout
//   project: there it is the owner's repository, and the merge commit keeps the history.
// - Everything else stays. The meta row WORKTREES_META holds each directory with its size and the reason; `minions
//   status` lists them. Removals are `worktree-removed` events and dispatcher log lines.
import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Task, TaskStatus } from '../backlog/types.js';
import { displayText } from '../core/control-chars.js';
import type { RuntimeDb } from './db.js';
import { gateGit } from './git-hardening.js';
import { activeJobs } from './jobs.js';
import { teamBase, teamBaseName, teamRecord } from './team-base.js';
import { BRANCH_PREFIX, ensureGitWorktreesDir, findWorktree, git, isDirty, resolveBaseBranch, type WorkspaceLayout } from './worktree.js';

export const WORKTREES_META = 'worktree_cleanup';
/** The refs the `repo` worktree of a checkout project was last refreshed for. */
const REPO_REFS_META = 'repo_refs';
/** A kept worktree is checked again after this long (a manual landing, a cleaned tree). */
export const RECHECK_MS = 6 * 3_600_000;
/** Deleting a large node_modules is slow; a removal cut off half-way would leave a tree that looks dirty. */
const REMOVE_TIMEOUT_MS = 30 * 60_000;
/** Statuses in which no stage of the task can start: its worktree is not needed (a reopened task gets a new one). */
const OVER: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['done', 'delivered', 'cancelled', 'blocked']);
const KEPT_SHOWN = 10;

export interface KeptWorktree {
  path: string; tasks: string[]; reason: string;
  /** Its task is still open or something runs in it: nothing to decide. */
  inUse: boolean;
  bytes: number | null; checkedAt: string;
  /** The task statuses at the check: a change makes it due again. */
  seen: string;
}

export function keptWorktrees(db: Pick<RuntimeDb, 'getMeta'>): KeptWorktree[] {
  try { const v = JSON.parse(db.getMeta(WORKTREES_META) ?? '[]') as unknown; return Array.isArray(v) ? v as KeptWorktree[] : []; } catch { return []; }
}

export interface CleanupInput {
  db: RuntimeDb; layout: WorkspaceLayout; baseBranch: string; tasks: readonly Task[];
  /** `layout: "checkout"`: also refreshes `repo` and deletes landed branches. */
  checkout?: boolean;
  /** Tasks a worker process, a result being recorded or a verification still belongs to. */
  busy: ReadonlySet<string>;
  now: Date; log(line: string): void;
}

interface Dir { kind: 'worktrees' | 'review'; name: string; path: string; tasks: string[] }

/** The directories of both roots with the tasks whose leases name them (by name: the workspace may have moved). */
async function listDirs(db: RuntimeDb, layout: WorkspaceLayout): Promise<Dir[]> {
  const leases = db.all<{ task_id: string; branch: string | null; worktree: string | null }>('SELECT DISTINCT task_id, branch, worktree FROM leases');
  const out: Dir[] = [];
  for (const kind of ['worktrees', 'review'] as const) {
    const root = layout[kind];
    const entries = await readdir(root, { withFileTypes: true }).catch((): Dirent[] => []);
    for (const { name } of entries.filter((e) => !e.isFile())) {
      const mine = leases.filter((l) => l.branch === BRANCH_PREFIX + name
        || (l.worktree !== null && basename(l.worktree) === name && basename(dirname(l.worktree)) === basename(root)));
      out.push({ kind, name, path: join(root, name), tasks: [...new Set(mine.map((l) => l.task_id))].sort() });
    }
  }
  return out;
}

/** Why the worktree is in use, or null. Leases and jobs are read fresh from the DB. */
function usedBy(i: CleanupInput, d: Dir): string | null {
  const lease = i.db.activeLeases().find((l) => d.tasks.includes(l.task_id) || (l.worktree !== null && basename(l.worktree) === d.name));
  if (lease) return `leased (${lease.id}, ${lease.task_id})`;
  const job = activeJobs(i.db).find((j) => d.tasks.includes(j.task_id));
  if (job) return `job ${job.id} of ${job.task_id} is active`;
  const busy = d.tasks.find((t) => i.busy.has(t));
  if (busy) return `a run of ${busy} is still ending`;
  const open = i.tasks.find((t) => d.tasks.includes(t.id) && !OVER.has(t.status));
  return open ? `${open.id} is ${open.status}` : null;
}

/** Where `head` landed: the base (the team base of a checkout project), or a recorded landing of one of the tasks (squash merges); null: nowhere. */
async function landedIn(i: CleanupInput, head: string, tasks: string[]): Promise<string | null> {
  const repo = i.layout.repo;
  const contains = async (sha: string) => (await gateGit(repo, ['merge-base', '--is-ancestor', head, sha], true)).code === 0;
  if (i.checkout) {
    const tb = await teamBase(repo, { ...teamRecord(i.db), branch: i.baseBranch });
    if (tb.base && await contains(tb.base)) return `in ${teamBaseName(tb, i.baseBranch)}`;
  } else if (await contains((await resolveBaseBranch(repo, i.baseBranch)).sha)) return `in ${i.baseBranch}`;
  for (const t of tasks) {
    // `merge` evidence: pull requests merged by the removed GitHub delivery. Its `published` rows only mean "pushed".
    const recorded = i.db.all<{ sha: string }>(`SELECT head_sha AS sha FROM integrations WHERE task_id = ? AND phase = 'landed'
      UNION SELECT head_sha FROM evidence WHERE task_id = ? AND kind = 'merge' AND outcome = 'merged'`, t, t);
    for (const { sha } of recorded) if (await contains(sha)) return `recorded as landed with ${t}`;
  }
  return null;
}

/** Removes the worktree when every condition holds (null), else the reason it stays. */
async function removeOrReason(i: CleanupInput, d: Dir): Promise<string | null> {
  const { repo } = i.layout;
  const entry = await findWorktree(repo, d.path);
  if (!entry) return 'not a registered git worktree';
  if (!d.tasks.length) return 'not created by minions (no lease names it)';
  if (d.kind === 'review' ? !entry.detached : entry.branch !== BRANCH_PREFIX + d.name) return `on ${entry.branch ?? 'a detached HEAD'}, not where minions put it`;
  if (await isDirty(d.path)) return 'uncommitted or untracked files';
  const at = entry.head?.slice(0, 12) ?? '(no commit)';
  const landed = entry.head ? await landedIn(i, entry.head, d.tasks) : null;
  if (!landed) return `unmerged: ${at} is not in ${i.checkout ? 'minions/' : ''}${i.baseBranch}`;
  // A claim since the check (a reopened task) wins.
  const used = usedBy(i, d);
  if (used) return used;
  const r = await git(repo, ['worktree', 'remove', d.path], true, REMOVE_TIMEOUT_MS);
  // git drops an empty .git/worktrees, which the host sandbox cannot recreate (task-3).
  await ensureGitWorktreesDir(repo);
  if (r.code !== 0) return `git worktree remove failed: ${r.stderr.trim().slice(0, 200) || `exit ${r.code}`}`;
  // Not `git branch -D`, which rewrites .git/config.
  if (i.checkout && entry.branch) await gateGit(repo, ['update-ref', '-d', `refs/heads/${entry.branch}`, entry.head!], true);
  for (const t of d.tasks) i.db.addEvent('worktree-removed', t, { path: d.path, head: entry.head, branch: entry.branch, landed });
  i.log(`dispatch: removed worktree ${d.path} (${d.tasks.join(', ')}; ${at} ${landed})`);
  return null;
}

/** Checkout project: moves the detached `repo` worktree to the team base after a ref moved, once it is clean. */
async function refreshRepo(i: CleanupInput): Promise<void> {
  const { repo } = i.layout;
  const refs = (await gateGit(repo, ['for-each-ref', '--format=%(objectname)', `refs/heads/${i.baseBranch}`, `refs/remotes/minions/${i.baseBranch}`], true)).stdout;
  if (!refs || i.db.getMeta(REPO_REFS_META) === refs) return;
  const { base } = await teamBase(repo, { ...teamRecord(i.db), branch: i.baseBranch });
  if (!base || await isDirty(repo)) return;
  await git(repo, ['checkout', '--quiet', '--detach', base]);
  i.db.setMeta(REPO_REFS_META, refs);
}

/** Disk use of a directory; symlinks are not followed. */
async function sizeOf(dir: string): Promise<number> {
  let sum = 0;
  for (const e of await readdir(dir, { withFileTypes: true }).catch((): Dirent[] => [])) {
    const p = join(dir, e.name);
    sum += e.isDirectory() ? await sizeOf(p) : await lstat(p).then((s) => s.blocks * 512, () => 0);
  }
  return sum;
}

/** One step: refreshes which worktrees are in use, then checks the most urgent due directory and removes or records it. */
export async function cleanWorktreesStep(i: CleanupInput): Promise<void> {
  if (i.checkout) await refreshRepo(i);
  const before = keptWorktrees(i.db);
  const prior = new Map(before.map((k) => [k.path, k]));
  const status = new Map(i.tasks.map((t) => [t.id, t.status]));
  const kept: KeptWorktree[] = [];
  const due: { d: Dir; seen: string; urgency: number }[] = [];
  for (const d of await listDirs(i.db, i.layout)) {
    const p = prior.get(d.path);
    const used = usedBy(i, d);
    const seen = used ? 'in use' : d.tasks.map((t) => `${t}=${status.get(t) ?? 'gone'}`).join(',');
    if (used) {
      kept.push(p?.inUse && p.reason === used ? p : { path: d.path, tasks: d.tasks, reason: used, inUse: true, bytes: null, checkedAt: i.now.toISOString(), seen });
      continue;
    }
    if (p) kept.push(p);
    // A task that just ended goes before older leftovers, and those before repeated checks.
    const urgency = !p ? 1 : p.seen !== seen ? 0 : i.now.getTime() - Date.parse(p.checkedAt) >= RECHECK_MS ? 2 : null;
    if (urgency !== null) due.push({ d, seen, urgency });
  }
  const next = due.sort((a, b) => a.urgency - b.urgency)[0];
  if (next) {
    const { d, seen } = next;
    const reason = await removeOrReason(i, d).catch((e: unknown) => `could not be checked: ${(e as Error).message.slice(0, 200)}`);
    const at = kept.findIndex((k) => k.path === d.path);
    if (at >= 0) kept.splice(at, 1);
    if (reason !== null) kept.push({ path: d.path, tasks: d.tasks, reason, inUse: false, bytes: await sizeOf(d.path), checkedAt: i.now.toISOString(), seen });
  }
  kept.sort((a, b) => (a.path < b.path ? -1 : 1));
  if (JSON.stringify(kept) !== JSON.stringify(before)) i.db.setMeta(WORKTREES_META, JSON.stringify(kept));
}

const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`);

/** `minions status`: the worktrees kept for the owner to decide on, largest first (none: no lines). */
export function humanKeptWorktrees(all: readonly KeptWorktree[]): string[] {
  const kept = all.filter((k) => !k.inUse).sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
  if (!kept.length) return [];
  return [
    `worktrees kept: ${kept.length} (${size(kept.reduce((n, k) => n + (k.bytes ?? 0), 0))}); minions does not remove these by itself`,
    ...kept.slice(0, KEPT_SHOWN).map((k) => `  ${displayText(k.path)}  ${size(k.bytes ?? 0)}  ${displayText(k.reason).replace(/\s+/g, ' ')}`),
    ...(kept.length > KEPT_SHOWN ? [`  … ${kept.length - KEPT_SHOWN} more (--json lists all)`] : []),
  ];
}
