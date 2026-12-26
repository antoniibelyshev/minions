// Process experiments (docs/design/autonomy.md Decision 29 point 6): a control change that is measured over the next n
// landed tasks and kept only when its threshold is met, else rolled back by the dispatcher pass.
//
// Architecture decisions:
// - One row per experiment (table `experiments`), written inside the control lock just before the overlay, with the
//   baseline numbers computed then: later data never shifts them. A crash between the two leaves a row whose change is
//   not in the overlay; evaluation sees that and ends it as `aborted`.
// - States: running -> kept | rolling-back -> rolled-back, or aborted. Each step marks the state first (only from the
//   expected one) and then acts, and every act may be repeated, so a crashed pass is continued by the next. The result
//   is handed over last (reported_at), at least once.
// - While an experiment is active no other change (undo included) may touch its keys, so the rollback restores exactly
//   those keys (control.ts controlRevert) and leaves every later change alone.
// - Only the keys of EXPERIMENT_KEYS may change. The list decides: `roles` and `workflows` are host-owned as a whole,
//   but a role's model and effort and the workflows are what experiments are for.
import type { MinionsConfig } from '../config/schema.js';
import { applyControl } from '../config/resolve.js';
import { MinionsError } from '../core/errors.js';
import {
  changeApplied, controlRevert, getPath, parseKey, type ControlChange, type ControlCommit, type ControlDeps, type KeyChange,
} from './control.js';
import type { RuntimeDb } from './db.js';
import { conflictCounts, median } from './outcomes.js';

export const EXPERIMENT_FINISHED = 'experiment-finished';
export const EXPERIMENT_KEYS: readonly RegExp[] = [/^roles\.[^.]+\.(model|effort)$/, /^(models|workflows|dispatch|execution)\./, /^verification\.(commands|preReview)$/];

export const METRICS = ['median_tokens', 'median_wall_ms', 'repair_rate', 'approval_rate', 'landed_count', 'integration_retries', 'conflicts'] as const;
export type Metric = (typeof METRICS)[number];
/** null: no data (approval_rate without a review). */
export type MetricValues = Record<Metric, number | null>;

const bad = (message: string, hint?: string) => new MinionsError('PRECONDITION', message, hint);

// ---------------------------------------------------------------- threshold

type Term = (values: MetricValues, baseline: number | null) => number | null;
export interface Threshold {
  metrics: Set<Metric>;
  /** Metrics whose comparison uses `baseline`. */
  baselineMetrics: Set<Metric>;
  met(values: MetricValues, baseline: MetricValues): boolean;
}

/** Binary floats: 0.1 + 0.2 counts as equal to 0.3. */
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const COMPARE: Record<string, (a: number, b: number) => boolean> = {
  '<=': (a, b) => a < b || near(a, b), '>=': (a, b) => a > b || near(a, b), '<': (a, b) => a < b && !near(a, b), '>': (a, b) => a > b && !near(a, b),
};

/**
 * expr := and ("or" and)*; and := cmp ("and" cmp)*; cmp := sum (<=|<|>=|>) sum; sum := product (("+"|"-") product)*;
 * product := atom ("*" atom)*; atom := number | metric | "baseline". `baseline` is the baseline of the one metric its
 * comparison names. A comparison on a metric without data is not met.
 */
