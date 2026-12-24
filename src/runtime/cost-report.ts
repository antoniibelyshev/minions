// `minions work spend --report`: what a landed task cost and how often tasks land without trouble, measured from the
// records the runtime already has (docs/process/reports/ holds the dated results). Read-only.
//
// Architecture decisions:
// - The cohort is the tasks whose first lease started in the range; each is counted with all its leases. Only the
//   shared coordinator tokens are counted by when they were recorded, per task that landed in the same time.
// - The outcome is the task's current backlog status, else its outcome record: a record is written once, so a blocked
//   task that landed later stays recorded as blocked. Everything else is read as `outcomeFacts` reads it, which also
//   covers the tasks from before the outcome records.
// - A landed task ends with its last lease or integration. Its last event is no use here: cleanup comes days later.
// - Worker tokens come in two kinds that must not be mixed. A worker the dispatcher launched reports every API call's
//   tokens, cache reads included; one the coordinator launched (before the autopilot) has its task-notification total,
//   which is several times smaller for the same work. Each kind has its own row, and a task with both is in neither.
// - Shared coordinator sessions are a per-landed-task share, never added to a task's own numbers.
// - A model without a known price gets no USD figure, rather than another model's price.
import type { Task } from '../backlog/types.js';
import { MinionsError } from '../core/errors.js';
import { totalOf, weightedMTok } from './coordinator-usage.js';
import type { RuntimeDb } from './db.js';
import { DISPATCH_HOLDER } from './dispatch-state.js';
import type { FleetSnapshot } from './fleet.js';
import { median, outcomeFacts, TERMINAL_OUTCOME, type Outcome } from './outcomes.js';
import type { WorkerResult } from './results.js';
import { usageEntries, usdPerMTok, type KeyTally } from './spend.js';
import { PERIODIC_LABEL } from './verify-step.js';

export const USD_LABEL = 'estimate at API prices';
/**
 * The coordinator redesign on main: `from` is the landing of thread sessions, the gateway and the autopilot
 * (Decisions 6, 7 and 10; 2827998b), `to` that of task-152.1 (5eb83842), which made headless sessions the only way.
 * Before: landed before `from`. After: started at or after `to`. The tasks between ran on a mix and are in neither.
 */
export const REDESIGN = { from: '2026-11-14T09:50:22.000Z', to: '2026-11-16T23:13:59.000Z' } as const;
/** Fewer tasks than this on a side: no before/after conclusion. */
export const MIN_COMPARED = 10;

type ReportTask = Pick<Task, 'id' | 'title' | 'status' | 'labels'> & Partial<Pick<Task, 'job' | 'regressionOf'>>;

export interface Stat { n: number; median: number | null; mean: number | null; p90: number | null }
/** A part of `n`. */
export interface Share { count: number; n: number; share: number | null }
export interface Cost { tokens: Stat; usd: Stat }

export interface CostBlock {
  landed: number;
  workers: {
    /** Launched by the dispatcher: every API call's tokens, cache reads included. */
    dispatcher: Cost;
    /** Launched by the coordinator: the task-notification total. */
    notification: Cost;
    /** Landed tasks in neither row: both kinds of figure, or none. */
    mixed: number; unmeasured: number;
    /** Tasks in the rows with a lease that has no figure (their cost is understated). */
    understated: number;
  };
  /** The tasks' own coordinator sessions; n: landed tasks with a measured one. */
  taskSessions: Cost;
}
/** Coordinator, thread, general and terminal sessions, over the tasks landed in the same time. */
export interface SharedCost {
  since: string | null; until: string; landed: number; tokens: number; perLandedTask: number | null;
  usdPerLandedTask: number | null; unpricedTokens: number; perRole: Record<string, number>;
}
export interface SuccessBlock {
  started: number;
  landed: Share; cancelled: Share; blocked: Share; open: Share;
  firstReviewApproved: Share; landedWithoutRepair: Share;
  repairCycles: Stat;
  /** Dispatcher holds plus owner questions per started task, and each alone. */
  interventions: Stat; holds: number; questions: number;
  /** Landed tasks that a later fix names as its cause. */
  regressions: Share;
}
export interface CompareSide { cost: CostBlock; shared: SharedCost; success: SuccessBlock }

