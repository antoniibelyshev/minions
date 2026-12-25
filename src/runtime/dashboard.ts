// `minions status --dashboard`: one picture of the started tasks and the last finished ones, with the tokens and time
// each stage took. A static, read-only view.
//
// Architecture decisions:
// - Two pure parts: `collectDashboard` (runtime DB rows and the backlog's tasks to a model) and `renderDashboard` (model
//   to text). Neither reads env, secrets, access.json or logs, and time comes in as `now`.
// - The rendered text is printable ASCII only: phones draw other symbols double-width, which breaks the columns.
// - Four fixed stage columns. A tester lease counts in `verify`; a custom role has no column and counts in the total only.
// - A verification in progress is not recorded in the DB, so `verify` shows `waiting` or its last result, never `running`.
// - A wide table that does not fit without cutting figures falls back to the stacked layout.
import type { Task, TaskStatus } from '../backlog/types.js';
import { stripControlChars, truncateCodePoints } from '../core/control-chars.js';
import type { SessionFirstCall } from './coordinator-usage.js';
import type { RuntimeDb } from './db.js';
import { readBlockPrompts, type PromptDay } from './read-block.js';
import { readHolds } from './dispatch-state.js';
import { integrationRows, OPEN_PHASES, VERIFY_EVIDENCE, type IntegrationRow } from './integrator.js';
import { shortTokens, spendSince, utcDayStart } from './spend.js';

export const DASHBOARD_RECENT = 5;
/** Widths up to this one use the stacked layout (Telegram). */
export const NARROW_WIDTH = 60;
const TITLE_MAX = 80;

const IN_FLIGHT: readonly TaskStatus[] = ['implementing', 'testing', 'reviewing', 'changes-requested', 'awaiting-human', 'awaiting-ci', 'merging'];
const FINISHED: readonly TaskStatus[] = ['done', 'delivered', 'cancelled'];

export const STAGES = ['engineer', 'verify', 'review', 'merge'] as const;
export type DashboardStage = (typeof STAGES)[number];
/** waiting: the stage's turn, or it has to run again on newer work; `-`: not reached. */
export type StageState = 'running' | 'ok' | 'fail' | 'waiting' | '-';

export interface StageCell {
  state: StageState;
  /** The recorded result behind the state (a result status or verdict, a verify outcome, an integration phase). */
  outcome: string | null;
  /** Null when none were recorded. */
  tokens: number | null;
  /** Summed over the attempts; null when not derivable. */
  wallMs: number | null;
  attempts: number;
}

export interface DashboardRow {
  id: string; title: string; status: TaskStatus; hold: string | null;
  stages: Record<DashboardStage, StageCell>;
  repairCycles: number;
  /** Leases of every role. */
  attempts: number;
  tokens: number;
  /** First lease start to the last recorded end, or to now while something runs. */
  wallMs: number | null;
  /** How long the current worker or integration has been running. */
  runningMs: number | null;
  /** Since the last lease ended; null while a lease is active, before the first one and once the task is finished. */
  waitingMs: number | null;
}

export interface DashboardModel {
  running: number; holds: number; ready: number; idea: number;
  inFlight: DashboardRow[];
  recent: DashboardRow[];
  totals: { tasks: number; tokens: number; wallMs: number; attempts: number; repairCycles: number };
  /** Spend since the UTC day start, as in `minions status`. */
  today: { since: string; tokens: number; attempts: number };
  /** Bash permission prompts of the sandboxed terminal session, per UTC day (read-block.ts; empty: not counted here). */
  readBlockPrompts: PromptDay[];
  /** `--sessions <n>` only: the headless coordinator sessions, newest first (task-290.1). */
  sessionFirstCalls?: SessionFirstCall[];
}

// ---------------------------------------------------------------- model

interface LeaseFacts {
  id: string; task_id: string; role: string; started_at: string; ended_at: string | null; status: string; head_sha: string | null;
  result_valid: number | null; result_status: string | null; verdict: string | null;
}
interface VerifyFacts { task_id: string; head_sha: string; outcome: string; recorded_at: string }

