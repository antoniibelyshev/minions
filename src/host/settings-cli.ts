// `minions settings [--list | --explain] | settings set <key> <value> | settings restart` (host): applies changes from
// the settings model (src/host/settings.ts): validation, the loosening confirmation, the write to the
// right layer, regeneration of the derived files, and the graceful coordinator restart
// (`minions coordinator restart --recover` in the runtime, the same call `minions upgrade` makes; it is
// refused while worker leases are active, so running workers are never interrupted).
// `settings requests [--all]` lists the upgrade and publish requests recorded in the runtime (src/runtime/change-requests.ts);
// `settings requests add upgrade|publish` records one in the runtime; `settings requests apply <id>` on the host
// approves one from the terminal (a publish request is pushed after a confirmation); the hidden `settings requests serve` is the host publisher (docs/design/autonomy.md Decision 17).
// `settings requests observe [text]` on the host builds the observation bundle in this project's runtime and files it
// into the intake project directly (docs/design/multi-project.md part 5); without text and --task, a project observation.
// `settings requests file-task` in the runtime records a task for another project (part 6).
import { basename } from 'node:path';
import type { Command } from 'commander';
import { projectOverlayText } from './control-overlay.js';
import { action, globalOpts, requireMode, runtimeMode } from '../core/cli-helpers.js';
import type { RunOptions, RunResult } from '../core/exec.js';
import { turnWaitExec } from '../runtime/coordinator-ready.js';
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { emit, redact } from '../core/output.js';
import { readJson } from '../core/fsutil.js';
import { openBacklog } from '../backlog/factory.js';
import { validateConfig } from '../config/resolve.js';
import type { MinionsConfig } from '../config/schema.js';
import { withControl } from '../runtime/control.js';
import { recordObservation } from '../runtime/observation.js';
import { formatFileTask, recordFileTask, reportToOf } from '../runtime/file-task.js';
import { isWorkerCaller } from '../backlog/commands.js';
import {
  expireSyncRequests, FULL_SHA, NO_REMOTE_HINT, NO_REMOTE_MESSAGE, formatRecord, formatRequestLine, formatRequests, listChangeRequests, markChangeRequest, recordRequest,
  runtimeProjectFacts, TASK_ID_PATTERN, UPGRADE_NEXT, withRequestDb, type ChangeRequestView, type RecordResult,
} from '../runtime/change-requests.js';
import { runtimePaths } from '../runtime/paths.js';
import { git, revParse } from '../runtime/worktree.js';
import { fileObservation, observationTarget, markIn, NO_INTAKE, applyFromTerminal, realObservationDeps, realOps, runPublisher, type ObservationDeps, type TerminalApply } from './publisher.js';
import { parseEnvelope } from './transfer.js';
import { runOwnerUpdate } from './update-pass.js';
import { readlineIO } from './wizard.js';
import { revisionConflict } from './config-write.js';
import { loadEffectiveConfig, loadHostProject, type ProjectJson } from './project.js';
import { projectForPath } from './registry.js';
import { HostRuntime } from './runtime.js';
import {
  SETTING_GROUPS, formatValue, listSettings, loadSettingsContext, parseSettingValue, planSetting, requireSetting, takesEffectOf, writeSetting,
  type SettingChange, type SettingClass, type SettingLayer, type SettingView, type SettingsContext, type TakesEffect,
} from './settings.js';

/** The runtime operations settings needs (faked in tests). */
export interface SettingsRuntime {
  running(project: ProjectJson): Promise<boolean>;
  exec(project: ProjectJson, args: string[], opts?: RunOptions): Promise<RunResult>;
}

export const defaultSettingsRuntime: SettingsRuntime = {
  running: (p) => new HostRuntime(p).isRunning().catch(() => false),
  exec: (p, args, opts) => new HostRuntime(p).exec(args, { allowFailure: true, timeoutMs: 120_000, ...opts }),
};

export interface SettingsApplyDeps {
  runtime: SettingsRuntime;
  /** Yes/no question; null when no terminal can answer. */
  confirm: (question: string) => Promise<boolean | null>;
}

const lastJson = <T>(stdout: string): { ok: boolean; data?: T; error?: { message?: string } } | null => {
  try { return JSON.parse(stdout.trim().split('\n').filter(Boolean).at(-1) ?? ''); } catch { return null; }
};

/** Pause flags of the running runtime (`minions status --json`), or null. */
export async function runtimePaused(project: ProjectJson, runtime: SettingsRuntime): Promise<SettingsContext['paused']> {
  if (!(await runtime.running(project))) return null;
  const env = lastJson<{ paused?: { intake: boolean; starts: boolean } }>((await runtime.exec(project, ['minions', 'status', '--json'])).stdout);
  return env?.ok && env.data?.paused ? env.data.paused : null;
}