export interface CostReport {
  project: string; since: string; until: string; usdLabel: typeof USD_LABEL;
  cost: CostBlock; shared: SharedCost; success: SuccessBlock;
  /** Started tasks without an outcome record: the outcome comes from the backlog alone. */
  reconstructed: number;
  /** Models without a known price (their tokens have no USD figure). */
  unpricedModels: string[];
  redesign: {
    from: string; to: string; before: CompareSide; after: CompareSide;
    /** Tasks left out: not engineer plus reviewer work, and landed or started between the two dates. */
    notComparable: number; between: number;
    /** Why the sides cannot be compared (empty: they can). */
    limits: string[];
  };
  /** The fleet snapshot's 30-day figures of the other projects on this device (null: no snapshot). */
  otherProjects: { writtenAt: string; projects: { name: string; since: string; landed: number; medianTokens: number; repairRate: number }[]; unavailable: string[] } | null;
}

export interface CostReportInput {
  db: RuntimeDb; tasks: readonly ReportTask[]; project: string; defaultModel: string | null; now: Date;
  since?: string; until?: string; fleet?: FleetSnapshot | null;
}

/** A `--since` / `--until` value as an ISO time (UTC); a plain `--until` date includes that day. */
export function reportBound(flag: '--since' | '--until', value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const t = day || /^\d{4}-\d{2}-\d{2}T.+(Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(t) || (day && new Date(t).toISOString().slice(0, 10) !== value)) throw new MinionsError('PRECONDITION', `${flag} is not a date: "${value}".`, 'Use YYYY-MM-DD (UTC) or an ISO time with a zone.');
  return new Date(t + (day && flag === '--until' ? 86_400_000 : 0)).toISOString();
}

// ---------------------------------------------------------------- figures

function stat(xs: number[]): Stat {
  if (!xs.length) return { n: 0, median: null, mean: null, p90: null };
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return {
    n: s.length, median: s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2, mean: s.reduce((a, b) => a + b, 0) / s.length,
    p90: s[Math.ceil(s.length * 0.9) - 1]!,
  };
}
const share = (count: number, n: number): Share => ({ count, n, share: n ? count / n : null });

interface Spend { tokens: number; usd: number | null }
interface TaskFacts {
  id: string; outcome: Outcome | 'open'; startedAt: string; endedAt: string;
  workers: Spend | null; kind: 'dispatcher' | 'notification' | 'mixed' | null; understated: boolean; session: Spend | null;
  firstReview: 'approve' | 'request-changes' | null;
  repairCycles: number; holds: number; questions: number; regressions: number; recorded: boolean; comparable: boolean;
}

/** The first review that gave a verdict (a reviewer stopped by a drain or a crash gave none). */
function firstVerdict(leases: { role: string; result_json: string | null; result_valid: number | null }[]): TaskFacts['firstReview'] {
  for (const l of leases) {
    if (l.role !== 'reviewer' || l.result_valid !== 1 || !l.result_json) continue;
    const { verdict } = JSON.parse(l.result_json) as Partial<WorkerResult>;
    if (verdict) return verdict;
  }
  return null;
}

/** Ordinary engineer plus reviewer work: no other stage, no design-only task, QA sweep, job or periodic-verification fix. */
function isComparable(t: ReportTask | undefined, roles: Set<string>): boolean {
  if (!t || roles.size !== 2 || !roles.has('engineer') || !roles.has('reviewer')) return false;
  return !t.job && !t.labels.some((l) => ['design', 'qa-sweep', 'job', PERIODIC_LABEL].includes(l))
    && !/^(design\b|qa sweep\b|periodic verification failed\b)/i.test(t.title);
}

