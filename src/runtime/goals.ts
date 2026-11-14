// Standing goals (docs/design/autonomy.md Decision 16): the owner's measurable objectives, and the coordinator's
// marks on them.
//
// - The owner writes `goals.md` next to the project config (shared: `<repo>/.minions/goals.md`; private: the project
//   dir). The host copies it into the runtime config dir at start, upgrade and every settings change, like the role
//   prompt files: the runtime reads only that host-resolved copy (`/opt/minions/config/goals.md`, read-only), so a
//   worker branch that edits `.minions/goals.md` changes nothing.
// - Format: one `## <title>` heading per goal, free text under it, and optional `Status: open|done|paused` and
//   `Measure: <how it is measured>` lines. Text before the first `## ` heading is an introduction. Tolerant: an
//   unknown status reads as open, and nothing in the file is ever an error.
// - The coordinator cannot edit the file. Its marks (`minions backlog goals set`), the "nothing worthwhile left"
//   record that stops planning wakes, and the last retrospective live in `<state>/goals.json`. A mark applies while the
//   goal's own status line is what it was when the mark was made: an owner edit of that line wins.
// - A plan pass ends each open goal planned, met, blocked or exhausted (Decision 18.2). A `blocked` record (reason
//   compute | owner | other) says a worthwhile next step exists but cannot start; a blocked goal is never reported
//   exhausted, and only exhausted means "nothing to do". A record lapses when the goal's text or status changes, when
//   its job task ends, when the owner answers its question, or (`other`) after routine.blockedRecheckHours. A compute
//   step the owner declined (`skips`) is never asked again for the same goal and job.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Task, TaskStatus } from '../backlog/types.js';
import { atomicWrite, sha256 } from '../core/fsutil.js';

export const GOALS_FILE = 'goals.md';
export const GOAL_STATUSES = ['open', 'done', 'paused'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];
/** The runtime reads at most this much of the goals file. */
export const GOALS_MAX_BYTES = 64 * 1024;
export const MAX_GOALS = 50;
const BODY_MAX = 4000;
/** A retrospective is due after this many tasks landed (done) since the last one, or after a goal was marked done. */
export const RETRO_EVERY_DONE = 10;
const LOG_MAX = 50;

/** Statuses that keep the team busy: work the dispatcher can start, runs or lands. `idea`, `blocked`, `awaiting-human` and the end states do not. */
export const QUEUED_STATUSES: ReadonlySet<TaskStatus> = new Set(['ready', 'implementing', 'testing', 'reviewing', 'changes-requested', 'awaiting-ci', 'merging']);

export interface Goal {
  id: string;
  title: string;
  /** Effective status: the coordinator's mark when it applies, else the file's. */
  status: GoalStatus;
  /** The status line of the file (open when it has none). */
  fileStatus: GoalStatus;
  /** The `Measure:` (or `Metric:`, `Target:`) line: how the goal is measured; pursue it through experiments. */
  measure: string | null;
  body: string;
  /** The coordinator's mark, when it applies. */
  mark?: GoalMark;
}

export interface GoalMark { status: GoalStatus; fileStatus: GoalStatus; at: string; reason: string }

export const BLOCK_REASONS = ['compute', 'owner', 'other'] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];
export const COMPUTE_CHOICES = ['run-now', 'overnight', 'skip'] as const;
export type ComputeChoice = (typeof COMPUTE_CHOICES)[number];
/** The compute poll's options, in this order. */
export const COMPUTE_OPTIONS: Readonly<Record<ComputeChoice, string>> = { 'run-now': 'Run now', overnight: 'Schedule overnight', skip: 'Skip' };
/** Default hours after which an `other` block lapses (routine.blockedRecheckHours). */
export const BLOCKED_RECHECK_HOURS = 24;

/**
 * The job a compute block drafts (Decision 18.1 spec): the command, what it runs on, its wall-time limit. The job
 * runner (`work job`) owns running it; here it is only validated, fingerprinted and shown to the owner.
 */
export const JobDraftSchema = z.object({
  command: z.string().min(1).max(4096).refine((c) => !c.includes('\0'), 'must not contain NUL'),
  ref: z.string().regex(/^(?:base|task:[A-Za-z0-9][A-Za-z0-9.-]{0,63})$/, 'must be "base" or "task:<id>"'),
  wallMinutes: z.number().int().min(5).max(2880),
  exclusive: z.boolean().default(false),
  resultFile: z.string().min(1).max(500).optional(),
  restartable: z.boolean().optional(),
}).strict();
export type JobDraft = z.infer<typeof JobDraftSchema>;

