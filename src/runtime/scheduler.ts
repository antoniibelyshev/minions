import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BacklogAdapter, ScopeFilter, Task, TaskStatus } from '../backlog/types.js';
import { can, matchesAny } from '../config/capabilities.js';
import { autoMergeConfigReasons, dependencyDoneStatuses, localIntegrationEnabled } from '../config/delivery.js';
import { dependencyBlock, dependencyStall, isSmall, notReadyReason, sortByPriority, type StallBlocker } from '../backlog/ready.js';
import { CURRENT_PHASE, HARNESSES, harnessModels, isHarnessId, isProcessHarness, phaseAllows, type HarnessId, type PhaseRules } from '../config/harnesses.js';
import { launchFor, type Launch } from '../config/launch.js';
import { suggestModel, type ModelSuggestion } from '../config/models.js';
import { baseRoleName, defaultMovedGates, ENGINEER_ROLE, exactWorkerRole, harnessRoleEffort, TESTER_ROLE, REVIEWER_ROLE, roleLimit, workerRole, workerRoleNames, type RoleDef } from '../config/roles.js';
import type { MinionsConfig, RoleContract } from '../config/schema.js';
import {
  claimableStatuses, configuredStages, contractOf, derivePosition, finalGateIndex, parseStages, positionForRole, repairTarget,
  resolveWorkflow, sameStages, stageStatusOf, statusesAt, workflowNames, type Stage, type Workflow,
} from '../config/workflows.js';
import { verifyApproval } from '../core/approval.js';
import { MinionsError } from '../core/errors.js';
import type { BuiltinLeaseRole, EvidenceRow, Lease, LeaseRole, PublicationState, RuntimeDb } from './db.js';
import { removeLeaseFiles, type HandoffPaths } from './handoff.js';
import { corruptRecordHint, hasOpenRun, readRunRecord, removeRunRecord } from './runner/record.js';
import { sessionScope } from './session-scope.js';
import { missingApprovalKeyReason, runtimePaths } from './paths.js';
import { normalizeCheckCommand, resultContractText, validateResult, type WorkerResult } from './results.js';
import { assertBudgetAllowsStart, billingOf, spendCaps, taskCapText, budgetNotice, latestLeaseUsage, recordLeaseUsage, tokensFromResultUsage, type Billing, type BudgetNotice, type SpendContext, type SpendCaps } from './spend.js';
import { gateGit } from './git-hardening.js';
import type { MergeTreeResult } from './isolated-git.js';
import { briefMaturity, maturityReport, type MaturityReport } from './maturity.js';
import { activeJobs, exclusiveJobBlock, isJobTask } from './jobs.js';
import { CONFLICT_CHECK_EVIDENCE, enqueueIntegration, FLAKY_OUTCOME, integrationRows, openIntegration, startIntegratorDetached, verifiedTree, VERIFY_EVIDENCE, type IntegrationRow, type VerifyResult } from './integrator.js';
import { enqueue as enqueueNotice } from './outbox.js';
import { claimBase, teamRecord } from './team-base.js';
import { LINKED_DEPS_NOTE, type LinkDeps } from './shared-deps.js';
import { BRANCH_PREFIX, branchFor, ensureBranchWorktree, ensureReviewWorktree, headOf, taskSlug, workspaceLayout, type WorkspaceLayout } from './worktree.js';
import { USAGE_LIMIT_EVENT, usageLimitPause, usageLimitText } from './usage-limit.js';

/** Backlog statuses a role may be claimed from. */
export const ROLE_STATUSES: Record<BuiltinLeaseRole, TaskStatus[]> = {
  engineer: ['ready', 'changes-requested'],
  tester: ['testing'],
  reviewer: ['reviewing'],
};

/**
 * Statuses that occupy active-task capacity even between worker stages. Blocked/human-waiting tasks do not, nor
 * does `merging` (the local integrator runs it; no worker does: docs/design/local-auto-integration.md).
 */
export const IN_FLIGHT: TaskStatus[] = ['implementing', 'testing', 'reviewing', 'changes-requested', 'awaiting-ci'];

export interface SchedulerDeps {
  db: RuntimeDb;
  backlog: BacklogAdapter;
  config: MinionsConfig;
  layout?: WorkspaceLayout;
  /** Where briefs and submitted results live; their files are removed whenever a lease ends. Omitted: no file cleanup. */
  handoff?: HandoffPaths;
  /** Public key verifying host-signed merge approvals (default: runtimePaths().approvalPublicKey). */
  approvalPublicKeyFile?: string;
  /** Clock of the spend tally (tests). */
  now?: () => Date;
  /** API-key billing or a Claude subscription (default: MINIONS_AUTH_METHOD); only units and wording differ. */
  billing?: Billing;
  /** Harness phase rules (docs/design/agent-runtimes.md D9); default CURRENT_PHASE. Tests inject later phases. */
  phase?: PhaseRules;
  /** Process-harness run records (agent-runtimes D3b). Omitted: no run records are consulted (tests of other paths). */
  runs?: RunControl;
  /**
   * Starts the local integrator (`minions work integrate`) detached after an integration was queued (local
   * integration on). Default: integrator.ts startIntegratorDetached. Tests inject one.
   */
  startIntegrator?: () => void;
  /** The component maturity table of the briefs (default: read from the workspace repository). Tests inject one. */
  maturity?: () => Promise<MaturityReport>;
  /** Links the shared node_modules into a claimed worktree (the dispatcher: shared-deps.ts). Omitted: workers install their own. */
  linkDeps?: LinkDeps;
}

/**
 * Run-record hooks of the scheduler (agent-runtimes D3b, task-14.5): `reap` (reapRun) runs before a release ends
 * the lease and may throw to refuse it; claims are refused while a lease of the task has a record that is not
 * `done`; `done` records are removed once their lease ended.
 */
export interface RunControl { state: string; reap(leaseId: string): Promise<{ note: string | null }> }

/** The worker's token total from the coordinator's task notification (`--usage`); cumulative per agent. */
export interface UsageFlag { tokens: number; model?: string | null }

/** A queued local integration (`minions work publish`, or embedded in a record response). */
export interface PublishResponse {
  taskId: string; branch: string; headSha: string;
  state: PublicationState; status: TaskStatus;
  /** True only when the head landed on the base (task `done`). */
  merged: boolean;
  message: string;
}

/** Lease usage of one worker role; `limited` = an execution.maxByRole (or maxEngineers) limit is set, else max = maxActiveTasks. */
export interface RoleCapacity { active: number; max: number; free: number; limited: boolean }

export interface Capacity {
  activeTaskIds: string[];
  /** Kept for older coordinators: same as byRole.engineer. */
  activeEngineers: number;
  maxActiveTasks: number;
  /** Kept for older coordinators: byRole.engineer.max. */
  maxEngineers: number;
  freeTaskSlots: number;
  /** Kept for older coordinators: byRole.engineer.free. */
  freeEngineerSlots: number;
  /** Every registered worker role (`-deep` variants count as their base role). */
  byRole: Record<string, RoleCapacity>;
}

/** The harness a lease was claimed on; null (a lease from before schema 7) or an unknown id = claude. */
export const leaseHarness = (l: Pick<Lease, 'harness'>): HarnessId => (isHarnessId(l.harness) ? l.harness : 'claude');

/**
 * A task with this label is a QA sweep: a tester runs it against the current base branch (not a
 * ticket branch), claimed from `ready`; its findings become new backlog tasks.
 */
export const QA_SWEEP_LABEL = 'qa-sweep';
export const isQaSweep = (task: Pick<Task, 'labels'>): boolean => task.labels.includes(QA_SWEEP_LABEL);

/** A task whose verify step also runs verification.periodic.commands (heavy changes; docs/design/autonomy.md Decision 12). */
export const VERIFY_FULL_LABEL = 'verify:full';

/**
 * A task's position in its workflow (docs/design/roles-and-workflows.md D6): the stage list (with runtime
 * insertions) and the index of the current stage. Stored in task_stages by claim and record.
 */
export interface StagePlan { workflow: string; stages: Stage[]; position: number }


/** One stage `minions work next` lists (D12): claim it with `work claim <taskId>`, spawn `agentType`. */
export interface NextStage {
  taskId: string; title: string; status: TaskStatus; priority: Task['priority'];
  /** "qa-sweep": a tester against the base branch (no workflow, position or count). */
  kind: 'task' | 'qa-sweep';
  role: string;
  /** The Agent `subagent_type`: `minions:<role>`, or `minions:<role>-deep` for risk:high / a repair after a failed attempt. */
  agentType: string;
  position: number | null; count: number | null; workflow: string | null;
  /** D12: stage hint > role model > risk rule > models.default (always the default with selection "fixed"). */
  suggestedModel: string;
  /** The Agent call's `model`: null = omit it (the definition runs suggestedModel, or it is a full ID). */
  agentModel: string | null;
  modelRule: ModelSuggestion['rule'];
  /** The stage role's agent runtime (agent-runtimes D8); `claude` unless the role is on a process harness. */
  harness: HarnessId;
  /**
   * How to start the stage: `agent` = Agent tool with agentType / agentModel (as above); `run` = claim, then the
   * runner command with the lease id (process harness).
   */
  launch: Launch;
  reason: string;
}

/** A stage that could run but cannot start now. */
export interface WaitingStage extends NextStage {
  /**
   * starts: paused, draining, the owner budget or a daily spend cap; budget: the task reached a per-task spend cap; capacity: active task limit; role-capacity: execution.maxByRole;
   * harness-capacity: the phase cap on process-harness producers (agent-runtimes D9); requires: a stage capability not allowed;
   * small-task-slot: the last engineer slot is kept for a runnable `small` task (task-97);
   * dependency-blocked: a ready task behind a blocked or cancelled dependency (`blockedOn`).
   */
  waitingOn: 'starts' | 'budget' | 'capacity' | 'role-capacity' | 'harness-capacity' | 'requires' | 'small-task-slot' | 'dependency-blocked';
  why: string;
  /** With dependency-blocked: the blocked or cancelled task ids. */
  blockedOn?: string[];
}

/** A task in a stage status without a lease from which no stage can be claimed (or whose workflow is not configured). */
export interface StuckTask { taskId: string; status: TaskStatus; reason: string }

export interface NextReport {
  runnable: NextStage[];
  waiting: WaitingStage[];
  stuck: StuckTask[];
  /** Nothing runs or can start because every ready task waits on these blocked or cancelled tasks; else null. */
  stall: StallBlocker[] | null;
  /** Why nothing may start (the error a claim would return), or null. */
  startsBlocked: { code: string; message: string; hint?: string } | null;
  capacity: Capacity;
  /** The owner's spend caps at this pass (docs/design/autonomy.md Decisions 13 and 15): the dispatcher tells the owner when one stops work. */
  caps: SpendCaps;
  message: string;
  /**
   * Config notes the coordinator should relay (absent when there are none): gate roles that `harnesses.default`
   * moved onto a process harness (agent-runtimes D8). Config validation has no warning channel.
   */
  warnings?: string[];
}

/** Readiness scope from config (mirrors backlog/commands scopeOf, kept local so hooks don't load the CLI module). */
export const scopeOf = (cfg: MinionsConfig): ScopeFilter => ({
  milestone: cfg.intake.scope.milestone, requiredLabels: [...cfg.intake.scope.requiredLabels], allowedPaths: [...cfg.intake.scope.allowedPaths],
});

/**
 * Active tasks = tasks with an active lease ∪ tasks in an in-flight status. A running job task (docs/design/autonomy.md
 * Decision 18.1) is no worker task: dispatch.maxJobs counts it, not execution.maxActiveTasks.
 */
export function capacityOf(config: MinionsConfig, leases: Lease[], tasks: Task[]): Capacity {
  const ids = new Set(leases.map((l) => l.task_id));
  for (const t of tasks) if (IN_FLIGHT.includes(t.status) && !isJobTask(t)) ids.add(t.id);
  const { maxActiveTasks } = config.execution;
  const byRole: Record<string, RoleCapacity> = {};
  for (const role of workerRoleNames(config)) {
    const limit = roleLimit(config, role);
    const max = limit ?? maxActiveTasks;
    const active = leases.filter((l) => baseRoleName(config, l.role) === role).length;
    byRole[role] = { active, max, free: Math.max(0, max - active), limited: limit !== undefined };
  }
  const eng = byRole[ENGINEER_ROLE]!;
  return {
    activeTaskIds: [...ids].sort(), activeEngineers: eng.active, maxActiveTasks, maxEngineers: eng.max,
    freeTaskSlots: Math.max(0, maxActiveTasks - ids.size),
    freeEngineerSlots: eng.free,
    byRole,
  };
}

export interface TaskBrief {
  briefMarker: string;
  leaseId: string;
  role: LeaseRole;
  /** "qa-sweep": a tester checks the base branch head (detached, nothing to commit); "task": a ticket branch. */
  kind: 'task' | 'qa-sweep';
  attempt: number;
  task: {
    id: string; locator: string; title: string; description: string; objective: string;
    acceptanceCriteria: { text: string; done: boolean }[];
    nonGoals: string[]; dependencies: string[]; labels: string[]; parent: string | null; externalLinks: string[];
    /** The task's backlog notes at claim time (oldest first, the most recent ~8 KB); absent when there are none. */
    notes?: string;
  };
  relevantDecisions: string[];
  relevantFiles: string[];
  branch: string;
  worktree: string;
  baseBranch: string;
  baseSha: string;
  expectedHead: string;
  verificationCommands: string[];
  authorizedCommands: string[];
  publication: Record<string, string>;
  policy: { taskStart: string; codeEdit: string; gitCommit: string; sensitivePaths: string[]; architecture: string };
  model: string;
  allowedModels: string[];
  effort: string | null;
  /** The role's agent runtime (docs/design/agent-runtimes.md D8); `claude` = an Agent-tool subagent, as before. */
  harness: HarnessId;
  maxTurns: number;
  configRevision: number;
  priorFindings: { leaseId: string; role: string; status: string; findings: unknown[]; nextAction: string }[];
  /** Engineer and reviewer: how much testing the task's components need (./maturity.ts); absent when the project has none. */
  testMaturity?: string[];
  /** Present when node_modules is linked to the shared copy: how to use it. Absent: the worker installs its own. */
  nodeModules?: string;
  /** Present when the previous stage of this task was wound down by a drain (upgrade): continue from its checkpoint. */
  resume?: DrainResume;
  /** Present when the stage only repairs (producer) a conflict with the base, or re-reviews (gate) that repair of an approved head. */
  merge?: MergeScope;
  /**
   * The lease's own disk-backed, exec-allowed scratch dir (set by claimWithBrief): the worker uses it as TMPDIR
   * for test runs and tools. Removed when the lease ends and on coordinator start; absent = use the inherited TMPDIR.
   */
  scratchDir?: string;
  /** The workflow stage this lease runs (absent for a QA sweep, which ignores workflows). */
  stage?: { workflow: string; position: number; count: number; role: string; model?: string };
  /**
   * Project roles only (D3): what this stage may change, enforced at record time on the stage diff (claim head
   * to result head). `none`: no commits; `{paths}`: only these globs; `any`: unrestricted.
   */
  editScope?: { edits: 'none' | 'any' | { paths: string[] }; commits: boolean };
  /** The result contract of the role's variant (D4: producer, verifier, gate). */
  resultContract: string;
}