export function costReport(i: CostReportInput): CostReport {
  const { db } = i;
  const until = i.until ?? i.now.toISOString();
  const byId = new Map(i.tasks.map((t) => [t.id, t]));
  const unpriced = new Set<string>();
  const usd = (e: KeyTally): number | null => {
    const model = e.model ?? i.defaultModel;
    const rate = usdPerMTok(model);
    if (rate === null) { unpriced.add(model ?? 'unknown'); return null; }
    return (e.components ? weightedMTok(e.components) : e.tokens / 1e6) * rate;
  };
  const spend = (es: KeyTally[]): Spend | null => (es.length ? {
    tokens: es.reduce((a, e) => a + e.tokens, 0),
    usd: es.map(usd).reduce((a, b) => (a === null || b === null ? null : a + b), 0),
  } : null);

  const entries = usageEntries(db);
  const leaseUse = new Map(entries.filter((e) => e.scope === 'lease').map((e) => [e.key, e]));
  const recorded = new Map(db.all<{ task_id: string; outcome: Outcome }>('SELECT task_id, outcome FROM task_outcomes').map((r) => [r.task_id, r.outcome]));
  const regressions = new Map<string, number>();
  for (const { regressionOf: r } of i.tasks) if (r) regressions.set(r, (regressions.get(r) ?? 0) + 1);

  const all = db.all<{ task_id: string }>('SELECT DISTINCT task_id FROM leases').map(({ task_id: id }): TaskFacts => {
    const t = byId.get(id);
    const leases = db.all<{ id: string; role: string; holder: string | null; result_json: string | null; result_valid: number | null }>(
      'SELECT id, role, holder, result_json, result_valid FROM leases WHERE task_id = ? ORDER BY started_at, attempt', id);
    const f = outcomeFacts(db, id, t?.status ?? '');
    const measured = leases.filter((l) => leaseUse.has(`lease:${l.id}`));
    const launched = new Set(measured.map((l) => (l.holder === DISPATCH_HOLDER ? 'dispatcher' as const : 'notification' as const)));
    return {
      id, outcome: t ? TERMINAL_OUTCOME[t.status] ?? 'open' : recorded.get(id) ?? 'open',
      startedAt: f.leases[0]!.started_at,
      endedAt: [...f.leases.map((l) => l.ended_at ?? l.started_at), f.lastIntegrationAt ?? ''].reduce((a, b) => (a > b ? a : b)),
      workers: spend(measured.map((l) => leaseUse.get(`lease:${l.id}`)!)), understated: measured.length < leases.length,
      kind: launched.size > 1 ? 'mixed' : [...launched][0] ?? null,
      session: spend(entries.filter((e) => e.sessionKey === `task:${id}`)),
      firstReview: firstVerdict(leases), repairCycles: f.repairCycles, holds: f.holds, questions: f.questions,
      regressions: regressions.get(id) ?? 0, recorded: recorded.has(id), comparable: isComparable(t, new Set(leases.map((l) => l.role))),
    };
  });

  const cost = (tasks: TaskFacts[]): CostBlock => {
    const landed = tasks.filter((t) => t.outcome === 'landed');
    const of = (xs: (Spend | null)[]): Cost => {
      const s = xs.filter((x): x is Spend => x !== null);
      return { tokens: stat(s.map((x) => x.tokens)), usd: stat(s.flatMap((x) => (x.usd === null ? [] : [x.usd]))) };
    };
    const kind = (k: TaskFacts['kind']) => landed.filter((t) => t.kind === k);
    const rows = [...kind('dispatcher'), ...kind('notification')];
    return {
      landed: landed.length,
      workers: {
        dispatcher: of(kind('dispatcher').map((t) => t.workers)), notification: of(kind('notification').map((t) => t.workers)),
        mixed: kind('mixed').length, unmeasured: kind(null).length, understated: rows.filter((t) => t.understated).length,
      },
      taskSessions: of(landed.map((t) => t.session)),
    };
  };

  const firstMeasured = entries.filter((e) => e.scope === 'session').reduce<string | null>((a, e) => (a && a < e.firstAt ? a : e.firstAt), null);
  /** Shared tokens recorded in [from, to), from the first measured session on, over every task landed in that time. */
  const shared = (from: string, to: string): SharedCost => {
    const none = { landed: 0, tokens: 0, perLandedTask: null, usdPerLandedTask: null, unpricedTokens: 0, perRole: {} };
    if (!firstMeasured || firstMeasured >= to) return { since: null, until: to, ...none };
    const since = from > firstMeasured ? from : firstMeasured;
    const es = usageEntries(db, since, to).filter((e) => e.scope === 'session' && !e.sessionKey?.startsWith('task:'));
    const landed = all.filter((t) => t.outcome === 'landed' && t.endedAt >= since && t.endedAt < to).length;
    const perRole: Record<string, number> = {};
    let tokens = 0, dollars = 0, unpricedTokens = 0;
    for (const e of es) {
      tokens += e.tokens;
      perRole[e.role ?? 'coordinator'] = (perRole[e.role ?? 'coordinator'] ?? 0) + e.tokens;
      const d = usd(e);
      if (d === null) unpricedTokens += e.tokens; else dollars += d;
    }
    return {
      since, until: to, landed, tokens, perLandedTask: landed ? tokens / landed : null,
      usdPerLandedTask: landed && !unpricedTokens ? dollars / landed : null, unpricedTokens, perRole,
    };
  };

  const success = (tasks: TaskFacts[]): SuccessBlock => {
    const landed = tasks.filter((t) => t.outcome === 'landed');
    const reviewed = tasks.filter((t) => t.firstReview);
    const count = (o: TaskFacts['outcome']) => share(tasks.filter((t) => t.outcome === o).length, tasks.length);
    const sum = (k: 'holds' | 'questions') => tasks.reduce((a, t) => a + t[k], 0);
    return {
      started: tasks.length, landed: count('landed'), cancelled: count('cancelled'), blocked: count('blocked'), open: count('open'),
      firstReviewApproved: share(reviewed.filter((t) => t.firstReview === 'approve').length, reviewed.length),
      landedWithoutRepair: share(landed.filter((t) => t.repairCycles === 0).length, landed.length),
      repairCycles: stat(landed.map((t) => t.repairCycles)), interventions: stat(tasks.map((t) => t.holds + t.questions)),
      holds: sum('holds'), questions: sum('questions'), regressions: share(landed.filter((t) => t.regressions).length, landed.length),
    };
  };

  const since = i.since ?? all.reduce((a, t) => (a < t.startedAt ? a : t.startedAt), until);
  const cohort = all.filter((t) => t.startedAt >= since && t.startedAt < until);
  const comparable = cohort.filter((t) => t.comparable && t.outcome !== 'open');
  const beforeTasks = comparable.filter((t) => t.endedAt < REDESIGN.from);
  const afterTasks = comparable.filter((t) => t.startedAt >= REDESIGN.to);
  const side = (tasks: TaskFacts[], from: string, to: string): CompareSide => ({ cost: cost(tasks), shared: shared(from, to), success: success(tasks) });
  const before = side(beforeTasks, since, until < REDESIGN.from ? until : REDESIGN.from);
  const after = side(afterTasks, since > REDESIGN.to ? since : REDESIGN.to, until);
  const fewer = (what: string, n: (s: CompareSide) => number) =>
    (n(before) < MIN_COMPARED || n(after) < MIN_COMPARED ? [`${what}: n=${n(before)} before, n=${n(after)} after (at least ${MIN_COMPARED} needed on each side)`] : []);
  const kinds = (['dispatcher', 'notification'] as const).filter((k) => [before, after].every((s) => s.cost.workers[k].tokens.n >= MIN_COMPARED));

  return {
    project: i.project, since, until, usdLabel: USD_LABEL, cost: cost(cohort), shared: shared(since, until), success: success(cohort),
    reconstructed: cohort.filter((t) => !t.recorded).length, unpricedModels: [...unpriced].sort(),
    redesign: {
      ...REDESIGN, before, after,
      notComparable: cohort.filter((t) => t.outcome !== 'open').length - comparable.length,
      between: comparable.length - beforeTasks.length - afterTasks.length,
      limits: [
        ...fewer('landed tasks', (s) => s.cost.landed),
        ...(kinds.length ? [] : ['worker tokens: no kind of figure (dispatcher total, task-notification total) covers enough tasks on both sides, and the two kinds do not compare']),
        ...fewer('coordinator tokens (tasks landed while they were measured)', (s) => s.shared.landed),
      ],
    },
    otherProjects: i.fleet ? {
      writtenAt: i.fleet.writtenAt,
      projects: i.fleet.projects.flatMap((p) => (p.last30Days ? [{ name: p.name, since: p.last30Days.since, landed: p.last30Days.landed, medianTokens: p.last30Days.medianTokens, repairRate: p.last30Days.repairRate }] : [])),
      unavailable: i.fleet.projects.filter((p) => !p.last30Days).map((p) => p.name),
    } : null,
  };
}

