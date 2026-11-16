// `minions settings` (host): the everyday settings model shared by the interactive menu
// (src/host/settings-menu.ts), `settings --list --json` and `settings set <key> <value>`.
//
// Each setting declares its group, type, a one-line effect, how a change takes effect, and when a change
// loosens policy:
// - every save regenerates the derived files (runtime config.json, compose, the mounted plugin) through
//   refreshDerived, so the runtime enforces `live` settings on its next command (each `minions work ...`
//   call reads the regenerated runtime config);
// - `prompt` settings live in the coordinator's prompt and the agent definitions (the plugin), which Claude
//   Code reads at session start; `launch` settings are coordinator launch arguments (channel, model,
//   effort, permission mode). Both need a coordinator restart (offered, graceful: refused while workers run);
// - `recreate` settings are compose, image or mount settings: `minions upgrade` applies them (container recreated;
//   its files step copies the container limits into project.json, which compose is generated from).
// Each setting also carries its class (live / restart / recreate) and hostOwned flag, consistent with the schema
// classification (src/config/setting-classes.ts).
// Writes go to the host-only config.local.json by default; the shared .minions/config.json (a sensitive,
// committed path) only with an explicit `shared` choice on a shared install. Values are validated with the
// full config schema (resolveEffective) before anything is written. Secrets are never read or shown: token
// items report only provisioned / missing.
//
// Agents (docs/design/agent-runtimes.md D8): `harnesses.default` and one `roles.<r>.harness` item per worker role
// (built-ins and the configured project roles, so the list follows the config: see roleHarnessDef). Whether a role
// may run on a process harness is the phase rule (D9) that config validation applies, so a refused value fails
// before anything is written, with the validation message.
import { CAPABILITIES, strictness, ruleEffects } from '../config/capabilities.js';
import { COORDINATOR_DISALLOWED_TOOLS } from '../config/coordinator-tools.js';
import type { Source } from '../config/resolve.js';
import { HARNESS_IDS, HARNESSES, isHarnessId, isProcessHarness } from '../config/harnesses.js';
import { COORDINATOR_ROLE, ROLE_NAME_PATTERN, workerRole, workerRoleNames } from '../config/roles.js';
import { COORDINATOR_PERMISSION_MODES, EFFORTS, type CapabilityRule, type MinionsConfig } from '../config/schema.js';
import { classifyKey, type SettingClass } from '../config/setting-classes.js';
import { MinionsError } from '../core/errors.js';
import { usdPerMTok } from '../runtime/spend.js';
import { atomicWrite, readJsonIfExists } from '../core/fsutil.js';
import { projectPaths } from '../core/paths.js';
import { editProjectConfig, revisionConflict } from './config-write.js';
import { loadCredentialRefs, type CredentialsJson } from './credentials.js';
import { refreshDerived } from './install.js';
import { mergeOverlay } from './control-overlay.js';
import { loadEffectiveConfig, projectConfigPath, resolveEffective, type ProjectJson } from './project.js';

export const SETTING_GROUPS = ['Delivery', 'Verification', 'Reporting', 'Models', 'Concurrency', 'Policy', 'Permissions', 'Integrations', 'Pause', 'Agents', 'Container'] as const;
export type SettingGroup = (typeof SETTING_GROUPS)[number];

/** live: enforced by the runtime from the regenerated config; prompt/launch: needs a coordinator restart; recreate: needs `minions upgrade`. */
export type SettingApply = 'live' | 'prompt' | 'launch' | 'recreate';
export type { SettingClass };

/** The class of an apply mode (prompt and launch both mean a coordinator restart). */
export const applyClass = (apply: SettingApply): Exclude<SettingClass, 'fixed'> =>
  apply === 'live' ? 'live' : apply === 'recreate' ? 'recreate' : 'restart';

/** When a change takes effect: now (the next runtime command), after a coordinator restart, or after `minions upgrade`. */
export type TakesEffect = 'now' | 'restart' | 'upgrade';
export const takesEffectOf = (cls: SettingClass): TakesEffect | null =>
  cls === 'live' ? 'now' : cls === 'restart' ? 'restart' : cls === 'recreate' ? 'upgrade' : null;
export type SettingType = 'enum' | 'int' | 'number' | 'bool' | 'model' | 'models' | 'list' | 'text' | 'secret' | 'control';
export type SettingLayer = 'local' | 'shared';

type Value = unknown;

export interface SettingDef {
  key: string;
  group: SettingGroup;
  label: string;
  description: string;
  type: SettingType;
  choices?: readonly string[];
  min?: number;
  /** May be unset (value `default` removes it from the layer). */
  optional?: boolean;
  /** `off` sets null (a cap that is off, overriding a lower layer); the value shows as `off` when null or unset. */
  nullable?: boolean;
  /** List entries are separated by this (default ','); shell commands use ';' since they may contain commas. */
  separator?: ';';
  apply: SettingApply;
  /** How a change takes effect (from apply; the guard test checks it against the schema classification). */
  class: SettingClass;
  /** Host-owned: policy, permissions or isolation; the container can never propose it. */
  hostOwned: boolean;
  /** What a change from `from` to `to` newly allows, or null when it does not loosen policy. */
  loosens?: (from: Value, to: Value) => string | null;
}

const RESTART_WHY: Record<SettingApply, string> = {
  live: 'takes effect on the next runtime command (the coordinator prompt catches up on its next restart)',
  prompt: 'the coordinator and worker definitions read it at session start: needs a coordinator restart',
  launch: 'a coordinator launch setting: needs a coordinator restart',
  recreate: 'a container setting (compose, image or mounts): needs `minions upgrade` (the container is recreated, volumes kept)',
};

