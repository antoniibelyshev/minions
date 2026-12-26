// Task outcome records (docs/design/autonomy.md Decision 19): one row per task that reached a terminal backlog status
// (done/delivered = landed, cancelled, blocked), with what it cost and how often the owner had to step in. The
// dispatcher pass records new ones; `minions status` and `backlog goals` (the retrospective) read them.
//
// Architecture decisions:
// - The record is pure (`outcomeOf`) over facts gathered from the runtime DB (`outcomeFacts`); the dispatcher passes
//   the backlog's terminal tasks and `recordOutcomes` finds, in one query, those without a row that have at least one
//   lease or event (a task done before the runtime saw it, e.g. an imported backlog, is skipped silently).
// - A row is written once, when a pass first sees the task terminal; later passes never rewrite it.
// - Tokens: the latest figure per lease (as the spend tally counts it), summed over the task's leases.
// - Wall time: from the first lease start (else the first event) to the last activity on the task (lease end, event,
//   integration end), at most the time it is recorded.
// - Regressions (PROVISIONAL, Decision 29 point 4): the backlog tasks whose `regressionOf` names the task, counted on
//   each read and never stored, so a fix filed weeks later still counts on its cause.
// - Conflict repairs (docs/design/local-auto-integration.md, the merge stage): the tokens of the leases between an
//   integration conflict and the task's next integration, also computed on read, so older tasks have the figure too.
// - Conflict counts (task-264.3), computed on read from the integration rows and reviewer results: why each integration
//   retry happened, and the conflicts with the base that a reviewer reported (these never become a retry). The reviewer
//   count reads free text, so its rule is narrow (`namesBaseConflict`): it misses a conflict rather than invent one.
// - Hold kinds (task-279): stored in `data_json` when the row is written, so no schema change; a row from before has none
//   and reads as an empty map (its kinds are not rebuilt from the events).
// - Aggregates are computed on read over rows recorded since a time (the last retrospective).
import type { Task } from '../backlog/types.js';
import type { RuntimeDb } from './db.js';
import { formatMinutes } from './idle.js';
import { CONFLICT_CHECK_EVIDENCE } from './integrator.js';
import type { WorkerResult } from './results.js';

export const OUTCOMES = ['landed', 'cancelled', 'blocked'] as const;
export type Outcome = (typeof OUTCOMES)[number];
/** Backlog statuses that end a task, and the outcome each records. */
export const TERMINAL_OUTCOME: Readonly<Record<string, Outcome>> = { done: 'landed', delivered: 'landed', cancelled: 'cancelled', blocked: 'blocked' };
/** The hold kinds reported by name; every other kind (e.g. claim-failed, needs-changes, publication) counts as `other`. */
export const OUTCOME_HOLD_KINDS = ['needs-split', 'partial', 'invalid', 'replan', 'blocked', 'no-result', 'awaiting-human', 'budget-cap', 'other'] as const;
export type OutcomeHoldKind = (typeof OUTCOME_HOLD_KINDS)[number];
/** Holds per kind; a kind without holds is absent. */
export type HoldKinds = Partial<Record<OutcomeHoldKind, number>>;
/** Records listed in `minions status`. */
export const OUTCOMES_SHOWN = 10;

export interface OutcomeFacts {
  taskId: string;
  status: string;
  leases: { role: string; attempt: number; started_at: string; ended_at: string | null }[];
  /** Earliest and latest event time for the task (null: none). */
  firstEventAt: string | null;
  lastEventAt: string | null;
  /** Latest usage figure per lease key, with its model and the lease's role. */
  usage: { key: string; tokens: number; model: string | null; role: string | null }[];
  repairCycles: number;
  holds: number;
  holdKinds: HoldKinds;
  questions: number;
  integrations: number;
  lastIntegrationAt: string | null;
}

export interface OutcomeRecord {
  taskId: string; outcome: Outcome; recordedAt: string; startedAt: string | null; endedAt: string; wallMs: number;
  tokens: number; attempts: number; repairCycles: number; holds: number; questions: number; integrationRetries: number;
  model: string | null; data: { status: string; leases: number };
  /** `holds` by kind; empty for a record written before the kinds were stored. */
  holdKinds: HoldKinds;
  /** Tasks that name this one as `regressionOf`, counted when read; absent when the backlog was not read. */
  regressions?: number;
}

