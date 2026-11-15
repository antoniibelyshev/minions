import { z } from 'zod';
import { isRequiredCoordinatorTool } from './coordinator-tools.js';
import { HARNESS_IDS, PROCESS_HARNESS_IDS } from './harnesses.js';

/** An SSH target of coordinator.sshHosts: `host` or `user@host`, nothing a permission pattern or a shell would expand. */
export const SSH_TARGET = /^(?:[A-Za-z_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*$/;

/** A pattern of coordinator.unsandboxedCommands: a program name or path, then plain words or `*`; no shell operators or quotes. */
export const UNSANDBOXED_PATTERN = /^[A-Za-z0-9_./][A-Za-z0-9_./+=:@-]*(?: (?:[A-Za-z0-9_./+=:@,%-]+|\*))*$/;

/** A host of coordinator.allowedDomains: a DNS name, optionally with a leading `*.` wildcard. */
export const SANDBOX_DOMAIN = /^(?:\*\.)?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/** Permission modes the coordinator (and its workers) may run in. */
export const COORDINATOR_PERMISSION_MODES = ['auto', 'acceptEdits', 'bypassPermissions'] as const;

export const CAPABILITIES = [
  'task.read', 'task.create', 'task.update', 'task.start',
  'code.edit', 'dependencies.edit', 'architecture.change', 'migrations.edit',
  'git.commit',
  // Local integration (docs/design/local-auto-integration.md): the runtime merging an approved head into the local base.
  'base.merge',
  'ci.edit', 'infrastructure.edit',
  'network.use',
  'deploy.execute',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Built-in role names (coordinator + the three built-in workers). Project roles extend this set (src/config/roles.ts). */
export const ROLES = ['coordinator', 'engineer', 'tester', 'reviewer'] as const;
export type BuiltinRole = (typeof ROLES)[number];
/**
 * A role name: a built-in or a project role from `roles` (docs/design/roles-and-workflows.md D8). Any string
 * type-checks; runtime boundaries validate it against the registry (`isRegisteredRole`; `can()` denies unknown roles).
 */
export type Role = string;

export const EffectSchema = z.enum(['allow', 'ask', 'deny']);
export type Effect = z.infer<typeof EffectSchema>;

export const CapabilityRuleSchema = z.union([
  EffectSchema,
  z.object({
    effect: EffectSchema,
    rules: z.array(z.object({
      effect: EffectSchema,
      /** Registered role names (built-ins or `roles` keys); checked by roleConfigIssues (src/config/roles.ts). */
      roles: z.array(z.string().min(1)).min(1).optional(),
      paths: z.array(z.string().min(1)).min(1).optional(),
    }).strict()).optional(),
  }).strict(),
]);
export type CapabilityRule = z.infer<typeof CapabilityRuleSchema>;

/**
 * Capabilities added after configs were first written default when an effective config lacks them, fail closed:
 * an effective config generated before base.merge existed (task-82.3) keeps local integration off (deny: approvals
 * end delivered, as before) until the host regenerates it from the mode defaults.
 */
const LATER_CAPABILITY_DEFAULTS: Partial<Record<Capability, 'deny'>> = { 'base.merge': 'deny' };

export const CapabilitiesSchema = z.object(
  Object.fromEntries(CAPABILITIES.map((c) => [c, LATER_CAPABILITY_DEFAULTS[c] ? CapabilityRuleSchema.default(LATER_CAPABILITY_DEFAULTS[c]) : CapabilityRuleSchema])) as Record<Capability, typeof CapabilityRuleSchema>,
).strict();

/** Operating modes (docs/design/autonomy.md Decision 11): the agents run the project, or the owner reviews and merges. */
export const MODES = ['independent', 'supervised'] as const;
export type Mode = (typeof MODES)[number];

/** communication.channel values. */
export const CHANNELS = ['terminal', 'telegram', 'auto'] as const;
export type ChannelSetting = (typeof CHANNELS)[number];

const nonEmpty = z.string().min(1);
/** Model ids/aliases (e.g. `sonnet`, `claude-opus-4-1`, `opus[1m]`); rendered into agent frontmatter, so no whitespace or YAML syntax. */
const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@\[\]-]*$/, 'must be a model id or alias (letters, digits, . _ : @ [ ] -)');
/** Git branch name; also passed to git argv, so it may not start with '-' or contain '..'. */
const branchName = z.string().regex(/^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/, 'must be a plain git branch name');
const port = z.number().int().min(1).max(65535);
/** A local clock time "HH:MM" (routine.digestAt). */
export const DIGEST_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
/** A local time window "HH:MM-HH:MM" (routine.overnight); it may cross midnight. */
export const OVERNIGHT_WINDOW = /^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/;
/** Whether Intl knows this IANA time zone (no dependency: the runtime's ICU data). */
export function isTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
/** Claude Code reasoning effort levels (`--effort`, agent frontmatter `effort`; Claude Code 2.1.292). */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

/** Result-contract variants (D4). */
export const ROLE_CONTRACTS = ['producer', 'verifier', 'gate'] as const;
export type RoleContract = (typeof ROLE_CONTRACTS)[number];
export const ROLE_WORKTREES = ['branch', 'review'] as const;
export type RoleWorktree = (typeof ROLE_WORKTREES)[number];
/** Backlog statuses a stage of the role sits in (D6). */
export const STAGE_STATUSES = ['implementing', 'testing', 'reviewing'] as const;
export type StageStatus = (typeof STAGE_STATUSES)[number];

/** Claude Code tool names (or patterns); minions does not pin the list, only the character set (D3). */
const toolName = z.string().regex(/^[A-Za-z0-9_*()-]+$/, 'must be a tool name (letters, digits, _ * ( ) -)');
/** Prompt file relative to the config directory; checked further by roleConfigIssues. */
const promptFile = z.string().min(1);
const effectColumn = z.object(
  Object.fromEntries(CAPABILITIES.map((c) => [c, EffectSchema.optional()])) as Record<Capability, z.ZodOptional<typeof EffectSchema>>,
).strict();

/** A worker env variable name (an owner secret or an `env` entry; docs/design/autonomy.md Decision 4). */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
/**
 * Names a worker env entry may never set: minions' own variables, and those that change what a program runs or where
 * it reads code and config (the worker's unsandboxed hooks inherit the env).
 */
export const RESERVED_ENV = /^(CLAUDE_|ANTHROPIC_|MINIONS_|TELEGRAM_|GIT_|GH_|SSH_|LD_|DYLD_|NODE_(?!ENV$)|NPM_CONFIG_|PYTHON|PERL|RUBY|XDG_|BASH|ZDOTDIR$|ENV$|SHELL|IFS$|PS4$|PROMPT_COMMAND$|PATH$|HOME$|TMPDIR$|USER$|LOGNAME$|(HTTPS?|ALL|NO|FTP)_PROXY$|SSL_CERT_|CURL_|CARGO_HOME$|RUSTUP_HOME$|GO(PATH|ROOT|BIN|TOOLCHAIN)$|UV_(INSTALL_DIR|TOOL_DIR|TOOL_BIN_DIR|PYTHON_INSTALL_DIR)$)/;

/** A Debian package name (Debian Policy 5.6.1), as `container.aptPackages` takes it: no version, no architecture. */
export const APT_PACKAGE = /^[a-z0-9][a-z0-9+.-]{1,99}$/;
export const MAX_APT_PACKAGES = 50;
export const AptPackagesSchema = z.array(z.string().regex(APT_PACKAGE, 'must be a Debian package name (lowercase letters, digits, + - .)'))
  .max(MAX_APT_PACKAGES);

/** A project-defined worker role (D3). */

export const CustomRoleSchema = z.object({
  description: nonEmpty,
  /** Markdown prompt body, relative to the config dir (e.g. `agents/researcher.md`). Exactly one of prompt / promptText. */
  prompt: promptFile.optional(),
  promptText: nonEmpty.optional(),
  contract: z.enum(ROLE_CONTRACTS),
  /** Default: `review` for gates, else `branch`. */
  worktree: z.enum(ROLE_WORKTREES).optional(),
  /** Default `none`. `review` worktrees imply `none`. */
  edits: z.union([z.enum(['none', 'any']), z.object({ paths: z.array(nonEmpty).min(1) }).strict()]).optional(),
  /** Default: true unless `edits` is `none`. `review` worktrees imply false. */
  commits: z.boolean().optional(),
  tools: z.array(toolName).min(1).optional(),
  /** Must be in the role harness's allowed models (models.allowed for claude). Default: that harness's default model. */
  model: modelId.optional(),
  /** Agent runtime of the role (docs/design/agent-runtimes.md D8); default harnesses.default where the phase allows it, else claude. */
  harness: z.enum(HARNESS_IDS).optional(),
  effort: z.enum(EFFORTS).optional(),
  /** Default execution.attemptMaxTurns. */
  maxTurns: z.number().int().min(1).optional(),
  /** Also generate `minions:<name>-deep`. */
  deepVariant: z.boolean().optional(),
  /** Default: `reviewing` for gates, `testing` for verifiers, `implementing` for producers. */
  stageStatus: z.enum(STAGE_STATUSES).optional(),
  /** Capabilities the stage cannot work without; a deny refuses the claim. */
  requires: z.array(z.enum(CAPABILITIES)).optional(),
  /** This role's column in the policy table (D8): each entry becomes a sub-rule `{effect, roles: [name]}`. */
  capabilities: effectColumn.optional(),
  /**
   * Gate/verifier roles: the role whose stage a `needs_changes` sends the task back to (D7). Default: the
   * nearest earlier producer stage that can commit. Checked by workflowConfigIssues (src/config/workflows.ts).
   */
  repairTo: nonEmpty.optional(),
}).strict();
export type CustomRoleConfig = z.infer<typeof CustomRoleSchema>;

/** Overrides a project may set on a built-in worker (D9); contract, stage status and policy column stay fixed. */
const builtinRoleOverride = {
  /** Appended to the built-in body under "Project instructions". At most one of promptAppend / prompt. */
  promptAppend: nonEmpty.optional(),
  /** File (relative to the config dir) appended like promptAppend. */
  prompt: promptFile.optional(),
  model: modelId.optional(),
  effort: z.enum(EFFORTS).optional(),
  maxTurns: z.number().int().min(1).optional(),
  /** Agent runtime (agent-runtimes D8); a process harness only where the current phase allows it for the role (D9). */
  harness: z.enum(HARNESS_IDS).optional(),
  /** May only remove tools from the built-in definition. */
  tools: z.array(toolName).min(1).optional(),
};
export const BuiltinRoleOverrideSchema = z.object(builtinRoleOverride).strict();
export const EngineerRoleOverrideSchema = z.object({
  ...builtinRoleOverride,
  /** Effort of `minions:engineer-deep`; mirrors models.effortByRole.engineerDeep and wins over it. */
  deepEffort: z.enum(EFFORTS).optional(),
}).strict();
export type BuiltinRoleOverride = z.infer<typeof EngineerRoleOverrideSchema>;

/**
 * `roles`: built-in overrides under their names, project roles under any other name. Name rules and
 * cross-field checks (prompt, model, tools, policy) are in roleConfigIssues (src/config/roles.ts).
 */
export const RolesSchema = z.object({
  engineer: EngineerRoleOverrideSchema.optional(),
  tester: BuiltinRoleOverrideSchema.optional(),
  reviewer: BuiltinRoleOverrideSchema.optional(),
}).catchall(CustomRoleSchema);

/** Models of a process harness: harness-native ids or aliases, chosen by the owner (agent-runtimes D8). */
const HarnessModelsSchema = z.object({ default: modelId, allowed: z.array(modelId).min(1) }).strict();
/** One process harness (`harnesses.codex`, `harnesses.junie`). */
export const ProcessHarnessSchema = z.object({
  models: HarnessModelsSchema,
  /** Reasoning effort of roles on this harness without their own (minions scale, mapped onto the harness's at launch). */
  effort: z.enum(EFFORTS).optional(),
  /** Wall clock per attempt (D3.6); default 60. */
  timeoutMinutes: z.number().int().min(1).max(24 * 60).optional(),
}).strict();
export type ProcessHarnessConfig = z.infer<typeof ProcessHarnessSchema>;
/**
 * Agent runtimes (docs/design/agent-runtimes.md D8). Unset = every worker runs on Claude Code. Cross-field checks
 * (referenced blocks, phase rules, models) are in harnessConfigIssues (src/config/roles.ts).
 */
export const HarnessesSchema = z.object({
  /** Harness of every worker role without its own `harness`, where the current phase allows it (D9); default claude. */
  default: z.enum(HARNESS_IDS).optional(),
  ...(Object.fromEntries(PROCESS_HARNESS_IDS.map((id) => [id, ProcessHarnessSchema.optional()])) as Record<(typeof PROCESS_HARNESS_IDS)[number], z.ZodOptional<typeof ProcessHarnessSchema>>),
  network: z.object({
    /** Landlock TCP connect allowlist for every process worker (D4); never empty (the harness itself needs 443). */
    tcpConnectPorts: z.array(port).min(1, 'must list at least one port (the harness itself needs 443)'),
  }).strict().optional(),
}).strict();
export type HarnessesConfig = z.infer<typeof HarnessesSchema>;

/**
 * One workflow stage (D5): a role name, or `{ role, model? }`; `model` is a model hint validated against the
 * stage role's harness (models.allowed for claude). A hint never names a harness (agent-runtimes D8).
 */
export const WorkflowStageSchema = z.union([
  nonEmpty,
  z.object({ role: nonEmpty, model: modelId.optional() }).strict(),
]);
export type WorkflowStageConfig = z.infer<typeof WorkflowStageSchema>;
/**
 * Named workflows (D5): ordered stage lists. `default` replaces the derived default workflow. Names and
 * invariants (roles exist, gate after the last committing stage) are checked by workflowConfigIssues.
 */
export const WorkflowsSchema = z.record(z.string(), z.array(WorkflowStageSchema).min(1));

export const MinionsConfigSchema = z.object({
  schemaVersion: z.literal(1),
  configRevision: z.number().int().min(1),
  projectId: z.uuid(),
  packageVersion: nonEmpty,
  mode: z.enum(MODES),
  visibility: z.enum(['shared', 'private']),
  backlog: z.object({
    backend: z.enum(['backlogmd']),
    ownership: z.enum(['direct', 'personal', 'assigned']),
  }).strict(),
  intake: z.object({
    sources: z.array(z.enum(['user', 'milestone', 'external'])).min(1),
    startReady: z.boolean(),
    scope: z.object({
      milestone: z.string().nullable(),
      externalAssignee: z.string().nullable(),
      requiredLabels: z.array(nonEmpty),
      allowedPaths: z.array(nonEmpty).min(1),
    }).strict(),
  }).strict(),
  container: z.object({
    required: z.literal(true),
    workspace: z.literal('named-volume'),
    cpus: z.number().positive(),
    memoryMiB: z.number().int().min(512),
    pidsLimit: z.number().int().min(64),
    /** Size cap (MiB) of the container's /tmp tmpfs, which is RAM counted against memoryMiB; unset = 1024. Large temp data goes to TMPDIR on disk. */
    tmpSizeMiB: z.number().int().min(64).optional(),
    publishPorts: z.array(z.object({ host: port, container: port }).strict()),
    network: z.enum(['outbound-internet', 'none']),
    mountHostRepository: z.boolean(),
    mountDockerSocket: z.boolean(),
    /** Docker runtime: Debian packages added to the image (a derived image, rebuilt by `minions start` / `upgrade`). */
    aptPackages: AptPackagesSchema.optional(),
    /**
     * Docker runtime: GPUs in the container. Unset/"auto" = every NVIDIA GPU when the host has the NVIDIA container
     * toolkit (Linux); "nvidia" always; "none" never. Docker on macOS cannot pass Metal (MPS) through.
     */
    gpus: z.enum(['auto', 'nvidia', 'none']).optional(),
  }).strict(),
  execution: z.object({
    maxActiveTasks: z.number().int().min(1),
    /** Alias of maxByRole.engineer (kept for older configs); when both are set they must agree. */
    maxEngineers: z.number().int().min(1).optional(),
    /** Concurrent leases per worker role (`-deep` variants count as their base role); a role without a limit is bounded by maxActiveTasks only. */
    maxByRole: z.record(z.string(), z.number().int().min(1)).optional(),
    oneActiveStagePerTask: z.literal(true),
    maxRepairCyclesBeforeReplan: z.number().int().min(1),
    attemptMaxTurns: z.number().int().min(1),
  }).strict(),
  models: z.object({
    default: modelId,
    allowed: z.array(modelId).min(1),
    selection: z.enum(['coordinator', 'fixed']),
    /** Reasoning effort for workers (agent frontmatter) and the coordinator (`--effort`); unset = Claude Code default. Fallback for `effortByRole`. */
    effort: z.enum(EFFORTS).optional(),
    /**
     * Per-role reasoning effort; each unset role falls back to `effort`. `engineerDeep` is the higher-effort
     * engineer definition (`minions:engineer-deep`); unset = one level above the engineer's (`high` when that is unset).
     */
    effortByRole: z.object({
      engineer: z.enum(EFFORTS).optional(),
      engineerDeep: z.enum(EFFORTS).optional(),
      tester: z.enum(EFFORTS).optional(),
      reviewer: z.enum(EFFORTS).optional(),
      coordinator: z.enum(EFFORTS).optional(),
    }).strict().optional(),
    /** Model of the coordinator session (`--model`); unset = Claude Code default. Must be in `allowed`. */
    coordinator: modelId.optional(),
    /**
     * Model of the router session (docs/design/coordinator-sessions.md decision 3; used only with
     * coordinator.sessions.enabled). Unset = `haiku` (DEFAULT_ROUTER_MODEL). When set, it must be in `allowed`.
     */
    router: modelId.optional(),
  }).strict(),
  delivery: z.object({
    /** "auto-when-eligible": the local integrator lands approved heads on the base (docs/design/local-auto-integration.md). */
    merge: z.enum(['disabled', 'auto-when-eligible']),
    /**
     * Local integration (docs/design/local-auto-integration.md, src/runtime/integrator.ts): the wall-clock limit of
     * each setup and verification command of the integration gate, in minutes. A timeout is transient (one retry).
     * Default 30.
     */
    integrationTimeoutMinutes: z.number().int().min(1).optional(),
  }).strict(),
  /**
   * Publishing (docs/design/autonomy.md Decision 17): the host publisher pushes the agents' base to origin after the
   * owner approves a publish request in Telegram. Owner-only: the host reads it from the project and local config,
   * never from the coordinator's control overlay (which refuses `publish.*`).
   */
  publish: z.object({
    /** direct (default): push the approved commit to origin/<base>; pull-request: push a branch and open a PR with `gh`. */
    mode: z.enum(['direct', 'pull-request']).optional(),
    /** Absolute path of a repo-scoped SSH deploy key on the host (default: the owner's own git credentials). */
    deployKey: z.string().min(1).max(1000).refine((p) => p.startsWith('/'), 'must be an absolute path').optional(),
  }).strict().optional(),
  verification: z.object({
    /**
     * The fast tier (docs/design/autonomy.md Decision 12): unit tests, typecheck, lint. The dispatcher runs them on
     * every producer head before the reviewer, and the local integrator on the merged tree before it lands.
     */
    commands: z.array(nonEmpty),
    /**
     * Commands that install dependencies in a verification worktree before the commands (for example `npm ci`).
     * Run only when they or the lockfile changed since the last successful setup; a failure is transient. Default [].
     */
    setupCommands: z.array(nonEmpty).optional(),
    reviewerRequired: z.boolean(),
    /**
     * The slow tier (Decision 12): run by the dispatcher on the base head every `everyHours` (default 24) when the
     * base moved since the last run, and on the head of a task labelled `verify:full`. A failure becomes one backlog task.
     */
    periodic: z.object({
      commands: z.array(nonEmpty).min(1),
      everyHours: z.number().positive().optional(),
    }).strict().optional(),
  }).strict(),
  communication: z.object({
    /** "auto": Telegram when a bot token is stored and the runtime supports it, else terminal (src/telegram/channel.ts). */
    channel: z.enum(CHANNELS),
    progress: z.enum(['milestones', 'tasks', 'quiet']),
  }).strict(),
  /**
   * The owner's spend caps (docs/design/autonomy.md Decisions 13 and 15); only the owner changes them. USD caps count
   * the estimate and are enforced with API-key billing only; token caps are enforced on any billing. Daily caps count
   * everything (coordinator and workers) since local midnight in routine.timezone; per-task caps count the task's workers.
   */
  budgets: z.object({
    taskUsd: z.number().positive().nullable(),
    dailyUsd: z.number().positive().nullable(),
    /** Tokens of a task's workers (all attempts); at the cap its next stage waits and the task is held for the coordinator. Unset or null = off. */
    taskTokens: z.number().int().positive().nullable().optional(),
    /** Tokens of everything since local midnight (routine.timezone); at the cap no new stage starts. Unset or null = off. */
    dailyTokens: z.number().int().positive().nullable().optional(),
  }).strict(),
  capabilities: CapabilitiesSchema,
  /** Built-in role overrides and project-defined worker roles (docs/design/roles-and-workflows.md D3, D9). */
  roles: RolesSchema.optional(),
  /** Named per-task workflows (docs/design/roles-and-workflows.md D5); unset = only the derived default. */
  workflows: WorkflowsSchema.optional(),
  /** Agent runtimes per role (docs/design/agent-runtimes.md D8); unset = every worker runs on Claude Code. */
  harnesses: HarnessesSchema.optional(),
  sensitivePaths: z.array(nonEmpty),
  architecture: z.enum(['decide', 'propose']),
  git: z.object({
    baseBranch: branchName,
    identity: z.object({ name: nonEmpty, email: nonEmpty }).strict(),
  }).strict(),
  /** Coordinator session settings (src/runtime/coordinator.ts). */
  coordinator: z.object({
    /**
     * Claude Code permission mode of the coordinator session and its workers. Unset = "auto": a classifier
     * may approve actions outside the allow list; the deny rules still apply. "acceptEdits" opts back into
     * prompting for every non-allowlisted Bash call. "bypassPermissions" never prompts (fully unattended;
     * deny rules still apply); only the host-only config.local.json may select it (src/config/resolve.ts).
     */
    permissionMode: z.enum(COORDINATOR_PERMISSION_MODES).optional(),
    /**
     * Host runtime only: the Claude Code sandbox around Bash (src/runtime/coordinator.ts hostSettings). Unset = on;
     * false runs commands unsandboxed as the owner's user. Only config.local.json may turn it off.
     */
    sandbox: z.boolean().optional(),
    /**
     * Host runtime only: SSH targets (`user@host` or `host`) that `ssh`, `scp` and `rsync` may reach. Those calls run
     * outside the sandbox with the owner's SSH setup, without a prompt (workers too). Only config.local.json and the
     * owner set it, never the coordinator's control overlay.
     */
    sshHosts: z.array(z.string().regex(SSH_TARGET, 'must be host or user@host (letters, digits, . _ -)')).optional(),
    /**
     * Host runtime only: Bash permission patterns (`uv run python -m train *`) whose calls run outside the sandbox, without
     * a prompt (workers too), e.g. GPU training: the sandbox blocks Metal (MPS). Same owner-only rule as sshHosts.
     */
    /**
     * Host runtime only: hosts sandboxed commands may reach besides the npm registry (`crates.io`, `*.pythonhosted.org`),
     * through the sandbox proxy (HTTP(S)-aware tools). Same owner-only rule as sshHosts.
     */
    allowedDomains: z.array(z.string().regex(SANDBOX_DOMAIN, 'must be a host name, optionally *.<domain>')).optional(),
    unsandboxedCommands: z.array(z.string().regex(UNSANDBOXED_PATTERN, 'must be a plain command pattern (a program, then words or *; no shell operators)')).optional(),
    /**
     * Claude Code tools removed from the coordinator session (`--disallowedTools`). Unset = the default
     * trim (COORDINATOR_DISALLOWED_TOOLS, src/config/coordinator-tools.ts); a list replaces it; [] keeps
     * every tool. Agent, SendMessage, Bash, Read/Edit/Write, Skill, the Telegram tools and the other
     * tools the coordinator needs cannot be listed. Takes effect at the next coordinator restart.
     */
    disallowedTools: z.array(nonEmpty).refine((l) => !l.some(isRequiredCoordinatorTool), {
      message: 'must not name a tool the coordinator needs (Agent, Task, SendMessage, TaskStop, ListAgents, PushNotification, AskUserQuestion, Bash, Read, Edit, Write, Grep, Glob, Skill, ToolSearch, Telegram MCP tools)',
    }).optional(),
    /**
     * Tool search for the coordinator (ENABLE_TOOL_SEARCH in the session's settings env): rarely used
     * tools are loaded on demand instead of sent in full with every request. Unset = on; false leaves
     * the choice to Claude Code.
     */
    toolSearch: z.boolean().optional(),
    /** Claude Code's bundled skills (dataviz, code-review, loop, ...) in the coordinator session. Unset = off; plugin skills (minions:*, telegram:*) always stay. */
    bundledSkills: z.boolean().optional(),
    /**
     * Routine context resets (src/runtime/context-reset.ts): the coordinator writes a short handoff
     * (`minions coordinator handoff`) and restarts itself with a fresh context when no worker lease is active
     * and a trigger holds. Unset = on with the defaults (existing and new projects alike);
     * `{ enabled: false }` is the opt-out. Unset trigger fields take their defaults; `null` turns that trigger off.
     */
    contextReset: z.object({
      enabled: z.boolean(),
      /** Reset once a task was delivered in this session (default true). */
      afterDelivery: z.boolean().optional(),
      /** Reset once the session's context (latest transcript usage) reaches this many tokens (default 60000). */
      contextTokens: z.number().int().min(1000).nullable().optional(),
      /** Reset after this many worker hand-offs (records and releases) in this session (default 10). */
      handoffs: z.number().int().min(1).nullable().optional(),
    }).strict().optional(),
    /**
     * Router plus per-task coordinator sessions (docs/design/coordinator-sessions.md; src/runtime/sessions.ts). Unset =
     * off: the single coordinator, as before. Built in phases; until phase 9 it stays off.
     */
    sessions: z.object({
      /** Default false. */
      enabled: z.boolean().optional(),
      /** Headless session processes at once (default execution.maxActiveTasks + 1). */
      max: z.number().int().min(1).optional(),
      /** One session per Telegram thread: a top-level owner message opens a new one (default true; docs/design/autonomy.md Decision 6). */
      threads: z.boolean().optional(),
      /** A thread session closes after this many minutes without a message (default 240); a reply reopens it. */
      threadIdleMinutes: z.number().int().min(5).max(7 * 24 * 60).optional(),
    }).strict().optional(),
  }).strict().optional(),
  /**
   * Unattended routine (docs/design/unattended-delivery.md, phase 1; src/runtime/routine.ts): a deterministic pass
   * (`minions sync --routine`: the wake decision) every `tickMinutes`, run by the
   * coordinator wrapper's clock. It wakes the coordinator with a fresh session only
   * when a model is needed. Unset = off; every unset field takes its default.
   */
  routine: z.object({
    /** Default false: no clock, no watchdog pass, no wake or crash start. */
    enabled: z.boolean().optional(),
    /** Minutes between routine passes (default 15). */
    tickMinutes: z.number().int().min(1).max(1440).optional(),
    /** Minimum minutes between two coordinator wakes (default 30). */
    minWakeGapMinutes: z.number().int().min(1).optional(),
    /** Coordinator wakes per day in `timezone` (default 8; the digest wake always counts and is always allowed). */
    maxWakesPerDay: z.number().int().min(0).optional(),
    /**
     * Local digest times, "HH:MM" in `timezone` (default ["08:00"], phase 4): the routine wakes the coordinator to
     * send one digest with the held notifications and questions; a missed time is caught up at the next pass.
     */
    digestAt: z.array(z.string().regex(DIGEST_TIME, 'must be HH:MM (00:00 to 23:59)')).min(1).max(4).optional(),
    /** IANA time zone of digestAt and of the routine's days (default Europe/Berlin). */
    timezone: z.string().min(1).refine(isTimeZone, 'must be an IANA time zone such as Europe/Berlin').optional(),
    /**
     * Planning wakes (docs/design/autonomy.md Decision 16): with the queue empty and an open goal in the goals file, wake
     * the coordinator to plan the next tasks. Default: true in independent mode, false in supervised.
     */
    planWhenIdle: z.boolean().optional(),
    /** Planning wakes per day in `timezone` (default 4; each also counts as a wake). */
    maxPlanWakesPerDay: z.number().int().min(0).optional(),
    /** Minimum minutes between two planning wakes (default 120). */
    minPlanGapMinutes: z.number().int().min(1).optional(),
    /**
     * The overnight window "HH:MM-HH:MM" in `timezone` (default "01:00-07:00"; docs/design/autonomy.md Decision 18.2):
     * a compute job the owner schedules overnight may start from the next window start. Owner-only.
     */
    overnight: z.string().regex(OVERNIGHT_WINDOW, 'must be HH:MM-HH:MM (00:00 to 23:59)').optional(),
    /** Hours after which a goal blocked for an `other` reason is planned again (default 24). */
    blockedRecheckHours: z.number().int().min(1).max(24 * 30).optional(),
    /** Legacy: the removed auto-promotion caps (task-130). Accepted so old configs still load, and ignored. */
    autoPromote: z.record(z.string(), z.unknown()).optional(),
  }).strict().optional(),
  /**
   * The autopilot dispatcher (docs/design/autonomy.md Decisions 1 and 10; src/runtime/dispatcher.ts), the only way
   * stages run: it claims runnable stages, runs each as a headless worker, records the result and hands only decisions
   * to the coordinator.
   */
  dispatch: z.object({
    /** Wall-clock limit of one headless worker in minutes (default 120). */
    workerTimeoutMinutes: z.number().int().min(5).max(24 * 60).optional(),
    /** Seconds between dispatcher passes (default 10). */
    tickSeconds: z.number().int().min(2).max(600).optional(),
    /** Non-exclusive jobs (docs/design/autonomy.md Decision 18.1) running at once, apart from execution.maxActiveTasks (default 1). */
    maxJobs: z.number().int().min(1).max(16).optional(),
  }).strict().optional(),
  /**
   * Plain (non-secret) env variables of the dispatcher's workers, which the coordinator may change
   * (docs/design/autonomy.md Decision 4). Visible in config and the journal: never a credential (those are owner secrets).
   */
  env: z.record(z.string(), z.string().max(4096).refine((v) => !v.includes('\0'), 'must not contain NUL')).superRefine((r, ctx) => {
    const names = Object.keys(r);
    if (names.length > 50) ctx.addIssue({ code: 'custom', message: 'at most 50 entries' });
    for (const n of names) {
      if (!SECRET_NAME.test(n)) ctx.addIssue({ code: 'custom', path: [n], message: 'must be an env variable name (A-Z, 0-9, _)' });
      else if (RESERVED_ENV.test(n)) ctx.addIssue({ code: 'custom', path: [n], message: 'is reserved (minions sets it, or it changes what programs run)' });
    }
  }).optional(),
  /**
   * Legacy coordinator permission mode. Only "default" is still honoured (as a stricter choice) when
   * coordinator.permissionMode is unset; "acceptEdits" and "auto" mean the default (auto).
   */
  permissionMode: z.enum(['default', 'acceptEdits', 'auto']).optional(),
}).strict();

export type MinionsConfig = z.infer<typeof MinionsConfigSchema>;

export function configJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(MinionsConfigSchema, { target: 'draft-2020-12', reused: 'ref' }) as Record<string, unknown>;
  // A capability added later (LATER_CAPABILITY_DEFAULTS) has a default, so a config may leave it out: the output
  // schema marks defaulted keys required, which would reject such a config in an editor (task-82.4).
  const caps = (schema.properties as Record<string, { required?: string[] }> | undefined)?.capabilities;
  if (caps?.required) caps.required = caps.required.filter((k) => !(k in LATER_CAPABILITY_DEFAULTS));
  return { title: 'Minions configuration', ...schema };
}