export interface RestartOutcome { action: 'restarted' | 'refused' | 'not-running' | 'failed' | 'skipped' | 'offered'; detail: string }

export const RESTART_LATER = 'Restart the coordinator later with `minions settings restart` (graceful: waits for no active workers).';

/**
 * Graceful coordinator restart in the runtime: refused (not forced) while worker leases are active. Runs the
 * `workspace setup` step of `minions start` first, through the shim (outside the sandbox), so git.identity applies
 * (docs/design/host-only-runtime.md H4).
 */
export async function restartCoordinator(project: ProjectJson, runtime: SettingsRuntime): Promise<RestartOutcome> {
  if (!(await runtime.running(project))) return { action: 'not-running', detail: 'the runtime is not running; the next `minions start` uses the new settings' };
  const setup = await runtime.exec(project, ['minions', 'workspace', 'setup', '--json']);
  if (setup.code !== 0) {
    const env = lastJson(setup.stdout);
    return { action: 'failed', detail: `workspace setup failed: ${env?.error?.message ?? ((setup.stderr || setup.stdout).trim().split('\n').at(-1) ?? 'no output')}` };
  }
  const r = await runtime.exec(project, ['minions', 'coordinator', 'restart', '--recover', '--json'], turnWaitExec(120_000, (line) => { process.stderr.write(line + '\n'); }));
  const env = lastJson<{ action?: string; reason?: string }>(r.stdout);
  if (env?.ok) return { action: 'restarted', detail: `${env.data?.action ?? 'restarted'} (${env.data?.reason ?? ''})` };
  const msg = env?.error?.message ?? ((r.stderr || r.stdout).trim().split('\n').at(-1) ?? 'no output');
  return /active worker lease/.test(msg) ? { action: 'refused', detail: `${msg} ${RESTART_LATER}` } : { action: 'failed', detail: msg };
}

export interface SetOptions {
  layer?: SettingLayer;
  /** Confirm loosening changes and the restart without asking. */
  yes?: boolean;
  /** true: restart without asking; false: never restart (only offer); undefined: ask. */
  restart?: boolean;
  dryRun?: boolean;
  /** Refuse (CONFLICT, nothing written) unless the config is still at this configRevision. */
  expectRevision?: number;
}

/** Parses --expect-revision (a whole number >= 1). */
export function parseRevision(raw: string): number {
  const n = /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) throw new MinionsError('PRECONDITION', `--expect-revision must be a whole number >= 1 (got "${raw}").`);
  return n;
}

export interface SetResult {
  key: string;
  from: unknown;
  to: unknown;
  layer: SettingLayer | 'runtime';
  file: string | null;
  changed: boolean;
  written: boolean;
  dryRun: boolean;
  loosens: string | null;
  needsRestart: boolean;
  /** How a change of this setting takes effect (live / restart / fixed). */
  class: SettingClass;
  /** Host-owned setting (policy, permissions, isolation). */
  hostOwned: boolean;
  /** When this change takes effect: now or after a coordinator restart; null when nothing changed. */
  takesEffect: TakesEffect | null;
  /** One-line explanation of takesEffect (empty when nothing changed). */
  effect: string;
  restart: RestartOutcome | null;
  warnings: string[];
  nextSteps: string[];
}

/** The one-line explanation of when a change takes effect. */
export function effectText(t: TakesEffect | null, dryRun = false): string {
  const w = dryRun ? 'would take' : 'takes';
  if (t === 'now') return `${w} effect now: the runtime reads the regenerated config on its next command (the coordinator prompt catches up at its next restart)`;
  if (t === 'restart') return `${w} effect after a coordinator restart (\`minions settings restart\`; graceful, refused while workers are active)`;
  return '';
}