export function parseThreshold(text: string): Threshold {
  const fail = (why: string) => bad(`Invalid threshold "${text.slice(0, 200)}": ${why}.`, `Example: "median_tokens <= 0.8*baseline and repair_rate <= baseline+0.05"; metrics: ${METRICS.join(', ')}.`);
  const tokens: string[] = [];
  const lex = /\s*(\d+(?:\.\d+)?(?![\w.])|[a-z_]+(?!\w)|<=|>=|[<>*+-])/y;
  const src = text.trim();
  while (lex.lastIndex < src.length) {
    const at = lex.lastIndex;
    const m = lex.exec(src);
    if (!m) throw fail(`unexpected "${src.slice(at).trim().slice(0, 20)}"`);
    tokens.push(m[1]!);
  }
  let i = 0;
  const metrics = new Set<Metric>(), baselineMetrics = new Set<Metric>();
  let named = new Set<Metric>(), usesBaseline = false;

  const atom = (): Term => {
    const t = tokens[i++];
    if (t === undefined) throw fail('it ends too early');
    if (/^\d/.test(t)) return () => Number(t);
    if (t === 'baseline') { usesBaseline = true; return (_v, b) => b; }
    if (!(METRICS as readonly string[]).includes(t)) throw fail(`"${t}" is not a number, a metric or "baseline"`);
    named.add(t as Metric);
    return (v) => v[t as Metric];
  };
  const fold = (next: () => Term, ops: Record<string, (a: number, b: number) => number>) => (): Term => {
    let left = next();
    while (tokens[i] !== undefined && Object.hasOwn(ops, tokens[i]!)) {
      const op = ops[tokens[i++]!]!, a = left, b = next();
      left = (v, base) => { const x = a(v, base), y = b(v, base); return x === null || y === null ? null : op(x, y); };
    }
    return left;
  };
  const sum = fold(fold(atom, { '*': (a, b) => a * b }), { '+': (a, b) => a + b, '-': (a, b) => a - b });
  type Check = (values: MetricValues, baseline: MetricValues) => boolean;
  const comparison = (): Check => {
    named = new Set(); usesBaseline = false;
    const a = sum(), op = tokens[i++];
    if (op === undefined || !Object.hasOwn(COMPARE, op)) throw fail('a comparison needs <=, <, >= or >');
    const b = sum();
    if (named.size !== 1) throw fail('each comparison names exactly one metric');
    const metric = [...named][0]!;
    metrics.add(metric);
    if (usesBaseline) baselineMetrics.add(metric);
    return (v, base) => { const x = a(v, base[metric]), y = b(v, base[metric]); return x !== null && y !== null && COMPARE[op]!(x, y); };
  };
  const list = (next: () => Check, word: string, all: boolean) => (): Check => {
    const parts = [next()];
    while (tokens[i] === word) { i++; parts.push(next()); }
    return (v, b) => (all ? parts.every((p) => p(v, b)) : parts.some((p) => p(v, b)));
  };
  const met = list(list(comparison, 'and', true), 'or', false)();
  if (i < tokens.length) throw fail(`unexpected "${tokens[i]}"`);
  return { metrics, baselineMetrics, met };
}

// ---------------------------------------------------------------- metrics

interface Landed { task_id: string; tokens: number; wall_ms: number; repair_cycles: number; integration_retries: number }
/** The last `n` tasks landed up to `at`. */
const landedBefore = (db: RuntimeDb, at: string, n: number) =>
  db.all<Landed>("SELECT * FROM task_outcomes WHERE outcome = 'landed' AND recorded_at <= ? ORDER BY recorded_at DESC, task_id DESC LIMIT ?", at, n);
/** The first `n` tasks landed after `at`: later ones never change an evaluation. */
const landedAfter = (db: RuntimeDb, at: string, n: number) =>
  db.all<Landed>("SELECT * FROM task_outcomes WHERE outcome = 'landed' AND recorded_at > ? ORDER BY recorded_at, task_id LIMIT ?", at, n);

