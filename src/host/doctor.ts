// `minions doctor`: host, host runtime, and configuration readiness. Never prints secrets.
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFERRED_FEATURES, listUnavailable } from '../config/resolve.js';
import { can } from '../config/capabilities.js';
import { autoMergeConfigReasons } from '../config/delivery.js';
import { isMinionsError } from '../core/errors.js';
import { run } from '../core/exec.js';
import { redact } from '../core/output.js';
import { VERSION } from '../core/version.js';
import { DEFAULT_REFRESH_MINUTES, authOf, describeSource, expandHome, isKeyAuth, maskValue, recordedClaudeDir, resolveOnPath, secretStatus, type ClaudeAuth } from './auth.js';
import type { MinionsConfig } from '../config/schema.js';
import { clearStaleSecrets, telegramCredentialStatus, type TelegramCredentialStatus } from './credentials.js';
import type { Runner } from '../core/exec.js';
import { telegramDoctorCheck } from '../telegram/probe.js';
import { fastPathHint } from '../backlog/taskfile.js';
import { resolveChannel, type ChannelResolution } from '../telegram/channel.js';
import { configDirChanged, waitingText, withConfigDir, type CoordinatorReady } from '../runtime/coordinator-ready.js';
import { DOCKER_RUNTIME_REFUSED, dockerMigrationHint, loadEffectiveConfig, loadProjectJson } from './project.js';
import { mergeOverlay, projectOverlayText } from './control-overlay.js';
import type { EffectiveConfig } from '../config/resolve.js';
import { checkPlugin, pluginMismatch, type PluginCheck } from './install.js';
import { remoteUrlProblem } from './discovery.js';
import { projectForPath } from './registry.js';
import { ownerRepoProblem } from './transfer.js';
import { realStatusAllOps, type StatusAllProject } from './status-all.js';
import { displayText } from '../core/control-chars.js';
import { serviceHost, serviceState, type ServiceHost } from './publisher-service.js';
import { publishingChecks, serverChecks, type PublishCheck } from './publisher-cli.js';
import { harnessChecks, harnessSkipChecks, parseWorkProbe } from './harness-checks.js';
import { hostOrphanHelperCheck, listHelperProcesses, type HelperProcess } from './helper-orphans.js';
import { harnessView } from '../runtime/sandbox/probe.js';
import { hostHardeningFromEnv } from '../runtime/coordinator.js';
import { gateRefusal, seatbeltGate } from '../runtime/gate-sandbox.js';
import { runtimePaths } from '../runtime/paths.js';
import { ISOLATION_FIX, isolationStatus } from '../runtime/isolation.js';
import { HANG_GUARD_TIMEOUT_TEST, hangGuarded } from '../runtime/hook-guard.js';
import { HostRuntime, ensureHostWorktreesDir, hostTools, hostWorktreesDirState, prepareHostRuntime, runtimeOf, type WorktreesDirState } from './runtime.js';
import type { ProjectJson } from './project.js';
import { projectPaths } from '../core/paths.js';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'unavailable';
export interface Check { name: string; status: CheckStatus; detail: string; hint?: string }
export interface DoctorReport { healthy: boolean; projectId: string | null; checks: Check[] }

const short = (s: string) => redact(s.trim().split('\n').slice(-1)[0] ?? '').slice(0, 300);

export function nodeVersionOk(v: string): boolean {
  const [maj = 0, min = 0] = v.replace(/^v/, '').split('.').map(Number);
  return maj > 22 || (maj === 22 && min >= 13);
}

type Add = (name: string, status: CheckStatus, detail: string, hint?: string) => void;

/** Host-side auth checks that need no runtime: method, secret file, helper/source resolvable. */
export async function hostAuthChecks(projectId: string, a: ClaudeAuth, add: Add): Promise<void> {
  add('claude.auth.method', 'ok', `${a.method}${a.preset ? ` (${a.preset})` : ''}: ${describeSource(a, 'host')}`);
  if (!isKeyAuth(a)) return;
  const s = await secretStatus(projectId);
  const limit = a.method === 'helper' ? 2 * (a.refreshMinutes ?? DEFAULT_REFRESH_MINUTES) : null;
  if (!s.present) add('claude.auth.secret', 'warn', 'key file not provisioned yet', '`minions start` or `minions auth refresh` provisions it.');
  else if (s.mode !== '0600') add('claude.auth.secret', 'warn', `key file mode ${s.mode} (expected 0600)`, 'Run `minions auth refresh` to rewrite it.');
  else if (limit !== null && (s.ageMinutes ?? 0) > limit) add('claude.auth.secret', 'warn', `key file is ${s.ageMinutes} min old (refresh every ${limit / 2} min)`, 'Run `minions auth refresh`.');
  else add('claude.auth.secret', 'ok', `key file present (0600), refreshed ${s.updatedAt}`);
  if (a.method === 'helper') {
    const p = await resolveOnPath(a.command[0]!);
    add('claude.auth.helper', p ? 'ok' : 'fail', p ? `helper \`${a.command[0]}\` resolves to ${p}` : `helper \`${a.command[0]}\` not found on PATH`,
      p ? undefined : a.preset === 'jbcentral' ? 'Install JetBrains Central on the host and make sure `central` is on PATH.' : 'Fix the command with `minions auth set helper`.');
  } else if (a.source.type === 'env') {
    add('claude.auth.source', process.env[a.source.name] ? 'ok' : 'warn', `${a.source.name} ${process.env[a.source.name] ? 'is set' : 'is not set'} in this shell`);
  } else if (a.source.type === 'file') {
    const st = await stat(expandHome(a.source.path)).catch(() => null);
    add('claude.auth.source', st?.isFile() ? 'ok' : 'fail', st?.isFile() ? `key file ${a.source.path} exists` : `key file ${a.source.path} not found`);
  }
}

