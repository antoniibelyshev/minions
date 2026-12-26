// Host runtime only (MINIONS_RUNTIME=host): hardening for git commands that minions runs in the agents'
// workspace clone. Some of them run OUTSIDE the Claude Code sandbox (`minions start` import/refresh,
// the branch export, delegated `minions work publish|approve`, and the unsandboxed hooks), while the
// workspace (.git/config, .git/info, .gitattributes, gitfiles) is agent-writable. Command-line `-c`
// values are read after the repository config, so they neutralize the repository settings that make
// git run programs or talk to other hosts:
//
// - hooks (core.hooksPath=/dev/null), fsmonitor, pager, askpass and ssh commands;
// - credential helpers: the inherited list is reset (`credential.helper=` empties it);
// - transports: everything but https (and local files/bundles where minions needs them) is denied;
//   network operations deny `file` too, so an insteadOf rewrite cannot reach a local repository with
//   an agent-chosen upload-pack/receive-pack;
// - clean/smudge/process filters: every driver defined outside the user's global config is emptied
//   (an empty command means "no filter"); attributes from the system and core.attributesFile are off;
// - core.worktree: GIT_WORK_TREE pins the work tree to the directory minions runs in;
// - no submodule recursion, no auto gc/maintenance; system config and inherited GIT_* variables are
//   dropped (GIT_CONFIG_NOSYSTEM, GIT_ATTR_NOSYSTEM).
//
// Residual: the filter list is read just before the command runs, so a concurrently running agent
// could race a new driver in between (the sandbox already denies sandboxed writes to <repo>/.git/config
// and minions denies Edit/Write there). In the container, only the allowlisted git of
// the local integration (allowlistedGit, at the end) uses it.
import { lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type RunResult } from '../core/exec.js';

export const isHostRuntime = (env: NodeJS.ProcessEnv = process.env) => env.MINIONS_RUNTIME === 'host';

// ---------------------------------------------------------------------------------------------------------
// Gate git (task-71). The git reads whose answer decides a gate: the scheduler's QA-requirement and edit-scope
// diffs, its ancestry check of a verifier's head, and the ref -> commit reads of the heads those gates are bound to.
// Workers can write the shared .git, so in both runtimes these reads ignore every history rewrite git
// would otherwise apply on read:
//
// - replace objects (refs/replace/*, GIT_REPLACE_REF_BASE): `git replace <head> <commit with the base's tree>`
//   would make the diff empty. GIT_NO_REPLACE_OBJECTS=1 and core.useReplaceRefs=false;
// - grafts (<git dir>/info/grafts, GIT_GRAFT_FILE), which GIT_NO_REPLACE_OBJECTS does not cover:
//   GIT_GRAFT_FILE=/dev/null. A graft giving the base the head as parent would empty `base...head`;
// - shallow boundaries (<git dir>/shallow): GIT_SHALLOW_FILE=/dev/null (minions never makes a workspace
//   shallow; a missing parent then fails the read, which every gate treats as fail closed);
// - commit-graph files (a stale or forged graph can lie about parents): core.commitGraph=false;
// - inherited GIT_* variables, the user's global and the system config and attributes: the allowlisted
//   environment (allowlistedGitEnv, at the end: GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM, HOME a path that does not exist);
// - repository config that runs programs or changes the output: hooks, fsmonitor, pager, attributes
//   file, external diff (the host hardening `-c` set plus the gate set, read after the repository config).
//
// Refs themselves stay agent-movable; the gates already treat local refs as hints only (see gateBases).

/** `-c` options of a gate read, on top of hardenedGitArgs (read after the repository config, so they win). */
const GATE_CONFIG = [
  'core.useReplaceRefs=false', 'core.commitGraph=false', 'core.attributesFile=/dev/null', 'core.excludesFile=/dev/null', 'core.hooksPath=/dev/null',
  'core.fsmonitor=false', 'core.pager=cat', 'diff.external=', 'diff.ignoreSubmodules=none', 'advice.graftFileDeprecated=false',
];

/** Leading arguments of a gate read (pure, tested). */
export function gateGitArgs(): string[] {
  const host = hardenedGitArgs();
  // hardenedGitArgs ends with --no-pager; keep it last.
  return [...host.slice(0, -1), ...GATE_CONFIG.flatMap((v) => ['-c', v]), '--no-pager'];
}

/**
 * HOME of the gate reads: a path that does not exist. Nothing under HOME is consulted anyway (no global
 * config, attributes or excludes file), so it needs no directory of its own.
 */
export const GATE_HOME = '/nonexistent/minions-gate-home';