// ---------------------------------------------------------------- markdown

const tok = (n: number | null) => (n === null ? 'n/a' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));
const money = (n: number | null) => (n === null ? 'n/a' : `$${n.toFixed(2)}`);
const dec = (n: number | null) => (n === null ? 'n/a' : String(Math.round(n * 100) / 100));
const pct = (s: Share) => (s.share === null ? 'n/a (n=0)' : `${Math.round(s.share * 100)}% (${s.count} of n=${s.n})`);
const table = (head: string[], rows: string[][]) => [head, head.map(() => '-'), ...rows].map((r) => `| ${r.map((c) => c.replace(/\|/g, '\\|')).join(' | ')} |`);
const WORKERS = { dispatcher: 'Workers, dispatcher total', notification: 'Workers, task-notification total' } as const;

/** The report as markdown: every table names its date range and every figure its n. */
export function costReportMarkdown(r: CostReport): string {
  const range = (a: string, b: string) => `${a.slice(0, 16)}Z to ${b.slice(0, 16)}Z`;
  const cohort = range(r.since, r.until);
  const costRow = (name: string, c: Cost, f: (s: Stat, m: (n: number | null) => string) => string[]) => [
    [name, String(c.tokens.n), ...f(c.tokens, tok)], [`${name}, USD (${USD_LABEL})`, String(c.usd.n), ...f(c.usd, money)],
  ];
  const three = (s: Stat, m: (n: number | null) => string) => [m(s.median), m(s.mean), m(s.p90)];
  const { cost, shared, success: s, redesign: d } = r;
  const sharedText = (x: SharedCost) => (x.since ? `${tok(x.perLandedTask)} (n=${x.landed}, ${range(x.since, x.until)})` : 'n/a (not measured)');
  const sharedUsd = (x: SharedCost) => (x.since ? `${money(x.usdPerLandedTask)} (n=${x.landed})` : 'n/a (not measured)');
  const med = (x: Stat, m: (n: number | null) => string) => `${m(x.median)} (n=${x.n})`;
  const compare = (name: string, f: (x: CompareSide) => string) => [name, f(d.before), f(d.after)];
  const o = r.otherProjects;
  return [
    `## ${r.project}: cost and reliability`, '',
    `Tasks first started ${cohort} (UTC): ${s.started} started, ${cost.landed} landed. Every USD figure is an ${USD_LABEL}, not a bill.`, '',
    `### Cost per landed task (${cohort})`, '',
    ...table(['', 'n', 'median', 'mean', 'p90'], [
      ...(['dispatcher', 'notification'] as const).filter((k) => cost.workers[k].tokens.n || k === 'dispatcher').flatMap((k) => costRow(WORKERS[k], cost.workers[k], three)),
      ...costRow('Coordinator, the task\'s own sessions', cost.taskSessions, three),
    ]), '',
    `- Shared coordinator sessions, per landed task (a share, not in the table): ${sharedText(shared)}, USD ${sharedUsd(shared)} (${USD_LABEL}). By role: ${Object.entries(shared.perRole).map(([k, v]) => `${k} ${tok(v)}`).join(', ') || 'none'}.`,
    '- A dispatcher total counts every API call with its cache reads; a task-notification total does not. Never compare the two.',
    '- Worker tokens have no input, output and cache split, so their USD figure prices each token at the input rate. Most are cache reads (a tenth of that rate), so it is far too high.',
    `- Landed tasks not in the worker rows: ${cost.workers.mixed} with both kinds of total, ${cost.workers.unmeasured} without one. ${cost.workers.understated} in the rows have a lease without a figure (understated).`,
    ...(r.unpricedModels.length ? [`- No known price, so no USD figure: ${r.unpricedModels.join(', ')}.`] : []), '',
    `### Success (${cohort})`, '',
    ...table(['Measure', 'Value'], [
      ['Landed, of started tasks', pct(s.landed)], ['Cancelled', pct(s.cancelled)], ['Blocked', pct(s.blocked)], ['Still open', pct(s.open)],
      ['Approved by the first review with a verdict', pct(s.firstReviewApproved)], ['Landed without a repair cycle', pct(s.landedWithoutRepair)],
      ['Repair cycles per landed task', `mean ${dec(s.repairCycles.mean)}, p90 ${dec(s.repairCycles.p90)} (n=${s.repairCycles.n})`],
      ['Interventions per started task', `mean ${dec(s.interventions.mean)}, p90 ${dec(s.interventions.p90)} (n=${s.interventions.n}): ${s.holds} dispatcher holds (the coordinator answers most), ${s.questions} owner questions`],
      ['Landed tasks with a linked regression', pct(s.regressions)],
    ]), '',
    `${r.reconstructed} of n=${s.started} have no outcome record; their outcome is the backlog status.`, '',
    '### Before and after the coordinator redesign', '',
    `Before: landed before ${d.from}. After: started from ${d.to}. Only finished engineer-plus-reviewer tasks; left out: ${d.notComparable} of another kind, ${d.between} between the dates.`, '',
    ...(d.limits.length ? ['**The records do not support a fair before/after comparison**, so only the current numbers follow:', '', ...d.limits.map((l) => `- ${l}`), ''] : []),
    ...table(d.limits.length ? ['Median per landed task', 'After'] : ['Median per landed task', 'Before', 'After'], [
      ...(['dispatcher', 'notification'] as const).filter((k) => d.after.cost.workers[k].tokens.n).flatMap((k) => [
        compare(WORKERS[k], (x) => med(x.cost.workers[k].tokens, tok)), compare(`${WORKERS[k]}, USD (${USD_LABEL})`, (x) => med(x.cost.workers[k].usd, money)),
      ]),
      compare('Coordinator, the task\'s own sessions', (x) => med(x.cost.taskSessions.tokens, tok)),
      compare(`Coordinator, the task's own sessions, USD (${USD_LABEL})`, (x) => med(x.cost.taskSessions.usd, money)),
      compare('Shared coordinator sessions (share, all landed tasks)', (x) => sharedText(x.shared)),
      compare(`Shared coordinator sessions, USD (${USD_LABEL})`, (x) => sharedUsd(x.shared)),
      compare('Approved by the first review with a verdict', (x) => pct(x.success.firstReviewApproved)),
      compare('Landed without a repair cycle', (x) => pct(x.success.landedWithoutRepair)),
    ].map((row) => (d.limits.length ? [row[0]!, row[2]!] : row))), '',
    `After covers ${range(d.after.shared.since ?? d.to, d.after.shared.until)}. Not controlled for: models, spend caps, package sizes, and verification before review.`,
    ...(o ? ['', '### Other projects on this device', '', `From the fleet snapshot of ${o.writtenAt.slice(0, 16)}Z: all finished tasks of the last 30 days, worker tokens only. For the full report run the command in each project.`, '',
      ...table(['Project', 'Since', 'Landed', 'Median worker tokens', 'Share with a repair'], [
        ...o.projects.map((p) => [p.name, p.since.slice(0, 10), `n=${p.landed}`, tok(p.medianTokens), `${Math.round(p.repairRate * 100)}%`]),
        ['Total', '', `n=${o.projects.reduce((a, p) => a + p.landed, 0)}`, 'n/a (medians do not add up)', ''],
      ]), ...(o.unavailable.length ? ['', `No figures: ${o.unavailable.join(', ')}.`] : [])] : []),
  ].join('\n');
}
