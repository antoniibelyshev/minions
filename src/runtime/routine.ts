// The unattended routine pass (docs/design/unattended-delivery.md, phase 1, task-68.2): `minions sync --routine`.
//
// One deterministic pass, no model call anywhere in it:
//   1. the routine lock (meta `routine_lock`, {pid, start}: a dead or reused pid is taken over) and the interval
//      (at most once per half tick unless --force; the watchdog only when the last pass is older than 2 ticks);
//   2. the wake decision (decideWake, a pure function) and its action: the planning (or weekly review, or stall)
//      message to the general session; a stall that outlives its wake is told to the owner (outbox);
//   3. a `routine` event with the counts, the decision and the reasons (`--last` reads it back).
// The autopilot dispatcher runs every stage (docs/design/autonomy.md Decision 10); a hold goes to its task session,
// so only planning and a stalled queue are left for the pass. No claude is ever restarted to wake it
// (docs/design/one-coordinator-context.md, option 1).
// Every external effect (clock, process table, files, sessions) is an injected dependency, so tests run it with a
// fake clock.
import { statSync } from 'node:fs';
import type { MinionsConfig } from '../config/schema.js';
import type { RuntimeDb, RoutineLock } from './db.js';
import { lastOwnerMessageAt } from './coordinator-usage.js';
import { TRANSCRIPT_META } from './context-reset.js';
import { localDate, localDayStart, localStamp, zonedTimeToUtc } from './zoned-time.js';
import { enqueue } from './outbox.js';
import type { StallBlocker } from '../backlog/ready.js';
import { blockedSummary, type GoalsState, type GoalsView } from './goals.js';
import { outcomeAggregate, type OutcomeAggregate, type RegressionLinks } from './outcomes.js';

export const ROUTINE_DEFAULTS = {
  tickMinutes: 15, timezone: 'Europe/Berlin',
  maxPlanWakesPerDay: 4, minPlanGapMinutes: 120, overnight: '01:00-07:00', blockedRecheckHours: 24,
  reviewEveryDays: 7, reviewHour: 8,
} as const;
/** The main transcript must be idle this long before a wake (the prompt cache has expired by then). */
export const IDLE_MINUTES = 10;
/** No wake within this many minutes of an owner message (the task-58 "latest message" window). */
export const OWNER_ACTIVE_MINUTES = 30;
/** The watchdog runs the pass when the last one is older than this many ticks. */
export const WATCHDOG_TICKS = 2;

export const ROUTINE_EVENT = 'routine';
export const WAKE_EVENT = 'routine-wake';
/** A wake for planning (docs/design/autonomy.md Decision 16); also recorded as a WAKE_EVENT, so it counts as a wake. */
export const PLAN_WAKE_EVENT = 'routine-plan-wake';
/** The constant planning prompt: the general session gets it as its message. */
export const PLAN_PROMPT = '/minions:orchestrate plan';
/**
 * A wake for the weekly review (docs/design/autonomy.md Decision 29). The review ends with the plan step, so it is also
 * recorded as a WAKE_EVENT and a PLAN_WAKE_EVENT: it counts for the plan cap and gap.
 */
export const REVIEW_WAKE_EVENT = 'routine-review-wake';
export const REVIEW_PROMPT = '/minions:orchestrate review';
/** The stall message to the general session: the wake step, then the reason (which names the blocking tasks). */
export const STALL_PROMPT = '/minions:orchestrate wake';
/** The stall the last pass saw: {key, wokenAt}. Empty: none. */
const STALL_META = 'routine_stall';
/** A review needs this many landed tasks since the last one. */
export const REVIEW_MIN_LANDED = 3;

export interface RoutineSettings {
  enabled: boolean; tickMinutes: number;
  /** IANA zone of the routine's days (plan wakes per day). */
  timezone: string;
  /** Plan when the queue is empty and a goal is open (default: on in independent mode, off in supervised). */
  planWhenIdle: boolean;
  maxPlanWakesPerDay: number;
  minPlanGapMinutes: number;
  /** The overnight window "HH:MM-HH:MM" in `timezone` (Decision 18.2): when an overnight compute job may start. */
  overnight: string;
  /** Hours after which an `other` goal block lapses. */
  blockedRecheckHours: number;
  /** Days between two reviews (0: no review). */
  reviewEveryDays: number;
  /** The hour of the day in `timezone` from which a review is due. */
  reviewHour: number;
}