/** Applies one setting (config or runtime control). Never prints secrets; throws before writing on invalid input. */
export async function applySetting(ctx: SettingsContext, key: string, input: string, o: SetOptions, deps: SettingsApplyDeps): Promise<SetResult> {
  const def = requireSetting(key);
  const value = parseSettingValue(def, input);
  const { project } = ctx;
  const dryRun = !!o.dryRun;
  if (def.type === 'control') {
    if (o.expectRevision !== undefined) throw new MinionsError('PRECONDITION', `--expect-revision applies to configuration settings; ${key} is a runtime control.`);
    const which = key === 'pause.intake' ? 'intake' : 'starts';
    const from = ctx.paused ? (ctx.paused[which] ? 'paused' : 'running') : null;
    const base = { key, from, to: value, layer: 'runtime' as const, file: null, dryRun, loosens: null, needsRestart: false,
      class: def.class, hostOwned: def.hostOwned, restart: null, warnings: [] };
    const now = (changed: boolean) => ({ takesEffect: changed ? 'now' as const : null, effect: changed ? `${dryRun ? 'would take' : 'takes'} effect now: applied to the running runtime` : '' });
    if (!(await deps.runtime.running(project))) {
      throw new MinionsError('PRECONDITION', 'The runtime is not running, so there is nothing to pause or resume.', 'Run `minions start` first.');
    }
    if (from === value || dryRun) return { ...base, changed: from !== value, written: false, ...now(from !== value), nextSteps: [] };
    const r = await deps.runtime.exec(project, ['minions', value === 'paused' ? 'pause' : 'resume', `--${which}`, '--json']);
    const env = lastJson(r.stdout);
    if (!env?.ok) throw new MinionsError('INTERNAL', `minions ${value === 'paused' ? 'pause' : 'resume'} failed in the runtime: ${env?.error?.message ?? 'no output'}`);
    return { ...base, changed: true, written: true, ...now(true), nextSteps: [] };
  }
  const layer = o.layer ?? 'local';
  const change = await planSetting(ctx, key, value, layer);
  // Checked before any question; writeSetting checks again against the files right before it writes.
  if (o.expectRevision !== undefined && change.revision !== o.expectRevision) throw revisionConflict(change.file, o.expectRevision, change.revision);
  const result: SetResult = {
    key, from: change.from, to: change.to, layer, file: change.file, changed: change.changed, written: false, dryRun,
    loosens: change.loosens, needsRestart: change.needsRestart, class: change.class, hostOwned: change.hostOwned,
    takesEffect: change.changed ? takesEffectOf(change.class) : null, effect: '', restart: null, warnings: [...change.warnings], nextSteps: [],
  };
  result.effect = effectText(result.takesEffect, dryRun);
  if (!change.changed || dryRun) return result;
  if (change.loosens && !o.yes) {
    const ok = await deps.confirm(`${key}: ${formatValue(change.from)} -> ${formatValue(change.to)} loosens policy: ${change.loosens}. Apply? (y/N)`);
    if (ok === null) throw new MinionsError('POLICY_DENIED', `${key}: this change loosens policy (${change.loosens}) and needs a confirmation.`, 'Run it in a terminal, or pass --yes to confirm.', { path: key });
    if (!ok) throw new MinionsError('PRECONDITION', `Not confirmed; ${key} was not changed.`);
  }
  result.warnings.push(...await writeSetting(project, change, { expectRevision: o.expectRevision }));
  result.written = true;
  if (layer === 'shared') result.nextSteps.push(`Commit ${change.file} so the change reaches everyone using this repository.`);
  if (change.needsRestart) result.restart = await maybeRestart(project, o, deps);
  return result;
}

async function maybeRestart(project: ProjectJson, o: SetOptions, deps: SettingsApplyDeps): Promise<RestartOutcome> {
  if (o.restart === false) return { action: 'offered', detail: RESTART_LATER };
  if (!(await deps.runtime.running(project))) return { action: 'not-running', detail: 'the runtime is not running; the next `minions start` uses the new settings' };
  if (!o.yes && o.restart !== true) {
    const ok = await deps.confirm('This change needs a coordinator restart (graceful; refused while workers are active). Restart the coordinator now? (Y/n)');
    if (ok === null) return { action: 'offered', detail: `${RESTART_LATER} (or pass --restart)` };
    if (!ok) return { action: 'skipped', detail: RESTART_LATER };
  }
  return restartCoordinator(project, deps.runtime);
}

// ---------------------------------------------------------------- `minions auth telegram` follow-up

export interface AutoOffer { configured: MinionsConfig['communication']['channel']; offered: boolean; switched: boolean; hint: string | null; result?: SetResult }

/**
 * After a bot token is stored: when communication.channel is explicitly "terminal", offer (default yes) to switch to
 * "auto" through the same code path as `minions settings set communication.channel auto`. Without a terminal
 * (--stdin, no TTY, --json) only a hint is returned. Never restarts the coordinator.
 */