/** A read that an older DB may not support: empty then. */
function tryRead<T>(f: () => T[]): T[] {
  try { return f(); } catch { return []; }
}
function byTask<T extends { task_id: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) { const l = out.get(r.task_id); if (l) l.push(r); else out.set(r.task_id, [r]); }
  return out;
}
const ms = (iso: string) => Date.parse(iso);
const maxOf = (xs: (string | null | undefined)[]) => xs.reduce<number | null>((a, x) => (x ? Math.max(a ?? 0, ms(x)) : a), null);

/** The latest (cumulative) token figure per lease id. */
function leaseTokens(db: RuntimeDb): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of db.all<{ data_json: string | null }>("SELECT data_json FROM events WHERE kind = 'usage' ORDER BY id")) {
    try {
      const d = JSON.parse(r.data_json ?? 'null') as { key?: unknown; tokens?: unknown } | null;
      if (d && typeof d.key === 'string' && d.key.startsWith('lease:') && typeof d.tokens === 'number') out.set(d.key.slice('lease:'.length), d.tokens);
    } catch { /* not a usage payload */ }
  }
  return out;
}

function leaseResult(l: LeaseFacts): Pick<StageCell, 'state' | 'outcome'> {
  if (l.status === 'active') return { state: 'running', outcome: null };
  // Released, or wound down by a drain: the stage has to run again.
  if (l.status === 'released') return { state: 'waiting', outcome: 'released' };
  if (l.status === 'unvalidated' || l.result_valid === 0) return { state: 'fail', outcome: 'invalid' };
  if (l.result_status === 'partial') return { state: 'waiting', outcome: 'partial' };
  if (l.verdict === 'request-changes') return { state: 'fail', outcome: l.verdict };
  return { state: (l.result_status ?? 'complete') === 'complete' ? 'ok' : 'fail', outcome: l.verdict ?? l.result_status };
}

interface TaskFacts { leases: LeaseFacts[]; verify: VerifyFacts[]; integrations: IntegrationRow[]; tokens: Map<string, number>; now: number }

const isRunning = (i: IntegrationRow) => i.phase !== 'queued' && (OPEN_PHASES as readonly string[]).includes(i.phase);

