import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { MinionsError } from '../core/errors.js';
import { run } from '../core/exec.js';
import { readJsonIfExists, writeJson } from '../core/fsutil.js';
import { hostRoot, registryPath, repoPaths } from '../core/paths.js';
import { takeFileLock } from '../runtime/db.js';

export const RegistryEntrySchema = z.object({
  gitCommonDir: z.string().min(1),
  repoPath: z.string().min(1),
  visibility: z.enum(['shared', 'private']),
  /** The desired state: true (awake, set by `minions start`) is kept running by the host service (autostart.ts); `minions down` clears it. */
  autostart: z.boolean().optional(),
  /** Falling asleep: the team is stopped once its workers and jobs have finished (sleep.ts). */
  sleeping: z.boolean().optional(),
  /** The intake project (`minions defaults intake here`, at most one entry): observations from every project are filed into its backlog. */
  intake: z.boolean().optional(),
  /** The project's topic in the owner's Telegram group (absent: the project has a bot of its own). */
  topicId: z.number().int().positive().optional(),
}).strict();
export type RegistryEntry = z.infer<typeof RegistryEntrySchema>;

export const RegistrySchema = z.object({
  version: z.literal(1),
  projects: z.record(z.string(), RegistryEntrySchema),
}).strict();
export type Registry = z.infer<typeof RegistrySchema>;

export async function loadRegistry(): Promise<Registry> {
  return (await readJsonIfExists(registryPath(), RegistrySchema)) ?? { version: 1, projects: {} };
}

/** The project's topic id; undefined: it has a bot of its own. */
export const topicIdOf = async (projectId: string): Promise<number | undefined> => (await loadRegistry()).projects[projectId]?.topicId;

export async function saveRegistry(reg: Registry): Promise<void> {
  await writeJson(registryPath(), reg, { mode: 0o600 });
}

const LOCK_WAIT_MS = 10_000;

/**
 * Every change of the registry: loads it, applies `change` and saves the result under a lock, so the server and a
 * terminal command that write at once both keep their change. `change` returns the registry to save; undefined: no write.
 */
export async function updateRegistry(change: (reg: Registry) => Registry | undefined | Promise<Registry | undefined>): Promise<void> {
  let release: (() => void) | null;
  for (const end = Date.now() + LOCK_WAIT_MS; !(release = takeFileLock(`${registryPath()}.lock`));) {
    if (Date.now() > end) throw new MinionsError('CONFLICT', 'Another change of the project registry is in progress.', 'Retry in a few seconds.');
    await new Promise((r) => setTimeout(r, 25));
  }
  try {
    const next = await change(await loadRegistry());
    if (next) await saveRegistry(next);
  } finally { release(); }
}

/** Sets or clears a project's autostart mark and ends a park in progress (no write when unchanged or unregistered). */
export const setAutostart = (projectId: string, on: boolean): Promise<void> => updateRegistry((reg) => {
  const e = reg.projects[projectId];
  if (!e || (!!e.autostart === on && !e.sleeping)) return undefined;
  if (on) e.autostart = true; else delete e.autostart;
  delete e.sleeping;
  return reg;
});

/** Starts a park (the project is no longer awake) or marks it finished. */
export const setSleeping = (projectId: string, on: boolean): Promise<void> => updateRegistry((reg) => {
  const e = reg.projects[projectId];
  if (!e || !!e.sleeping === on) return undefined;
  if (on) { e.sleeping = true; delete e.autostart; } else delete e.sleeping;
  return reg;
});

/** Stores a project's topic (nothing when it is no longer registered). */
export const setTopic = (projectId: string, topicId: number): Promise<void> => updateRegistry((reg) => {
  if (!reg.projects[projectId]) return undefined;
  reg.projects[projectId].topicId = topicId;
  return reg;
});