const more = (what: string) => (from: Value, to: Value) => (typeof from === 'number' && typeof to === 'number' && to > from ? `${what} (${from} -> ${to})` : null);
/** A spend cap raised or turned off (a value of `off` or unset is no cap). */
const looserCap = (what: string) => (from: Value, to: Value) => {
  const cap = (v: Value) => (typeof v === 'number' ? v : null);
  const f = cap(from); const t = cap(to);
  if (f === null) return null;
  return t === null ? `${what} is turned off (was ${f}): no stop at that spend` : t > f ? `${what} is raised (${f} -> ${t}; higher spend)` : null;
};
const turnsOff = (what: string) => (from: Value, to: Value) => (from === true && to === false ? what : null);
const turnsOn = (what: string) => (from: Value, to: Value) => (from !== true && to === true ? what : null);
const price = (m: Value) => (typeof m === 'string' ? usdPerMTok(m) : null);
const priceText = (m: Value) => { const p = price(m); return p === null ? `${String(m)} (no known price)` : `${String(m)} ~$${p}/MTok`; };
/** A default model that costs more per token (or whose price is unknown: it may cost more) loosens spend. */
const pricierDefault = (from: Value, to: Value): string | null => {
  if (from === to || typeof to !== 'string') return null;
  const pf = price(from); const pt = price(to);
  if (pf !== null && pt !== null && pt <= pf) return null;
  return `workers default to a ${pf !== null && pt !== null ? 'pricier' : 'possibly pricier'} model (${priceText(from)} -> ${priceText(to)}; higher spend)`;
};
/** Models newly added to the allowed list: the coordinator may pick them per worker. */
const widensModels = (from: Value, to: Value): string | null => {
  const was = Array.isArray(from) ? (from as string[]) : [];
  const added = (Array.isArray(to) ? (to as string[]) : []).filter((m) => !was.includes(m));
  return added.length ? `the coordinator may pick ${added.join(', ')} for workers (higher spend possible)` : null;
};
/** Effective coordinator tool trim: unset = the default list. */
const trimOf = (v: Value): string[] => (Array.isArray(v) ? (v as string[]) : [...COORDINATOR_DISALLOWED_TOOLS]);
const capRank =(r: Value): number => {
  if (r === undefined || r === null) return 0;
  const effects = ruleEffects(r as CapabilityRule);
  return Math.max(...effects.map(strictness));
};

/** A move onto a process harness: the roles it affects then run as separate processes, billed by that vendor. */
const ontoProcessHarness = (who: string) => (from: Value, to: Value): string | null => {
  const proc = (v: Value) => isHarnessId(v) && isProcessHarness(v);
  if (!proc(to) || from === to) return null;
  return `${who} run on ${HARNESSES[to as keyof typeof HARNESSES].label} (a process worker under minions-sandbox, billed to its own API key)`;
};

/** A setting as declared below; class and hostOwned are filled in by withClass. */
type DeclaredSetting = Omit<SettingDef, 'class' | 'hostOwned'> & { hostOwned?: boolean };

/**
 * Fills in class (from apply) and hostOwned: schema keys take the flag from the classification table
 * (src/config/setting-classes.ts); items outside the schema (secrets, pause controls) declare it.
 */
const withClass = (d: DeclaredSetting): SettingDef =>
  ({ ...d, class: applyClass(d.apply), hostOwned: d.hostOwned ?? classifyKey(d.key)?.hostOwned ?? false });