/** The backlog's part of an outcome read (null or absent: not read, so no regression numbers). */
export type RegressionLinks = readonly Pick<Task, 'regressionOf'>[] | null;

const maxIso = (...xs: (string | null | undefined)[]) => xs.filter((x): x is string => !!x).reduce<string | null>((a, b) => (a && a > b ? a : b), null);

/** The record for a terminal task (null: not terminal, or the runtime never saw it). */
export function outcomeOf(f: OutcomeFacts, now: Date): OutcomeRecord | null {
  const outcome = TERMINAL_OUTCOME[f.status];
  if (!outcome || (!f.leases.length && !f.firstEventAt)) return null;
  const at = now.toISOString();
  const leaseStart = f.leases.reduce<string | null>((a, l) => (!a || l.started_at < a ? l.started_at : a), null);
  const startedAt = leaseStart ?? f.firstEventAt;
  const last = maxIso(...f.leases.map((l) => l.ended_at ?? l.started_at), f.lastEventAt, f.lastIntegrationAt) ?? at;
  const endedAt = last > at ? at : last;
  const engineer = f.leases.filter((l) => l.role === 'engineer');
  const engUsage = f.usage.filter((u) => u.role === 'engineer' && u.model);
  return {
    taskId: f.taskId, outcome, recordedAt: at, startedAt, endedAt,
    wallMs: startedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : 0,
    tokens: f.usage.reduce((a, u) => a + u.tokens, 0),
    attempts: engineer.reduce((a, l) => Math.max(a, l.attempt), 0),
    repairCycles: f.repairCycles, holds: f.holds, questions: f.questions,
    integrationRetries: Math.max(0, f.integrations - 1),
    model: engUsage.length ? engUsage[engUsage.length - 1]!.model : null,
    data: { status: f.status, leases: f.leases.length }, holdKinds: f.holdKinds,
  };
}

/** Latest usage figure per lease key (the figure is cumulative for the lease), never the sum of every usage event. */
function leaseUsage(db: RuntimeDb, taskId: string): Map<string, { tokens: number; model: string | null }> {
  const latest = new Map<string, { tokens: number; model: string | null }>();
  for (const r of db.all<{ data_json: string | null }>("SELECT data_json FROM events WHERE kind = 'usage' AND task_id = ? ORDER BY id", taskId)) {
    try {
      const d = JSON.parse(r.data_json ?? 'null') as { key?: unknown; scope?: unknown; tokens?: unknown; model?: unknown } | null;
      if (d && d.scope === 'lease' && typeof d.key === 'string' && typeof d.tokens === 'number') latest.set(d.key, { tokens: d.tokens, model: typeof d.model === 'string' ? d.model : null });
    } catch { /* not a usage payload */ }
  }
  return latest;
}

/** Adds up hold counts per reported kind, in the order of OUTCOME_HOLD_KINDS. */
function sumHoldKinds(counts: { kind: string; n: number }[]): HoldKinds {
  const n = new Map<string, number>();
  for (const c of counts) {
    const kind = (OUTCOME_HOLD_KINDS as readonly string[]).includes(c.kind) ? c.kind : 'other';
    n.set(kind, (n.get(kind) ?? 0) + c.n);
  }
  return Object.fromEntries(OUTCOME_HOLD_KINDS.flatMap((k) => (n.has(k) ? [[k, n.get(k)!]] : [])));
}