/** Removes a project's topic: it talks through its own bot or hub key again. */
export const clearTopic = (projectId: string): Promise<void> => updateRegistry((reg) => {
  if (reg.projects[projectId]?.topicId === undefined) return undefined;
  delete reg.projects[projectId].topicId;
  return reg;
});

/** The intake project's id and entry, if one is marked. */
export const intakeOf = (reg: Registry): [string, RegistryEntry] | undefined => Object.entries(reg.projects).find(([, e]) => e.intake);

/** Marks `projectId` as the intake project and clears the mark from every other entry. */
export const setIntake = (projectId: string): Promise<void> => updateRegistry((reg) => {
  if (!reg.projects[projectId]) throw new MinionsError('NOT_FOUND', `Project ${projectId} is not registered.`, 'Run `minions init` in this repository first.');
  for (const [id, e] of Object.entries(reg.projects)) { if (id === projectId) e.intake = true; else delete e.intake; }
  return reg;
});

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await run('git', args, { cwd, allowFailure: true, timeoutMs: 15_000 });
  if (r.code !== 0) {
    throw new MinionsError('PRECONDITION', `${cwd} is not inside a Git repository (git ${args.join(' ')} failed).`,
      'Run minions in a Git working tree, or `git init` first.', { stderr: r.stderr.trim() });
  }
  return r.stdout.trim();
}

/** Canonical (realpath) Git common directory: identical for every worktree of one repository. */
export async function gitCommonDir(path: string): Promise<string> {
  const dir = await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return realpath(dir);
}

/** Top level of the working tree containing `path` (realpath). */
export async function repoRoot(path: string): Promise<string> {
  return realpath(await git(path, ['rev-parse', '--show-toplevel']));
}

export function findByCommonDir(reg: Registry, commonDir: string): [string, RegistryEntry] | undefined {
  return Object.entries(reg.projects).find(([, e]) => e.gitCommonDir === commonDir);
}

const ProjectIdSchema = z.uuid();

/**
 * projectId stored in a shared `<repo>/.minions/config.json`, if any (read as raw data). The file is
 * repository-controlled and the id becomes a host path segment, so anything but a UUID is ignored.
 */
export async function sharedProjectId(repoPath: string): Promise<string | undefined> {
  const raw = await readJsonIfExists<{ projectId?: unknown }>(repoPaths(repoPath).configJson).catch(() => undefined);
  const id = ProjectIdSchema.safeParse(raw?.projectId);
  return id.success ? id.data : undefined;
}

export interface IdentityInput { commonDir: string; sharedId?: string; attach?: boolean; newIdentity?: boolean }
export interface Identity {
  projectId: string;
  source: 'registry' | 'shared' | 'attached' | 'new';
  /** Registry entry previously bound to the id that this repo now takes over (attach). */
  rebound?: RegistryEntry;
  /** The shared config carries a different id that must be rewritten (new identity). */
  replacesSharedId?: string;
}

const copied = (id: string, other: string, here: string) => new MinionsError('CONFLICT',
  `copied project identity: .minions/config.json has projectId ${id}, which is registered for another repository (${other}), not ${here}.`,
  'If this repository is the same project (moved or re-cloned), run `minions init --attach`; if it is a separate project, run `minions init --new-identity`.',
  { projectId: id, registeredCommonDir: other, commonDir: here });

/**
 * Maps a repository (canonical git common dir) to its projectId. Never attaches silently to an id
 * that the registry binds to a different repository.
 */