const DECLARED: readonly DeclaredSetting[] = [
  // ---- Delivery
  { key: 'delivery.merge', group: 'Delivery', label: 'Merge mode', type: 'enum', choices: ['disabled', 'auto-when-eligible'], apply: 'prompt',
    description: 'whether the runtime merges approved work: never (the coordinator or you merge), or automatically: the local integrator merges the approved head into the base after its own verification (base.merge policy)',
    loosens: (_f, t) => (t === 'auto-when-eligible' ? 'approved branches that pass verification are merged into the base without asking' : null) },
  { key: 'publish.mode', group: 'Delivery', label: 'Publish mode', type: 'enum', choices: ['direct', 'pull-request'], optional: true, apply: 'live',
    description: 'what an approved publish request does (docs/design/autonomy.md Decision 17): direct (default) pushes the approved commit to origin/<base>; pull-request pushes a branch and opens a PR with gh',
    loosens: (f, t) => (f === 'pull-request' && t !== 'pull-request' ? 'approved publishes push straight to the base branch on origin instead of opening a pull request' : null) },
  { key: 'publish.deployKey', group: 'Delivery', label: 'Publish deploy key', type: 'text', optional: true, apply: 'live',
    description: 'absolute path of a repo-scoped SSH deploy key the host publisher pushes with (default: your own git credentials)' },
  // ---- Verification
  // Shell commands may contain commas: entries are separated with ';' (task-136: the runtime can request them).
  { key: 'verification.commands', group: 'Verification', label: 'Verification commands', type: 'list', separator: ';', apply: 'live',
    description: 'the fast tier (unit tests, typecheck, lint): run on every engineer head before review and on the merged tree before it lands; \';\'-separated',
    loosens: (f, t) => {
      const to = Array.isArray(t) ? (t as string[]) : [];
      const dropped = (Array.isArray(f) ? (f as string[]) : []).filter((c) => !to.includes(c));
      return dropped.length ? `changes are verified without ${dropped.map((c) => `\`${c}\``).join(', ')}` : null;
    } },
  { key: 'verification.setupCommands', group: 'Verification', label: 'Integration setup commands', type: 'list', separator: ';', optional: true, apply: 'live',
    description: 'dependency install before verifying, e.g. npm ci; \';\'-separated',
    loosens: (f, t) => {
      const from = Array.isArray(f) ? (f as string[]) : [];
      const added = (Array.isArray(t) ? (t as string[]) : []).filter((c) => !from.includes(c));
      return added.length ? `the runtime runs ${added.map((c) => `\`${c}\``).join(', ')} in its verification worktrees` : null;
    } },
  { key: 'verification.reviewerRequired', group: 'Verification', label: 'Reviewer required', type: 'bool', apply: 'prompt',
    description: 'whether every task needs an independent reviewer approval before delivery',
    loosens: turnsOff('tasks can be delivered without a reviewer approval') },
  // ---- Reporting
  { key: 'communication.progress', group: 'Reporting', label: 'Progress reports', type: 'enum', choices: ['milestones', 'tasks', 'quiet'], apply: 'prompt',
    description: 'what the coordinator reports unprompted: feature milestones, every task, or only blockers' },
  { key: 'communication.channel', group: 'Reporting', label: 'Channel', type: 'enum', choices: ['terminal', 'telegram', 'auto'], apply: 'launch',
    description: 'where the coordinator talks to you; auto = Telegram when a bot token is stored' },
  // ---- Models
  { key: 'models.default', group: 'Models', label: 'Default model', type: 'model', apply: 'prompt',
    description: 'model of the worker definitions (must be in the allowed list)',
    loosens: pricierDefault },
  { key: 'models.allowed', group: 'Models', label: 'Allowed models', type: 'models', apply: 'prompt',
    description: 'models the coordinator may pick per worker (comma-separated)',
    loosens: widensModels },
  { key: 'models.selection', group: 'Models', label: 'Model selection', type: 'enum', choices: ['coordinator', 'fixed'], apply: 'prompt',
    description: 'coordinator: picks an allowed model per worker; fixed: always the default model' ,
    loosens: (f, t) => (f === 'fixed' && t === 'coordinator' ? 'the coordinator may pick other allowed models per worker (possibly pricier)' : null) },
  { key: 'models.coordinator', group: 'Models', label: 'Coordinator model', type: 'model', optional: true, apply: 'launch',
    description: 'model of the coordinator session (default: the Claude Code default)' },
  { key: 'models.effort', group: 'Models', label: 'Effort (all roles)', type: 'enum', choices: EFFORTS, optional: true, apply: 'launch',
    description: 'reasoning effort fallback for every role (default: the Claude Code default)' },
  ...(['engineer', 'engineerDeep', 'tester', 'reviewer', 'coordinator'] as const).map((role): DeclaredSetting => ({
    key: `models.effortByRole.${role}`, group: 'Models', label: `Effort: ${role}`, type: 'enum', choices: EFFORTS, optional: true,
    apply: role === 'coordinator' ? 'launch' : 'prompt', description: `reasoning effort of the ${role} (default: models.effort)`,
  })),
  // ---- Concurrency
  { key: 'execution.maxActiveTasks', group: 'Concurrency', label: 'Max active tasks', type: 'int', min: 1, apply: 'live',
    description: 'tasks that may be in flight at once (more parallel work, more spend)',
    loosens: more('more tasks may run in parallel (higher spend)') },
  { key: 'execution.maxEngineers', group: 'Concurrency', label: 'Max engineers', type: 'int', min: 1, apply: 'live',
    description: 'engineer workers at once (must be <= max active tasks)',
    loosens: more('more engineers may run at once (higher spend)') },
  // prompt, not live: the cap Claude Code enforces is the worker definitions' `maxTurns` frontmatter (read at
  // session start); only the brief's informational maxTurns follows the new value at the next claim.
  { key: 'execution.attemptMaxTurns', group: 'Concurrency', label: 'Max turns per attempt', type: 'int', min: 1, apply: 'prompt',
    description: 'turn budget of one worker attempt (worker definitions: needs a coordinator restart)',
    loosens: more('each worker attempt may run longer (higher spend)') },
  { key: 'execution.maxRepairCyclesBeforeReplan', group: 'Concurrency', label: 'Repair cycles before replan', type: 'int', min: 1, apply: 'live',
    description: 'failed fix cycles before the coordinator replans a task',
    loosens: more('more failed fix cycles may run before a task is replanned (higher spend)') },
  // ---- Policy
  { key: 'intake.startReady', group: 'Policy', label: 'Start ready tasks', type: 'bool', apply: 'prompt',
    description: 'whether the coordinator starts ready tasks without asking you first',
    loosens: (f, t) => (f === false && t === true ? 'the coordinator starts ready tasks without asking' : null) },
  { key: 'architecture', group: 'Policy', label: 'Architecture decisions', type: 'enum', choices: ['decide', 'propose'], apply: 'prompt',
    description: 'decide: agents make and record architecture decisions within a task; propose: they ask first',
    loosens: (f, t) => (f === 'propose' && t === 'decide' ? 'agents make architecture decisions without asking' : null) },
  { key: 'coordinator.permissionMode', group: 'Policy', label: 'Coordinator permission mode', type: 'enum', choices: [...COORDINATOR_PERMISSION_MODES], optional: true, apply: 'launch',
    description: 'auto: a classifier may approve actions outside the allow list; acceptEdits: prompt for every other Bash call; bypassPermissions: never prompt (fully unattended, local config only)',
    loosens: (f, t) => {
      const rank = (m: unknown) => (m === 'bypassPermissions' ? 2 : m === 'acceptEdits' ? 0 : 1);
      if (rank(t) <= rank(f)) return null;
      return t === 'bypassPermissions' ? 'the coordinator and its workers run every tool call without asking (only the deny rules and, in the host runtime, the sandbox remain)'
        : 'a classifier may approve coordinator actions outside the allow list without prompting';
    } },
  { key: 'coordinator.sandbox', group: 'Policy', label: 'Host runtime sandbox', type: 'bool', optional: true, apply: 'launch',
    description: 'host runtime: Bash runs in the Claude Code sandbox (writes limited to the workspace and state, network to npm); false: unsandboxed, as your user (local config only)',
    loosens: (f, t) => (f !== false && t === false ? 'agent commands run on your host without the sandbox, with your full user access' : null) },
  { key: 'coordinator.sshHosts', group: 'Policy', label: 'SSH hosts', type: 'list', optional: true, apply: 'launch',
    description: 'host runtime: user@host targets that ssh, scp and rsync may reach from agent commands, outside the sandbox with your SSH keys (local config only)',
    loosens: (f, t) => {
      const added = (Array.isArray(t) ? t : []).filter((h) => !(Array.isArray(f) ? f : []).includes(h));
      return added.length ? `agent commands may run anything on ${added.join(', ')} over SSH, and scp/rsync from there write outside the sandbox` : null;
    } },
  { key: 'coordinator.allowedDomains', group: 'Policy', label: 'Sandbox network hosts', type: 'list', optional: true, apply: 'launch',
    description: 'host runtime: hosts sandboxed agent commands may reach besides the npm registry, e.g. crates.io, static.crates.io, index.crates.io, pypi.org, files.pythonhosted.org, github.com (local config only)',
    loosens: (f, t) => {
      const added = (Array.isArray(t) ? t : []).filter((d) => !(Array.isArray(f) ? f : []).includes(d));
      return added.length ? `sandboxed agent commands may reach ${added.join(', ')}` : null;
    } },
  { key: 'coordinator.unsandboxedCommands', group: 'Policy', label: 'Unsandboxed commands', type: 'list', separator: ';', optional: true, apply: 'launch',
    description: 'host runtime: command patterns (e.g. "uv run python -m train *") that agent commands run outside the sandbox, as your user, e.g. for the GPU (the sandbox blocks Metal/MPS) (local config only)',
    loosens: (f, t) => {
      const added = (Array.isArray(t) ? t : []).filter((c) => !(Array.isArray(f) ? f : []).includes(c));
      return added.length ? `agent commands matching ${added.map((c) => `"${c}"`).join(', ')} run on your host without the sandbox, with your full user access` : null;
    } },
  { key: 'coordinator.contextReset.enabled', group: 'Policy', label: 'Routine context resets', type: 'bool', apply: 'live',
    description: 'the coordinator hands off and restarts with a fresh context when idle' },
  { key: 'coordinator.sessions.enabled', group: 'Policy', label: 'Coordinator sessions', type: 'bool', optional: true, apply: 'launch',
    description: 'a router holds Telegram and hands messages to separate headless sessions (one per thread, one per task)',
    loosens: turnsOn('the runtime starts headless coordinator sessions on its own (model spend)') },
  { key: 'routine.enabled', group: 'Policy', label: 'Unattended routine', type: 'bool', apply: 'live',
    description: 'a routine pass every few minutes syncs, merges and wakes the coordinator (a fresh session) only when a model is needed',
    loosens: turnsOn('the runtime starts coordinator sessions on its own (wakes for runnable work, crash starts): model spend without you') },
  { key: 'routine.tickMinutes', group: 'Policy', label: 'Routine interval (minutes)', type: 'int', min: 1, optional: true, apply: 'live',
    description: 'minutes between routine passes (default 15)' },
  { key: 'routine.minWakeGapMinutes', group: 'Policy', label: 'Minimum minutes between wakes', type: 'int', min: 1, optional: true, apply: 'live',
    description: 'the routine wakes the coordinator at most once per this many minutes (default 30)',
    loosens: (f, t) => ((typeof t === 'number' ? t : 30) < (typeof f === 'number' ? f : 30) ? `the coordinator may be woken more often (every ${String(t)} min; higher spend)` : null) },
  { key: 'routine.maxWakesPerDay', group: 'Policy', label: 'Coordinator wakes per day', type: 'int', min: 0, optional: true, apply: 'live',
    description: 'routine wakes of the coordinator per day in routine.timezone (default 8; the digest wake always counts)',
    loosens: (f, t) => ((typeof t === 'number' ? t : 8) > (typeof f === 'number' ? f : 8) ? `more coordinator wakes per day (${typeof f === 'number' ? f : 8} -> ${String(t)}; higher spend)` : null) },
  { key: 'routine.digestAt', group: 'Policy', label: 'Digest times', type: 'list', optional: true, apply: 'live',
    description: 'local times (HH:MM, comma-separated, in routine.timezone) of the owner digest that batches held updates and questions (default 08:00)',
    loosens: (f, t) => (Array.isArray(t) && t.length > (Array.isArray(f) ? f.length : 1) ? `more digests a day (${t.length}: one coordinator wake each)` : null) },
  { key: 'routine.timezone', group: 'Policy', label: 'Routine time zone', type: 'text', optional: true, apply: 'live',
    description: 'IANA time zone of the digest times and the routine\'s days (default Europe/Berlin)' },
  // Spend caps (docs/design/autonomy.md Decisions 13 and 15): only the owner changes them (here or /budget in Telegram).
  { key: 'budgets.dailyTokens', group: 'Policy', label: 'Daily token cap', type: 'int', min: 1, optional: true, nullable: true, apply: 'live',
    description: 'tokens of the coordinator and workers per day (from midnight in routine.timezone); at the cap no new stage starts. Enforced on any billing; off = no cap',
    loosens: looserCap('the daily token cap') },
  { key: 'budgets.taskTokens', group: 'Policy', label: 'Per-task token cap', type: 'int', min: 1, optional: true, nullable: true, apply: 'live',
    description: "tokens of one task's workers (all attempts); at the cap its next stage waits and the coordinator decides. Enforced on any billing; off = no cap",
    loosens: looserCap('the per-task token cap') },
  { key: 'budgets.dailyUsd', group: 'Policy', label: 'Daily USD cap', type: 'number', nullable: true, apply: 'live',
    description: 'estimated USD of the coordinator and workers per day (from midnight in routine.timezone); enforced with API-key billing only; off = no cap',
    loosens: looserCap('the daily USD cap') },
  { key: 'budgets.taskUsd', group: 'Policy', label: 'Per-task USD cap', type: 'number', nullable: true, apply: 'live',
    description: "estimated USD of one task's workers; enforced with API-key billing only; off = no cap",
    loosens: looserCap('the per-task USD cap') },
  { key: 'routine.planWhenIdle', group: 'Policy', label: 'Plan toward goals when idle', type: 'bool', optional: true, apply: 'live',
    description: 'with the queue empty and an open goal in goals.md (next to the project config), wake the coordinator to plan the next tasks (default: on in independent mode, off in supervised)',
    loosens: turnsOn('the runtime wakes the coordinator to plan and start new work toward the goals on its own: model spend without you') },
  { key: 'routine.maxPlanWakesPerDay', group: 'Policy', label: 'Planning wakes per day', type: 'int', min: 0, optional: true, apply: 'live',
    description: 'planning wakes per day in routine.timezone (default 4; each also counts as a wake)',
    loosens: (f, t) => ((typeof t === 'number' ? t : 4) > (typeof f === 'number' ? f : 4) ? `more planning wakes per day (${typeof f === 'number' ? f : 4} -> ${String(t)}; higher spend)` : null) },
  { key: 'routine.minPlanGapMinutes', group: 'Policy', label: 'Minimum minutes between planning wakes', type: 'int', min: 1, optional: true, apply: 'live',
    description: 'the routine wakes the coordinator to plan at most once per this many minutes (default 120)' },
  // Owner-only (host-owned: the control overlay refuses it); written to the host-only config.local.json by default.
  { key: 'routine.overnight', group: 'Policy', label: 'Overnight window', type: 'text', optional: true, apply: 'live',
    description: 'local window HH:MM-HH:MM in routine.timezone (may cross midnight) when compute jobs you schedule overnight may start (default 01:00-07:00)' },
  { key: 'routine.blockedRecheckHours', group: 'Policy', label: 'Blocked goal recheck (hours)', type: 'int', min: 1, optional: true, apply: 'live',
    description: 'hours after which a goal blocked for another reason (not compute, not your decision) is planned again (default 24, at most 720)' },
  { key: 'coordinator.disallowedTools', group: 'Policy', label: 'Coordinator tool trim', type: 'list', optional: true, apply: 'launch',
    description: 'Claude Code tools removed from the coordinator session (default: the built-in trim; none: keep every tool; tools it needs cannot be listed)',
    loosens: (f, t) => {
      const back = trimOf(f).filter((x) => !trimOf(t).includes(x));
      return back.length ? `the coordinator gets back ${back.length > 5 ? `${back.slice(0, 5).join(', ')} and ${back.length - 5} more` : back.join(', ')}` : null;
    } },
  { key: 'coordinator.toolSearch', group: 'Policy', label: 'Coordinator tool search', type: 'bool', optional: true, apply: 'launch',
    description: 'true: rarely used tools are loaded on demand (smaller requests); false: Claude Code decides' },
  { key: 'coordinator.bundledSkills', group: 'Policy', label: 'Coordinator bundled skills', type: 'bool', optional: true, apply: 'launch',
    description: "Claude Code's bundled skills in the coordinator session (plugin skills always stay)",
    loosens: turnsOn("the coordinator session gets Claude Code's bundled skills (more tools and context)") },
  // ---- Permissions (capabilities)
  ...CAPABILITIES.map((cap): DeclaredSetting => ({
    key: `capabilities.${cap}`, group: 'Permissions', label: cap, type: 'enum', choices: ['allow', 'ask', 'deny'], apply: 'prompt',
    description: `allow: agents may ${cap} on their own; ask: needs your approval; deny: never`,
    loosens: (f, t) => (capRank(t) < capRank(f) ? `${cap} becomes "${String(t)}" (was ${JSON.stringify(f)}): ${t === 'allow' ? 'agents may do it without asking' : 'agents may do it with your approval'}` : null),
  })),
  // ---- Integrations (never shows a secret)
  { key: 'secrets.telegram', group: 'Integrations', label: 'Telegram bot token', type: 'secret', apply: 'launch', hostOwned: true,
    description: 'Telegram bot token for the Telegram channel (`minions auth telegram`)' },
  // ---- Pause (runtime controls)
  { key: 'pause.intake', group: 'Pause', label: 'Intake paused', type: 'control', apply: 'live', hostOwned: false,
    description: 'paused: the coordinator takes no new tasks into the backlog' },
  { key: 'pause.starts', group: 'Pause', label: 'Starts paused', type: 'control', apply: 'live', hostOwned: false,
    description: 'paused: no new task starts; running workers continue' },
  // ---- Agents (harnesses; per-role items come from roleHarnessDef)
  { key: 'harnesses.default', group: 'Agents', label: 'Agent for the squad', type: 'enum', choices: HARNESS_IDS, optional: true, apply: 'prompt',
    description: 'harness of every worker role without its own, where this version allows it (phase 1: project gate roles such as codex-reviewer); the other roles stay on Claude Code. A process harness needs its harnesses.<id> block (`minions setup` writes it), the CLI in the runtime image and its key',
    loosens: ontoProcessHarness('worker roles without their own harness that this version allows') },
  { key: 'secrets.codex', group: 'Agents', label: 'OpenAI API key (Codex)', type: 'secret', apply: 'live', hostOwned: true,
    description: 'OpenAI API key for Codex process workers (`minions auth codex`); the runner reads it at each `work run`' },
  // ---- Container (resource limits: `minions upgrade` copies them into project.json and recreates the container;
  // syncContainerLimits in src/host/install.ts). network and publishPorts are isolation (host-owned) and stay setup-only.
  { key: 'container.cpus', group: 'Container', label: 'Container CPUs', type: 'number', apply: 'recreate',
    description: 'CPU limit of the project container (compose cpus; fractions allowed)' },
  { key: 'container.memoryMiB', group: 'Container', label: 'Container memory (MiB)', type: 'int', min: 512, apply: 'recreate',
    description: 'memory limit of the project container (compose mem_limit; the /tmp tmpfs counts against it)' },
  { key: 'container.pidsLimit', group: 'Container', label: 'Container process limit', type: 'int', min: 64, apply: 'recreate',
    description: 'maximum number of processes in the project container (compose pids_limit)' },
  { key: 'container.tmpSizeMiB', group: 'Container', label: 'Container /tmp size (MiB)', type: 'int', min: 64, optional: true, apply: 'recreate',
    description: 'size cap of the /tmp tmpfs (RAM, counted against the memory limit; default 1024)' },
  { key: 'container.gpus', group: 'Container', label: 'Container GPUs', type: 'enum', choices: ['auto', 'nvidia', 'none'], optional: true, apply: 'recreate',
    description: 'GPUs in the project container: auto = NVIDIA GPUs when the host has the NVIDIA container toolkit (Linux); Docker on macOS cannot pass Metal (MPS) through' },
  { key: 'container.aptPackages', group: 'Container', label: 'Extra Debian packages', type: 'list', optional: true, apply: 'recreate',
    description: 'Debian packages added to the runtime image (Docker runtime; `minions upgrade`, or `minions start` of a stopped container, builds the derived image). The coordinator\'s `minions control set container.aptPackages` takes precedence' },
];

export const SETTINGS: readonly SettingDef[] = DECLARED.map(withClass);

const ROLE_HARNESS_KEY = /^roles\.([^.]+)\.harness$/;

/**
 * The `roles.<name>.harness` item. Not in SETTINGS: the roles come from the config, so listSettings adds one per
 * worker role and settingDef resolves any valid role name (planSetting then checks that the role exists).
 */
export function roleHarnessDef(name: string): SettingDef {
  return withClass({
    key: `roles.${name}.harness`, group: 'Agents', label: `Agent: ${name}`, type: 'enum', choices: HARNESS_IDS, optional: true, apply: 'prompt',
    description: `harness of the ${name} role (default: harnesses.default where this version allows it, else claude); a process harness only where the phase allows the role (phase 1: project gate roles)`,
    loosens: ontoProcessHarness(`${name} stages`),
  });
}

/** The role name of a `roles.<name>.harness` key, or null. */
export function roleHarnessKey(key: string): string | null {
  const m = ROLE_HARNESS_KEY.exec(key);
  return m && ROLE_NAME_PATTERN.test(m[1]!) && m[1] !== COORDINATOR_ROLE ? m[1]! : null;
}

export const settingDef = (key: string): SettingDef | undefined => {
  const d = SETTINGS.find((s) => s.key === key);
  if (d) return d;
  const role = roleHarnessKey(key);
  return role ? roleHarnessDef(role) : undefined;
};

export function requireSetting(key: string): SettingDef {
  const d = settingDef(key);
  if (!d) {
    const suggestions = closestSettingKeys(key);
    throw new MinionsError('INVALID_CONFIG', `Unknown setting: ${key}${suggestions.length ? `. Did you mean: ${suggestions.join(', ')}?` : ''}`,
      'Run `minions settings --list` for the settings that can be changed.', { path: key, suggestions });
  }
  return d;
}

/** Levenshtein distance (small strings: setting keys). */
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * The keys closest to an unknown one, best first (at most `max`): first keys that contain it (`base.merge` ->
 * `capabilities.base.merge`), then keys whose last segment contains its last segment (or the reverse), then keys within a
 * small edit distance of it (whole key or last segment: typos). Case-insensitive. `keys`: the catalog by default.
 */
export function closestSettingKeys(input: string, keys: readonly string[] = SETTINGS.map((s) => s.key), max = 3): string[] {
  const q = input.trim().toLowerCase();
  if (!q) return [];
  const last = (k: string) => k.slice(k.lastIndexOf('.') + 1);
  const qLast = last(q);
  const scored: { key: string; tier: number; score: number }[] = [];
  for (const key of keys) {
    const k = key.toLowerCase();
    const kLast = last(k);
    let tier: number; let score: number;
    if (k.includes(q)) { tier = 0; score = k.length - q.length; }
    else if (qLast.length >= 3 && (kLast.includes(qLast) || (kLast.length >= 3 && qLast.includes(kLast)))) { tier = 1; score = Math.abs(kLast.length - qLast.length); }
    else {
      const d = q.includes('.') ? editDistance(q, k) : Math.min(editDistance(q, k), editDistance(q, kLast));
      if (d > Math.max(2, Math.floor(q.length / 4))) continue;
      tier = 2; score = d;
    }
    scored.push({ key, tier, score });
  }
  return scored.sort((a, b) => a.tier - b.tier || a.score - b.score || a.key.localeCompare(b.key)).slice(0, max).map((x) => x.key);
}

// ---------------------------------------------------------------- reading

export type SourceLabel = 'mode default' | 'shared config' | 'project config' | 'local override' | 'session' | 'credential store' | 'runtime' | 'coordinator overlay';

export interface SettingView {
  key: string;
  group: SettingGroup;
  label: string;
  description: string;
  type: SettingType;
  choices?: readonly string[];
  /** May be unset (`default`). */
  optional?: boolean;
  /** List separator when it is not ','. */
  separator?: ';';
  /** Current effective value; secrets: "provisioned" / "missing"; controls: "paused" / "running" / null (runtime not reachable). */
  value: Value;
  source: SourceLabel;
  apply: SettingApply;
  /** live / restart / recreate. */
  class: SettingClass;
  /** Host-owned: the container can never propose a change. */
  hostOwned: boolean;
  needsRegenerate: boolean;
  /** A change needs a coordinator restart (class restart). */
  needsRestart: boolean;
  /** A change needs `minions upgrade` (class recreate: the container is recreated). */
  needsUpgrade: boolean;
  /** One-line note on how a change takes effect. */
  effect: string;
  /** Whether a change of this setting can loosen policy (a confirmation lists what it allows). */
  canLoosen: boolean;
}

export interface SettingsContext {
  project: ProjectJson;
  config: MinionsConfig;
  provenance: Record<string, Source>;
  credentials: CredentialsJson;
  /** Runtime pause flags; null when the runtime is not running or did not answer. */
  paused: { intake: boolean; starts: boolean } | null;
  /** Why the coordinator's control overlay is not part of `config` (unreadable or invalid); absent otherwise. */
  overlayWarning?: string;
}

export function getPath(obj: unknown, path: string): Value {
  if (path.startsWith('capabilities.')) return (obj as { capabilities?: Record<string, unknown> })?.capabilities?.[path.slice('capabilities.'.length)];
  let cur: unknown = obj;
  for (const k of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

const pathSegs = (path: string) => (path.startsWith('capabilities.') ? ['capabilities', path.slice('capabilities.'.length)] : path.split('.'));

/** Sets (or, for undefined, removes) a leaf in a raw layer object; creates intermediate objects. */
export function setPath(obj: Record<string, unknown>, path: string, value: Value): Record<string, unknown> {
  const segs = pathSegs(path);
  let cur = obj;
  for (const k of segs.slice(0, -1)) {
    if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  const leaf = segs.at(-1)!;
  if (value === undefined) delete cur[leaf]; else cur[leaf] = value;
  return obj;
}

function sourceOf(def: SettingDef, ctx: SettingsContext): SourceLabel {
  if (def.type === 'secret') return 'credential store';
  if (def.type === 'control') return 'runtime';
  const prov = ctx.provenance[def.key] ?? Object.entries(ctx.provenance).find(([k]) => k.startsWith(def.key + '.'))?.[1];
  if (prov === 'local') return 'local override';
  if (prov === 'project') return ctx.project.visibility === 'shared' ? 'shared config' : 'project config';
  if (prov === 'session') return 'session';
  if (prov === 'control') return 'coordinator overlay';
  return 'mode default';
}

/** The credential kind of a `secrets.<kind>` item. */
export const secretKind = (key: string): 'telegram' | 'codex' => key.slice('secrets.'.length) as 'telegram' | 'codex';

export function currentValue(def: SettingDef, ctx: SettingsContext): Value {
  if (def.type === 'secret') return ctx.credentials[secretKind(def.key)] ? 'provisioned' : 'missing';
  if (def.type === 'control') {
    if (!ctx.paused) return null;
    return ctx.paused[def.key === 'pause.intake' ? 'intake' : 'starts'] ? 'paused' : 'running';
  }
  const v = getPath(ctx.config, def.key);
  if (def.key === 'coordinator.contextReset.enabled' && v === undefined) return true; // unset = on
  if (def.key === 'coordinator.toolSearch' && v === undefined) return true; // unset = on
  if (def.key === 'routine.enabled' && v === undefined) return false; // unset = off
  if (def.key === 'routine.planWhenIdle' && v === undefined) return ctx.config.mode === 'independent'; // unset = by the mode
  if (def.key === 'coordinator.bundledSkills' && v === undefined) return false; // unset = off
  if (def.nullable && (v === null || v === undefined)) return 'off';
  return v;
}

export function viewSetting(def: SettingDef, ctx: SettingsContext): SettingView {
  const isConfig = def.type !== 'secret' && def.type !== 'control';
  return {
    key: def.key, group: def.group, label: def.label, description: def.description, type: def.type,
    ...(def.choices ? { choices: def.choices } : {}), ...(def.optional ? { optional: true } : {}), ...(def.separator ? { separator: def.separator } : {}),
    value: currentValue(def, ctx), source: sourceOf(def, ctx), apply: def.apply, class: def.class, hostOwned: def.hostOwned,
    needsRegenerate: isConfig, needsRestart: isConfig && def.class === 'restart', needsUpgrade: isConfig && def.class === 'recreate',
    effect: isConfig ? RESTART_WHY[def.apply] : def.type === 'secret' ? `run \`minions auth ${def.key.slice('secrets.'.length)}\` to change it` : 'applied to the running runtime at once',
    canLoosen: !!def.loosens,
  };
}