/** The job's identity for skips and the poll key: its command and the kind of its ref (base or a task head). */
export const jobFingerprint = (j: Pick<JobDraft, 'command' | 'ref'>): string => sha256(`${j.command}\0${j.ref === 'base' ? 'base' : 'task'}`).slice(0, 16);
/** The goal's identity for a block or a skip: a record lapses when the goal's text or status changes. */
export const goalHashOf = (g: Pick<Goal, 'id' | 'title' | 'status' | 'body'>): string => sha256(`${g.id}\0${g.title}\0${g.status}\0${g.body}`).slice(0, 16);
/**
 * The outbox key of a compute poll (and the job task's idempotency key): `compute:<goalId>:<fingerprint>.<goal hash>`,
 * so the same job for an edited goal is a new question and a new task.
 */
export const computeKey = (goalId: string, fingerprint: string, goalHash: string): string => `compute:${goalId}:${fingerprint}.${goalHash.slice(0, 8)}`;

export interface BlockRecord {
  reason: BlockReason; detail: string; at: string;
  goalHash: string;
  /** compute: the drafted job and its fingerprint. */
  job?: { spec: JobDraft; title: string; fingerprint: string };
  /** compute: the poll's outbox key and the owner's choice once answered (overnight: when it may start). */
  poll?: { key: string; askedAt: string; choice?: ComputeChoice; answeredAt?: string; notBefore?: string };
  /** owner: the outbox key of the question asked; the block lapses once it is answered. */
  question?: string;
  /** compute: the owner declined this job (a matching `skips` entry): the goal is plannable again, never re-asked. */
  skipped?: boolean;
  /** The job task created from the owner's choice: the block lapses when it ends. */
  taskId?: string;
}

export interface GoalSkip { goalId: string; fingerprint: string; goalHash: string; at: string }

export interface GoalsState {
  marks: Record<string, GoalMark>;
  /**
   * Planning found nothing worthwhile for the goals as they were (hash): no plan wake until they change. `goals`: the
   * open goals it covered (not the blocked ones); a record without the list covers every open goal not blocked.
   */
  exhausted: { hash: string; at: string; reason: string; goals?: string[] } | null;
  blocked: Record<string, BlockRecord>;
  skips: GoalSkip[];
  /** The last retrospective, with the done-task count at the time. */
  retro: { at: string; done: number; summary: string } | null;
  log: { at: string; what: string; id?: string; reason: string }[];
}

const EMPTY_STATE: GoalsState = { marks: {}, exhausted: null, blocked: {}, skips: [], retro: null, log: [] };

const STATUS_WORDS: Record<string, GoalStatus> = {
  open: 'open', active: 'open', todo: 'open', 'in-progress': 'open', ongoing: 'open',
  done: 'done', met: 'done', complete: 'done', completed: 'done', achieved: 'done', closed: 'done',
  paused: 'paused', hold: 'paused', 'on-hold': 'paused', parked: 'paused', deferred: 'paused',
};
const FIELD = /^\s*(?:[-*]\s+)?(?:\*\*|__)?(status|measure|metric|target)(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*?)\s*$/i;

export const goalStatusOf = (word: string): GoalStatus | null => STATUS_WORDS[word.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/[^a-z-]/g, '')] ?? null;

function slug(title: string): string {
  return title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '') || 'goal';
}

