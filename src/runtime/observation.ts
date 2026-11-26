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
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '../backlog/types.js';
import type { MinionsConfig } from '../config/schema.js';
import { runtimeMode } from '../core/cli-helpers.js';
import { scrubCredentials } from '../core/redact.js';
import { VERSION } from '../core/version.js';
import { newChangeRequestId, requestView, REASON_MAX, runtimeProjectFacts, TASK_ID_PATTERN, type ChangeRequestView } from './change-requests.js';
import type { RuntimeDb } from './db.js';
import { outcomeFacts } from './outcomes.js';
import { shortTokens, spendCaps } from './spend.js';

export const OBSERVATION_MAX_BYTES = 8 * 1024;
export const NOTES_TAIL_BYTES = 2 * 1024;
export const LOG_TAIL_LINES = 40;
const LOG_READ_BYTES = 256 * 1024;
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
  return db.get<{ kind: string; taskId: string | null }>('SELECT o.kind AS kind, o.task_id AS taskId FROM tg_messages t JOIN outbox o ON o.dedup_key = t.outbox_key WHERE t.message_id = ? ORDER BY t.id DESC LIMIT 1', messageId) ?? null;
}

/** The task: an explicit --task, else the replied message's outbox row, else a task-N in the text. */
export function resolveObservationTask(o: { explicit: string | null; replied: { taskId: string | null } | null; text: string }): string | null {
  const valid = (t: string | null | undefined) => (t && TASK_ID_PATTERN.test(t) ? t : null);
  return valid(o.explicit) ?? valid(o.replied?.taskId) ?? TASK_RE.exec(o.text)?.[0].toLowerCase() ?? null;
}

const repoName = (url: string | null) => (url ? /([^/:]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null : null);
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const tailBytes = (s: string, max: number) => (bytes(s) <= max ? s : `…${Buffer.from(s, 'utf8').subarray(bytes(s) - max).toString('utf8').replace(/^�+/, '')}`);

/** The last lines of the dispatcher log that name the task (reads at most the file's last 256 KB). */
export function dispatcherLogTail(file: string, taskId: string, lines = LOG_TAIL_LINES): string[] {
  let fd: number | null = null;
  try {
    const size = statSync(file).size;
    const len = Math.min(size, LOG_READ_BYTES);
    const buf = Buffer.alloc(len);
    fd = openSync(file, 'r');
    readSync(fd, buf, 0, len, size - len);
    const re = new RegExp(`\\b${taskId.replace(/\./g, '\\.')}\\b`, 'i');
    return buf.toString('utf8').split('\n').filter((l) => re.test(l)).slice(-lines);
  } catch { return []; } finally { if (fd !== null) closeSync(fd); }
}

export interface ObservationSections { head: string[]; task: string[]; notes: string[]; outcome: string[]; leases: string[]; holds: string[]; spend: string[]; log: string[] }
const ORDER: (keyof ObservationSections)[] = ['head', 'task', 'notes', 'outcome', 'leases', 'holds', 'spend', 'log'];
const TITLES: Partial<Record<keyof ObservationSections, string>> = { notes: 'Notes (tail)', outcome: 'Outcome', leases: 'Last leases', holds: 'Last dispatcher holds', spend: 'Spend today', log: 'Dispatcher log (task lines)' };
/** Sections cut first to fit, oldest lines first. */
const CUT_ORDER = ['log', 'notes', 'leases'] as const;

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
  const s = Object.fromEntries(ORDER.map((k) => [k, clean(input[k])])) as unknown as ObservationSections;
  const cut: Record<string, number> = {};
  const render = () => {
    const parts = ORDER.filter((k) => s[k].length || cut[k]).map((k) => [...(TITLES[k] ? [`## ${TITLES[k]}`] : []), ...s[k]].join('\n'));
    const said = Object.entries(cut).map(([k, n]) => `${n} earlier ${k} line(s)`);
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
  const head = [
    `Observation: ${i.text || '(no text)'}`,
    ...(i.reply ? [`In reply to the bot's ${i.reply.kind ?? 'message'}: ${clean(i.reply.text).replace(/\s+/g, ' ').slice(0, 1000)}`] : []),
    `Project: ${i.projectName ?? repoName(runtimeProjectFacts().remoteUrl) ?? '(unnamed)'} (${i.config.projectId}), minions ${VERSION}, runtime ${runtimeMode()}, mode ${i.config.mode}`,
  ];
  const s: ObservationSections = { head, task: [], notes: [], outcome: [], leases: [], holds: [], spend: [], log: [] };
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
    s.holds = db.all<{ at: string; data_json: string | null }>("SELECT at, data_json FROM events WHERE kind = 'dispatch-decision' AND task_id = ? AND COALESCE(json_extract(data_json, '$.kind'), '') <> 'job-finished' ORDER BY id DESC LIMIT 5", taskId)
      .reverse().map((e) => `${e.at} ${clean(e.data_json ?? '').slice(0, 400)}`);
    s.log = clean(dispatcherLogTail(join(i.state, 'logs', 'dispatcher.log'), taskId).join('\n')).split('\n').filter(Boolean);
  }
  try {
    const c = spendCaps({ db, config: i.config, now: i.now }, taskId ?? undefined);
    const cap = (v: number | null, f: (n: number) => string) => (v === null ? 'off' : f(v));
    s.spend = [`day: ${shortTokens(c.day.tokens)} tokens (cap ${cap(c.day.capTokens, shortTokens)}), ~$${c.day.usedUsd.toFixed(2)} est. (cap ${cap(c.day.capUsd, (n) => `$${n}`)})${c.day.exhausted ? ', reached' : ''}`,
      ...(taskId ? [`task: ${shortTokens(c.task.usedTokens ?? 0)} tokens (cap ${cap(c.task.capTokens, shortTokens)}), ~$${(c.task.usedUsd ?? 0).toFixed(2)} est. (cap ${cap(c.task.capUsd, (n) => `$${n}`)})`] : [])];
  } catch { s.spend = ['(unavailable)']; }
  return s;
}

/**
 * Stores an `observation` request: the bundle and task in the payload, the owner text as the reason. Never supersedes.
 * `via: 'terminal'`: recorded for the host's `settings requests observe`, which files it itself (the service skips it).
 */
export function recordObservationRequest(db: RuntimeDb, o: { text: string; taskId: string | null; bundle: string; home?: string; via?: 'terminal' }): ChangeRequestView {
  const id = newChangeRequestId();
  const reason = scrub(o.text.trim(), o.home).slice(0, REASON_MAX) || null;
  return requestView(db.addChangeRequest({ id, kind: 'observation', payload: { taskId: o.taskId, bundle: o.bundle, ...(o.via ? { via: o.via } : {}) }, reason }).row);
}
