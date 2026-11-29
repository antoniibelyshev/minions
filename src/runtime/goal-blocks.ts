// Blocked planning (docs/design/autonomy.md Decision 18.2): recording a goal blocked (compute | owner | other), the
// owner's compute poll (Run now / Schedule overnight / Skip) and applying its answer, without a model turn.
//
// - `record blocked compute` makes the runtime (not the model) enqueue one `question` outbox item, key
//   `compute:<goalId>:<fingerprint>.<goal hash>`, held per the owner's holds (questions: the digest by default). Never asked again
//   while the key exists, and never when the owner already skipped the same job for the unchanged goal.
// - `answer run-now|overnight` creates the job task once (idempotency key = the poll key, labels `job` and
//   `goal:<id>`, provenance user-decision), records the choice and, for overnight, the next window start; `skip`
//   remembers the skip. The gateway applies poll votes through the same function as `backlog goals answer`.
// - The job task is created `ready` with the job spec in its meta block (a job task never goes to a model worker)
//   and its job is queued at once (`minions work job`, Decision 18.1): run-now is due now, overnight carries the
//   window start as not_before, so the dispatcher starts it in the window. A repeated answer queues nothing twice;
//   a changed choice moves a still-queued job's not_before, and a later skip cancels a job that has not started.
import { JOB_LABEL, parseJobSpec } from '../backlog/job-spec.js';
import type { BacklogAdapter, Task } from '../backlog/types.js';
import type { MinionsConfig } from '../config/schema.js';
import { MinionsError } from '../core/errors.js';
import type { RuntimeDb } from './db.js';
import { holdFor } from './digest.js';
import { activeJobOf, cancelJob, queueJob } from './jobs.js';
import {
  COMPUTE_OPTIONS, computeKey, goalHashOf, goalsView, jobFingerprint, JobDraftSchema, readAdoptedGoals, readGoalsState, withGoalsLock, writeGoalsState,
  type BlockContext, type BlockReason, type BlockRecord, type ComputeChoice, type GoalsState, type JobDraft,
} from './goals.js';
import { enqueue, MAX_POLL_QUESTION_LENGTH } from './outbox.js';
import { routineSettings } from './routine.js';
import { localDate, zonedParts, zonedTimeToUtc } from './zoned-time.js';

/** What decides block lapses at runtime: the clock, routine.blockedRecheckHours and answered outbox questions. */
export function blockContext(db: RuntimeDb | null, cfg: Pick<MinionsConfig, 'routine'> | null, now: Date = new Date()): BlockContext {
  return {
    now,
    ...(cfg ? { recheckHours: routineSettings(cfg).blockedRecheckHours } : {}),
    ...(db ? { answered: (key: string) => !!db.get<{ a: string | null }>('SELECT answered_at AS a FROM outbox WHERE dedup_key = ?', key)?.a } : {}),
  };
}

/** The start of the next overnight window ("HH:MM-HH:MM" in `tz`), or `now` when inside one. */
export function nextOvernightStart(now: Date, window: string, tz: string): Date {
  const [from, to] = window.split('-').map((t) => t.split(':').map(Number) as [number, number]) as [[number, number], [number, number]];
  const mins = (h: number, m: number) => h * 60 + m;
  const p = zonedParts(now, tz);
  const cur = mins(p.hour, p.minute);
  const start = mins(...from); const end = mins(...to);
  const inside = start <= end ? cur >= start && cur < end : cur >= start || cur < end;
  if (inside) return now;
  for (let k = 0; k <= 2; k++) {
    const d = localDate(now, tz, k);
    const at = zonedTimeToUtc(d.year, d.month, d.day, from[0], from[1], tz);
    if (at.getTime() > now.getTime()) return at;
  }
  /* c8 ignore next */
  return now;
}

const hoursOf = (min: number) => { const h = Math.round((min / 60) * 10) / 10; return Number.isInteger(h) ? String(h) : h.toFixed(1); };
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The poll question (at most MAX_POLL_QUESTION_LENGTH characters). */
export function computePollText(goalTitle: string, jobTitle: string, spec: Pick<JobDraft, 'wallMinutes' | 'exclusive'>): string {
  const tail = `, about ${hoursOf(spec.wallMinutes)} h of machine time${spec.exclusive ? ', exclusive (nothing else runs)' : ''}. Run it?`;
  const room = MAX_POLL_QUESTION_LENGTH - tail.length - 'Goal : the next step is '.length;
  const g = clip(goalTitle, Math.max(20, Math.floor(room / 2)));
  return `Goal ${g}: the next step is ${clip(jobTitle, room - g.length)}${tail}`;
}

