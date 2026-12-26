// `minions auth show|set` (host only) for the Claude subscription login and its headless token; token values are never printed.
import { isAbsolute, resolve } from 'node:path';
import { Option, type Command } from 'commander';
import { action, globalOpts, requireMode } from '../core/cli-helpers.js';
import { MinionsError } from '../core/errors.js';
import { parseWith } from '../core/fsutil.js';
import { emit, redact } from '../core/output.js';
import { CONTAINER, defaultsPath, projectPaths } from '../core/paths.js';
import {
  ClaudeAuthSchema, authOf, checkUrl, loadDefaults, parseEnvPairs, removeKeyFile, saveDefaults, summarize,
  type AuthSummary, type ClaudeAuth, type Runner,
} from './auth.js';
import {
  checkClaudeTokenFormat, claudeHeadlessCredentialStatus, provisionClaudeHeadlessToken, removeClaudeHeadlessToken,
  type ClaudeHeadlessCredentialStatus, type ClaudeTokenKind,
} from './credentials.js';
import { projectJsonBytes, refreshDerived, writeGenerated } from './install.js';
import { loadEffectiveConfig, loadHostProject, type ProjectJson } from './project.js';
import { projectForPath } from './registry.js';
import { SECRET_FILE_MODE } from './secrets-access.js';

export interface AuthSetFlags {
  env?: string[];
  baseUrl?: string;
  global?: boolean;
  yes?: boolean;
  /** login: also store a headless token (`claude setup-token`) for minions-launched headless runs (task-96). */
  headlessToken?: boolean;
  /** login: delete the stored headless token. */
  removeHeadlessToken?: boolean;
  /** With --headless-token: read it from piped stdin instead of the hidden prompt. */
  stdin?: boolean;
}

/** Builds and validates a ClaudeAuth from `auth set` arguments. */
export function buildAuth(method: string, o: AuthSetFlags): ClaudeAuth {
  if (method !== 'login') throw new MinionsError('INVALID_CONFIG', `Unknown method "${method}".`, 'The only method is the subscription login: `minions auth set login`.');
  const extraEnv = parseEnvPairs(o.env ?? []);
  if (o.baseUrl !== undefined) checkUrl(o.baseUrl, '--base-url');
  if (o.headlessToken && o.removeHeadlessToken) throw new MinionsError('INVALID_CONFIG', 'Use --headless-token or --remove-headless-token, not both.');
  if (o.stdin && !o.headlessToken) throw new MinionsError('INVALID_CONFIG', '--stdin applies only with --headless-token.');
  const env = { ...(o.baseUrl !== undefined ? { ANTHROPIC_BASE_URL: o.baseUrl } : {}), ...extraEnv };
  return parseWith(ClaudeAuthSchema, { method, ...(Object.keys(env).length ? { env } : {}) }, 'auth set');
}

/** The headless-token part of an `auth set login` plan (task-96). Never the token. */
export interface HeadlessTokenPlan {
  action: 'store' | 'remove';
  /** Host-side materialized copy (in the bind-mounted secrets dir). */
  file: string;
  /** Where `minions coordinator live-run` reads it inside the container. */
  containerPath: string;
}

export interface AuthPlan {
  scope: 'project' | 'global';
  projectId: string | null;
  auth: AuthSummary;
  hostReads: string;
  headlessToken: HeadlessTokenPlan | null;
  writes: string[];
  notes: string[];
}