/** Effective routine settings: unset = off, every unset field its default (planWhenIdle: by the mode). */
export function routineSettings(cfg: Pick<MinionsConfig, 'routine'> & { mode?: MinionsConfig['mode'] }): RoutineSettings {
  const r = cfg.routine ?? {};
  return {
    enabled: r.enabled === true,
    tickMinutes: r.tickMinutes ?? ROUTINE_DEFAULTS.tickMinutes,
    timezone: r.timezone ?? ROUTINE_DEFAULTS.timezone,
    planWhenIdle: r.planWhenIdle ?? cfg.mode === 'independent',
    maxPlanWakesPerDay: r.maxPlanWakesPerDay ?? ROUTINE_DEFAULTS.maxPlanWakesPerDay,
    minPlanGapMinutes: r.minPlanGapMinutes ?? ROUTINE_DEFAULTS.minPlanGapMinutes,
    overnight: r.overnight ?? ROUTINE_DEFAULTS.overnight,
    blockedRecheckHours: r.blockedRecheckHours ?? ROUTINE_DEFAULTS.blockedRecheckHours,
    reviewEveryDays: r.reviewEveryDays ?? ROUTINE_DEFAULTS.reviewEveryDays,
    reviewHour: r.reviewHour ?? ROUTINE_DEFAULTS.reviewHour,
  };
}

export type RoutineTrigger = 'clock' | 'watchdog' | 'manual';
export const ROUTINE_TRIGGERS: readonly RoutineTrigger[] = ['clock', 'watchdog', 'manual'];

/**
 * Why the general session gets a message: the queue is empty and a goal is open (Decision 16; planReason), or the
 * weekly review is due (Decision 29; reviewReason), or every ready task waits on a blocked one (stallCheck).
 */
export type WakeReason = { kind: 'plan' | 'review' | 'stall'; detail: string };

/** How the coordinator stands, as the pass reads it. */
export interface CoordinatorView {
  /** A live wrapper holds the project coordinator lock. */
  running: boolean;
  /** When the live holder took the lock (running), else null. */
  lockAcquiredAt: string | null;
  /** /state/coordinator-exit.json: how the last wrapper ended. */
  exit: { at: string; code: number; error?: string } | null;
}

export interface WakeInputs {
  now: Date;
  settings: RoutineSettings;
  coordinator: CoordinatorView;
  activeLeases: string[];
  drain: { reason: string } | null;
  startsPaused: boolean;
  budgetExhausted: boolean;
  reasons: WakeReason[];
  /** Last activity of the main session (transcript mtime or the Stop hook's last record; the lock time without one). */
  idleSince: string | null;
  lastOwnerMessageAt: string | null;
  /** Plan wakes today and the last one (a `plan` reason's own cap and gap). */
  planWakesToday?: number;
  lastPlanWakeAt?: string | null;
  /** A stall the coordinator was already woken for (or unreadable stall facts): why there is no reason, not "nothing". */
  stallNote?: string | null;
}

export type WakeDecision =
  | { action: 'none'; why: string }
  /** The planning, review or stall message goes to the general session (never a restart). */
  | { action: 'wake'; why: string };

const minutesSince = (now: Date, at: string | null) => (at ? (now.getTime() - Date.parse(at)) / 60_000 : Infinity);

/**
 * The wake decision (decision 3), pure: the plan or review reason goes to the general session when the coordinator runs and is
 * idle, with no active lease, no drain, starts open, no owner message for 30 minutes, within the budget and the plan
 * cap and gap (a stall has neither: it wakes once). A coordinator that is not running is never started or restarted here.
 */
export function decideWake(i: WakeInputs): WakeDecision {
  const none = (why: string): WakeDecision => ({ action: 'none', why });
  if (!i.settings.enabled) return none('routine.enabled is off');
  const c = i.coordinator;
  if (!c.running) return none('the coordinator is not running: the routine never starts it');
  const reasons = i.reasons;
  if (!reasons.length) return none(i.stallNote ?? 'nothing needs a model');
  if (i.budgetExhausted) return none('the budget is used up: no plan wake');
  const planBlock = reasons.every((r) => r.kind === 'stall') ? null : planCapBlock(i);
  if (planBlock) return none(planBlock);
  if (i.startsPaused) return none('starts are paused');
  if (i.activeLeases.length) return none(`${i.activeLeases.length} active worker lease(s) (${i.activeLeases.join(', ')}): the coordinator is busy`);
  if (i.drain) return none(`a drain is in progress (${i.drain.reason})`);
  const owner = minutesSince(i.now, i.lastOwnerMessageAt);
  if (owner < OWNER_ACTIVE_MINUTES) return none(`the owner wrote ${Math.floor(owner)} min ago (no wake within ${OWNER_ACTIVE_MINUTES} min)`);
  const idle = minutesSince(i.now, i.idleSince);
  if (idle < IDLE_MINUTES) return none(`the coordinator was active ${Math.floor(idle)} min ago (needs ${IDLE_MINUTES} min idle)`);
  const what = `${reasons.length} reason(s): ${reasons.slice(0, 3).map((r) => r.detail).join('; ')}${reasons.length > 3 ? '; …' : ''}`;
  return { action: 'wake', why: what };
}

