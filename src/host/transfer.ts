// addRepoWorktree makes the workspace a worktree of the owner's repository (spec §3A "Repository access"); exportState and
// importState copy state backups out of and into the runtime.
import { chmod, lstat, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { matchesAny } from '../config/capabilities.js';
import { MinionsError } from '../core/errors.js';
import { run, type RunOptions, type RunResult } from '../core/exec.js';
import { ensureDir, exists } from '../core/fsutil.js';
import { hostRuntimePaths, projectPaths } from '../core/paths.js';
import type { Runner } from '../core/exec.js';
import { parseStateBackup, stateBackupName, type StateExportResult, type StateImportResult, type StateManifest } from '../runtime/state-backup.js';
import { hardenedGit } from '../runtime/git-hardening.js';
import { scrub } from '../runtime/observation.js';
import { repoState, type RepoProblem } from '../runtime/team-base.js';
import type { ProjectJson } from './project.js';

/** Tracked paths that commonly hold secrets. Detection is best effort, never complete. */
export const SECRET_FILE_PATTERNS = [
  '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.keystore', '**/*.jks',
  '**/id_rsa', '**/id_rsa.*', '**/id_dsa', '**/id_ecdsa', '**/id_ed25519', '**/id_ed25519.*',
  '**/.npmrc', '**/.pypirc', '**/.netrc', '**/credentials.json', '**/service-account*.json', '**/*.tfstate',
];
const SAFE_SUFFIXES = ['.env.example', '.env.sample', '.env.template', '.pub'];

export function secretLikePaths(tracked: string[]): string[] {
  return tracked.filter((p) => matchesAny(p, SECRET_FILE_PATTERNS) && !SAFE_SUFFIXES.some((s) => p.endsWith(s)));
}

/**
 * Where state backups go and how runtime commands run: the host runtime (<project>/host/state/{import,exports}, the
 * `minions` shim; HostRuntime.transferTarget). Remote paths are runtime paths.
 */
export interface TransferTarget {
  dirs: { import: string; exports: string };
  /** True when `dirs` are paths on the host filesystem (host runtime); false for container paths. */
  hostFs?: boolean;
  exec(args: string[], opts?: RunOptions): Promise<RunResult>;
  putFile(local: string, remote: string): Promise<void>;
  getFile(remote: string, local: string): Promise<void>;
  /** Best-effort removal of a runtime transfer file (a state archive copy once it was fetched or restored). */
  removeFile?(remote: string): Promise<void>;
}

/** Removes a transfer copy in the runtime; a failure leaves only a stale file, never fails the command. */
const discard = async (target: TransferTarget, remote: string) => { await target.removeFile?.(remote).catch(() => undefined); };

interface Envelope<T> { ok: boolean; data?: T; error?: { code: string; message: string; hint?: string; details?: unknown } }
/** The exit code and a short stderr tail, masked before the cut, of a failed runtime command (empty for a clean exit without stderr). */
function runDetail(r: RunResult): string {
  const err = scrub(r.stderr).replace(/\s+/g, ' ').trim();
  const tail = err.length > 120 ? '…' + err.slice(-120) : err;
  const parts = [...(r.code !== 0 ? [`exit ${r.code}${r.timedOut ? ', timed out' : ''}`] : []), ...(tail ? [tail] : [])];
  return parts.length ? ` (${parts.join(': ')})` : '';
}
/**
 * Data of the last `{ok,data}` JSON line printed by a runtime-side (container or host) `minions … --json` command.
 * Given the whole run, an unusable answer names its exit code and stderr tail.
 */
export function parseEnvelope<T>(out: string | RunResult, what: string): T {
  const stdout = typeof out === 'string' ? out : out.stdout;
  const line = stdout.trim().split('\n').filter(Boolean).at(-1) ?? '';
  let env: Envelope<T>;
  try { env = JSON.parse(line) as Envelope<T>; } catch {
    const detail = typeof out === 'string' ? '' : runDetail(out);
    throw new MinionsError('INTERNAL', `${what}: unexpected output from the runtime${detail}.`, undefined,
      { stdout: stdout.slice(-500), ...(typeof out === 'string' ? {} : { code: out.code, stderr: out.stderr.slice(-500) }) });
  }
  if (!env.ok) throw new MinionsError('INTERNAL', `${what} failed in the runtime: ${env.error?.message ?? 'unknown error'}`, env.error?.hint, env.error);
  return env.data as T;
}

/** `imported`: the worktree was made now. */
export interface RepoWorktree { commit: string; baseBranch: string; imported: boolean }

/** Why a checkout project cannot use the owner's repository now (null: it can). */
export const ownerRepoProblem = async (p: ProjectJson): Promise<RepoProblem | null> => repoState(p.repoPath, p.baseBranch, p.gitCommonDir);

/** Makes workspace/repo a detached worktree of the owner's repository; an existing one is only checked. */
export async function addRepoWorktree(p: ProjectJson): Promise<RepoWorktree> {
  const { repo } = hostRuntimePaths(p.projectId);
  const imported = !(await exists(repo));
  if (imported) await hardenedGit(p.repoPath, ['worktree', 'add', '--quiet', '--force', '--detach', repo, `refs/heads/${p.baseBranch}`], false);
  const bad = await repoState(repo, p.baseBranch, p.gitCommonDir);
  if (bad) throw new MinionsError('PRECONDITION', `${repo} is not a worktree of ${p.repoPath}: ${bad.message}.`, 'Move it aside, then run `minions start` again.');
  const head = (await hardenedGit(repo, ['rev-parse', 'HEAD'], false)).stdout.trim();
  return { commit: head, baseBranch: p.baseBranch, imported };
}

export interface StateExportHostResult {
  archive: string; bytes: number; sha256: string; createdAt: string; schemaVersion: number; files: number;
  skipped: StateManifest['skipped']; activeLeases: number;
}

/**
 * State backup (`minions export --state [file]`): the runtime writes the archive into its exports dir
 * (`minions workspace state-export`), the host copies it out (regular file only) to `out` (default
 * <project>/exports/state-<time>.tar.gz; never overwritten) and validates it before reporting success.
 */
export async function exportState(project: ProjectJson, opts: { out?: string; runner?: Runner; target: TransferTarget; now?: Date }): Promise<StateExportHostResult> {
  const runner = opts.runner ?? run;
  const { target } = opts;
  const file = stateBackupName(opts.now);
  const local = opts.out ? resolvePath(opts.out) : join(projectPaths(project.projectId).exportsDir, file);
  if (await lstat(local).catch(() => null)) throw new MinionsError('CONFLICT', `${local} already exists; refusing to overwrite it.`, 'Choose another file name or remove it.');
  const remote = `${target.dirs.exports}/${file}`;
  try {
    return await fetchStateBackup(target, remote, local);
  } finally { await discard(target, remote); }
}

async function fetchStateBackup(target: TransferTarget, remote: string, local: string): Promise<StateExportHostResult> {
  const r = await target.exec(['minions', 'workspace', 'state-export', remote, '--json'], { allowFailure: true, timeoutMs: 600_000 });
  const data = parseEnvelope<StateExportResult>(r.stdout, 'workspace state-export');
  await ensureDir(dirname(local));
  if (target.hostFs) {
    const src = await lstat(remote).catch(() => null);
    if (!src?.isFile()) throw new MinionsError('PRECONDITION', 'The state backup is not a regular file; refusing to fetch it.', `Inspect ${target.dirs.exports}.`);
  }
  await target.getFile(remote, local);
  const st = await lstat(local).catch(() => null);
  if (!st?.isFile()) {
    await rm(local, { recursive: true, force: true });
    throw new MinionsError('PRECONDITION', 'The state backup is not a regular file; refusing to fetch it.', `Inspect ${target.dirs.exports} in the runtime.`);
  }
  await chmod(local, 0o600);
  // Validate the copy (structure, manifest, checksums) so a reported backup is a restorable one.
  try { parseStateBackup(await readFile(local)); } catch (e) { await rm(local, { force: true }); throw e; }
  return { archive: local, bytes: st.size, sha256: data.sha256, createdAt: data.createdAt, schemaVersion: data.schemaVersion, files: data.files, skipped: data.skipped ?? [], activeLeases: data.activeLeases ?? 0 };
}

/** Reads and validates a state backup on the host (no runtime state is touched). */
export async function inspectStateBackup(file: string): Promise<{ archive: string; manifest: StateManifest }> {
  const path = resolvePath(file);
  const st = await lstat(path).catch(() => null);
  if (!st) throw new MinionsError('NOT_FOUND', `State backup not found: ${path}`);
  if (!st.isFile()) throw new MinionsError('PRECONDITION', `${path} is not a regular file; refusing to read it.`);
  return { archive: path, manifest: parseStateBackup(await readFile(path)).manifest };
}

export interface StateImportHostResult { archive: string; createdAt: string; schemaVersion: number; files: number; container: StateImportResult }

/**
 * State restore (`minions import --state <file> [--force]`): the archive is validated on the host
 * first (nothing is copied when it is invalid), copied into the runtime import dir, and restored by
 * `minions workspace state-import`, which validates again and refuses while the runtime is in use.
 */
export async function importState(project: ProjectJson, file: string, opts: { force?: boolean; runner?: Runner; target: TransferTarget; now?: Date }): Promise<StateImportHostResult> {
  const { archive, manifest } = await inspectStateBackup(file);
  const runner = opts.runner ?? run;
  const { target } = opts;
  const name = `import-${stateBackupName(opts.now)}`;
  const remote = `${target.dirs.import}/${name}`;
  let data: StateImportResult;
  try {
    await target.putFile(archive, remote);
    const r = await target.exec(['minions', 'workspace', 'state-import', remote, ...(opts.force ? ['--force'] : []), '--json'], { allowFailure: true, timeoutMs: 600_000 });
    data = parseEnvelope<StateImportResult>(r.stdout, 'workspace state-import');
  } catch (e) {
    // Keep the runtime's own error code (CONFLICT while in use, PRECONDITION for an invalid archive)
    // and its own details (not the whole error envelope nested under details).
    const d = (e as MinionsError).details as { code?: string; message?: string; hint?: string; details?: unknown } | undefined;
    if (e instanceof MinionsError && d?.code && d.message) throw new MinionsError(d.code as MinionsError['code'], d.message, d.hint, d.details);
    throw e;
  } finally { await discard(target, remote); }
  return { archive, createdAt: manifest.createdAt, schemaVersion: manifest.schemaVersion, files: manifest.files.length, container: data };
}