function metricValues(db: RuntimeDb, rows: Landed[]): MetricValues {
  // Only gate (reviewer) results carry a verdict.
  const verdicts = db.all<{ result_json: string }>(`SELECT result_json FROM leases WHERE status = 'completed' AND result_valid = 1
    AND result_json IS NOT NULL AND task_id IN (SELECT value FROM json_each(?))`, JSON.stringify(rows.map((r) => r.task_id)))
    .map((l) => (JSON.parse(l.result_json) as { verdict?: string }).verdict).filter((v) => v !== undefined);
  const mean = (f: (r: Landed) => number) => (rows.length ? rows.reduce((a, r) => a + f(r), 0) / rows.length : null);
  return {
    median_tokens: rows.length ? median(rows.map((r) => r.tokens)) : null,
    median_wall_ms: rows.length ? median(rows.map((r) => r.wall_ms)) : null,
    repair_rate: rows.length ? rows.filter((r) => r.repair_cycles > 0).length / rows.length : null,
    approval_rate: verdicts.length ? verdicts.filter((v) => v === 'approve').length / verdicts.length : null,
    landed_count: rows.length,
    integration_retries: mean((r) => r.integration_retries),
    // Found by the integrator or by a reviewer.
    conflicts: mean((r) => { const c = conflictCounts(db, r.task_id, r.integration_retries); return c.conflict + c.reviewer; }),
  };
}

// ---------------------------------------------------------------- records

export type ExperimentState = 'running' | 'rolling-back' | 'kept' | 'rolled-back' | 'aborted';
/** `before` / `after`: the overlay's values (absent: not set there); `old` / `new`: the effective ones. */
export interface ExperimentKey extends KeyChange { old?: unknown; new?: unknown }
export interface ExperimentRecord {
  id: string; taskId: string | null; result: ExperimentState;
  keys: ExperimentKey[];
  /** The control revision of the change. */
  revision: number;
  reason: string; note: string | null;
  metric: Metric; threshold: string;
  /** Tasks that must land before it is evaluated, and how many have. */
  n: number; landed: number;
  baselineLanded: number; baseline: MetricValues;
  /** The metrics over the n tasks (null: not evaluated). */
  numbers: MetricValues | null;
  detail: string | null;
  startedAt: string; finishedAt: string | null; reportedAt: string | null;
}

interface Row {
  id: string; task_id: string | null; changes_json: string; revision: number; reason: string; note: string | null; metric: Metric; threshold: string;
  landed: number; baseline_landed: number; baseline_json: string; started_at: string; state: ExperimentState; numbers_json: string | null;
  detail: string | null; finished_at: string | null; reported_at: string | null;
}
const toRecord = (db: RuntimeDb, r: Row): ExperimentRecord => ({
  id: r.id, taskId: r.task_id, result: r.state, keys: JSON.parse(r.changes_json) as ExperimentKey[], revision: r.revision, reason: r.reason, note: r.note,
  metric: r.metric, threshold: r.threshold, n: r.landed, landed: landedAfter(db, r.started_at, r.landed).length,
  baselineLanded: r.baseline_landed, baseline: JSON.parse(r.baseline_json) as MetricValues,
  numbers: r.numbers_json ? JSON.parse(r.numbers_json) as MetricValues : null, detail: r.detail,
  startedAt: r.started_at, finishedAt: r.finished_at, reportedAt: r.reported_at,
});
const getExperiment = (db: RuntimeDb, id: string): ExperimentRecord | null => {
  const r = db.get<Row>('SELECT * FROM experiments WHERE id = ?', id);
  return r ? toRecord(db, r) : null;
};
/** Every experiment: unfinished first, then the newest first. */
export const listExperiments = (db: RuntimeDb): ExperimentRecord[] =>
  db.all<Row>('SELECT * FROM experiments ORDER BY finished_at IS NOT NULL, started_at DESC, id').map((r) => toRecord(db, r));

/** Moves an experiment on, only from the state the caller saw; false when something else moved it first. */
function transition(db: RuntimeDb, id: string, from: ExperimentState, to: ExperimentState, x: { at: string | null; numbers?: MetricValues; detail?: string }): boolean {
  return db.exec('UPDATE experiments SET state = ?, finished_at = ?, numbers_json = COALESCE(?, numbers_json), detail = COALESCE(?, detail) WHERE id = ? AND state = ?',
    to, x.at, x.numbers ? JSON.stringify(x.numbers) : null, x.detail ?? null, id, from).changes > 0;
}