/** Why a plan reason waits for its own limits (routine.maxPlanWakesPerDay, routine.minPlanGapMinutes), else null. */
function planCapBlock(i: WakeInputs): string | null {
  const today = i.planWakesToday ?? 0;
  if (today >= i.settings.maxPlanWakesPerDay) return `plan wake limit reached (${today}/${i.settings.maxPlanWakesPerDay} today, routine.maxPlanWakesPerDay)`;
  const gap = minutesSince(i.now, i.lastPlanWakeAt ?? null);
  if (gap < i.settings.minPlanGapMinutes) return `last plan wake ${Math.floor(gap)} min ago (routine.minPlanGapMinutes ${i.settings.minPlanGapMinutes})`;
  return null;
}

/** What the pass knows for planning (the CLI reads the goals copy, the goals state and the backlog). */
export interface PlanFacts {
  goals: Pick<GoalsView, 'present' | 'counts' | 'exhausted'> & Partial<Pick<GoalsView, 'exhaustedGoals' | 'blocked'>>;
  /** Tasks the team is busy with: ready, in a stage, waiting for CI or merging (goals.ts QUEUED_STATUSES). */
  queued: number;
  /** `idea` tasks: a planning pass promotes worthwhile ones before inventing new work. */
  ideas: number;
  intakePaused: boolean;
  /** Sessions on: why the general session cannot take a planning message now (pending messages), else null. */
  sessionBusy?: string | null;
}

/**
 * The plan reason (pure): the queue is empty, intake is open, and an open goal is neither blocked (Decision 18.2) nor
 * covered by planning's record that nothing worthwhile is left for the goals as they are. Returns the reason, or why
 * there is none.
 */
export function planReason(f: PlanFacts): { reason: WakeReason | null; why: string } {
  const no = (why: string) => ({ reason: null, why });
  if (!f.goals.present) return no('no goals file');
  if (!f.goals.counts.open) return no(`no open goal (${f.goals.counts.done} done, ${f.goals.counts.paused} paused)`);
  if (f.queued) return no(`${f.queued} task(s) ready or in flight`);
  if (f.intakePaused) return no('intake is paused');
  const blocked = f.goals.blocked ?? [];
  const exhausted = f.goals.exhaustedGoals?.length ?? (f.goals.exhausted ? f.goals.counts.open - blocked.length : 0);
  const plannable = f.goals.counts.open - blocked.length - exhausted;
  if (plannable <= 0) {
    if (!blocked.length) return no(`planning found nothing worthwhile left at ${f.goals.exhausted?.at ?? '?'} (until the goals change)`);
    return no(`all open goals are blocked (${blockedSummary(blocked)})${exhausted ? ' or exhausted' : ''}`);
  }
  if (f.sessionBusy) return no(f.sessionBusy);
  const ideas = f.ideas ? `; ${f.ideas} idea task(s) to weigh first` : '';
  const others = [blocked.length ? `${blocked.length} blocked` : '', exhausted ? `${exhausted} exhausted` : ''].filter(Boolean).join(', ');
  return { reason: { kind: 'plan', detail: `the queue is empty and ${plannable} goal(s) are open${others ? ` (${others} not counted)` : ''}${ideas}: plan the next tasks` }, why: 'plan due' };
}

/** The weekly review as `backlog goals` and `minions status` show it. */
export interface ReviewStatus {
  last: NonNullable<GoalsState['review']> | null;
  /** The earliest time the routine asks for the next review; null when it never does (routine off, reviewEveryDays 0). */
  dueAt: string | null;
  /** Tasks landed since the last review (since the start without one). */
  landedSince: number;
  /** Outcome aggregates since the last review: the finding's numbers. */
  outcomes: OutcomeAggregate;
}

/**
 * The next review: reviewHour on the day `reviewEveryDays` calendar days after the last one (days in the routine's
 * timezone, so the time a review takes never moves the next one later); without a last review, reviewHour today.
 */