/** Every setting: the static ones plus a harness item per worker role of the config. */
export const listSettings = (ctx: SettingsContext): SettingView[] =>
  [...SETTINGS, ...workerRoleNames(ctx.config).map(roleHarnessDef)].map((d) => viewSetting(d, ctx));

export interface SettingsDeps {
  /** Pause flags of the running runtime (null when it is not running or did not answer). */
  pausedState?: (project: ProjectJson) => Promise<SettingsContext['paused']>;
  /**
   * The coordinator's control overlay text (src/host/control-overlay.ts; null: none or not reachable). Given only for
   * the listing: its keys then show the overlay's value with source "coordinator overlay". Changes are planned on the
   * host layers without it.
   */
  controlOverlay?: (project: ProjectJson) => Promise<string | null>;
}

export async function loadSettingsContext(project: ProjectJson, deps: SettingsDeps = {}): Promise<SettingsContext> {
  const eff = await loadEffectiveConfig(project);
  const credentials = await loadCredentialRefs(project.projectId).catch((): CredentialsJson => ({ version: 1 }));
  const paused = deps.pausedState ? await deps.pausedState(project).catch(() => null) : null;
  if (!deps.controlOverlay) return { project, config: eff.config, provenance: eff.provenance, credentials, paused };
  let text: string | null = null;
  let readError: string | undefined;
  try { text = await deps.controlOverlay(project); } catch (e) { readError = `the coordinator's control overlay could not be read (${(e as Error).message.slice(0, 200)})`; }
  const m = mergeOverlay(eff, text);
  const overlayWarning = readError ?? m.warning;
  return { project, config: m.config, provenance: m.provenance, credentials, paused, ...(overlayWarning ? { overlayWarning } : {}) };
}

