import { readFile } from 'node:fs/promises';
import type { Command } from 'commander';
import { dependencyDoneStatuses } from '../config/delivery.js';
import { validateConfig } from '../config/resolve.js';
import { workflowNames } from '../config/workflows.js';
import type { MinionsConfig } from '../config/schema.js';
import { action, globalOpts, requireMode } from '../core/cli-helpers.js';
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { readJson } from '../core/fsutil.js';
import { emit } from '../core/output.js';
import { scrubCredentials } from '../core/redact.js';
import { containerPaths } from '../core/paths.js';
import { normalizeId, TASK_STATUSES } from './backlogmd.js';
import { JOB_LABEL, parseJobSpec } from './job-spec.js';
import { MemoryIdempotencyStore, openBacklog } from './factory.js';
import { assertIntakeOpen } from './intake.js';
import type { BacklogAdapter, IdempotencyStore, Provenance, ScopeFilter, Task, TaskStatus } from './types.js';
import { withControl } from '../runtime/control.js';
import { listArtifacts } from '../runtime/artifacts.js';
import { runtimePaths } from '../runtime/paths.js';
import { maturityReport } from '../runtime/maturity.js';
import { teamRecord } from '../runtime/team-base.js';
import { BRANCH_PREFIX, workspaceLayout } from '../runtime/worktree.js';
import { openDb, type RuntimeDb } from '../runtime/db.js';
import { formatMinutes, IDLE_REASONS, idleSummary, type IdleSummary } from '../runtime/idle.js';
import { outcomeAggregate, outcomeLine, type OutcomeAggregate } from '../runtime/outcomes.js';
import { readFleet, type FleetSnapshot } from '../runtime/fleet.js';
import { answerCompute, blockContext, recordBlocked } from '../runtime/goal-blocks.js';
import { humanReview, reviewStatus, routineSettings, type ReviewStatus } from '../runtime/routine.js';
import { adoptGoal, markAdoptedExported, proposeGoal } from '../runtime/goal-intake.js';
import {
  BLOCK_REASONS, COMPUTE_CHOICES, GOAL_STATUSES, goalsView, readAdoptedGoals, readGoalsState, readGoalsText, runtimeGoalsPath, withGoalsLock, writeGoalsState,
  type BlockedGoal, type BlockReason, type ComputeChoice, type GoalStatus, type GoalsView,
} from '../runtime/goals.js';

// ---------------------------------------------------------------- hooks set by the runtime

export interface ReadyHookState { leased: Set<string>; paused: boolean }
let readyContext: () => ReadyHookState | Promise<ReadyHookState> = () => ({ leased: new Set(), paused: false });
let idempotencyStore: IdempotencyStore = new MemoryIdempotencyStore();
let intakePaused: () => boolean | Promise<boolean> = () => false;

/** Runtime installs this at startup: active-lease task ids and paused_starts from the DB. */
export function setReadyContext(fn: () => ReadyHookState | Promise<ReadyHookState>): void { readyContext = fn; }
/** Runtime installs the DB-backed idempotency store at startup. */
export function setIdempotencyStore(store: IdempotencyStore): void { idempotencyStore = store; }
/** Runtime installs this at startup: paused_intake from the DB (`backlog create` refuses new intake while set). */
export function setIntakePausedContext(fn: () => boolean | Promise<boolean>): void { intakePaused = fn; }
let goalsDb: (() => RuntimeDb) | null = null;
/** Runtime installs this at startup: the DB for goal blocks (the compute poll in the outbox, answered questions). */
export function setGoalsDbContext(fn: () => RuntimeDb): void { goalsDb = fn; }
/** A worker process (a lease's env): refused every `backlog goals` write that adds goals (Decision 20). */
export const isWorkerCaller = (env: NodeJS.ProcessEnv = process.env): boolean => !!(env.MINIONS_ROLE?.trim() || env.MINIONS_WORKER_LEASE?.trim());
function refuseWorker(what: string): void {
  if (isWorkerCaller()) throw new MinionsError('POLICY_DENIED', `Workers cannot run \`backlog goals ${what}\`.`, 'Only the coordinator and the owner\'s votes change the goals.');
}
function requireGoalsDb(): RuntimeDb {
  if (!goalsDb) throw new MinionsError('PRECONDITION', 'The runtime DB is not available here.', 'Run it inside the runtime.');
  return goalsDb();
}


// ---------------------------------------------------------------- config + adapter

/** Reads the effective config: env MINIONS_CONFIG, default /opt/minions/config/config.json, plus the control overlay. */
export async function loadRuntimeConfig(path = process.env.MINIONS_CONFIG || containerPaths().configJson): Promise<MinionsConfig> {
  return withControl(validateConfig(await readJson(path), path), runtimePaths().state);
}

async function open(): Promise<{ cfg: MinionsConfig; backlog: BacklogAdapter }> {
  const cfg = await loadRuntimeConfig();
  return { cfg, backlog: openBacklog(cfg, { idempotency: idempotencyStore }) };
}

export const scopeOf = (cfg: MinionsConfig): ScopeFilter => ({
  milestone: cfg.intake.scope.milestone,
  requiredLabels: cfg.intake.scope.requiredLabels,
  allowedPaths: cfg.intake.scope.allowedPaths,
});