/** Marks a finished experiment as handed over, with its event. */
function markReported(db: RuntimeDb, id: string, at: string): void {
  db.transaction(() => {
    if (!db.exec('UPDATE experiments SET reported_at = ? WHERE id = ? AND reported_at IS NULL', at, id).changes) return;
    const e = getExperiment(db, id)!;
    db.addEvent(EXPERIMENT_FINISHED, e.taskId, { id, result: e.result, revision: e.revision, metric: e.metric, threshold: e.threshold, baseline: e.baseline, numbers: e.numbers, detail: e.detail }, at);
  });
}

// ---------------------------------------------------------------- the control change

export interface ExperimentStart { id: string; landed: number; metric: Metric; threshold: string; baselineLanded: number; note: string | null; taskId: string | null }
export interface ExperimentOptions { start?: ExperimentStart; end?: string }
/** The command-line options of `control set|unset|apply` (`undo` has only endExperiment). */
export interface ExperimentFlags {
  experiment?: string; landed?: string; metric?: string; threshold?: string; baselineLanded?: string; projectNote?: string; task?: string; endExperiment?: string;
}

/** Checks the command-line options (PRECONDITION on a missing or invalid one). */
export function experimentOptions(o: ExperimentFlags): ExperimentOptions {
  const end = o.endExperiment !== undefined ? { end: o.endExperiment } : {};
  if (o.experiment === undefined) {
    if ([o.landed, o.metric, o.threshold, o.baselineLanded, o.projectNote, o.task].some((v) => v !== undefined)) throw bad('--landed, --metric, --threshold, --baseline-landed, --project-note and --task need --experiment <id>.');
    return end;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(o.experiment)) throw bad(`Invalid experiment id "${o.experiment.slice(0, 80)}".`, 'Use letters, digits, ".", "_" and "-" (at most 64).');
  if (o.landed === undefined || o.metric === undefined || o.threshold === undefined) throw bad('An experiment needs --landed <n>, --metric <name> and --threshold <expr>.');
  const count = (name: string, v: string) => {
    if (!/^[1-9]\d{0,3}$/.test(v)) throw bad(`${name} must be a whole number from 1 to 9999.`);
    return Number(v);
  };
  if (!(METRICS as readonly string[]).includes(o.metric)) throw bad(`Unknown metric "${o.metric.slice(0, 40)}".`, `Metrics: ${METRICS.join(', ')}.`);
  const metric = o.metric as Metric;
  if (!parseThreshold(o.threshold).metrics.has(metric)) throw bad(`The threshold does not use the metric ${metric}.`);
  const landed = count('--landed', o.landed);
  return { ...end, start: {
    id: o.experiment, landed, metric, threshold: o.threshold.trim(), baselineLanded: o.baselineLanded === undefined ? landed : count('--baseline-landed', o.baselineLanded),
    note: o.projectNote?.trim() || null, taskId: o.task?.trim().toLowerCase() || null,
  } };
}

function checkKeys(keys: string[]): void {
  const refused = keys.filter((k) => !EXPERIMENT_KEYS.some((r) => r.test(k)));
  if (refused.length) throw bad(`An experiment may not change ${refused.join(', ')}.`, 'Allowed: roles.*.model, roles.*.effort, models.*, workflows.*, verification.commands, verification.preReview, dispatch.*, execution.*.');
}

const overlaps = (a: string, b: string) => a === b || a.startsWith(b + '.') || b.startsWith(a + '.');

/**
 * Runs a control change under the experiment rules: it may not touch the keys of an active experiment unless `end` ends
 * that one (as aborted), and with `start` it becomes an experiment itself.
 */