export function authPlan(a: ClaudeAuth, projectId: string | null, headless: HeadlessTokenPlan['action'] | null = null): AuthPlan {
  const paths = projectId ? projectPaths(projectId) : null;
  const notes: string[] = [];
  const headlessToken = headless && paths ? { action: headless, file: paths.claudeHeadlessTokenFile, containerPath: CONTAINER.claudeHeadlessTokenFile } : null;
  if (headlessToken?.action === 'store') {
    notes.push('The headless token is stored in the host credential store and copied (0600) into the secrets dir; only `minions coordinator live-run` reads it, and passes it to its claude in the environment, never in argv.');
    notes.push('Like the other mounted secrets it is readable by processes in the container; the worker hooks refuse tool calls that name the secrets dir.');
  }
  if (projectId) notes.push('`minions start` applies the new settings.');
  else notes.push('Applies to projects created by `minions init` from now on; existing projects keep their setting.');
  return {
    scope: projectId ? 'project' : 'global',
    projectId,
    auth: summarize(a),
    hostReads: 'nothing (no key is provisioned)',
    headlessToken,
    writes: projectId ? [paths!.projectJson,
      ...(headlessToken?.action === 'store' ? ['host credential store (Keychain, Secret Service or a 0600 file)', `${headlessToken.file} (${SECRET_FILE_MODE.toString(8).padStart(4, '0')})`] : []),
      ...(headlessToken?.action === 'remove' ? [`host credential store and ${headlessToken.file} (removed)`] : [])] : [defaultsPath()],
    notes,
  };
}

const envLines = (env: Record<string, string>) => Object.entries(env).map(([k, v]) => `${k}=${v}`).join(', ') || 'none';

export function formatAuthPlan(p: AuthPlan): string {
  const L = [`Claude authorization ${p.scope === 'global' ? 'default for new projects' : `for project ${p.projectId}`}: ${p.auth.method}`];
  L.push(`  host reads: ${p.hostReads}`);
  L.push(`  env: ${envLines(p.auth.env)}`);
  if (p.headlessToken) L.push(`  headless token (live runs): ${p.headlessToken.action === 'store' ? `store; mounted at ${p.headlessToken.containerPath}` : 'remove'}`);
  L.push(`  writes: ${p.writes.join(', ')}`);
  for (const n of p.notes) L.push(`  note: ${n}`);
  return L.join('\n');
}

export interface AuthSetResult {
  dryRun: boolean;
  applied: boolean;
  plan: AuthPlan;
  removedKeyFile?: boolean;
  /** The headless token step (never the token). */
  headless?: { stored: boolean; removed: boolean; kind: ClaudeTokenKind | null; envName: string | null; backend: string | null; appliedToRunningContainer: boolean; restartRequired: boolean } | null;
  warnings: string[];
}

export interface AuthDeps {
  cwd: string; runner?: Runner; env?: NodeJS.ProcessEnv; confirm?: (plan: string) => Promise<boolean>;
  /** Reads the headless token (hidden prompt or piped stdin; never argv). Required for --headless-token. */
  readHeadlessToken?: (o: { stdin: boolean }) => Promise<string>;
  /** Copies the provisioned secrets into a running container's mount; how the container stands. */
  applySecrets?: (projectId: string) => Promise<'mounted' | 'restart-required' | 'not-running'>;
}

