import { botLabel, hubDir } from '../telegram/hub-client.js';
import { basename, join, resolve as resolvePath } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Option, type Command } from 'commander';
import { MODES, type Mode } from '../config/schema.js';
import { action, globalOpts, requireMode, runtimeMode } from '../core/cli-helpers.js';
import { MinionsError } from '../core/errors.js';
import { emit } from '../core/output.js';
import { CONTAINER, projectPaths } from '../core/paths.js';
import { DB_NAME, PRE_RESTORE_KEEP, STATE_BACKUP_DIRS, STATE_BACKUP_FILES } from '../runtime/state-backup.js';
import { orphanStopLines, stopStateDirOrphans } from './helper-orphans.js';
import { recordClaudeDir, registerAuth } from './auth-cli.js';
import { authOf, isKeyAuth, refreshKey, startRefreshTimer } from './auth.js';
import type { MinionsConfig } from '../config/schema.js';
import {
  backendLabel, clearSecrets, materializeSecrets, provisionTelegramToken,
  removeTelegramToken, telegramBotGuidance, codexKeyGuidance, provisionCodexKey, removeCodexKey,
} from './credentials.js';
import { assertBotFree, ownCoordinatorRunning } from './bot-guard.js';
import { packageRoot } from '../core/paths.js';
import { applyDoctorExit, formatDoctor, formatFleetDoctor, realFleetDoctorOps, runDoctor, runFleetDoctor } from './doctor.js';
import { checkPlugin, formatInit, goalsSourcePath, pluginMismatch, refreshDerived, refreshForUpgrade, runInit } from './install.js';
import { loadEffectiveConfig, loadHostProject, loadProjectJson, requireHostProject, type ProjectJson } from './project.js';
import { connectTeam, projectOnHub } from './new-project.js';
import { loadRegistry, outsideRepo, projectForPath, setAutostart, setSleeping, topicIdOf, type ProjectRef } from './registry.js';
import { installPublisherService, removePublisherService, serviceHost, serviceState } from './publisher-service.js';
import { endSleep, parkStep, sleepAll } from './sleep.js';
import { formatMigrate, migrateToServer, realMigrateDeps } from './migrate-server.js';
import { realStatusAllOps } from './status-all.js';
import { autostartFile } from './autostart.js';
import { displayText } from '../core/control-chars.js';
import { rm } from 'node:fs/promises';
import { exportRepo, exportState, importRepo, importState, inspectStateBackup, ownerRepoProblem, type TransferTarget } from './transfer.js';
import { fastForwardBase } from './pull.js';
import { exportAdoptedGoals, goalsExportLines, type GoalsExportResult, type RuntimeExec } from './goals-export.js';
import { registerAuthPublisher } from './publisher-cli.js';
import { agentWritableDirs, hostUpgradeTarget } from './upgrade-host.js';
import { HostRuntime, prepareHostRuntime, requireHostTools } from './runtime.js';
import { registerMode } from './mode-cli.js';
import { registerDefaults } from './defaults-cli.js';
import { HOST_CHANNEL_NOTE, formatChannelSet, hostChannel, offerAutoChannel, registerChannel } from './channel-cli.js';
import { formatChannel } from '../telegram/channel.js';
import { formatUninstall, runUninstall } from './uninstall.js';
import { formatSetup, runSetup, shellQuote, type SetupRuntime } from './setup.js';
import { turnWaitExec } from '../runtime/coordinator-ready.js';
import { DEFAULT_UPGRADE_TIMEOUT_SEC, formatFleetUpgrade, formatUpgrade, openUpgradeRequests, refuseFleetFlags, runFleetUpgrade, runUpgrade, upgradeTimeout } from './upgrade.js';
import { HANDOFF_ENV, isMinionsCheckout, runSourcePhase, upgradeSourceMode } from './upgrade-source.js';
import { readSecret, readlineIO } from './wizard.js';
import { registerSettings } from './settings-cli.js';
import { registerSecrets } from './secrets-cli.js';

const say = (json: boolean, msg: string) => { if (!json) process.stderr.write(msg + '\n'); };

/** Loads the project for cwd (a Docker project is refused) and refreshes derived files. */
async function openProject(json: boolean, cwd: string = process.cwd()) {
  const { projectId } = await projectForPath(cwd);
  const project = await loadHostProject(projectId);
  const eff = await loadEffectiveConfig(project);
  for (const w of await refreshDerived(project, eff.config)) say(json, `warning: ${w}`);
  return { project, config: eff.config };
}

/**
 * Goals adopted from Telegram into the owner's goals.md (docs/design/autonomy.md Decision 20), at pull and start once
 * the runtime answers; a write is copied into the runtime (refreshDerived) before the records are marked exported.
 */
async function exportGoals(json: boolean, project: ProjectJson, config: MinionsConfig | null, exec: RuntimeExec, opts: { print?: boolean } = {}): Promise<GoalsExportResult> {
  const r = await exportAdoptedGoals(goalsSourcePath(project), exec, async () => {
    for (const w of await refreshDerived(project, config ?? (await loadEffectiveConfig(project)).config)) say(json, `warning: ${w}`);
  });
  if (opts.print !== false) for (const l of goalsExportLines(r)) say(json, l);
  return r;
}

/** Writes the provisioned tokens into the mounted secrets dir; a store read failure only warns. */
async function materialize(json: boolean, projectId: string): Promise<void> {
  try { await materializeSecrets(projectId); } catch (e) {
    say(json, `warning: a stored token is not available to the runtime: ${e instanceof MinionsError ? e.message : 'credential store unreadable'}`);
  }
}

const lastLine = (...parts: string[]) => {
  const text = parts.filter(Boolean).join('\n');
  try { const e = JSON.parse(text.split('\n')[0] ?? '') as { error?: { message?: string } }; if (e.error?.message) return e.error.message; } catch { /* plain text */ }
  return text.trim().split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 300) ?? 'no output';
};

async function readStdinSecret(): Promise<string> {
  return (await readStdinLines(1))[0] ?? '';
}

/** First `n` lines of piped stdin (tokens are never accepted from argv). */
async function readStdinLines(n: number): Promise<string[]> {
  if (process.stdin.isTTY) throw new MinionsError('PRECONDITION', 'Token input on stdin expects a pipe, not a terminal.', 'Omit the stdin option to be prompted without echo.');
  let data = '';
  for await (const chunk of process.stdin) { data += String(chunk); if (data.length > 8192) break; }
  return data.split(/\r?\n/).slice(0, n);
}