export async function offerAutoChannel(project: ProjectJson, o: { interactive: boolean; confirm?: (q: string) => Promise<boolean> }): Promise<AutoOffer> {
  const eff = await loadEffectiveConfig(project).catch(() => null);
  const configured = eff?.config.communication.channel ?? 'terminal';
  if (configured !== 'terminal') return { configured, offered: false, switched: false, hint: null };
  const hint = 'communication.channel is "terminal", so the stored token is not used: run `minions settings set communication.channel auto` (Telegram when a token is stored) to use it.';
  if (!o.interactive || !o.confirm) return { configured, offered: false, switched: false, hint };
  if (!(await o.confirm('communication.channel is "terminal". Switch to "auto" (Telegram whenever a bot token is stored)? (Y/n)'))) {
    return { configured, offered: true, switched: false, hint };
  }
  const result = await applySetting(await loadSettingsContext(project), 'communication.channel', 'auto', { restart: false },
    { runtime: defaultSettingsRuntime, confirm: async () => null });
  return { configured, offered: true, switched: result.written, hint: null, result };
}

// ---------------------------------------------------------------- output

export function formatList(views: SettingView[]): string {
  const out: string[] = [];
  for (const g of SETTING_GROUPS) {
    const items = views.filter((v) => v.group === g);
    if (!items.length) continue;
    out.push(`${g}:`);
    for (const v of items) out.push(`  ${v.key} = ${formatValue(v.value)}  (${v.source}${v.needsRestart ? '; restart' : ''}${v.hostOwned ? '; host-owned' : ''})`);
  }
  return out.join('\n');
}

export function formatSet(r: SetResult): string {
  return [
    `${r.key}: ${formatValue(r.from)} -> ${formatValue(r.to)}${r.dryRun ? ' (dry run: nothing changed)' : !r.changed ? ' (unchanged)' : r.file ? ` (written to ${r.file})` : ' (applied to the runtime)'}`,
    ...(r.loosens ? [`loosens policy: ${r.loosens}`] : []),
    ...(r.effect ? [r.effect] : []),
    ...(r.written && r.layer !== 'runtime' ? ['Derived files regenerated (runtime config, plugin).'] : []),
    ...(r.restart ? [`coordinator restart: ${r.restart.action} - ${r.restart.detail}`] : []),
    ...r.warnings.map((w) => `warning: ${w}`),
    ...r.nextSteps.map((s) => `next: ${s}`),
  ].join('\n');
}

// ---------------------------------------------------------------- register

export interface SettingsCliIO {
  confirm: (q: string) => Promise<boolean | null>;
}

async function currentProject(): Promise<ProjectJson> {
  const { projectId } = await projectForPath(process.cwd());
  return loadHostProject(projectId);
}

export function registerSettings(program: Command, io: SettingsCliIO): Command {
  const runtime = defaultSettingsRuntime;
  const cmd = program.command('settings')
    .description('List every setting with its value, source and how a change takes effect; change one with set <key> <value>')
    .option('--list', 'the same list (the default)')
    .option('--explain', 'instead: the raw effective config, every value with its source (default/project/local/session)')
    .option('--shared', 'write to the shared .minions/config.json (shared installs; default: the host-only config.local.json)')
    .action(action(async (o: { explain?: boolean }, c: Command) => {
      requireMode('host');
      if (o.explain) { await explainAction(await currentProject(), globalOpts(c).json); return; }
      await listAction(await currentProject(), globalOpts(c).json, runtime);
    }));
  addSetCommand(cmd, io, runtime);
  cmd.command('restart')
    .description('Restart the coordinator gracefully so prompt/launch settings take effect (refused while workers are active)')
    .option('--dry-run', 'show the restart; run nothing')
    .action(action(async (_o: unknown, c: Command) => {
      if (runtimeMode() !== 'host') {
        throw new MinionsError('INCOMPATIBLE_RUNTIME', '`settings restart` runs only in the host CLI.',
          'In the runtime the coordinator restarts itself with a context reset: write the handoff, then `minions coordinator restart --recover --detach --json` (refused while a worker lease is active).');
      }
      if (globalOpts(c).dryRun) {
        const skipped: RestartOutcome = { action: 'skipped', detail: 'dry run: would run `minions coordinator restart --recover` in the runtime (graceful; refused while worker leases are active)' };
        emit(skipped, { json: globalOpts(c).json, human: (x: RestartOutcome) => `coordinator restart: ${x.action} - ${x.detail}` });
        return;
      }
      const r = await restartCoordinator(await currentProject(), runtime);
      emit(r, { json: globalOpts(c).json, human: (x: RestartOutcome) => `coordinator restart: ${x.action} - ${x.detail}` });
      if (r.action === 'refused' || r.action === 'failed') process.exitCode = 1;
    }));
  registerRequests(cmd, runtime);
  return cmd;
}

/**
 * `settings requests [--all]` (runtime: its own DB; host: through the runtime) and the hidden runtime-only
 * `settings requests mark <id> --status <s>` the host calls with its outcome.
 */