function stageCells(f: TaskFacts, status: TaskStatus): Record<DashboardStage, StageCell> {
  const ofRole = (role: string) => f.leases.filter((l) => l.role.replace(/-deep$/, '') === role);
  const leaseCell = (leases: LeaseFacts[]): StageCell => {
    const used = leases.map((l) => f.tokens.get(l.id)).filter((n): n is number => n !== undefined);
    return {
      ...(leases.length ? leaseResult(leases.at(-1)!) : { state: '-' as const, outcome: null }),
      tokens: used.length ? used.reduce((a, n) => a + n, 0) : null,
      wallMs: leases.length ? leases.reduce((a, l) => a + Math.max(0, (l.ended_at ? ms(l.ended_at) : f.now) - ms(l.started_at)), 0) : null,
      attempts: leases.length,
    };
  };
  const engineers = ofRole('engineer');
  const reviewers = ofRole('reviewer');
  const testers = ofRole('tester');

  const verify = leaseCell(testers);
  const runs = f.verify.filter((e) => e.outcome !== 'skipped');
  const lastRun = f.verify.at(-1);
  if (lastRun && verify.state !== 'running' && (!testers.length || lastRun.recorded_at >= (testers.at(-1)!.ended_at ?? ''))) {
    verify.state = lastRun.outcome === 'pass' || lastRun.outcome === 'skipped' ? 'ok' : 'fail';
    verify.outcome = lastRun.outcome;
  }
  // Evidence has no duration. The time shown is the gap between the end of the engineer lease that left the verified
  // head and the evidence's recorded_at (so it includes any wait before the run); without such a lease there is none.
  const gaps = new Map<string, number>();
  for (const e of runs) {
    const from = engineers.filter((l) => l.head_sha === e.head_sha && l.ended_at && l.ended_at <= e.recorded_at).at(-1);
    if (from) gaps.set(from.id, ms(e.recorded_at) - ms(from.ended_at!));
  }
  if (gaps.size) verify.wallMs = (verify.wallMs ?? 0) + [...gaps.values()].reduce((a, n) => a + n, 0);
  verify.attempts += runs.length;

  const merge: StageCell = { state: '-', outcome: null, tokens: null, wallMs: null, attempts: 0 };
  const lastMerge = f.integrations.at(-1);
  if (lastMerge) {
    merge.state = isRunning(lastMerge) ? 'running' : lastMerge.phase === 'landed' ? 'ok'
      : lastMerge.phase === 'queued' || lastMerge.phase === 'awaiting-approval' ? 'waiting' : 'fail';
    merge.outcome = lastMerge.outcome ?? lastMerge.phase;
    for (const i of f.integrations) {
      merge.attempts += Math.max(i.attempt, i.phase === 'queued' ? 0 : 1);
      const end = i.ended_at ? ms(i.ended_at) : isRunning(i) ? f.now : null;
      if (i.started_at && end !== null) merge.wallMs = (merge.wallMs ?? 0) + Math.max(0, end - ms(i.started_at));
    }
  }

  const cells = { engineer: leaseCell(engineers), verify, review: leaseCell(reviewers), merge };
  if (FINISHED.includes(status)) {
    for (const s of STAGES) if (cells[s].state === 'waiting') cells[s].state = '-';
    return cells;
  }
  // A result from before the engineer's latest finished work does not count for it: that stage has to run again.
  const work = engineers.at(-1);
  if (work?.ended_at && cells.engineer.state === 'ok') {
    const since = work.ended_at;
    const verified = maxOf([lastRun?.recorded_at, testers.at(-1)?.started_at]);
    if (verified !== null && verified < ms(since)) cells.verify.state = 'waiting';
    if (reviewers.length && reviewers.at(-1)!.started_at < since) cells.review.state = 'waiting';
    if (lastMerge && lastMerge.queued_at < since) cells.merge.state = 'waiting';
  }
  const turn: Partial<Record<TaskStatus, DashboardStage>> = { implementing: 'engineer', 'changes-requested': 'engineer', testing: 'verify', reviewing: 'review', merging: 'merge' };
  const next = turn[status];
  if (next && cells[next].state !== 'running') cells[next].state = 'waiting';
  return cells;
}