/** `minions setup` runtime steps, using the same code as `minions start` and `minions import`. */
function setupRuntime(json: boolean, cwd: string): SetupRuntime {
  let hostOpened: Awaited<ReturnType<typeof ensureHost>> | undefined;
  const up = () => { if (!hostOpened) throw new MinionsError('INTERNAL', 'host runtime not started'); return hostOpened; };
  return {
    kind: async (projectId) => runtimeOfProject(projectId),
    containerRunning: async (projectId) => new HostRuntime(await loadHostProject(projectId)).isRunning().catch(() => false),
    async start() { hostOpened = await ensureHost(json, { provision: true, cwd }); },
    repoPresent: async () => hostRepoPresent(up().host),
    importRepo: async () => {
      const repoPath = (await projectForPath(cwd)).repoPath;
      return importRepo(up().project, { repoPath, target: up().host.transferTarget() });
    },
    async launchCoordinator() {
      // Without a topic the session starts when the user attaches (`minions start`).
      const { projectId, layout } = up().project;
      const topic = await topicIdOf(projectId) !== undefined || (!!layout && await projectOnHub(projectId));
      const r = await up().host.exec(['minions', 'coordinator', 'sync', '--json', ...(topic ? ['--start-detached'] : [])], turnWaitExec(60_000, (m) => say(json, m)));
      try { return ((JSON.parse(r.stdout) as { data?: { action?: string; reason?: string } }).data ?? null); } catch {
        say(json, `warning: coordinator sync failed: ${lastLine(r.stdout, r.stderr)}`);
        return null;
      }
    },
    attachCommand: () => up().host.attachCommand,
  };
}

const runtimeOfProject = async (projectId: string) => { requireHostProject(await loadProjectJson(projectId)); return 'host' as const; };

/**
 * Prepares the host runtime: host tools, Claude key (key methods), token copies,
 * shims, and the state layout. Nothing Docker-related runs.
 */
async function ensureHost(json: boolean, opts: { provision?: boolean; cwd?: string } = {}) {
  const p = await openProject(json, opts.cwd);
  const bad = await ownerRepoProblem(p.project);
  if (bad) throw new MinionsError('PRECONDITION', `Not started: ${bad.message}.`, bad.hint);
  await requireHostTools();
  const auth = authOf(p.project);
  if (isKeyAuth(auth) && opts.provision) {
    say(json, `Refreshing the Claude key on the host (${auth.method === 'helper' ? `running \`${auth.command[0]}\`` : 'reading the configured source'})…`);
    await refreshKey(p.project.projectId, auth);
  }
  if (opts.provision) {
    const r = await recordClaudeDir(p.project);
    p.project = r.project;
    if (r.recorded) say(json, `Recorded the Claude config dir ${r.recorded}: the minions server starts the team with it.`);
  }
  const host = new HostRuntime(p.project);
  await prepareHostRuntime(p.project);
  await materialize(json, p.project.projectId);
  const setup = await host.exec(['minions', 'workspace', 'setup', '--json'], { allowFailure: true, timeoutMs: 120_000 });
  if (setup.code !== 0) throw new MinionsError('INTERNAL', `Host runtime state setup failed: ${lastLine(setup.stdout, setup.stderr)}`);
  return { ...p, host };
}

async function startHost(json: boolean, o: { attach: boolean }): Promise<void> {
  const { project, config, host } = await ensureHost(json, { provision: true });
  await exportGoals(json, project, config, (args) => host.exec(args, { allowFailure: true, timeoutMs: 60_000 }));
  // Helpers left over from a state restore keep looping on a replaced DB: stop them before the coordinator starts.
  for (const line of orphanStopLines(await stopStateDirOrphans(host.paths.state, join(host.paths.state, DB_NAME)))) say(json, line);
  let imported: unknown = null;
  if (project.layout || !(await hostRepoPresent(host))) {
    if (!project.layout) say(json, `Cloning committed history of ${project.baseBranch} into the host runtime workspace (${host.paths.workspace})…`);
    const r = await importRepo(project, { repoPath: (await projectForPath(process.cwd())).repoPath, target: host.transferTarget() });
    for (const w of r.warnings) say(json, `warning: ${w}`);
    imported = r;
  }
  // Telegram intended (telegram, or auto with a stored token): the minions channel server (task-6).
  const channel = await hostChannel(project, config);
  if (channel.wantsTelegram) say(json, `note: ${HOST_CHANNEL_NOTE}`);
  const attach = o.attach && !json && !!process.stdin.isTTY && !!process.stdout.isTTY;
  const sync = await host.exec(['minions', 'coordinator', 'sync', '--json', ...(!attach && channel.wantsTelegram ? ['--start-detached'] : [])], turnWaitExec(60_000, (m) => say(json, m)));
  let coordinator: unknown = null;
  try { coordinator = (JSON.parse(sync.stdout) as { data?: unknown }).data ?? null; } catch { say(json, `warning: coordinator sync failed: ${lastLine(sync.stdout, sync.stderr)}`); }
  // The server's team watch reads the cause from the exit; other projects keep the exit code until they migrate.
  if (!attach && (sync.code !== 0 || !coordinator) && (project.layout || await topicIdOf(project.projectId) !== undefined)) {
    throw new MinionsError('INTERNAL', `The coordinator sync failed: ${lastLine(sync.stdout, sync.stderr)}`, 'Run `minions doctor` in this repository.');
  }
  const dirWarning = (coordinator as { warning?: string } | null)?.warning;
  if (dirWarning) say(json, `warning: ${dirWarning}`);
  if (!attach) {
    emit({ projectId: project.projectId, runtime: 'host', running: await host.isRunning(), imported, coordinator, workspace: host.paths.workspace, attach: host.attachCommand },
      { json, human: () => `Host runtime prepared (workspace ${host.paths.repo}). Run \`minions start\` in a terminal to attach the coordinator.` });
    return;
  }
  const auth = authOf(project);
  say(json, auth.method === 'login'
    ? `Attaching the coordinator (tmux server ${host.paths.tmuxSocket}, session "coordinator"). Claude Code uses your existing host login.`
    : `Attaching the coordinator (tmux server ${host.paths.tmuxSocket}, session "coordinator"). Claude uses the host-provisioned key.`);
  // Shown after the detach: a line written now would cover the coordinator's screen.
  let refreshWarning = '';
  const stopRefresh = startRefreshTimer(project.projectId, auth, { onWarn: (line) => { refreshWarning = line; } });
  try { process.exitCode = await host.execInherit(['minions', 'coordinator']); } finally { stopRefresh(); if (refreshWarning) say(json, refreshWarning); }
}

