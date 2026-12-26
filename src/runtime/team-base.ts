// The team base of a checkout project (docs/design/minions-server.md, "Team base and landing"): teamBase() relates the
// owner's branch to refs/remotes/minions/<branch>, ensureTeamRef() creates that ref, and moveMain() fast-forwards the
// owner's branch when that is safe. swapTeamRef() lands on that ref (the integrator, its only writer). The shared
// point and the last landed commit live in the runtime DB (teamRecord): callers pass them in and store what is returned.
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type RunResult } from '../core/exec.js';
import { gateGit } from './git-hardening.js';
import type { RuntimeDb } from './db.js';
import { checkoutGit, land, type LandResult } from './integration.js';
import { isolatedMergeTree, withEmptyHome, withIsolatedRepo } from './isolated-git.js';
import { parseWorktreeList } from './worktree.js';
import { HOST_GIT } from '../host/discovery.js';

export interface TeamState {
  /** The owner's branch (`main`). */
  branch: string;
  /** The newest commit known to be in both refs (null: never recorded). */
  shared: string | null;
}

const TEAM_META = 'team_base';
export interface TeamRecord {
  shared: string | null;
  /** The last commit a landing or a verified merge gave minions/<branch>. */
  landed: string | null;
  /** `setup`: the setup command failure or timeout; `unverified`: any other reason without a verdict (a command timeout, a git error). Neither: it ran and failed. */
  failedMerge?: { main: string; minions: string; setup?: string; unverified?: string } | null;
  /** The notice of the current waiting period or conflict was queued. */
  notified?: 'waiting' | 'conflict' | 'repo' | 'gate' | null;
  /** Written right before a swap, so that a crash after it still records the shared point read before it. */
  swap?: { to: string; shared: string | null } | null;
  /**
   * An accepted rewrite (`--adopt-base`) in progress: `to` is the accepted commit (null: it was rewritten again, accept
   * anew), `minions` and `shared` are the old values, `moved` tells that minions/<branch> is at `to`.
   */
  adopt?: { to: string | null; moved: boolean; minions?: string | null; shared?: string | null } | null;
}
export const teamRecord = (db: RuntimeDb): TeamRecord => ({ shared: null, landed: null, ...JSON.parse(db.getMeta(TEAM_META) ?? '{}') as Partial<TeamRecord> });
export const saveTeam = (db: RuntimeDb, patch: Partial<TeamRecord>): void => db.setMeta(TEAM_META, JSON.stringify({ ...teamRecord(db), ...patch }));

export interface RepoProblem { state: 'missing' | 'other' | 'unsupported' | 'no-branch'; message: string; hint: string }

/**
 * Why the owner's repository cannot be used now, or null (docs/design/minions-server.md, "Unsafe states"; teamBase and
 * moveMain cover the states of its refs and working tree). `repo`: the owner's path, with the `commonDir` it was
 * registered with, or a worktree of it. Reads only.
 */
export async function repoState(repo: string, branch: string, commonDir?: string): Promise<RepoProblem | null> {
  const r = await gateGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--is-bare-repository'], true);
  const [dir, bare] = r.code === 0 ? r.stdout.trim().split('\n') : [];
  if (!dir || (commonDir && real(dir) !== real(commonDir))) {
    let at = repo;
    // A worktree names the repository it belonged to in its .git file.
    if (!commonDir) try { at = /^gitdir: (.+?)(\/\.git)?\/worktrees\//.exec(readFileSync(join(repo, '.git'), 'utf8'))?.[1] ?? repo; } catch { /* no .git file */ }
    return { state: dir ? 'other' : 'missing', message: `repo not found at ${at}${dir ? ` (it is now part of ${dir})` : ''}`,
      hint: 'Mount its volume or put it back. After a move, run `minions init --attach` in the new place.' };
  }
  const kind = bare === 'true' ? 'a bare repository' : existsSync(join(dir, 'shallow')) ? 'a shallow clone' : existsSync(join(dir, 'reftable')) ? 'a repository with reftable refs' : null;
  if (kind) return { state: 'unsupported', message: `${repo} is ${kind}, which minions cannot work in`, hint: 'Use a full clone with a working tree and file refs (`git fetch --unshallow` completes a shallow one).' };
  if (!(await commitOf(repo, `refs/heads/${branch}`))) return { state: 'no-branch', message: `${repo} has no branch ${branch}`, hint: 'Restore it, or change git.baseBranch.' };
  return null;
}

export interface TeamBase {
  /** The row of the design's table, in its order. */
  relation: 'missing' | 'rewritten' | 'contained' | 'ahead' | 'diverged' | 'unmergeable';
  /** The commit to build on; null: none (yet). `diverged` needs the verified merge of `minions` and `main` first. */
  base: string | null;
  main: string;
  /** What minions/<branch> held at this read (also set when `missing` means a leftover that is not trusted). */
  minions: string | null;
  /** The shared point to record: advanced for `contained` and `ahead`, otherwise as given. */
  shared: string | null;
}

const teamRef = (branch: string) => `refs/remotes/minions/${branch}`;
const short = (sha: string) => sha.slice(0, 12);

async function commitOf(repo: string, rev: string): Promise<string | null> {
  const r = await gateGit(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], true);
  return r.code === 0 ? r.stdout.trim() : null;
}