export async function runAuthSet(method: string, o: AuthSetFlags & { dryRun?: boolean }, deps: AuthDeps): Promise<AuthSetResult> {
  const a = buildAuth(method, o);
  const headless = o.headlessToken ? 'store' : o.removeHeadlessToken ? 'remove' : null;
  if (headless && o.global) throw new MinionsError('INVALID_CONFIG', 'The headless token is per project: run `minions auth set login --headless-token` inside the project, without --global.');
  const ref = o.global ? null : await projectForPath(deps.cwd);
  const plan = authPlan(a, ref?.projectId ?? null, headless);
  const warnings: string[] = [];
  if (o.dryRun) return { dryRun: true, applied: false, plan, warnings };
  // Read and check the token before anything changes, so a mistyped token leaves the setting as it was.
  let token: string | null = null;
  if (headless === 'store') {
    if (o.stdin && !o.yes) throw new MinionsError('PRECONDITION', '--stdin carries the token, so it cannot also answer the confirmation.', 'Add --yes (check the plan first with --dry-run).');
    if (!deps.readHeadlessToken) throw new MinionsError('PRECONDITION', 'No way to read the headless token here.', 'Run `minions auth set login --headless-token` in a terminal, or pipe it with --stdin.');
    token = checkClaudeTokenFormat(await deps.readHeadlessToken({ stdin: !!o.stdin })).token;
  }
  if (!o.yes) {
    const ok = deps.confirm ? await deps.confirm(formatAuthPlan(plan)) : false;
    if (!ok) throw new MinionsError('PRECONDITION', 'Not confirmed; nothing was changed.', 'Pass --yes to apply non-interactively, or --dry-run to only show the plan.');
  }
  if (!ref) {
    await saveDefaults({ ...(await loadDefaults()), claudeAuth: a });
    return { dryRun: false, applied: true, plan, warnings };
  }
  const project = { ...(await loadHostProject(ref.projectId)), claudeAuth: a };
  await writeGenerated(project.projectId, projectPaths(project.projectId).projectJson, projectJsonBytes(project));
  const eff = await loadEffectiveConfig(project);
  warnings.push(...await refreshDerived(project, eff.config));
  const result: AuthSetResult = { dryRun: false, applied: true, plan, warnings, removedKeyFile: await removeKeyFile(project.projectId) };
  if (headless) {
    const h: NonNullable<AuthSetResult['headless']> = { stored: false, removed: false, kind: null, envName: null, backend: null, appliedToRunningContainer: false, restartRequired: false };
    if (token) {
      const s = await provisionClaudeHeadlessToken({ projectId: project.projectId, token, repoPath: ref.repoPath, runner: deps.runner, env: deps.env });
      Object.assign(h, { stored: true, kind: s.kind, envName: s.envName, backend: s.backend });
    } else {
      const r = await removeClaudeHeadlessToken(project.projectId, deps.runner);
      Object.assign(h, { removed: r.removed, backend: r.backend });
    }
    const vis = deps.applySecrets ? await deps.applySecrets(project.projectId).catch(() => 'not-running' as const) : 'not-running';
    h.appliedToRunningContainer = vis === 'mounted';
    h.restartRequired = vis === 'restart-required';
    result.headless = h;
  }
  return result;
}

/**
 * Records the CLAUDE_CONFIG_DIR of the shell that runs `minions start` or `minions setup`, so the
 * host service starts the team with it. The first one becomes the host-wide default; a project started with another one
 * keeps it in its project.json. Returns the project as stored and what changed (null: nothing was written).
 */
export async function recordClaudeDir(project: ProjectJson, env: NodeJS.ProcessEnv = process.env): Promise<{ project: ProjectJson; recorded: string | null }> {
  const raw = env.CLAUDE_CONFIG_DIR;
  if (!raw || !isAbsolute(raw)) return { project, recorded: null };
  const dir = resolve(raw);
  const defaults = await loadDefaults();
  const first = !defaults.claude?.configDir;
  if (first) await saveDefaults({ ...defaults, claude: { configDir: dir } });
  const own = first || defaults.claude?.configDir === dir ? undefined : dir;
  if (own === project.claudeConfigDir) return { project, recorded: first ? `${dir} (host-wide default)` : null };
  const { claudeConfigDir: _, ...rest } = project;
  const next: ProjectJson = own ? { ...rest, claudeConfigDir: own } : rest;
  await writeGenerated(project.projectId, projectPaths(project.projectId).projectJson, projectJsonBytes(next));
  return { project: next, recorded: `${dir} (${own ? 'this project' : 'host-wide default'})` };
}

export interface AuthShowResult {
  scope: 'project' | 'global';
  projectId: string | null;
  explicit: boolean;
  auth: AuthSummary;
  globalDefault: AuthSummary | null;
  /** The headless Claude token of the login method (presence, kind, file mode; never the token). Null for --global. */
  headless: ClaudeHeadlessCredentialStatus | null;
}

export async function runAuthShow(o: { global?: boolean }, deps: AuthDeps): Promise<AuthShowResult> {
  const defaults = await loadDefaults();
  if (o.global) {
    return { scope: 'global', projectId: null, explicit: !!defaults.claudeAuth, auth: summarize(defaults.claudeAuth ?? { method: 'login' }), globalDefault: null, headless: null };
  }
  const { projectId } = await projectForPath(deps.cwd);
  const project = await loadHostProject(projectId);
  const a = authOf(project);
  return {
    scope: 'project', projectId, explicit: !!project.claudeAuth,
    auth: summarize(a),
    globalDefault: defaults.claudeAuth ? summarize(defaults.claudeAuth) : null,
    headless: await claudeHeadlessCredentialStatus(projectId, { runner: deps.runner })
      .catch((e): ClaudeHeadlessCredentialStatus => ({ state: 'invalid', detail: `could not check (${redact(String((e as Error).message ?? e)).split('\n')[0]})` })),
  };
}

