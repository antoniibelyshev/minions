// Idle with open goals (docs/design/autonomy.md Decision 18.3): intervals during which at least one goal is open and
// the team does nothing: no task queued or in a stage (goals.ts QUEUED_STATUSES), no lease, no verification (and, once
// jobs exist, no job). Each interval has one reason; the dispatcher pass evaluates the condition every tick and writes
// only on change (table `idle_intervals`).
//
// Architecture decisions:
// - The evaluation is pure (`idleNow`); the dispatcher gathers the facts. The per-goal records of Decision 18.2
//   (`blocked`) are an optional input: until they exist every open goal is exhausted or pending.
// - A reason change closes the open interval and opens a new one; the same reason with other goals or counts only
//   updates the row. `idle_last_seen` (meta) is the last pass that saw the open interval: a new dispatcher closes a
//   leftover interval there, so downtime is never counted as idle.
// - Rows that ended more than 90 days ago are pruned when an interval opens.
import type { RuntimeDb } from './db.js';

export const IDLE_REASONS = ['paused', 'blocked-compute', 'blocked-owner', 'blocked-other', 'exhausted', 'pending'] as const;
/** In precedence order: the first that applies names the interval. */
export type IdleReason = (typeof IDLE_REASONS)[number];
export type GoalBlockReason = 'compute' | 'owner' | 'other';
/** Per open goal: why it gets no work. */
export type GoalIdleReason = Exclude<IdleReason, 'paused'>;

export const IDLE_LAST_SEEN_META = 'idle_last_seen';
export const IDLE_KEEP_DAYS = 90;
/** Intervals listed in summaries. */
export const IDLE_INTERVALS_SHOWN = 10;

export interface IdleFacts {
  /** Ids of the open goals. */
  openGoals: string[];
  /** Planning recorded nothing worthwhile left for the goals as they are (goals.ts `exhausted`, still applying). */
  exhausted: boolean;
  /** Goals planning recorded blocked (Decision 18.2), when such records exist. */
  blocked?: Record<string, GoalBlockReason>;
  /** Tasks ready, in a stage, waiting for CI or merging. */
  queued: number;
  activeLeases: number;
  verifying: boolean;
  /** Jobs running or queued (Decision 18.1), once they exist. */
  jobs?: number;
  /** Why nothing may start (pause, drain, a spend cap), or intake paused: the `paused` reason. */
  paused: string | null;
}

export interface IdleState {
  reason: IdleReason;
  openGoals: number;
  detail: { goals: Record<string, GoalIdleReason>; paused?: string };
}

/** Whether the team idles with open goals now, and why (null: not idle, or no open goal). */
export function idleNow(f: IdleFacts): IdleState | null {
  if (!f.openGoals.length) return null;
  if (f.queued > 0 || f.activeLeases > 0 || f.verifying || (f.jobs ?? 0) > 0) return null;
  const goals: Record<string, GoalIdleReason> = {};
  for (const id of f.openGoals) {
    const b = f.blocked?.[id];
    goals[id] = b ? `blocked-${b}` : f.exhausted ? 'exhausted' : 'pending';
  }
  const per = Object.values(goals);
  // blocked-* and exhausted name the interval only when every open goal has such a record; else a plan is pending.
  const reason: IdleReason = f.paused ? 'paused'
    : per.includes('pending') ? 'pending'
      : IDLE_REASONS.find((r) => per.includes(r as GoalIdleReason))!;
  return { reason, openGoals: f.openGoals.length, detail: { goals, ...(f.paused ? { paused: f.paused.slice(0, 300) } : {}) } };
}

export interface IdleIntervalRow { id: number; started_at: string; ended_at: string | null; reason: IdleReason; detail_json: string | null; open_goals: number }

const openRow = (db: RuntimeDb) => db.get<IdleIntervalRow>('SELECT * FROM idle_intervals WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1');

/** A new dispatcher: closes an interval left open by the previous one at its last recorded pass. */
export function closeStaleIdle(db: RuntimeDb): void {
  db.transaction(() => {
    const seen = db.getMeta(IDLE_LAST_SEEN_META);
    for (const r of db.all<IdleIntervalRow>('SELECT * FROM idle_intervals WHERE ended_at IS NULL')) {
      db.exec('UPDATE idle_intervals SET ended_at = ? WHERE id = ?', seen && seen > r.started_at ? seen : r.started_at, r.id);
    }
    db.deleteMeta(IDLE_LAST_SEEN_META);
  });
}