/**
 * The compute choice an owner answer stands for, else null: a poll vote by its option ids (one option: 0 Run now,
 * 1 Schedule overnight, 2 Skip), else the text: an option label, `[poll answer] <question>: <label>`, or a digest
 * answer `Q1 2`.
 */
export function choiceOfVote(text: string, optionIds?: string): ComputeChoice | null {
  const keys = Object.keys(COMPUTE_OPTIONS) as ComputeChoice[];
  if (optionIds !== undefined) return /^[0-2]$/.test(optionIds.trim()) ? keys[Number(optionIds.trim())]! : null;
  let t = text.trim();
  if (t.startsWith('[poll answer]')) t = t.slice(t.lastIndexOf(': ') + 2).trim();
  const byLabel = keys.find((k) => COMPUTE_OPTIONS[k].toLowerCase() === t.toLowerCase());
  if (byLabel) return byLabel;
  const n = /^(?:Q\d+\s+)?([1-3])$/i.exec(t);
  return n ? keys[Number(n[1]) - 1]! : null;
}

export interface BlockDeps {
  db: RuntimeDb;
  cfg: Pick<MinionsConfig, 'routine'>;
  /** The runtime state dir (goals.json). */
  state: string;
  /** The goals file text (the runtime copy), null when there is none. */
  text: string | null;
  now?: Date;
}

export interface RecordBlockedInput {
  goalId: string; reason: BlockReason; detail: string;
  /** compute: the job spec (JSON or parsed) and its title. */
  job?: unknown; jobTitle?: string;
  /** owner: the outbox key of the question asked (the block lapses once it is answered). */
  question?: string;
  /** The asking coordinator session (an answer routes back to it). */
  session?: string | null;
}

export interface RecordBlockedResult {
  goalId: string; reason: BlockReason; record: BlockRecord;
  /** compute: the poll (created now, or already asked). */
  poll: { key: string; created: boolean; heldUntil: string | null } | null;
  /** compute: the owner already skipped this job for the goal as it is: not asked again. */
  skipped: boolean;
}

function openGoal(text: string | null, state: GoalsState, goalId: string, stateDir: string) {
  const v = goalsView(text, state, null, {}, readAdoptedGoals(stateDir));
  const g = v.goals.find((x) => x.id === goalId);
  if (!g) throw new MinionsError('NOT_FOUND', `No goal "${goalId}"${v.present ? '' : ' (no goals file)'}.`, `Goals: ${v.goals.map((x) => x.id).join(', ') || 'none'}.`);
  if (g.status !== 'open') throw new MinionsError('PRECONDITION', `Goal "${goalId}" is ${g.status}, not open.`, 'Only an open goal can be blocked.');
  return g;
}

export function parseJobDraft(job: unknown): JobDraft {
  let raw = job;
  if (typeof job === 'string') {
    try { raw = JSON.parse(job); } catch { throw new MinionsError('PRECONDITION', 'The job spec is not valid JSON.', 'Pass --job \'{"command":"…","ref":"base","wallMinutes":240,"exclusive":true}\'.'); }
  }
  const r = JobDraftSchema.safeParse(raw);
  if (!r.success) {
    throw new MinionsError('PRECONDITION', `Invalid job spec: ${r.error.issues.map((i) => `${i.path.join('.') || '(spec)'}: ${i.message}`).join('; ')}.`,
      'Fields: command (one shell line), ref (base | task:<id>), wallMinutes (5-2880), exclusive, resultFile?, restartable?.');
  }
  return r.data;
}

/** `backlog goals record blocked`: records the block; a compute block asks the owner once (unless they skipped this job). Under the goals lock. */
export function recordBlocked(d: BlockDeps, input: RecordBlockedInput): Promise<RecordBlockedResult> {
  return withGoalsLock(d.state, () => recordBlockedLocked(d, input));
}

