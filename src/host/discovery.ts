// Read-only repository inspection. Reads Git metadata and files as data; never runs repository
// scripts, package managers, or builds (spec §7 "Read-only discovery", §3A).
import { readdir, readFile, stat } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { run, type RunOptions, type RunResult } from '../core/exec.js';
import { gateGit } from '../runtime/git-hardening.js';

export type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

export interface Discovery {
  repoPath: string;
  git: {
    currentBranch: string | null;
    baseBranch: string;
    remoteUrl: string | null;
    dirty: boolean;
    userName: string | null;
    userEmail: string | null;
  };
  instructions: { claudeMd: boolean; agentsMd: boolean; claudeDir: boolean; contributing: string | null };
  packageJson: { present: boolean; scripts: Record<string, string>; packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' };
  verificationCommands: string[];
  /** Proposed verification.setupCommands from the lockfile (empty without one). */
  setupCommands: string[];
  host: { cpus: number; memoryMiB: number; platform: string; arch: string };
}

const isFile = async (p: string) => (await stat(p).catch(() => null))?.isFile() ?? false;
const isDir = async (p: string) => (await stat(p).catch(() => null))?.isDirectory() ?? false;

/**
 * Leading `git` options for host-side git calls: never run an fsmonitor daemon, hooks, or a pager
 * from repository configuration while minions inspects or transfers the repo.
 */
export const HOST_GIT = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '--no-pager'];

/** Drops embedded credentials (`https://user:token@host/…`) from a remote URL; scp-style URLs are kept. */
export function sanitizeRemoteUrl(url: string | null): string | null {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (!u.username && !u.password) return url;
    if (u.protocol === 'ssh:') { u.password = ''; return u.toString(); } // ssh user name is not a secret
    u.username = ''; u.password = '';
    return u.toString();
  } catch { return url; }
}

/** Remotes of `repo` whose URL holds a password or, over HTTP, a user name (tokens are given as one); null: not readable. Never returns the URL. */
async function remotesWithPassword(repo: string): Promise<string[] | null> {
  const r = await gateGit(repo, ['config', '-z', '--get-regexp', '^remote\\..*\\.(push)?url$'], true);
  if (r.code > 1) return null;
  const hits = r.stdout.split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('\n')), l.slice(l.indexOf('\n') + 1)] as const).filter(([, url]) => {
    try { const u = new URL(url); return !!u.password || (!!u.username && /^https?:$/.test(u.protocol)); } catch { return false; } // scp-style: no password
  });
  return [...new Set(hits.map(([key]) => key.replace(/^remote\.(.*)\.(push)?url$/, '$1')))];
}

/** Why the remotes of `repo` are unsafe where agents can read its git config (the message names them, never the URL); null: they are fine. */
export async function remoteUrlProblem(repo: string): Promise<{ message: string; hint?: string } | null> {
  const remotes = await remotesWithPassword(repo);
  if (!remotes) return { message: `the remotes of ${repo} could not be read` };
  if (!remotes.length) return null;
  return { message: `the URL of remote ${remotes.join(', ')} contains a password or token, which agents could read`, hint: 'Use a credential helper or SSH: `git remote set-url <name> <url without it>`.' };
}

async function gitOut(runner: Runner, cwd: string, args: string[]): Promise<string | null> {
  const r = await runner('git', [...HOST_GIT, ...args], { cwd, allowFailure: true, timeoutMs: 15_000 });
  return r.code === 0 ? r.stdout.trim() || null : null;
}

function lockfileManager(files: Set<string>): Discovery['packageJson']['packageManager'] {
  if (files.has('pnpm-lock.yaml')) return 'pnpm';
  if (files.has('yarn.lock')) return 'yarn';
  if (files.has('bun.lockb') || files.has('bun.lock')) return 'bun';
  return 'npm';
}

/**
 * Proposed verification.setupCommands from the top-level lockfile (data only; nothing is run): the local
 * integrator's worktree has no node_modules, so without them every `tsc`/`vitest` exits 127 (task-136).
 */
export function proposeSetup(files: Set<string>): string[] {
  if (files.has('pnpm-lock.yaml')) return ['pnpm i --frozen-lockfile'];
  if (files.has('yarn.lock')) return ['yarn --immutable'];
  if (files.has('package-lock.json') || files.has('npm-shrinkwrap.json')) return ['npm ci'];
  return [];
}

/** Proposed verification commands from package.json script names (data only; nothing is run). */
export function proposeVerification(scripts: Record<string, string>, pm: Discovery['packageJson']['packageManager']): string[] {
  const out: string[] = [];
  const runScript = (name: string) => (pm === 'npm' ? `npm run ${name}` : `${pm} run ${name}`);
  for (const name of ['typecheck', 'lint']) if (scripts[name]) out.push(runScript(name));
  const t = scripts.test;
  if (t && !/no test specified/.test(t)) out.push(pm === 'npm' ? 'npm test' : `${pm} test`);
  return out;
}

export async function discover(repoPath: string, runner: Runner = run): Promise<Discovery> {
  const g = (args: string[]) => gitOut(runner, repoPath, args);
  const currentBranch = await g(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const originHead = await g(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const baseBranch = originHead?.replace(/^origin\//, '') || currentBranch || 'main';
  const remoteUrl = sanitizeRemoteUrl(await g(['config', '--get', 'remote.origin.url']));
  const status = await g(['status', '--porcelain', '--untracked-files=no']);
  const top = new Set(await readdir(repoPath).catch(() => [] as string[]));

  const contributing = ['CONTRIBUTING.md', 'CONTRIBUTING', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md'];
  let contributingPath: string | null = null;
  for (const c of contributing) if (await isFile(join(repoPath, c))) { contributingPath = c; break; }

  let scripts: Record<string, string> = {};
  const pkgPresent = top.has('package.json');
  if (pkgPresent) {
    try {
      const pkg = JSON.parse(await readFile(join(repoPath, 'package.json'), 'utf8')) as { scripts?: unknown };
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        scripts = Object.fromEntries(Object.entries(pkg.scripts as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
      }
    } catch { /* malformed package.json: treat as no scripts */ }
  }
  const packageManager = lockfileManager(top);

  return {
    repoPath,
    git: {
      currentBranch, baseBranch, remoteUrl,
      dirty: !!status,
      userName: await g(['config', '--get', 'user.name']),
      userEmail: await g(['config', '--get', 'user.email']),
    },
    instructions: {
      claudeMd: top.has('CLAUDE.md'), agentsMd: top.has('AGENTS.md'),
      claudeDir: await isDir(join(repoPath, '.claude')), contributing: contributingPath,
    },
    packageJson: { present: pkgPresent, scripts, packageManager },
    verificationCommands: proposeVerification(scripts, packageManager),
    setupCommands: proposeSetup(top),
    host: { cpus: cpus().length, memoryMiB: Math.floor(totalmem() / 1048576), platform: process.platform, arch: process.arch },
  };
}