async function isAncestor(repo: string, a: string, b: string): Promise<boolean> {
  const r = await gateGit(repo, ['merge-base', '--is-ancestor', a, b], true);
  if (r.code > 1) throw new MinionsError('INTERNAL', `git merge-base --is-ancestor failed: ${r.stderr.trim().slice(0, 300)}`);
  return r.code === 0;
}

async function readRefs(repo: string, branch: string): Promise<{ main: string; minions: string | null }> {
  const main = await commitOf(repo, `refs/heads/${branch}`);
  if (!main) throw new MinionsError('PRECONDITION', `${repo} has no branch ${branch}.`, 'Restore it, or change git.baseBranch.');
  return { main, minions: await commitOf(repo, teamRef(branch)) };
}

/**
 * The commit that claims, verification and integration build on. Moves nothing; the first matching row wins.
 * `failedMerge`: the pair whose merge failed verification or its setup, so the same pair is `unmergeable`, not `diverged` again.
 */
export async function teamBase(repo: string, o: TeamState & { failedMerge?: { main: string; minions: string } | null }): Promise<TeamBase> {
  const { main, minions } = await readRefs(repo, o.branch);
  const row = (relation: TeamBase['relation'], base: string | null, shared = o.shared): TeamBase => ({ relation, base, main, minions, shared });
  if (!minions || !o.shared) return row('missing', main);
  // Before `ahead` and `diverged`, which a reset or amended main also matches. A pruned shared point is gone from main too.
  if (!(await commitOf(repo, o.shared)) || !(await isAncestor(repo, o.shared, main))) return row('rewritten', null);
  if (await isAncestor(repo, minions, main)) return row('contained', main, minions);
  if (await isAncestor(repo, main, minions)) return row('ahead', minions, main);
  if (o.failedMerge?.main === main && o.failedMerge.minions === minions) return row('unmergeable', null);
  const merge = await withIsolatedRepo(repo, (iso) => isolatedMergeTree(iso, minions, main, 'the team base'));
  if (merge.state === 'error') throw new MinionsError('INTERNAL', merge.message);
  return row(merge.state === 'clean' ? 'diverged' : 'unmergeable', null);
}

export interface TeamRefChange { action: 'created' | 'restored' | 'reset'; at: string; old: string | null; shared: string }

/**
 * The integrator's create step: makes minions/<branch> when it is absent (at `landed` when the team had one, else at
 * main) and resets a leftover that has no shared point to main. Null: nothing to do. `landed`: the last commit the
 * integrator gave the ref by a landing or a merge; null when there is none, or none since the last adoption.
 */
export async function ensureTeamRef(repo: string, o: TeamState & { landed: string | null }): Promise<TeamRefChange | null> {
  const { main, minions } = await readRefs(repo, o.branch);
  if (minions && o.shared) return null;
  const restore = !minions && o.shared && o.landed ? { at: o.landed, shared: o.shared } : null;
  const action = restore ? 'restored' : minions ? 'reset' : 'created';
  const at = restore?.at ?? main;
  // The old value guards the write; '' means the ref must still be absent.
  const r = await gateGit(repo, ['update-ref', '--no-deref', '--create-reflog', '-m', `minions: ${action}`, teamRef(o.branch), at, minions ?? ''], true);
  if (r.code !== 0) throw new MinionsError('CONFLICT', `${teamRef(o.branch)} was not ${action}: ${r.stderr.trim().slice(0, 300)}`);
  return { action, at, old: minions, shared: restore?.shared ?? main };
}