function registerRequests(settings: Command, runtime: SettingsRuntime): void {
  const requests = settings.command('requests')
    .description('List the upgrade and publish requests recorded in the runtime: open ones, or every status with --all')
    .option('--all', 'include applied, rejected and expired requests')
    .action(action(async (o: { all?: boolean }, c: Command) => {
      const { json } = globalOpts(c);
      if (runtimeMode() !== 'host') {
        const list = await withRequestDb((db) => { expireSyncRequests(db); return listChangeRequests(db, { all: !!o.all }); });
        emit({ requests: list }, { json, human: () => formatRequests(list) });
        return;
      }
      const project = await currentProject();
      const list = await hostRequests(project, runtime, !!o.all);
      emit({ projectId: project.projectId, requests: list }, { json, human: () => formatRequests(list) });
    }));
  requests.command('add <kind>')
    .description('Runtime: record an upgrade or publish request for the owner (kind: upgrade | publish); a newer one expires the older open one of its kind')
    .option('--reason <text>', 'upgrade: why the upgrade is needed (shown to the owner, quoted)')
    .option('--summary <text>', 'publish (required): what the publish contains, in one or two sentences (shown to the owner, quoted)')
    .option('--sha <sha>', 'publish: the full base-branch commit to publish (default: the base branch head)')
    .option('--task <id>', 'publish: a task the publish lands (repeatable, or comma-separated)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--dry-run', 'validate and show the request; record nothing')
    .action(action(async (kind: string, o: AddFlags, c: Command) => {
      const { json, dryRun } = globalOpts(c);
      requireMode('runtime');
      emit(await recordFromRuntime(kind, o, dryRun), { json, human: formatRecord });
    }));
  requests.command('apply <requestId>')
    .description('Host: approve an open request <requestId> here instead of in Telegram (publish: pushed after a confirmation; upgrade: marked confirmed for the host service or `minions upgrade`)')
    .option('--dry-run', 'show the checks; change nothing')
    .action(action(async (requestId: string, _o: unknown, c: Command) => {
      const { json, dryRun } = globalOpts(c);
      requireMode('host');
      const r = await applyFromTerminal(await currentProject(), requestId, { confirm: json ? async () => null : confirmTerminal, dryRun });
      emit(r, { json, human: formatTerminalApply });
    }));
  requests.command('observe [text]')
    .description('Host: file what you saw, with this project\'s evidence bundle, into the intake project (`minions defaults intake here`); without text, the whole project (or the --task); prints the new task id')
    .option('--task <id>', 'the task it is about (default: a task-N in the text)')
    .action(action(async (text: string | undefined, o: { task?: string }, c: Command) => {
      const { json } = globalOpts(c);
      if (runtimeMode() !== 'host') { emit(await recordTerminalObservation(await stdinText(), o.task), { json, human: formatRequestLine }); return; }
      const r = await observeFromTerminal(await currentProject(), text?.trim() ?? '', o.task);
      emit(r, { json, human: (x: typeof r) => `Filed as ${x.taskId} in ${x.intake} (request ${x.requestId}).` });
    }));
  requests.command('file-task')
    .description('Runtime (the coordinator): file a task into another project on this device (the description on stdin); the host service creates it there as `ready` and marks the request applied with the task id, or rejected with the reason')
    .requiredOption('--project <name>', 'the target project: its name or projectId')
    .requiredOption('--title <text>', 'task title (at most 120 characters)')
    .requiredOption('--key <key>', 'idempotency key: repeating it never creates a second task')
    .option('--label <label>', 'label (repeatable, at most 10)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--ac <text>', 'acceptance criterion (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--provenance <p>', 'external-requirement | user-decision | agent-hypothesis | observed-result (default agent-hypothesis)')
    .action(action(async (o: { project: string; title: string; key: string; label: string[]; ac: string[]; provenance?: string }, c: Command) => {
      requireMode('runtime');
      if (isWorkerCaller()) throw new MinionsError('POLICY_DENIED', 'Workers cannot file tasks into other projects.', 'Report the idea in your findings; the coordinator files it.');
      const paths = runtimePaths();
      const { projectId } = validateConfig(await readJson(paths.configJson), paths.configJson);
      const input = { project: o.project, title: o.title, description: await stdinText(), labels: o.label, acceptanceCriteria: o.ac, key: o.key, provenance: o.provenance };
      emit(await withRequestDb((db) => recordFileTask(db, projectId, input)), { json: globalOpts(c).json, human: formatFileTask });
    }));
  requests.command('serve', { hidden: true })
    .description('Host only: run the host publisher for every registered project (the publisher service runs this)')
    .action(action(async () => {
      requireMode('host');
      process.exitCode = await runPublisher();
    }));
  requests.command('run-update <projectId>', { hidden: true })
    .description('Host only: update minions and every project, then report in this project\'s chat (the gateway starts it detached for the owner\'s /update)')
    .action(action(async (projectId: string) => {
      requireMode('host');
      await runOwnerUpdate(projectId, await realOps().projects(), (l) => process.stdout.write(`${new Date().toISOString()} ${l}\n`));
    }));
  requests.command('mark <requestId>', { hidden: true })
    .description('Runtime only, called by the host: record the host\'s outcome of an upgrade or publish request')
    .requiredOption('--status <status>', 'confirmed | applied | failed | rejected | expired')
    .option('--detail <text>', 'what happened')
    .action(action(async (id: string, o: { status: string; detail?: string }, c: Command) => {
      requireMode('runtime');
      const v = await withRequestDb((db) => markChangeRequest(db, id, o.status, o.detail));
      emit(v, { json: globalOpts(c).json, human: formatRequestLine });
    }));
}