/** The merge stage (docs/design/local-auto-integration.md): what the conflict was, and what this worker is limited to. */
export interface MergeScope {
  /** Who found the conflict: the integrator, or the check before the review. */
  source: 'integrator' | 'pre-review';
  /** Absent for `pre-review`: that head was not reviewed yet. */
  approvedHead?: string;
  conflict: string; instruction: string;
}

/** A conflict of a task's head with the base that no later check or integration replaced. */
interface OpenConflict { source: MergeScope['source']; head: string; detail: string | null; since: Lease[] }

/** The checkpoint a drained worker left: its partial result and the head it committed (`wip:` commit). */
export interface DrainResume {
  fromLeaseId: string; role: LeaseRole; reason: 'drain'; headSha: string | null;
  summary: string; remainingWork: unknown[]; nextAction: string; instruction: string;
}

export interface RecordResponse {
  leaseId: string; taskId: string; role: LeaseRole; valid: boolean;
  errors?: string[]; correctionAllowed?: boolean; unvalidated?: boolean;
  from?: TaskStatus; to?: TaskStatus; approved: boolean; replan: boolean; needsSplit: boolean;
  repairCycles?: number; headSha?: string; message: string;
  /** A partial result returned because of a drain (upgrade): not a failed attempt or a repair cycle. */
  drain?: boolean;
  /** Present when the approval queued a local integration. */
  publication?: PublishResponse;
  /** The token total stored for this lease (from --usage, else the result's usage block). */
  usage?: { tokens: number; model: string | null; source: string };
  /** Budget state after this record; `crossed` = a 50/80/100% threshold reached now (report it). */
  budget?: BudgetNotice;
}


const newLeaseId = () => `lease-${randomBytes(6).toString('hex')}`;
const nowIso = () => new Date().toISOString();

export { normalizeCheckCommand };

export class Scheduler {
  readonly db: RuntimeDb;
  readonly backlog: BacklogAdapter;
  readonly config: MinionsConfig;
  readonly layout: WorkspaceLayout;
  private readonly handoff: HandoffPaths | null;
  private readonly approvalPublicKeyFile: string;
  private readonly now: () => Date;
  private readonly runs: RunControl | null;
  private readonly startIntegratorFn: () => void;
  private readonly readMaturity: () => Promise<MaturityReport>;
  private readonly depsLinker: LinkDeps | undefined;
  /** Read once per scheduler: the dispatcher makes one per pass. */
  private maturity?: Promise<MaturityReport | null>;

  constructor(deps: SchedulerDeps) {
    this.startIntegratorFn = deps.startIntegrator ?? (() => { startIntegratorDetached({ log: join(runtimePaths().logs, 'integration', 'integrator.log'), cwd: this.layout.repo }); });
    this.runs = deps.runs ?? null;
    this.db = deps.db; this.backlog = deps.backlog; this.config = deps.config;
    this.layout = deps.layout ?? workspaceLayout();
    this.handoff = deps.handoff ?? null;
    this.approvalPublicKeyFile = deps.approvalPublicKeyFile ?? runtimePaths().approvalPublicKey;
    this.now = deps.now ?? (() => new Date());
    this.readMaturity = deps.maturity ?? (() => maturityReport(this.layout.repo, this.config, this.now(), teamRecord(this.db)));
    this.depsLinker = deps.linkDeps;
    this.billing = deps.billing ?? billingOf();
    this.phase = deps.phase ?? CURRENT_PHASE;
  }

  private readonly phase: PhaseRules;

  private readonly billing: Billing;
  spendContext(): SpendContext { return { db: this.db, billing: this.billing, config: this.config, now: this.now() }; }

  /**
   * Stores the lease's token total: the coordinator's --usage, else the result's usage block. Recorded
   * before the transition so spend is kept even when the record is rejected; the latest figure per lease
   * counts, so re-recording (or a correction) never double-counts.
   *
   * Precedence (task-14.16): a measured figure beats a self-reported one. Measured means any stored source
   * other than `result` (runner = the process harness's own count, record/release = coordinator --usage,
   * manual = `work spend --lease`). The result file is written by the worker and may be hand-edited, so its
   * usage block only fills in when the lease has no measured figure yet; otherwise the stored figure is
   * kept and returned unchanged. An explicit coordinator --usage still always wins and is stored.
   */
  private noteUsage(lease: Lease, raw: unknown, flag: UsageFlag | undefined, source: 'record' | 'release'): RecordResponse['usage'] {
    let tokens = flag?.tokens ?? null;
    let model = flag?.model ?? null;
    let from: 'record' | 'release' | 'result' = source;
    if (raw !== undefined) {
      const v = validateResult(raw);
      if (v.ok && v.result.usage) {
        model ??= v.result.usage.model ?? null;
        if (tokens === null) { tokens = tokensFromResultUsage(v.result.usage); from = 'result'; }
      }
    }
    if (tokens === null) return undefined;
    if (from === 'result') {
      const stored = latestLeaseUsage(this.db, lease.id);
      if (stored && stored.source !== 'result') return stored;
    }
    recordLeaseUsage(this.db, lease.id, { tokens, model, source: from });
    return { tokens, model, source: from };
  }

  private withBudget<T extends object>(r: T, usage: RecordResponse['usage']): T & Pick<RecordResponse, 'usage' | 'budget'> {
    const budget = budgetNotice(this.spendContext()) ?? undefined;
    return { ...r, ...(usage ? { usage } : {}), ...(budget ? { budget } : {}) };
  }

  list(opts: { all?: boolean; taskId?: string } = {}): Lease[] { return this.db.leases(opts); }

  async capacity(): Promise<Capacity> {
    return capacityOf(this.config, this.db.activeLeases(), await this.backlog.listTasks());
  }

  /** Branch for a task: recorded branch, else an earlier lease's branch, else agent/<slug>. */
  branchForTask(task: Task): { slug: string; branch: string } {
    // Only agent/ branches: a QA sweep's tester lease records the base branch, which must never be reused.
    const prior = this.db.leases({ taskId: task.id, all: true }).find((l) => l.branch?.startsWith(BRANCH_PREFIX))?.branch;
    const branch = (task.branch && task.branch.startsWith(BRANCH_PREFIX) ? task.branch : null) ?? prior ?? branchFor(taskSlug(task.id, task.title));
    return { branch, slug: branch.slice(BRANCH_PREFIX.length) };
  }

  /** The workflow a task runs (D5): its assigned name, else the default. A name no longer configured is refused. */
  workflowOf(task: Task): Workflow {
    const wf = resolveWorkflow(this.config, task.workflow);
    if (!wf) {
      throw new MinionsError('PRECONDITION', `Task ${task.id} uses workflow "${task.workflow}", which is not configured (configured: ${workflowNames(this.config).join(', ')}).`,
        `Assign a configured workflow (minions backlog update ${task.id} --expected-version <v> --workflow <name>) or ask the owner to configure it.`);
    }
    return wf;
  }

  /**
   * The task's current stage (D6): the task_stages row when it still matches the configured workflow and
   * the task's status; otherwise (legacy task, status changed outside the stage machine, workflow changed
   * between stages) derived from the status. null = no stage can run from this status.
   */
  stagePlan(task: Task): StagePlan | null {
    const cfg = this.config;
    const wf = this.workflowOf(task);
    const row = this.db.taskStage(task.id);
    if (row && row.workflow === wf.name) {
      const stages = parseStages(row.stages_json);
      if (stages && sameStages(configuredStages(stages), wf.stages) && statusesAt(cfg, stages, row.position).includes(task.status)) {
        return { workflow: wf.name, stages, position: row.position };
      }
    }
    const d = derivePosition(cfg, wf.stages, task.status);
    return d ? { workflow: wf.name, ...d } : null;
  }

  /** Refuses a claim whose role is not the current stage's, or whose status the stage cannot be claimed from. */
  private assertClaimableStage(task: Task, role: LeaseRole, plan: StagePlan | null): void {
    const cfg = this.config;
    const stage = plan?.stages[plan.position];
    if (plan && stage && stage.role === role && claimableStatuses(cfg, plan.stages, plan.position).includes(task.status)) return;
    // Where this role could be claimed from in the workflow (position 0: ready|changes-requested; later: its stage status).
    const stages = plan?.stages ?? this.workflowOf(task).stages;
    const from = new Set<TaskStatus>();
    stages.forEach((s, i) => { if (s.role === role) for (const st of i === 0 ? claimableStatuses(cfg, stages, 0) : [stageStatusOf(cfg, s)]) from.add(st); });
    const allowed = from.size ? [...from] : Object.hasOwn(ROLE_STATUSES, role) ? ROLE_STATUSES[role as BuiltinLeaseRole] : [stageStatusOf(cfg, { role })];
    const current = plan && stage && stage.role !== role
      ? ` The current stage is ${stage.role} (workflow ${plan.workflow}, stage ${plan.position + 1}/${plan.stages.length}).` : '';
    throw new MinionsError('PRECONDITION', `Task ${task.id} is "${task.status}"; a ${role} can only be claimed from ${allowed.join('|')}.${current}`);
  }

  /**
   * D8 `requires`: every capability the role's stage cannot work without must be allowed for the role. A deny
   * refuses the claim (POLICY_DENIED naming the capability): the task stops at this stage until the owner
   * changes the policy. An `ask` refuses it too, with awaiting-human guidance (host-signed approvals for stage
   * capabilities do not exist). Each refusal is recorded as a `stage-refused` event.
   */
  private assertStageRequires(task: Task, def: RoleDef): void {
    for (const cap of def.requires) {
      const effect = can(this.config, cap, { role: def.name });
      if (effect === 'allow') continue;
      this.db.addEvent('stage-refused', task.id, { role: def.name, capability: cap, effect });
      const details = { taskId: task.id, role: def.name, capability: cap, effect, ...(effect === 'ask' ? { awaitingHuman: true } : {}) };
      if (effect === 'deny') {
        throw new MinionsError('POLICY_DENIED', `Task ${task.id}: the ${def.name} stage requires ${cap}, which is denied for role ${def.name} by configuration.`,
          `The task stops at this stage. Do not retry: block the task or ask the owner; only a host-side policy change (capabilities.${cap}, roles.${def.name}.capabilities) lets it run.`, details);
      }
      throw new MinionsError('POLICY_DENIED', `Task ${task.id}: the ${def.name} stage requires ${cap}, which needs human approval ("ask") for role ${def.name}.`,
        `Move the task to awaiting-human (minions backlog update ${task.id} --expected-version <v> --status awaiting-human) and ask the owner to allow ${cap} for role ${def.name} on the host; a stage capability cannot be approved per task.`, details);
    }
  }

  /**
   * D5: a workflow assigned between stages (the stage row names another workflow) resets the position to the
   * first stage of the new workflow without `complete` evidence at the current head; with evidence for every stage, the final gate (else the last stage) runs again.
   * The task's status moves to that stage's when it cannot be claimed from the current one, and the reset is
   * recorded as a `workflow-reset` event. A changed stage list of the same workflow (a config edit) keeps the
   * status-derived position of stagePlan. Without a stage row or a branch head nothing changes.
   */
  private async reconcileWorkflowChange(task: Task): Promise<Task> {
    const r = await this.workflowReset(task);
    if (!r) return task;
    const updated = r.status !== task.status ? await this.backlog.updateTask(task.id, task.version, { status: r.status }) : task;
    this.db.transaction(() => {
      this.db.setTaskStage(task.id, r.workflow.name, r.workflow.stages, r.position);
      this.db.addEvent('workflow-reset', task.id, { from: r.from, to: r.workflow.name, head: r.head, position: r.position, role: r.workflow.stages[r.position]!.role, fromStatus: task.status, status: r.status });
    });
    return updated;
  }

  /** The reset reconcileWorkflowChange would apply (read-only; `work next` previews it): null = no reset. */
  private async workflowReset(task: Task): Promise<{ from: string; workflow: Workflow; head: string; position: number; status: TaskStatus } | null> {
    const cfg = this.config;
    const row = this.db.taskStage(task.id);
    if (!row) return null;
    const wf = this.workflowOf(task);
    if (!wf.stages.length) return null;
    if (row.workflow === wf.name) {
      // A live edit of the same workflow (docs/design/autonomy.md Decision 2) resets like a new workflow only when the
      // stage the task waits for was removed; otherwise the stage list is re-read in place (stagePlan, leaseStage).
      const stored = parseStages(row.stages_json);
      const waiting = stored?.[row.position];
      if (!stored || !waiting || waiting.inserted || sameStages(configuredStages(stored), wf.stages) || wf.stages.some((x) => x.role === waiting.role)) return null;
    }
    if (!(['ready', 'changes-requested', 'implementing', 'testing', 'reviewing'] as TaskStatus[]).includes(task.status)) return null;
    const head = await headOf(this.layout.repo, this.branchForTask(task).branch);
    if (!head) return null;
    const evidence = this.db.evidenceFor(task.id, head, undefined, cfg.configRevision);
    const done = (s: Stage) => evidence.some((e) => e.kind === s.role && e.outcome === 'complete');
    let position = wf.stages.findIndex((s) => !done(s));
    if (position < 0) { const gate = finalGateIndex(cfg, wf.stages); position = gate >= 0 ? gate : wf.stages.length - 1; }
    const status: TaskStatus = claimableStatuses(cfg, wf.stages, position).includes(task.status) ? task.status
      : position === 0 ? 'changes-requested' : stageStatusOf(cfg, wf.stages[position]!);
    return { from: row.workflow, workflow: wf, head, position, status };
  }

  /**
   * The stage a claim of this task would run, without changing anything: the workflow reset of a changed
   * workflow previewed (with the status it would move to), else stagePlan. null plan = no stage can run.
   */
  private async previewStage(task: Task): Promise<{ plan: StagePlan | null; status: TaskStatus; reset: boolean }> {
    const r = await this.workflowReset(task);
    if (r) return { plan: { workflow: r.workflow.name, stages: r.workflow.stages, position: r.position }, status: r.status, reset: true };
    return { plan: this.stagePlan(task), status: task.status, reset: false };
  }

  /**
   * The role a claim without --role runs: the tester for a QA sweep, else the current stage's role (after a
   * previewed workflow reset). PRECONDITION when no stage can run from the task's status.
   */
  async stageRole(taskId: string): Promise<LeaseRole> {
    const task = await this.backlog.getTask(taskId);
    if (isQaSweep(task)) return 'tester';
    const { plan } = await this.previewStage(task);
    const stage = plan?.stages[plan.position];
    if (!plan || !stage) {
      throw new MinionsError('PRECONDITION', `Task ${task.id} is "${task.status}"; no stage of its workflow can be claimed from it.`,
        'Run `minions work next --json` for the runnable stages; re-read the task with `minions backlog show <taskId> --json`.');
    }
    return stage.role;
  }