/** What the base of `tb` is called: `minions/<branch>` when it is ahead of the owner's branch. */
export const teamBaseName = (tb: TeamBase, branch: string): string => tb.relation === 'ahead' ? `minions/${branch}` : branch;

/** The team base a claim starts from, with its name. Held (CAPACITY: the dispatcher just tries again) while there is none. */
export async function claimBase(repo: string, branch: string, rec: TeamRecord): Promise<{ branch: string; sha: string }> {
  const bad = await repoState(repo, branch);
  if (bad) throw new MinionsError('CAPACITY', `Claims wait: ${bad.message}.`, bad.hint);
  const tb = rec.swap ? null : await teamBase(repo, { ...rec, branch });
  if (tb?.base) return { branch: teamBaseName(tb, branch), sha: tb.base };
  throw new MinionsError('CAPACITY', `Claims wait: ${branch} and minions/${branch} have no common base now (${tb?.relation ?? 'a landing is being recorded'}).`, 'The integrator checks every minute; see `minions status`.');
}

/** Whether the integrator has something to do besides its queue: create, move, merge or record a ref. */
export async function teamDue(repo: string, o: TeamState & Pick<TeamRecord, 'adopt'>): Promise<boolean> {
  // The integrator tells the owner about an unusable repository.
  if (o.adopt?.to || await repoState(repo, o.branch)) return true;
  const { main, minions } = await readRefs(repo, o.branch);
  return !minions || o.shared !== minions || !(await isAncestor(repo, minions, main));
}

/** A swap touches no checkout. */
type TeamLandResult = Exclude<LandResult, { state: 'dirty' | 'refused' }>;

/**
 * Steps 1 to 3 of a landing: `to` must contain what `read` saw, the owner's branch must not have moved since, and
 * minions/<branch> is swapped from the value read. The caller finishes the record (finishSwap).
 */
export async function swapTeamRef(repo: string, db: RuntimeDb, o: { branch: string; read: TeamBase; to: string }): Promise<TeamLandResult> {
  const { base, main, minions } = o.read;
  const error = (message: string): TeamLandResult => ({ state: 'error', message, baseUnchanged: true });
  if (!minions) return error(`minions/${o.branch} does not exist`);
  for (const sha of [base ?? main, minions]) if (!(await isAncestor(repo, sha, o.to))) return error(`${short(o.to)} does not contain ${short(sha)}`);
  const now = await readRefs(repo, o.branch);
  if (now.main !== main) return { state: 'moved', expected: main, current: now.main };
  // An `ahead` base is not in main yet: only main as it was read is a new shared point.
  saveTeam(db, { swap: { to: o.to, shared: base === minions && base !== main ? o.read.shared : main } });
  const r = await gateGit(repo, ['update-ref', '--no-deref', '--create-reflog', '-m', `minions: land ${short(o.to)}`, teamRef(o.branch), o.to, minions], true);
  if (r.code === 0) return { state: 'landed', method: 'update-ref', checkout: null, from: minions, to: o.to };
  const current = await commitOf(repo, teamRef(o.branch));
  return current !== minions ? { state: 'moved', expected: minions, current } : error(`git update-ref failed: ${r.stderr.trim().slice(0, 300)}`);
}

/** Records a swap that happened (also one a crash left unrecorded) and drops one that did not. */
export async function finishSwap(repo: string, db: RuntimeDb, branch: string): Promise<void> {
  const { swap } = teamRecord(db);
  if (!swap) return;
  const at = await commitOf(repo, teamRef(branch));
  saveTeam(db, { swap: null, ...(at && await isAncestor(repo, swap.to, at) ? { shared: swap.shared, landed: swap.to } : {}) });
}