type AddFlags = { reason?: string; summary?: string; sha?: string; task: string[] };

/**
 * `settings requests add <kind>` in the runtime. Each option belongs to one kind; a publish request takes the base and
 * remote from the runtime's project.json and the commit from the workspace (default: the base head; a given --sha
 * must be on the base). Then recordRequest.
 */
export async function recordFromRuntime(kind: string, o: AddFlags, dryRun = false): Promise<RecordResult> {
  if (kind !== 'upgrade' && kind !== 'publish') throw new MinionsError('PRECONDITION', `"${displayText(kind).slice(0, 40)}" is not a request kind (upgrade | publish).`);
  const foreign = kind === 'upgrade'
    ? [o.summary !== undefined && '--summary', o.sha !== undefined && '--sha', o.task.length > 0 && '--task']
    : [o.reason !== undefined && '--reason'];
  const bad = foreign.filter(Boolean);
  if (bad.length) throw new MinionsError('PRECONDITION', `${bad.join(', ')}: not an option of a${kind === 'upgrade' ? 'n' : ''} ${kind} request.`, 'Upgrade: `--reason <text>`. Publish: `--summary <text> [--task <id>]... [--sha <sha>]`.');
  if (kind === 'upgrade') return withRequestDb((db) => recordRequest(db, { kind, reason: o.reason, dryRun }));
  const facts = runtimeProjectFacts();
  if (!facts.remoteUrl) throw new MinionsError('PRECONDITION', NO_REMOTE_MESSAGE, NO_REMOTE_HINT);
  if (!facts.baseBranch) throw new MinionsError('PRECONDITION', 'The runtime does not know its base branch (project.json is missing).', 'Ask the owner to rerun `minions start` on the host.');
  const repo = runtimePaths().repo;
  const base = facts.baseBranch;
  const ref = `refs/remotes/minions/${base}`;
  let sha = o.sha?.trim().toLowerCase();
  if (!sha) {
    sha = (await revParse(repo, ref)) ?? undefined;
    if (!sha) throw new MinionsError('PRECONDITION', `The workspace has no ${base} branch to publish.`);
  } else {
    if (!FULL_SHA.test(sha)) throw new MinionsError('PRECONDITION', `--sha must be a full 40-character commit SHA (got "${displayText(sha).slice(0, 60)}").`);
    if ((await git(repo, ['merge-base', '--is-ancestor', sha, ref], true)).code !== 0) {
      throw new MinionsError('PRECONDITION', `${sha.slice(0, 12)} is not on ${base}: only commits of the base branch are published.`, `Omit --sha to publish the ${base} head.`);
    }
  }
  return withRequestDb((db) => recordRequest(db, { kind, base, sha: sha!, tasks: o.task, summary: o.summary, remoteUrl: facts.remoteUrl, dryRun }));
}

/**
 * Host: records the observation in the source runtime (the text on stdin; it builds the bundle) and files it into the
 * intake project at once, without the service. Refused before anything is recorded when no intake project is set.
 */