async function recordBlockedLocked(d: BlockDeps, input: RecordBlockedInput): Promise<RecordBlockedResult> {
  const now = d.now ?? new Date();
  const at = now.toISOString();
  const state = readGoalsState(d.state);
  const g = openGoal(d.text, state, input.goalId, d.state);
  const goalHash = goalHashOf(g);
  const detail = input.detail.slice(0, 500);
  const prev = state.blocked[g.id];
  let record: BlockRecord = { reason: input.reason, detail, at, goalHash };
  let poll: RecordBlockedResult['poll'] = null;
  let skipped = false;
  if (input.reason === 'compute') {
    if (input.job === undefined || !input.jobTitle?.trim()) throw new MinionsError('PRECONDITION', 'A compute block needs the job: --job \'<json spec>\' and --job-title <text>.');
    const spec = parseJobDraft(input.job);
    const fingerprint = jobFingerprint(spec);
    const key = computeKey(g.id, fingerprint, goalHash);
    const job = { spec, title: input.jobTitle.trim().slice(0, 200), fingerprint };
    record.job = job;
    skipped = state.skips.some((s) => s.goalId === g.id && s.fingerprint === fingerprint && s.goalHash === goalHash);
    const same = prev?.reason === 'compute' && prev.job?.fingerprint === fingerprint && prev.goalHash === goalHash;
    if (skipped) {
      record = { ...record, skipped: true, ...(same && prev.poll ? { poll: prev.poll } : {}) };
    } else {
      // The same job for the unchanged goal keeps its poll, the owner's choice and its task.
      if (same) record = { ...record, at: prev.at, ...(prev.poll ? { poll: prev.poll } : {}), ...(prev.taskId ? { taskId: prev.taskId } : {}) };
      if (!record.poll?.choice) {
        const heldUntil = holdFor(d.db, d.cfg, 'question', undefined, now);
        const r = enqueue(d.db, { key, kind: 'question', text: computePollText(g.title, job.title, spec), holdUntil: heldUntil,
          session: input.session ?? null, options: Object.values(COMPUTE_OPTIONS) }, () => now);
        poll = { key, created: r.created, heldUntil: r.created ? heldUntil : r.item.nextAttemptAt };
        record.poll = record.poll ?? { key, askedAt: r.item.createdAt };
      }
    }
  } else {
    if (input.job !== undefined) throw new MinionsError('PRECONDITION', 'Only a compute block has a job.');
    if (input.question) record.question = input.question;
  }
  state.blocked[g.id] = record;
  if (state.exhausted?.goals) state.exhausted.goals = state.exhausted.goals.filter((x) => x !== g.id);
  state.log.push({ at, what: `record blocked ${input.reason}${skipped ? ' (skipped by owner)' : ''}`, id: g.id, reason: detail });
  await writeGoalsState(d.state, state);
  return { goalId: g.id, reason: input.reason, record, poll, skipped };
}

export interface AnswerResult { goalId: string; choice: ComputeChoice; record: BlockRecord; task: Pick<Task, 'id' | 'title' | 'status'> | null; created: boolean }

/** The job task's description: the spec the job runner starts. */
function jobDescription(goalId: string, rec: BlockRecord, choice: ComputeChoice, notBefore: string | undefined): string {
  return [
    `Compute job for goal ${goalId}, approved by the owner (${choice === 'run-now' ? 'run now' : `overnight, not before ${notBefore}`}).`,
    '', rec.detail, '', 'Job spec:', '```json', JSON.stringify(rec.job!.spec, null, 2), '```', '',
    'The job runner (`minions work job`) runs it, never a model worker: it needs more machine time than a worker has.',
  ].join('\n');
}

/**
 * `backlog goals answer` and the gateway's poll vote: applies the owner's choice to a compute block. `fingerprint`
 * (from a poll key) must match the record's job, so an answer to an old poll changes nothing.
 */
export function answerCompute(d: BlockDeps & { backlog: () => Promise<BacklogAdapter> }, goalId: string, choice: ComputeChoice, fingerprint?: string): Promise<AnswerResult> {
  return withGoalsLock(d.state, () => answerComputeLocked(d, goalId, choice, fingerprint));
}