/**
 * Local integration part of merge.readiness: off (opt-in), ready, or enabled with the reasons it cannot be used
 * (docs/design/local-auto-integration.md).
 */
export function autoMergeReadiness(
  config: Pick<MinionsConfig, 'delivery'> & Partial<Pick<MinionsConfig, 'verification' | 'capabilities' | 'sensitivePaths'>>,
): { ready: boolean; enabled: boolean; reasons: string[]; detail: string } {
  const enabled = config.delivery.merge === 'auto-when-eligible';
  if (!enabled) return { ready: false, enabled, reasons: [], detail: `local integration off: approved tasks end delivered and the coordinator merges them (opt-in: delivery.merge "auto-when-eligible" or \`minions setup\`; currently "${config.delivery.merge}")` };
  const why = autoMergeConfigReasons(config);
  if (why.length) return { ready: false, enabled, reasons: why, detail: `local integration enabled but not usable: ${why.join('; ')}` };
  const ask = config.capabilities && config.sensitivePaths ? can({ capabilities: config.capabilities, sensitivePaths: config.sensitivePaths }, 'base.merge') === 'ask' : false;
  const cmds = config.verification?.commands ?? [];
  return { ready: true, enabled, reasons: [], detail: `local integration ready: the runtime merges each approved head, runs the verification (${cmds.join(', ')}) on the merged tree and lands it on the base when it passes${ask ? '; base.merge "ask": each landing needs your approval in Telegram (publisher bot) or \`minions work approve <taskId> --head <sha>\` on the host' : '; sensitive paths need your approval in Telegram (publisher bot) or \`minions work approve <taskId> --head <sha>\` on the host'}` };
}

/** merge.readiness: local integration off, ready, or enabled-but-not-usable with reasons. Nothing is ever pushed. */
export function mergeReadiness(
  config: (Pick<MinionsConfig, 'delivery'> & Partial<Pick<MinionsConfig, 'verification' | 'capabilities' | 'sensitivePaths'>>) | null,
): [CheckStatus, string, string?] {
  if (!config) return ['unavailable', 'configuration not loaded; local integration not evaluated'];
  const am = autoMergeReadiness(config);
  if (am.enabled && am.ready) return ['ok', `local delivery (nothing is pushed); ${am.detail}`];
  if (am.enabled) return ['warn', `local delivery (nothing is pushed); ${am.detail}`, 'Fix the reasons above, or set delivery.merge "disabled" (the coordinator then merges approved branches).'];
  return ['ok', `local delivery (nothing is pushed); ${am.detail}`];
}

export function telegramCredentialCheck(s: TelegramCredentialStatus, channel: MinionsConfig['communication']['channel'] | undefined): Check {
  const name = 'telegram.credential';
  switch (s.state) {
    case 'ok': return { name, status: 'ok', detail: `ok: ${s.detail}${channel === 'terminal' || !channel ? ' (unused: communication.channel is terminal; `minions channel set auto` uses it)' : ''}` };
    case 'missing': return channel === 'telegram'
      ? { name, status: 'warn', detail: `missing: ${s.detail}`, hint: 'Run `minions auth telegram`; until then the coordinator runs terminal-only.' }
      : channel === 'auto'
        ? { name, status: 'ok', detail: 'missing: not needed (host runtime: communication.channel auto runs the coordinator in the terminal)' }
        : { name, status: 'ok', detail: 'missing: not needed (communication.channel is terminal)' };
    default: return { name, status: 'warn', detail: `invalid: ${s.detail}`, hint: s.hint ?? 'Store the token again with `minions auth telegram`.' };
  }
}

function telegramAccessCheck(r: { code: number; stdout: string; stderr: string }): Check {
  const name = 'telegram.access';
  let data: { access?: { state?: string; detail?: string; hint?: string }; coordinator?: { telegram?: { enabled?: boolean; reason?: string } } | null } | undefined;
  try { const env = JSON.parse(r.stdout) as { ok?: boolean; data?: typeof data }; if (env.ok) data = env.data; } catch { /* below */ }
  if (r.code !== 0 || !data?.access?.state) return { name, status: 'warn', detail: `telegram status unavailable: ${short(r.stderr || r.stdout) || 'no output'}`, hint: '`minions upgrade` refreshes an outdated runtime.' };
  const launched = data.coordinator?.telegram;
  const suffix = launched ? (launched.enabled ? '; running coordinator has Telegram' : `; running coordinator is terminal-only (${launched.reason ?? 'unknown reason'})`) : '';
  const detail = redact(`${data.access.state}: ${data.access.detail ?? ''}${suffix}`);
  return { name, status: data.access.state === 'ok' ? 'ok' : 'warn', detail, ...(data.access.hint ? { hint: redact(data.access.hint) } : {}) };
}