/** Environment of a gate read: the allowlisted git environment, no replace objects, grafts or shallow file. */
export function gateGitEnv(base: NodeJS.ProcessEnv = process.env, home: string = GATE_HOME): NodeJS.ProcessEnv {
  const env = allowlistedGitEnv(base, { home });
  Object.assign(env, { GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', GIT_SHALLOW_FILE: '/dev/null' });
  return env;
}

export interface GateGitOptions { env?: NodeJS.ProcessEnv; run?: RawRun; timeoutMs?: number; home?: string }

/**
 * Runs one local, read-only gate git command (rev-parse, merge-base, diff of two commits) in `cwd`. Same
 * call shape as the workspace `git` (a GitFn), so the gates take it as their history reader.
 */
export function gateGit(cwd: string, args: string[], allowFailure = false, opts: GateGitOptions = {}): Promise<RunResult> {
  const runner = opts.run ?? ((c, a, o) => run(c, a, o));
  const env = gateGitEnv(opts.env ?? process.env, opts.home ?? GATE_HOME);
  return runner('git', [...gateGitArgs(), ...args], { cwd, env, allowFailure, timeoutMs: opts.timeoutMs ?? 120_000 });
}

/** Transports that are always denied (an agent-set `protocol.<name>.allow` must not re-enable them). */
const DENIED_PROTOCOLS = ['ssh', 'git', 'http', 'ext', 'fd', 'ftp', 'ftps', 'rsync', 'testgit'];

/** Subcommands that read or write the work tree (filters, core.worktree). */
const WORKTREE_CMDS = new Set(['merge', 'checkout', 'switch', 'restore', 'reset', 'status', 'worktree', 'diff', 'stash', 'add', 'commit', 'read-tree', 'apply', 'am', 'cherry-pick', 'rebase', 'pull', 'clean', 'mv', 'rm']);

/** First non-option argument (the subcommand). */
const subcommand = (args: string[]) => args.find((a) => !a.startsWith('-')) ?? '';

/** push / ls-remote, and fetch from an https URL: no local-file transport. */
export function isNetworkOp(args: string[]): boolean {
  const sub = subcommand(args);
  if (sub === 'push' || sub === 'ls-remote') return true;
  return sub === 'fetch' && args.some((a) => /^https?:\/\//i.test(a));
}

export interface HardeningOptions { network?: boolean }

/** Leading `-c` options for host-runtime git. */
export function hardenedGitArgs(opts: HardeningOptions = {}): string[] {
  const c: string[] = [
    'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.sshCommand=/usr/bin/false', 'core.askPass=/usr/bin/false',
    'core.pager=cat', 'core.attributesFile=/dev/null',
    'credential.helper=',
    'gc.auto=0', 'maintenance.auto=false',
    'submodule.recurse=false', 'fetch.recurseSubmodules=false', 'push.recurseSubmodules=no',
    'protocol.allow=never', 'protocol.https.allow=always', `protocol.file.allow=${opts.network ? 'never' : 'always'}`,
    ...DENIED_PROTOCOLS.map((p) => `protocol.${p}.allow=never`),
  ];
  return [...c.flatMap((v) => ['-c', v]), '--no-pager'];
}

/** Environment for host-runtime git: no inherited GIT_* / askpass variables, no system config or attributes. */
export function hardenedGitEnv(base: NodeJS.ProcessEnv = process.env, workTree?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith('GIT_') && k !== 'SSH_ASKPASS') env[k] = v;
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_PROTOCOL_FROM_USER: '0',
    GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false',
  });
  if (workTree) env.GIT_WORK_TREE = workTree;
  return env;
}

/** `filter.<name>.<var>` keys -> `-c` options that empty every driver not defined only in the global config. */
export function filterOverrides(configList: string): string[] {
  const names = new Set<string>();
  for (const line of configList.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const scope = line.slice(0, tab), key = line.slice(tab + 1).trim();
    const m = /^filter\.(.+)\.([^.]+)$/i.exec(key);
    if (!m || scope === 'global' || scope === 'system') continue;
    const name = m[1]!;
    if (/[=\n\r]/.test(name)) throw new MinionsError('POLICY_DENIED', 'The workspace git config defines a filter driver with an unsafe name; refusing to run git.', 'Inspect the workspace .git/config.');
    names.add(name);
  }
  return [...names].flatMap((n) => ['clean=', 'smudge=', 'process=', 'required=false'].flatMap((v) => ['-c', `filter.${n}.${v}`]));
}

export type RawRun = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; allowFailure: boolean; timeoutMs: number; signal?: AbortSignal }) => Promise<RunResult>;

/**
 * Runs `git args` in `cwd` with the host-runtime hardening. Work-tree commands also get the filter
 * overrides (read from the repository right before) and GIT_WORK_TREE=cwd when cwd is a work tree.
 */
