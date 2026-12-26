// Host-controlled Claude authorization (project.json `claudeAuth`, <MINIONS_HOME>/defaults.json).
//
// The only method is `login`: the owner's Claude Code login on this Mac, with an optional headless token (credentials.ts).
// This setting lives only in host-side files, never in a repository.
import { constants, readFileSync } from 'node:fs';
import { access, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { MinionsError } from '../core/errors.js';
import type { RunOptions, RunResult } from '../core/exec.js';
import { readJsonIfExists, writeJson } from '../core/fsutil.js';
import { prepareSecretsDir } from './secrets-access.js';
import { defaultsPath, projectPaths } from '../core/paths.js';

export type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Env names a claudeAuth.env entry may not set: secrets never go in env, and runtime basics stay fixed. */
const RESERVED_ENV = new Set([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
  'HOME', 'PATH', 'LANG', 'LC_ALL', 'TERM', 'USER', 'SHELL', 'npm_config_cache', 'XDG_CACHE_HOME',
  'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
]);
/** Prefixes claudeAuth.env may not set either (runtime variables, git config/programs, dynamic linker). */
const RESERVED_ENV_PREFIXES = ['MINIONS_', 'GIT_', 'DYLD_', 'SSH_'];
const envName = z.string().regex(ENV_NAME, 'must be an environment variable name');
const EnvSchema = z.record(envName, z.string().max(4096));

const common = {
  /** Extra runtime environment (non-secret, e.g. ANTHROPIC_BASE_URL). Values are masked in output. */
  env: EnvSchema.optional(),
  /** Ignored: the loopback rewrite for Docker is gone; kept so an older project.json still parses. */
  rewriteLoopback: z.boolean().optional(),
};

export const ClaudeAuthSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('login'), ...common }).strict(),
  /** Removed key methods: an older file still parses, so `minions auth set login` can replace the setting; requireLoginAuth refuses it. */
  z.object({ method: z.enum(['api-key', 'helper']), ...common }),
]).superRefine((a, ctx) => {
  for (const k of Object.keys(a.env ?? {})) {
    if (RESERVED_ENV.has(k) || RESERVED_ENV_PREFIXES.some((p) => k.startsWith(p))) ctx.addIssue({ code: 'custom', path: ['env', k], message: 'reserved: cannot be set through claudeAuth.env (secrets never go in env)' });
  }
});
export type ClaudeAuth = z.infer<typeof ClaudeAuthSchema>;

export const DEFAULT_AUTH: ClaudeAuth = { method: 'login' };
export const authOf = (p: { claudeAuth?: ClaudeAuth }): ClaudeAuth => p.claudeAuth ?? DEFAULT_AUTH;

export const removedAuthText = (a: ClaudeAuth) => `The Claude authorization method "${a.method}" was removed; every project runs on the subscription login.`;
export const REMOVED_AUTH_HINT = 'Run `minions auth set login`, then `minions start` (log in once with `claude` and /login if you are not logged in).';
/** Refuses a project whose stored method is a removed key method. */
export function requireLoginAuth(a: ClaudeAuth): void {
  if (a.method !== 'login') throw new MinionsError('AUTH_REQUIRED', removedAuthText(a), REMOVED_AUTH_HINT);
}

// ---------------------------------------------------------------- env handling

/** Masks an env value for display: URLs keep scheme+host:port, everything else is hidden. */
export function maskValue(value: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^@/?#]*@)?([^/?#]*)(.*)$/i.exec(value);
  if (m) return `${m[1]}${m[2]}${m[3] ? '/***' : ''}`;
  return value ? '***' : '';
}
export const maskEnv = (env: Record<string, string>) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, maskValue(v)]));

/** Parses `K=V` pairs (repeatable --env). */
export function parseEnvPairs(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const i = p.indexOf('=');
    const k = i > 0 ? p.slice(0, i) : '';
    if (!ENV_NAME.test(k)) throw new MinionsError('INVALID_CONFIG', `--env expects NAME=VALUE (got "${k || p.slice(0, 40)}=…").`);
    out[k] = p.slice(i + 1);
  }
  return out;
}