/**
 * telegram.poller (task-51): whether the bot.pid poller is the running coordinator's, from the same
 * `minions telegram status --json`. Another claude session in the runtime that loads the plugin
 * replaces the coordinator's poller; this says so, with the recovery hint. Absent from older runtimes.
 */
export function telegramPollerCheck(r: { code: number; stdout: string }): Check | null {
  if (r.code !== 0) return null;
  let p: { state?: string; detail?: string; hint?: string } | undefined;
  try { const env = JSON.parse(r.stdout) as { ok?: boolean; data?: { poller?: typeof p } }; if (env.ok) p = env.data?.poller; } catch { return null; }
  if (!p?.state || p.state === 'not-applicable') return null;
  const status = p.state === 'ok' ? 'ok' : 'warn';
  return { name: 'telegram.poller', status, detail: redact(p.detail ?? p.state), ...(p.hint && status !== 'ok' ? { hint: redact(p.hint) } : {}) };
}

/** telegram.server, telegram.access and telegram.poller from the runtime. Returns the server check. */
async function telegramRuntimeChecks(ex: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>, wantsTelegram: boolean, checks: Check[], opts: { host?: boolean } = {}): Promise<Check> {
  const tg = telegramDoctorCheck(await ex(['minions', 'telegram', 'probe', '--json']));
  const status = wantsTelegram ? await ex(['minions', 'telegram', 'status', '--json']) : null;
  const name = 'telegram.server';
  checks.push({ name, status: tg.status, detail: tg.detail, ...(tg.hint ? { hint: tg.hint } : {}) });
  if (status) { checks.push(telegramAccessCheck(status)); const pc = telegramPollerCheck(status); if (pc) checks.push(pc); }
  return { name, status: tg.status, detail: tg.detail, ...(tg.hint ? { hint: tg.hint } : {}) };
}

/** isolation: the same verdict as the `minions status` line; off is a warning (the owner's trade-off), never a failure. */
export function isolationCheck(config: Pick<MinionsConfig, 'coordinator'>): Check {
  const i = isolationStatus(config);
  return i.state === 'on'
    ? { name: 'isolation', status: 'ok', detail: 'on: agent commands run in the sandbox with per-lease read fences' }
    : { name: 'isolation', status: 'warn', detail: `off: ${i.causes.join('; ')}`, hint: ISOLATION_FIX };
}

/**
 * setup: obvious configuration gaps left after init (no verification commands, no setup commands for the local
 * integration of a Node project, Telegram selected without a bot token).
 */
export function setupGapsCheck(config: Pick<MinionsConfig, 'verification' | 'communication'> & Partial<Pick<MinionsConfig, 'delivery'>>,
  s: { telegramToken: TelegramCredentialStatus['state']; nodeProject?: boolean }): Check {
  const gaps: string[] = [];
  if (!config.verification.commands.length) gaps.push('no verification commands (verification.commands is empty)');
  // Local integration verifies in its own worktree, which has no node_modules unless setup installs them (task-136).
  const localIntegration = config.delivery?.merge === 'auto-when-eligible';
  if (s.nodeProject && localIntegration && !config.verification.setupCommands?.length) {
    gaps.push('local integration is on for a Node project but verification.setupCommands is empty: the integration worktree has no node_modules, so verification fails with "command not found" (set it to e.g. `npm ci`, `pnpm i --frozen-lockfile` or `yarn --immutable`)');
  }
  if (config.communication.channel === 'telegram' && s.telegramToken !== 'ok') gaps.push('Telegram selected without a valid bot token');
  if (config.communication.channel === 'auto' && s.telegramToken === 'invalid') gaps.push('the stored Telegram bot token is invalid (communication.channel auto)');
  return gaps.length
    ? { name: 'setup', status: 'warn', detail: `incomplete: ${gaps.join('; ')}`, hint: 'Set the missing values with `minions settings set <key> <value>` (or ask the coordinator), or follow the hints above.' }
    : { name: 'setup', status: 'ok', detail: 'no obvious gaps (verification commands set; credentials match the configured channel)' };
}

/** Overall Telegram readiness from the channel resolution. Never 'fail': terminal is the baseline. */
export function telegramReadiness(res: ChannelResolution, tgPlugin: Check | undefined, token: TelegramCredentialStatus['state'], hint = 'Run `minions auth telegram`.'): Check {
  const name = 'telegram';
  if (res.configured === 'terminal') return { name, status: 'ok', detail: 'terminal mode (Telegram not selected)' };
  if (!res.wantsTelegram) return { name, status: 'ok', detail: `auto: terminal mode (${res.reason})` };
  switch (res.cause) {
    case 'no-token': case 'invalid-token':
      return { name, status: 'warn', detail: `${token === 'missing' ? 'missing' : 'invalid'}: bot token ${token}; the coordinator runs terminal-only`, hint };
    case 'unchecked': return { name, status: 'warn', detail: `unknown: bot token stored; the minions channel server was not checked (host runtime not prepared)`, hint: 'Run `minions start`, then rerun doctor.' };
    case 'plugin-unavailable': case 'probe-not-run':
      return { name, status: 'unavailable', detail: `unavailable: ${tgPlugin?.detail ?? res.reason}; the coordinator runs terminal-only`, ...(tgPlugin?.hint ? { hint: tgPlugin.hint } : {}) };
    default: return { name, status: 'ok', detail: `ok: bot token stored and the minions channel server is available${res.configured === 'auto' ? ' (communication.channel auto)' : ''} (see telegram.access for pairing)` };
  }
}