export async function hardenedGit(cwd: string, args: string[], allowFailure: boolean, opts: { env?: NodeJS.ProcessEnv; run?: RawRun; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
  const runner = opts.run ?? ((c, a, o) => run(c, a, o));
  const base = opts.env ?? process.env;
  const lead = hardenedGitArgs({ network: isNetworkOp(args) });
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const signal = opts.signal ? { signal: opts.signal } : {};
  const sub = subcommand(args);
  let extra: string[] = [];
  let workTree: string | undefined;
  if (WORKTREE_CMDS.has(sub)) {
    const isWorkTree = await lstat(join(cwd, '.git')).then(() => true, () => false);
    if (isWorkTree) {
      workTree = cwd;
      const list = await runner('git', [...lead, 'config', '--show-scope', '--name-only', '--get-regexp', '^filter\\.'], { cwd, env: hardenedGitEnv(base), allowFailure: true, timeoutMs: 30_000, ...signal });
      // exit 1 = no filter keys; anything else means the config could not be read: fail closed.
      if (list.code !== 0 && list.code !== 1) {
        if (allowFailure) return list;
        throw new MinionsError('INTERNAL', `git config could not be read in ${cwd}: ${list.stderr.trim().slice(0, 300)}`);
      }
      extra = filterOverrides(list.stdout);
    }
  }
  return runner('git', [...lead, ...extra, ...args], { cwd, env: hardenedGitEnv(base, workTree), allowFailure, timeoutMs, ...signal });
}

// ---------------------------------------------------------------------------------------------------------
// Allowlisted git (task-68.3). The git calls a local integration depends on (isolated-git.ts) run in both
// runtimes with an environment built from an ALLOWLIST, never from the minions process environment: an agent
// invoking a minions command chooses that environment (GIT_COMMON_DIR, GIT_GRAFT_FILE, GIT_CONFIG_PARAMETERS,
// HOME/.gitconfig, XDG_CONFIG_HOME, ...). Only the locale, PATH, TZ and TMPDIR are kept; HOME is an empty
// directory the caller owns, no global or system config or attributes are read, and the only GIT_*
// variables are the ones set here (hardenedGitEnv plus GIT_CONFIG_GLOBAL, GIT_NO_REPLACE_OBJECTS,
// GIT_OPTIONAL_LOCKS). The host runtime adds the hardened `-c` options as for every host git call.

/** Variables an allowlisted git call keeps from the caller's environment; everything else is dropped. */
const ALLOWED_ENV = new Set(['PATH', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR']);
const ALLOWED_ENV_PREFIXES = ['LC_'];

export interface AllowlistedGitEnvOptions {
  /** An empty directory owned by the caller: git's HOME (no ~/.gitconfig, ~/.config/git/*). */
  home: string;
}

/** Environment of an allowlisted git call (see above). `base` is only read for the allowlisted names. */
export function allowlistedGitEnv(base: NodeJS.ProcessEnv, opts: AllowlistedGitEnvOptions): NodeJS.ProcessEnv {
  if (!isAbsolute(opts.home)) throw new MinionsError('INTERNAL', `allowlisted git: HOME must be an absolute path: ${JSON.stringify(opts.home)}`);
  const kept: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (ALLOWED_ENV.has(k) || ALLOWED_ENV_PREFIXES.some((p) => k.startsWith(p))) kept[k] = v;
  }
  kept.HOME = opts.home;
  // hardenedGitEnv drops every GIT_* (none is kept above anyway) and adds GIT_CONFIG_NOSYSTEM, GIT_ATTR_NOSYSTEM,
  // no prompts and no askpass.
  const env = hardenedGitEnv(kept);
  Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' });
  // The container keeps git's default protocol policy (a local origin stays usable, as for every container
  // git call); the host pins every protocol.*.allow on the command line instead.
  if (!isHostRuntime(base)) delete env.GIT_PROTOCOL_FROM_USER;
  return env;
}

export interface AllowlistedGitOptions extends AllowlistedGitEnvOptions {
  /** Where the allowlisted names are read from (default process.env). */
  env?: NodeJS.ProcessEnv;
  run?: RawRun; timeoutMs?: number; signal?: AbortSignal;
}

/** Runs `git args` in `cwd` with the allowlisted environment (and, on the host, the hardened `-c` options). */
export function allowlistedGit(cwd: string, args: string[], allowFailure: boolean, opts: AllowlistedGitOptions): Promise<RunResult> {
  const runner = opts.run ?? ((c, a, o) => run(c, a, o));
  const base = opts.env ?? process.env;
  const env = allowlistedGitEnv(base, opts);
  const lead = isHostRuntime(base) ? hardenedGitArgs({ network: isNetworkOp(args) }) : [];
  return runner('git', [...lead, ...args], { cwd, env, allowFailure, timeoutMs: opts.timeoutMs ?? 120_000, ...(opts.signal ? { signal: opts.signal } : {}) });
}
