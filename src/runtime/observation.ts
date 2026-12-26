// Observations (docs/design/multi-project.md part 5): `/observe <text>` in a project's chat files what the owner saw,
// with the runtime's own facts, as an `observation` change request; the host files it into the intake project.
//
// Architecture decisions:
// - The bundle is built from the runtime DB (leases, dispatch-decision events, task_outcomes, tg_messages/outbox,
//   usage), the backlog task and <state>/logs/dispatcher.log only. Env, secrets, credentials and access.json are never
//   read. No model call.
// - Every text is redacted (scrubCredentials, home to `~`) whole, before it is split into lines or cut, so a multi-line
//   key or a token at a cut boundary cannot slip through; the rendered bundle passes the same scrub as a backstop.
// - At most OBSERVATION_MAX_BYTES: the log, then the notes, then the leases lose their oldest lines (tail kept) until
//   it fits; the cut is stated. A bundle still over (a huge owner text) is cut at the end, also stated.
// - A bare `/observe` (no text, no --task) is a project observation (task-202): outcomes since the last retrospective,
//   the tasks that need attention with their last note line, the open holds, spend today, the integration and the
//   queue, open owner questions and the last error/warning lines of the dispatcher and gateway logs. Same redaction
//   and cut; the logs go first, then the task lists, then the rest; the header and the spend are never cut.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '../backlog/types.js';
import type { MinionsConfig } from '../config/schema.js';
import { runtimeMode } from '../core/cli-helpers.js';
import { scrubCredentials } from '../core/redact.js';
import { VERSION } from '../core/version.js';
import { readHolds } from './dispatch-state.js';
import { readGoalsState } from './goals.js';
import { newChangeRequestId, requestView, REASON_MAX, runtimeProjectFacts, TASK_ID_PATTERN, type ChangeRequestView } from './change-requests.js';
import type { RuntimeDb } from './db.js';
import { outcomeAggregate, outcomeFacts, outcomeLine, recentOutcomes } from './outcomes.js';
import { currentBudget, shortTokens, spendCaps, spendSince } from './spend.js';

export const OBSERVATION_MAX_BYTES = 8 * 1024;
export const NOTES_TAIL_BYTES = 2 * 1024;
export const LOG_TAIL_LINES = 40;
const LOG_READ_BYTES = 256 * 1024;
/** The header text of a bare `/observe` (the whole project) and of `/observe --task <id>` without text. */
export const PROJECT_OBSERVATION_TEXT = 'project observation (no text)';
export const TASK_OBSERVATION_TEXT = 'task observation (no text)';
/** Backlog statuses a project observation lists as needing attention. */
export const ATTENTION_STATUSES: readonly string[] = ['awaiting-human', 'blocked', 'changes-requested'];
export const ATTENTION_MAX = 20;
export const RECENT_OUTCOMES = 5;
export const ERROR_TAIL_LINES = 20;
/** Log files under <state>/logs a project observation reads (error and warning lines only). */
export const DISPATCHER_LOG = 'dispatcher.log';
export const GATEWAY_LOG = 'telegram-gateway.log';
const PROBLEM_RE = /\b(?:errors?|warn(?:ing)?s?|fail(?:ed|ure|s)?|fatal|refused|exception)\b/i;
const TASK_RE = /\btask-\d{1,6}(?:\.\d{1,4}){0,3}\b/i;