/**
 * workspace.worktrees (task-3): the coordinator sandbox cannot create <repo>/.git/worktrees, so `minions work claim`
 * fails without it. A missing directory is created here, outside the sandbox, and reported.
 */
export async function worktreesDirCheck(repo: string, add: Add): Promise<WorktreesDirState> {
  const dir = `${repo}/.git/worktrees`;
  const before = await hostWorktreesDirState(repo);
  const after = before === 'missing' ? await ensureHostWorktreesDir(repo).catch((): WorktreesDirState => 'missing') : before;
  const start = 'Run `minions start --no-attach` (it creates the directory outside the sandbox).';
  if (after === 'no-repo') add('workspace.worktrees', 'warn', 'skipped: the host workspace has no repository yet', start);
  else if (after === 'invalid') add('workspace.worktrees', 'fail', `${dir} (or .git) is a symlink or not a directory; worker worktrees cannot be created`, `Remove it, then ${start[0]!.toLowerCase()}${start.slice(1)}`);
  else if (after === 'missing') add('workspace.worktrees', 'fail', `${dir} is missing and could not be created; \`minions work claim\` fails in the sandbox`, `Create it on the host: mkdir '${dir}'`);
  else if (before === 'missing') add('workspace.worktrees', 'warn', `${dir} was missing (sandboxed \`git worktree add\` cannot create it); created it`);
  else add('workspace.worktrees', 'ok', `${dir} exists; worker worktrees can be created from the sandbox`);
  return after;
}

/**
 * The `login` method: whether the Claude config dir that a team started by the minions server gets has a login
 * (`claude auth status` in the runtime's environment; the login itself is never read), and whether the running server
 * starts the team with it. The server's own environment has no CLAUDE_CONFIG_DIR, so this shell's one does not count.
 */
export async function claudeLoginChecks(project: ProjectJson, runner: Runner, add: Add, server: ServiceHost = serviceHost({ runner })): Promise<void> {
  const dir = recordedClaudeDir(project);
  const where = dir ? `${dir} (${project.claudeConfigDir ? 'recorded for this project' : 'host-wide default'})` : 'the default ~/.claude (no Claude config dir is recorded)';
  const r = await runner('claude', ['auth', 'status'], { allowFailure: true, timeoutMs: 60_000, env: withConfigDir(new HostRuntime(project).env(), dir) });
  const record = 'run `minions start` here from the shell whose CLAUDE_CONFIG_DIR has your login (it records the dir)';
  add('claude.auth', r.code === 0 ? 'ok' : dir ? 'fail' : 'warn', `Claude Code is ${r.code === 0 ? '' : 'not '}logged in with ${where}`,
    r.code === 0 ? undefined : `Run \`${dir ? `CLAUDE_CONFIG_DIR='${dir}' ` : ''}claude\` and /login once, or ${record}, or choose a key method with \`minions auth set\`.`);
  const name = 'claude.auth.server';
  const running = (await serviceState(server)).active === 'running';
  const starts = running ? `the running minions server starts this team with ${where}` : `the minions server is not running; it would start this team with ${where}`;
  const shellDir = server.env.CLAUDE_CONFIG_DIR;
  if (!dir && shellDir) add(name, 'warn', `${starts}, not with this shell's CLAUDE_CONFIG_DIR ${shellDir}`, `${record[0]!.toUpperCase()}${record.slice(1)}.`);
  else add(name, running ? 'ok' : 'unavailable', starts);
}