export function resolveIdentity(reg: Registry, input: IdentityInput): Identity {
  const { commonDir, sharedId, attach, newIdentity } = input;
  if (attach && newIdentity) throw new MinionsError('INVALID_CONFIG', '--attach and --new-identity are mutually exclusive.');
  // Explicit request for a separate project: always a fresh id (the old binding of this repo is replaced).
  if (newIdentity) return { projectId: randomUUID(), source: 'new', replacesSharedId: sharedId };
  const byDir = findByCommonDir(reg, commonDir);
  if (sharedId) {
    const bound = reg.projects[sharedId];
    if (bound && bound.gitCommonDir !== commonDir) {
      if (!attach) throw copied(sharedId, bound.gitCommonDir, commonDir);
      return { projectId: sharedId, source: 'attached', rebound: bound };
    }
    if (byDir && byDir[0] !== sharedId) {
      if (!attach) {
        throw new MinionsError('CONFLICT',
          `copied project identity: this repository is registered as ${byDir[0]} but .minions/config.json declares ${sharedId}.`,
          'Run `minions init --attach` to adopt the shared id, or `minions init --new-identity` to start a separate project.',
          { registered: byDir[0], shared: sharedId });
      }
      return { projectId: sharedId, source: 'attached' };
    }
    return { projectId: sharedId, source: bound ? 'registry' : 'shared' };
  }
  if (byDir) return { projectId: byDir[0], source: 'registry' };
  return { projectId: randomUUID(), source: 'new' };
}

/** The fields init owns; the others (autostart, intake, topicId) belong to other writers and survive a rerun. */
export type RegistryBinding = Pick<RegistryEntry, 'gitCommonDir' | 'repoPath' | 'visibility'>;

/** Returns a registry with `projectId` bound to the repo (removing other bindings of the same common dir). */
export function bindProject(reg: Registry, projectId: string, entry: RegistryBinding): Registry {
  const projects: Registry['projects'] = {};
  for (const [id, e] of Object.entries(reg.projects)) if (id !== projectId && e.gitCommonDir !== entry.gitCommonDir) projects[id] = e;
  projects[projectId] = { ...reg.projects[projectId], ...entry };
  return { version: 1, projects };
}

/**
 * Undoes bindProject under the lock, given the registry from before it. Only the binding goes back: what other
 * commands changed since then stays (an interrupted install may be rolled back much later).
 */
export const unbindProject = (projectId: string, before: Registry): Promise<void> => updateRegistry((reg) => {
  const cur = reg.projects[projectId];
  if (!cur) return undefined; // never written, or uninstalled since
  const prev = before.projects[projectId];
  if (prev) reg.projects[projectId] = { ...cur, gitCommonDir: prev.gitCommonDir, repoPath: prev.repoPath, visibility: prev.visibility };
  else delete reg.projects[projectId];
  for (const [id, e] of Object.entries(before.projects)) if (e.gitCommonDir === cur.gitCommonDir) reg.projects[id] ??= e;
  return reg;
});

/**
 * Whether a command run in `cwd` acts on every project: only outside any Git repository. A repository that git refuses to
 * read counts as one, so it never widens the command. The minions home always does (the update pass runs `upgrade` there).
 */
export async function outsideRepo(cwd: string = process.cwd()): Promise<boolean> {
  const dir = await realpath(cwd);
  if (dir === await realpath(hostRoot()).catch(() => null)) return true;
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return false;
    if (d === dirname(d)) break;
  }
  const r = await run('git', ['rev-parse', '--git-dir'], { cwd: dir, allowFailure: true, timeoutMs: 15_000, env: { ...process.env, LC_ALL: 'C' } });
  return r.code !== 0 && /not a git repository/i.test(r.stderr);
}

export interface ProjectRef { projectId: string; entry: RegistryEntry; repoPath: string }

/** Finds the registered project for the Git repository containing `cwd`. */
export async function projectForPath(cwd: string): Promise<ProjectRef> {
  const commonDir = await gitCommonDir(cwd);
  const found = findByCommonDir(await loadRegistry(), commonDir);
  if (!found) {
    throw new MinionsError('NOT_FOUND', `No minions project is registered for ${commonDir}.`, 'Run `minions setup` in this repository first.');
  }
  return { projectId: found[0], entry: found[1], repoPath: await repoRoot(cwd).catch(() => found[1].repoPath) };
}