export async function experimentControl(db: RuntimeDb, d: ControlDeps, o: ExperimentOptions, change: (d: ControlDeps) => Promise<ControlChange>): Promise<ControlChange & { experiment?: ExperimentRecord }> {
  let inserted = false;
  const onCommit = (c: ControlCommit) => {
    db.transaction(() => {
      if (o.end !== undefined) end(db, o.end, c.at);
      const active = listExperiments(db).filter((e) => !e.finishedAt);
      const hit = active.find((e) => e.keys.some((k) => c.keys.some((key) => overlaps(k.key, key))));
      if (hit) {
        throw new MinionsError('CONFLICT', `Experiment ${hit.id} is ${hit.result} on ${hit.keys.map((k) => k.key).join(', ')}; this change touches it.`,
          hit.result === 'running' ? `Wait for its result, or end it with --end-experiment ${hit.id}.` : 'Retry after its rollback.');
      }
      if (o.start) insert(db, d.base, o.start, c);
    });
    inserted = !!o.start;
  };
  try {
    const r = await change({ ...d, onCommit, ...(o.start ? { experiment: o.start.id, checkKeys } : {}) });
    return o.start ? { ...r, experiment: getExperiment(db, o.start.id)! } : r;
  } catch (e) {
    // The write itself failed: nothing changed, so there is nothing to measure.
    if (inserted) db.exec('DELETE FROM experiments WHERE id = ?', o.start!.id);
    throw e;
  }
}

function end(db: RuntimeDb, id: string, at: string): void {
  const e = getExperiment(db, id);
  if (!e) throw new MinionsError('NOT_FOUND', `No experiment ${id.slice(0, 80)}.`, 'See `minions control experiments`.');
  if (!transition(db, id, 'running', 'aborted', { at, detail: 'ended by a control change (--end-experiment)' })) throw bad(`Experiment ${id} is ${e.result}, not running.`);
  markReported(db, id, at);
}

function insert(db: RuntimeDb, base: MinionsConfig, s: ExperimentStart, c: ControlCommit): void {
  if (getExperiment(db, s.id)) throw new MinionsError('CONFLICT', `Experiment ${s.id} already exists.`, 'Use a new id.');
  if (!c.keys.length) throw bad('The change has no effect, so there is nothing to measure.');
  const rows = landedBefore(db, c.at, s.baselineLanded);
  if (rows.length < s.baselineLanded) throw bad(`Only ${rows.length} task(s) landed before the change; the baseline needs ${s.baselineLanded}.`, rows.length ? `Pass --baseline-landed ${rows.length}, or wait.` : 'Wait until tasks have landed.');
  const baseline = metricValues(db, rows);
  const missing = [...parseThreshold(s.threshold).baselineMetrics].filter((m) => baseline[m] === null);
  if (missing.length) throw bad(`No baseline for ${missing.join(', ')}: the last ${s.baselineLanded} landed task(s) have no data for it.`);
  const before = applyControl(base, c.before) as unknown as Record<string, unknown>, after = applyControl(base, c.after) as unknown as Record<string, unknown>;
  const keys: ExperimentKey[] = c.keys.map((key) => {
    const segs = parseKey(key);
    return { key, before: getPath(c.before, segs), after: getPath(c.after, segs), old: getPath(before, segs), new: getPath(after, segs) };
  });
  db.exec(`INSERT INTO experiments (id, task_id, changes_json, revision, reason, note, metric, threshold, landed, baseline_landed, baseline_json, started_at, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`,
  s.id, s.taskId, JSON.stringify(keys), c.revision, c.reason, s.note, s.metric, s.threshold, s.landed, s.baselineLanded, JSON.stringify(baseline), c.at);
}

// ---------------------------------------------------------------- evaluation (the dispatcher pass)

export interface EvaluateDeps {
  db: RuntimeDb;
  state: string;
  /** The config below the control overlay (a rollback is validated on it). */
  base: () => Promise<MinionsConfig>;
  now: () => Date;
  log: (line: string) => void;
  /** Hands a finished experiment to the coordinator; repeated by the next pass when it throws. */
  report: (e: ExperimentRecord, message: string) => Promise<void>;
}