// ---------------------------------------------------------------- helpers

const PRIORITIES = ['high', 'medium', 'low'] as const;
const PROVENANCES: readonly Provenance[] = ['external-requirement', 'user-decision', 'agent-hypothesis', 'observed-result'];

function oneOf<T extends string>(name: string, v: string | undefined, allowed: readonly T[]): T | undefined {
  if (v === undefined) return undefined;
  const x = v.toLowerCase();
  if (!(allowed as readonly string[]).includes(x)) {
    throw new MinionsError('PRECONDITION', `Invalid ${name} "${v}" (expected one of: ${allowed.join(', ')})`);
  }
  return x as T;
}

const collect = (v: string, prev: string[] = []) => [...prev, v];
const REGRESSION_HELP = 'the landed task (done or merging) that caused the bug this task fixes; adds label regression';
const OWNER_APPROVED_HELP = 'no-op, accepted for compatibility (there are no auto-promotion caps any more)';

/**
 * --workflow: a named workflow from config (docs/design/roles-and-workflows.md D5). Only configured names
 * are accepted (they passed the config invariants); an inline stage list is not.
 */
export function checkWorkflowName(cfg: MinionsConfig, name: string): string {
  const known = workflowNames(cfg);
  if (!known.includes(name)) {
    throw new MinionsError('PRECONDITION', `Unknown workflow "${name}" (configured: ${known.join(', ')}).`,
      'Use a workflow configured under "workflows" in the project config; the owner adds new ones on the host.');
  }
  return name;
}

/** Label added with --regression-of, for listings. */
export const REGRESSION_LABEL = 'regression';