// ---------------------------------------------------------------- parsing

const BOOL: Record<string, boolean> = { true: true, false: false, on: true, off: false, yes: true, no: false, '1': true, '0': false };

/** Parses a CLI/menu value for a setting. `default` unsets optional settings. Throws INVALID_CONFIG. */
export function parseSettingValue(def: SettingDef, input: string): Value {
  const s = input.trim();
  const bad = (msg: string) => new MinionsError('INVALID_CONFIG', `${def.key}: ${msg} (got "${s}")`, def.choices ? `Choices: ${def.choices.join(', ')}${def.optional ? ', default' : ''}` : undefined, { path: def.key });
  if (def.optional && (s === 'default' || s === '')) return undefined;
  if (def.nullable && (s === 'off' || s === 'none')) return null;
  switch (def.type) {
    case 'int': {
      if (!/^\d+$/.test(s)) throw bad('must be a whole number');
      const n = Number(s);
      if (def.min !== undefined && n < def.min) throw bad(`must be at least ${def.min}`);
      return n;
    }
    case 'number': {
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) throw bad('must be a number');
      const n = Number(s);
      if (!(n > 0)) throw bad('must be greater than 0');
      if (def.min !== undefined && n < def.min) throw bad(`must be at least ${def.min}`);
      return n;
    }
    case 'bool': {
      const b = BOOL[s.toLowerCase()];
      if (b === undefined) throw bad('must be true or false');
      return b;
    }
    case 'enum':
      if (!def.choices!.includes(s)) throw bad('not one of the choices');
      return s;
    case 'model':
    case 'text':
      if (!s) throw bad('must not be empty');
      return s;
    case 'list': {
      if (s === 'none') return [];
      const list = s.split(def.separator ?? ',').map((x) => x.trim()).filter(Boolean);
      if (!list.length) throw bad('must list at least one entry, or none');
      return list;
    }
    case 'models': {
      const list = s.split(',').map((x) => x.trim()).filter(Boolean);
      if (!list.length) throw bad('must list at least one model');
      return list;
    }
    case 'control':
      if (s !== 'paused' && s !== 'running' && s !== 'pause' && s !== 'resume') throw bad('must be paused or running');
      return s === 'paused' || s === 'pause' ? 'paused' : 'running';
    case 'secret':
      throw new MinionsError('PRECONDITION', `${def.key} is a secret and cannot be set here.`, `Run \`minions auth ${def.key.slice('secrets.'.length)}\` (the token is read without echo).`, { path: def.key });
  }
}