export async function observeFromTerminal(project: ProjectJson, text: string, task: string | undefined, deps: ObservationDeps = realObservationDeps()): Promise<{ requestId: string; taskId: string; intake: string }> {
  const projects = await deps.projects();
  const source = projects.find((p) => p.projectId === project.projectId) ?? { projectId: project.projectId, name: basename(project.repoPath), repoPath: project.repoPath, baseBranch: project.baseBranch };
  const intake = projects.find((p) => p.intake);
  if (!intake) throw new MinionsError('PRECONDITION', `${NO_INTAKE}.`, 'Run `minions defaults intake here` in the repository of the project that triages observations.');
  const down = (name: string) => new MinionsError('PRECONDITION', `The runtime of ${name} is not running.`, `Run \`minions start --no-attach\` in ${name} first.`);
  const sh = await deps.handle(source);
  if (!sh) throw down(source.name);
  const ih = intake.projectId === source.projectId ? sh : await deps.handle(intake);
  if (!ih) throw down(intake.name);
  const request = parseEnvelope<ChangeRequestView>(await sh.exec(['minions', 'settings', 'requests', 'observe', ...(task ? ['--task', task] : []), '--json'], text), 'settings requests observe');
  try {
    if (request.payload.reportTo === undefined) return { requestId: request.id, taskId: await fileObservation(source, sh, intake, ih, request), intake: intake.name };
    const { target, refusal } = observationTarget(projects, request);
    if (!target) throw new MinionsError('PRECONDITION', refusal);
    const th = await deps.handle(target);
    if (!th) throw down(target.name);
    return { requestId: request.id, taskId: await fileObservation(source, sh, target, th, request), intake: target.name };
  } catch (e) {
    await markIn(sh, request.id, 'rejected', `not filed: ${redact((e as Error).message)}`).catch(() => undefined);
    throw e;
  }
}

/**
 * Runtime side of the terminal form: builds the bundle and records the request (`via: terminal`: the service skips it).
 * The text on stdin; empty with no --task: a project observation, as a bare `/observe` (src/runtime/observation.ts).
 * A --task another project filed (`report-to:` in its description) is recorded for the service instead, which files it
 * into that project: how the coordinator returns a result.
 */
async function recordTerminalObservation(text: string, task: string | undefined): Promise<ChangeRequestView> {
  if (task !== undefined && !TASK_ID_PATTERN.test(task)) throw new MinionsError('PRECONDITION', `--task: "${displayText(task).slice(0, 40)}" is not a task id (task-<n>).`);
  const paths = runtimePaths();
  const config = withControl(validateConfig(await readJson(paths.configJson), paths.configJson), paths.state);
  return withRequestDb(async (db) => {
    const backlog = openBacklog(config, { idempotency: { get: (k) => db.idempotency.get(k), put: (k, t) => db.idempotency.put(k, t) }, root: paths.backlog });
    const reportTo = task ? reportToOf((await backlog.getTask(task).catch(() => null))?.description) : null;
    if (reportTo && isWorkerCaller()) throw new MinionsError('POLICY_DENIED', 'Workers cannot report results to other projects.', 'Put the result in your findings; the coordinator reports it.');
    const r = await recordObservation({
      db, state: paths.state, config, now: new Date(), text, task: task ?? null, replied: null, reply: null, ...(reportTo ? { reportTo } : { via: 'terminal' as const }),
      tasks: () => backlog.listTasks(), getTask: (id) => backlog.getTask(id),
    });
    return r.request;
  });
}

const stdinText = async (): Promise<string> => { const parts: Buffer[] = []; for await (const c of process.stdin) parts.push(c as Buffer); return Buffer.concat(parts).toString('utf8'); };

function formatTerminalApply(r: TerminalApply): string {
  if (r.kind === 'upgrade') {
    return r.approved
      ? `Upgrade request ${r.request.id} approved (confirmed). ${UPGRADE_NEXT}`
      : `dry run: upgrade request ${r.request.id} (${r.request.summary}) would be approved; nothing changed.`;
  }
  if (!r.result) return `dry run: ${r.plan.commits} commit(s) to ${r.plan.base} at ${r.plan.sha.slice(0, 12)} pass the checks (${r.mode}); nothing was pushed.`;
  return [
    r.result.mode === 'direct' ? `Published ${r.plan.sha} to origin/${r.plan.base}.` : `Pushed ${r.result.ref.replace(/^refs\/heads\//, '')}; pull request: ${r.result.prUrl ?? '(no URL reported)'}${r.result.note ? `; ${r.result.note}` : ''}`,
    ...(r.checkout ? [`Your checkout: ${r.checkout}`] : []),
    `Request ${r.request.id} marked applied.`,
  ].join('\n');
}

const confirmTerminal = async (q: string): Promise<boolean | null> => {
  if (!process.stdin.isTTY) return null;
  const io = readlineIO();
  try { return /^y(es)?$/i.test((await io.ask(q, 'n')).trim()); } finally { io.close?.(); }
};