/** Records this pass's idle state: opens, closes, switches or updates the interval (writes only on change, plus the last-seen mark while idle). */
export function recordIdle(db: RuntimeDb, cur: IdleState | null, now: Date): 'opened' | 'closed' | 'switched' | 'updated' | 'unchanged' {
  const at = now.toISOString();
  return db.transaction(() => {
    const open = openRow(db);
    if (!cur) {
      if (!open) return 'unchanged';
      db.exec('UPDATE idle_intervals SET ended_at = ? WHERE id = ?', at, open.id);
      db.deleteMeta(IDLE_LAST_SEEN_META);
      return 'closed';
    }
    const detail = JSON.stringify(cur.detail);
    db.setMeta(IDLE_LAST_SEEN_META, at);
    if (open && open.reason === cur.reason) {
      if (open.detail_json === detail && open.open_goals === cur.openGoals) return 'unchanged';
      db.exec('UPDATE idle_intervals SET detail_json = ?, open_goals = ? WHERE id = ?', detail, cur.openGoals, open.id);
      return 'updated';
    }
    if (open) db.exec('UPDATE idle_intervals SET ended_at = ? WHERE id = ?', at, open.id);
    db.exec('INSERT INTO idle_intervals (started_at, ended_at, reason, detail_json, open_goals) VALUES (?, NULL, ?, ?, ?)', at, cur.reason, detail, cur.openGoals);
    db.exec('DELETE FROM idle_intervals WHERE ended_at IS NOT NULL AND ended_at < ?', new Date(now.getTime() - IDLE_KEEP_DAYS * 86_400_000).toISOString());
    return open ? 'switched' : 'opened';
  });
}

export interface IdleInterval { startedAt: string; endedAt: string | null; reason: IdleReason; minutes: number; openGoals: number; goals: Record<string, GoalIdleReason> }
export interface IdleSummary {
  /** The open interval, if the team idles now. */
  current: IdleInterval | null;
  since: string;
  /** Idle minutes per reason since `since` (intervals clipped to it). */
  minutes: Partial<Record<IdleReason, number>>;
  /** The last intervals that overlap the window, newest first. */
  intervals: IdleInterval[];
}

const toInterval = (r: IdleIntervalRow, from: number, now: number): IdleInterval => {
  let goals: Record<string, GoalIdleReason> = {};
  try { goals = (JSON.parse(r.detail_json ?? '{}') as IdleState['detail']).goals ?? {}; } catch { /* a torn detail: no split */ }
  const start = Math.max(Date.parse(r.started_at), from);
  const end = r.ended_at ? Date.parse(r.ended_at) : now;
  return { startedAt: r.started_at, endedAt: r.ended_at, reason: r.reason, minutes: Math.max(0, Math.round((end - start) / 60_000)), openGoals: r.open_goals, goals };
};

/** Idle time with open goals since `since` (an ISO time), per reason, plus the current interval. */
export function idleSummary(db: RuntimeDb, since: string, now: Date): IdleSummary {
  const from = Date.parse(since);
  const rows = db.all<IdleIntervalRow>('SELECT * FROM idle_intervals WHERE ended_at IS NULL OR ended_at > ? ORDER BY started_at DESC, id DESC', since);
  const minutes: IdleSummary['minutes'] = {};
  const intervals = rows.map((r) => toInterval(r, from, now.getTime()));
  for (const i of intervals) minutes[i.reason] = (minutes[i.reason] ?? 0) + i.minutes;
  const open = rows.find((r) => r.ended_at === null);
  return { current: open ? toInterval(open, 0, now.getTime()) : null, since, minutes, intervals: intervals.slice(0, IDLE_INTERVALS_SHOWN) };
}

/** `minions status`: the current interval and the last 7 days per reason. */
export function idleStatus(db: RuntimeDb, now: Date): { current: IdleInterval | null; last7d: Partial<Record<IdleReason, number>> } {
  const s = idleSummary(db, new Date(now.getTime() - 7 * 86_400_000).toISOString(), now);
  return { current: s.current, last7d: s.minutes };
}

export const formatMinutes = (m: number): string => `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;

const goalsOf = (i: IdleInterval, reason: string) => Object.entries(i.goals).filter(([, r]) => r === reason).map(([g]) => g);

/** One status line, e.g. "idle with 5 open goals for 3h12m (exhausted: elo-gain, nps); last 7 days: exhausted 4h00m". */
export function humanIdle(v: { current: IdleInterval | null; last7d: Partial<Record<IdleReason, number>> }): string | null {
  const totals = IDLE_REASONS.filter((r) => v.last7d[r]).map((r) => `${r} ${formatMinutes(v.last7d[r]!)}`).join(', ');
  if (!v.current && !totals) return null;
  const c = v.current;
  const goals = c ? goalsOf(c, c.reason) : [];
  const head = c ? `idle with ${c.openGoals} open goal${c.openGoals === 1 ? '' : 's'} for ${formatMinutes(c.minutes)} (${c.reason}${goals.length ? `: ${goals.join(', ')}` : ''})` : 'not idle';
  return `${head}${totals ? `; idle with open goals, last 7 days: ${totals}` : ''}`;
}