// ---------------------------------------------------------------- planning and writing

export interface SettingChange {
  key: string;
  from: Value;
  to: Value;
  layer: SettingLayer;
  /** File the value is written to. */
  file: string;
  changed: boolean;
  /** What the change newly allows (null: does not loosen policy). */
  loosens: string | null;
  /** The change needs a coordinator restart (class restart). */
  needsRestart: boolean;
  /** The change needs `minions upgrade` (class recreate). */
  needsUpgrade: boolean;
  apply: SettingApply;
  class: SettingClass;
  hostOwned: boolean;
  /** The effective config after the change (validated). */
  effective: MinionsConfig;
  /** The effective configRevision the change was planned against (`--expect-revision` compares with it). */
  revision: number;
  warnings: string[];
}

const same = (a: Value, b: Value) => JSON.stringify(a) === JSON.stringify(b);

/** The layer file for a write; `shared` needs a shared install (it is the committed .minions/config.json). */
export function layerFile(project: ProjectJson, layer: SettingLayer): string {
  if (layer === 'shared') {
    if (project.visibility !== 'shared') {
      throw new MinionsError('PRECONDITION', 'This is a private install: there is no shared configuration to write.', 'Omit --shared; settings go to the host-only config.local.json.');
    }
    return projectConfigPath(project);
  }
  return projectPaths(project.projectId).configLocalJson;
}