/** The runtime's requests through `minions settings requests --json` in it (the row is untrusted, shown stripped). */
async function hostRequests(project: ProjectJson, runtime: SettingsRuntime, all: boolean): Promise<ChangeRequestView[]> {
  if (!(await runtime.running(project))) {
    throw new MinionsError('PRECONDITION', 'The runtime is not running, so its upgrade requests cannot be read.', 'Run `minions start --no-attach` first (requests live in the runtime database).');
  }
  const r = await runtime.exec(project, ['minions', 'settings', 'requests', ...(all ? ['--all'] : []), '--json']);
  const env = lastJson<{ requests?: ChangeRequestView[] }>(r.stdout);
  if (!env) throw new MinionsError('INTERNAL', 'upgrade requests: unexpected output from the runtime.', undefined, { stdout: r.stdout.slice(-500), stderr: r.stderr.slice(-500) });
  if (!env.ok) throw new MinionsError('INTERNAL', `upgrade requests: ${displayText(env.error?.message ?? 'failed in the runtime')}`);
  return Array.isArray(env.data?.requests) ? env.data.requests : [];
}

async function listAction(project: ProjectJson, json: boolean, runtime: SettingsRuntime): Promise<void> {
  const ctx = await loadSettingsContext(project, {
    pausedState: (p) => runtimePaused(p, runtime),
    controlOverlay: (p) => projectOverlayText(p),
  });
  const views = listSettings(ctx);
  emit({ projectId: project.projectId, settings: views, ...(ctx.overlayWarning ? { overlayWarning: ctx.overlayWarning } : {}) },
    { json, human: () => [formatList(views), ...(ctx.overlayWarning ? [`warning: ${ctx.overlayWarning}`] : [])].join('\n') });
}

/** `settings --explain`: the raw effective config with the source of every value. */
async function explainAction(project: ProjectJson, json: boolean): Promise<void> {
  const eff = await loadEffectiveConfig(project);
  emit({ config: eff.config, provenance: eff.provenance, sources: eff.sources }, { json, human: () => Object.entries(eff.provenance)
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, s]) => `${k} = ${JSON.stringify(get(eff.config, k))}  (${s})`).join('\n') });
}

/** Resolve a dotted provenance path; keys may themselves contain dots (e.g. `capabilities.code.edit`). */
function get(obj: unknown, dotted: string): unknown {
  if (dotted === '') return obj;
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  const parts = dotted.split('.');
  for (let i = parts.length; i > 0; i--) {
    const key = parts.slice(0, i).join('.');
    if (key in rec) return get(rec[key], parts.slice(i).join('.'));
  }
  return undefined;
}

/** `settings set`. */
export function addSetCommand(parent: Command, io: Pick<SettingsCliIO, 'confirm'>, runtime: SettingsRuntime = defaultSettingsRuntime): Command {
  return parent.command('set <key> <value>')
    .description('Change one setting (validated; loosening changes need a confirmation or --yes)')
    .option('--shared', 'write to the shared .minions/config.json (shared installs only)')
    .option('-y, --yes', 'confirm loosening changes and the coordinator restart without asking')
    .option('--restart', 'restart the coordinator when the change needs it, without asking')
    .option('--no-restart', 'never restart the coordinator (print how to do it later)')
    .option('--dry-run', 'validate and show the change; write nothing')
    .option('--expect-revision <n>', 'refuse (CONFLICT, nothing written) unless the config is still at this configRevision')
    .action(action(async (key: string, value: string, o: { shared?: boolean; yes?: boolean; restart?: boolean; expectRevision?: string }, c: Command) => {
      if (runtimeMode() !== 'host') {
        throw new MinionsError('INCOMPATIBLE_RUNTIME', '`settings set` runs only in the host CLI.',
          'In the runtime the coordinator changes configuration with `minions control set <key> <json> --reason <text> --json`.');
      }
      const { json, dryRun } = globalOpts(c);
      const shared = !!(o.shared || (c.parent?.opts() as { shared?: boolean } | undefined)?.shared);
      const expectRevision = o.expectRevision === undefined ? undefined : parseRevision(o.expectRevision);
      const project = await currentProject();
      const def = requireSetting(key);
      const ctx = await loadSettingsContext(project, def.type === 'control' ? { pausedState: (p) => runtimePaused(p, runtime) } : {});
      // --restart / --no-restart: true / false; neither: ask (commander's default for --no-restart is true).
      const restart = c.getOptionValueSource('restart') === 'cli' ? o.restart : undefined;
      const r = await applySetting(ctx, key, value, { layer: shared ? 'shared' : 'local', yes: o.yes, restart, dryRun, expectRevision }, { runtime, confirm: json ? async () => null : io.confirm });
      emit(r, { json, human: formatSet });
    }));
}

export type { SettingChange };