export function reviewStatus(db: RuntimeDb, s: RoutineSettings, last: GoalsState['review'], now: Date, tasks: RegressionLinks = null): ReviewStatus {
  let dueAt: string | null = null;
  if (s.enabled && s.reviewEveryDays) {
    const d = last ? localDate(new Date(last.at), s.timezone, s.reviewEveryDays) : localDate(now, s.timezone);
    dueAt = zonedTimeToUtc(d.year, d.month, d.day, s.reviewHour, 0, s.timezone).toISOString();
  }
  const outcomes = outcomeAggregate(db, last?.at ?? new Date(0).toISOString(), tasks);
  return { last: last ?? null, dueAt, landedSince: outcomes.byOutcome.landed, outcomes };
}

export interface ReviewFacts extends Pick<ReviewStatus, 'dueAt' | 'landedSince'>, Pick<PlanFacts, 'intakePaused' | 'sessionBusy'> {}

/** The review reason (pure): due, enough tasks landed, intake open (the review files tasks) and the session free. */
export function reviewReason(f: ReviewFacts, now: Date): { reason: WakeReason | null; why: string } {
  const no = (why: string) => ({ reason: null, why });
  if (!f.dueAt) return no('no review (routine.reviewEveryDays is 0)');
  if (now.getTime() < Date.parse(f.dueAt)) return no(`the next review is due ${f.dueAt}`);
  if (f.landedSince < REVIEW_MIN_LANDED) return no(`${f.landedSince} task(s) landed since the last review (needs ${REVIEW_MIN_LANDED})`);
  if (f.intakePaused) return no('intake is paused');
  if (f.sessionBusy) return no(f.sessionBusy);
  return { reason: { kind: 'review', detail: `the review is due since ${f.dueAt} and ${f.landedSince} task(s) landed since the last one` }, why: 'review due' };
}

/** One status line for the next review (null: the routine never asks for one). */
export function humanReview(r: Pick<ReviewStatus, 'last' | 'dueAt' | 'landedSince'>): string | null {
  if (!r.dueAt) return null;
  return `review: last ${r.last?.at ?? 'never'}; next from ${r.dueAt}, once ${REVIEW_MIN_LANDED} tasks landed (${r.landedSince} since the last)`;
}

// ---------------------------------------------------------------- reasons

/** When the main session last did anything (its transcript), else when its lock was taken. */
export function coordinatorIdleSince(db: Pick<RuntimeDb, 'getMeta'>, c: CoordinatorView, mtime: (path: string) => number | null = fileMtime): string | null {
  if (!c.running) return null;
  type Rec = { path?: string; at?: string } | null;
  let rec: Rec = null;
  try { rec = JSON.parse(db.getMeta(TRANSCRIPT_META) ?? 'null') as Rec; } catch { rec = null; }
  // Only this session's transcript: the Stop hook saw it after the current lock was taken.
  if (!rec?.path || !rec.at || (c.lockAcquiredAt && rec.at < c.lockAcquiredAt)) return c.lockAcquiredAt;
  const m = mtime(rec.path);
  const at = Math.max(Date.parse(rec.at), m ?? 0);
  return new Date(at).toISOString();
}

export function fileMtime(path: string): number | null {
  try { return statSync(path).mtimeMs; } catch { return null; }
}

// ---------------------------------------------------------------- the pass

export interface RoutinePassDeps {
  db: RuntimeDb;
  config: MinionsConfig;
  now: () => Date;
  /** This process (the lock holder) and its start time. */
  pid?: number;
  procStart?: (pid: number) => string | null;
  /** Whether a routine lock holder still runs (pid alive with the recorded start time). */
  lockAlive: (l: RoutineLock) => boolean;
  coordinator: () => Promise<CoordinatorView>;
  /** Active leases as the restart counts them (open process runs included). */
  activeLeases: () => Promise<string[]>;
  budgetExhausted: () => boolean;
  /** An upgrade the host is applying (it starts the coordinator itself): treated like a drain. */
  upgradeInProgress?: () => string | null;
  mtime?: (path: string) => number | null;
  /** Planning (Decision 16): the goals and the queue, read only when the routine may plan. Default: never plans. */
  planFacts?: () => Promise<PlanFacts>;
  /** The weekly review (Decision 29). Default: never reviews. */
  reviewFacts?: () => Promise<ReviewFacts>;
  /** The blocked tasks every ready task waits on while nothing runs (Scheduler.next `stall`). Default: never a stall. */
  stallFacts?: () => Promise<StallBlocker[] | null>;
  /** Hands PLAN_PROMPT, REVIEW_PROMPT or the stall message to the general session. */
  planSession?: (prompt: string) => Promise<string>;
}