/** The dashboard's model from the runtime DB and the backlog's tasks. */
export function collectDashboard(deps: { db: RuntimeDb; tasks: Pick<Task, 'id' | 'title' | 'status'>[]; now: Date; recent?: number }): DashboardModel {
  const { db, tasks } = deps;
  const now = deps.now.getTime();
  const leases = byTask(db.all<LeaseFacts>(`SELECT id, task_id, role, started_at, ended_at, status, head_sha, result_valid,
    CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.status') END AS result_status,
    CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.verdict') END AS verdict
    FROM leases ORDER BY started_at, rowid`));
  const verify = byTask(db.all<VerifyFacts>('SELECT task_id, head_sha, outcome, recorded_at FROM evidence WHERE kind = ? ORDER BY recorded_at, rowid', VERIFY_EVIDENCE));
  const integrations = byTask(tryRead(() => integrationRows(db)));
  const outcomeEnd = new Map(tryRead(() => db.all<{ task_id: string; ended_at: string }>('SELECT task_id, ended_at FROM task_outcomes')).map((o) => [o.task_id, o.ended_at]));
  const repairs = new Map(db.all<{ task_id: string; cycles: number }>('SELECT task_id, cycles FROM repairs').map((r) => [r.task_id, r.cycles]));
  const holds = readHolds(db);
  const tokens = leaseTokens(db);
  const active = (id: string) => leases.get(id)?.find((l) => l.status === 'active');
  const runningMerge = (id: string) => integrations.get(id)?.find(isRunning);

  const lastLeaseEnd = (id: string) => maxOf((leases.get(id) ?? []).map((l) => l.ended_at));
  /** The last recorded end on the task (null: the runtime never worked on it). */
  const lastEnd = (id: string) => maxOf([...(leases.get(id) ?? []).map((l) => l.ended_at), ...(verify.get(id) ?? []).map((e) => e.recorded_at), ...(integrations.get(id) ?? []).map((i) => i.ended_at)]);
  const lastActivity = (id: string) => (active(id) || runningMerge(id) ? now : Math.max(lastEnd(id) ?? 0, maxOf([holds[id]?.at]) ?? 0));
  const finishedAt = (id: string) => maxOf([outcomeEnd.get(id)]) ?? lastLeaseEnd(id);

  const row = (t: Pick<Task, 'id' | 'title' | 'status'>): DashboardRow => {
    const own = leases.get(t.id) ?? [];
    const worker = active(t.id);
    const runningSince = worker?.started_at ?? runningMerge(t.id)?.started_at ?? null;
    const end = runningSince ? now : lastEnd(t.id);
    const ended = lastLeaseEnd(t.id);
    return {
      id: t.id, title: truncateCodePoints(t.title, TITLE_MAX), status: t.status, hold: holds[t.id]?.kind ?? null,
      stages: stageCells({ leases: own, verify: verify.get(t.id) ?? [], integrations: integrations.get(t.id) ?? [], tokens, now }, t.status),
      repairCycles: repairs.get(t.id) ?? 0,
      attempts: own.length,
      tokens: own.reduce((a, l) => a + (tokens.get(l.id) ?? 0), 0),
      wallMs: own.length && end !== null ? Math.max(0, end - ms(own[0]!.started_at)) : null,
      runningMs: runningSince ? Math.max(0, now - ms(runningSince)) : null,
      waitingMs: worker || ended === null || FINISHED.includes(t.status) ? null : Math.max(0, now - ended),
    };
  };

  const shown = tasks.filter((t) => IN_FLIGHT.includes(t.status) || (t.status === 'blocked' && leases.has(t.id)) || holds[t.id] || active(t.id));
  const newest = (at: (id: string) => number) => (a: { id: string }, b: { id: string }) => at(b.id) - at(a.id) || a.id.localeCompare(b.id, 'en', { numeric: true });
  const inFlight = [...shown].sort(newest(lastActivity)).map(row);
  const recent = tasks.filter((t) => FINISHED.includes(t.status) && !shown.includes(t) && finishedAt(t.id) !== null)
    .sort(newest((id) => finishedAt(id)!)).slice(0, deps.recent ?? DASHBOARD_RECENT).map(row);
  const rows = [...inFlight, ...recent];
  const sum = (f: (r: DashboardRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const since = utcDayStart(deps.now);
  // Tokens and attempts do not depend on the billing; naming one keeps the auth env variable unread.
  const today = spendSince({ db, billing: 'subscription' }, since);
  return {
    running: db.activeLeases().length, holds: Object.keys(holds).length,
    ready: tasks.filter((t) => t.status === 'ready').length, idea: tasks.filter((t) => t.status === 'idea').length,
    inFlight, recent,
    totals: { tasks: rows.length, tokens: sum((r) => r.tokens), wallMs: sum((r) => r.wallMs ?? 0), attempts: sum((r) => r.attempts), repairCycles: sum((r) => r.repairCycles) },
    today: { since, tokens: today.tokens, attempts: today.attempts },
    readBlockPrompts: readBlockPrompts(db, deps.now),
  };
}

// ---------------------------------------------------------------- rendering

/** `12s`, `12m`, `1h08`, `2d 3h`. */
export function formatDuration(t: number): string {
  const s = Math.floor(t / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h${String(m % 60).padStart(2, '0')}` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** One line of printable ASCII: accents dropped, common punctuation mapped, anything else `?`. */
const ascii = (s: string) => stripControlChars(s.replace(/\s+/g, ' ')).normalize('NFKD').replace(/\p{M}/gu, '')
  .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2010-\u2015\u2212\u00b7]/g, '-').replace(/\u2192/g, '->')
  .replace(/[^\x20-\x7e]/gu, '?');
const cut = (s: string, width: number) => (s.length <= width ? s : width <= 2 ? s.slice(0, width) : `${s.slice(0, width - 2).trimEnd()}..`);

/** Shorter words for the table, so it fits the default 100 columns. */
const SHORT: Readonly<Record<string, string>> = { running: 'run', waiting: 'wait', 'changes-requested': 'changes' };
const short = (word: string) => SHORT[word] ?? word;

function cellText(c: StageCell): string {
  const figures = [...(c.tokens !== null ? [shortTokens(c.tokens)] : []),
    ...(c.wallMs !== null ? [formatDuration(c.wallMs)] : []), ...(c.attempts > 1 ? [`x${c.attempts}`] : [])];
  const word = c.state === 'ok' ? (c.outcome === 'skipped' ? 'skipped' : c.tokens === null ? 'ok' : '') : c.state === '-' && figures.length ? '' : c.state;
  return [word, ...figures].filter(Boolean).join(' ');
}
const totalText = (r: DashboardRow) => [shortTokens(r.tokens), ...(r.wallMs !== null ? [formatDuration(r.wallMs)] : []), ...(r.repairCycles ? [`r${r.repairCycles}`] : [])].join(' ');
/** The waiting time, unless an integration runs meanwhile. */
const waitText = (r: DashboardRow) => (r.waitingMs !== null && r.runningMs === null ? formatDuration(r.waitingMs) : null);

/** Joins parts with `sep`, starting a new indented line where the next part would pass the width. */
function wrap(parts: string[], sep: string, width: number, indent = ''): string[] {
  const lines: string[] = [];
  let line = '';
  for (const p of parts) {
    if (line && line.length + sep.length + p.length <= width) line += sep + p;
    else { if (line) lines.push(line); line = cut((lines.length ? '  ' : '') + indent + p, width); }
  }
  return line ? [...lines, line] : lines;
}

const COLUMNS = ['task', 'stage', ...STAGES, 'total'] as const;
const GAP = '  ';

/** The table's lines ([head, ...rows]), or null when the figures do not fit the width. */
function table(rows: DashboardRow[], width: number): string[] | null {
  const stage = rows.map((r) => { const w = waitText(r); return `${ascii(short(r.status))}${w ? ` wait ${w}` : ''}`; });
  const cells = rows.map((r, i) => [`${ascii(r.id)} ${ascii(r.title)}`.trimEnd(), `${stage[i]}${r.hold ? ` hold ${ascii(r.hold)}` : ''}`, ...STAGES.map((s) => cellText(r.stages[s]).replace(/^\w+/, short)), totalText(r)]);
  const widths = COLUMNS.map((c, i) => Math.max(c.length, ...cells.map((r) => r[i]!.length)));
  // Too wide: the titles shrink first, then the hold kinds, then the titles go. Figures are never cut.
  const idWidth = Math.max(COLUMNS[0].length, ...rows.map((r) => ascii(r.id).length));
  const stageMin = Math.max(COLUMNS[1].length, ...rows.map((r, i) => stage[i]!.length + (r.hold ? ' hold'.length : 0)));
  const over = () => widths.reduce((a, w) => a + w, 0) + GAP.length * (widths.length - 1) - width;
  for (const [col, min] of [[0, idWidth + 12], [1, stageMin], [0, idWidth]] as const) {
    if (over() > 0) widths[col] = Math.min(widths[col]!, Math.max(min, widths[col]! - over()));
  }
  if (over() > 0) return null;
  return [[...COLUMNS], ...cells].map((r) => r.map((c, i) => cut(c, widths[i]!).padEnd(widths[i]!)).join(GAP).trimEnd());
}

/** The stacked block of one task: its position, title, stage cells and total. */
function block(r: DashboardRow, width: number): string[] {
  const wait = waitText(r);
  const notes = [...(r.runningMs !== null ? [`(running ${formatDuration(r.runningMs)})`] : []), ...(r.hold ? [`(hold ${ascii(r.hold)})`] : []), ...(wait ? [`(waiting ${wait})`] : [])];
  return [
    ...wrap([`${ascii(r.id)}  ${ascii(r.status)}`, ...notes], ' ', width),
    ...(r.title ? [cut(`  ${ascii(r.title)}`, width)] : []),
    ...wrap(STAGES.map((s) => `${s === 'engineer' ? 'eng' : s} ${cellText(r.stages[s])}`), ' | ', width, '  '),
    cut(`  total ${totalText(r)}`, width),
  ];
}

/** One line per headless session: what its first call wrote to and read from the prompt cache, and its total. */
function firstCallLines(calls: SessionFirstCall[], width: number): string[] {
  const k = (n: number) => shortTokens(Math.round(n));
  const mean = (f: (c: SessionFirstCall) => number) => k(calls.reduce((a, c) => a + f(c), 0) / calls.length);
  return ['', ...wrap(['session first calls:', ...(calls.length ? [`mean cache write ${mean((c) => c.first.cacheWrite)},`, `read ${mean((c) => c.first.cacheRead)}`, `(${calls.length})`] : ['none'])], ' ', width),
    ...calls.flatMap((c) => wrap([c.startedAt.slice(0, 16).replace('T', ' '), ascii(c.key), ascii(c.model ?? '?'), `write ${k(c.first.cacheWrite)}`, `read ${k(c.first.cacheRead)}`,
      `total ${k(c.total.input + c.total.cacheRead + c.total.cacheWrite + c.total.output)}`, `x${c.calls}`], GAP, width))];
}

/** The dashboard as text: a table, or stacked blocks at NARROW_WIDTH and below. No line is longer than `width`. */
export function renderDashboard(m: DashboardModel, o: { width: number; now: Date }): string {
  const { width } = o;
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const rows = [...m.inFlight, ...m.recent];
  const lines = width > NARROW_WIDTH ? table(rows, width) : null;
  const ruler = `-- recent ${'-'.repeat(Math.max(0, (lines ? Math.max(...lines.map((l) => l.length)) : width) - '-- recent '.length))}`;
  const none = ['(no task in flight)'];
  const body = lines
    ? [lines[0]!, ...(m.inFlight.length ? lines.slice(1, 1 + m.inFlight.length) : none), ...(m.recent.length ? [ruler, ...lines.slice(1 + m.inFlight.length)] : [])]
    : [...(m.inFlight.length ? m.inFlight.flatMap((r) => block(r, width)) : none), ...(m.recent.length ? [ruler, ...m.recent.flatMap((r) => block(r, width))] : [])];
  return [
    ...wrap(['minions dashboard', `${o.now.toISOString().slice(0, 16).replace('T', ' ')} UTC`], GAP, width),
    ...wrap([`running ${m.running}`, `holds ${m.holds}`, `ready ${m.ready}`, `idea ${m.idea}`], ' | ', width),
    '', ...body, '',
    ...wrap([`shown: ${count(m.totals.tasks, 'task')}`, `${shortTokens(m.totals.tokens)} tokens`, formatDuration(m.totals.wallMs), count(m.totals.attempts, 'attempt'), count(m.totals.repairCycles, 'repair')], ' | ', width),
    ...wrap([`today (UTC): ${shortTokens(m.today.tokens)} tokens`, count(m.today.attempts, 'attempt')], ' | ', width),
    ...(m.readBlockPrompts.length ? wrap(['Bash prompts answered/waiting (UTC):', ...m.readBlockPrompts.map((p) => `${p.day.slice(5)}: ${p.answered}/${p.waiting}`)], ' ', width) : []),
    ...(m.sessionFirstCalls ? [...firstCallLines(m.sessionFirstCalls, width), ''] : []),
    ...wrap(['xN = attempts', 'rN = repair cycles'], ' | ', width),
  ].map((l) => cut(l, width)).join('\n');
}