/** `minions down` of a project on the minions server: the server finishes a park that waits; without one this command does. */
async function sleepHere(json: boolean, projectId: string): Promise<void> {
  await setSleeping(projectId, true);
  for (let told = ''; ;) {
    const r = await parkStep(projectId);
    if (r.state !== 'waiting') {
      emit({ projectId, runtime: 'host', stopped: r.state === 'asleep', wasRunning: r.state === 'asleep' && r.wasRunning, dryRun: false },
        { json, human: () => (r.state === 'asleep' ? 'Asleep: the team is stopped; workspace and state kept.' : 'Not stopped: the project was woken or stopped meanwhile.') });
      return;
    }
    const text = `Falling asleep: waits for ${r.waits}. \`minions down --now\` does not wait.`;
    if ((await serviceState(serviceHost())).active === 'running') {
      emit({ projectId, runtime: 'host', stopped: false, sleeping: true, waits: r.waits, dryRun: false }, { json, human: () => `${text} The minions server stops the team then.` });
      return;
    }
    if (told !== text) say(json, told = text);
    await new Promise((done) => setTimeout(done, 60_000));
  }
}

/** `minions down` outside a repository: every team asleep, then the server removed. */
async function downServer(o: { json: boolean; dryRun: boolean; now: boolean }): Promise<void> {
  const reg = (await loadRegistry()).projects;
  const teams = [];
  for (const p of await realStatusAllOps().projects()) {
    const e = reg[p.projectId];
    if (!p.error && (e?.autostart || e?.sleeping || await ownCoordinatorRunning(p.projectId, undefined, p.project))) teams.push(p);
  }
  const names = teams.map((t) => displayText(t.name));
  const plan = `${names.length ? `Put ${names.join(', ')} to sleep${o.now ? ' at once' : ''}, then remove` : 'Remove'} the minions server (no publishing and no General until \`minions start\` outside a repository).`;
  if (o.dryRun) { emit({ dryRun: true, teams: names }, { json: o.json, human: () => plan }); return; }
  if (!(await confirm(`${plan} Continue? (y/n)`))) throw new MinionsError('PRECONDITION', 'Not confirmed; nothing was changed.', 'Answer y in a terminal; inside a repository `minions down` stops only that team.');
  const service = await sleepAll(teams, { now: o.now, say: (l) => say(o.json, l), remove: async () => {
    const r = await removePublisherService(serviceHost());
    await rm(autostartFile(), { force: true }); // a later server starts the awake teams again, also on the same boot
    return r;
  } });
  emit({ teams: names, service }, { json: o.json, human: () => `${names.length ? `Asleep: ${names.join(', ')}. ` : ''}Minions server: ${service.action}.` });
}

const hostRepoPresent = async (host: HostRuntime) =>
  (await host.exec(['git', '-C', host.paths.repo, 'rev-parse', '--git-dir'], { allowFailure: true, timeoutMs: 30_000 })).code === 0;

/** Yes/no with yes as the default; null without a terminal. */
async function confirmDefaultYes(question: string): Promise<boolean> {
  return (await confirmOrNull(question)) ?? false;
}
async function confirmOrNull(question: string): Promise<boolean | null> {
  if (!process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return !/^n(o)?$/i.test((await rl.question(`${question} `)).trim()); } finally { rl.close(); }
}

/** Yes/no; the default follows the (Y/n) / (y/N) marker; null without a terminal. */
async function confirmMarked(question: string): Promise<boolean | null> {
  if (!process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const a = (await rl.question(`${question} `)).trim();
    return a ? /^y(es)?$/i.test(a) : /\(Y\/n\)/.test(question);
  } finally { rl.close(); }
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(es)?$/i.test((await rl.question(`${question} `)).trim()); } finally { rl.close(); }
}

/** Registers host commands on the root program. */
/** The running runtime's transfer target (no auto-start: a backup or restore needs the runtime already up). */
async function runningTarget(projectId: string): Promise<{ project: ProjectJson; target: TransferTarget }> {
  const project = await loadHostProject(projectId);
  const host = new HostRuntime(project);
  if (!(await host.prepared())) throw new MinionsError('PRECONDITION', 'The host runtime has not been started for this project.', 'Run `minions start --no-attach` first.');
  await prepareHostRuntime(project);
  return { project, target: host.transferTarget() };
}

export function formatStateBackup(d: Awaited<ReturnType<typeof exportState>>): string {
  return [`State backup: ${d.archive} (${d.files} files, ${d.bytes} bytes, schema ${d.schemaVersion})`,
    ...d.skipped.map((s) => `  skipped ${s.path}: ${s.reason}`),
    ...(d.activeLeases ? [`warning: ${d.activeLeases} worker lease(s) were active; their in-flight work is not in the backup.`] : []),
    `Restore with: minions import --state ${shellQuote(d.archive)}`].join('\n');
}

async function exportStateCommand(out: string | undefined, o: { json: boolean; dryRun: boolean }): Promise<void> {
  const { projectId } = await projectForPath(process.cwd());
  await loadHostProject(projectId);
  if (o.dryRun) {
    emit({ dryRun: true, archive: out ? resolvePath(out) : `${projectPaths(projectId).exportsDir}/state-<time>.tar.gz`, includes: [...STATE_BACKUP_DIRS, ...STATE_BACKUP_FILES, 'minions.db (snapshot)'],
      excludes: ['secrets and tokens', 'the Claude login', 'import/', 'exports/', 'logs/', 'cache/', 'the workspace (use `minions pull` for branches)'] }, { json: o.json });
    return;
  }
  const { project, target } = await runningTarget(projectId);
  const r = await exportState(project, { out, target });
  emit(r, { json: o.json, human: formatStateBackup });
}