export function checkUrl(u: string, what: string): string {
  let parsed: URL;
  try { parsed = new URL(u); } catch { throw new MinionsError('INVALID_CONFIG', `${what} is not a valid URL.`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new MinionsError('INVALID_CONFIG', `${what} must be an http(s) URL.`);
  return u;
}

/** PATH lookup only (never executes the command). */
export async function resolveOnPath(cmd: string, pathEnv: string | undefined = process.env.PATH): Promise<string | null> {
  const ok = async (p: string) => { try { await access(p, constants.X_OK); return (await stat(p)).isFile(); } catch { return false; } };
  if (cmd.includes('/')) return isAbsolute(cmd) && await ok(cmd) ? cmd : null;
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (dir && await ok(join(dir, cmd))) return join(dir, cmd);
  }
  return null;
}

// ---------------------------------------------------------------- defaults.json

/** A recorded Claude config dir (project.json `claudeConfigDir`, defaults.json `claude.configDir`). */
export const ClaudeDirSchema = z.string().startsWith('/', 'must be an absolute path or start with ~/');

/** Host-wide defaults for new projects (`minions defaults`). `runtime` (docker|host) is host-only, like claudeAuth. */
export const DefaultsSchema = z.object({
  claudeAuth: ClaudeAuthSchema.optional(),
  /** Ignored on read (host-only-runtime.md H2: the host runtime is the only one); kept so older files still parse. */
  runtime: z.enum(['docker', 'host']).optional(),
  /** Author of agent commits; wins over the repository's git config at init. */
  git: z.object({ name: z.string().min(1).optional(), email: z.string().min(1).optional() }).strict().optional(),
  /** Telegram user id that a new project's bot allowlists on its first start (no pairing). */
  telegram: z.object({
    owner: z.string().regex(/^\d{1,20}$/, 'must be a numeric Telegram user id').optional(),
    /** The forum group the host service serves (topic-hub.ts); absent: no group is bound. */
    group: z.string().regex(/^-\d{1,20}$/, 'must be a numeric Telegram group id').optional(),
  }).strict().optional(),
  /** The `login` method: the CLAUDE_CONFIG_DIR of the owner's shell (recordClaudeDir); a project.json `claudeConfigDir` overrides it. */
  claude: z.object({ configDir: ClaudeDirSchema.optional() }).strict().optional(),
  /** Where `new project <name>` creates repositories (new-project.ts); absent: ~/projects. */
  projects: z.object({ dir: z.string().startsWith('/', 'must be an absolute path or start with ~/').optional() }).strict().optional(),
}).strict();
export type Defaults = z.infer<typeof DefaultsSchema>;
export const loadDefaults = async (): Promise<Defaults> => (await readJsonIfExists(defaultsPath(), DefaultsSchema)) ?? {};
export async function saveDefaults(d: Defaults): Promise<void> { await writeJson(defaultsPath(), d, { mode: 0o600 }); }

/**
 * The recorded CLAUDE_CONFIG_DIR of the project's team: its own, else the host-wide default. Null when none is recorded.
 * Synchronous: hostRuntimeEnv puts it into every runtime environment.
 */
export function recordedClaudeDir(p: { claudeConfigDir?: string }): string | null {
  if (p.claudeConfigDir) return p.claudeConfigDir;
  try { return DefaultsSchema.parse(JSON.parse(readFileSync(defaultsPath(), 'utf8'))).claude?.configDir ?? null; } catch { return null; }
}

// ---------------------------------------------------------------- description (never contains secrets)

export const expandHome = (p: string) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);
export const projectsDir = (d: Defaults) => d.projects?.dir ?? expandHome('~/projects');

/** `runtime`: the project's runtime; `login` means the host's own Claude Code login in the host runtime. */
export function describeSource(a: ClaudeAuth, runtime: 'docker' | 'host' = 'host'): string {
  if (a.method !== 'login') return `${removedAuthText(a)} ${REMOVED_AUTH_HINT}`;
  return runtime === 'host'
    ? 'your Claude Code login on this Mac (host runtime: no key handoff; `claude` and /login once if not logged in)'
    : 'interactive /login inside the container (state in the project claude volume)';
}

export interface AuthSummary {
  method: ClaudeAuth['method'];
  source: string;
  env: Record<string, string>;
}

export const summarize = (a: ClaudeAuth, runtime: 'docker' | 'host' = 'host'): AuthSummary => ({ method: a.method, source: describeSource(a, runtime), env: maskEnv(a.env ?? {}) });

/** Creates projects/<id>/secrets (0700). */
export async function ensureSecretsDir(projectId: string): Promise<string> {
  const dir = projectPaths(projectId).secretsDir;
  await prepareSecretsDir(dir);
  return dir;
}

/** Deletes the key file an older minions wrote for a removed key method. */
export async function removeKeyFile(projectId: string): Promise<boolean> {
  const f = projectPaths(projectId).apiKeyFile;
  const had = await stat(f).then(() => true, () => false);
  await rm(f, { force: true });
  return had;
}