async function answerComputeLocked(d: BlockDeps & { backlog: () => Promise<BacklogAdapter> }, goalId: string, choice: ComputeChoice, fingerprint?: string): Promise<AnswerResult> {
  const now = d.now ?? new Date();
  const at = now.toISOString();
  const state = readGoalsState(d.state);
  const g = openGoal(d.text, state, goalId, d.state);
  const rec = state.blocked[g.id];
  if (!rec || rec.reason !== 'compute' || !rec.job) throw new MinionsError('NOT_FOUND', `Goal "${g.id}" is not blocked on compute.`, 'Record it first: `minions backlog goals record blocked <id> --reason compute --job …`.');
  if (rec.goalHash !== goalHashOf(g)) throw new MinionsError('CONFLICT', `The goal "${g.id}" changed since it was blocked: the record lapsed.`, 'Plan it again.');
  if (fingerprint && fingerprint !== rec.job.fingerprint) throw new MinionsError('CONFLICT', `That poll was for an earlier job of goal "${g.id}".`, 'The current job is asked separately.');
  const key = computeKey(g.id, rec.job.fingerprint, rec.goalHash);
  const poll = { ...(rec.poll ?? { key, askedAt: at }), choice, answeredAt: at };
  let task: AnswerResult['task'] = null;
  let created = false;
  if (choice === 'skip') {
    delete poll.notBefore;
    rec.skipped = true;
    if (!state.skips.some((s) => s.goalId === g.id && s.fingerprint === rec.job!.fingerprint && s.goalHash === rec.goalHash)) {
      state.skips.push({ goalId: g.id, fingerprint: rec.job.fingerprint, goalHash: rec.goalHash, at });
    }
    // A skip after run-now/overnight: a job that has not started yet does not run (one already running is left alone).
    const queued = rec.taskId ? activeJobOf(d.db, rec.taskId) : null;
    if (queued?.state === 'queued') await cancelJob(d.db, d.state, await d.backlog(), queued, false, now);
  } else {
    delete rec.skipped;
    state.skips = state.skips.filter((s) => !(s.goalId === g.id && s.fingerprint === rec.job!.fingerprint));
    if (choice === 'overnight') { const s = routineSettings(d.cfg); poll.notBefore = nextOvernightStart(now, s.overnight, s.timezone).toISOString(); } else delete poll.notBefore;
    const spec = parseJobSpec(rec.job.spec);
    const b = await d.backlog();
    const r = await b.createTask({
      title: rec.job.title, description: jobDescription(g.id, rec, choice, poll.notBefore), labels: [JOB_LABEL, `goal:${g.id}`],
      provenance: 'user-decision', status: 'ready', idempotencyKey: key, job: spec,
      ...(rec.job.spec.ref.startsWith('task:') ? { dependencies: [rec.job.spec.ref.slice('task:'.length)] } : {}),
      acceptanceCriteria: [`The job ran on ${rec.job.spec.ref} within ${rec.job.spec.wallMinutes} min and its result is recorded`],
    });
    // Queue the job (the dispatcher starts it when due); a repeated answer only moves a still-queued job's start.
    const notBefore = poll.notBefore ? new Date(poll.notBefore) : null;
    const active = activeJobOf(d.db, r.task.id);
    if (active) {
      if (active.state === 'queued') d.db.exec('UPDATE jobs SET not_before = ? WHERE id = ? AND state = ?', notBefore?.toISOString() ?? null, active.id, 'queued');
    } else if ((r.task.status === 'ready' || r.task.status === 'blocked') && r.task.job) {
      await queueJob(d.db, b, r.task.id, { now, notBefore });
    }
    task = { id: r.task.id, title: r.task.title, status: r.task.status };
    created = r.created;
    rec.taskId = r.task.id;
  }
  rec.poll = poll;
  state.blocked[g.id] = rec;
  state.log.push({ at, what: `answer ${choice}`, id: g.id, reason: rec.job.title });
  markComputeAnswered(d.db, g.id, at);
  await writeGoalsState(d.state, state);
  return { goalId: g.id, choice, record: rec, task, created };
}

/**
 * Marks the goal's compute poll questions (`compute:<goalId>:*`) answered, so neither the digest nor the sender asks
 * again: answered_at is set, and a still-undelivered (held) question is closed as delivered via `answered`.
 */
function markComputeAnswered(db: RuntimeDb, goalId: string, at: string): void {
  db.transaction(() => {
    const keys = db.all<{ dedup_key: string }>("SELECT dedup_key FROM outbox WHERE kind = 'question' AND substr(dedup_key, 1, ?) = ?", `compute:${goalId}:`.length, `compute:${goalId}:`)
      .map((r) => r.dedup_key).filter((k) => parseComputeKey(k)?.goalId === goalId);
    for (const k of keys) {
      db.exec("UPDATE outbox SET answered_at = COALESCE(answered_at, ?), delivered_at = COALESCE(delivered_at, ?), delivered_via = COALESCE(delivered_via, 'answered'), next_attempt_at = CASE WHEN delivered_at IS NULL THEN NULL ELSE next_attempt_at END WHERE dedup_key = ?", at, at, k);
    }
  });
}

/** A poll key `compute:<goalId>:<fingerprint>.<goal hash>`, else null. */
export function parseComputeKey(key: string): { goalId: string; fingerprint: string } | null {
  const m = /^compute:(.+):([0-9a-f]{16})\.[0-9a-f]{8}$/.exec(key);
  return m ? { goalId: m[1]!, fingerprint: m[2]! } : null;
}