/** `/observe [--task <id>] <text>`; null when the message is not the command. `badTask` when --task is not a task id. */
export function parseObserveCommand(text: string): { text: string; task: string | null; badTask?: true } | null {
  const m = /^\/observe(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  let rest = (m[1] ?? '').trim();
  const t = /^--task[\s=]+(\S+)\s*/i.exec(rest) ?? /\s--task[\s=]+(\S+)\s*$/i.exec(rest);
  if (t) rest = (rest.slice(0, t.index) + ' ' + rest.slice(t.index + t[0].length)).trim();
  const task = t ? t[1]!.toLowerCase() : null;
  if (task !== null && !TASK_ID_PATTERN.test(task)) return { text: rest, task: null, badTask: true };
  return { text: rest, task };
}

/** The replied-to bot message's outbox row (its kind and task), from the sent-message map. */
export function repliedOutbox(db: RuntimeDb, messageId: number | null): { kind: string; taskId: string | null } | null {
  if (!messageId) return null;
  return db.get<{ kind: string; taskId: string | null }>('SELECT o.kind AS kind, o.task_id AS taskId FROM tg_messages t JOIN outbox o ON o.dedup_key = t.outbox_key WHERE t.message_id = ? AND t.chat_id IS ? ORDER BY t.id DESC LIMIT 1', messageId, db.telegramChat()) ?? null;
}

/** The task: an explicit --task, else the replied message's outbox row, else a task-N in the text. */
export function resolveObservationTask(o: { explicit: string | null; replied: { taskId: string | null } | null; text: string }): string | null {
  const valid = (t: string | null | undefined) => (t && TASK_ID_PATTERN.test(t) ? t : null);
  return valid(o.explicit) ?? valid(o.replied?.taskId) ?? TASK_RE.exec(o.text)?.[0].toLowerCase() ?? null;
}

export const repoName = (url: string | null) => (url ? /([^/:]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null : null);
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const tailBytes = (s: string, max: number) => (bytes(s) <= max ? s : `…${Buffer.from(s, 'utf8').subarray(bytes(s) - max).toString('utf8').replace(/^�+/, '')}`);

/** The last lines of a log file that match `re` (reads at most the file's last 256 KB; [] when unreadable). */
export function logTail(file: string, re: RegExp, lines: number): string[] {
  let fd: number | null = null;
  try {
    const size = statSync(file).size;
    const len = Math.min(size, LOG_READ_BYTES);
    const buf = Buffer.alloc(len);
    fd = openSync(file, 'r');
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8').split('\n').filter((l) => re.test(l)).slice(-lines);
  } catch { return []; } finally { if (fd !== null) closeSync(fd); }
}

/** The last lines of the dispatcher log that name the task. */
export function dispatcherLogTail(file: string, taskId: string, lines = LOG_TAIL_LINES): string[] {
  return logTail(file, new RegExp(`\\b${taskId.replace(/\./g, '\\.')}\\b`, 'i'), lines);
}

/** The task bundle fills head..log; a project observation fills head, spend and the optional sections. */
export interface ObservationSections {
  head: string[]; task: string[]; notes: string[]; outcome: string[]; leases: string[]; holds: string[]; spend: string[]; log: string[];
  outcomes?: string[]; recent?: string[]; attention?: string[]; openHolds?: string[]; integration?: string[]; questions?: string[];
  dispatcherLog?: string[]; gatewayLog?: string[];
}
type SectionKey = keyof ObservationSections;
const ORDER: SectionKey[] = ['head', 'task', 'notes', 'outcome', 'leases', 'holds', 'outcomes', 'recent', 'attention', 'openHolds', 'spend', 'integration', 'questions', 'log', 'dispatcherLog', 'gatewayLog'];
const TITLES: Partial<Record<SectionKey, string>> = {
  notes: 'Notes (tail)', outcome: 'Outcome', leases: 'Last leases', holds: 'Last dispatcher holds', spend: 'Spend today', log: 'Dispatcher log (task lines)',
  outcomes: 'Outcomes since the last retrospective', recent: 'Last outcome records', attention: 'Tasks that need attention', openHolds: 'Open dispatcher holds',
  integration: 'Integration and queue', questions: 'Open owner questions',
  dispatcherLog: `Dispatcher log errors and warnings (logs/${DISPATCHER_LOG})`, gatewayLog: `Gateway log errors and warnings (logs/${GATEWAY_LOG})`,
};
/** Sections cut first to fit, oldest lines first: the logs, then the task lists, then the rest (never head or spend). */
const CUT_ORDER: SectionKey[] = ['log', 'dispatcherLog', 'gatewayLog', 'notes', 'leases', 'attention', 'openHolds', 'recent', 'questions', 'integration', 'outcomes'];
const CUT_NAMES: Partial<Record<SectionKey, string>> = { dispatcherLog: 'dispatcher log', gatewayLog: 'gateway log', openHolds: 'holds', recent: 'outcome record' };

/** Masks credential-shaped text (scrubCredentials) and replaces the home directory with `~`. */
export function scrub(text: string, home: string = homedir()): string {
  const r = scrubCredentials(text).text;
  return home.length > 1 ? r.split(home).join('~') : r;
}

/** Redacts each section's whole text (scrubCredentials, home to ~), cuts the bundle to `max` bytes, then scrubs it again. */
export function renderObservation(input: ObservationSections, o: { home?: string; max?: number } = {}): string {
  const home = o.home ?? homedir();
  const max = o.max ?? OBSERVATION_MAX_BYTES;
  const clean = (lines: string[]) => (lines.length ? scrub(lines.join('\n'), home).split('\n') : []);
  const s = Object.fromEntries(ORDER.map((k) => [k, clean(input[k] ?? [])])) as unknown as Required<ObservationSections>;
  const cut: Partial<Record<SectionKey, number>> = {};
  const render = () => {
    const parts = ORDER.filter((k) => s[k].length || cut[k]).map((k) => [...(TITLES[k] ? [`## ${TITLES[k]}`] : []), ...s[k]].join('\n'));
    const said = Object.entries(cut).map(([k, n]) => `${n} earlier ${CUT_NAMES[k as SectionKey] ?? k} line(s)`);
    return [...parts, ...(said.length ? [`(cut to fit ${max / 1024} KB: ${said.join(', ')} dropped)`] : [])].join('\n\n');
  };
  let out = render();
  for (const k of CUT_ORDER) {
    while (bytes(out) > max && s[k].length) { s[k].shift(); cut[k] = (cut[k] ?? 0) + 1; out = render(); }
  }
  out = scrub(out, home);
  if (bytes(out) > max) out = `${Buffer.from(out, 'utf8').subarray(0, max - 40).toString('utf8').replace(/�+$/, '')}\n(cut at ${max / 1024} KB)`;
  return out;
}

export interface ObservationInput {
  db: RuntimeDb; state: string; config: MinionsConfig; text: string; taskId: string | null;
  reply: { text: string; kind: string | null } | null;
  task: Task | null; now: Date; home?: string; projectName?: string | null;
}

/** Gathers the bundle's sections from the runtime's own records. */
export function observationSections(i: ObservationInput): ObservationSections {
  const { db, taskId } = i;
  // Redact whole texts before any cut: a cut can split a token from the prefix its pattern needs.
  const clean = (t: string) => scrub(t, i.home);
  const s: ObservationSections = { head: headLines(i, i.text), task: [], notes: [], outcome: [], leases: [], holds: [], spend: [], log: [] };
  if (taskId) {
    const t = i.task;
    s.task = [`Task ${taskId}: ${t ? `${t.title} [${t.status}]${t.labels.length ? ` labels: ${t.labels.join(', ')}` : ''}` : '(not in the backlog)'}`];
    if (t?.notes) s.notes = tailBytes(clean(t.notes), NOTES_TAIL_BYTES).split('\n');
    const rec = db.get<Record<string, unknown>>('SELECT outcome, wall_ms, tokens, attempts, repair_cycles, holds, questions FROM task_outcomes WHERE task_id = ?', taskId);
    if (rec) s.outcome = [`${String(rec.outcome)}: ${shortTokens(Number(rec.tokens))} tokens, ${Math.round(Number(rec.wall_ms) / 60_000)} min, ${String(rec.attempts)} attempts, ${String(rec.repair_cycles)} repairs, ${String(rec.holds)} holds, ${String(rec.questions)} questions`];
    else {
      const f = outcomeFacts(db, taskId, t?.status ?? '');
      s.outcome = [`none recorded yet: ${f.leases.length} leases, ${f.repairCycles} repairs, ${f.holds} holds, ${f.questions} questions`];
    }
    s.leases = db.all<{ id: string; role: string; attempt: number; status: string; started_at: string; ended_at: string | null; result_json: string | null }>(
      'SELECT id, role, attempt, status, started_at, ended_at, result_json FROM leases WHERE task_id = ? ORDER BY started_at DESC, id DESC LIMIT 3', taskId).reverse().map((l) => {
      let r: { status?: unknown; summary?: unknown } = {};
      try { r = JSON.parse(l.result_json ?? '{}') as typeof r; } catch { /* a torn result */ }
      return `${l.id} ${l.role} #${l.attempt} ${l.status} ${l.started_at}..${l.ended_at ?? 'running'}${typeof r.status === 'string' ? ` ${r.status}` : ''}${typeof r.summary === 'string' ? `: ${clean(r.summary).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`;
    });
    s.holds = db.all<{ at: string; data_json: string | null }>("SELECT at, data_json FROM events WHERE kind = 'dispatch-decision' AND task_id = ? AND COALESCE(json_extract(data_json, '$.kind'), '') NOT IN ('job-finished', 'experiment-finished') ORDER BY id DESC LIMIT 5", taskId)
      .reverse().map((e) => `${e.at} ${clean(e.data_json ?? '').slice(0, 400)}`);
    s.log = clean(dispatcherLogTail(join(i.state, 'logs', 'dispatcher.log'), taskId).join('\n')).split('\n').filter(Boolean);
  }
  s.spend = spendLines(i, taskId, false);
  return s;
}

/** The header: the text (or what kind of observation it is), the replied-to bot message, the project facts. */
function headLines(i: Pick<ObservationInput, 'reply' | 'home' | 'projectName' | 'config'>, text: string): string[] {
  return [
    `Observation: ${text || '(no text)'}`,
    ...(i.reply ? [`In reply to the bot's ${i.reply.kind ?? 'message'}: ${scrub(i.reply.text, i.home).replace(/\s+/g, ' ').slice(0, 1000)}`] : []),
    `Project: ${i.projectName ?? repoName(runtimeProjectFacts().remoteUrl) ?? '(unnamed)'} (${i.config.projectId}), minions ${VERSION}, runtime ${runtimeMode()}, mode ${i.config.mode}`,
  ];
}

/** Spend today against the caps (with a task: its own spend too); `project`: attempts today and the owner budget too. */
function spendLines(i: Pick<ObservationInput, 'db' | 'config' | 'now'>, taskId: string | null, project: boolean): string[] {
  try {
    const ctx = { db: i.db, config: i.config, now: i.now };
    const c = spendCaps(ctx, taskId ?? undefined);
    const cap = (v: number | null, f: (n: number) => string) => (v === null ? 'off' : f(v));
    const out = [`day: ${shortTokens(c.day.tokens)} tokens (cap ${cap(c.day.capTokens, shortTokens)}), ~$${c.day.usedUsd.toFixed(2)} est. (cap ${cap(c.day.capUsd, (n) => `$${n}`)})${c.day.exhausted ? ', reached' : ''}`,
      ...(taskId ? [`task: ${shortTokens(c.task.usedTokens ?? 0)} tokens (cap ${cap(c.task.capTokens, shortTokens)}), ~$${(c.task.usedUsd ?? 0).toFixed(2)} est. (cap ${cap(c.task.capUsd, (n) => `$${n}`)})`] : [])];
    if (project) {
      out.push(`day cap ${c.day.exhausted ? 'reached' : 'not reached'}; attempts today: ${spendSince(ctx, c.dayStart).attempts}`);
      if (c.task.atCap.length) out.push(`tasks at the per-task cap: ${c.task.atCap.join(', ')}`);
      const b = currentBudget(ctx);
      if (b) out.push(`owner budget: ${b.text}: ${b.percent}% used${b.exhausted ? ', reached' : ''}`);
    }
    return out;
  } catch { return ['(unavailable)']; }
}

export interface ProjectObservationInput {
  db: RuntimeDb; state: string; config: MinionsConfig;
  reply: { text: string; kind: string | null } | null;
  /** The backlog's tasks (those needing attention with their notes, see withAttentionNotes); null when unreadable. */
  tasks: Task[] | null;
  now: Date; home?: string; projectName?: string | null;
}

/** The backlog's tasks with those needing attention (at most ATTENTION_MAX) re-read with their notes (listings leave notes out). */
export async function withAttentionNotes(all: Task[] | null, get?: (id: string) => Promise<Task | null>): Promise<Task[] | null> {
  if (!all || !get) return all;
  const want = new Set(all.filter((t) => ATTENTION_STATUSES.includes(t.status)).slice(0, ATTENTION_MAX).map((t) => t.id));
  return Promise.all(all.map(async (t) => (want.has(t.id) ? (await get(t.id).catch(() => null)) ?? t : t)));
}

const oneLine = (t: string, n: number) => t.replace(/\s+/g, ' ').trim().slice(0, n);

/** A bare `/observe`: the whole project as it is now, from the runtime's own records and the backlog. */
export function projectObservationSections(i: ProjectObservationInput): ObservationSections {
  const { db } = i;
  const clean = (t: string) => scrub(t, i.home);
  const s: ObservationSections = { head: headLines(i, PROJECT_OBSERVATION_TEXT), task: [], notes: [], outcome: [], leases: [], holds: [], spend: spendLines(i, null, true), log: [] };
  try {
    const retroAt = readGoalsState(i.state).retro?.at ?? null;
    s.outcomes = [`${retroAt ? `since ${retroAt}` : 'since the start'}: ${outcomeLine(outcomeAggregate(db, retroAt ?? new Date(0).toISOString(), i.tasks)) ?? 'none recorded'}`];
    s.recent = recentOutcomes(db, RECENT_OUTCOMES).map((r) => `${r.taskId} ${r.outcome}: ${shortTokens(r.tokens)} tokens, ${Math.round(r.wallMs / 60_000)} min, ${r.repairCycles} repairs`);
  } catch { s.outcomes = ['(unavailable)']; }
  s.attention = i.tasks === null ? ['(backlog unreadable)'] : i.tasks.filter((t) => ATTENTION_STATUSES.includes(t.status)).slice(0, ATTENTION_MAX).map((t) => {
    // Redact the whole notes before taking the last line: a multi-line key must not leave a fragment behind.
    const last = t.notes ? clean(t.notes).split('\n').map((l) => l.trim()).filter(Boolean).pop() : undefined;
    return `${t.id} [${t.status}] ${oneLine(t.title, 200)}${last ? ` | last note: ${oneLine(last, 300)}` : ''}`;
  });
  if (!s.attention.length) s.attention = ['none'];
  s.openHolds = Object.values(readHolds(db)).map((h) => `${h.taskId} ${h.kind} since ${h.at}: ${oneLine(clean(h.message ?? ''), 300)}`);
  const integ: string[] = [];
  if (i.tasks) {
    const counts: Record<string, number> = {};
    for (const t of i.tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
    integ.push(`queue: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ') || '(empty)'}`);
  }
  try {
    const open = "('queued', 'merging', 'verifying', 'landing')";
    const queued = db.all<{ task_id: string; phase: string }>(`SELECT task_id, phase FROM integrations WHERE phase IN ${open} ORDER BY id`);
    integ.push(`integration queue: ${queued.map((q) => `${q.task_id} (${q.phase})`).join(', ') || '(empty)'}`);
    const last = db.get<{ task_id: string; phase: string; outcome: string | null; ended_at: string | null; detail: string | null }>(
      `SELECT task_id, phase, outcome, ended_at, detail FROM integrations WHERE phase NOT IN ${open} ORDER BY COALESCE(ended_at, queued_at) DESC, id DESC LIMIT 1`);
    integ.push(last ? `last integration: ${last.task_id} ${last.outcome ?? last.phase}${last.ended_at ? ` at ${last.ended_at}` : ''}${last.detail ? `: ${oneLine(clean(last.detail.split('\n')[0]!), 300)}` : ''}` : 'last integration: none');
  } catch { integ.push('integration: (unavailable)'); }
  s.integration = integ;
  const questions = db.all<{ dedup_key: string }>("SELECT dedup_key FROM outbox WHERE kind = 'question' AND answered_at IS NULL ORDER BY created_at, dedup_key");
  s.questions = [`${questions.length} open${questions.length ? `: ${questions.map((q) => q.dedup_key).join(', ')}` : ''}`];
  const problems = (file: string) => clean(logTail(join(i.state, 'logs', file), PROBLEM_RE, ERROR_TAIL_LINES).join('\n')).split('\n').filter(Boolean);
  s.dispatcherLog = problems(DISPATCHER_LOG);
  s.gatewayLog = problems(GATEWAY_LOG);
  return s;
}

/**
 * Stores an `observation` request: the bundle and task in the payload, the owner text as the reason. Never supersedes.
 * `via: 'terminal'`: recorded for the host's `settings requests observe`, which files it itself (the service skips it).
 * `reportTo`: the project a filed task's result goes to, instead of the intake project (part 6).
 */
export function recordObservationRequest(db: RuntimeDb, o: { text: string; taskId: string | null; bundle: string; home?: string; via?: 'terminal'; reportTo?: string }): ChangeRequestView {
  const id = newChangeRequestId();
  const reason = scrub(o.text.trim(), o.home).slice(0, REASON_MAX) || null;
  return requestView(db.addChangeRequest({ id, kind: 'observation', payload: { taskId: o.taskId, bundle: o.bundle, ...(o.via ? { via: o.via } : {}), ...(o.reportTo ? { reportTo: o.reportTo } : {}) }, reason }).row);
}

export interface ObserveInput {
  db: RuntimeDb; state: string; config: MinionsConfig; now: Date;
  /** The owner's text ('' for none) and an explicit --task (already checked to be a task id). */
  text: string; task: string | null;
  /** The replied-to bot message's outbox row and its text (null: not a reply). */
  replied: { kind: string; taskId: string | null } | null;
  reply: { text: string; kind: string | null } | null;
  /** The backlog's tasks (a project observation) and one task with its notes; absent or failing: treated as unreadable. */
  tasks?: () => Promise<Task[] | null>;
  getTask?: (id: string) => Promise<Task | null>;
  home?: string; projectName?: string | null; via?: 'terminal'; reportTo?: string;
}

/**
 * `/observe` and `settings requests observe` in the runtime: no text and no --task is a project observation; otherwise
 * the task bundle (no text with --task: TASK_OBSERVATION_TEXT). Builds the bundle and records the request.
 */
export async function recordObservation(o: ObserveInput): Promise<{ request: ChangeRequestView; project: boolean; taskId: string | null }> {
  const text = o.text.trim();
  if (!text && !o.task) {
    const tasks = await withAttentionNotes(o.tasks ? await o.tasks().catch(() => null) : null, o.getTask);
    const bundle = renderObservation(projectObservationSections({ db: o.db, state: o.state, config: o.config, reply: o.reply, tasks, now: o.now, home: o.home, projectName: o.projectName }), { home: o.home });
    return { request: recordObservationRequest(o.db, { text: PROJECT_OBSERVATION_TEXT, taskId: null, bundle, home: o.home, via: o.via }), project: true, taskId: null };
  }
  const said = text || TASK_OBSERVATION_TEXT;
  const taskId = resolveObservationTask({ explicit: o.task, replied: o.replied, text: said });
  const task = taskId && o.getTask ? await o.getTask(taskId).catch(() => null) : null;
  const bundle = renderObservation(observationSections({ db: o.db, state: o.state, config: o.config, text: said, taskId, reply: o.reply, task, now: o.now, home: o.home, projectName: o.projectName }), { home: o.home });
  return { request: recordObservationRequest(o.db, { text: said, taskId, bundle, home: o.home, via: o.via, reportTo: o.reportTo }), project: false, taskId };
}