  /** The stage a lease runs: the row written at claim when it names the lease's role, else the first stage of that role. */
  private leaseStage(task: Task, lease: Lease): StagePlan {
    const row = this.db.taskStage(task.id);
    const stages = row ? parseStages(row.stages_json) : null;
    const wf = resolveWorkflow(this.config, task.workflow) ?? resolveWorkflow(this.config, null)!;
    // A live edit of the same workflow (docs/design/autonomy.md Decision 2: `control set workflows.<name>`) applies
    // from the next stage: the lease's role is placed in the current stage list unless that list no longer has it.
    const edited = !!row && !!stages && row.workflow === wf.name && !sameStages(configuredStages(stages), wf.stages) && wf.stages.some((s) => s.role === lease.role);
    if (row && stages && stages[row.position]?.role === lease.role && !edited) return { workflow: row.workflow, stages, position: row.position };
    return { workflow: wf.name, ...positionForRole(this.config, wf.stages, lease.role) };
  }

  /** Complete evidence for the head from a role with this contract (built-ins: reviewer = gate, tester = verifier). */
  private passedAt(taskId: string, head: string, contract: RoleContract): boolean {
    const cfg = this.config;
    return this.db.evidenceFor(taskId, head, undefined, cfg.configRevision)
      .some((e) => e.outcome === 'complete' && e.kind !== 'check' && workerRole(cfg, e.kind)?.contract === contract);
  }

  /** Whether an ended lease's result was a drain partial (wound down for an upgrade: not a failed attempt). */
  private wasDrained(lease: Lease): boolean {
    return this.db.events(lease.task_id, 'record').some((e) => (e.data as { leaseId?: string; drain?: boolean } | null)?.leaseId === lease.id && (e.data as { drain?: boolean }).drain === true);
  }

  /**
   * D12 "repair after a failed attempt": the role's last recorded attempt on the task failed (an unvalidated
   * result, `blocked` or a non-drain `partial`, or a producer's `needs_changes`), or a producer repairs after
   * an earlier repair did not fix the findings (two or more repair cycles). Released leases do not count.
   */
  private attemptFailed(task: Task, role: string, def: RoleDef): boolean {
    const cfg = this.config;
    const last = this.db.leases({ taskId: task.id, all: true })
      .filter((l) => baseRoleName(cfg, l.role) === role && (l.status === 'completed' || l.status === 'unvalidated')).at(-1);
    if (last) {
      if (last.status === 'unvalidated' || last.result_valid !== 1 || !last.result_json) return true;
      const st = (JSON.parse(last.result_json) as WorkerResult).status;
      if (st === 'blocked' || (st === 'needs_changes' && def.contract === 'producer')) return true;
      if (st === 'partial' && !this.wasDrained(last)) return true;
    }
    return def.contract === 'producer' && task.status === 'changes-requested' && this.db.repairCycles(task.id) >= 2;
  }

  /**
   * The task's open conflict with the base, with the leases recorded since (drained and released ones do not count): the
   * latest check before the review when it found one and no integration was queued after it, else the latest integration
   * when it ended in one. A clean check therefore uncovers the integration conflict its merge stage repaired.
   */
  private openConflict(taskId: string): OpenConflict | null {
    const row = integrationRows(this.db, taskId).at(-1);
    const check = this.db.evidenceOfKind(taskId, CONFLICT_CHECK_EVIDENCE).at(-1);
    let found: Omit<OpenConflict, 'since'>, at: string;
    if (check?.outcome === 'conflict' && !(row && row.queued_at > check.recorded_at)) {
      const d = JSON.parse(check.details_json ?? '{}') as { detail?: string };
      found = { source: 'pre-review', head: check.head_sha, detail: d.detail ?? null };
      at = check.recorded_at;
    } else if (row?.phase === 'conflict' && row.ended_at) {
      found = { source: 'integrator', head: row.head_sha, detail: row.detail };
      at = row.ended_at;
    } else return null;
    const since = this.db.leases({ taskId, all: true })
      .filter((l) => l.started_at >= at && (l.status === 'completed' || l.status === 'unvalidated') && !this.wasDrained(l));
    return { ...found, since };
  }

  /**
   * Whether the task's next producer stage is a merge stage: the integrator or the check before the review reported a
   * conflict and nothing was recorded since. A failed merge attempt, a red verification or a reviewer finding after it is a normal repair again.
   */
  private isMergeStage(task: Task, def: RoleDef): boolean {
    // At the repair limit the coordinator replans and may rewrite the task: that needs a normal attempt.
    return def.contract === 'producer' && task.status === 'changes-requested'
      && this.db.repairCycles(task.id) < this.config.execution.maxRepairCyclesBeforeReplan && this.openConflict(task.id)?.since.length === 0;
  }

  /** The team base a claim starts from (throws CAPACITY while there is none). */
  async teamHead(): Promise<{ branch: string; sha: string }> {
    return claimBase(this.layout.repo, this.config.git.baseBranch, teamRecord(this.db));
  }

  /** The brief's `merge` block: for a merge stage, and for a gate on its result while the approved head's approval still counts. */
  private async mergeScope(task: Task, def: RoleDef, head: string, claimed: { branch: string; sha: string }): Promise<MergeScope | undefined> {
    const open = this.openConflict(task.id);
    if (!open) return undefined;
    const base = claimed.branch;
    // The owner's branch can be behind the team base, so the claim's commit is named.
    const target = claimed.sha;
    const conflict = open.detail ?? '(no detail)';
    if (open.source === 'pre-review') {
      if (!this.isMergeStage(task, def)) return undefined;
      return { source: open.source, conflict, instruction: `The task's work is complete at ${open.head} but not reviewed yet; it conflicts with ${base}, and only the merge is left. Merge the base into the branch (\`git merge ${target}\`, a merge commit, no rebase), resolve the conflicts so that both sides keep their behaviour, run the fast checks and commit. Change nothing else, except what the merge itself breaks. A full review follows.` };
    }
    const approvedHead = open.head;
    const scope = { source: open.source, approvedHead, conflict };
    if (this.isMergeStage(task, def)) {
      return { ...scope, instruction: `The task's work is approved at ${approvedHead}; only the merge is left. Merge ${base} into the branch (\`git merge ${target}\`, a merge commit, no rebase), resolve the conflicts so that both sides keep their behaviour, run the fast checks and commit. Change nothing else, except what the merge itself breaks. In acceptanceEvidence refer to the approved head.` };
    }
    const [first] = open.since;
    if (def.contract !== 'gate' || !first || this.claimData(first)?.merge !== true) return undefined;
    if (open.since.some((l) => l.result_valid !== 1 || (JSON.parse(l.result_json!) as WorkerResult).status !== 'complete')) return undefined;
    if (!this.passedAt(task.id, approvedHead, 'gate') || !(await this.isAncestor(approvedHead, head))) return undefined;
    return { ...scope, instruction: `${approvedHead} was already approved; the branch then only merged ${base} to resolve the conflict. Review only what came after it: list the commits with \`git log --first-parent ${approvedHead}..${head}\`, read each merge commit's resolution with \`git show --remerge-diff <commit>\` and any other commit in full. Check that both sides keep their behaviour and that nothing unrelated changed. Do not review the approved work again.` };
  }

  /**
   * `minions work next` (D12, thin runner): every stage a claim could start now, from the stage machine
   * (stagePlan, with a changed workflow's reset previewed), in dispatch order: tasks already under way first,
   * then priority. Capacity is applied greedily in that order (`runnable` fits together; the rest is
   * `waiting` with the limit). Pauses, a drain and the owner budget move everything to `waiting`. Tasks in a
   * stage status that no stage can be claimed from are `stuck` (recover them). Read-only. `listed`: the backlog's tasks, when the caller listed them already.
   */
  async next(listed?: Task[]): Promise<NextReport> {
    const cfg = this.config;
    // A caller that already listed the backlog (the dispatcher's pass) passes its list.
    const tasks = listed ?? await this.backlog.listTasks();
    const leases = this.db.activeLeases();
    const leased = new Set(leases.map((l) => l.task_id));
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const readyCtx = { leased, scope: scopeOf(cfg), lookup: (id: string) => byId.get(id), completed: dependencyDoneStatuses(cfg) };
    const candidates: NextStage[] = [];
    const stuck: StuckTask[] = [];
    const waiting: WaitingStage[] = [];
    const STAGE_STATUSES: TaskStatus[] = ['ready', 'changes-requested', 'implementing', 'testing', 'reviewing'];
    for (const task of tasks) {
      if (leased.has(task.id) || !STAGE_STATUSES.includes(task.status)) continue;
      // A job task never goes to a worker: the dispatcher runs its command (`work job start` queues it; jobs.ts).
      if (isJobTask(task)) {
        if (task.job === null) stuck.push({ taskId: task.id, status: task.status, reason: 'job task with an invalid job spec in its meta block; fix or cancel it' });
        continue;
      }
      const notReady = task.status === 'ready' ? notReadyReason(task, readyCtx) : null;
      const blockedOn = notReady === 'dependency' ? dependencyBlock(task, readyCtx).blockers : [];
      if (notReady !== null && !blockedOn.length) continue;
      const waitsOnBlocked = (entry: NextStage) => waiting.push({ ...entry, waitingOn: 'dependency-blocked', blockedOn,
        why: `dependency-blocked: ${blockedOn.map((id) => `${id} (${byId.get(id)!.status})`).join(', ')}` });
      if (isQaSweep(task)) {
        // A QA sweep has no stage plan: a tester checks the base branch, claimed from ready only.
        if (task.status !== 'ready') { stuck.push({ taskId: task.id, status: task.status, reason: `QA sweep in "${task.status}" without a lease; a sweep is only claimed from ready` }); continue; }
        const def = workerRole(cfg, TESTER_ROLE)!;
        const m = this.stageSuggestion(def, { roleModel: def.model, contract: def.contract, labels: task.labels, deepVariant: def.deepVariant, harness: def.harness, repairAfterFailure: this.attemptFailed(task, TESTER_ROLE, def) });
        if ('stuck' in m) { stuck.push({ taskId: task.id, status: task.status, reason: m.stuck }); continue; }
        const entry = this.nextEntry(task, def, m, { kind: 'qa-sweep', position: null, count: null, workflow: null },
          `QA sweep of ${cfg.git.baseBranch}: a tester checks the base branch head`);
        if (blockedOn.length) waitsOnBlocked(entry); else candidates.push(entry);
        continue;
      }
      let preview: Awaited<ReturnType<Scheduler['previewStage']>>;
      try { preview = await this.previewStage(task); } catch (e) {
        stuck.push({ taskId: task.id, status: task.status, reason: (e as Error).message });
        continue;
      }
      const { plan, status, reset } = preview;
      const stage = plan?.stages[plan.position];
      if (!plan || !stage || !claimableStatuses(cfg, plan.stages, plan.position).includes(status)) {
        stuck.push({ taskId: task.id, status: task.status, reason: stage
          ? `"${task.status}" without a lease: the current stage (${stage.role}, ${plan!.position + 1}/${plan!.stages.length}) cannot be claimed from it; recover the task (release/restore its status)`
          : `no stage of workflow ${plan?.workflow ?? task.workflow ?? 'default'} runs from "${task.status}"` });
        continue;
      }
      const def = workerRole(cfg, stage.role);
      if (!def) { stuck.push({ taskId: task.id, status: task.status, reason: `stage role ${stage.role} is not registered` }); continue; }
      const merge = this.isMergeStage(task, def);
      const m = this.stageSuggestion(def, {
        stageModel: stage.model, roleModel: def.model, contract: def.contract, labels: task.labels, deepVariant: def.deepVariant, harness: def.harness,
        allHinted: configuredStages(plan.stages).every((x) => x.model !== undefined), repairAfterFailure: !merge && this.attemptFailed(task, def.name, def),
      });
      if ('stuck' in m) { stuck.push({ taskId: task.id, status: task.status, reason: m.stuck }); continue; }
      const at = `stage ${plan.position + 1}/${plan.stages.length} (${stage.role}) of workflow ${plan.workflow}`;
      const why = [
        task.status === 'changes-requested' ? `changes-requested: repair (cycle ${this.db.repairCycles(task.id)}) at ${at}` : `${task.status}: ${at}`,
        merge ? 'merge stage: only a conflict with the base to resolve' : null,
        stage.inserted === 'legacy' ? 'stage added for a legacy status' : null,
        reset ? `workflow changed: the claim resets the position by evidence at the head${status !== task.status ? ` and moves the task to ${status}` : ''}` : null,
      ].filter(Boolean).join('; ');
      const entry = this.nextEntry(task, def, m, { kind: 'task', position: plan.position, count: plan.stages.length, workflow: plan.workflow }, why);
      if (blockedOn.length) { waitsOnBlocked(entry); continue; }
      const refused = def.requires.find((cap) => can(cfg, cap, { role: def.name }) !== 'allow');
      if (refused) {
        const effect = can(cfg, refused, { role: def.name });
        waiting.push({ ...entry, waitingOn: 'requires', why: `the ${def.name} stage requires ${refused}, which is ${effect === 'deny' ? 'denied' : 'ask (needs the owner)'} for role ${def.name}` });
        continue;
      }
      candidates.push(entry);
    }
    const started = (t: NextStage) => (t.status === 'ready' ? 1 : 0);
    const ordered = sortByPriority(candidates.map((c) => ({ ...c, id: c.taskId }))).sort((a, b) => started(a) - started(b)).map(({ id: _id, ...c }) => c);
    const cap = capacityOf(cfg, leases, tasks);
    let startsBlocked: NextReport['startsBlocked'] = null;
    try { this.assertStartsAllowed(); } catch (e) {
      const err = e as MinionsError;
      startsBlocked = { code: err.code, message: err.message, ...(err.hint ? { hint: err.hint } : {}) };
    }
    if (!startsBlocked) {
      const ex = exclusiveJobBlock(this.db, tasks, cfg, this.now());
      if (ex) startsBlocked = { ...ex, hint: 'Running workers finish; new stages start once the exclusive job ended (`minions work job status`).' };
    }
    const runnable: NextStage[] = [];
    const active = new Set(cap.activeTaskIds);
    const roleActive = new Map(Object.entries(cap.byRole).map(([r, c]) => [r, c.active]));
    let processProducers = this.processProducerLeases(leases);
    // Small-task lane (task-97): engineer stages of non-small tasks (running ones included) are capped at
    // maxEngineers-1 while an engineer stage of a `small` task is runnable; no small one = no change.
    const isEngineer = (role: string) => baseRoleName(cfg, role) === ENGINEER_ROLE;
    const smallTask = (id: string) => { const t = byId.get(id); return t ? isSmall(t) : false; };
    const engMax = cap.byRole[ENGINEER_ROLE]?.max ?? 0;
    const smallReady = ordered.filter((c) => isEngineer(c.role) && smallTask(c.taskId)).map((c) => c.taskId);
    const laneCap = engMax >= 2 && smallReady.length ? engMax - 1 : null;
    let bigEngineers = leases.filter((l) => isEngineer(l.role) && !smallTask(l.task_id)).length;
    const caps = spendCaps(this.spendContext());
    for (const c of ordered) {
      if (startsBlocked) { waiting.push({ ...c, waitingOn: 'starts', why: startsBlocked.message }); continue; }
      if (caps.task.blocked.includes(c.taskId)) { waiting.push({ ...c, waitingOn: 'budget', why: `per-task spend cap reached (${taskCapText(caps, c.taskId)})` }); continue; }
      if (!active.has(c.taskId) && active.size >= cfg.execution.maxActiveTasks) {
        waiting.push({ ...c, waitingOn: 'capacity', why: `active task limit (${active.size}/${cfg.execution.maxActiveTasks})` }); continue;
      }
      const slots = Object.hasOwn(cap.byRole, c.role) ? cap.byRole[c.role]! : undefined;
      const used = roleActive.get(c.role) ?? 0;
      if (slots?.limited && used >= slots.max) { waiting.push({ ...c, waitingOn: 'role-capacity', why: `${c.role} limit (${used}/${slots.max})` }); continue; }
      const bigEngineer = laneCap !== null && isEngineer(c.role) && !smallTask(c.taskId);
      // Hold only while a small task could take the slot under the task limit (it already holds a task slot,
      // or one is free); otherwise the engineer slot would sit idle, so the big stage runs.
      const smallCanStart = () => smallReady.some((id) => active.has(id)) || active.size < cfg.execution.maxActiveTasks;
      if (bigEngineer && bigEngineers >= laneCap && smallCanStart()) {
        waiting.push({ ...c, waitingOn: 'small-task-slot', why: `last engineer slot kept for small task(s) ${smallReady.join(', ')} (non-small engineers ${bigEngineers}/${laneCap})` }); continue;
      }
      const processProducer = this.isProcessProducer(c.role, c.harness);
      const producerCap = this.phase.processProducerCap;
      if (processProducer && producerCap !== null && processProducers >= producerCap) {
        waiting.push({ ...c, waitingOn: 'harness-capacity', why: `process-harness producer cap (${processProducers}/${producerCap}, ${this.phase.summary})` }); continue;
      }
      if (processProducer) processProducers++;
      if (bigEngineer) bigEngineers++;
      active.add(c.taskId);
      roleActive.set(c.role, used + 1);
      runnable.push(c);
    }
    const message = runnable.length
      ? `${runnable.length} runnable stage(s): ${runnable.slice(0, 5).map((r) => `${r.taskId} ${r.role}`).join(', ')}${runnable.length > 5 ? ', …' : ''}`
      : startsBlocked ? `Nothing runnable: ${startsBlocked.message}`
        : waiting.length ? `Nothing runnable: ${waiting.length} stage(s) waiting (${[...new Set(waiting.map((w) => w.waitingOn))].join(', ')}).`
          : 'Nothing runnable: no ready task and no task waiting for its next stage.';
    const warnings = defaultMovedGates(cfg, this.phase).map(({ role, harness }) =>
      `harnesses.default moves the gate role ${role} onto ${HARNESSES[harness].label} (harness ${harness}); set roles.${role}.harness to claude on the host to keep it on Claude Code, or to ${harness} to make it explicit`);
    const stall = leases.length || runnable.length || startsBlocked ? null : dependencyStall(tasks, readyCtx);
    return { runnable, waiting, stuck, stall, startsBlocked, capacity: cap, caps, message, ...(warnings.length ? { warnings } : {}) };
  }