/** Parses the goals Markdown (see the header). Never throws. */
export function parseGoals(text: string): Omit<Goal, 'status' | 'mark'>[] {
  const out: Omit<Goal, 'status' | 'mark'>[] = [];
  const seen = new Map<string, number>();
  let cur: { title: string; lines: string[] } | null = null;
  let fence = false;
  const flush = () => {
    if (!cur || out.length >= MAX_GOALS) return;
    let fileStatus: GoalStatus = 'open';
    let measure: string | null = null;
    for (const l of cur.lines) {
      const m = FIELD.exec(l);
      if (!m) continue;
      const v = m[2]!.replace(/[*_`]+$/g, '').trim();
      if (m[1]!.toLowerCase() === 'status') fileStatus = goalStatusOf(v) ?? goalStatusOf(v.split(/[\s(,;.]/)[0] ?? '') ?? fileStatus;
      else if (v && measure === null) measure = v.slice(0, 300);
    }
    const base = slug(cur.title);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push({ id: n > 1 ? `${base}-${n}` : base, title: cur.title.slice(0, 200), fileStatus, measure, body: cur.lines.join('\n').trim().slice(0, BODY_MAX) });
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = fence ? null : /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { flush(); cur = { title: h[1]!.trim(), lines: [] }; continue; }
    cur?.lines.push(line);
  }
  flush();
  return out;
}

/** The goals with the coordinator's marks applied (a mark applies while the file's status is what it was). */
export function effectiveGoals(parsed: Omit<Goal, 'status' | 'mark'>[], state: GoalsState): Goal[] {
  return parsed.map((g) => {
    const m = state.marks[g.id];
    return m && m.fileStatus === g.fileStatus ? { ...g, status: m.status, mark: m } : { ...g, status: g.fileStatus };
  });
}

/** Identity of the goals as planning saw them: the file text and the effective statuses. */
export const goalsHash = (text: string, goals: Goal[]): string => sha256(text + '\0' + goals.map((g) => `${g.id}=${g.status}`).join(','));

// ---------------------------------------------------------------- files

/** The runtime's copy of the goals file: next to the effective config (`/opt/minions/config/goals.md`). */
export const runtimeGoalsPath = (configJson: string): string => join(dirname(configJson), GOALS_FILE);
export const goalsStatePath = (state: string): string => join(state, 'goals.json');

/** The goals file text (at most GOALS_MAX_BYTES), or null when there is none. */
export function readGoalsText(path: string): string | null {
  try { return readFileSync(path).subarray(0, GOALS_MAX_BYTES).toString('utf8'); } catch { return null; }
}

export function readGoalsState(state: string): GoalsState {
  try {
    const raw = JSON.parse(readFileSync(goalsStatePath(state), 'utf8')) as Partial<GoalsState>;
    return {
      marks: raw.marks && typeof raw.marks === 'object' ? raw.marks : {},
      exhausted: raw.exhausted ?? null,
      blocked: raw.blocked && typeof raw.blocked === 'object' ? raw.blocked : {}, skips: Array.isArray(raw.skips) ? raw.skips : [],
      retro: raw.retro ?? null, log: Array.isArray(raw.log) ? raw.log : [],
    };
  } catch { return structuredClone(EMPTY_STATE); }
}

export async function writeGoalsState(state: string, s: GoalsState): Promise<void> {
  await atomicWrite(goalsStatePath(state), JSON.stringify({ ...s, log: s.log.slice(-LOG_MAX) }, null, 2) + '\n', { mode: 0o600 });
}

// ---------------------------------------------------------------- the view

export interface BlockedGoal {
  goalId: string; title: string; reason: BlockReason; detail: string; at: string;
  job?: { title: string; wallMinutes: number; exclusive: boolean; fingerprint: string };
  poll?: BlockRecord['poll'];
  taskId?: string;
}

export interface GoalsView {
  /** Whether the runtime has a goals file (the host copies it at start). */
  present: boolean;
  goals: Goal[];
  counts: Record<GoalStatus, number>;
  hash: string | null;
  /** The "nothing worthwhile left" record, when it still applies to at least one open goal that is not blocked. */
  exhausted: GoalsState['exhausted'];
  /** The open goals the exhausted record covers: never a blocked one. */
  exhaustedGoals: string[];
  /** Open goals blocked (compute, owner, other) by a record that still applies: not plannable, never exhausted. */
  blocked: BlockedGoal[];
  /** Compute steps the owner skipped: the goal is plannable again (another step, or exhausted), the job never re-asked. */
  skipped: BlockedGoal[];
  retro: { last: GoalsState['retro']; doneSince: number; goalsDoneSince: number; due: boolean } | null;
}

/** What decides whether a block still applies beyond the goal itself (the view's callers know what they can). */
export interface BlockContext {
  now?: Date;
  recheckHours?: number;
  /** Whether an outbox question was answered (owner blocks). */
  answered?: (key: string) => boolean;
}

/** Task statuses that end a block's job task. */
const ENDED: ReadonlySet<TaskStatus> = new Set(['done', 'delivered', 'blocked', 'cancelled']);

/** Whether a block record still applies to the goal (see the header for the lapse rules). */
export function blockApplies(rec: BlockRecord, goal: Goal | undefined, tasks: Pick<Task, 'status'>[] | null | undefined, ctx: BlockContext = {}): boolean {
  if (!goal || goal.status !== 'open' || goalHashOf(goal) !== rec.goalHash) return false;
  if (rec.taskId) {
    const t = (tasks as (Pick<Task, 'status'> & { id?: string })[] | null | undefined)?.find((x) => x.id === rec.taskId);
    if (t && ENDED.has(t.status)) return false;
  }
  if (rec.reason === 'owner' && rec.question && ctx.answered?.(rec.question)) return false;
  if (rec.reason === 'other') {
    const hours = ((ctx.now ?? new Date()).getTime() - Date.parse(rec.at)) / 3600_000;
    if (hours >= (ctx.recheckHours ?? BLOCKED_RECHECK_HOURS)) return false;
  }
  return true;
}

const blockedOf = (g: Goal, r: BlockRecord): BlockedGoal => ({
  goalId: g.id, title: g.title, reason: r.reason, detail: r.detail, at: r.at,
  ...(r.job ? { job: { title: r.job.title, wallMinutes: r.job.spec.wallMinutes, exclusive: r.job.spec.exclusive, fingerprint: r.job.fingerprint } } : {}),
  ...(r.poll ? { poll: r.poll } : {}), ...(r.taskId ? { taskId: r.taskId } : {}),
});

/** Goals, counts and the planning records; `tasks` (the backlog) adds the retrospective check and the job-task lapse. */
export function goalsView(text: string | null, state: GoalsState, tasks?: Pick<Task, 'status'>[] | null, ctx: BlockContext = {}): GoalsView {
  const goals = text === null ? [] : effectiveGoals(parseGoals(text), state);
  const counts = { open: 0, done: 0, paused: 0 };
  for (const g of goals) counts[g.status]++;
  const hash = text === null ? null : goalsHash(text, goals);
  const blocked: BlockedGoal[] = [];
  const skipped: BlockedGoal[] = [];
  for (const g of goals) {
    const r = state.blocked?.[g.id];
    if (!r || !blockApplies(r, g, tasks, ctx)) continue;
    (r.skipped ? skipped : blocked).push(blockedOf(g, r));
  }
  const isBlocked = new Set(blocked.map((b) => b.goalId));
  const rec = state.exhausted && state.exhausted.hash === hash ? state.exhausted : null;
  // A blocked goal is never exhausted: only the open goals the record covered that are not blocked now.
  const exhaustedGoals = rec ? goals.filter((g) => g.status === 'open' && !isBlocked.has(g.id) && (!rec.goals || rec.goals.includes(g.id))).map((g) => g.id) : [];
  const exhausted = exhaustedGoals.length ? rec : null;
  let retro: GoalsView['retro'] = null;
  if (tasks) {
    const done = tasks.filter((t) => t.status === 'done').length;
    const doneSince = done - (state.retro?.done ?? 0);
    const goalsDoneSince = goals.filter((g) => g.status === 'done' && g.mark && (!state.retro || g.mark.at > state.retro.at)).length;
    retro = { last: state.retro, doneSince, goalsDoneSince, due: doneSince >= RETRO_EVERY_DONE || goalsDoneSince > 0 };
  }
  return { present: text !== null, goals, counts, hash, exhausted, exhaustedGoals, blocked, skipped, retro };
}

/** "compute 2, owner 1": the blocked goals by reason. */
export function blockedSummary(blocked: Pick<BlockedGoal, 'reason'>[]): string {
  return BLOCK_REASONS.map((r) => [r, blocked.filter((b) => b.reason === r).length] as const).filter(([, n]) => n).map(([r, n]) => `${r} ${n}`).join(', ');
}

/** One status line: the goal counts. */
export function humanGoals(v: Pick<GoalsView, 'present' | 'counts' | 'exhausted'> & Partial<Pick<GoalsView, 'blocked'>>): string {
  if (!v.present) return 'goals: none (no goals file)';
  const blocked = v.blocked?.length ? `; ${v.blocked.length} blocked (${blockedSummary(v.blocked)})` : '';
  return `goals: ${v.counts.open} open, ${v.counts.done} done, ${v.counts.paused} paused${blocked}${v.exhausted ? `; planning found nothing worthwhile left (${v.exhausted.at})` : ''}`;
}