/** Moves every experiment on as far as it goes; one that fails is logged and tried again by the next pass. */
export async function evaluateExperiments(d: EvaluateDeps): Promise<void> {
  for (const { id } of d.db.all<{ id: string }>('SELECT id FROM experiments WHERE reported_at IS NULL ORDER BY started_at, id')) {
    try { await advance(d, id); } catch (e) { d.log(`dispatch: experiment ${id}: ${(e as Error).message}`); }
  }
}

async function advance(d: EvaluateDeps, id: string): Promise<void> {
  const { db } = d;
  const at = d.now().toISOString();
  let e = getExperiment(db, id)!;
  if (e.result === 'running') {
    const rows = landedAfter(db, e.startedAt, e.n);
    if (rows.length < e.n) return;
    const numbers = metricValues(db, rows);
    if (!changeApplied(d.state, e.keys)) transition(db, id, 'running', 'aborted', { at, numbers, detail: 'the change is not in the control overlay (never written, or changed outside `minions control`)' });
    else if (parseThreshold(e.threshold).met(numbers, e.baseline)) transition(db, id, 'running', 'kept', { at, numbers });
    else transition(db, id, 'running', 'rolling-back', { at: null, numbers });
    e = getExperiment(db, id)!;
  }
  if (e.result === 'rolling-back') {
    try {
      const c = await controlRevert({ state: d.state, base: await d.base(), actor: 'dispatcher', now: d.now, experiment: id }, `experiment ${id} missed its threshold: ${e.threshold}`, e.revision, e.keys);
      transition(db, id, 'rolling-back', 'rolled-back', { at, ...(c.keys.length ? { detail: `undone in control revision ${c.revision}` } : {}) });
    } catch (err) {
      // The old values no longer fit the rest of the config: retrying cannot help, the coordinator must decide.
      if ((err as MinionsError).code !== 'INVALID_CONFIG') throw err;
      transition(db, id, 'rolling-back', 'aborted', { at, detail: `the threshold was missed but the rollback is invalid, so the change is still in place: ${(err as Error).message}` });
    }
    e = getExperiment(db, id)!;
  }
  if (!e.finishedAt || e.reportedAt) return;
  d.log(`dispatch: experiment ${id} ${e.result}`);
  await d.report(e, experimentMessage(e));
  markReported(db, id, at);
}

// ---------------------------------------------------------------- text

const num = (v: number | null) => (v === null ? 'no data' : String(Math.round(v * 1000) / 1000));
const changes = (e: ExperimentRecord) => e.keys.map((k) => `${k.key} ${JSON.stringify(k.old) ?? 'unset'} -> ${JSON.stringify(k.new) ?? 'unset'}`).join(', ');

/** The result for the coordinator: the note on the experiment task and the wake. */
export function experimentMessage(e: ExperimentRecord): string {
  const metrics = [...new Set([e.metric, ...parseThreshold(e.threshold).metrics])];
  const numbers = e.numbers ? ` Over ${e.n} landed task(s): ${metrics.map((m) => `${m} ${num(e.numbers![m])} (baseline ${num(e.baseline[m])})`).join(', ')}.` : '';
  return `Experiment ${e.id} finished: ${e.result}${e.detail ? ` (${e.detail})` : ''}. Change (control revision ${e.revision}): ${changes(e)}. Threshold: ${e.threshold}.${numbers} Full record: \`minions control experiments --json\`.`;
}
export const experimentNote = (message: string) => `minions: ${message}`;

/** One line for `control experiments` and `status`. */
export function humanExperiment(e: ExperimentRecord): string {
  return `${e.id}: ${e.result}, ${e.landed}/${e.n} landed; ${changes(e)}; keep if ${e.threshold} (baseline ${e.metric} ${num(e.baseline[e.metric])}${e.numbers ? `, now ${num(e.numbers[e.metric])}` : ''})${e.detail ? `; ${e.detail}` : ''}`;
}