async function importStateCommand(file: string, o: { force: boolean; json: boolean; dryRun: boolean }): Promise<void> {
  const { projectId } = await projectForPath(process.cwd());
  await loadHostProject(projectId);
  if (o.dryRun) {
    const { archive, manifest } = await inspectStateBackup(file);
    emit({ dryRun: true, archive, valid: true, createdAt: manifest.createdAt, minionsVersion: manifest.minionsVersion, schemaVersion: manifest.schemaVersion, files: manifest.files.length, force: o.force },
      { json: o.json, human: () => `Would restore ${manifest.files.length} files from a valid backup of ${manifest.createdAt} (schema ${manifest.schemaVersion}); the current state would be kept under <state>/pre-restore/ (the newest ${PRE_RESTORE_KEEP} copies are kept).` });
    return;
  }
  // Validate before touching the runtime (importState validates again before copying).
  await inspectStateBackup(file);
  const { project, target } = await runningTarget(projectId);
  const r = await importState(project, file, { force: o.force, target });
  emit(r, { json: o.json, human: (d: typeof r) => [`Restored ${d.files} files into the host runtime state from ${d.archive} (backup of ${d.createdAt}).`,
    ...(d.container.previous ? [`Previous state kept in ${d.container.previous} (inside the runtime).`] : []),
    ...(d.container.releasedLeases?.length ? [`Released restored lease(s): ${d.container.releasedLeases.join(', ')}`] : []),
    ...d.container.warnings.map((w) => `warning: ${w}`)].join('\n') });
}