  private nextEntry(task: Task, def: RoleDef, m: ModelSuggestion, at: Pick<NextStage, 'kind' | 'position' | 'count' | 'workflow'>, reason: string): NextStage {
    const launch = launchFor(this.config, def, m);
    return {
      taskId: task.id, title: task.title, status: task.status, priority: task.priority, ...at,
      // agentType names the Claude agent definition; a process-harness role has none to spawn (launch.kind "run").
      role: def.name, agentType: launch.kind === 'agent' ? launch.agentType : `minions:${def.name}`,
      suggestedModel: m.model, agentModel: m.agentModel, modelRule: m.rule, harness: def.harness, launch,
      reason: `${reason}; model: ${m.rule}${m.deep ? ', deep variant' : ''}`,
    };
  }

  /**
   * The model suggestion of one `work next` entry, or why the entry is stuck: a role on a process harness without
   * its `harnesses.<id>` block (a config that skipped validateConfig) must not fail the whole listing.
   */
  private stageSuggestion(def: RoleDef, x: Parameters<typeof suggestModel>[1]): ModelSuggestion | { stuck: string } {
    if (isProcessHarness(def.harness) && !harnessModels(this.config, def.harness)) {
      return { stuck: `role ${def.name} runs on harness ${def.harness}, which has no harnesses.${def.harness} block (add it with its models on the host, or set roles.${def.name}.harness to claude)` };
    }
    try { return suggestModel(this.config, x); } catch (e) {
      if (e instanceof MinionsError) return { stuck: `role ${def.name}: ${e.message}` };
      throw e;
    }
  }

  /**
   * Whether a stage of `role` on `harness` is a producer on a process harness (counted by the phase cap,
   * agent-runtimes D9). A role no longer in the config counts as a producer: the cap errs on the safe side.
   */
  private isProcessProducer(role: string, harness: HarnessId): boolean {
    if (!isProcessHarness(harness)) return false;
    return (workerRole(this.config, role)?.contract ?? 'producer') === 'producer';
  }

  /**
   * Active process-harness producer leases, by the harness each lease recorded at claim: a later config change does
   * not move a running lease in or out of the cap. Leases from before schema 7 have none and count as claude.
   */
  private processProducerLeases(leases: Lease[]): number {
    return leases.filter((l) => this.isProcessProducer(l.role, leaseHarness(l))).length;
  }

  /**
   * Phase rules at claim (agent-runtimes D9): the role's process harness must be allowed for it (validateConfig
   * refuses such a config too; this guards a config that skipped it), and the squad-wide cap on active
   * process-harness producer leases holds. Runs inside the claim transaction.
   */
  private assertHarnessAllowed(def: RoleDef, active: Lease[]): void {
    if (!isProcessHarness(def.harness)) return;
    if (!phaseAllows(def.harness, def, this.phase)) {
      throw new MinionsError('POLICY_DENIED', `Role ${def.name} cannot run on harness ${def.harness}: ${this.phase.summary}.`, `Set roles.${def.name}.harness to claude on the host.`);
    }
    const cap = this.phase.processProducerCap;
    if (def.contract !== 'producer' || cap === null) return;
    const n = this.processProducerLeases(active);
    if (n >= cap) {
      throw new MinionsError('CAPACITY', `Process-harness producer cap reached (${n}/${cap}; ${this.phase.summary}).`, 'Wait for the running process-harness producer to finish.', { active: n, max: cap });
    }
  }

  /** Refuses new starts while paused, draining or over the owner budget (claim; `work next` reports the same). */
  private assertStartsAllowed(taskId?: string): void {
    if (this.db.paused().starts) {
      const drain = this.db.drain();
      if (drain) {
        throw new MinionsError('POLICY_DENIED', `Starts are paused for a drain (${drain.reason}, since ${drain.requestedAt}).`,
          'Start nothing while draining: record the partial results of running workers; work resumes after the drain (the upgrade resumes starts and recovery re-dispatches).');
      }
      throw new MinionsError('POLICY_DENIED', 'Starts are paused (paused_starts).', 'Run `minions resume` to allow new work.');
    }
    const limit = usageLimitPause(this.db, this.now());
    if (limit) throw new MinionsError('POLICY_DENIED', `Starts wait: ${usageLimitText(limit, this.now())}.`, 'New stages start by themselves then.');
    // Owner budget used up: refuse new claims (running leases continue and are recorded as usual).
    assertBudgetAllowsStart(this.spendContext(), taskId);
  }