/**
 * Plans a config setting change: validates the new value with the full schema against every layer
 * (nothing is written). Throws INVALID_CONFIG / POLICY_DENIED like a config load would.
 */
export async function planSetting(ctx: SettingsContext, key: string, to: Value, layer: SettingLayer = 'local'): Promise<SettingChange> {
  const def = requireSetting(key);
  if (def.type === 'secret' || def.type === 'control') throw new MinionsError('PRECONDITION', `${key} is not a configuration setting.`);
  const { project } = ctx;
  const role = roleHarnessKey(key);
  if (role && !workerRole(ctx.config, role)) {
    throw new MinionsError('INVALID_CONFIG', `${key}: there is no worker role "${role}"`, `Worker roles: ${workerRoleNames(ctx.config).join(', ')}.`, { path: key });
  }
  const file = layerFile(project, layer);
  const projectFile = projectConfigPath(project);
  const projectRaw = (await readJsonIfExists<Record<string, unknown>>(projectFile)) ?? {};
  const localFile = projectPaths(project.projectId).configLocalJson;
  const localRaw = await readJsonIfExists<Record<string, unknown>>(localFile);
  if (localRaw !== undefined && (typeof localRaw !== 'object' || localRaw === null || Array.isArray(localRaw))) {
    throw new MinionsError('INVALID_CONFIG', `${localFile}: must be a JSON object; not changed.`, 'Fix the file by hand, then rerun.');
  }
  const from = currentValue(def, ctx);
  const revision = resolveEffective(project, projectRaw, localRaw, { project: projectFile, local: localFile }).config.configRevision;
  const nextProject = layer === 'shared' ? setPath(structuredClone(projectRaw), key, to) : projectRaw;
  const nextLocal = layer === 'local' ? setPath(structuredClone(localRaw ?? {}), key, to) : localRaw;
  const effective = resolveEffective(project, nextProject, nextLocal, { project: projectFile, local: localFile }).config;
  const now = currentValue(def, { ...ctx, config: effective });
  const warnings: string[] = [];
  if (layer === 'shared' && localRaw !== undefined && getPath(localRaw, key) !== undefined && !same(now, to)) {
    warnings.push(`${key} is overridden in ${localFile}; the local value still wins on this host.`);
  }
  const changed = !same(from, now);
  return {
    key, from, to, layer, file, changed, loosens: changed && def.loosens ? def.loosens(from, now) : null,
    needsRestart: changed && def.class === 'restart', needsUpgrade: changed && def.class === 'recreate',
    apply: def.apply, class: def.class, hostOwned: def.hostOwned, effective, revision, warnings,
  };
}

