// Answers of the owner that Claude Code asks for again at every terminal launch, passed on before it starts
// (docs/design/autonomy.md Decision 32). Runs only in the exec wrapper (`minions coordinator run`), outside any sandbox.
//
// Architecture decisions:
// - Folders: only those minions created (the agents' workspace and clone, the state dir) are marked trusted, in the
//   .claude.json of the config dir this launch uses. A checkout of the owner's repository is never marked: its trust
//   covers the whole repository and stays the owner's decision.
// - Bypass permissions: the owner's accepted warning (skipDangerousModePermissionPrompt in their user settings) is read
//   and passed on, because the launch loads no user settings. Without it Claude Code asks, as before.
// - .claude.json belongs to Claude Code: it is changed only under Claude Code's own lock (`<file>.lock`, a directory),
//   never created, and left alone when it is not a JSON object. Every failure only means that Claude Code asks.
import { lstatSync, realpathSync } from 'node:fs';
import { mkdir, readFile, realpath, rmdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite } from '../core/fsutil.js';
import type { RuntimePaths } from './paths.js';

const LOCK_TRIES = 40;
const LOCK_POLL_MS = 50;
const LOCK_STALE_MS = 30_000;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** Where Claude Code keeps trusted folders: next to ~/.claude by default, inside a CLAUDE_CONFIG_DIR. */
const claudeJson = (env: NodeJS.ProcessEnv): string => join(env.CLAUDE_CONFIG_DIR || env.HOME || homedir(), '.claude.json');
const userSettings = (env: NodeJS.ProcessEnv): string => join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'), 'settings.json');

/** The folders of a launch that minions created. The repo only as a clone (.git is a directory): a worktree is the owner's repository. */
export function ownFolders(paths: Pick<RuntimePaths, 'workspace' | 'state' | 'repo'>): string[] {
  const clone = (() => { try { return lstatSync(join(paths.repo, '.git')).isDirectory(); } catch { return false; } })();
  return [paths.workspace, paths.state, ...(clone ? [paths.repo] : [])];
}

/** Marks `folders` as trusted in the .claude.json of `env`. False when nothing had to change or the file cannot be used. */
export async function trustFolders(folders: readonly string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  const file = await realpath(claudeJson(env)).catch(() => null);
  if (!file) return false; // Claude Code never ran with this config dir: its own setup comes first
  const keys = [...new Set(folders.flatMap((f) => { try { return [f, realpathSync(f)]; } catch { return []; } }))];
  const read = async () => {
    const config = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (!isObject(config) || (config.projects !== undefined && !isObject(config.projects))) throw new Error(`${file} has an unknown format`);
    const projects = (config.projects ?? {}) as Json;
    return { config, projects, missing: keys.filter((k) => !(isObject(projects[k]) && projects[k].hasTrustDialogAccepted === true)) };
  };
  if (!(await read()).missing.length) return false;

  const lock = `${file}.lock`;
  let broken = false;
  for (let i = 0; ; i++) {
    try { await mkdir(lock); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || i >= LOCK_TRIES) throw e;
      // Its holder was killed before it removed the lock. Broken only once: a lock that comes back is in use.
      if (!broken && Date.now() - (await stat(lock).catch(() => ({ mtimeMs: Infinity }))).mtimeMs > LOCK_STALE_MS) {
        broken = true;
        await rmdir(lock).catch(() => undefined);
        continue;
      }
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
    }
  }
  try {
    const { config, projects, missing } = await read();
    if (!missing.length) return false; // another launch marked them meanwhile
    for (const k of missing) projects[k] = { ...(isObject(projects[k]) ? projects[k] : {}), hasTrustDialogAccepted: true };
    await atomicWrite(file, JSON.stringify({ ...config, projects }, null, 2), { mode: (await stat(file)).mode & 0o777 });
    return true;
  } finally { await rmdir(lock).catch(() => undefined); }
}

/** Whether the owner accepted the bypass permissions warning for good, in the user settings of `env`. */
export async function bypassAccepted(env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const s = JSON.parse(await readFile(userSettings(env), 'utf8')) as unknown;
    return isObject(s) && s.skipDangerousModePermissionPrompt === true;
  } catch { return false; }
}

/** Before the terminal session's claude starts (the CLI passes it to the wrapper). */
export async function prepareStartup(paths: Pick<RuntimePaths, 'workspace' | 'state' | 'repo'>, env: NodeJS.ProcessEnv, log: (line: string) => void): Promise<{ bypassAccepted: boolean }> {
  try {
    if (await trustFolders(ownFolders(paths), env)) log('minions: marked the folders minions created for this project as trusted in Claude Code.');
  } catch (e) { log(`minions: could not mark the project's folders as trusted; Claude Code may ask: ${(e as Error).message.slice(0, 300)}`); }
  return { bypassAccepted: await bypassAccepted(env) };
}