  /**
   * Claims the task's current stage. Without `role` the stage machine picks it (stageRole); with it, the role
   * must be the current stage's (checked below, as before).
   */
  async claim(taskId: string, role?: LeaseRole, opts: { holder?: string } = {}): Promise<TaskBrief> {
    const cfg = this.config;
    if (role !== undefined) {
      // Built-ins and project roles from the registry (exact names; `-deep` is an agent type, not a role).
      const known = typeof role === 'string' ? exactWorkerRole(cfg, role) : undefined;
      if (!known) throw new MinionsError('INVALID_CONFIG', `Unknown role "${String(role).slice(0, 40)}" (${workerRoleNames(cfg).join('|')}).`);
    }
    // A coordinator session (MINIONS_SESSION, phase 6; a malformed value is refused here) claims only its own
    // task's stages; the router and the general session never claim (decisions 3 and 4).
    const scope = sessionScope();
    if (scope && scope.kind !== 'task') throw new MinionsError('POLICY_DENIED', `The ${scope.key} session never claims stages.`, 'Task stages are claimed by their task session (`task:<id>`).');
    this.assertStartsAllowed(taskId);
    role ??= await this.stageRole(taskId);
    const def = exactWorkerRole(cfg, role);
    if (!def) throw new MinionsError('INVALID_CONFIG', `Unknown role "${String(role).slice(0, 40)}" (${workerRoleNames(cfg).join('|')}).`);
    const startEffect = can(cfg, 'task.start', { role });
    if (startEffect === 'deny') throw new MinionsError('POLICY_DENIED', `task.start is denied for role ${role} by configuration.`);

    const current = await this.backlog.getTask(taskId);
    if (isJobTask(current)) {
      throw new MinionsError('PRECONDITION', `Task ${current.id} is a job task: the runtime runs its command, no worker claims it.`, `Queue it with \`minions work job start ${current.id}\`.`);
    }
    const exclusive = activeJobs(this.db).length ? exclusiveJobBlock(this.db, await this.backlog.listTasks(), cfg, this.now()) : null;
    if (exclusive) throw new MinionsError('POLICY_DENIED', `Starts wait for an exclusive job: ${exclusive.message}.`, 'Claim again once it ended (`minions work job status`).', { code: exclusive.code });
    if (scope && current.id !== scope.taskId) {
      throw new MinionsError('POLICY_DENIED', `Session ${scope.key} cannot claim ${current.id}: a task session claims only its own task's stages.`, `Claim ${scope.taskId} only; other tasks have their own sessions.`);
    }
    // An active lease is a CONFLICT regardless of status (the claim itself moved the status on);
    // re-checked inside the transaction below.
    const held = this.db.activeLeases().find((l) => l.task_id === current.id);
    if (held) {
      throw new MinionsError('CONFLICT', `Task ${current.id} already has an active ${held.role} lease (${held.id}).`,
        'One active stage per task: wait for it, record its result, or release it.', { leaseId: held.id, role: held.role });
    }
    await this.assertNoOpenRun(current.id);
    const sweep = isQaSweep(current);
    // A workflow assigned between stages resets the position by evidence at the head (D5); may update the status.
    const task = sweep ? current : await this.reconcileWorkflowChange(current);
    if (sweep && role !== 'tester') {
      throw new MinionsError('PRECONDITION', `Task ${task.id} is a QA sweep (label ${QA_SWEEP_LABEL}); only a tester runs it.`, `Claim it with --role tester.`);
    }
    // The stage machine (D6): the role must be the current stage's, claimable from the task's status. A QA sweep ignores workflows.
    const plan = sweep ? null : this.stagePlan(task);
    if (sweep && task.status !== 'ready') {
      throw new MinionsError('PRECONDITION', `Task ${task.id} is "${task.status}"; a QA sweep can only be claimed from ready.`);
    }
    if (!sweep) this.assertClaimableStage(task, role, plan);
    // D8 `requires`: capabilities the stage cannot work without (deny refuses; ask needs the owner).
    this.assertStageRequires(task, def);
    // One backlog listing per claim (task-24.2): dependency status and capacity both come from it.
    let snapshot: Task[] | undefined;
    const listing = async () => (snapshot ??= await this.backlog.listTasks());
    if ((sweep || plan?.position === 0) && task.status === 'ready') {
      if (!task.authorized) throw new MinionsError('POLICY_DENIED', `Task ${task.id} is not authorized to start.`, 'Label it minions:authorized or enable intake.startReady.');
      const byId = task.dependencies.length ? new Map((await listing()).map((t) => [t.id, t])) : new Map<string, Task>();
      for (const dep of task.dependencies) {
        let d: Task;
        // Not in the listing (e.g. archived or an id spelled differently): view it, as before.
        try { d = byId.get(dep) ?? await this.backlog.getTask(dep); } catch (e) {
          throw new MinionsError('PRECONDITION', `Task ${task.id}: dependency ${dep} cannot be read (${(e as Error).message}).`);
        }
        // Local integration on: only `done` (on the base) satisfies a dependency (config/delivery.ts dependencyDoneStatuses).
        if (!dependencyDoneStatuses(cfg).has(d.status)) throw new MinionsError('PRECONDITION', `Task ${task.id} depends on ${dep}, which is "${d.status}".`);
      }
    }
    const allTasks = await listing();
    const team = await this.teamHead();
    // A QA sweep's lease is on the base branch itself; its worktree is detached at the base head.
    const sweepBase = sweep ? team : null;
    const { branch, slug } = sweepBase ? { branch: cfg.git.baseBranch, slug: `qa-${taskSlug(task.id, task.title)}` } : this.branchForTask(task);
    const leaseId = newLeaseId();
    const mergeStage = !!plan && this.isMergeStage(task, def);
    // In a coordinator session (MINIONS_SESSION, phase 6) the lease belongs to the session: its key is the holder.
    const holder = opts.holder ?? scope?.key ?? `pid:${process.pid}`;

    const attempt = this.db.transaction(() => {
      const active = this.db.activeLeases();
      const mine = active.find((l) => l.task_id === task.id);
      if (mine) {
        throw new MinionsError('CONFLICT', `Task ${task.id} already has an active ${mine.role} lease (${mine.id}).`,
          'One active stage per task: wait for it, record its result, or release it.', { leaseId: mine.id, role: mine.role });
      }
      const cap = capacityOf(cfg, active, allTasks);
      if (!cap.activeTaskIds.includes(task.id) && cap.activeTaskIds.length >= cfg.execution.maxActiveTasks) {
        throw new MinionsError('CAPACITY', `Active task limit reached (${cap.activeTaskIds.length}/${cfg.execution.maxActiveTasks}: ${cap.activeTaskIds.join(', ')}).`,
          'Finish, block, or release an active task first.', cap);
      }
      const slots = Object.hasOwn(cap.byRole, role) ? cap.byRole[role] : undefined;
      if (slots?.limited && slots.active >= slots.max) {
        const label = role === ENGINEER_ROLE ? 'Engineer' : `Role ${role}`;
        throw new MinionsError('CAPACITY', `${label} limit reached (${slots.active}/${slots.max}).`, `Wait for a${role === ENGINEER_ROLE ? 'n' : ''} ${role} to finish.`, cap);
      }
      this.assertHarnessAllowed(def, active);
      // A lease the usage limit ended is no attempt: the retry keeps its number.
      const n = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM leases WHERE task_id = ? AND role = ? AND NOT (status = 'released' AND id IN (
        SELECT json_extract(data_json, '$.leaseId') FROM events WHERE kind = ? AND task_id = ? AND json_extract(data_json, '$.source') = 'worker'))`,
      task.id, role, USAGE_LIMIT_EVENT, task.id)!.n + 1;
      this.db.exec(`INSERT INTO leases (id, task_id, role, attempt, holder, branch, config_revision, started_at, status, harness)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`, leaseId, task.id, role, n, holder, branch, cfg.configRevision, nowIso(), def.harness);
      this.db.addEvent('claim', task.id, { leaseId, role, attempt: n, fromStatus: task.status, holder, ...(sweep ? { kind: 'qa-sweep' } : {}), ...(mergeStage ? { merge: true } : {}) });
      if (plan) this.db.setTaskStage(task.id, plan.workflow, plan.stages, plan.position);
      return n;
    });

    let worktree: string, baseBranch: string, baseSha: string, head: string;
    let merge: MergeScope | undefined;
    try {
      if (sweepBase) {
        baseBranch = sweepBase.branch; baseSha = head = sweepBase.sha;
        worktree = (await ensureReviewWorktree(this.layout, slug, head)).worktree;
        this.db.exec('UPDATE leases SET worktree = ?, base_sha = ?, head_sha = ? WHERE id = ?', worktree, baseSha, head, leaseId);
        return this.buildBrief(this.db.lease(leaseId)!, task, { attempt, branch, worktree, baseBranch, baseSha, head, startEffect, sweep, linked: await this.linkDeps(def, worktree, head) });
      }
      // Only a producer may start the branch; verifiers and gates work on what an earlier stage produced.
      if (def.contract !== 'producer' && !(await headOf(this.layout.repo, branch))) {
        const what = def.contract === 'verifier' ? 'test' : def.contract === 'gate' ? 'review' : `run the ${role} stage on`;
        throw new MinionsError('PRECONDITION', `Task ${task.id} has no branch ${branch} to ${what}.`, `Run the ${plan?.stages[0]?.role ?? ENGINEER_ROLE} stage first.`);
      }
      // Worktree kind from the role (D4): review = detached at the exact head (read-only); branch = the task branch.
      if (def.worktree === 'review') {
        baseBranch = team.branch; baseSha = team.sha; head = (await headOf(this.layout.repo, branch))!;
        worktree = (await ensureReviewWorktree(this.layout, slug, head)).worktree;
      } else {
        const wt = await ensureBranchWorktree(this.layout, slug, team);
        baseBranch = wt.baseBranch; baseSha = wt.baseSha; head = wt.head; worktree = wt.worktree;
      }
      this.db.exec('UPDATE leases SET worktree = ?, base_sha = ?, head_sha = ? WHERE id = ?', worktree, baseSha, head, leaseId);
      if (plan) merge = await this.mergeScope(task, def, head, { branch: baseBranch, sha: baseSha });
      // The task sits in the stage's status while it runs (D6): an engineer claimed from ready/changes-requested
      // goes to implementing, as before; a stage claimed from its own status leaves it unchanged.
      const running = plan ? stageStatusOf(cfg, plan.stages[plan.position]!) : def.stageStatus;
      const statusPatch = task.status !== running ? { status: running } : {};
      if (Object.keys(statusPatch).length || task.branch !== branch) {
        const fresh = await this.backlog.getTask(task.id);
        await this.backlog.updateTask(task.id, fresh.version, { ...statusPatch, branch });
      }
    } catch (e) {
      this.endLease(leaseId, 'released', { reason: `claim failed: ${(e as Error).message}` });
      await this.cleanupLeaseFiles(leaseId);
      throw e;
    }

    const testMaturity = role === ENGINEER_ROLE || role === REVIEWER_ROLE ? await this.testMaturity(task) : undefined;
    return this.buildBrief(this.db.lease(leaseId)!, task, { attempt, branch, worktree, baseBranch, baseSha, head, startEffect, plan, testMaturity, merge, linked: await this.linkDeps(def, worktree, head) });
  }

  /** A process harness has a sandbox of its own, which knows nothing of the shared copies. */
  private async linkDeps(def: RoleDef, worktree: string, head: string): Promise<boolean> {
    return !isProcessHarness(def.harness) && !!await this.depsLinker?.(worktree, head, this.config);
  }

  /** The brief's test-maturity block. A table that cannot be read leaves it out: it never fails a claim. */
  private async testMaturity(task: Task): Promise<string[] | undefined> {
    const report = await (this.maturity ??= this.readMaturity().catch(() => null));
    return report ? briefMaturity(report, this.config, [task.title, task.description, ...task.acceptanceCriteria.map((c) => c.text)].join('\n')) : undefined;
  }

  private buildBrief(lease: Lease, task: Task, x: { attempt: number; branch: string; worktree: string; baseBranch: string; baseSha: string; head: string; startEffect: string; sweep?: boolean; plan?: StagePlan | null; testMaturity?: string[] | undefined; merge?: MergeScope | undefined; linked?: boolean }): TaskBrief {
    const cfg = this.config;
    const role = lease.role;
    const def = workerRole(cfg, role);
    if (!def) throw new MinionsError('INVALID_CONFIG', `Lease ${lease.id} has role "${role}", which is not a registered worker role.`);
    const stage = x.plan ? x.plan.stages[x.plan.position] : undefined;
    const priorFindings: TaskBrief['priorFindings'] = this.db.leases({ taskId: task.id, all: true })
      .filter((l) => l.id !== lease.id && l.result_valid === 1 && l.result_json)
      .slice(-3)
      .map((l) => {
        const r = JSON.parse(l.result_json!) as WorkerResult;
        return { leaseId: l.id, role: l.role, status: r.status, findings: r.findings, nextAction: r.nextAction };
      });
    // The owner's branch can be behind the team base, so the claim's commit is named.
    const target = `${x.baseBranch} (\`git merge ${x.baseSha}\`)`;
    const integ = this.integratorFinding(task.id, target);
    if (integ) priorFindings.push(integ);
    const conflict = this.preReviewFinding(task.id, target);
    if (conflict) priorFindings.push(conflict);
    const verify = this.verifyFinding(task.id);
    if (verify) priorFindings.push(verify);
    const resume = this.drainResume(task.id, lease, x.branch);
    return {
      briefMarker: `minions-lease: ${lease.id}`,
      leaseId: lease.id,
      role,
      kind: x.sweep ? 'qa-sweep' : 'task',
      attempt: x.attempt,
      task: {
        id: task.id, locator: task.locator, title: task.title, description: task.description, objective: task.description,
        acceptanceCriteria: task.acceptanceCriteria, nonGoals: [], dependencies: task.dependencies,
        labels: task.labels, parent: task.parent, externalLinks: task.externalLinks,
        ...(task.notes ? { notes: task.notes } : {}),
      },
      relevantDecisions: [],
      relevantFiles: [],
      branch: x.branch,
      worktree: x.worktree,
      baseBranch: x.baseBranch,
      baseSha: x.baseSha,
      expectedHead: x.head,
      verificationCommands: [...cfg.verification.commands],
      authorizedCommands: ['git', ...cfg.verification.commands],
      publication: {
        'git.commit': def.worktree === 'review' || !def.commits || x.sweep ? 'deny' : can(cfg, 'git.commit', { role }),
      },
      policy: {
        taskStart: x.startEffect, codeEdit: can(cfg, 'code.edit', { role }), gitCommit: can(cfg, 'git.commit', { role }),
        sensitivePaths: [...cfg.sensitivePaths], architecture: cfg.architecture,
      },
      harness: def.harness,
      ...this.briefModel(def, stage),
      maxTurns: cfg.execution.attemptMaxTurns,
      configRevision: cfg.configRevision,
      priorFindings,
      ...(x.testMaturity ? { testMaturity: x.testMaturity } : {}),
      ...(x.linked ? { nodeModules: LINKED_DEPS_NOTE } : {}),
      ...(resume ? { resume } : {}),
      ...(x.merge ? { merge: x.merge } : {}),
      ...(x.plan && stage ? { stage: { workflow: x.plan.workflow, position: x.plan.position, count: x.plan.stages.length, role: stage.role, ...(stage.model ? { model: stage.model } : {}) } } : {}),
      ...(def.builtin ? {} : { editScope: { edits: typeof def.edits === 'string' ? def.edits : { paths: [...def.edits.paths] }, commits: def.commits } }),
      // A QA sweep checks the base head and commits nothing: the verifier contract without commits.
      resultContract: resultContractText(def.contract, { commits: def.commits && !x.sweep }),
    };
  }

  /**
   * Brief model fields. Claude (unchanged): a stage model hint (D5; in models.allowed by config validation) replaces
   * models.default, effort is in the agent definition. A process harness (agent-runtimes D8): stage hint > role model >
   * harnesses.<id>.models.default (always the default with selection "fixed"), its allowed list, and the base effort
   * mapped onto the harness's scale (the `-deep` choice is the launch entry's).
   */
  private briefModel(def: RoleDef, stage: Stage | undefined): Pick<TaskBrief, 'model' | 'allowedModels' | 'effort'> {
    const cfg = this.config;
    const hm = isProcessHarness(def.harness) ? harnessModels(cfg, def.harness) : undefined;
    if (!hm) return { model: stage?.model ?? cfg.models.default, allowedModels: [...cfg.models.allowed], effort: null };
    const model = cfg.models.selection === 'fixed' ? hm.default : stage?.model ?? def.model ?? hm.default;
    return { model, allowedModels: [...hm.allowed], effort: harnessRoleEffort(cfg, def, false).native };
  }

  /** The last ended lease of the task, when it was a drain partial of the same role: what to continue from. */
  private drainResume(taskId: string, lease: Lease, branch: string): DrainResume | undefined {
    const last = this.db.leases({ taskId, all: true }).filter((l) => l.id !== lease.id && l.status !== 'active').at(-1);
    if (!last || last.role !== lease.role || last.result_valid !== 1 || !last.result_json) return undefined;
    if (!this.wasDrained(last)) return undefined;
    const r = JSON.parse(last.result_json) as WorkerResult;
    const at = last.head_sha ? ` at ${last.head_sha}` : '';
    const def = workerRole(this.config, lease.role);
    const instruction = def?.contract === 'gate'
      ? `The previous review was interrupted by a drain (upgrade). Review ${branch}${at} again from the start; the remaining work lists what was not reviewed yet.`
      : def?.commits === false
        ? `The previous ${lease.role} was interrupted by a drain (upgrade) at ${branch}${at}. Start again from that head (your role does not commit); the remaining work lists what was not done yet.`
        : `The previous ${lease.role} was interrupted by a drain (upgrade) and checkpointed on ${branch}${at} (\`wip:\` commit). Continue from that commit: keep the committed work, do the remaining work, and add normal commits on top (never rewrite or discard the wip: commit).`;
    return { fromLeaseId: last.id, role: last.role, reason: 'drain', headSha: last.head_sha, summary: r.summary, remainingWork: r.findings, nextAction: r.nextAction, instruction };
  }

  private endLease(id: string, status: Lease['status'], data: Record<string, unknown>, result?: { json: string; valid: number }): void {
    this.db.transaction(() => {
      const l = this.db.lease(id);
      if (result) this.db.exec('UPDATE leases SET status = ?, ended_at = ?, result_json = ?, result_valid = ? WHERE id = ?', status, nowIso(), result.json, result.valid, id);
      else this.db.exec('UPDATE leases SET status = ?, ended_at = ? WHERE id = ?', status, nowIso(), id);
      this.db.addEvent(status === 'released' ? 'release' : 'record', l?.task_id ?? null, { leaseId: id, status, ...data });
    });
  }

  private async isAncestor(from: string, to: string): Promise<boolean> {
    // Gate read (task-71): replace objects or grafts cannot make a rewritten head look like a descendant.
    return (await gateGit(this.layout.repo, ['merge-base', '--is-ancestor', from, to], true)).code === 0;
  }

  private preClaimStatus(lease: Lease): TaskStatus | undefined {
    return this.claimData(lease)?.fromStatus;
  }

  /** What the lease's claim event recorded. */
  private claimData(lease: Lease): { fromStatus?: TaskStatus; merge?: boolean } | undefined {
    const ev = this.db.events(lease.task_id, 'claim').find((e) => (e.data as { leaseId?: string })?.leaseId === lease.id);
    return ev?.data as { fromStatus?: TaskStatus; merge?: boolean } | undefined;
  }

  /** Whether the lease is a QA sweep (a tester claimed against the base branch). */
  isSweepLease(lease: Lease): boolean {
    if (lease.role !== 'tester') return false;
    const ev = this.db.events(lease.task_id, 'claim').find((e) => (e.data as { leaseId?: string })?.leaseId === lease.id);
    return (ev?.data as { kind?: string } | undefined)?.kind === 'qa-sweep';
  }

  /** Paths changed between two commits (the stage diff of an edit-scope check); null when it cannot be computed. A gate read (gateGit, task-71). */
  private async diffPaths(from: string, to: string): Promise<string[] | null> {
    try {
      const d = await gateGit(this.layout.repo, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', '-z', from, to], true);
      return d.code === 0 ? d.stdout.split('\0').filter(Boolean) : null;
    } catch { return null; }
  }

  /**
   * Edit scope (D3), enforced at record time: a role that does not commit must leave the head where the claim
   * found it; a role with `edits.paths` may only change paths matching them in the stage diff (lease head at
   * claim → result head). Renames count as a delete plus an add, so moving a file out of scope is caught.
   * An uncomputable diff is a violation (fail closed). Built-ins: the engineer/tester edit anything; the
   * reviewer's pinned head is checked by the gate rule already.
   */
  private async editScopeErrors(lease: Lease, def: RoleDef, head: string): Promise<string[]> {
    const from = lease.head_sha;
    if (!from || from === head) return [];
    if (!def.commits || def.edits === 'none') {
      return def.contract === 'gate' ? [] : [`edits: role ${def.name} does not commit, but ${lease.branch} moved from ${from} to ${head} during the stage`];
    }
    if (def.edits === 'any') return [];
    const scope = def.edits.paths;
    const changed = await this.diffPaths(from, head);
    if (changed === null) return [`edits: the stage diff ${from}..${head} cannot be computed, so role ${def.name}'s edit scope (${scope.join(', ')}) cannot be verified`];
    const outside = changed.filter((p) => !matchesAny(p, scope));
    if (!outside.length) return [];
    return [`edits: role ${def.name} may only change ${scope.join(', ')}; the stage changed ${outside.slice(0, 10).join(', ')}${outside.length > 10 ? `, … (${outside.length} paths)` : ''} outside that scope. Move those changes out of the branch history of this stage (new commits only; the next stage or an engineer handles them)`];
  }

  /**
   * Puts a task back to its pre-claim status when its claim moved the status (worktree kept): a producer
   * (the engineer: implementing → ready / changes-requested, as before), or a stage claimed from another
   * status than its own (a repair target). Returns the task's status after it, or undefined when the claim
   * left the status alone.
   */
  private async restorePreClaim(lease: Lease): Promise<TaskStatus | undefined> {
    const def = workerRole(this.config, lease.role);
    if (!def) return undefined;
    const pre = this.preClaimStatus(lease);
    if (def.contract !== 'producer' && (!pre || pre === def.stageStatus)) return undefined;
    const from = pre ?? 'ready';
    const t = await this.backlog.getTask(lease.task_id);
    if (t.status !== def.stageStatus) return t.status;
    if (from === t.status) return from;
    await this.backlog.updateTask(t.id, t.version, { status: from });
    return from;
  }

  /**
   * Removes the hand-off files (brief, submitted and rejected result) of an ended lease. Best-effort: a failed
   * delete is logged as a `handoff-cleanup-error` event and never fails the transition.
   */
  private async cleanupLeaseFiles(leaseId: string): Promise<void> {
    // A run that is not done keeps its scratch dir (the clone recovery still checkpoints); a done one is removed.
    let keepScratch = false;
    if (this.runs) {
      keepScratch = await hasOpenRun(this.runs.state, leaseId);
      if (!keepScratch) await removeRunRecord(this.runs.state, leaseId).catch(() => undefined);
    }
    if (!this.handoff) return;
    let errors: string[];
    try { errors = await removeLeaseFiles(this.handoff, leaseId, { keepScratch }); } catch (e) { errors = [(e as Error).message]; }
    if (errors.length) {
      try { this.db.addEvent('handoff-cleanup-error', this.db.lease(leaseId)?.task_id ?? null, { leaseId, errors }); } catch { /* logging only */ }
    }
  }

  /** Returns the active lease; for an ended lease, removes any leftover hand-off files and throws CONFLICT. */
  async requireActive(leaseId: string): Promise<Lease> {
    const lease = this.db.lease(leaseId);
    if (!lease) throw new MinionsError('NOT_FOUND', `Lease ${leaseId} does not exist.`);
    if (lease.status !== 'active') {
      await this.cleanupLeaseFiles(leaseId);
      throw new MinionsError('CONFLICT', `Lease ${leaseId} already ended (${lease.status}).`);
    }
    return lease;
  }

  /**
   * D3b re-claim gate: a task is refused while any of its leases has a run record that is not `done` (its
   * post-exit checks must finish first), so a re-dispatched task never gets a second writer.
   */
  private async assertNoOpenRun(taskId: string): Promise<void> {
    if (!this.runs) return;
    for (const l of this.db.leases({ taskId, all: true })) {
      if (await hasOpenRun(this.runs.state, l.id)) {
        const corrupt = await readRunRecord(this.runs.state, l.id).then(() => null, (e: unknown) => e as Error);
        if (corrupt) {
          throw new MinionsError('POLICY_DENIED', `Task ${taskId} has a process run (${l.id}) whose record cannot be read (${corrupt.message.slice(0, 200)}); it counts as unfinished.`,
            corruptRecordHint(this.runs.state, l.id), { leaseId: l.id });
        }
        throw new MinionsError('POLICY_DENIED', `Task ${taskId} has an unfinished process run (${l.id}): its post-exit checks must finish before the task is claimed again.`,
          `Release ${l.id} if it is still active, or restart the coordinator (\`minions coordinator restart --recover\`), so recovery reaps it.`, { leaseId: l.id });
      }
    }
  }

  /** Releases a lease without a result. The worktree and branch are always preserved. */
  async release(leaseId: string, reason: string, opts: { usage?: UsageFlag } = {}): Promise<{ leaseId: string; taskId: string; worktree: string | null; branch: string | null; status: TaskStatus | null; run?: string } & Pick<RecordResponse, 'usage' | 'budget'>> {
    let lease = await this.requireActive(leaseId);
    // D3b: a process run is reaped (cancelled, or killed and checkpointed) before the lease ends; a failed reap
    // refuses the release, so the lease never ends while its worker may still write.
    const run = this.runs ? (await this.runs.reap(leaseId)).note : null;
    if (this.runs) lease = await this.requireActive(leaseId);
    const usage = this.noteUsage(lease, undefined, opts.usage, 'release');
    this.endLease(leaseId, 'released', { reason, ...(run ? { run } : {}) });
    await this.cleanupLeaseFiles(leaseId);
    let status: TaskStatus | null = null;
    try {
      status = (await this.restorePreClaim(lease)) ?? (await this.backlog.getTask(lease.task_id)).status;
      await this.backlog.addNote(lease.task_id, `minions: ${lease.role} lease ${leaseId} released: ${reason}.${run ? ` Process run: ${run}.` : ''} Worktree kept at ${lease.worktree ?? '(none)'}.`);
    } catch (e) {
      this.db.addEvent('release-backlog-error', lease.task_id, { leaseId, error: (e as Error).message });
    }
    return this.withBudget({ leaseId, taskId: lease.task_id, worktree: lease.worktree, branch: lease.branch, status, ...(run ? { run } : {}) }, usage);
  }

  /**
   * Validates and records a worker result, applies the transition and releases the lease. `usage`: the
   * worker's token total (task notification); the response carries the budget state after it.
   */
  async record(leaseId: string, raw: unknown, opts: { correction?: boolean; usage?: UsageFlag } = {}): Promise<RecordResponse> {
    const lease = await this.requireActive(leaseId);
    const usage = this.noteUsage(lease, raw, opts.usage, 'record');
    return this.withBudget(await this.recordResult(leaseId, raw, opts), usage);
  }

  private async recordResult(leaseId: string, raw: unknown, opts: { correction?: boolean }): Promise<RecordResponse> {
    const lease = await this.requireActive(leaseId);
    const base = { leaseId, taskId: lease.task_id, role: lease.role, approved: false, replan: false, needsSplit: false };
    if (lease.result_valid === 0 && !opts.correction) {
      throw new MinionsError('PRECONDITION', `Lease ${leaseId} has an invalid result awaiting correction.`, 'Re-record with --correction (one correction is allowed).');
    }
    if (opts.correction && lease.result_valid !== 0) {
      throw new MinionsError('PRECONDITION', `Lease ${leaseId} has no invalid result to correct.`, 'Record without --correction.');
    }
    const rawText = typeof raw === 'string' ? raw : JSON.stringify(raw);
    // The role's contract variant (D4) decides the result rules; a role no longer registered is refused.
    const def = workerRole(this.config, lease.role);
    if (!def) {
      throw new MinionsError('INVALID_CONFIG', `Lease ${leaseId} has role "${lease.role}", which is not a registered worker role in this configuration.`,
        `Release it (minions work release ${leaseId}) or ask the owner to restore the role on the host.`);
    }
    const v = validateResult(raw, def.contract, { verificationCommands: baseRoleName(this.config, lease.role) === ENGINEER_ROLE ? this.config.verification.commands : undefined });
    let errors: string[] = v.ok ? [] : v.errors;
    const result = v.ok ? v.result : undefined;
    let actualHead: string | null = null;
    const sweep = this.isSweepLease(lease);
    if (result && sweep) {
      // A QA sweep checks the base head it was given; the base may move on meanwhile, and the sweep commits nothing.
      actualHead = lease.head_sha;
      if (result.branch !== lease.branch) errors.push(`branch: result names ${result.branch} but the QA sweep ran on ${lease.branch}`);
      if (result.headSha !== lease.head_sha) errors.push(`stale head: result headSha ${result.headSha} but the QA sweep ran against ${lease.head_sha} (sweeps do not commit)`);
    } else if (result) {
      actualHead = lease.branch ? await headOf(this.layout.repo, lease.branch) : null;
      if (result.branch !== lease.branch) errors.push(`branch: result names ${result.branch} but the lease is for ${lease.branch}`);
      if (!actualHead) errors.push(`stale head: branch ${lease.branch} no longer exists`);
      else if (result.headSha !== actualHead) errors.push(`stale head: result headSha ${result.headSha} but ${lease.branch} is at ${actualHead}`);
      else if (def.contract === 'gate' && lease.head_sha && lease.head_sha !== actualHead) {
        // A gate approves the exact head it was given.
        errors.push(`stale head: review started at ${lease.head_sha} but ${lease.branch} moved to ${actualHead}`);
      } else if (def.contract === 'verifier' && lease.head_sha && actualHead !== lease.head_sha &&
        !(await this.isAncestor(lease.head_sha, actualHead))) {
        // Verifiers may add commits on top of the head they were given, but must not rewrite it.
        errors.push(`stale head: testing started at ${lease.head_sha} but ${lease.branch} at ${actualHead} no longer contains it`);
      }
      // Edit scope (D3): enforced on the stage diff, not just recorded in the brief.
      if (actualHead && !errors.length) errors.push(...await this.editScopeErrors(lease, def, actualHead));
    }

    if (errors.length) {
      if (!opts.correction) {
        this.db.transaction(() => {
          this.db.exec('UPDATE leases SET result_json = ?, result_valid = 0 WHERE id = ?', rawText, leaseId);
          this.db.addEvent('invalid-result', lease.task_id, { leaseId, errors });
        });
        return { ...base, valid: false, errors, correctionAllowed: true,
          message: 'Result rejected; one bounded correction is allowed: fix the listed fields and re-record with --correction.' };
      }
      this.endLease(leaseId, 'unvalidated', { errors }, { json: rawText, valid: 0 });
      await this.cleanupLeaseFiles(leaseId);
      try { await this.restorePreClaim(lease); } catch (e) {
        this.db.addEvent('record-backlog-error', lease.task_id, { leaseId, error: (e as Error).message });
      }
      return { ...base, valid: false, errors, correctionAllowed: false, unvalidated: true,
        message: 'Correction also invalid: the raw result is stored unvalidated and nothing was approved. Interpret it and decide (reclaim, block, or ask the user).' };
    }

    const r = result!;
    const head = actualHead!;
    const cfg = this.config;
    const task = await this.backlog.getTask(lease.task_id);
    const from = task.status;
    let to: TaskStatus = from;
    let approved = false, replan = false, needsSplit = false, repairCycles: number | undefined;
    let integrate = false;
    let message = '';
    // The stage this lease ran (D6) and its result-contract variant (D4); a QA sweep ignores workflows.
    const plan = sweep ? null : this.leaseStage(task, lease);
    const stage = plan ? plan.stages[plan.position] : undefined;
    const contract: RoleContract = (stage && contractOf(cfg, stage)) ?? def.contract;
    // Where the task goes next in its workflow; stays put unless the transition below moves it.
    let nextStages: Stage[] = plan?.stages ?? [];
    let nextPos = plan?.position ?? 0;
    // A drain partial: this lease received the drain notice (the drain hook records it on delivery) for a
    // drain that was active then, even if the drain is cleared by now. Merely spanning a drain does not count.
    const drained = r.status === 'partial' && !sweep && this.db.drainNoticeReceived(lease);
    // D7: a gate/verifier asking for changes sends the task to its repair target; gate results count repair
    // cycles (verifier results do not), and the limit sends the task to awaiting-human for a replan.
    const repair = (): string => {
      to = 'changes-requested';
      if (plan) nextPos = repairTarget(cfg, plan.stages, plan.position);
      if (contract !== 'gate') return '';
      repairCycles = this.db.incrementRepairs(task.id);
      if (repairCycles < cfg.execution.maxRepairCyclesBeforeReplan) return '';
      replan = true; to = 'awaiting-human';
      return `Repair cycle ${repairCycles} reached the limit (${cfg.execution.maxRepairCyclesBeforeReplan}); replan the task before more repairs.`;
    };

    if (sweep) {
      if (r.status === 'complete' || r.status === 'needs_changes') {
        to = 'done';
        message = `QA sweep of ${lease.branch} at ${head} recorded (${r.findings.length} finding(s)). Create a backlog task for each finding (minions backlog create, idempotency key qa:${task.id}:<n>).`;
      } else if (r.status === 'blocked') to = 'blocked';
      else if (r.status === 'needs_split') { to = 'awaiting-human'; needsSplit = true; message = 'QA sweep reported needs_split: create smaller sweep tasks.'; }
      else message = 'Partial QA sweep recorded; status unchanged (claim it again to finish).';
    } else switch (r.status) {
      case 'complete': {
        const pos = plan!.position;
        const stages = plan!.stages;
        if (pos + 1 < stages.length) {
          // The dispatcher verifies a producer head before it starts a gate (docs/design/autonomy.md Decision 12).
          nextPos = pos + 1; to = stageStatusOf(cfg, stages[nextPos]!);
          break;
        }
        // Last stage done: deliver as after a reviewer approval, with the gate evidence for the current head.
        const gate = finalGateIndex(cfg, stages);
        const gateOk = gate >= 0 && (contract === 'gate' || this.passedAt(task.id, head, 'gate'));
        if (gate >= 0 && !gateOk && cfg.verification.reviewerRequired) {
          // A stage after the gate moved the head: the gate reviews the new head.
          nextPos = gate; to = stageStatusOf(cfg, stages[gate]!);
          message = `Not delivered: no ${stages[gate]!.role} approval for head ${head} (a stage after it changed the branch); task → ${to}.`;
          break;
        }
        nextPos = stages.length;
        // The flow's end (docs/design/autonomy.md Decision 2): without a `merge` marker the approved head is delivered, never landed.
        const end = this.workflowOf(task).end;
        if (!gateOk) to = 'delivered';
        else if (end && !end.merge) {
          to = 'delivered'; approved = true;
          message = `Approved at ${head}; delivered (the ${plan!.workflow} flow ends without merge: the owner or the coordinator merges it).`;
        } else if (localIntegrationEnabled(cfg)) {
          // Local integration (docs/design/local-auto-integration.md): the runtime merges, verifies and lands the head.
          to = 'merging'; approved = true; integrate = true;
          message = `Approved at ${head}; queued for local integration into ${cfg.git.baseBranch} (the runtime merges, verifies and lands it; the task becomes done when it lands).`;
        } else {
          to = 'delivered'; approved = true;
          message = `Approved at ${head}; delivered locally${end?.merge ? `; the ${plan!.workflow} flow asks for a merge, but local integration is off (${autoMergeConfigReasons(cfg).join('; ')})` : ''}.`;
        }
        break;
      }
      case 'needs_changes':
        if (contract === 'producer') { to = this.preClaimStatus(lease) ?? 'ready'; message = `${lease.role === 'engineer' ? 'Engineer' : `Producer ${lease.role}`} reported needs_changes; task returned for re-planning.`; break; }
        message = repair();
        break;
      case 'blocked': to = 'blocked'; break;
      case 'needs_split': to = 'awaiting-human'; needsSplit = true; message = 'Worker reported needs_split: create child tasks idempotently and link dependencies.'; break;
      case 'partial':
        to = contract === 'producer' ? (this.preClaimStatus(lease) ?? 'ready') : from;
        message = drained
          ? `Drain partial recorded (${lease.role}): not a failed attempt or repair cycle. Start nothing while draining; after the drain re-dispatch the same role (its brief carries the remaining work and the wip: checkpoint).`
          : 'Partial result recorded; status unchanged.';
        break;
    }

    if (to !== from) {
      if (to === 'done' || to === 'delivered') await this.backlog.closeTask(task.id, to);
      else await this.backlog.updateTask(task.id, task.version, { status: to });
    }

    this.db.transaction(() => {
      this.db.addEvidence({ task_id: task.id, head_sha: head, kind: lease.role, config_revision: cfg.configRevision,
        outcome: r.status, details_json: JSON.stringify({ leaseId, verdict: r.verdict ?? null, summary: r.summary }) });
      for (const c of r.checks) {
        this.db.addEvidence({ task_id: task.id, head_sha: head, kind: 'check', config_revision: cfg.configRevision,
          outcome: c.outcome, details_json: JSON.stringify({ leaseId, command: c.command, details: c.details ?? null, source: c.source ?? 'local' }) });
      }
      this.db.exec('UPDATE leases SET head_sha = ? WHERE id = ?', head, leaseId);
      if (plan) this.db.setTaskStage(task.id, plan.workflow, nextStages, nextPos);
      if (integrate) this.queueIntegration(task.id, lease.branch!, head);
      this.endLease(leaseId, 'completed', { from, to, approved, replan, needsSplit, ...(integrate ? { integrate } : {}), ...(drained ? { drain: true, reason: 'drain' } : {}) }, { json: JSON.stringify(r), valid: 1 });
    });
    await this.cleanupLeaseFiles(leaseId);
    try {
      await this.backlog.addNote(task.id, `minions: ${lease.role} ${r.status}${drained ? ' (drain)' : ''}${r.verdict ? ` (${r.verdict})` : ''} at ${head.slice(0, 12)}: ${r.summary}`);
    } catch (e) {
      this.db.addEvent('record-backlog-error', task.id, { leaseId, error: (e as Error).message });
    }
    if (integrate) {
      this.kickIntegrator(task.id);
      const publication: PublishResponse = { taskId: task.id, branch: lease.branch!, headSha: head, state: 'queued', status: 'merging', merged: false, message };
      return { ...base, valid: true, from, to, approved, replan, needsSplit, repairCycles, headSha: head, publication, message };
    }
    return { ...base, valid: true, from, to, approved, replan, needsSplit, repairCycles, headSha: head, ...(drained ? { drain: true } : {}),
      message: message || `Recorded ${lease.role} ${r.status}; task ${from} → ${to}.` };
  }

  private async setStatus(taskId: string, status: TaskStatus): Promise<Task> {
    const t = await this.backlog.getTask(taskId);
    return t.status === status ? t : this.backlog.updateTask(t.id, t.version, { status });
  }

  private async note(taskId: string, text: string): Promise<void> {
    try { await this.backlog.addNote(taskId, text); } catch (e) {
      this.db.addEvent('publish-backlog-error', taskId, { error: (e as Error).message });
    }
  }

  /**
   * `minions work publish <task>` with local integration on: queues the approved head again (after a merge approval,
   * a transient failure, or a lost start) and starts the integrator.
   */
  async publish(taskId: string): Promise<PublishResponse> {
    const pub = this.db.publication(taskId);
    if (!pub || pub.mode !== 'local') {
      throw new MinionsError('PRECONDITION', `Task ${taskId} has no approved head queued for local integration.`,
        'An integration is queued when a reviewer approval is recorded with delivery.merge "auto-when-eligible".');
    }
    if (!localIntegrationEnabled(this.config)) {
      throw new MinionsError('PRECONDITION', `Local integration is off (${autoMergeConfigReasons(this.config).join('; ')}).`, 'The approved commits are on the task\'s `agent/<slug>` branch.');
    }
    return this.requeueIntegration(taskId);
  }

  // ---------------------------------------------------------------- local integration (task-82.3)

  /** Queues the integration of an approved head: publication row (mode local, queued) and integration row. */
  private queueIntegration(taskId: string, branch: string, head: string): void {
    this.db.transaction(() => {
      const pub = this.db.publication(taskId);
      if (!pub || pub.head_sha !== head || pub.branch !== branch || pub.mode !== 'local') {
        this.db.upsertPublication({ task_id: taskId, branch, head_sha: head, mode: 'local', config_revision: this.config.configRevision });
      }
      this.db.setPublicationState(taskId, 'queued');
      enqueueIntegration(this.db, { taskId, branch, head }, this.now());
    });
  }

  /** Starts the detached integrator; a failure is an event (the routine tick and `work publish` start it again). */
  private kickIntegrator(taskId: string): void {
    try { this.startIntegratorFn(); } catch (e) { this.db.addEvent('integrator-start-error', taskId, { error: (e as Error).message }); }
  }

  /** Queues the approved head again; it must still be the branch head and carry gate approval for it. */
  private async requeueIntegration(taskId: string): Promise<PublishResponse> {
    const cfg = this.config;
    const pub = this.db.publication(taskId)!;
    const held = this.db.activeLeases().find((l) => l.task_id === taskId);
    if (held) throw new MinionsError('CONFLICT', `Task ${taskId} has an active ${held.role} lease (${held.id}); queue the integration after it ends.`);
    const task = await this.backlog.getTask(taskId);
    const resp = (state: PublicationState, status: TaskStatus, message: string): PublishResponse =>
      ({ taskId, branch: pub.branch, headSha: pub.head_sha, state, status, merged: state === 'published', message });
    if (pub.state === 'published' || task.status === 'done') return resp('published', task.status, `Already integrated: ${pub.branch} at ${pub.head_sha} is in ${cfg.git.baseBranch}.`);
    if (!['merging', 'awaiting-human', 'blocked'].includes(task.status)) {
      throw new MinionsError('PRECONDITION', `Task ${taskId} is "${task.status}"; only an approved task waiting for its integration (merging, awaiting-human, blocked) can be queued again.`);
    }
    const head = await headOf(this.layout.repo, pub.branch);
    if (head !== pub.head_sha) {
      throw new MinionsError('PRECONDITION', `${pub.branch} is at ${head ?? '(missing)'}, not the approved head ${pub.head_sha}; test and review the new head first.`);
    }
    if (!this.passedAt(taskId, head, 'gate')) {
      throw new MinionsError('PRECONDITION', `no reviewer approval for ${head} at config revision ${cfg.configRevision}; run the stage again.`);
    }
    const open = openIntegration(this.db, taskId);
    if (open && open.phase !== 'queued') {
      this.kickIntegrator(taskId);
      return resp('queued', 'merging', `The integration of ${pub.branch} at ${head} is already running (${open.phase}).`);
    }
    this.queueIntegration(taskId, pub.branch, head);
    this.db.addEvent('integration-requeued-by-publish', taskId, { head });
    await this.setStatus(taskId, 'merging');
    this.kickIntegrator(taskId);
    return resp('queued', 'merging', `Queued the integration of ${pub.branch} at ${head} into ${cfg.git.baseBranch}; the runtime merges, verifies and lands it.`);
  }

  /** The integrator finding of a task's latest integration when it failed (conflict, red, refused): repair brief input. `target`: the team base to merge. */
  private integratorFinding(taskId: string, target: string): TaskBrief['priorFindings'][number] | null {
    const last = integrationRows(this.db, taskId).at(-1);
    if (!last || !['conflict', 'red', 'refused'].includes(last.phase)) return null;
    return {
      leaseId: `integration-${last.id}`, role: 'integrator', status: 'needs_changes',
      findings: [
        `integration ${last.phase}: ${last.detail ?? '(no detail)'}`,
        `base ${last.base_sha ?? '(unknown)'}; approved head ${last.head_sha}`,
      ],
      nextAction: last.phase === 'refused'
        ? 'Follow the refusal (for example revert the named revert on the branch), re-test, and record the new head.'
        : `Merge ${target} into the branch, fix the ${last.phase === 'conflict' ? 'conflicts' : 'failing verification'}, re-test, and record the new head.`,
    };
  }

  /** The conflict found before the review, until a complete result follows it: repair brief input. */
  private preReviewFinding(taskId: string, target: string): TaskBrief['priorFindings'][number] | null {
    const open = this.openConflict(taskId);
    if (open?.source !== 'pre-review' || open.since.some((l) => l.result_valid === 1 && (JSON.parse(l.result_json!) as WorkerResult).status === 'complete')) return null;
    return {
      leaseId: 'conflict-check', role: 'conflict-check', status: 'needs_changes', findings: [`conflict before the review: ${open.detail ?? '(no detail)'}`],
      nextAction: `Merge ${target} into the branch, fix the conflicts, re-test, and record the new head.`,
    };
  }

  /** An owner notice of the integration (outbox; one line each). A failure to queue it is an event, never fatal. */
  private integrationNotice(n: { key: string; kind: 'approval' | 'blocker' | 'other'; taskId: string; text: string }): void {
    try { enqueueNotice(this.db, { ...n, text: n.text.slice(0, 3_900) }, () => this.now()); } catch (e) { this.db.addEvent('integration-notice-error', n.taskId, { key: n.key, error: (e as Error).message }); }
  }

  // ---------------------------------------------------------------- the check before the review (local-auto-integration.md, "Merge stage")

  /**
   * Checks an engineer's just recorded `head` against the current base (the one a claim would start from) and records
   * the outcome. A conflict sends the task to the merge stage with a counted repair cycle, as an integration conflict
   * does; clean or an error (no base, git failed, a custom merge driver) changes nothing. null: no stage follows, or the
   * task moved on during the check.
   */
  async checkConflict(taskId: string, head: string, merge: (base: string, head: string) => Promise<MergeTreeResult>): Promise<{ message: string; hold?: { kind: 'replan'; message: string } } | null> {
    const cfg = this.config;
    const st = this.db.taskStage(taskId);
    const stages = st ? parseStages(st.stages_json) : null;
    if (!st || !stages || st.position >= stages.length) return null;
    let branch = cfg.git.baseBranch;
    let base: string | null = null;
    let r: MergeTreeResult;
    try {
      ({ branch, sha: base } = await this.teamHead());
      r = await merge(base, head);
    } catch (e) { r = { state: 'error', message: (e as Error).message }; }
    const task = await this.backlog.getTask(taskId);
    if (await headOf(this.layout.repo, this.branchForTask(task).branch) !== head || this.db.activeLeases().some((l) => l.task_id === taskId)) return null;
    const outcome = r.state === 'clean' || r.state === 'conflict' ? r.state : 'error';
    const detail = r.state === 'conflict' ? `merging ${head} into ${branch} (${base}) conflicts in: ${r.files.join(', ')}` : r.state === 'clean' ? null : r.message;
    let cycles = 0;
    this.db.transaction(() => {
      this.db.addEvidence({ task_id: taskId, head_sha: head, kind: CONFLICT_CHECK_EVIDENCE, config_revision: cfg.configRevision,
        outcome, details_json: JSON.stringify({ base, detail: detail?.slice(0, 3_000) ?? null }) });
      if (outcome !== 'conflict') return;
      cycles = this.db.incrementRepairs(taskId);
      this.db.setTaskStage(taskId, st.workflow, stages, repairTarget(cfg, stages, st.position));
    });
    if (outcome === 'clean') return { message: `conflict check: ${head.slice(0, 12)} merges cleanly into ${branch}` };
    if (outcome === 'error') return { message: `conflict check of ${head.slice(0, 12)} failed, the normal path goes on: ${detail}` };
    const replan = cycles >= cfg.execution.maxRepairCyclesBeforeReplan;
    const status: TaskStatus = replan ? 'awaiting-human' : 'changes-requested';
    const message = `conflict found before the review; task → ${status} (repair cycle ${cycles}${replan ? `, the limit ${cfg.execution.maxRepairCyclesBeforeReplan}: replan before more repairs` : ''}): ${detail}`;
    if (status !== task.status) await this.backlog.updateTask(taskId, task.version, { status });
    await this.note(taskId, `minions: ${message}.`);
    return { message, ...(replan ? { hold: { kind: 'replan', message } } : {}) };
  }

  // ---------------------------------------------------------------- the verify step (docs/design/autonomy.md Decision 12)

  /** What the verify step runs on a task head: verification.commands, plus verification.periodic.commands for `verify:full`. */
  verifyCommands(task: Pick<Task, 'labels'>): string[] {
    const v = this.config.verification;
    return [...new Set([...v.commands, ...(task.labels.includes(VERIFY_FULL_LABEL) ? v.periodic?.commands ?? [] : [])])];
  }

  /**
   * What the dispatcher verifies before it starts `role` on the task: a gate stage starts only on a head whose verify
   * step passed with the current commands. null = nothing to run (not a gate, no commands, already verified, or skipped
   * by verification.preReview `trust-engineer`, which is recorded here once per head).
   */
  async verificationDue(taskId: string, role: string): Promise<{ head: string; commands: string[] } | null> {
    if (workerRole(this.config, role)?.contract !== 'gate') return null;
    const task = await this.backlog.getTask(taskId);
    const commands = this.verifyCommands(task);
    if (!commands.length) return null;
    const head = await headOf(this.layout.repo, this.branchForTask(task).branch);
    if (!head || verifiedTree(this.db, taskId, head, commands) !== null) return null;
    if (this.config.verification.preReview === 'trust-engineer' && this.engineerVerified(taskId, head, commands)) {
      this.recordTrustedSkip(taskId, head, commands);
      return null;
    }
    return { head, commands };
  }

  /** Whether the engineer's latest result is for exactly `head` and reports every command passed (and no failing check). */
  private engineerVerified(taskId: string, head: string, commands: string[]): boolean {
    const last = this.db.leases({ taskId, all: true }).filter((l) => baseRoleName(this.config, l.role) === ENGINEER_ROLE && l.result_json).at(-1);
    if (last?.result_valid !== 1) return false;
    const { headSha, checks } = JSON.parse(last.result_json!) as WorkerResult;
    const passed = new Set(checks.filter((c) => c.outcome === 'pass').map((c) => normalizeCheckCommand(c.command)));
    return headSha === head && !checks.some((c) => c.outcome === 'fail') && commands.every((c) => passed.has(normalizeCheckCommand(c)));
  }

  /** Records a skipped verify step once per head. The evidence is `skipped`, never `pass`: the integrator still verifies the merged tree. */
  private recordTrustedSkip(taskId: string, head: string, commands: string[]): void {
    if (this.db.evidenceFor(taskId, head, VERIFY_EVIDENCE).at(-1)?.outcome === 'skipped') return;
    const reason = 'trusted-engineer';
    this.db.transaction(() => {
      this.db.addEvidence({ task_id: taskId, head_sha: head, kind: VERIFY_EVIDENCE, config_revision: this.config.configRevision,
        outcome: 'skipped', details_json: JSON.stringify({ commands, reason }) });
      this.db.addEvent('verify-skipped', taskId, { head, commands, reason });
    });
  }

  /**
   * Records the verify step's result for `head`. Green: evidence with the head's tree (the reviewer starts; the
   * integrator skips a candidate with that tree). Red: a repair cycle as after a request-changes (the failing command
   * and its output tail reach the engineer as a `verify` finding); the limit sends the task to awaiting-human. Transient
   * (timeout, exit 127, setup): blocked, with the last output lines for a timeout and a setup hint otherwise. Ignored
   * when the head moved or a lease started meanwhile. `hold` = the decision the coordinator must take.
   */
  async settleVerification(taskId: string, head: string, commands: string[], v: VerifyResult): Promise<{ status: TaskStatus | null; message: string; hold?: { kind: 'replan' | 'blocked'; message: string } }> {
    const cfg = this.config;
    if (v.state === 'stopped') return { status: null, message: `the verification of ${head.slice(0, 12)} was stopped; it runs again` };
    const task = await this.backlog.getTask(taskId);
    const current = await headOf(this.layout.repo, this.branchForTask(task).branch);
    if (current !== head || this.db.activeLeases().some((l) => l.task_id === taskId)) {
      return { status: null, message: `the verification of ${head.slice(0, 12)} is stale (the task moved on); nothing changed` };
    }
    const short = head.slice(0, 12);
    const evidence = (outcome: string, details: Record<string, unknown>) => this.db.addEvidence({ task_id: taskId, head_sha: head, kind: VERIFY_EVIDENCE,
      config_revision: cfg.configRevision, outcome, details_json: JSON.stringify({ commands, ...details }) });
    let status: TaskStatus;
    let message: string;
    let hold: { kind: 'replan' | 'blocked'; message: string } | undefined;
    if (v.state === 'passed') {
      const t = await gateGit(this.layout.repo, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`], true);
      const tree = t.code === 0 ? t.stdout.trim() : null;
      evidence('pass', { tree, flaky: (v.flaky ?? []).map((f) => f.command) });
      status = task.status;
      message = `verification passed at ${short}${v.flaky?.length ? ` (flaky: ${v.flaky.map((f) => `\`${f.command}\``).join(', ')} passed only on its rerun)` : ''}`;
    } else if (v.state === 'red') {
      let cycles = 0;
      this.db.transaction(() => {
        evidence('red', { command: v.command, detail: v.detail.slice(-3_000) });
        cycles = this.db.incrementRepairs(taskId);
        const st = this.db.taskStage(taskId);
        const stages = st ? parseStages(st.stages_json) : null;
        if (st && stages) this.db.setTaskStage(taskId, st.workflow, stages, repairTarget(cfg, stages, st.position));
      });
      const replan = cycles >= cfg.execution.maxRepairCyclesBeforeReplan;
      status = replan ? 'awaiting-human' : 'changes-requested';
      message = `verification failed at ${short} (\`${v.command}\`); task → ${status} (repair cycle ${cycles}${replan ? `, the limit ${cfg.execution.maxRepairCyclesBeforeReplan}: replan before more repairs` : ''})`;
      if (replan) hold = { kind: 'replan', message };
    } else {
      evidence('transient', { detail: v.detail.slice(-3_000) });
      status = 'blocked';
      const [reason, ...output] = v.detail.split('\n');
      const last = output.filter((l) => l.trim()).slice(-3).map((l) => l.trim().slice(0, 200)).join(' | ');
      message = v.timeout
        ? `the verification of ${short} timed out after ${v.timeout.after} on \`${v.timeout.command.slice(0, 400)}\` (${last ? `the last output lines: ${last}` : 'no output'}). Look for a hanging test, or set the task back to ${task.status} to run it again`
        : `the verification of ${short} could not run (a setup problem, not a code failure): ${reason!.slice(0, 400)}. Fix the setup (verification.setupCommands, the tools the commands need), then set the task back to ${task.status}`;
      hold = { kind: 'blocked', message };
    }
    if (status !== task.status) await this.backlog.updateTask(taskId, task.version, { status });
    this.db.addEvent('verify-settled', taskId, { head, outcome: v.state, status });
    await this.note(taskId, `minions: ${message}.`);
    return { status, message, ...(hold ? { hold } : {}) };
  }

  /** The latest verify step of a task when it failed: repair brief input (the command and its output tail). */
  private verifyFinding(taskId: string): TaskBrief['priorFindings'][number] | null {
    const last = this.db.all<EvidenceRow>('SELECT * FROM evidence WHERE task_id = ? AND kind = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1', taskId, VERIFY_EVIDENCE)[0];
    if (!last || last.outcome !== 'red') return null;
    let d: { command?: string; detail?: string } = {};
    try { d = JSON.parse(last.details_json ?? '{}') as typeof d; } catch { /* the head is still named */ }
    return {
      leaseId: 'verify', role: 'verify', status: 'needs_changes',
      findings: [`verification failed at ${last.head_sha}: \`${d.command ?? '(unknown command)'}\``, ...(d.detail ? [d.detail] : [])],
      nextAction: 'Fix the failure (run the command yourself), commit, and record the new head.',
    };
  }

  /**
   * The integrator's onSettled hook (`work integrate`): moves the task for a terminal integration row.
   * landed -> done; conflict | red | refused -> changes-requested with a counted repair cycle (the limit sends it to
   * awaiting-human for a replan) and an integrator finding in the next brief; awaiting-approval -> awaiting-human
   * (base.merge denied: delivered, the user integrates); transient -> blocked (retry with `work publish`); replayed ->
   * verified and reviewed again at the branch's new head.
   * A row for a head that is no longer the task's publication head is ignored.
   */
  async settleIntegration(row: IntegrationRow): Promise<{ taskId: string; status: TaskStatus | null; message: string }> {
    const cfg = this.config;
    const taskId = row.task_id;
    const pub = this.db.publication(taskId);
    if (!pub || pub.mode !== 'local' || pub.head_sha !== row.head_sha) {
      this.db.addEvent('integration-stale', taskId, { id: row.id, head: row.head_sha, publication: pub?.head_sha ?? null });
      return { taskId, status: null, message: `integration ${row.id} of ${row.head_sha} is not the current approved head; nothing changed` };
    }
    const base = cfg.git.baseBranch;
    const short = row.head_sha.slice(0, 12);
    const evidence = () => this.db.addEvidence({ task_id: taskId, head_sha: row.head_sha, kind: 'integration', config_revision: cfg.configRevision,
      outcome: row.phase, details_json: JSON.stringify({ id: row.id, base: row.base_sha, candidate: row.candidate_sha, detail: row.detail?.slice(-1000) ?? null }) });
    let status: TaskStatus;
    let message: string;
    switch (row.phase) {
      case 'landed': {
        this.db.transaction(() => { this.db.setPublicationState(taskId, 'published'); evidence(); });
        await this.backlog.closeTask(taskId, 'done');
        status = 'done';
        message = `merged into ${base} at ${row.candidate_sha ?? '(already contained)'}`;
        if (row.outcome === FLAKY_OUTCOME) {
          // Decision 2: the landing stands; the coordinator files a follow-up for the flaky command.
          message += ` (${(row.detail ?? '').split('; flaky: ')[1] ?? 'a verification command passed only on its rerun'}: flaky)`;
          this.integrationNotice({ key: `integration-flaky:${taskId}:${row.id}`, kind: 'other', taskId,
            text: `${taskId} merged into ${base}, but a verification command passed only on its rerun (flaky): ${(row.detail ?? '').split('; flaky: ')[1] ?? '(see the integration log)'}. File a follow-up task to fix the flaky test. ref: #${taskId}` });
        }
        break;
      }
      case 'conflict': case 'red': case 'refused': {
        const task = await this.backlog.getTask(taskId);
        let cycles = 0;
        this.db.transaction(() => {
          this.db.setPublicationState(taskId, 'failed', { errorCode: row.phase, error: row.detail?.slice(-1000) ?? null });
          evidence();
          cycles = this.db.incrementRepairs(taskId);
          // The workflow goes back to its repair target (the engineer by default), as after a reviewer's request-changes.
          const st = this.db.taskStage(taskId);
          const stages = st ? parseStages(st.stages_json) : null;
          if (st && stages) this.db.setTaskStage(taskId, st.workflow, stages, repairTarget(cfg, stages, Math.max(0, finalGateIndex(cfg, stages))));
        });
        const replan = cycles >= cfg.execution.maxRepairCyclesBeforeReplan;
        status = replan ? 'awaiting-human' : 'changes-requested';
        if (task.status !== status) await this.backlog.updateTask(taskId, task.version, { status });
        message = `integration ${row.phase} for ${short}; task → ${status} (repair cycle ${cycles}${replan ? `, the limit ${cfg.execution.maxRepairCyclesBeforeReplan}: replan before more repairs` : ''}): ${(row.detail ?? '').split('\n')[0]}`;
        this.integrationNotice({ key: `integration-${row.phase}:${taskId}:${row.id}`, kind: replan ? 'blocker' : 'other', taskId,
          text: `${taskId}: integration ${row.phase} (${(row.detail ?? '').split('\n')[0]!.slice(0, 300)}); ${base} is unchanged, task → ${status}${replan ? ' (repair limit reached: replan)' : ' for a repair'}.` });
        break;
      }
      case 'replayed': {
        // The branch has a new head: the stages after the producer (and the verify step) run again on it. No repair cycle.
        const st = this.db.taskStage(taskId);
        const stages = st ? parseStages(st.stages_json) : null;
        const gate = stages ? Math.max(0, finalGateIndex(cfg, stages)) : 0;
        const pos = stages ? Math.min(gate, repairTarget(cfg, stages, gate) + 1) : 0;
        this.db.transaction(() => {
          this.db.setPublicationState(taskId, 'failed', { errorCode: row.phase, error: row.detail });
          evidence();
          if (st && stages) this.db.setTaskStage(taskId, st.workflow, stages, pos);
        });
        status = stages?.[pos] ? stageStatusOf(cfg, stages[pos]!) : 'reviewing';
        await this.setStatus(taskId, status);
        message = `${row.detail}; task → ${status} for a new review`;
        break;
      }
      case 'awaiting-approval': {
        if (can(cfg, 'base.merge') === 'deny') {
          this.db.transaction(() => { this.db.setPublicationState(taskId, 'failed', { errorCode: 'POLICY_DENIED', error: 'base.merge is denied by policy' }); evidence(); });
          await this.backlog.closeTask(taskId, 'delivered');
          status = 'delivered';
          message = `base.merge is denied by policy: ${pub.branch} at ${short} is delivered; the user integrates it`;
          break;
        }
        this.db.transaction(() => { this.db.setPublicationState(taskId, 'awaiting-approval', { error: row.detail ?? null }); evidence(); });
        await this.setStatus(taskId, 'awaiting-human');
        status = 'awaiting-human';
        message = `the integration of ${pub.branch} waits for human approval (${row.detail ?? 'merge approval needed'}); the publisher bot asks the user in Telegram, and the tap also queues the integration again. Without that bot the user runs \`minions work approve ${taskId} --head ${row.head_sha}\` on the host, then \`minions work publish ${taskId}\``;
        this.integrationNotice({ key: `integration-approval:${taskId}:${row.head_sha}`, kind: 'approval', taskId,
          text: `${taskId} waits for your merge approval before it lands on ${base} (${(row.detail ?? 'merge approval needed').slice(0, 400)}). The publisher bot asks you in Telegram. Without that bot, on the host: \`minions work approve ${taskId} --head ${row.head_sha}\`.` });
        break;
      }
      case 'transient': {
        this.db.transaction(() => { this.db.setPublicationState(taskId, 'failed', { errorCode: 'TRANSIENT', error: row.detail?.slice(-1000) ?? null }); evidence(); });
        await this.setStatus(taskId, 'blocked');
        status = 'blocked';
        message = `the integration of ${short} failed twice for a transient reason (${(row.detail ?? '').split('\n')[0]}); retry with \`minions work publish ${taskId}\``;
        this.integrationNotice({ key: `integration-blocked:${taskId}:${row.id}`, kind: 'blocker', taskId,
          text: `${taskId}: the integration failed twice for a transient reason (${(row.detail ?? '').split('\n')[0]!.slice(0, 300)}); ${base} is unchanged, task → blocked. Retry with \`minions work publish ${taskId}\` once the cause is fixed.` });
        break;
      }
      default:
        return { taskId, status: null, message: `integration ${row.id} is ${row.phase}; nothing to settle` };
    }
    this.db.addEvent('integration-settled', taskId, { id: row.id, phase: row.phase, status });
    await this.note(taskId, `minions: ${message}.`);
    return { taskId, status, message };
  }

  /**
   * Records a host-signed approval (scope "merge") that lets the integrator land the approved head (sensitive paths,
   * base.merge "ask"). Verified now and again by the integrator; the DB row only carries the token. A new head needs
   * a new approval.
   */
  approveMerge(taskId: string, opts: { head?: string; by?: string; note?: string; signature?: string; now?: Date } = {}): { taskId: string; headSha: string; approvalId: number; expiresAt: string; message: string } {
    const pub = this.db.publication(taskId);
    if (!pub || pub.mode !== 'local') {
      throw new MinionsError('PRECONDITION', `Task ${taskId} has no queued local integration to approve.`, 'Merge approval applies to a local integration waiting for approval.');
    }
    if (pub.state === 'published') throw new MinionsError('PRECONDITION', `Task ${taskId} is already integrated at ${pub.head_sha}.`);
    // A failed integration (conflict, red, refused, or base.merge denied) is not landable at this head: an approval
    // would change nothing. Only a transient failure (blocked) can be retried at the same head.
    if (pub.state === 'failed' && pub.error_code !== 'TRANSIENT') {
      throw new MinionsError('PRECONDITION',
        pub.error_code === 'POLICY_DENIED'
          ? `Task ${taskId} is delivered: base.merge is denied by policy, so the runtime never lands it; the user integrates it.`
          : `The integration of ${taskId} at ${pub.head_sha} failed (${pub.error_code ?? 'failed'}): a merge approval cannot land it. The task goes back for a repair; approve the new head after it is re-reviewed.`,
        'Merge approval applies to an integration waiting for approval (publication state awaiting-approval).');
    }
    if (opts.head && opts.head !== pub.head_sha) {
      throw new MinionsError('CONFLICT', `--head ${opts.head} is not the approved head (${pub.head_sha}).`, 'Approve the exact head that was reviewed.');
    }
    if (!opts.signature) {
      throw new MinionsError('PRECONDITION', 'Merge approvals must be signed on the host; an unsigned approval is not accepted.',
        `The user approves in Telegram when the publisher bot asks, or runs \`minions work approve ${taskId} --head ${pub.head_sha}\` on the host, in the repository (not inside the runtime).`);
    }
    let publicKey: string | null = null;
    try { publicKey = readFileSync(this.approvalPublicKeyFile, 'utf8'); } catch { publicKey = null; }
    const check = publicKey
      ? verifyApproval(opts.signature, publicKey, { taskId, head: pub.head_sha, now: opts.now, scope: 'merge' })
      : { ok: false as const, reason: missingApprovalKeyReason(this.approvalPublicKeyFile) };
    if (!check.ok) {
      throw new MinionsError('POLICY_DENIED', `Merge approval rejected: ${check.reason}.`,
        `The user re-runs \`minions work approve ${taskId} --head ${pub.head_sha}\` on the host.`);
    }
    const by = check.payload.by ?? opts.by ?? null;
    const a = this.db.addApproval({ task_id: taskId, scope: 'merge', head_sha: pub.head_sha, approved_by: by, note: opts.note ?? null, signature: opts.signature });
    this.db.addEvent('approval', taskId, { scope: 'merge', head: pub.head_sha, by, approvalId: a.id, kid: check.payload.kid, expiresAt: check.payload.expiresAt });
    return { taskId, headSha: pub.head_sha, approvalId: a.id, expiresAt: check.payload.expiresAt,
      message: `Recorded host-signed approval to integrate ${pub.branch} at ${pub.head_sha} into ${this.config.git.baseBranch} (valid until ${check.payload.expiresAt}). Run \`minions work publish ${taskId}\` to queue the integration again.` };
  }
}