export type RoutineSkip = 'disabled' | 'locked' | 'interval' | 'fresh';

export interface RoutineReport {
  ran: boolean;
  skipped?: RoutineSkip;
  why: string;
  trigger: RoutineTrigger;
  at: string;
  /** When the clock runs the next pass (last pass + tickMinutes); null when the routine is off. */
  nextAt: string | null;
  lastAt: string | null;
  durationMs?: number;
  reasons?: WakeReason[];
  /** Why the pass did or did not add a plan reason (null: the routine does not plan). */
  plan?: string | null;
  /** Why the pass did or did not add a review reason (null: the routine is off or the coordinator is not running). */
  review?: string | null;
  decision?: WakeDecision;
  /** What the wake did (queued, or the refusal). */
  outcome?: { ok: boolean; detail: string };
  coordinator: { running: boolean; since: string | null };
}

const plusMinutes = (at: string, m: number) => new Date(Date.parse(at) + m * 60_000).toISOString();
const msg = (e: unknown) => ((e as Error)?.message ?? String(e)).slice(0, 500);

/** Coordinator summary for reports and the watchdog: running since the lock, or down since the exit record. */
const coordinatorLine = (c: CoordinatorView) => ({ running: c.running, since: c.running ? c.lockAcquiredAt : c.exit?.at ?? null });

function drainOrUpgrade(deps: Pick<RoutinePassDeps, 'db' | 'upgradeInProgress'>): { reason: string } | null {
  const d = deps.db.drain();
  if (d) return { reason: d.reason };
  const up = deps.upgradeInProgress?.() ?? null;
  return up ? { reason: `upgrade in progress: ${up}` } : null;
}

export async function runRoutinePass(deps: RoutinePassDeps, opts: { trigger: RoutineTrigger; force?: boolean }): Promise<RoutineReport> {
  const now = deps.now();
  const at = now.toISOString();
  const settings = routineSettings(deps.config);
  const last = deps.db.lastEventOfKind(ROUTINE_EVENT);
  const lastAt = last?.at ?? null;
  const nextAt = settings.enabled ? (lastAt ? plusMinutes(lastAt, settings.tickMinutes) : at) : null;
  const coordinator = await deps.coordinator();
  const base = { trigger: opts.trigger, at, lastAt, nextAt, coordinator: coordinatorLine(coordinator) };
  if (!settings.enabled && opts.trigger !== 'manual') {
    return { ...base, ran: false, skipped: 'disabled', why: 'routine.enabled is off' };
  }
  const age = minutesSince(now, lastAt);
  if (opts.trigger === 'watchdog') {
    if (age < WATCHDOG_TICKS * settings.tickMinutes) return { ...base, ran: false, skipped: 'fresh', why: `the last pass ran ${Math.floor(age)} min ago (the watchdog runs it after ${WATCHDOG_TICKS * settings.tickMinutes} min)` };
  } else if (!opts.force && age < settings.tickMinutes / 2) {
    return { ...base, ran: false, skipped: 'interval', why: `the last pass ran ${Math.floor(age)} min ago (at most once per ${settings.tickMinutes / 2} min; --force runs it anyway)` };
  }
  const pid = deps.pid ?? process.pid;
  const lock = deps.db.acquireRoutineLock(pid, deps.procStart?.(pid) ?? null, deps.lockAlive, now);
  if (!lock) {
    const h = deps.db.routineLock();
    return { ...base, ran: false, skipped: 'locked', why: `another routine pass is running (pid ${h?.pid ?? '?'} since ${h?.at ?? '?'})` };
  }
  try {
    const report: RoutineReport = { ...base, ran: true, why: '' };
    const c = await deps.coordinator();
    report.coordinator = coordinatorLine(c);
    const since = c.running ? coordinatorIdleSince(deps.db, c, deps.mtime) : null;
    const reasons: WakeReason[] = [];
    // One message per pass: a new stall goes first, then a due review, which ends with the plan step.
    const stall = await stallCheck(deps, settings, reasons);
    const stalled = reasons.length > 0;
    report.review = stalled ? 'the queue is stalled' : await reviewCheck(deps, settings, c, reasons);
    const review = !stalled && reasons.length > 0;
    report.plan = stalled ? 'the queue is stalled' : review ? 'the review is due (it ends with the plan step)' : await planCheck(deps, settings, c, reasons);
    const day = localDayStart(deps.now(), settings.timezone);
    const decision = decideWake({
      now: deps.now(), settings, coordinator: c, activeLeases: await deps.activeLeases(), drain: drainOrUpgrade(deps), startsPaused: deps.db.paused().starts,
      budgetExhausted: deps.budgetExhausted(), reasons, idleSince: since, lastOwnerMessageAt: lastOwnerMessageAt(deps.db),
      planWakesToday: deps.db.eventsOfKindSince(PLAN_WAKE_EVENT, day).length, lastPlanWakeAt: deps.db.lastEventOfKind(PLAN_WAKE_EVENT)?.at ?? null,
      stallNote: stall.note,
    });
    report.reasons = reasons;
    report.decision = decision;
    if (decision.action === 'wake') {
      try {
        if (!deps.planSession) throw new Error('no session to plan in');
        const detail = await deps.planSession(stalled ? `${STALL_PROMPT}\n\nminions routine: ${reasons[0]!.detail}` : review ? REVIEW_PROMPT : PLAN_PROMPT);
        report.outcome = { ok: true, detail };
        const at = deps.now().toISOString();
        deps.db.addEvent(WAKE_EVENT, null, { reasons: reasons.map((r) => r.kind), detail }, at);
        if (!stalled) deps.db.addEvent(PLAN_WAKE_EVENT, null, { via: 'session', detail }, at);
        if (review) deps.db.addEvent(REVIEW_WAKE_EVENT, null, { via: 'session', detail }, at);
      } catch (e) { report.outcome = { ok: false, detail: msg(e) }; }
    }
    if (stall.blockers) settleStall(deps, settings, stall, stalled && report.outcome?.ok === true, report.outcome?.detail ?? decision.why);
    report.why = decision.why;
    report.durationMs = deps.now().getTime() - now.getTime();
    report.nextAt = settings.enabled ? plusMinutes(at, settings.tickMinutes) : null;
    deps.db.addEvent(ROUTINE_EVENT, null, {
      trigger: report.trigger, durationMs: report.durationMs,
      reasons: reasons.slice(0, 50), plan: report.plan ?? null, review: report.review ?? null, decision, outcome: report.outcome ?? null, coordinator: report.coordinator,
    }, at);
    return report;
  } finally {
    try { deps.db.releaseRoutineLock(lock); } catch { /* a dead holder is taken over next time */ }
  }
}