/**
 * Writes a planned change to its layer and regenerates the derived files. Returns refresh warnings.
 * expectRevision: refuse (CONFLICT, nothing written) unless the config is still at that revision (the shared
 * file's configRevision, which editProjectConfig checks; for the local layer the effective configRevision of
 * the current files). A local-layer write does not bump configRevision (config.local.json is host-only).
 */
export async function writeSetting(project: ProjectJson, change: SettingChange, opts: { expectRevision?: number } = {}): Promise<string[]> {
  if (change.layer === 'shared') {
    const r = await editProjectConfig(project, (raw) => setPath(raw, change.key, change.to), { expectRevision: opts.expectRevision });
    return r.warnings;
  }
  const localFile = projectPaths(project.projectId).configLocalJson;
  const localRaw = (await readJsonIfExists<Record<string, unknown>>(localFile)) ?? {};
  const next = setPath(structuredClone(localRaw), change.key, change.to);
  const projectRaw = (await readJsonIfExists<Record<string, unknown>>(projectConfigPath(project))) ?? {};
  if (opts.expectRevision !== undefined) {
    const now = resolveEffective(project, projectRaw, localRaw, { project: projectConfigPath(project), local: localFile }).config.configRevision;
    if (now !== opts.expectRevision) throw revisionConflict(projectConfigPath(project), opts.expectRevision, now);
  }
  const effective = resolveEffective(project, projectRaw, next, { project: projectConfigPath(project), local: localFile }).config; // re-validate against the current files
  await atomicWrite(localFile, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return refreshDerived(project, effective);
}

/** Human form of a value (lists comma-separated, capabilities as their effect, unset as "default"). */
export function formatValue(v: Value): string {
  if (v === undefined) return 'default';
  if (v === null) return 'unknown';
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'object') {
    const r = v as { effect?: string; rules?: unknown[] };
    if (r.effect) return `${r.effect} (+${r.rules?.length ?? 0} rule${r.rules?.length === 1 ? '' : 's'})`;
    return JSON.stringify(v);
  }
  return String(v);
}