/** Host runtime: coordinator session, Claude auth on the host, launch probe, Telegram plugin (via the runtime shim). */
async function hostRuntimeChecks(project: ProjectJson, auth: ClaudeAuth, baseUrl: string | undefined, wantsTelegram: boolean,
  runner: Runner, add: Add, checks: Check[], wantsIntegration = false, helperProcesses?: () => Promise<HelperProcess[]>): Promise<Check | undefined> {
  const host = new HostRuntime(project, runner);
  const running = await host.isRunning();
  add('coordinator', running ? 'ok' : 'warn', running ? `tmux server ${host.paths.tmuxSocket} has the coordinator session` : `not running (tmux server ${host.paths.tmuxSocket})`,
    running ? undefined : 'Run `minions start`.');
  if (!running && await clearStaleSecrets(project.projectId).catch(() => false)) {
    add('secrets.copy', 'warn', 'removed stale token copies from the secrets directory (host runtime not running)', '`minions start` writes them again.');
  }
  if (isKeyAuth(auth)) {
    const readable = await access(projectPaths(project.projectId).apiKeyFile, constants.R_OK).then(() => true, () => false);
    add('claude.auth', readable ? 'ok' : 'fail', readable ? 'key file readable; Claude Code uses apiKeyHelper' : 'key file not provisioned', readable ? undefined : 'Run `minions auth refresh`.');
  } else await claudeLoginChecks(project, runner, add);
  if (baseUrl) {
    const ok = await fetch(baseUrl, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(8000) }).then((res) => `HTTP ${res.status}`, () => null);
    add('claude.baseUrl', ok ? 'ok' : 'fail', ok ? `${maskValue(baseUrl)} reachable from the host (${ok})` : `${maskValue(baseUrl)} not reachable from the host`,
      ok ? undefined : 'Check the URL and that the service is running.');
  }
  // The fail-closed hooks need their hang guard (coreutils `timeout`, else perl): without both every hook blocks.
  const guard = await runner('sh', ['-c', `${HANG_GUARD_TIMEOUT_TEST} && echo timeout || echo perl; ${hangGuarded('true', 5)}`], { allowFailure: true, timeoutMs: 15_000 });
  const via = guard.stdout.trim().split('\n')[0];
  add('hooks.hangGuard', guard.code === 0 ? 'ok' : 'fail',
    guard.code === 0 ? `hook hang guard works (${via === 'timeout' ? 'coreutils timeout' : 'perl watchdog'})` : `hook hang guard failed (exit ${guard.code}): neither coreutils timeout nor perl works, so every worker hook blocks`,
    guard.code === 0 ? undefined : 'Install perl or coreutils (`brew install coreutils` provides gtimeout; link it as `timeout` on PATH).');
  if (project.layout) {
    const bad = await ownerRepoProblem(project);
    const guarded = /^(\/Volumes\/|.*\/(Desktop|Documents|Downloads|Library\/Mobile Documents)\/)/.test(project.repoPath);
    add('repository', bad ? 'fail' : guarded ? 'warn' : 'ok', bad?.message ?? (guarded ? `${project.repoPath}: macOS privacy rules can block the host service there` : `${project.repoPath} is usable`),
      bad?.hint ?? (guarded ? 'Move the repository to another folder, then run `minions init --attach` there.' : undefined));
    const env = host.env();
    const g = await seatbeltGate({ hardening: () => hostHardeningFromEnv(env, runtimePaths(env)), exec: runner })({ repo: project.repoPath, dir: join(host.paths.workspace, 'integration'), runDir: join(host.paths.state, 'run', 'integration') });
    const no = 'problem' in g ? gateRefusal(g.problem) : null;
    add('verification.sandbox', no ? 'fail' : 'ok', no ? `${no}; nothing is verified or landed` : 'verification commands run under a Seatbelt profile',
      no ? 'It needs macOS with /usr/bin/sandbox-exec and a usable repository; run doctor from a normal terminal, not from a sandboxed one.' : undefined);
  } else await worktreesDirCheck(host.paths.repo, add);
  // Supervisor/dispatcher processes of this project that are not the lock holders (e.g. after a state restore).
  // ps in UTC and the C locale, as the locks record start times (process-facts.ts parsePsLine); local time would
  // make every live holder look like an orphan.
  const text = async (cmd: string, args: string[]) => { const r = await runner(cmd, args, { allowFailure: true, timeoutMs: 30_000, env: { ...process.env, TZ: 'UTC', LC_ALL: 'C', LANG: 'C' } }); return r.code === 0 ? r.stdout : null; };
  checks.push(await hostOrphanHelperCheck(host.paths.state, join(host.paths.state, 'minions.db'), helperProcesses ?? (() => listHelperProcesses({ run: text }))));
  if (!(await host.prepared())) {
    for (const n of ['claude.capabilities', 'telegram.server']) add(n, 'warn', 'skipped: host runtime not prepared yet', 'Run `minions start --no-attach`.');
    return undefined;
  }
  await prepareHostRuntime(project).catch(() => undefined);
  const ex = (args: string[]) => host.exec(args, { allowFailure: true, timeoutMs: 60_000 });
  const probe = await ex(['minions', 'coordinator', '--probe', '--json']);
  if (wantsIntegration) {
    const status = await ex(['minions', 'status', '--json']);
    checks.push(...coordinatorReadyChecks(status), ...integrationDoctorChecks(status));
  }
  add('claude.capabilities', probe.code === 0 ? 'ok' : 'fail', probe.code === 0 ? 'Claude Code supports the coordinator launch flags; launch command resolves; sandbox settings applied' : `coordinator probe failed (exit ${probe.code}): ${short(probe.stderr || probe.stdout)}`);
  return telegramRuntimeChecks(ex, wantsTelegram, checks, { host: true });
}