/** --regression-of: the cause's normalized id. It must exist, have landed (or be landing) and not be the task itself. */
async function checkRegressionOf(backlog: BacklogAdapter, cause: string, self?: string): Promise<string> {
  if (self !== undefined && normalizeId(cause) === normalizeId(self)) throw new MinionsError('PRECONDITION', `Task ${normalizeId(self)} cannot be a regression of itself.`);
  const t = await backlog.getTask(cause);
  if (t.status !== 'done' && t.status !== 'merging') {
    throw new MinionsError('PRECONDITION', `Task ${t.id} is ${t.status}: --regression-of names a task that is done or merging.`);
  }
  return t.id;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new MinionsError('PRECONDITION', 'Expected input on stdin', 'Pipe the text in, or pass it as an option.');
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const readTextFile = (f: string) => (f === '-' ? readStdin() : readFile(f, 'utf8'));

/**
 * Masks credential-shaped text before it is written to the backlog (task-195): task files are exported, copied
 * into transfer bundles and read by workers, so a token must never reach them. The adapter masks every write
 * itself (src/backlog/backlogmd.ts); the commands mask too, with the same rules (src/core/redact.ts), so their
 * JSON response can say `redacted: true` once anything was masked.
 */
class SecretScrub {
  redacted = false;
  readonly text = (t: string): string => {
    const r = scrubCredentials(t);
    if (r.redactions) this.redacted = true;
    return r.text;
  };
}
const secretScrub = () => new SecretScrub();
const redactedFlag = (s: { redacted: boolean }) => (s.redacted ? { redacted: true as const } : {});

/** `backlog show`: the task's free text masked with the shared rules (also task files written before task-195). */
const scrubTask = (t: Task): Task => {
  const s = secretScrub();
  return { ...t, title: s.text(t.title), description: s.text(t.description),
    acceptanceCriteria: t.acceptanceCriteria.map((a) => ({ ...a, text: s.text(a.text) })),
    ...(t.notes ? { notes: s.text(t.notes) } : {}) };
};

const line = (t: Task) => `${t.id.padEnd(10)} ${t.status.padEnd(17)} ${(t.priority ?? '-').padEnd(6)} ${t.title}`;
const lines = (ts: Task[]) => (ts.length ? ts.map(line).join('\n') : '(no tasks)');
function detail(t: Task): string {
  const out = [`${t.id}  ${t.title}`, `status: ${t.status}  priority: ${t.priority ?? '-'}  authorized: ${t.authorized}`,
    `labels: ${t.labels.join(', ') || '-'}  deps: ${t.dependencies.join(', ') || '-'}  parent: ${t.parent ?? '-'}`,
    `branch: ${t.branch ?? '-'}  provenance: ${t.provenance}  workflow: ${t.workflow ?? 'default'}`, `version: ${t.version}`];
  if (t.job !== undefined) out.push(t.job ? `job: ${t.job.command} (ref ${t.job.ref}, ${t.job.wallMinutes} min${t.job.exclusive ? ', exclusive' : ''})` : 'job: (invalid spec in the meta block)');
  if (t.regressionOf) out.push(`regression of: ${t.regressionOf}`);
  if (t.description) out.push('', t.description);
  if (t.acceptanceCriteria.length) out.push('', ...t.acceptanceCriteria.map((a, i) => `[${a.done ? 'x' : ' '}] #${i + 1} ${a.text}`));
  if (t.notes) out.push('', 'notes:', t.notes);
  return out.join('\n');
}

/** The goals view for `backlog goals`: the runtime's goals copy, the marks, and the backlog for the retrospective check. */
async function loadGoals(tasks?: Task[] | null): Promise<GoalsView & { path: string }> {
  const paths = runtimePaths();
  const path = runtimeGoalsPath(paths.configJson);
  const text = readGoalsText(path);
  const cfg = await loadRuntimeConfig();
  const list = tasks ?? (text === null ? null : await openBacklog(cfg, { idempotency: idempotencyStore }).listTasks());
  return { path, ...goalsView(text, readGoalsState(paths.state), list, blockContext(goalsDb?.() ?? null, cfg), readAdoptedGoals(paths.state)) };
}

function blockLine(b: BlockedGoal, skipped: boolean): string {
  const poll = b.poll?.choice === 'overnight' ? `scheduled overnight from ${b.poll.notBefore}` : b.poll?.choice === 'run-now' ? 'approved to run now' : b.poll ? 'owner asked' : '';
  const job = b.job ? `: ${b.job.title} (~${Math.round(b.job.wallMinutes / 6) / 10} h${b.job.exclusive ? ', exclusive' : ''}${poll ? `; ${poll}` : ''}${b.taskId ? `; ${b.taskId}` : ''})` : '';
  return `${b.goalId.padEnd(24)} blocked ${b.reason}${skipped ? ' (skipped by owner)' : ''}${job} - ${b.detail}`;
}

/** Idle time with open goals since the last retrospective (Decision 18.3), for the retrospective; null without the runtime DB. */
function retroIdle(v: GoalsView): Omit<IdleSummary, 'current'> | null {
  let db: ReturnType<typeof openDb> | null = null;
  try {
    db = openDb(runtimePaths().db);
    const { current: _c, ...s } = idleSummary(db, v.retro?.last?.at ?? new Date(0).toISOString(), new Date());
    return s;
  } catch { return null; } finally { db?.close(); }
}

/** Task outcome aggregates since the last retrospective (Decision 19); null without the runtime DB. */
function retroOutcomes(v: GoalsView, tasks: Task[] | null): OutcomeAggregate | null {
  let db: ReturnType<typeof openDb> | null = null;
  try {
    db = openDb(runtimePaths().db);
    return outcomeAggregate(db, v.retro?.last?.at ?? new Date(0).toISOString(), tasks);
  } catch { return null; } finally { db?.close(); }
}

/** The weekly review (Decision 29) with the outcomes since the last one; null without the runtime DB. */
async function reviewView(tasks: Task[] | null): Promise<ReviewStatus | null> {
  const s = routineSettings(await loadRuntimeConfig());
  try { return reviewStatus(requireGoalsDb(), s, readGoalsState(runtimePaths().state).review, new Date(), tasks); } catch { return null; }
}

type GoalsListView = Omit<GoalsView, 'retro'> & { fleet?: FleetSnapshot | null; review?: ReviewStatus | null; retro: (NonNullable<GoalsView['retro']> & { outcomes?: OutcomeAggregate | null }) | null; idle?: Omit<IdleSummary, 'current'> | null };

export function humanGoalsList(v: GoalsListView): string {
  if (!v.present) return 'No goals file (the owner writes goals.md next to the project config; `minions start` copies it in).';
  const out = v.goals.map((g) => `${g.id.padEnd(24)} ${g.status.padEnd(7)}${g.mark ? ' (marked)' : '         '} ${g.title}${g.source === 'adopted' ? ' (adopted from Telegram)' : ''}${g.measure ? `\n${' '.repeat(34)}measure: ${g.measure}` : ''}`);
  for (const b of v.blocked) out.push(blockLine(b, false));
  for (const b of v.skipped) out.push(blockLine(b, true));
  for (const p of v.proposals ?? []) out.push(`proposal ${p.id} (${p.session}, ${p.at}): ${p.drafts.map((d) => d.title).join(' | ')}`);
  if (v.exhausted) out.push(`planning found nothing worthwhile left at ${v.exhausted.at} for ${v.exhaustedGoals.join(', ')}: ${v.exhausted.reason}`);
  if (v.retro) out.push(`retrospective: ${v.retro.due ? 'due' : 'not due'} (${v.retro.doneSince} task(s) done${v.retro.goalsDoneSince ? `, ${v.retro.goalsDoneSince} goal(s) done` : ''} since ${v.retro.last?.at ?? 'the start'})`);
  const idle = v.idle ? IDLE_REASONS.filter((r) => v.idle!.minutes[r]).map((r) => `${r} ${formatMinutes(v.idle!.minutes[r]!)}`) : [];
  if (idle.length) out.push(`idle with open goals since the last retrospective: ${idle.join(', ')}`);
  const outcomes = v.retro?.outcomes ? outcomeLine(v.retro.outcomes) : null;
  if (outcomes) out.push(`task outcomes since the last retrospective: ${outcomes}`);
  const review = v.review ? humanReview(v.review) : null;
  if (review) out.push(review);
  return out.join('\n') || '(no goals)';
}

// ---------------------------------------------------------------- compact listing

/** Fields `--compact` keeps for `backlog list|ready` (coordinator reads without full descriptions). */
export const COMPACT_FIELDS = ['id', 'title', 'status', 'priority', 'dependencies'] as const;
export const TASK_FIELDS: readonly (keyof Task)[] = ['id', 'locator', 'title', 'description', 'acceptanceCriteria', 'status', 'priority',
  'dependencies', 'parent', 'externalLinks', 'labels', 'authorized', 'branch', 'commits', 'provenance', 'version', 'milestone', 'workflow', 'job', 'regressionOf'];

/** Resolves `--fields a,b` / `--compact` into a field list (undefined = full tasks). Unknown fields are an error. */
export function selectFields(o: { fields?: string; compact?: boolean }): (keyof Task)[] | undefined {
  if (o.fields === undefined) return o.compact ? [...COMPACT_FIELDS] : undefined;
  const fields = o.fields.split(',').map((f) => f.trim()).filter(Boolean);
  const unknown = fields.filter((f) => !(TASK_FIELDS as readonly string[]).includes(f));
  if (unknown.length || !fields.length) {
    throw new MinionsError('PRECONDITION', `Unknown task field(s) in --fields: ${unknown.join(', ') || '(none given)'}.`, `Allowed: ${TASK_FIELDS.join(', ')}.`);
  }
  return [...new Set(fields)] as (keyof Task)[];
}

/** Keeps only the selected fields of each task (all fields when `fields` is undefined). */
export function projectTasks(tasks: Task[], fields?: readonly (keyof Task)[]): Partial<Task>[] {
  if (!fields) return tasks;
  return tasks.map((t) => Object.fromEntries(fields.filter((f) => f in t).map((f) => [f, t[f]])) as Partial<Task>);
}


// ---------------------------------------------------------------- commands

/** Registers backlog commands on the root program. */
export function register(program: Command): void {
  const bl = program.command('backlog').description('Query and edit the task backlog (runtime only)');

  const FIELDS_HELP = `JSON output keeps only these task fields (comma-separated; e.g. ${COMPACT_FIELDS.join(',')})`;
  const COMPACT_HELP = `same as --fields ${COMPACT_FIELDS.join(',')}`;

  bl.command('ready').description('List tasks ready to start (priority order)')
    .option('--limit <n>', 'maximum number of tasks', '10')
    .option('--fields <list>', FIELDS_HELP)
    .option('--compact', COMPACT_HELP)
    .action(action(async (opts: { limit: string; fields?: string; compact?: boolean }, cmd: Command) => {
      requireMode('runtime');
      const limit = Number(opts.limit);
      if (!Number.isInteger(limit) || limit < 0) throw new MinionsError('PRECONDITION', `--limit must be a non-negative integer (got ${opts.limit})`);
      const fields = selectFields(opts);
      const { cfg, backlog } = await open();
      const ctx = await readyContext();
      const tasks = ctx.paused ? [] : await backlog.listReady(limit, ctx.leased, scopeOf(cfg), dependencyDoneStatuses(cfg));
      emit({ paused: ctx.paused, tasks: projectTasks(tasks, fields) }, { json: globalOpts(cmd).json, human: (d) => (d.paused ? 'Starts are paused.\n' : '') + lines(tasks) });
    }));

  bl.command('list').description('List all tasks')
    .option('--fields <list>', FIELDS_HELP)
    .option('--compact', COMPACT_HELP)
    .action(action(async (opts: { fields?: string; compact?: boolean }, cmd: Command) => {
      requireMode('runtime');
      const fields = selectFields(opts);
      const { backlog } = await open();
      const tasks = await backlog.listTasks();
      emit({ tasks: projectTasks(tasks, fields) }, { json: globalOpts(cmd).json, human: () => lines(tasks) });
    }));

  bl.command('show <id>').description('Show one task, with its notes (the most recent ~8 KB) and the files its workers left in its artifacts dir')
    .action(action(async (id: string, _opts: unknown, cmd: Command) => {
      requireMode('runtime');
      const { backlog } = await open();
      const task = scrubTask(await backlog.getTask(id));
      const artifacts = await listArtifacts(runtimePaths(), task.id);
      emit({ ...task, ...(artifacts.length ? { artifacts } : {}) }, { json: globalOpts(cmd).json,
        human: (t) => [detail(t), ...(artifacts.length ? ['', 'artifacts:', ...artifacts.map(displayText)] : [])].join('\n') });
    }));

  bl.command('create').description('Create a task (idempotent by --key)')
    .requiredOption('--title <title>', 'task title')
    .option('--description <text>', 'description text')
    .option('--description-file <file>', 'read the description from a file ("-" = stdin)')
    .option('--ac <text>', 'acceptance criterion (repeatable)', collect)
    .option('--priority <p>', 'high | medium | low')
    .option('--dep <id>', 'dependency task id (repeatable)', collect)
    .option('--parent <id>', 'parent task id')
    .option('--label <label>', 'label (repeatable)', collect)
    .option('--status <status>', 'initial status (default idea)')
    .option('--provenance <p>', PROVENANCES.join(' | '))
    .option('--workflow <name>', 'named workflow from config (default: the default workflow)')
    .option('--job <json>', 'make it a job task: a command the runtime runs detached (no worker), e.g. \'{"command":"npm run bench","ref":"base","wallMinutes":120,"exclusive":true}\'; adds label job; queue it with `minions work job start <id>`')
    .option('--regression-of <taskId>', REGRESSION_HELP)
    .option('--owner-approved', OWNER_APPROVED_HELP)
    .requiredOption('--key <idempotencyKey>', 'idempotency key; repeating it returns the existing task')
    .action(action(async (o: { title: string; description?: string; descriptionFile?: string; ac?: string[]; priority?: string;
      dep?: string[]; parent?: string; label?: string[]; status?: string; provenance?: string; workflow?: string; job?: string; regressionOf?: string; key: string }, cmd: Command) => {
      requireMode('runtime');
      const job = o.job !== undefined ? parseJobSpec(o.job) : undefined;
      if (job && o.workflow !== undefined) throw new MinionsError('PRECONDITION', 'A job task has no workflow: use --job or --workflow, not both.');
      if (o.description !== undefined && o.descriptionFile !== undefined) throw new MinionsError('PRECONDITION', 'Use --description or --description-file, not both');
      const description = o.descriptionFile !== undefined ? await readTextFile(o.descriptionFile) : o.description;
      const scrub = secretScrub();
      const input = {
        title: scrub.text(o.title), description: description === undefined ? undefined : scrub.text(description),
        acceptanceCriteria: o.ac?.map(scrub.text), dependencies: o.dep, parent: o.parent,
        labels: job || o.regressionOf !== undefined
          ? [...new Set([...(o.label ?? []), ...(job ? [JOB_LABEL] : []), ...(o.regressionOf !== undefined ? [REGRESSION_LABEL] : [])])] : o.label,
        priority: oneOf('priority', o.priority, PRIORITIES), status: oneOf<TaskStatus>('status', o.status, TASK_STATUSES),
        provenance: oneOf('provenance', o.provenance, PROVENANCES), idempotencyKey: o.key,
      };
      assertIntakeOpen(input, await intakePaused());
      const { cfg, backlog } = await open();
      const workflow = o.workflow !== undefined ? { workflow: checkWorkflowName(cfg, o.workflow) } : {};
      const regression = o.regressionOf !== undefined ? { regressionOf: await checkRegressionOf(backlog, o.regressionOf) } : {};
      const r = await backlog.createTask({ ...input, ...workflow, ...(job ? { job } : {}), ...regression });
      emit({ ...r, ...redactedFlag(scrub) }, { json: globalOpts(cmd).json, human: (d) => `${d.created ? 'Created' : 'Exists'} ${d.task.id}: ${d.task.title}` });
    }));

  bl.command('update <id>').description('Update a task (optimistic concurrency via --expected-version)')
    .requiredOption('--expected-version <v>', 'version from `backlog show`')
    .option('--status <status>', 'new status')
    .option('--title <title>', 'new title')
    .option('--priority <p>', 'high | medium | low')
    .option('--label <label>', 'replace labels (repeatable)', collect)
    .option('--description-file <file>', 'replace the description from a file ("-" = stdin)')
    .option('--branch <branch>', 'record the task branch')
    .option('--workflow <name>', 'assign a named workflow from config (only between stages)')
    .option('--regression-of <taskId>', REGRESSION_HELP)
    .option('--owner-approved', OWNER_APPROVED_HELP)
    .action(action(async (id: string, o: { expectedVersion: string; status?: string; title?: string; priority?: string;
      label?: string[]; descriptionFile?: string; branch?: string; workflow?: string; regressionOf?: string }, cmd: Command) => {
      requireMode('runtime');
      const patch: Parameters<BacklogAdapter['updateTask']>[2] = {};
      const scrub = secretScrub();
      const status = oneOf<TaskStatus>('status', o.status, TASK_STATUSES);
      const priority = oneOf('priority', o.priority, PRIORITIES);
      if (status) patch.status = status;
      if (priority) patch.priority = priority;
      if (o.title !== undefined) patch.title = scrub.text(o.title);
      if (o.label) patch.labels = o.label;
      if (o.branch !== undefined) patch.branch = o.branch;
      if (o.descriptionFile !== undefined) patch.description = scrub.text(await readTextFile(o.descriptionFile));
      const { cfg, backlog } = await open();
      if (o.workflow !== undefined) {
        patch.workflow = checkWorkflowName(cfg, o.workflow);
        // Only between stages (D5): a running stage keeps the workflow it was claimed under.
        const task = await backlog.getTask(id);
        if ((await readyContext()).leased.has(task.id)) {
          throw new MinionsError('CONFLICT', `Task ${task.id} has an active stage; change its workflow between stages.`, 'Wait for the running stage to be recorded or released.');
        }
      }
      if (o.regressionOf !== undefined) {
        patch.regressionOf = await checkRegressionOf(backlog, o.regressionOf, id);
        patch.labels = [...new Set([...(patch.labels ?? (await backlog.getTask(id)).labels), REGRESSION_LABEL])];
      }
      const t = await backlog.updateTask(id, o.expectedVersion, patch);
      emit({ ...t, ...redactedFlag(scrub) }, { json: globalOpts(cmd).json, human: (d) => `Updated ${d.id} (version ${d.version.slice(0, 12)})` });
    }));

  bl.command('note <id>').description('Append an implementation note (text from --text or stdin)')
    .option('--text <text>', 'note text')
    .action(action(async (id: string, o: { text?: string }, cmd: Command) => {
      requireMode('runtime');
      const scrub = secretScrub();
      const text = scrub.text(o.text ?? (await readStdin()));
      const { backlog } = await open();
      await backlog.addNote(id, text);
      emit({ id, noted: true, ...redactedFlag(scrub) }, { json: globalOpts(cmd).json, human: () => `Noted ${id}${scrub.redacted ? ' (credential-shaped text redacted)' : ''}` });
    }));

  // Standing goals (docs/design/autonomy.md Decision 16): the owner writes them, the coordinator marks them.
  const goals = bl.command('goals').description('The owner\'s standing goals (goals.md next to the project config, copied in by the host) with your marks, and whether a retrospective is due')
    .action(action(async (_opts: unknown, cmd: Command) => {
      requireMode('runtime');
      const tasks = await (await open()).backlog.listTasks().catch(() => null); // unreadable: loadGoals reports it when it needs the backlog
      const g = await loadGoals(tasks);
      const v: GoalsListView = { ...g, retro: g.retro ? { ...g.retro, outcomes: retroOutcomes(g, tasks) } : null, idle: g.present ? retroIdle(g) : null, review: await reviewView(tasks), fleet: readFleet(runtimePaths().configJson) };
      emit(v, { json: globalOpts(cmd).json, human: humanGoalsList });
    }));
  goals.command('set <id> <status>').description(`Mark a goal ${GOAL_STATUSES.join(' | ')} (the owner's own Status line wins once they change it)`)
    .requiredOption('--reason <text>', 'why (e.g. the measurement that meets the goal)')
    .action(action(async (id: string, status: string, o: { reason: string }, cmd: Command) => {
      requireMode('runtime');
      const st = oneOf<GoalStatus>('status', status, GOAL_STATUSES)!;
      await withGoalsLock(runtimePaths().state, async () => {
      const v = await loadGoals();
      const g = v.goals.find((x) => x.id === id);
      if (!g) throw new MinionsError('NOT_FOUND', `No goal "${id}"${v.present ? '' : ' (no goals file)'}.`, `Goals: ${v.goals.map((x) => x.id).join(', ') || 'none'}.`);
      const state = readGoalsState(runtimePaths().state);
      const at = new Date().toISOString();
      if (st === g.fileStatus) delete state.marks[id]; else state.marks[id] = { status: st, fileStatus: g.fileStatus, at, reason: o.reason.slice(0, 500) };
      state.log.push({ at, what: `set ${st}`, id, reason: o.reason.slice(0, 500) });
      await writeGoalsState(runtimePaths().state, state);
      emit({ id, status: st, fileStatus: g.fileStatus }, { json: globalOpts(cmd).json, human: () => `Goal ${id}: ${st}${st !== g.fileStatus ? ` (the goals file says ${g.fileStatus}; tell the owner)` : ''}` });
      });
    }));
  goals.command('record <what> [goalId]').description('Record `idle` (nothing worthwhile left for the open goals that are not blocked: no planning wake for them until the goals change), `blocked <goalId>` (a worthwhile next step exists but cannot start: --reason compute|owner|other; compute asks the owner Run now / Schedule overnight / Skip), `retro` (a retrospective ran) or `review` (the weekly review ran)')
    .option('--reason <text>', 'idle: why nothing is left; retro: a one-line summary; blocked: compute | owner | other (required for these); review: an optional summary')
    .option('--finding <path>', 'review: the finding file the review filed (repository path)')
    .option('--detail <text>', 'blocked: what the step is and why it cannot start')
    .option('--job <json>', 'blocked compute: the job spec {command, ref: base|task:<id>, wallMinutes, exclusive, resultFile?, restartable?}')
    .option('--job-title <text>', 'blocked compute: the job in a few words (shown to the owner)')
    .option('--question <key>', 'blocked owner: the outbox key of the question you asked (the block lapses once it is answered)')
    .action(action(async (what: string, goalId: string | undefined, o: { reason?: string; finding?: string; detail?: string; job?: string; jobTitle?: string; question?: string }, cmd: Command) => {
      requireMode('runtime');
      const kind = oneOf('record', what, ['idle', 'retro', 'blocked', 'review'] as const)!;
      if (kind !== 'review' && o.finding !== undefined) throw new MinionsError('PRECONDITION', '--finding is only used with `record review`.');
      if (kind !== 'review' && o.reason === undefined) throw new MinionsError('PRECONDITION', `\`record ${kind}\` needs --reason <text>.`);
      const given = o.reason ?? '';
      if (kind === 'blocked') {
        if (!goalId) throw new MinionsError('PRECONDITION', 'Name the goal: `minions backlog goals record blocked <goalId> --reason compute|owner|other --detail <text>`.');
        const reason = oneOf<BlockReason>('reason', given, BLOCK_REASONS)!;
        if (!o.detail?.trim()) throw new MinionsError('PRECONDITION', 'A block needs --detail: the next step and why it cannot start.');
        const paths = runtimePaths();
        const r = await recordBlocked({ db: requireGoalsDb(), cfg: await loadRuntimeConfig(), state: paths.state, text: readGoalsText(runtimeGoalsPath(paths.configJson)) },
          { goalId, reason, detail: o.detail, job: o.job, jobTitle: o.jobTitle, question: o.question, session: process.env.MINIONS_SESSION?.trim() || null });
        emit(r, { json: globalOpts(cmd).json, human: (d) => `Recorded: goal ${d.goalId} blocked (${d.reason}).${d.skipped ? ' The owner already skipped this job for the goal as it is: find another step, or record the goal exhausted.' : d.poll ? (d.poll.created ? ` Asked the owner (${d.poll.key}).` : ` The owner was already asked (${d.poll.key}).`) : ''}` });
        return;
      }
      if (goalId) throw new MinionsError('PRECONDITION', `\`record ${kind}\` takes no goal id.`);
      if (kind === 'review') {
        await withGoalsLock(runtimePaths().state, async () => {
          const state = readGoalsState(runtimePaths().state);
          const now = new Date();
          const { landedSince } = reviewStatus(requireGoalsDb(), routineSettings(await loadRuntimeConfig()), state.review, now);
          state.review = { at: now.toISOString(), landed: landedSince, finding: o.finding?.trim().slice(0, 500) || null };
          state.log.push({ at: state.review.at, what: 'record review', reason: given.slice(0, 500) });
          await writeGoalsState(runtimePaths().state, state);
          emit({ recorded: kind, ...state.review }, { json: globalOpts(cmd).json, human: (d) => `Recorded the review (${d.landed} task(s) landed since the one before).` });
        });
        return;
      }
      const { backlog } = await open();
      const tasks = kind === 'retro' ? await backlog.listTasks() : null;
      // Under the goals lock: an adoption meanwhile changes the hash, so `idle` never covers a goal it did not see.
      await withGoalsLock(runtimePaths().state, async () => {
      const v = await loadGoals(tasks);
      const state = readGoalsState(runtimePaths().state);
      const at = new Date().toISOString();
      const reason = given.slice(0, 500);
      const blocked = v.blocked.map((b) => b.goalId);
      if (kind === 'idle') {
        if (!v.hash) throw new MinionsError('PRECONDITION', 'There is no goals file: nothing to plan for.', 'The owner adds goals.md next to the project config and runs `minions start`.');
        // Only the open goals that are not blocked: a blocked goal is never recorded exhausted.
        state.exhausted = { hash: v.hash, at, reason, goals: v.goals.filter((g) => g.status === 'open' && !blocked.includes(g.id)).map((g) => g.id) };
      } else state.retro = { at, done: tasks!.filter((t) => t.status === 'done').length, summary: reason };
      state.log.push({ at, what: `record ${kind}`, reason });
      await writeGoalsState(runtimePaths().state, state);
      const goalsOut = kind === 'idle' ? { exhausted: state.exhausted!.goals!, blocked } : {};
      emit({ recorded: kind, at, ...goalsOut }, { json: globalOpts(cmd).json, human: () => (kind === 'idle'
        ? `${state.exhausted!.goals!.length ? `Recorded: nothing worthwhile left for ${state.exhausted!.goals!.join(', ')}; no planning wake for them until the goals change.` : `Recorded: ${blocked.length ? 'all open goals are blocked' : 'there are no open goals'}; nothing recorded exhausted.`}${blocked.length ? ` Blocked (not exhausted): ${blocked.join(', ')}.` : ''}`
        : 'Recorded the retrospective.') });
      });
    }));
  goals.command('answer <goalId> <choice>').description(`Apply the owner's answer to a goal's compute poll: ${COMPUTE_CHOICES.join(' | ')} (run-now and overnight create the job task once; skip is remembered and the job never asked again for the goal as it is)`)
    .action(action(async (goalId: string, choice: string, _o: unknown, cmd: Command) => {
      requireMode('runtime');
      const c = oneOf<ComputeChoice>('choice', choice, COMPUTE_CHOICES)!;
      const paths = runtimePaths();
      const r = await answerCompute({ db: requireGoalsDb(), cfg: await loadRuntimeConfig(), state: paths.state, text: readGoalsText(runtimeGoalsPath(paths.configJson)), backlog: async () => (await open()).backlog }, goalId, c);
      emit(r, { json: globalOpts(cmd).json, human: (d) => `Goal ${d.goalId}: ${d.choice}${d.task ? ` -> ${d.task.id} (${d.created ? 'created' : 'exists'})${d.record.poll?.notBefore ? `, not before ${d.record.poll.notBefore}` : ''}` : ' (remembered: not asked again)'}` });
    }));

  // Goals from the owner's raw ideas (docs/design/autonomy.md Decision 20): the coordinator drafts, the owner's vote adds.
  goals.command('propose').description('Propose 2-3 drafts of a goal from the owner\'s idea: the runtime posts the drafts and a poll (None of these last) in the session\'s thread; the owner\'s vote adds the goal')
    .requiredOption('--draft <json>', 'a draft {"title": "<= 60 characters", "text": "2-4 lines", "measure": "how it is measured"} (repeat 2-3 times)', (v: string, prev: string[] = []) => [...prev, v])
    .option('--replaces <id>', 'the existing goal the drafts replace')
    .requiredOption('--session <key>', 'the proposing session (thread:<id>, general or task:<id>): the poll goes to its thread')
    .action(action(async (o: { draft: string[]; replaces?: string; session: string }, cmd: Command) => {
      requireMode('runtime');
      refuseWorker('propose');
      const paths = runtimePaths();
      const r = await proposeGoal({ db: requireGoalsDb(), cfg: await loadRuntimeConfig(), state: paths.state, text: readGoalsText(runtimeGoalsPath(paths.configJson)) },
        { drafts: o.draft, replaces: o.replaces, session: o.session, worker: isWorkerCaller() });
      emit(r, { json: globalOpts(cmd).json, human: (d: typeof r) => `Proposed ${d.proposalId}: ${d.drafts.map((x, i) => `${i + 1}. ${x.title}`).join('; ')}. The poll (${d.questionKey}) goes to ${d.session}; the owner's vote adds the goal.${d.closed.length ? ` Closed: ${d.closed.join(', ')}.` : ''}` });
    }));
  goals.command('adopt <voteRef>').description('Re-apply an owner\'s recorded poll vote to its goal proposal (only when the gateway\'s apply failed; idempotent; takes no title or text)')
    .option('--proposal <id>', 'the proposal the vote must answer')
    .action(action(async (voteRef: string, o: { proposal?: string }, cmd: Command) => {
      requireMode('runtime');
      refuseWorker('adopt');
      const r = await adoptGoal({ db: requireGoalsDb(), state: runtimePaths().state }, voteRef, o.proposal);
      emit(r, { json: globalOpts(cmd).json, human: (d: typeof r) => `Vote ${d.voteId} on proposal ${d.proposalId}: ${d.outcome}${d.goal ? ` (${d.goal.id})` : ''}` });
    }));
  goals.command('proposals').description('Open goal proposals (for the session\'s handoff note)')
    .action(action(async (_o: unknown, cmd: Command) => {
      requireMode('runtime');
      const { proposals } = await loadGoals();
      emit({ proposals }, { json: globalOpts(cmd).json, human: () => proposals.map((p) => `${p.id} (${p.session}, ${p.at}${p.replaces ? `, replaces ${p.replaces}` : ''}): ${p.drafts.map((x, i) => `${i + 1}. ${x.title}`).join('; ')}`).join('\n') || '(no open proposals)' });
    }));
  goals.command('adopted').description('Goals adopted from owner votes (goals-adopted.json); --mark-exported records that the host appended them to the owner\'s goals source')
    .option('--mark-exported <ids...>', 'mark these adopted goal ids exported (the host, after appending them)')
    .action(action(async (o: { markExported?: string[] }, cmd: Command) => {
      requireMode('runtime');
      const state = runtimePaths().state;
      if (o.markExported?.length) {
        refuseWorker('adopted --mark-exported');
        const r = await markAdoptedExported(state, o.markExported);
        emit(r, { json: globalOpts(cmd).json, human: (d: typeof r) => `Marked exported: ${d.marked.join(', ') || 'none'}${d.unknown.length ? `; unknown: ${d.unknown.join(', ')}` : ''}` });
        return;
      }
      const adopted = readAdoptedGoals(state);
      emit({ adopted }, { json: globalOpts(cmd).json, human: () => adopted.map((a) => `${a.id.padEnd(24)} ${a.exportedAt ? `exported ${a.exportedAt}` : 'not exported'} ${a.title}${a.replaces ? ` (replaces ${a.replaces})` : ''}`).join('\n') || '(no adopted goals)' });
    }));

  bl.command('maturity').description('Test maturity per component (src/<dir>, src root, packages/<name>): the landed tasks that touched it in the window, and active or stable (config testing.maturity)')
    .action(action(async (_opts: unknown, cmd: Command) => {
      requireMode('runtime');
      const { cfg, backlog } = await open();
      const report = await maturityReport(workspaceLayout().repo, cfg, new Date(), teamRecord(requireGoalsDb()));
      // Branch -> task id from the backlog; a branch no task records keeps its name.
      const ids = new Map((await backlog.listTasks()).map((t) => [t.branch, t.id]));
      const components = report.components.map((c) => ({ ...c, tasks: c.tasks.map((b) => ids.get(BRANCH_PREFIX + b) ?? b) }));
      emit({ ...report, components }, { json: globalOpts(cmd).json, human: (d: typeof report) =>
        d.components.map((c) => `${c.name.padEnd(28)} ${c.class.padEnd(7)} ${c.source.padEnd(7)} ${c.tasks.length} task(s) in ${d.windowDays} days`).join('\n') || '(no components)' });
    }));

  bl.command('export').description('Export all tasks as JSON')
    .action(action(async (_opts: unknown, cmd: Command) => {
      requireMode('runtime');
      const { backlog } = await open();
      const tasks = await backlog.exportTasks();
      emit({ tasks }, { json: globalOpts(cmd).json, human: (d) => JSON.stringify(d.tasks, null, 2) });
    }));
}