interface StallCheck {
  blockers: StallBlocker[] | null;
  /** The blocking task ids: the same stall as long as they do not change. */
  key: string;
  /** The previous pass saw the same stall. */
  seen: boolean;
  wokenAt: string | null;
  note: string | null;
}

const taskIds = (ids: string[]) => `${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ` and ${ids.length - 5} more` : ''}`;

/** Adds the stall reason unless the coordinator was already woken for this stall. Never throws. */
async function stallCheck(deps: Pick<RoutinePassDeps, 'stallFacts' | 'db'>, s: RoutineSettings, reasons: WakeReason[]): Promise<StallCheck> {
  const none = { blockers: null, key: '', seen: false, wokenAt: null, note: null };
  if (!s.enabled || !deps.stallFacts) return none;
  let blockers: StallBlocker[] | null;
  try { blockers = await deps.stallFacts(); } catch (e) { return { ...none, note: `stall facts unreadable: ${msg(e)}` }; }
  if (!blockers) { deps.db.setMeta(STALL_META, ''); return none; }
  const key = blockers.map((b) => b.taskId).join(',');
  const last = JSON.parse(deps.db.getMeta(STALL_META) || 'null') as { key: string; wokenAt: string | null } | null;
  const seen = last?.key === key;
  const wokenAt = seen ? last.wokenAt : null;
  const detail = `nothing runs: every ready task waits on a blocked dependency (${blockers.map((b) => `${b.taskId} is ${b.status} and blocks ${taskIds(b.blocks)}`).join('; ')})`;
  if (!wokenAt) reasons.push({ kind: 'stall', detail: `${detail}: release the blocking task or ask the owner again` });
  return { blockers, key, seen, wokenAt, note: wokenAt ? `${detail}; the coordinator was woken for it at ${wokenAt}` : null };
}

/**
 * Remembers the stall and whether this pass woke the coordinator for it. A stall that a wake did not end by the next
 * pass, or for which no wake was possible in two passes, is told to the owner once per blocking task and local day.
 */