/** Moves a task branch, and its agents' worktree when it has one, from `from` to its replay `to`. Returns why it could not. */
export async function moveBranch(repo: string, o: { branch: string; from: string; to: string; agentsDir: string }): Promise<string | null> {
  const wt = parseWorktreeList((await gateGit(repo, ['worktree', 'list', '--porcelain'])).stdout).find((w) => w.branch === o.branch && existsSync(w.path));
  if (wt && inside(real(wt.path), real(o.agentsDir)) === null) return `${o.branch} is checked out at ${wt.path}`;
  // --keep refuses to overwrite uncommitted changes.
  const r = wt ? await withEmptyHome((home) => checkoutGit(wt.path, ['reset', '--keep', '--quiet', o.to], home))
    : await gateGit(repo, ['update-ref', '-m', 'minions: replay', `refs/heads/${o.branch}`, o.to, o.from], true);
  return r.code === 0 ? null : `${o.branch} was not moved to its replay: ${r.stderr.trim().slice(0, 300)}`;
}

type Condition = 1 | 2 | 3 | 4 | 5 | 6;
export type MoveMainResult =
  | { state: 'moved' | 'up-to-date'; from: string; to: string }
  /** `condition`: which of the design's six does not hold (null: git failed or refused). Nothing was moved. */
  | { state: 'waiting'; condition: Condition | null; reason: string };

const IN_PROGRESS = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_LOG'];
const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
/** `path` relative to `dir` ('' for `dir` itself), or null when it is outside. */
const inside = (path: string, dir: string): string | null => {
  const r = relative(dir, path);
  return r === '..' || r.startsWith('../') || isAbsolute(r) ? null : r;
};

/**
 * The environment for reading the owner's own git settings: his global and system config stay, every other GIT_* goes.
 * GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS, which carry the agents' safety settings, would override his values.
 */
const ownerGitEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') || k === 'GIT_CONFIG_GLOBAL' || k === 'GIT_CONFIG_SYSTEM'));