/** `coordinator.ready` from the runtime's `minions status --json`; nothing when it is not running or an older build. */
export function coordinatorReadyChecks(r: { code: number; stdout: string }): Check[] {
  if (r.code !== 0) return [];
  try {
    const c = (JSON.parse(r.stdout) as { data?: { coordinatorReady?: CoordinatorReady } }).data?.coordinatorReady;
    if (!c) return [];
    const name = 'coordinator.ready';
    return [
      c.state === 'waiting' ? { name, status: 'fail', detail: waitingText(c), hint: `Attach with \`${c.attach}\` and answer the prompt.` }
        : { name, status: 'ok', detail: c.state === 'ready' ? 'the Claude Code session started' : `starting since ${c.since}` },
      ...(c.configDirChange ? [{ name: 'coordinator.configDir', status: 'warn' as const, detail: configDirChanged(c.configDirChange) }] : []),
    ];
  } catch { return []; }
}

/**
 * integration.* checks (local integration, task-82.4) from the runtime's `minions status --json`: its integration
 * block carries the problems the runtime derived (stale lock, halted queue, a dirty checkout, a crash during
 * `git merge --ff-only`). No block (an older runtime): no checks. One ok line when all is well.
 */
export function integrationDoctorChecks(r: { code: number; stdout: string }): Check[] {
  if (r.code !== 0) return [];
  try {
    const env = JSON.parse(r.stdout) as { ok?: boolean; data?: { integration?: { enabled?: boolean; problems?: unknown; queue?: unknown[]; lock?: { state?: string } } } };
    const i = env.ok ? env.data?.integration : undefined;
    if (!i || typeof i !== 'object') return [];
    const problems = Array.isArray(i.problems) ? i.problems.filter((p): p is Check & { status: 'warn' | 'fail' } =>
      !!p && typeof (p as Check).name === 'string' && ((p as Check).status === 'warn' || (p as Check).status === 'fail') && typeof (p as Check).detail === 'string') : [];
    if (problems.length) return problems.map((p) => ({ name: p.name, status: p.status, detail: redact(p.detail).slice(0, 600), ...(typeof p.hint === 'string' ? { hint: redact(p.hint).slice(0, 600) } : {}) }));
    const queued = Array.isArray(i.queue) ? i.queue.length : 0;
    return [{ name: 'integration', status: 'ok', detail: `local integration ${i.enabled ? 'on' : 'off'}; ${i.lock?.state === 'live' ? 'integrator running' : 'integrator idle'}; ${queued} queued` }];
  } catch { return []; }
}

/**
 * The `backlog.cli` check from `backlog --version` in the runtime. A release outside the line the
 * in-process task reader was validated against is a warning, not a failure: listings still work, through
 * one `backlog task view` per task (task-24.9).
 */
export function backlogCliCheck(r: { code: number; stdout: string; stderr: string }): Check {
  const name = 'backlog.cli';
  if (r.code !== 0) return { name, status: 'fail', detail: `backlog CLI not usable: ${short(r.stderr || r.stdout)}` };
  const v = short(r.stdout);
  const note = fastPathHint(v);
  return note
    ? { name, status: 'warn', detail: `backlog.md ${v}: ${note}`, hint: 'Install the tested release on the host (`npm install -g backlog.md@1.54.0`), or ignore if listings are fast enough.' }
    : { name, status: 'ok', detail: `backlog.md ${v}` };
}

/** The generated plugin (read by the coordinator and workers) against what the installed package renders. */
export function pluginDoctorCheck(c: PluginCheck | Error, hostRuntime = false): Check {
  const refresh = hostRuntime ? '`minions down && minions start`' : '`minions upgrade` (or `minions down && minions start`)';
  if (c instanceof Error) return { name: 'plugin', status: 'warn', detail: `could not compare the plugin with the installed package: ${short(c.message)}` };
  const mismatch = pluginMismatch(c);
  if (mismatch === null) return { name: 'plugin', status: 'ok', detail: `${c.files} file(s) match the installed package (minions ${VERSION})` };
  return { name: 'plugin', status: 'warn', detail: `${c.dir}: ${mismatch}; the coordinator and workers run with these definitions`,
    hint: `Run ${refresh} to regenerate it from the installed package; files you edited are kept (delete them to regenerate).` };
}