export function formatAuthShow(r: AuthShowResult): string {
  const L = [`Claude authorization (${r.scope === 'global' ? 'global default for new projects' : `project ${r.projectId}`}): ${r.auth.method}${r.explicit ? '' : ' [default]'}`];
  L.push(`  source: ${r.auth.source}`);
  L.push(`  env: ${envLines(r.auth.env)}`);
  if (r.globalDefault) L.push(`  global default: ${r.globalDefault.method}`);
  if (r.headless) {
    L.push(`  headless token (live runs in a fresh config dir): ${r.headless.state} — ${r.headless.detail}${r.headless.state === 'ok' ? '' : ' (store one: `claude setup-token`, then `minions auth set login --headless-token`)'}`);
  }
  return L.join('\n');
}

const collect = (v: string, prev: string[] = []) => [...prev, v];

/**
 * Registers the `minions auth …` group with the Claude subcommands (show/set) and returns it,
 * so host credential subcommands (telegram, remove) join the same group. `confirm` prints the plan and asks (TTY only).
 */
export function registerAuth(program: Command, confirm: (plan: string) => Promise<boolean>, io: Pick<AuthDeps, 'readHeadlessToken' | 'applySecrets'> = {}): Command {
  const auth = program.command('auth').description('Claude authorization (show/set), the host-held Telegram credential of this project, and the host-wide publisher bot');

  auth.command('show')
    .description('Show the method, runtime env (masked) and headless token status; never the token')
    .option('--global', 'show the global default for new projects')
    .action(action(async (o: { global?: boolean }, cmd: Command) => {
      requireMode('host');
      emit(await runAuthShow(o, { cwd: process.cwd() }), { json: globalOpts(cmd).json, human: formatAuthShow });
    }));

  auth.command('set <method>')
    .description('Set Claude authorization: login (the Claude subscription login on this Mac)')
    .option('--env <NAME=VALUE>', 'extra runtime env, e.g. ANTHROPIC_BASE_URL (repeatable)', collect)
    .option('--base-url <url>', 'ANTHROPIC_BASE_URL for the runtime')
    .option('--headless-token', 'login: also store a `claude setup-token` token for minions-launched headless runs (prompted without echo)')
    .option('--remove-headless-token', 'login: delete the stored headless token')
    .option('--stdin', 'with --headless-token: read the token from piped stdin (needs --yes)')
    .option('--global', 'set the default for new projects (<MINIONS_HOME>/defaults.json)')
    .option('--dry-run', 'show the plan without changing anything')
    .addOption(new Option('-y, --yes', 'apply without asking'))
    .action(action(async (method: string, o: AuthSetFlags & { dryRun?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      const r = await runAuthSet(method, o, { cwd: process.cwd(), confirm: json ? undefined : confirm, ...io });
      emit(r, { json, human: (d: AuthSetResult) => [
        formatAuthPlan(d.plan),
        d.dryRun ? 'Dry run: nothing was changed.' : 'Saved.',
        ...(d.removedKeyFile ? ['Removed the previously provisioned key file.'] : []),
        ...(d.headless?.stored ? [`Stored the headless Claude token (${d.headless.kind}, value not shown) in ${d.headless.backend}; headless runs get it as ${d.headless.envName}. ${d.headless.appliedToRunningContainer ? `Updated ${CONTAINER.claudeHeadlessTokenFile} in the running runtime.` : d.headless.restartRequired ? 'The running runtime does not have it yet; run `minions start`.' : `It is mounted at ${CONTAINER.claudeHeadlessTokenFile} on the next \`minions start\`.`}`] : []),
        ...(d.headless && !d.headless.stored ? [d.headless.removed ? 'Removed the headless Claude token.' : 'No headless Claude token was stored.'] : []),
        ...d.warnings.map((w) => `warning: ${w}`),
        ...(!d.dryRun && d.plan.scope === 'project' ? ['Run `minions start` to apply it to the runtime.'] : []),
      ].join('\n') });
    }));

  return auth;
}