/** The paths with a `filter` attribute in either commit. Read through a temporary index: `check-attr --source` needs git 2.40. */
async function filteredPaths(repo: string, revs: string[], paths: string[]): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), 'minions-attr-'));
  try {
    const hits = new Set<string>();
    for (const rev of revs) {
      const git = (args: string[], input?: string) => run('git', [...HOST_GIT, '-c', 'core.splitIndex=false', ...args],
        { cwd: repo, env: { ...ownerGitEnv(), GIT_INDEX_FILE: join(dir, rev) }, timeoutMs: 120_000, ...(input ? { input } : {}) });
      await git(['read-tree', rev]);
      const out = (await git(['check-attr', '--cached', '--stdin', '-z', 'filter'], paths.map((p) => `${p}\0`).join(''))).stdout.split('\0');
      for (let i = 0; i + 2 < out.length; i += 3) if (!['unspecified', 'unset'].includes(out[i + 2]!)) hits.add(out[i]!);
    }
    return [...hits];
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** The changed paths inside a hooks directory that the owner's own core.hooksPath names in one of `trees`. */
async function hookPaths(trees: string[], paths: string[]): Promise<string[]> {
  const hits = new Set<string>();
  for (const tree of trees) {
    // Not HOST_GIT: it overrides core.hooksPath.
    const r = await run('git', ['config', '--type=path', '--get', 'core.hooksPath'], { cwd: tree, env: ownerGitEnv(), allowFailure: true, timeoutMs: 15_000 });
    if (r.code > 1) throw new Error(`core.hooksPath was not read in ${tree}: ${r.stderr.trim()}`);
    if (r.code === 1 || !r.stdout.trim()) continue;
    let hooks = resolve(tree, r.stdout.trim());
    // husky 9 names `.husky/_`, whose generated hooks run the tracked ones in `.husky`.
    if (basename(hooks) === '_') hooks = dirname(hooks);
    for (const dir of trees.flatMap((t) => [inside(hooks, t), inside(real(hooks), real(t))])) {
      // Case-insensitive, as the owner's file system may be.
      if (dir !== null) for (const p of paths) if (!dir || `${p}/`.toLowerCase().startsWith(`${dir}/`.toLowerCase())) hits.add(p);
    }
  }
  return [...hits];
}

/**
 * Fast-forwards the owner's `branch` to `to` when the design's six conditions hold ("When main moves"); otherwise it
 * waits and says why. Never throws. `agentsDir`: the directory of the agents' worktrees (the minions home); a merge in
 * progress there does not block.
 */
export async function moveMain(repo: string, o: { branch: string; to: string; agentsDir: string }): Promise<MoveMainResult> {
  const { branch, to } = o;
  const wait = (condition: Condition | null, reason: string): MoveMainResult => ({ state: 'waiting', condition, reason });
  try {
    const { main: from } = await readRefs(repo, branch);
    if (await isAncestor(repo, to, from)) return { state: 'up-to-date', from, to };
    if (!(await isAncestor(repo, from, to))) return wait(1, `${short(to)} is not a fast-forward of ${branch} (${short(from)})`);

    // A prunable worktree is gone from the disk: nothing can finish in it.
    const list = (await gateGit(repo, ['worktree', 'list', '--porcelain'])).stdout.split('\n\n').filter((w) => !/^prunable/m.test(w)).join('\n\n');
    const trees = parseWorktreeList(list);
    const checkouts = trees.filter((w) => w.branch === branch).map((w) => w.path);
    if (checkouts.length > 1) return wait(2, `${branch} is checked out in several worktrees: ${checkouts.join(', ')}`);
    const owner = trees.map((w) => w.path).filter((p) => inside(real(p), real(o.agentsDir)) === null);
    for (const { path } of trees) {
      const gitDir = (await gateGit(path, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
      const busy = owner.includes(path) ? IN_PROGRESS.find((f) => existsSync(join(gitDir, f))) : undefined;
      const rebased = ['rebase-merge', 'rebase-apply'].map((d) => join(gitDir, d, 'head-name'))
        .some((f) => existsSync(f) && readFileSync(f, 'utf8').trim() === `refs/heads/${branch}`);
      if (busy || rebased) return wait(3, `${path} has a git operation in progress (${rebased ? `a rebase of ${branch}` : busy})`);
    }

    // `:<old mode> <new mode> <old sha> <new sha> <status>`, then the path.
    const raw = (await gateGit(repo, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--ignore-submodules=none', from, to])).stdout.split('\0');
    const paths = raw.filter((_, i) => i % 2 === 1);
    const [checkout] = checkouts;
    const inTheWay = checkout ? await untrackedInTheWay((args) => gateGit(checkout, args, true), checkout, from, to) : [];
    if (inTheWay.length) return wait(4, `untracked files are in the way in ${checkout}: ${inTheWayList(inTheWay)}`);
    const special = [...paths.filter((_, i) => /^:(\d+ )?160000 /.test(raw[2 * i]!)), ...(paths.length ? await filteredPaths(repo, [from, to], paths) : [])];
    if (special.length) return wait(5, `the range changes submodules or files with a filter (Git LFS): ${inTheWayList(special)}`);
    const hooks = await hookPaths(owner, paths);
    if (hooks.length) return wait(6, `the range changes your git hooks: ${inTheWayList(hooks)}`);

    // Condition 2 for a single checkout, and the compare-and-swap from `from`.
    const l = await land(repo, { candidate: to, base: from, baseBranch: branch });
    if (l.state === 'landed') return { state: 'moved', from, to };
    if (l.state === 'dirty') return wait(2, `${l.checkout} has uncommitted changes: ${inTheWayList(l.paths)}`);
    return l.state === 'moved' ? wait(1, `${branch} moved during the check`) : wait(null, l.message);
  } catch (e) {
    return wait(null, `${branch} was not moved: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
  }
}

/** `a, b, c` (the first five, then a count). */
export const inTheWayList = (paths: string[]): string => `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`;

/**
 * Paths the range `from..to` adds that already exist in the working tree `dir` and are not tracked at `from`: an
 * untracked or ignored file (or directory) at an added path, or an untracked file where an added path needs a
 * directory. A fast-forward would have to overwrite them. Unreadable diff: [] (the merge itself still refuses).
 */
export async function untrackedInTheWay(git: (args: string[]) => Promise<RunResult>, dir: string, from: string, to: string): Promise<string[]> {
  const d = await git(['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', from, to]);
  if (d.code !== 0) return [];
  const exists = (p: string) => { try { return lstatSync(join(dir, p)); } catch { return null; } };
  const hits = new Set<string>();
  for (const path of d.stdout.split('\0').filter(Boolean)) {
    if (exists(path)) { hits.add(path); continue; }
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      const st = exists(parent);
      if (!st) break;
      if (st.isDirectory()) continue;
      // A file where the range needs a directory: an obstacle unless it is tracked at `from` (the range replaces it).
      if ((await git(['cat-file', '-e', `${from}:${parent}`])).code !== 0) hits.add(parent);
      break;
    }
  }
  return [...hits].sort();
}