export async function runDoctor(opts: {
  cwd: string; runner?: Runner;
  /** Host runtime: running supervise/dispatch processes (tests); defaults to ps/lsof (or /proc). */
  helperProcesses?: () => Promise<HelperProcess[]>;
}): Promise<DoctorReport> {
  const runner = opts.runner ?? run;
  const checks: Check[] = [];
  const add = (name: string, status: CheckStatus, detail: string, hint?: string) => checks.push({ name, status, detail, ...(hint ? { hint } : {}) });

  add('node', nodeVersionOk(process.version) ? 'ok' : 'fail', `host Node ${process.version} (requires >= 22.13)`,
    nodeVersionOk(process.version) ? undefined : 'Install Node 22.13 or newer.');

  // A project set up for Docker is refused (host-only-runtime.md H3); its read-only checks still run.
  const pre = await projectForPath(opts.cwd).then((r) => loadProjectJson(r.projectId)).catch(() => null);
  const hostMode = !!pre && runtimeOf(pre) === 'host';
  if (pre && !hostMode) add('runtime', 'fail', DOCKER_RUNTIME_REFUSED, dockerMigrationHint(pre.projectId));
  if (hostMode) {
    for (const t of await hostTools(runner)) {
      add(`host.${t.name}`, t.ok ? 'ok' : t.required ? 'fail' : 'warn', t.detail, t.ok ? undefined : `Install: ${t.hint}`);
    }
  }

  let projectId: string | null = null;
  let effective: MinionsConfig | null = null;
  try {
    const ref = await projectForPath(opts.cwd);
    projectId = ref.projectId;
    const project = pre ?? await loadProjectJson(ref.projectId);
    add('project', 'ok', `${project.projectId} (${project.visibility}, ${project.mode}) at ${project.repoPath}`);
    // Agents can read the git config only in the checkout layout; elsewhere the URL blocks setup and the move to the server.
    const remote = await remoteUrlProblem(ref.repoPath);
    if (remote) add('remote.credentials', project.layout ? 'fail' : 'warn', remote.message, remote.hint);
    const auth = authOf(project);
    await hostAuthChecks(project.projectId, auth, add);
    // Publishing (docs/design/autonomy.md Decision 17): never a FAIL; work stays local without it.
    for (const c of await publishingChecks(project, { runner }).catch((): PublishCheck[] => [])) checks.push(c);
    const baseUrl = auth.env?.ANTHROPIC_BASE_URL;
    let config: MinionsConfig | undefined;
    let baseEff: EffectiveConfig | null = null;
    /** The coordinator's control overlay on top of the host config (the runtime applies it): setup and merge.readiness see it. */
    const useOverlay = (text: string | null, err?: unknown) => {
      if (!baseEff) return;
      const m = mergeOverlay(baseEff, text);
      const warning = err !== undefined ? `the coordinator's control overlay could not be read (${short(String((err as Error)?.message ?? err))}); the host config alone is shown` : m.warning;
      if (warning) add('config.overlay', 'warn', warning, 'Inspect it in the runtime with `minions control show`.');
      else if (m.overlayKeys.length) add('config.overlay', 'ok', `the coordinator's control overlay sets ${m.overlayKeys.join(', ')} (applied on top of the host config)`);
      effective = config = m.config;
    };
    try {
      const eff = await loadEffectiveConfig(project);
      effective = config = eff.config;
      baseEff = eff;
      add('config', 'ok', `valid (revision ${eff.config.configRevision}, package ${eff.config.packageVersion})`);
      for (const u of listUnavailable(eff.config)) add(`config.${u.path}`, 'unavailable', u.reason);
      checks.push(pluginDoctorCheck(await checkPlugin(project, eff.config).catch((e: unknown) => e instanceof Error ? e : new Error(String(e))), hostMode));
      // The overlay is a local file of the host runtime.
      if (hostMode) await projectOverlayText(project).then((t) => useOverlay(t), (e: unknown) => useOverlay(null, e));
    } catch (e) {
      add('config', 'fail', isMinionsError(e) ? e.message : String(e), 'Fix the configuration file, then rerun doctor.');
    }
    const channel = config?.communication.channel;
    const tgCred = await telegramCredentialStatus(project.projectId, { runner })
      .catch((e): TelegramCredentialStatus => ({ state: 'invalid', detail: `could not check (${short(String((e as Error).message ?? e))})` }));
    checks.push(telegramCredentialCheck(tgCred, channel));
    const tokenFact = tgCred.state === 'missing' ? 'missing' : tgCred.state === 'invalid' ? 'invalid' : 'ok';
    const facts = { token: tokenFact, tokenDetail: tgCred.detail, runtime: runtimeOf(project) } as const;
    const wantsTelegram = !!channel && resolveChannel(channel, facts).wantsTelegram;
    if (tgCred.sharedWith?.length) {
      add('telegram.bot', 'warn', `bot ${tgCred.botId} is also provisioned for project(s) ${tgCred.sharedWith.join(', ')}; only one coordinator can poll a bot at a time`,
        'Create a separate bot per project (BotFather /newbot) and run `minions auth telegram` in one of them.');
    }
    let tgPlugin: Check | undefined;

    // Process harnesses (D7): only when the config assigns one; Claude-only projects get no harness.* checks.
    const harnesses = harnessView(config);
    if (hostMode) {
      tgPlugin = await hostRuntimeChecks(project, auth, baseUrl, wantsTelegram, runner, add, checks, !!config, opts.helperProcesses);
      checks.push(...harnessSkipChecks(harnesses, 'host-runtime'));
    }
    // Overall Telegram readiness: ok / missing / unavailable (never fail; terminal is the baseline).
    if (channel) {
      const probe = tgPlugin ? { available: tgPlugin.status === 'ok', summary: tgPlugin.detail, items: [] } : undefined;
      const res = resolveChannel(channel, { ...facts, probe });
      add('communication.channel', 'ok', `configured ${res.configured}, effective ${res.effective}${res.cause === 'unchecked' ? ' (predicted)' : ''}: ${res.reason}`);
      checks.push(telegramReadiness(res, tgPlugin, tgCred.state, tgCred.hint));
    }
    if (config) {
      const nodeProject = await stat(join(ref.repoPath, 'package.json')).then((x) => x.isFile(), () => false);
      checks.push(setupGapsCheck(config, { telegramToken: tgCred.state, nodeProject }));
      checks.push(isolationCheck(config));
    }
  } catch (e) {
    add('project', 'warn', isMinionsError(e) ? e.message : String(e), 'Run `minions setup` in this repository.');
  }

  add('merge.readiness', ...mergeReadiness(effective));
  add('features', 'unavailable', DEFERRED_FEATURES.join(', '));
  add('package', 'ok', `minions ${VERSION}`);
  return { healthy: !checks.some((c) => c.status === 'fail'), projectId, checks };
}