/** The facts for one task from the runtime DB. */
export function outcomeFacts(db: RuntimeDb, taskId: string, status: string): OutcomeFacts {
  const leases = db.all<{ id: string; role: string; attempt: number; started_at: string; ended_at: string | null }>(
    'SELECT id, role, attempt, started_at, ended_at FROM leases WHERE task_id = ? ORDER BY started_at', taskId);
  const roleOf = new Map(leases.map((l) => [`lease:${l.id}`, l.role]));
  const ev = db.get<{ first: string | null; last: string | null }>('SELECT MIN(at) AS first, MAX(at) AS last FROM events WHERE task_id = ?', taskId);
  const latest = leaseUsage(db, taskId);
  const count = (q: string) => db.get<{ n: number }>(q, taskId)?.n ?? 0;
  // A job-finished or experiment-finished hold only hands a result to the coordinator: not an intervention.
  const holds = db.all<{ kind: string; n: number }>(`SELECT COALESCE(json_extract(data_json, '$.kind'), '') AS kind, COUNT(*) AS n FROM events
    WHERE kind = 'dispatch-decision' AND task_id = ? AND COALESCE(json_extract(data_json, '$.kind'), '') NOT IN ('job-finished', 'experiment-finished') GROUP BY 1`, taskId);
  const integ = db.get<{ n: number; last: string | null }>('SELECT COUNT(*) AS n, MAX(COALESCE(ended_at, started_at, queued_at)) AS last FROM integrations WHERE task_id = ?', taskId);
  return {
    taskId, status,
    leases: leases.map(({ role, attempt, started_at, ended_at }) => ({ role, attempt, started_at, ended_at })),
    firstEventAt: ev?.first ?? null, lastEventAt: ev?.last ?? null,
    usage: [...latest].map(([key, u]) => ({ key, ...u, role: roleOf.get(key) ?? null })),
    repairCycles: db.get<{ cycles: number }>('SELECT cycles FROM repairs WHERE task_id = ?', taskId)?.cycles ?? 0,
    holds: holds.reduce((a, h) => a + h.n, 0), holdKinds: sumHoldKinds(holds),
    questions: count("SELECT COUNT(*) AS n FROM outbox WHERE kind = 'question' AND task_id = ?"),
    integrations: integ?.n ?? 0, lastIntegrationAt: integ?.last ?? null,
  };
}

/**
 * Records an outcome row for each terminal task that has none yet and that the runtime saw (a lease or an event).
 * One query selects them; tasks recorded before are left alone. Returns the task ids recorded.
 */