export function register(program: Command): void {
  const auth = registerAuth(program, async (plan) => { process.stderr.write(plan + '\n'); return confirm('Apply? (y/n)'); }, {
    // `auth set login --headless-token` (task-96): the token is read only here, from the host terminal (no echo) or a pipe; never from argv.
    readHeadlessToken: async ({ stdin }) => stdin ? readStdinSecret()
      : process.stdin.isTTY ? readSecret('Headless Claude token from `claude setup-token` (input hidden): ')
        : (() => { throw new MinionsError('PRECONDITION', 'No terminal to prompt for the headless token.', 'Run in a terminal, or pipe it: `minions auth set login --headless-token --stdin --yes < token-file`.'); })(),
    // The host runtime reads its token copies at the next start: nothing is applied to a running runtime.
    applySecrets: async (projectId) => {
      await loadHostProject(projectId);
      return 'not-running';
    },
  });
  program.command('init [path]')
    .description('Inspect a Git repository, propose an install plan, apply it, and verify the runtime')
    .addOption(new Option('--mode <mode>', 'independent (the agents run the project) or supervised (you review and merge all code); asked first when omitted').choices([...MODES]))
    .option('--private', 'private install: nothing is written into the repository')
    .option('--shared', 'shared install: writes .minions/config.json and .minions/README.md')
    .option('-y, --yes', 'accept defaults without prompting')
    .option('--config <file>', 'use a validated config file instead of the wizard')
    .option('--dry-run', 'show the plan without writing anything')
    .option('--attach', 'attach this repository to the project id in .minions/config.json')
    .option('--new-identity', 'create a new project identity for this repository')
    .action(action(async (path: string | undefined, o: { mode?: Mode; private?: boolean; shared?: boolean; yes?: boolean; config?: string; dryRun?: boolean; attach?: boolean; newIdentity?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      if (o.private && o.shared) throw new MinionsError('INVALID_CONFIG', '--private and --shared are mutually exclusive.');
      const interactive = !o.yes && !o.config && !json && process.stdin.isTTY;
      if (!o.yes && !o.config && !interactive && !o.dryRun) {
        throw new MinionsError('PRECONDITION', 'init needs a terminal for the wizard.', 'Pass --yes to accept defaults or --config <file>.');
      }
      const io = interactive ? readlineIO() : undefined;
      try {
        const r = await runInit({
          path: resolvePath(path ?? '.'), mode: o.mode, visibility: o.private ? 'private' : o.shared ? 'shared' : undefined,
          yes: !interactive, configFile: o.config ? resolvePath(o.config) : undefined, dryRun: o.dryRun,
          attach: o.attach, newIdentity: o.newIdentity, io,
        });
        emit(r, { json, human: formatInit });
      } finally { io?.close?.(); }
    }));

  program.command('setup [path]')
    .description('Guided end-to-end setup: init wizard, local integration, Telegram, runtime start, import, coordinator')
    .addOption(new Option('--mode <mode>', 'independent (the agents run the project) or supervised (you review and merge all code); asked first when omitted').choices([...MODES]))
    .option('--private', 'private install: nothing is written into the repository')
    .option('--shared', 'shared install: writes .minions/config.json and .minions/README.md')
    .option('-y, --yes', 'non-interactive: accept defaults (optional integrations off unless a token is piped)')
    .option('--dry-run', 'show what setup would do without writing, prompting for secrets, or starting anything')
    .option('--telegram-token-stdin', 'read the Telegram bot token from the first line of piped stdin')
    .option('--hub-project <name>', 'while the minions server is on telegram-hub: register the team under this name, as a hub project of its own')
    // Same semantics as `minions init` (install.sh passes init options through to setup).
    .option('--config <file>', 'use a validated config file instead of the init wizard (skips the questions it covers)')
    .option('--attach', 'attach this repository to the project id in .minions/config.json')
    .option('--new-identity', 'create a new project identity for this repository')
    .option('--no-attach-coordinator', 'do not offer to attach the coordinator at the end')
    .action(action(async (path: string | undefined, o: { mode?: Mode; private?: boolean; shared?: boolean; yes?: boolean; dryRun?: boolean; telegramTokenStdin?: boolean; hubProject?: string; config?: string; attach?: boolean; newIdentity?: boolean; attachCoordinator: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      if (o.private && o.shared) throw new MinionsError('INVALID_CONFIG', '--private and --shared are mutually exclusive.');
      const piped = !!o.telegramTokenStdin;
      const interactive = !o.yes && !o.dryRun && !json && !piped && !!process.stdin.isTTY;
      // Like init, --config is a non-interactive alternative to --yes (token questions then need stdin).
      if (!o.yes && !o.config && !o.dryRun && !interactive) {
        throw new MinionsError('PRECONDITION', 'setup needs a terminal for its questions.', 'Pass --yes to accept the defaults or --config <file> (the Telegram token can be piped with --telegram-token-stdin), or --dry-run.');
      }
      const target = resolvePath(path ?? '.');
      let tokens: { telegram?: string } | undefined;
      // A missing line is an empty token: runSetup rejects it instead of silently skipping the step.
      if (piped && !o.dryRun) tokens = { telegram: (await readStdinLines(1))[0] ?? '' };
      const io = interactive ? readlineIO() : undefined;
      try {
        const r = await runSetup({
          path: target, mode: o.mode, visibility: o.private ? 'private' : o.shared ? 'shared' : undefined,
          yes: !interactive, dryRun: o.dryRun, io, tokens, hubProject: o.hubProject, runtime: setupRuntime(json, target),
          configFile: o.config ? resolvePath(o.config) : undefined, attach: o.attach, newIdentity: o.newIdentity,
        });
        emit(r, { json, human: formatSetup });
        if (r.steps.some((s) => s.status === 'failed')) process.exitCode = 1;
        const tty = interactive && !!process.stdout.isTTY && !!io;
        // The coordinator is a TUI in tmux: attaching needs a terminal.
        if (r.ready && tty && o.attachCoordinator && /^y(es)?$/i.test(await io!.ask('Attach to the coordinator now? (y/n)', 'y'))) {
          io!.close?.();
          // Same path as `minions start` (dedicated tmux server, key refresh timer).
          process.chdir(r.init.plan.repoPath);
          await startHost(json, { attach: true });
        }
      } finally { io?.close?.(); }
    }));

  program.command('doctor')
    .description('Check host tools, the host runtime, Claude auth, and configuration; outside a repository: every project on this machine')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      if (await outsideRepo()) {
        const f = await runFleetDoctor(realFleetDoctorOps(process.cwd()));
        emit(json ? { host: f.host, projects: f.projects } : f, { json, human: formatFleetDoctor });
        return applyDoctorExit(f);
      }
      const r = await runDoctor({ cwd: process.cwd() });
      emit(r, { json, human: formatDoctor });
      applyDoctorExit(r);
    }));

  program.command('start')
    .description('Start the host runtime, import the repo, and attach the coordinator; outside a repository: install and start the minions server')
    .option('--no-attach', 'start the runtime without attaching to the coordinator')
    .action(action(async (o: { attach: boolean }, cmd: Command) => {
      requireMode('host');
      const { json } = globalOpts(cmd);
      if (await outsideRepo()) {
        const service = await installPublisherService(serviceHost());
        emit({ service }, { json, human: () => [`Minions server: ${service.action}, started. It starts the teams that are awake.`, ...service.warnings.map((w) => `warning: ${w}`)].join('\n') });
        return;
      }
      const { projectId, entry } = await projectForPath(process.cwd());
      await loadHostProject(projectId);
      await setAutostart(projectId, true); // the host service starts it again after a reboot (multi-project.md part 4)
      await endSleep(projectId, !!entry.sleeping).catch((e: unknown) => say(json, `warning: starts may still be paused by the sleep: ${(e as Error).message}`));
      return startHost(json, o);
    }));

  program.command('upgrade')
    .description('Upgrade the host runtime (plugin and shims) to the installed minions (drains workers, keeps the workspace); outside a repository: every running project, one after another')
    .option('--timeout <seconds>', `wait this long for active workers (default ${DEFAULT_UPGRADE_TIMEOUT_SEC}; 0 with --now)`)
    .option('--now', 'release workers still active when the wait ends (reported as interrupted, re-dispatched after)')
    .option('--from-container [branch]', 'first export the agents\' branches from the runtime workspace and fast-forward <branch> (default: the base branch) to minions/<base>; strict fast-forward on a clean tree only')
    .option('--rebuild-cli', 'in a minions checkout: allow rebuilding/reinstalling the global CLI from it (runs its npm scripts and build on the host; review it first)')
    .option('--dry-run', 'list the steps without changing anything')
    .option('--all', 'the same as outside a repository (kept for the update of an older minions)')
    .option('--server', 'move this project onto the minions server: worktrees of your repository and a topic on telegram-hub or in the Telegram group (asks first; --dry-run only checks)')
    .action(action(async (o: UpgradeFlags & { all?: boolean; server?: boolean }, cmd: Command) => {
      const { json, dryRun } = globalOpts(cmd);
      if (runtimeMode() !== 'host') {
        throw new MinionsError('INCOMPATIBLE_RUNTIME', '`minions upgrade` runs only on the host.', 'In the runtime, record a request for the owner: `minions settings requests add upgrade --reason <text> [--sync [branch]]`.');
      }
      if (o.server) {
        if (Object.keys(o).some((k) => k !== 'server' && k !== 'dryRun')) throw new MinionsError('PRECONDITION', '--server goes with no other option of `upgrade` than --dry-run.');
        const project = await loadHostProject((await projectForPath(process.cwd())).projectId);
        const r = await migrateToServer(project, realMigrateDeps(project, { confirm, log: (m) => say(json, m) }), { dryRun });
        emit(r, { json, human: formatMigrate });
        if (r.problems?.length) process.exitCode = 1;
        return;
      }
      const outside = await outsideRepo();
      const fleet = !!o.all || outside;
      if (fleet) refuseFleetFlags(o);
      const timeoutSec = upgradeTimeout(o.timeout, !!o.now);
      const ref = outside ? null : await projectForPath(process.cwd());
      if (fleet || !ref) { await upgradeAll(ref, o, { json, dryRun, timeoutSec }); return; }
      const r = await upgradeProject(await loadProjectJson(ref.projectId), ref.repoPath, o, { json, dryRun, timeoutSec, source: true });
      emit(r, { json, human: formatUpgrade });
      if (!r.ok) process.exitCode = 1;
    }));

  type UpgradeFlags = { timeout?: string; now?: boolean; fromContainer?: string | boolean; rebuildCli?: boolean };
  /** The per-project upgrade of `project` (given explicitly; `source`: also the CLI source phase, single upgrade only). */
  async function upgradeProject(project: ProjectJson, repoPath: string, o: UpgradeFlags, g: { json: boolean; dryRun: boolean; timeoutSec: number; source: boolean }) {
    const { json, dryRun, timeoutSec } = g;
    const ref = { repoPath };
    // Host runtime (task-7): no image or container; the phases run through the shim (src/host/upgrade-host.ts).
    requireHostProject(project);
    const hostRt = new HostRuntime(project);
    const hostTarget = hostUpgradeTarget(project, hostRt);
    // A team running at upgrade time comes back after a reboot (multi-project.md part 4, open question 2).
    if (!dryRun && !(await loadRegistry()).projects[project.projectId]?.sleeping && await ownCoordinatorRunning(project.projectId, undefined, project).catch(() => false)) await setAutostart(project.projectId, true);
    // The rest of the upgrade, as run again by the new CLI after a reinstall (or by the user after a stop).
    const checkout = isMinionsCheckout(ref.repoPath) ? ref.repoPath : null;
    const mode = upgradeSourceMode({ fromContainer: o.fromContainer !== undefined, checkout });
    const flags = [...(o.timeout !== undefined ? ['--timeout', String(timeoutSec)] : []), ...(o.now ? ['--now'] : [])];
    return runUpgrade({
      source: !g.source ? undefined : () => runSourcePhase({
        dryRun, handoff: process.env[HANDOFF_ENV] === '1', rebuildCli: !!o.rebuildCli, runningRoot: packageRoot(), log: (m) => say(json, m),
        checkout,
        sync: mode !== 'container' ? null : {
          repo: ref.repoPath, baseBranch: project.baseBranch,
          branch: typeof o.fromContainer === 'string' ? o.fromContainer : project.baseBranch,
          exportRepo: async () => {
            if (!(await hostRt.prepared())) throw new MinionsError('PRECONDITION', '--from-container needs the host runtime started (it exports from it).', 'Run `minions start --no-attach`, or upgrade without --from-container.');
            // Refuse before touching anything (the shim included): the preflight in runUpgrade only runs after this
            // source phase. The shim is left as it is here; the transfer target creates its own dirs.
            const problem = await hostTarget.cliProblem();
            if (problem) throw new MinionsError('PRECONDITION', `Upgrade not started: ${problem}.`);
            return exportRepo(project, { repoPath: ref.repoPath, target: hostRt.transferTarget() });
          },
        },
        agentWritable: agentWritableDirs(project.projectId),
        continueArgs: ['--json', 'upgrade', ...flags],
        rerun: ['minions', 'upgrade', ...flags].join(' '),
      }),
      projectId: project.projectId, timeoutSec, now: o.now, dryRun, keepSyncRequests: !g.source,
      host: hostTarget,
      refresh: () => refreshForUpgrade(project),
      checkPlugin: async () => pluginMismatch(await checkPlugin(project, (await loadEffectiveConfig(project)).config)),
      materialize: () => materializeSecrets(project.projectId),
      log: (m) => say(json, m),
    });
  }

  /** Every registered project in turn; with --all in a repository the source phase of that checkout first, once. */
  async function upgradeAll(cwdRef: ProjectRef | null, o: UpgradeFlags, g: { json: boolean; dryRun: boolean; timeoutSec: number }): Promise<void> {
    const cwdProject = cwdRef ? await loadProjectJson(cwdRef.projectId).catch(() => null) : null;
    const flags = ['--all', ...(o.timeout !== undefined ? ['--timeout', String(g.timeoutSec)] : []), ...(o.now ? ['--now'] : [])];
    const r = await runFleetUpgrade({
      ...realFleetDoctorOps(process.cwd()),
      source: async () => !cwdRef ? null : runSourcePhase({
        dryRun: g.dryRun, handoff: process.env[HANDOFF_ENV] === '1', rebuildCli: false, runningRoot: packageRoot(), log: (m) => say(g.json, m),
        checkout: isMinionsCheckout(cwdRef.repoPath) ? cwdRef.repoPath : null, sync: null,
        ...(cwdProject?.runtime === 'host' ? { agentWritable: agentWritableDirs(cwdProject.projectId) } : {}),
        continueArgs: ['--json', 'upgrade', ...flags], rerun: ['minions', 'upgrade', ...flags].join(' '),
      }),
      running: async (p) => new HostRuntime(requireHostProject(p.project!)).isRunning(),
      current: async () => false, // no restart check for the host runtime: always upgraded
      upgrade: (p) => upgradeProject(p.project!, p.repoPath, o, { ...g, source: false }),
      log: (m) => say(g.json, m),
    }, { dryRun: g.dryRun });
    emit(r, { json: g.json, human: formatFleetUpgrade });
    if (!r.ok) process.exitCode = 1;
  }

  program.command('down')
    .description('Stop the team: the host runtime\'s tmux server (workspace and state kept); on the minions server its workers and jobs finish first. Outside a repository: every team, then the server itself')
    .option('--now', 'do not wait for running workers and jobs')
    .option('--dry-run', 'show what would be stopped')
    .action(action(async (o: { now?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json, dryRun } = globalOpts(cmd);
      if (await outsideRepo()) return downServer({ json, dryRun, now: !!o.now });
      const { projectId, entry } = await projectForPath(process.cwd());
      const project = await loadHostProject(projectId);
      if (!o.now && !dryRun && (project.layout || entry.topicId !== undefined)) return sleepHere(json, projectId);
      if (!dryRun) await setAutostart(projectId, false); // stopped on purpose: not started again after a reboot
      const host = new HostRuntime(project);
      const was = dryRun ? false : await host.down();
      if (!dryRun) await clearSecrets(projectId);
      emit({ projectId, runtime: 'host', stopped: !dryRun, wasRunning: was, dryRun }, { json, human: () => dryRun
        ? `Would stop the host runtime (tmux server ${host.paths.tmuxSocket}) and remove the materialized token copies.`
        : `Stopped the host runtime (tmux server ${host.paths.tmuxSocket}${was ? '' : ', was not running'}); workspace and state kept in ${host.paths.root}.` });
    }));

  program.command('import')
    .description('Import committed history of the base branch into the runtime workspace (git bundle); with --state, restore a state backup instead')
    .option('--state <file>', 'restore runtime state (backlog, notes, briefs, results, runtime DB) from a backup written by `minions export --state`')
    .option('--force', 'with --state: restore even while worker leases are active or the coordinator holds the project lock (a running session supervisor or dispatcher is stopped first)')
    .option('--dry-run', 'show what would be imported')
    .action(action(async (o: { state?: string; force?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json, dryRun } = globalOpts(cmd);
      if (o.force && !o.state) throw new MinionsError('PRECONDITION', '--force applies only to --state.', 'Use `minions import --state <file> --force`.');
      if (o.state) return importStateCommand(o.state, { force: !!o.force, json, dryRun });
      if (dryRun) {
        const { projectId } = await projectForPath(process.cwd());
        const p = await loadHostProject(projectId);
        emit({ dryRun: true, baseBranch: p.baseBranch, note: 'committed history only; dirty, untracked and ignored files are not imported' }, { json });
        return;
      }
      const { projectId } = await projectForPath(process.cwd());
      await loadHostProject(projectId);
      const h = await ensureHost(json);
      const r = await importRepo(h.project, { repoPath: (await projectForPath(process.cwd())).repoPath, target: h.host.transferTarget() });
      emit(r, { json, human: (d: typeof r) => [`Imported ${d.baseBranch} @ ${d.commit.slice(0, 12)} into the host runtime workspace.`,
        ...d.warnings.map((w) => `warning: ${w}`)].join('\n') });
    }));

  // `minions pull` (docs/design/autonomy.md Decision 13).
  const pull = async (json: boolean, dryRun: boolean, ffMain: boolean) => {
    const ref = await projectForPath(process.cwd());
    const project = await loadHostProject(ref.projectId);
    if (dryRun) { emit({ dryRun: true, target: 'refs/remotes/minions/*', ffMain }, { json }); return; }
    const host = new HostRuntime(project);
    if (!(await host.prepared())) throw new MinionsError('PRECONDITION', 'The host runtime has not been started for this project.', 'Run `minions start --no-attach` first.');
    await prepareHostRuntime(project);
    const r = await exportRepo(project, { repoPath: ref.repoPath, target: host.transferTarget() });
    const exec: RuntimeExec = (args) => host.exec(args, { allowFailure: true, timeoutMs: 60_000 });
    const ff = ffMain ? await fastForwardBase(ref.repoPath, project.baseBranch) : null;
    const goals = await exportGoals(json, project, null, exec, { print: false });
    const out = { ...r, ff, goals };
    const name = (full: string) => full.replace(/^refs\/remotes\//, '');
    emit(out, { json, human: (d: typeof out) => [
      ...(d.changes.length ? d.changes.map((c) => `  ${name(c.ref)}: ${c.from?.slice(0, 12) ?? '(new)'} -> ${c.to?.slice(0, 12) ?? '(deleted)'}`) : ['  no ref changes']),
      d.tasks.length ? `Delivered/landed tasks (git merge <ref>): ${d.tasks.map((t) => name(t.ref)).join(', ')}` : 'No delivered or landed task branches.',
      d.ff ? `${project.baseBranch}: ${d.ff.applied ? `fast-forwarded (${d.ff.reason})` : `${d.ff.action === 'up-to-date' ? 'up to date' : 'not moved'}: ${d.ff.reason}`}` : `${project.baseBranch}: not touched (--no-ff-main); minions/${project.baseBranch} has the agents' base`,
      d.ff?.applied ? 'No other local branch was modified.' : d.goals.added.length ? 'Local branches were not modified.' : 'Local branches and the working tree were not modified.',
      ...goalsExportLines(d.goals)].join('\n') });
  };

  program.command('pull')
    .description('Fetch the agents\' branches into refs/remotes/minions/* (delivered and landed tasks as minions/task-<id>, the agents\' base as minions/<base>), then fast-forward your base branch to it when the checkout is clean and on it')
    .option('--no-ff-main', 'only fetch; never move the base branch')
    .option('--dry-run', 'show what would be fetched')
    .action(action(async (o: { ffMain: boolean }, cmd: Command) => {
      requireMode('host');
      const { json, dryRun } = globalOpts(cmd);
      await pull(json, dryRun, o.ffMain);
    }));

  program.command('export')
    .description('With --state, write a state backup (fetch the agents\' branches with `minions pull`)')
    .option('--state [file]', 'write a backup of the runtime state (backlog, notes, briefs, results, runtime DB snapshot; no secrets, no Claude login) to <file> (default: <project>/exports/state-<time>.tar.gz)')
    .option('--dry-run', 'show what would be exported')
    .action(action(async (o: { state?: string | boolean }, cmd: Command) => {
      requireMode('host');
      const { json, dryRun } = globalOpts(cmd);
      if (o.state === undefined) throw new MinionsError('PRECONDITION', '`minions export` only writes a state backup (--state).', 'Fetch the agents\' branches with `minions pull` (`--no-ff-main` leaves your base branch alone).');
      return exportStateCommand(typeof o.state === 'string' ? o.state : undefined, { json, dryRun });
    }));

  auth.command('telegram')
    .description('Store the Telegram bot token (prompted without echo; Keychain or a 0600 host file)')
    .option('--stdin', 'read the token from piped stdin instead of the terminal prompt')
    .option('--verify', 'check the token with the Telegram Bot API (getMe) before storing it')
    .option('--hub', 'use the telegram-hub service of this machine (one bot for every project) instead of a bot of its own')
    .option('--hub-project <name>', 'with --hub: register the team under this name, as a hub project of its own (when the repository already is one, such as an app\'s)')
    .option('--remove', 'delete the stored token and its reference')
    .option('--dry-run', 'show the guidance and storage location without prompting')
    .action(action(async (o: { stdin?: boolean; verify?: boolean; hub?: boolean; hubProject?: string; remove?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json, dryRun } = globalOpts(cmd);
      if (o.hubProject !== undefined && !o.hub) throw new MinionsError('PRECONDITION', '--hub-project goes with --hub.');
      const ref = await projectForPath(process.cwd());
      const project = await loadHostProject(ref.projectId);
      // The host runtime reads the token at the next start: nothing is applied to a running runtime here.
      if (o.remove) {
        const r = dryRun ? { removed: false, backend: null } : await removeTelegramToken(project.projectId);
        emit({ projectId: project.projectId, dryRun, ...r, appliedToRunningContainer: false }, { json, human: () => dryRun ? 'Would remove the stored Telegram bot token.'
          : r.removed ? `Removed the Telegram bot token (${r.backend}).` : 'No Telegram bot token was stored.' });
        return;
      }
      if (o.hub) {
        if (o.stdin || o.verify) throw new MinionsError('PRECONDITION', '--hub takes the key from telegram-hub: it does not go with --stdin or --verify.');
        if (dryRun) { emit({ projectId: project.projectId, dryRun: true, hub: hubDir() }, { json, human: () => `Would register ${ref.repoPath} with telegram-hub (${hubDir()})${o.hubProject === undefined ? '' : ` as ${o.hubProject}`} and store its key in place of a bot token.` }); return; }
        const h = await connectTeam({ projectId: project.projectId, repoPath: ref.repoPath, name: basename(ref.repoPath), hubProject: o.hubProject });
        const r = await provisionTelegramToken({ projectId: project.projectId, token: h.credential, repoPath: ref.repoPath });
        const channel = await offerAutoChannel(project, { interactive: !json && !!process.stdin.isTTY, confirm: confirmDefaultYes });
        emit({ ...r, hubProject: h.project, bot: h.bot, paired: h.paired, appliedToRunningContainer: false, channel: { switchedToAuto: channel.switched, hint: channel.hint } }, { json, human: () => [
          `Connected to telegram-hub as ${h.project}${h.bot ? ` (bot @${h.bot})` : ''}; its key is in ${backendLabel(r.backend)} (${r.ref}).`,
          ...(h.paired ? [] : ['warning: telegram-hub is not paired with your Telegram account yet: run `telegram-hub setup`.']),
          ...r.warnings.map((w) => `warning: ${w}`),
          ...(channel.result ? [formatChannelSet(channel.result)] : []),
          ...(channel.hint ? [`hint: ${channel.hint}`] : []),
          'It applies at the next `minions start` (`minions down && minions start` when running). No pairing here: only the owner paired with the hub reaches the coordinator.',
        ].join('\n') });
        return;
      }
      const guidance = telegramBotGuidance();
      if (dryRun) { emit({ projectId: project.projectId, dryRun: true, guidance, mountedPath: CONTAINER.telegramTokenFile }, { json, human: () => guidance.join('\n') }); return; }
      say(json, guidance.join('\n'));
      // The token is read only here, from the host terminal (no echo) or a pipe; never from argv.
      const token = o.stdin ? await readStdinSecret()
        : process.stdin.isTTY ? await readSecret('Telegram bot token (input hidden): ')
          : (() => { throw new MinionsError('PRECONDITION', 'No terminal to prompt for the token.', 'Run in a terminal, or pipe it: `minions auth telegram --stdin < token-file`.'); })();
      const r = await provisionTelegramToken({ projectId: project.projectId, token, repoPath: ref.repoPath, verify: !!o.verify });
      // Explicit "terminal" would leave the token unused: offer auto (same path as `minions channel set auto`).
      const interactive = !o.stdin && !json && !!process.stdin.isTTY;
      const channel = await offerAutoChannel(project, { interactive, confirm: confirmDefaultYes });
      const eff = await loadEffectiveConfig(project).catch(() => undefined);
      const resolved = eff ? await hostChannel(project, eff.config) : null;
      emit({ ...r, mountedPath: CONTAINER.telegramTokenFile, appliedToRunningContainer: false,
        channel: { configured: resolved?.configured ?? channel.configured, effective: resolved?.effective ?? 'terminal', reason: resolved?.reason ?? null, switchedToAuto: channel.switched, hint: channel.hint } }, { json, human: () => [
        `Stored the Telegram bot token for ${botLabel(r.botId)} in ${backendLabel(r.backend)} (${r.ref}).`,
        r.verification ? `Verification: ${r.verification.status} — ${r.verification.detail}` : 'Not checked with Telegram (pass --verify to call getMe).',
        ...r.warnings.map((w) => `warning: ${w}`),
        'The host runtime copies it for the minions channel server (only that process reads it) on the next `minions start` (`minions down && minions start` when running).',
        ...(channel.result ? [formatChannelSet(channel.result)] : []),
        resolved ? `communication.channel: ${formatChannel(resolved)}` : '',
        ...(channel.hint ? [`hint: ${channel.hint}`] : []),
        ...(resolved?.effective === 'telegram' ? [
          ...(channel.result ? [] : ['Start (or restart) with Telegram: `minions down && minions start` (relaunches the coordinator).']),
          'Then pair in a terminal on the host: DM your bot, run `minions telegram access pair <code>`, then `minions telegram access policy allowlist`.',
        ] : []),
      ].filter(Boolean).join('\n') });
    }));

  auth.command('codex')
    .description('Store the OpenAI API key for Codex process workers (prompted without echo; Keychain or a 0600 host file)')
    .option('--stdin', 'read the key from piped stdin instead of the terminal prompt')
    .option('--remove', 'delete the stored key and its reference')
    .option('--dry-run', 'show the guidance and storage location without prompting')
    .action(action(async (o: { stdin?: boolean; remove?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json, dryRun } = globalOpts(cmd);
      const ref = await projectForPath(process.cwd());
      const project = await loadHostProject(ref.projectId);
      // Nothing is applied to a running runtime here: the key is read at the next start.
      if (o.remove) {
        const r = dryRun ? { removed: false, backend: null } : await removeCodexKey(project.projectId);
        emit({ projectId: project.projectId, dryRun, ...r, appliedToRunningContainer: false }, { json, human: () => dryRun ? 'Would remove the stored OpenAI API key (Codex).'
          : r.removed ? `Removed the OpenAI API key (${r.backend}).` : 'No OpenAI API key was stored.' });
        return;
      }
      const guidance = codexKeyGuidance();
      if (dryRun) { emit({ projectId: project.projectId, dryRun: true, guidance, mountedPath: CONTAINER.codexKeyFile }, { json, human: () => guidance.join('\n') }); return; }
      say(json, guidance.join('\n'));
      // The key is read only here, from the host terminal (no echo) or a pipe; never from argv.
      const token = o.stdin ? await readStdinSecret()
        : process.stdin.isTTY ? await readSecret('OpenAI API key (input hidden): ')
          : (() => { throw new MinionsError('PRECONDITION', 'No terminal to prompt for the key.', 'Run in a terminal, or pipe it: `minions auth codex --stdin < key-file`.'); })();
      const r = await provisionCodexKey({ projectId: project.projectId, token, repoPath: ref.repoPath });
      emit({ ...r, mountedPath: CONTAINER.codexKeyFile, appliedToRunningContainer: false }, { json, human: () => [
        `Stored the OpenAI API key in ${backendLabel(r.backend)} (${r.ref}).`,
        ...r.warnings.map((w) => `warning: ${w}`),
        'It is read at the next `minions start`.',
      ].join('\n') });
    }));

  registerAuthPublisher(auth, { readSecret, readStdin: readStdinSecret, say });

  registerMode(program);
  registerDefaults(program);
  registerChannel(program, { confirm: confirmOrNull });
  registerSecrets(program);

  registerSettings(program, { confirm: confirmMarked });

  program.command('uninstall')
    .description('Remove generated files unchanged since generation; keep the runtime data unless --delete-data')
    .option('--delete-data', 'also delete the host runtime data (workspace clone with the agents\' branches, backlog, runtime DB)')
    .option('-y, --yes', 'confirm without prompting')
    .option('--dry-run', 'show what would be removed')
    .action(action(async (o: { deleteData?: boolean; yes?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json, dryRun } = globalOpts(cmd);
      const r = await runUninstall({ cwd: process.cwd(), deleteData: o.deleteData, yes: o.yes, dryRun, confirm });
      emit(r, { json, human: formatUninstall });
    }));
}