export function formatDoctor(r: DoctorReport): string {
  const icon: Record<CheckStatus, string> = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', unavailable: 'n/a ' };
  const L = r.checks.map((c) => `[${icon[c.status]}] ${c.name}: ${c.detail}${c.hint ? `\n       hint: ${c.hint}` : ''}`);
  L.push('', r.healthy ? 'No blocking problems found.' : 'Blocking problems found (FAIL).');
  return L.join('\n');
}

/** Blocking problems (a FAIL check) make `doctor` exit non-zero; warnings keep exit 0. */
export function applyDoctorExit(r: Pick<DoctorReport, 'healthy'>): void {
  if (!r.healthy) process.exitCode = 1;
}

// `minions doctor` outside a repository (docs/design/multi-project.md Part 1): the per-project doctor run for every registered project,
// one after another (each may exec into its runtime). Host-wide checks are printed once; a throw is that project's FAIL.
export interface FleetDoctorProject { projectId: string; name: string; checks: Check[] }
export interface FleetDoctorReport { healthy: boolean; host: Check[]; projects: FleetDoctorProject[] }
export interface FleetDoctorOps {
  projects(): Promise<StatusAllProject[]>;
  exists(path: string): Promise<boolean>;
  currentProjectId(): Promise<string | null>;
  doctor(p: StatusAllProject): Promise<DoctorReport>;
  /** The host checks when no project gave any. */
  host(): Promise<DoctorReport>;
  /** The minions server's checks: once, whatever the projects are. */
  server(): Promise<Check[]>;
}

const isHostCheck = (n: string) => n === 'node' || n === 'package' || n === 'features' || n.startsWith('host.');

export function realFleetDoctorOps(cwd: string): FleetDoctorOps {
  return {
    projects: () => realStatusAllOps().projects(),
    exists: (path) => stat(path).then(() => true, () => false),
    currentProjectId: () => projectForPath(cwd).then((r) => r.projectId, () => null),
    doctor: (p) => runDoctor({ cwd: p.repoPath }),
    host: () => runDoctor({ cwd }),
    server: () => serverChecks(),
  };
}

export async function runFleetDoctor(ops: FleetDoctorOps): Promise<FleetDoctorReport> {
  const current = await ops.currentProjectId();
  const list = (await ops.projects()).sort((a, b) => (b.projectId === current ? 1 : 0) - (a.projectId === current ? 1 : 0) || a.name.localeCompare(b.name));
  const host: Check[] = [];
  const projects: FleetDoctorProject[] = [];
  for (const p of list) {
    const base = { projectId: p.projectId, name: p.name };
    const failed = (name: string, detail: string) => projects.push({ ...base, checks: [{ name, status: 'fail', detail }] });
    if (p.error || !(await ops.exists(p.repoPath))) { failed('missing', `${p.repoPath}: ${p.error ?? 'repository not found'}`); continue; }
    try {
      const r = await ops.doctor(p);
      for (const c of r.checks) if (isHostCheck(c.name) && !host.some((h) => h.name === c.name)) host.push(c);
      projects.push({ ...base, checks: r.checks.filter((c) => !isHostCheck(c.name)) });
    } catch (e) { failed('doctor', `doctor failed: ${short(e instanceof Error ? e.message : String(e))}`); }
  }
  if (!host.length) host.push(...(await ops.host()).checks.filter((c) => isHostCheck(c.name)));
  host.push(...await ops.server());
  const all = [...host, ...projects.flatMap((p) => p.checks)];
  return { healthy: !all.some((c) => c.status === 'fail'), host, projects };
}

export function formatFleetDoctor(r: FleetDoctorReport): string {
  const icon: Record<CheckStatus, string> = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', unavailable: 'n/a ' };
  const line = (c: Check, indent = '') => `${indent}[${icon[c.status]}] ${c.name}: ${c.detail}${c.hint ? `\n${indent}       hint: ${c.hint}` : ''}`;
  const n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
  const L = r.host.map((c) => line(c));
  if (!r.projects.length) L.push('No projects registered on this machine (`minions init` in a repository registers one).');
  for (const p of r.projects) {
    const bad = p.checks.filter((c) => c.status === 'warn' || c.status === 'fail');
    const warns = bad.filter((c) => c.status === 'warn').length;
    L.push(`${displayText(p.name)} (${p.projectId}): ${bad.length ? `${n(warns, 'warning')}, ${n(bad.length - warns, 'failure')}` : 'ok'}`);
    for (const c of bad) L.push(line(c, '  '));
  }
  L.push('', r.healthy ? 'No blocking problems found.' : 'Blocking problems found (FAIL).');
  return L.join('\n');
}