export function recordOutcomes(db: RuntimeDb, tasks: { id: string; status: string }[], now: Date): string[] {
  const terminal = Object.fromEntries(tasks.filter((t) => TERMINAL_OUTCOME[t.status]).map((t) => [t.id, t.status]));
  if (!Object.keys(terminal).length) return [];
  const fresh = db.all<{ id: string; status: string }>(`
    SELECT j.key AS id, j.value AS status FROM json_each(?) j
    WHERE NOT EXISTS (SELECT 1 FROM task_outcomes o WHERE o.task_id = j.key)
      AND (EXISTS (SELECT 1 FROM leases l WHERE l.task_id = j.key) OR EXISTS (SELECT 1 FROM events e WHERE e.task_id = j.key))
    ORDER BY j.key`, JSON.stringify(terminal));
  const out: string[] = [];
  for (const t of fresh) {
    db.transaction(() => {
      const r = outcomeOf(outcomeFacts(db, t.id, t.status), now);
      if (!r) return;
      db.exec(`INSERT OR IGNORE INTO task_outcomes (task_id, outcome, recorded_at, started_at, ended_at, wall_ms, tokens, attempts,
        repair_cycles, holds, questions, integration_retries, model, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      r.taskId, r.outcome, r.recordedAt, r.startedAt, r.endedAt, r.wallMs, r.tokens, r.attempts, r.repairCycles, r.holds,
      r.questions, r.integrationRetries, r.model, JSON.stringify({ ...r.data, holdKinds: r.holdKinds }));
      out.push(r.taskId);
    });
  }
  return out;
}

interface OutcomeRow {
  task_id: string; outcome: Outcome; recorded_at: string; started_at: string | null; ended_at: string; wall_ms: number; tokens: number;
  attempts: number; repair_cycles: number; holds: number; questions: number; integration_retries: number; model: string | null; data_json: string | null;
}
const toRecord = (r: OutcomeRow): OutcomeRecord => {
  let stored: OutcomeRecord['data'] & { holdKinds?: HoldKinds } = { status: '', leases: 0 };
  try { stored = JSON.parse(r.data_json ?? 'null') ?? stored; } catch { /* a torn extra: defaults */ }
  const { holdKinds = {}, ...data } = stored;
  return {
    taskId: r.task_id, outcome: r.outcome, recordedAt: r.recorded_at, startedAt: r.started_at, endedAt: r.ended_at, wallMs: r.wall_ms,
    tokens: r.tokens, attempts: r.attempts, repairCycles: r.repair_cycles, holds: r.holds, questions: r.questions,
    integrationRetries: r.integration_retries, model: r.model, data, holdKinds,
  };
};

/** Adds the regression count to each record. */
function withRegressions(rows: OutcomeRecord[], tasks: RegressionLinks): OutcomeRecord[] {
  if (!tasks) return rows;
  const n = new Map<string, number>();
  for (const { regressionOf } of tasks) if (regressionOf) n.set(regressionOf, (n.get(regressionOf) ?? 0) + 1);
  return rows.map((r) => ({ ...r, regressions: n.get(r.taskId) ?? 0 }));
}

/**
 * Periodic-tier failures since a time: the `verify:periodic` tasks created in it. settlePeriodic (verify-step.ts) logs
 * each red run and creates the task under the key `verify-periodic:<base>`; a red run while a task is open creates none.
 */
function periodicFailures(db: RuntimeDb, since: string): number {
  return db.get<{ n: number }>(`SELECT COUNT(DISTINCT i.task_id) AS n FROM events e
    JOIN idempotency i ON i.key = 'verify-periodic:' || json_extract(e.data_json, '$.base')
    WHERE e.kind = 'verify-periodic' AND e.at >= ? AND json_extract(e.data_json, '$.outcome') = 'red'`, since)?.n ?? 0;
}

/** Tokens of each repaired integration conflict of a task: its leases (repair and re-review) up to the next integration. */
function conflictRepairTokens(db: RuntimeDb, taskId: string): number[] {
  const rows = db.all<{ outcome: string | null; queued_at: string; ended_at: string | null }>('SELECT outcome, queued_at, ended_at FROM integrations WHERE task_id = ? ORDER BY id', taskId);
  if (!rows.some((r) => r.outcome === 'conflict')) return [];
  const leases = db.all<{ id: string; started_at: string }>('SELECT id, started_at FROM leases WHERE task_id = ?', taskId);
  const usage = leaseUsage(db, taskId);
  return rows.flatMap((r, i) => {
    if (r.outcome !== 'conflict' || !r.ended_at) return [];
    const until = rows[i + 1]?.queued_at;
    const repair = leases.filter((l) => l.started_at >= r.ended_at! && (!until || l.started_at < until));
    return repair.length ? [repair.reduce((a, l) => a + (usage.get(`lease:${l.id}`)?.tokens ?? 0), 0)] : [];
  });
}

// How a finding names the base: `main`, `minions/main`, "main branch", or "base" as a noun of its own (not "the main reason", "main.ts"
// or "base class").
const BASE = String.raw`(?:(?<!\bthe )(?<![\w./-])(?:origin/|minions/)?main(?![\w'’/-]|\.\w)|\bmain branch\b|\bbase(?: branch\b| [0-9a-f]{7,40}\b|(?=\W*$|[,:)\x60]| \(| (?:in|at|and|now|moved|conflicts?)\b)))`;
const BASE_CONFLICT = [
  // "conflicts with main", "a merge conflict in two files with the current base"
  String.raw`\bconflict(?:s|ed|ing)?\b(?:(?!\bwith\b).){0,60}\bwith\s+(?:(?:the|its|current|latest|new|moved|brief['’]s|task['’]s)\s+)*\x60?${BASE}`,
  // "the base 299918b3 conflicts with this branch", "the base moved: the head conflicts with it"
  String.raw`(?<!\w)(?=base\b)${BASE}.{0,60}?\bconflicts?\s+with\s+(?:it|(?:this|the)\s+(?:branch|head))\b`,
  // "merging main conflicts in docs/cli.md", "merge main and resolve the conflict"
  String.raw`\bmerg(?:e|es|ing)\s+(?:\S+\s+){0,3}?\x60?${BASE}.{0,80}?\bconflicts?\b`,
  String.raw`\bconflict markers?\b`,
].map((p) => new RegExp(p, 'i'));
/** "no conflict", "does not conflict", "the conflict was resolved" (but not "must be resolved"). */
const NO_CONFLICT = /\b(?:no|not|never|without)\s+(?:\w+\s+){0,2}conflict|n['’]t\s+conflict|(?<!\bbe )\bresolved\b/i;

/**
 * Whether a finding reports a merge conflict with the base: a conflict marker, or one sentence that says the branch
 * conflicts with `main` or the base, or that merging it conflicts. A sentence about an absent or resolved conflict does
 * not count. Narrow on purpose: a wrong hit is worse than a miss. A base branch of another name is found only as "base".
 */
export const namesBaseConflict = (text: string): boolean => /<{7}|>{7}/.test(text)
  || text.split(/(?<=[.;!?])\s+|\n/).some((s) => !NO_CONFLICT.test(s) && BASE_CONFLICT.some((r) => r.test(s)));

/** Why a task's integrations were retried, and the conflicts its reviewers reported. */
export interface ConflictCounts { conflict: number; approvalRequeue: number; reviewer: number }

/**
 * The conflict counts of a recorded task. A retry is an integration row that another one followed: `conflict` when it
 * ended in a conflict, `approvalRequeue` when it waited for the owner's approval and the same head was queued again.
 * Other causes (red, refused, transient) stay in `integrationRetries` only. `reviewer`: request-changes results with a
 * finding that names a conflict with the base, one per result.
 */
export function conflictCounts(db: RuntimeDb, taskId: string, integrationRetries: number): ConflictCounts {
  // Only the rows the recorded count covers, so the causes never add up to more than it.
  const rows = integrationRetries ? db.all<{ phase: string; head_sha: string }>('SELECT phase, head_sha FROM integrations WHERE task_id = ? ORDER BY id LIMIT ?', taskId, integrationRetries + 1) : [];
  const retried = rows.slice(0, -1);
  const reviews = db.all<{ result_json: string }>("SELECT result_json FROM leases WHERE task_id = ? AND status = 'completed' AND result_valid = 1 AND result_json IS NOT NULL", taskId)
    .map((l) => JSON.parse(l.result_json) as Partial<WorkerResult>);
  return {
    conflict: retried.filter((r) => r.phase === 'conflict').length,
    approvalRequeue: retried.filter((r, i) => r.phase === 'awaiting-approval' && rows[i + 1]!.head_sha === r.head_sha).length,
    reviewer: reviews.filter((r) => r.verdict === 'request-changes' && r.findings?.some((f) => namesBaseConflict(typeof f === 'string' ? f : f.text))).length,
  };
}

export interface OutcomeAggregate {
  since: string;
  count: number;
  byOutcome: Record<Outcome, number>;
  tokens: { median: number; max: number };
  wallMs: { median: number; max: number };
  /** Repair cycles in total, and the share of tasks with at least one. */
  repairs: number; repairRate: number;
  holds: number; questions: number; integrationRetries: number;
  /** `holds` by kind; adds up to less when records from before the kinds were stored are in the window. Absent from an older runtime. */
  holdKinds?: HoldKinds;
  /** Why integrations were retried (`conflictCounts`); other causes are the rest of integrationRetries. Absent from an older runtime. */
  retryCauses?: { conflict: number; approvalRequeue: number };
  /** Request-changes results that report a merge conflict with the base (never a retry); absent from an older runtime. */
  reviewerConflicts?: number;
  /** Conflicts found by the check before the review (never a retry nor a reviewer conflict); absent from an older runtime. */
  preReviewConflicts?: number;
  /** Integration conflicts that got a repair, and the tokens each cost (repair and re-review); absent from an older runtime (status-all). */
  conflictRepairs?: { count: number; medianTokens: number; maxTokens: number };
  /** Share of tasks with at least one owner intervention (a hold or a question). */
  interventionRate: number;
  /** Regressions of these tasks in total, and landed tasks with at least one / landed; absent when the backlog was not read. */
  regressions?: number; regressionRate?: number;
  /** Periodic-tier failures: `verify:periodic` tasks created since. */
  periodicFailures: number;
}

export const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};
const rate = (n: number, of: number) => (of ? Math.round((n / of) * 100) / 100 : 0);

/** Aggregates over the records written at or after `since` (an ISO time). */
export function outcomeAggregate(db: RuntimeDb, since: string, tasks: RegressionLinks = null): OutcomeAggregate {
  const rows = withRegressions(db.all<OutcomeRow>('SELECT * FROM task_outcomes WHERE recorded_at >= ?', since).map(toRecord), tasks);
  const byOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, rows.filter((r) => r.outcome === o).length])) as Record<Outcome, number>;
  const conflicts = rows.flatMap((r) => conflictRepairTokens(db, r.taskId));
  const sum = (f: (r: OutcomeRecord) => number) => rows.reduce((a, r) => a + f(r), 0);
  const counts = rows.map((r) => conflictCounts(db, r.taskId, r.integrationRetries));
  const total = (k: keyof ConflictCounts) => counts.reduce((a, c) => a + c[k], 0);
  return {
    since, count: rows.length, byOutcome,
    tokens: { median: median(rows.map((r) => r.tokens)), max: Math.max(0, ...rows.map((r) => r.tokens)) },
    wallMs: { median: median(rows.map((r) => r.wallMs)), max: Math.max(0, ...rows.map((r) => r.wallMs)) },
    repairs: sum((r) => r.repairCycles), repairRate: rate(rows.filter((r) => r.repairCycles > 0).length, rows.length),
    holds: sum((r) => r.holds), questions: sum((r) => r.questions), integrationRetries: sum((r) => r.integrationRetries),
    holdKinds: sumHoldKinds(rows.flatMap((r) => Object.entries(r.holdKinds).map(([kind, n]) => ({ kind, n })))),
    retryCauses: { conflict: total('conflict'), approvalRequeue: total('approvalRequeue') }, reviewerConflicts: total('reviewer'),
    preReviewConflicts: sum((r) => db.evidenceOfKind(r.taskId, CONFLICT_CHECK_EVIDENCE).filter((e) => e.outcome === 'conflict').length),
    conflictRepairs: { count: conflicts.length, medianTokens: median(conflicts), maxTokens: Math.max(0, ...conflicts) },
    interventionRate: rate(rows.filter((r) => r.holds + r.questions > 0).length, rows.length),
    ...(tasks ? { regressions: sum((r) => r.regressions ?? 0), regressionRate: rate(rows.filter((r) => r.outcome === 'landed' && r.regressions).length, byOutcome.landed) } : {}),
    periodicFailures: periodicFailures(db, since),
  };
}

/** The last records, newest first. */
export function recentOutcomes(db: RuntimeDb, limit = OUTCOMES_SHOWN, tasks: RegressionLinks = null): OutcomeRecord[] {
  return withRegressions(db.all<OutcomeRow>('SELECT * FROM task_outcomes ORDER BY recorded_at DESC, task_id DESC LIMIT ?', limit).map(toRecord), tasks);
}

export interface OutcomesStatus { recent: OutcomeRecord[]; sinceRetro: OutcomeAggregate }

/** `minions status`: the last records and the aggregates since the last retrospective (`retroAt`; null: since the start). */
export function outcomesStatus(db: RuntimeDb, retroAt: string | null, tasks: RegressionLinks = null): OutcomesStatus {
  return { recent: recentOutcomes(db, OUTCOMES_SHOWN, tasks), sinceRetro: outcomeAggregate(db, retroAt ?? new Date(0).toISOString(), tasks) };
}

/** Compact token count, thousands below 1M and millions to one decimal from 1M: 950, 45k, 150k, 1M, 2.1M. */
const mTok = (n: number) => (n >= 999_500 ? `${Math.round(n / 1e5) / 10}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The most frequent hold kind, e.g. " (top: partial 40)"; a tie goes to the first in OUTCOME_HOLD_KINDS, no kinds to ''. */
function topHoldKind(kinds: HoldKinds = {}): string {
  const top = OUTCOME_HOLD_KINDS.reduce((a, k) => ((kinds[k] ?? 0) > (kinds[a] ?? 0) ? k : a));
  return kinds[top] ? ` (top: ${top} ${kinds[top]})` : '';
}

/** One line, e.g. "5 landed, 1 cancelled, median 400k tokens, median 1h20m, 2 repairs, 1 owner question" (null: no records). */
export function outcomeLine(a: OutcomeAggregate): string | null {
  if (!a.count) return null;
  return [
    ...OUTCOMES.filter((o) => a.byOutcome[o]).map((o) => `${a.byOutcome[o]} ${o}`),
    `median ${mTok(a.tokens.median)} tokens`,
    `median ${a.wallMs.median < 60_000 ? `${Math.floor(a.wallMs.median / 1000)}s` : formatMinutes(Math.round(a.wallMs.median / 60_000))}`,
    plural(a.repairs, 'repair'),
    ...(a.conflictRepairs?.count ? [`${plural(a.conflictRepairs.count, 'conflict repair')} (median ${mTok(a.conflictRepairs.medianTokens)} tokens)`] : []),
    plural(a.questions, 'owner question'),
    ...(a.holds ? [`${plural(a.holds, 'hold')}${topHoldKind(a.holdKinds)}`] : []),
    ...(a.regressions ? [plural(a.regressions, 'regression')] : []),
    ...(a.periodicFailures ? [plural(a.periodicFailures, 'periodic failure')] : []),
  ].join(', ');
}

/** The status line (null: nothing recorded since the last retrospective). */
export function humanOutcomes(s: OutcomesStatus): string | null {
  const l = outcomeLine(s.sinceRetro);
  return l ? `task outcomes since the last retrospective: ${l}` : null;
}