function settleStall(deps: Pick<RoutinePassDeps, 'db' | 'now'>, s: RoutineSettings, stall: StallCheck, woke: boolean, refusal: string): void {
  const now = deps.now();
  deps.db.setMeta(STALL_META, JSON.stringify({ key: stall.key, wokenAt: stall.wokenAt ?? (woke ? now.toISOString() : null) }));
  if (!stall.seen || woke && !stall.wokenAt) return;
  const coordinator = stall.wokenAt ? `The coordinator was woken for it at ${localStamp(new Date(stall.wokenAt), s.timezone)}, but it still stands.`
    : `The coordinator could not be woken: ${refusal}.`;
  for (const b of stall.blockers ?? []) {
    try {
      enqueue(deps.db, { key: `stall:${b.taskId}:${localStamp(now, s.timezone).slice(0, 10)}`, kind: 'blocker', taskId: b.taskId,
        text: `Nothing runs: ${b.taskId} is ${b.status} and blocks ${taskIds(b.blocks)}. ${coordinator}` }, () => now);
    } catch (e) { deps.db.addEvent('routine-notice-error', b.taskId, { error: msg(e) }, now.toISOString()); }
  }
}

/**
 * Adds the plan reason when the routine may plan: on, planWhenIdle and the coordinator running. Returns why it did or
 * did not (null when planning is off). Never throws.
 */
async function planCheck(deps: Pick<RoutinePassDeps, 'planFacts'>, s: RoutineSettings, c: CoordinatorView, reasons: WakeReason[]): Promise<string | null> {
  if (!s.enabled || !s.planWhenIdle || !deps.planFacts) return null;
  if (!c.running) return 'the coordinator is not running';
  try {
    const p = planReason(await deps.planFacts());
    if (p.reason) reasons.push(p.reason);
    return p.why;
  } catch (e) { return `planning facts unreadable: ${msg(e)}`; }
}

/** Adds the review reason when the review is due. Returns why it did or did not. Never throws. */
async function reviewCheck(deps: Pick<RoutinePassDeps, 'reviewFacts' | 'now'>, s: RoutineSettings, c: CoordinatorView, reasons: WakeReason[]): Promise<string | null> {
  if (!s.enabled || !c.running || !deps.reviewFacts) return null;
  try {
    const r = reviewReason(await deps.reviewFacts(), deps.now());
    if (r.reason) reasons.push(r.reason);
    return r.why;
  } catch (e) { return `review facts unreadable: ${msg(e)}`; }
}

/** The last recorded pass (`minions sync --routine --last`): what the woken coordinator reads its reasons from. */
export interface RoutineLast {
  enabled: boolean;
  tickMinutes: number;
  last: { at: string; trigger: string; decision: WakeDecision | null; reasons: WakeReason[]; outcome: { ok: boolean; detail: string } | null } | null;
  nextAt: string | null;
  wakesToday: number;
  lastWakeAt: string | null;
  /** Planning wakes (Decision 16); null when the routine does not plan (off, or routine.planWhenIdle off). */
  plan: { wakesToday: number; maxPerDay: number; lastAt: string | null; nextAt: string | null; why: string | null } | null;
}

export function routineLast(db: RuntimeDb, cfg: Pick<MinionsConfig, 'routine'> & { mode?: MinionsConfig['mode'] }, now: Date = new Date()): RoutineLast {
  const s = routineSettings(cfg);
  const e = db.lastEventOfKind(ROUTINE_EVENT);
  const d = (e?.data ?? {}) as { trigger?: string; decision?: WakeDecision; reasons?: WakeReason[]; plan?: string | null; outcome?: { ok: boolean; detail: string } };
  const nextAt = s.enabled ? (e ? plusMinutes(e.at, s.tickMinutes) : now.toISOString()) : null;
  const day = localDayStart(now, s.timezone);
  const lastWakeAt = db.lastEventOfKind(WAKE_EVENT)?.at ?? null;
  let plan: RoutineLast['plan'] = null;
  if (s.enabled && s.planWhenIdle) {
    const planToday = db.eventsOfKindSince(PLAN_WAKE_EVENT, day).length;
    const lastAt = db.lastEventOfKind(PLAN_WAKE_EVENT)?.at ?? null;
    // The earliest pass that may plan: the next pass, the plan gap, and tomorrow once today's cap is used.
    const after = [nextAt, lastAt && plusMinutes(lastAt, s.minPlanGapMinutes),
      planToday >= s.maxPlanWakesPerDay ? localDayStart(new Date(Date.parse(day) + 36 * 3_600_000), s.timezone) : null];
    const next = after.filter((x): x is string => !!x).sort().at(-1) ?? null;
    plan = { wakesToday: planToday, maxPerDay: s.maxPlanWakesPerDay, lastAt, nextAt: next, why: d.plan ?? null };
  }
  return {
    enabled: s.enabled, tickMinutes: s.tickMinutes,
    last: e ? { at: e.at, trigger: d.trigger ?? 'unknown', decision: d.decision ?? null, reasons: d.reasons ?? [], outcome: d.outcome ?? null } : null,
    nextAt,
    wakesToday: db.eventsOfKindSince(WAKE_EVENT, day).length,
    lastWakeAt,
    plan,
  };
}

/** One status line: the last pass and the next one. */
export function humanRoutine(r: RoutineLast): string {
  if (!r.enabled) return `routine: off (routine.enabled)${r.last ? `; last pass ${r.last.at}` : ''}`;
  const last = r.last ? `last pass ${r.last.at} (${r.last.trigger}: ${r.last.decision?.action === 'none' ? r.last.decision.why : r.last.decision?.action ?? 'no decision'})` : 'no pass yet';
  return `routine: every ${r.tickMinutes} min; ${last}; next ${r.nextAt ?? '-'}; wakes today ${r.wakesToday}${r.plan ? `\n${humanPlan(r.plan)}` : ''}`;
}

/** The planning line under the routine: last and next plan wake, and why the last pass did not plan. */
export function humanPlan(p: NonNullable<RoutineLast['plan']>): string {
  const why = p.why && p.why !== 'plan due' ? ` (last pass: ${p.why})` : '';
  return `plan wakes: last ${p.lastAt ?? 'never'}; next when the queue is empty, not before ${p.nextAt ?? '-'}; today ${p.wakesToday}/${p.maxPerDay}${why}`;
}

export function humanRoutineReport(r: RoutineReport): string {
  if (!r.ran) return `routine pass skipped (${r.skipped}): ${r.why}`;
  return [
    `routine pass (${r.trigger}) at ${r.at}`,
    `decision: ${r.decision?.action ?? 'none'} - ${r.why}${r.outcome ? ` (${r.outcome.ok ? 'scheduled' : 'refused'}: ${r.outcome.detail})` : ''}`,
    ...(r.reasons?.length ? ['reasons:', ...r.reasons.map((x) => `  ${x.kind}: ${x.detail}`)] : []),
    `next pass ${r.nextAt ?? '-'}`,
  ].join('\n');
}

// ---------------------------------------------------------------- the clock

export interface RoutineClockDeps {
  /** Current routine settings (re-read each tick: the settings are live). */
  settings: () => Promise<RoutineSettings>;
  /** Runs one pass (the CLI: a bounded child `minions sync --routine --trigger clock`). */
  run: () => Promise<unknown>;
  /** setTimeout-like; returns a cancel function (tests pass a fake clock). */
  timer?: (fn: () => void, ms: number) => () => void;
  log?: (line: string) => void;
}

const realTimer = (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); };

/**
 * The wrapper clock (decision 2): a timer chain in the wrapper process, one pass per tickMinutes while
 * routine.enabled. A pass still running when the next tick comes is not doubled (the tick is skipped). Never throws
 * into the wrapper; returns the stop function.
 */
export function startRoutineClock(deps: RoutineClockDeps): () => void {
  const timer = deps.timer ?? realTimer;
  let stopped = false;
  let cancel: (() => void) | null = null;
  let running = false;
  const schedule = (minutes: number) => { if (!stopped) cancel = timer(() => { void tick(); }, minutes * 60_000); };
  const tick = async () => {
    let s: RoutineSettings | null = null;
    try { s = await deps.settings(); } catch (e) { deps.log?.(`minions: routine clock: config unreadable (${msg(e)})`); }
    if (s?.enabled && !running && !stopped) {
      running = true;
      try { await deps.run(); } catch (e) { deps.log?.(`minions: routine pass failed: ${msg(e)}`); } finally { running = false; }
    }
    schedule(s?.tickMinutes ?? ROUTINE_DEFAULTS.tickMinutes);
  };
  // The first pass one tick after the start: the coordinator's own startup (intake, recovery) runs first.
  void deps.settings().then((s) => schedule(s.tickMinutes), () => schedule(ROUTINE_DEFAULTS.tickMinutes));
  return () => { stopped = true; cancel?.(); };
}
