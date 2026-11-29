// The owner digest and held notifications (task-68.5, docs/design/unattended-delivery.md decision 7, phase 4).
//
// - Holds: an outbox item held for the digest gets `next_attempt_at` = the next digest time, so `pending()` does
//   not return it earlier (no schema change). `notify enqueue --hold digest|none` decides per item; without the
//   flag the per-kind table DEFAULT_HOLDS applies, and only while routine.enabled is on (without the routine there
//   is no digest wake, so a default hold would only delay) and the owner is not in a live conversation.
// - The hold-back (reholdExpired, in each routine pass and before `notify pending`): while the routine is on, a held
//   item whose time came is moved on to the next digest time, so only the digest delivers it; with the routine off,
//   held items are released (no digest is coming).
// - Due (digestStatus): the latest digest time (routine.digestAt in routine.timezone) at or before now whose digest
//   key `digest:<local YYYY-MM-DDTHH:MM>` is not delivered. A missed time (host asleep, container down, the
//   coordinator busy) is caught up at the first pass after it; only the latest time counts, so a long outage sends
//   one digest, not one per missed time. At most MAX_DIGEST_WAKES_PER_SLOT wakes per time, RETRY minutes apart.
// - Composition (composeDigest, pure and deterministic): fixed section order, sorted lines, questions as numbered
//   polls, the text under the Telegram limit. `notify digest` stores the text under the digest key; the
//   coordinator sends it with one `reply` and acks the returned keys (the digest key and every item it covered).
import type { Task } from '../backlog/types.js';
import type { MinionsConfig } from '../config/schema.js';
import { MinionsError } from '../core/errors.js';
import { sessionStates, totalOf, lastOwnerMessageAt } from './coordinator-usage.js';
import type { RuntimeDb } from './db.js';
import type { GoalsView } from './goals.js';
import { outcomeAggregate, outcomeLine, type OutcomeAggregate } from './outcomes.js';
import { isHeld, MAX_TEXT_LENGTH, NOTIFICATION_KINDS, pending, type NotificationKind, type OutboxItem } from './outbox.js';
import { OWNER_ACTIVE_MINUTES, routineSettings, WAKE_EVENT, type RoutineSettings } from './routine.js';
import { spendSince, type SpendReport } from './spend.js';
import { localDate, localLabel, localStamp, zonedTimeToUtc } from './zoned-time.js';

/** Digest wakes per digest time: the first, and one retry when the woken session did not send it. */
export const MAX_DIGEST_WAKES_PER_SLOT = 2;
/** Minutes after a digest wake before the retry. */
export const DIGEST_RETRY_MINUTES = 60;
/** A digest time this many minutes old when first due was missed (caught up). */
const MISSED_AFTER_MINUTES = 30;
export const DIGEST_KEY_PREFIX = 'digest:';

export type Hold = 'digest' | 'none';
export const HOLD_CHOICES = ['digest', 'none', 'default'] as const;

/**
 * Default hold per kind (while routine.enabled). Held: what the owner reads, not acts on, today (deliveries,
 * features) and questions, which the digest batches into numbered polls. Sent at once (at the next wake that
 * happens anyway; never a wake of its own): the answer to an owner message (goal-ack, owner-requested status),
 * approvals (a held approval would delay a merge by a day), blockers, and anything else.
 */
export const DEFAULT_HOLDS: Readonly<Record<NotificationKind, Hold>> = {
  'goal-ack': 'none', delivered: 'digest', feature: 'digest', blocker: 'none', approval: 'none',
  question: 'digest', status: 'none', digest: 'none', other: 'none',
};

// ---------------------------------------------------------------- digest times

export interface DigestSlot { at: string; local: string; key: string }

/** Digest instants on the local days around `now` (k days before to k days after), ascending. */
function slotsAround(now: Date, s: Pick<RoutineSettings, 'digestAt' | 'timezone'>, before = 2, after = 2): DigestSlot[] {
  const out: DigestSlot[] = [];
  for (let k = -before; k <= after; k++) {
    const d = localDate(now, s.timezone, k);
    for (const t of s.digestAt) {
      const [h, m] = t.split(':').map(Number) as [number, number];
      const at = zonedTimeToUtc(d.year, d.month, d.day, h, m, s.timezone);
      out.push({ at: at.toISOString(), local: localStamp(at, s.timezone), key: '' });
    }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map((x) => ({ ...x, key: `${DIGEST_KEY_PREFIX}${x.local}` }));
}

/** The latest digest time at or before `now`. */
export function lastDigestSlot(now: Date, s: Pick<RoutineSettings, 'digestAt' | 'timezone'>): DigestSlot {
  const t = now.toISOString();
  return slotsAround(now, s).filter((x) => x.at <= t).pop()!;
}

/** The first digest time after `now`: where a held item waits. */
export function nextDigestAt(now: Date, s: Pick<RoutineSettings, 'digestAt' | 'timezone'>): string {
  const t = now.toISOString();
  return slotsAround(now, s).find((x) => x.at > t)!.at;
}

// ---------------------------------------------------------------- holds

/**
 * The next_attempt_at for a new item, or null (sent at once). `hold`: digest = hold, none = never, default (or
 * undefined) = DEFAULT_HOLDS, only while the routine is on and the owner did not write in the last
 * OWNER_ACTIVE_MINUTES (they are in the chat: nothing is batched away from them).
 */
export function holdUntil(kind: string, hold: string | undefined, ctx: { settings: RoutineSettings; now: Date; lastOwnerMessageAt: string | null }): string | null {
  const h = hold ?? 'default';
  if (!(HOLD_CHOICES as readonly string[]).includes(h)) throw new MinionsError('PRECONDITION', `Unknown hold ${JSON.stringify(hold)}.`, `Use one of: ${HOLD_CHOICES.join(', ')}.`);
  if (kind === 'digest') {
    if (h === 'digest') throw new MinionsError('PRECONDITION', 'A digest cannot be held for the digest.', 'Compose it with `minions notify digest --json`.');
    return null;
  }
  if (h === 'none') return null;
  if (h === 'digest') return nextDigestAt(ctx.now, ctx.settings);
  if (!ctx.settings.enabled || !(NOTIFICATION_KINDS as readonly string[]).includes(kind) || DEFAULT_HOLDS[kind as NotificationKind] !== 'digest') return null;
  const owner = ctx.lastOwnerMessageAt ? (ctx.now.getTime() - Date.parse(ctx.lastOwnerMessageAt)) / 60_000 : Infinity;
  if (owner < OWNER_ACTIVE_MINUTES) return null;
  return nextDigestAt(ctx.now, ctx.settings);
}

/** holdUntil with the runtime's own context (config, clock, last owner message). */
export function holdFor(db: RuntimeDb, cfg: Pick<MinionsConfig, 'routine'>, kind: string, hold: string | undefined, now: Date = new Date()): string | null {
  return holdUntil(kind, hold, { settings: routineSettings(cfg), now, lastOwnerMessageAt: lastOwnerMessageAt(db) });
}

/**
 * The hold-back: while the routine is on, held items whose time came move on to the next digest time, so only the
 * digest delivers them (a session awake at 08:05 does not send them one by one). Returns the count.
 * With the routine off there is no digest wake: every held item (default or explicit hold) is released at once, so
 * it goes out at the next `notify pending` instead of waiting for a digest time that sends nothing.
 */
export function reholdExpired(db: RuntimeDb, cfg: Pick<MinionsConfig, 'routine'>, now: Date = new Date()): number {
  const s = routineSettings(cfg);
  const t = now.toISOString();
  if (!s.enabled) {
    return db.exec("UPDATE outbox SET next_attempt_at = NULL WHERE delivered_at IS NULL AND attempts = 0 AND next_attempt_at IS NOT NULL AND kind != 'digest'").changes;
  }
  // An item with files is never folded into the digest: it waits for its digest time, then goes out on its own.
  return db.exec("UPDATE outbox SET next_attempt_at = ? WHERE delivered_at IS NULL AND attempts = 0 AND next_attempt_at IS NOT NULL AND next_attempt_at <= ? AND kind != 'digest' AND files_json IS NULL",
    nextDigestAt(now, s), t).changes;
}

// ---------------------------------------------------------------- due

export interface DigestStatus {
  enabled: boolean;
  timezone: string;
  times: string[];
  /** The latest digest time at or before now. */
  slot: DigestSlot;
  nextAt: string;
  /** When the digest of `slot` was delivered (acked), else null. */
  deliveredAt: string | null;
  /** Digest wakes since `slot`. */
  wakes: number;
  /** The wake reason detail when a digest wake is due now, else null. */
  due: string | null;
  /** The slot was missed (first due more than 30 min after its time): caught up now. */
  missed: boolean;
  /** Undelivered items held for the digest. */
  held: number;
}

export function digestStatus(db: RuntimeDb, cfg: Pick<MinionsConfig, 'routine'>, now: Date = new Date()): DigestStatus {
  const s = routineSettings(cfg);
  const slot = lastDigestSlot(now, s);
  const row = db.get<{ delivered_at: string | null }>('SELECT delivered_at FROM outbox WHERE dedup_key = ?', slot.key);
  const wakes = db.eventsOfKindSince(WAKE_EVENT, slot.at).filter((e) => (e.data as { digest?: unknown } | null)?.digest === true);
  const held = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE delivered_at IS NULL AND attempts = 0 AND next_attempt_at IS NOT NULL AND kind != 'digest'")?.n ?? 0;
  const age = (now.getTime() - Date.parse(slot.at)) / 60_000;
  const missed = age > MISSED_AFTER_MINUTES;
  const base = { enabled: s.enabled, timezone: s.timezone, times: s.digestAt, slot, nextAt: nextDigestAt(now, s), deliveredAt: row?.delivered_at ?? null, wakes: wakes.length, missed, held: Number(held) };
  let due: string | null = null;
  const lastWake = wakes.at(-1);
  // A slot from before this runtime existed (a fresh project) is not caught up: there is nothing to report on.
  const existed = !missed || !!db.get<{ n: number }>('SELECT 1 AS n FROM events WHERE at < ? LIMIT 1', slot.at);
  if (s.enabled && existed && !base.deliveredAt && wakes.length < MAX_DIGEST_WAKES_PER_SLOT
    && (!lastWake || (now.getTime() - Date.parse(lastWake.at)) / 60_000 >= DIGEST_RETRY_MINUTES)) {
    due = `digest ${slot.local} (${s.timezone}) due${missed ? ` (missed at its time: caught up ${Math.floor(age)} min late)` : ''}${lastWake ? '; retry: the last digest wake did not send it' : ''}`;
  }
  return { ...base, due };
}

// ---------------------------------------------------------------- composition

export type DigestTask = Pick<Task, 'id' | 'title' | 'status' | 'priority'>;

export interface DigestInput {
  now: Date;
  timezone: string;
  /** The digest key this text is stored under (`digest:<local time>`). */
  key: string;
  /** Start of the window for "merged" and spend: the previous digest's delivery (at most a week back), else a day ago. */
  since: string;
  /** Undelivered outbox items (digest rows excluded). */
  items: OutboxItem[];
  /** The backlog (null when it could not be read). */
  tasks: DigestTask[] | null;
  merged: { taskId: string; at: string }[];
  /** Publications and merges waiting for a host-signed approval (`minions work approve` on the host). */
  approvals: { taskId: string; head: string }[];
  /**
   * Local integration (task-82.4) since `since`: failed integrations (conflict, red, refused: sent back for a repair;
   * transient: blocked) and landings whose verification passed only on a rerun (flaky). Absent: none.
   */
  integration?: { taskId: string; outcome: 'conflict' | 'red' | 'refused' | 'transient' | 'flaky'; detail: string | null; at: string }[];
  /**
   * Spend over one window, `since` (tokens, USD, wakes and wake tokens alike); `window` names it in the title
   * (since the previous digest; the last 7 days when that is older; the last 24h without a previous digest).
   * The budget keeps the budget's own window.
   */
  spend: { window: SpendWindow; tokens: number; usd?: number; budget: { percent: number; text: string; exhausted: boolean } | null; wakes: number; wakeTokens: number } | null;
  runnable: { taskId: string; role: string }[];
  /**
   * Goals blocked by planning (Decision 18.2): compute ones get the "Blocked on compute" section (the job, its size
   * and where the owner's poll stands), owner and other ones a line under "Waiting for you". Absent: none.
   */
  goalBlocks?: DigestGoalBlock[];
  /** Task outcome records since `since` (Decision 19): one line when at least one task landed. Absent: none. */
  outcomes?: OutcomeAggregate;
  /**
   * The sender posts each question with 2+ options as a native poll after the text (the Telegram gateway): the text
   * lists it as one pointer line, without numbered options or the answer footer. Absent: numbered options in the text.
   */
  polls?: boolean;
}

export interface DigestGoalBlock {
  goalId: string; title: string; reason: 'compute' | 'owner' | 'other'; detail: string;
  job?: { title: string; wallMinutes: number; exclusive: boolean };
  /** compute: asked | approved (run now) | scheduled | skipped. */
  state?: 'asked' | 'approved' | 'scheduled' | 'skipped';
  notBefore?: string; taskId?: string;
}

export type SpendWindow = 'last-digest' | 'week' | 'day';
const SPEND_TITLE: Record<SpendWindow, string> = { 'last-digest': 'Spend since last digest', week: 'Spend, last 7 days', day: 'Spend, last 24h' };

export interface DigestQuestion { n: number; key: string; taskId: string | null; question: string; options: string[]; multiple?: boolean }
export interface DigestSection { title: string; lines: string[] }

export interface Digest {
  key: string;
  text: string;
  /** Ack these after the send succeeded: the digest key and every outbox item the text covers. */
  keys: string[];
  /** Outbox items left out (the text limit): they stay pending for the next digest. */
  left: string[];
  /** Every line left out (outbox items and state lines such as approvals): the "<n> more item(s)" line counts them. */
  omitted: number;
  questions: DigestQuestion[];
  sections: DigestSection[];
}

const byId = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });
const oneLine = (t: string, max = 400) => { const s = t.replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const OPTION = /^(?:\(?\d{1,2}[.)]|[-*•])\s+(.+)$/;

/** A question item as a poll: option lines (`1. x`, `- x`) become options; "Other" is always the last one. */
export function parsePoll(text: string): { question: string; options: string[] } {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const q: string[] = []; const options: string[] = [];
  for (const l of lines) {
    const m = OPTION.exec(l);
    if (m) options.push(oneLine(m[1]!, 200)); else if (!options.length) q.push(l);
  }
  const kept = options.filter((o) => !/^other\b/i.test(o));
  return { question: oneLine(q.join(' '), 600), options: kept.length ? [...kept, 'Other'] : [] };
}

/**
 * A question item as a poll: its structured options (`notify enqueue --option`) when it has them, else parsePoll on
 * the text. Structured options are numbered 1..n with "Other" after them, except the compute poll (key `compute:`):
 * its answer is one of its three choices (choiceOfVote: `Q1 1` Run now, `Q1 2` Schedule overnight, `Q1 3` Skip).
 */
function pollOf(x: Pick<OutboxItem, 'key' | 'text' | 'options' | 'multiple'>): { question: string; options: string[]; multiple?: boolean } {
  if (!x.options?.length) return parsePoll(x.text);
  const options = x.options.map((o) => oneLine(o, 200));
  const multiple = x.multiple ? { multiple: true } : {};
  if (x.key.startsWith('compute:')) return { question: oneLine(x.text, 600), options, ...multiple };
  const kept = options.filter((o) => !/^other\b/i.test(o));
  return { question: oneLine(x.text, 600), options: [...kept, 'Other'], ...multiple };
}

/** Telegram's poll limits (sendPoll): question length, option count and option length. */
export const POLL_LIMITS = { question: 300, minOptions: 2, maxOptions: 10, option: 100 } as const;

/**
 * A poll clipped to Telegram's limits: the question to 300 chars, each option to 100, at most 10 options (a trailing
 * "Other" stays the last one); `multiple` (several answers allowed) is kept. Null when fewer than 2 options remain
 * (Telegram refuses it: send text instead).
 */
export function fitPoll(p: { question: string; options: readonly string[]; multiple?: boolean }): { question: string; options: string[]; multiple?: boolean } | null {
  const options = p.options.map((o) => oneLine(o, POLL_LIMITS.option));
  const other = options.length > POLL_LIMITS.maxOptions && /^other$/i.test(options.at(-1) ?? '');
  const capped = other ? [...options.slice(0, POLL_LIMITS.maxOptions - 1), options.at(-1)!] : options.slice(0, POLL_LIMITS.maxOptions);
  if (capped.length < POLL_LIMITS.minOptions) return null;
  return { question: oneLine(p.question, POLL_LIMITS.question), options: capped, ...(p.multiple ? { multiple: true } : {}) };
}

/** A question item as a Telegram poll (pollOf within the limits), or null when it has fewer than 2 options. */
export const questionPoll = (x: Pick<OutboxItem, 'key' | 'text' | 'options' | 'multiple'>) => fitPoll(pollOf(x));

const kTok = (n: number) => (n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));

/**
 * The digest text, deterministic for the same input: sections in a fixed order (waiting for you, blockers, blocked on
 * compute, merged,
 * delivered, updates, spend, next up, questions), lines sorted, empty sections left out, questions
 * numbered Q1.. as polls. The whole text is at most MAX_TEXT_LENGTH. When everything does not fit, approvals and
 * blockers are kept first, then questions, then the rest; lines are never cut in half, and every line left out is
 * counted in a closing "<n> more item(s): send /status" line (outbox items left out are in `left`, still pending).
 */
export function composeDigest(i: DigestInput): Digest {
  const tasks = new Map((i.tasks ?? []).map((t) => [t.id, t]));
  const title = (id: string) => { const t = tasks.get(id); return t ? `${id} ${oneLine(t.title, 80)}` : id; };
  const items = [...i.items].filter((x) => x.kind !== 'digest').sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : byId(a.key, b.key)));
  const ofKind = (...k: string[]) => items.filter((x) => k.includes(x.kind));
  const heldDelivered = new Set(ofKind('delivered').map((x) => x.taskId).filter(Boolean));
  const questions = ofKind('question').map((x, n): DigestQuestion => ({ n: n + 1, key: x.key, taskId: x.taskId, ...pollOf(x) }));
  const qOf = new Map(questions.filter((q) => q.taskId).map((q) => [q.taskId!, q.n]));

  // Each line carries the outbox key it covers (null: from state, no ack needed).
  type Line = { text: string; key: string | null };
  const sections: { title: string; lines: Line[] }[] = [];
  const add = (t: string, lines: Line[]) => { if (lines.length) sections.push({ title: t, lines }); };
  const all = [...tasks.values()].sort((a, b) => byId(a.id, b.id));
  const blocks = [...(i.goalBlocks ?? [])].sort((a, b) => byId(a.goalId, b.goalId));

  const merged = [...new Map([...i.merged].sort((a, b) => (a.at < b.at ? -1 : 1)).map((m) => [m.taskId, m])).values()].sort((a, b) => byId(a.taskId, b.taskId));
  const approvals = [...i.approvals].sort((a, b) => byId(a.taskId, b.taskId));
  // Display order: what the owner acts on first (approvals, blockers), then what they read; questions last, next to
  // the answer hint.
  add('Waiting for you', [
    ...approvals.map((a) => ({ text: `- ${title(a.taskId)}: merge approval, on the host: minions work approve ${a.taskId} --head ${a.head}`, key: null })),
    ...all.filter((t) => t.status === 'awaiting-human').map((t) => ({ text: `- ${title(t.id)}: needs your answer${qOf.has(t.id) ? ` (Q${qOf.get(t.id)})` : ''}`, key: null })),
    ...ofKind('approval').map((x) => ({ text: `- ${oneLine(x.text)}`, key: x.key })),
    ...blocks.filter((b) => b.reason !== 'compute').map((b) => ({ text: `- goal ${oneLine(b.title, 80)}: ${b.reason === 'owner' ? 'blocked until you decide' : 'blocked'} - ${oneLine(b.detail, 200)}`, key: null })),
  ]);
  add('Blockers', [
    ...all.filter((t) => t.status === 'blocked').map((t) => ({ text: `- ${title(t.id)} (blocked)`, key: null })),
    ...ofKind('blocker').map((x) => ({ text: `- ${oneLine(x.text)}`, key: x.key })),
  ]);
  add('Blocked on compute', blocks.filter((b) => b.reason === 'compute' && b.job).map((b) => ({ text: `- goal ${oneLine(b.title, 80)}: ${oneLine(b.job!.title, 120)}, ~${hours(b.job!.wallMinutes)} h${b.job!.exclusive ? ', exclusive' : ''} - ${computeState(b, i.timezone)}`, key: null })));
  add('Merged', merged.map((m) => ({ text: `- ${title(m.taskId)}`, key: null })));
  add('Delivered, waiting for a merge', all.filter((t) => ['delivered', 'awaiting-ci', 'merging'].includes(t.status) && !heldDelivered.has(t.id))
    .map((t) => ({ text: `- ${title(t.id)}${t.status !== 'delivered' ? ` (${t.status})` : ''}`, key: null })));
  const integ = [...new Map([...(i.integration ?? [])].sort((a, b) => (a.at < b.at ? -1 : 1)).map((x) => [`${x.taskId}:${x.outcome === 'flaky' ? 'flaky' : 'fail'}`, x])).values()]
    .sort((a, b) => byId(a.taskId, b.taskId) || a.outcome.localeCompare(b.outcome));
  add('Integration', integ.map((x) => ({ text: `- ${title(x.taskId)}: ${x.outcome === 'flaky' ? 'merged, but a test passed only on its rerun (flaky; follow-up)' : x.outcome === 'transient' ? 'integration failed twice (transient), blocked' : `integration ${x.outcome}, sent back for a repair`}${x.detail ? ` - ${oneLine(x.detail, 160)}` : ''}`, key: null })));
  const outcomes = i.outcomes?.byOutcome.landed ? outcomeLine(i.outcomes) : null;
  if (outcomes) add('Task outcomes', [{ text: `- ${outcomes}`, key: null }]);
  add('Updates', ofKind('delivered', 'feature', 'status', 'goal-ack', 'other').map((x) => ({ text: `- ${oneLine(x.text)}`, key: x.key })));
  if (i.spend) {
    const s = i.spend;
    add(SPEND_TITLE[s.window], [
      { text: `- ${kTok(s.tokens)} tokens${s.usd !== undefined ? ` (~$${s.usd.toFixed(2)} est.)` : ''}; coordinator wakes ${s.wakes} (${kTok(s.wakeTokens)} tokens)`, key: null },
      ...(s.budget ? [{ text: `- budget ${s.budget.percent}% of "${s.budget.text}"${s.budget.exhausted ? ': used up, new starts are refused until you raise it' : ''}`, key: null }] : []),
    ]);
  }
  const next = i.runnable.length
    ? [...i.runnable].map((r) => `- ${title(r.taskId)} (${r.role})`)
    : all.filter((t) => t.status === 'ready').sort((a, b) => prio(a) - prio(b) || byId(a.id, b.id)).map((t) => `- ${title(t.id)}`);
  add('Next up', next.slice(0, 5).map((text) => ({ text, key: null })));
  const asPoll = (q: DigestQuestion) => !!i.polls && q.options.length >= POLL_LIMITS.minOptions;
  const several = (q: DigestQuestion) => (q.multiple ? ' (several allowed)' : '');
  const qBlocks = questions.map((q) => ({ q, lines: asPoll(q)
    ? [`Q${q.n}${q.taskId ? ` (${q.taskId})` : ''} ${q.question}${several(q)} (answer in the poll below)`]
    : [`Q${q.n}${q.taskId ? ` (${q.taskId})` : ''} ${q.question}${several(q)}`, ...(q.options.length ? q.options.map((o, k) => `  ${k + 1}. ${o}`) : ['  reply \`Q' + q.n + ' <answer>\`'])] }));

  // Units: one per line (a question: its whole block), chosen in priority order (approvals and blockers, then the
  // questions, then the rest in display order) while the FINAL text, with the header, the "more" line and the
  // footer, stays within MAX_TEXT_LENGTH. Nothing is dropped silently: every unit left out is counted in the
  // closing "<n> more item(s)" line, and its outbox key (if any) stays pending.
  type Unit = { section: number; lines: string[]; key: string | null; q?: DigestQuestion };
  const units: Unit[] = [];
  sections.forEach((s, k) => { for (const l of s.lines) units.push({ section: k, lines: [l.text], key: l.key }); });
  const QSECTION = sections.length;
  for (const b of qBlocks) units.push({ section: QSECTION, lines: b.lines, key: b.q.key, q: b.q });
  const actionable = new Set(['Waiting for you', 'Blockers', 'Blocked on compute']);
  const rank = (u: Unit) => (u.section < QSECTION && actionable.has(sections[u.section]!.title) ? 0 : u.section === QSECTION ? 1 : 2);
  const order = units.map((u, k) => k).sort((a, b) => rank(units[a]!) - rank(units[b]!) || a - b);

  const head = `Digest ${localLabel(i.now, i.timezone)} (${i.timezone})`;
  const footerQ = 'Answer by number, e.g. `Q1 1`; for Other: `Q1 <n> <your answer>`.';
  const render = (chosen: Set<number>, dropped: number): string => {
    const out: string[] = [head];
    let last = -1;
    units.forEach((u, k) => {
      if (!chosen.has(k)) return;
      if (u.section !== last) { out.push('', `${u.section === QSECTION ? 'Questions' : sections[u.section]!.title}:`); last = u.section; }
      out.push(...u.lines);
    });
    if (out.length === 1) out.push('', dropped ? 'Too much to list here.' : 'Nothing new.');
    if (dropped) out.push('', `${dropped} more item(s): send /status`);
    if (units.some((u, k) => chosen.has(k) && u.q && !i.polls)) out.push('', footerQ);
    out.push('', 'ref: #digest');
    return out.join('\n');
  };
  // Greedy: a unit is taken when the text with it (and the rest counted as "more") fits. The text of the last unit
  // taken is the final text (nothing after it is taken), so the final text always fits.
  const chosen = new Set<number>();
  let text = render(chosen, units.length);
  for (const k of order) {
    chosen.add(k);
    const t = render(chosen, units.length - chosen.size);
    if (t.length <= MAX_TEXT_LENGTH) text = t; else chosen.delete(k);
  }
  const omitted = units.length - chosen.size;
  const shown = units.map((u, k) => ({ u, k })).filter((x) => chosen.has(x.k));
  const covered = shown.map((x) => x.u.key).filter((k): k is string => !!k);
  const left = units.filter((u, k) => !chosen.has(k) && u.key).map((u) => u.key!);
  const shownQ = shown.map((x) => x.u.q).filter((q): q is DigestQuestion => !!q);
  const kept: DigestSection[] = [];
  sections.forEach((s, n) => { const lines = shown.filter((x) => x.u.section === n).map((x) => x.u.lines[0]!); if (lines.length) kept.push({ title: s.title, lines }); });
  if (shownQ.length) kept.push({ title: 'Questions', lines: shownQ.map((q) => `Q${q.n} ${q.question}`) });
  return { key: i.key, text, keys: [i.key, ...covered], left, omitted, questions: shownQ, sections: kept };
}

const hours = (min: number) => { const h = Math.round((min / 60) * 10) / 10; return Number.isInteger(h) ? String(h) : h.toFixed(1); };
function computeState(b: DigestGoalBlock, tz: string): string {
  if (b.state === 'skipped') return 'skipped by you';
  if (b.state === 'scheduled') return `scheduled for ${b.notBefore ? localLabel(new Date(b.notBefore), tz) : 'tonight'}${b.taskId ? ` (${b.taskId})` : ''}`;
  if (b.state === 'approved') return `approved to run now${b.taskId ? ` (${b.taskId})` : ''}`;
  return 'asked: Run now / Schedule overnight / Skip';
}

/** The digest's goal-block lines from the goals view (blocked, and compute steps the owner skipped). */
export function digestGoalBlocks(v: Pick<GoalsView, 'blocked' | 'skipped'> | null | undefined): DigestGoalBlock[] {
  if (!v) return [];
  return [...v.blocked, ...v.skipped].map((b) => {
    const choice = b.poll?.choice;
    const state = choice === 'skip' || v.skipped.includes(b) ? 'skipped' : choice === 'overnight' ? 'scheduled' : choice === 'run-now' ? 'approved' : 'asked';
    return {
      goalId: b.goalId, title: b.title, reason: b.reason, detail: b.detail,
      ...(b.job ? { job: { title: b.job.title, wallMinutes: b.job.wallMinutes, exclusive: b.job.exclusive }, state } : {}),
      ...(b.poll?.notBefore ? { notBefore: b.poll.notBefore } : {}), ...(b.taskId ? { taskId: b.taskId } : {}),
    } satisfies DigestGoalBlock;
  });
}

const prio = (t: DigestTask) => (t.priority === 'high' ? 0 : t.priority === 'medium' ? 1 : t.priority === 'low' ? 2 : 3);

// ---------------------------------------------------------------- inputs from the runtime state

/** The routine settings, and the models (the fallback model of the spend USD estimate) when known. */
export type DigestConfig = Pick<MinionsConfig, 'routine'> & Partial<Pick<MinionsConfig, 'models'>>;

export interface DigestSources {
  tasks: DigestTask[] | null;
  runnable: { taskId: string; role: string }[];
  spend: SpendReport | null;
  /** The goals view (blocked goals); absent or null: no goal lines. */
  goals?: Pick<GoalsView, 'blocked' | 'skipped'> | null;
  /** The sender posts questions as polls (DigestInput.polls). */
  polls?: boolean;
}

/** The key of the digest to compose now: the latest time's, or (already delivered: an extra digest) now's. */
function currentKey(db: RuntimeDb, st: DigestStatus, now: Date): string {
  if (!st.deliveredAt) return st.slot.key;
  const base = `${DIGEST_KEY_PREFIX}${localStamp(now, st.timezone)}`;
  const delivered = (k: string) => !!db.get<{ delivered_at: string | null }>('SELECT delivered_at FROM outbox WHERE dedup_key = ?', k)?.delivered_at;
  let key = base;
  for (let n = 2; delivered(key); n++) key = `${base}+${n}`;
  return key;
}

export function digestInput(db: RuntimeDb, cfg: DigestConfig, src: DigestSources, now: Date = new Date()): DigestInput {
  const s = routineSettings(cfg);
  const st = digestStatus(db, cfg, now);
  const prev = db.get<{ at: string | null }>("SELECT MAX(delivered_at) AS at FROM outbox WHERE kind = 'digest' AND delivered_at IS NOT NULL")?.at ?? null;
  const dayAgo = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 3600_000).toISOString();
  const since = prev && prev > weekAgo ? prev : prev ? weekAgo : dayAgo;
  // The digest never carries files: an item with files is sent on its own (reholdExpired releases it at its time).
  const items = pending(db, { includeWaiting: true }, () => now).filter((x) => x.kind !== 'digest' && !x.files?.length);

  const merged: DigestInput['merged'] = [];
  // Local integration (task-82.4): a landing on the local base is a merge; failures and flaky landings get a line.
  for (const e of db.eventsOfKindSince('integrated', since)) if (e.taskId) merged.push({ taskId: e.taskId, at: e.at });
  const integration: NonNullable<DigestInput['integration']> = [];
  for (const outcome of ['conflict', 'red', 'refused', 'transient'] as const) {
    for (const e of db.eventsOfKindSince(`integration-${outcome}`, since)) {
      const d = e.data as { detail?: string | null } | null;
      if (e.taskId) integration.push({ taskId: e.taskId, outcome, detail: d?.detail ? d.detail.split('\n')[0]! : null, at: e.at });
    }
  }
  for (const e of db.eventsOfKindSince('integration-flaky', since)) {
    const d = e.data as { commands?: string[] } | null;
    if (e.taskId) integration.push({ taskId: e.taskId, outcome: 'flaky', detail: d?.commands?.length ? d.commands.join(', ') : null, at: e.at });
  }

  const approvals: DigestInput['approvals'] = [];
  // A local integration waiting for approval needs a merge approval (task-82.4).
  for (const p of db.all<{ task_id: string; head_sha: string }>("SELECT task_id, head_sha FROM publications WHERE mode = 'local' AND state = 'awaiting-approval'")) {
    approvals.push({ taskId: p.task_id, head: p.head_sha });
  }

  // One window for every spend figure: `since` (as merged), not the UTC or the local day.
  let spend: DigestInput['spend'] = null;
  if (src.spend) {
    const f = spendSince({ db, billing: src.spend.billing, ...(cfg.models ? { config: { models: cfg.models } } : {}) }, since);
    const wakes = db.eventsOfKindSince(WAKE_EVENT, since).length;
    const wakeTokens = sessionStates(db).filter((x) => x.woken && x.firstAt >= since).reduce((a, x) => a + totalOf(x.components), 0);
    spend = {
      window: since === prev ? 'last-digest' : prev ? 'week' : 'day',
      tokens: f.tokens, ...(f.estimatedUsd !== undefined ? { usd: f.estimatedUsd } : {}),
      budget: src.spend.budget ? { percent: src.spend.budget.percent, text: src.spend.budget.text, exhausted: src.spend.budget.exhausted } : null,
      wakes, wakeTokens,
    };
  }
  const goalBlocks = digestGoalBlocks(src.goals);
  let outcomes: OutcomeAggregate | null = null;
  try { outcomes = outcomeAggregate(db, since); } catch { /* an older DB without task_outcomes: no line */ }
  return { now, timezone: s.timezone, key: currentKey(db, st, now), since, items, tasks: src.tasks, merged, approvals, spend, runnable: src.runnable,
    ...(integration.length ? { integration } : {}), ...(goalBlocks.length ? { goalBlocks } : {}), ...(outcomes?.byOutcome.landed ? { outcomes } : {}), ...(src.polls ? { polls: true } : {}) };
}

/** Meta prefix of a digest's question numbers (`digest_questions:<digest key>` = [{n, key}]). */
export const DIGEST_QUESTIONS_META = 'digest_questions:';

/**
 * `minions notify digest`: composes the digest and stores it under its key (an undelivered row is replaced with
 * the new text, a delivered one is never touched), so `notify ack <keys...>` marks the digest time done.
 */
export function prepareDigest(db: RuntimeDb, cfg: DigestConfig, src: DigestSources, now: Date = new Date()): Digest & { status: DigestStatus } {
  const input = digestInput(db, cfg, src, now);
  const d = composeDigest(input);
  db.transaction(() => {
    const row = db.get<{ delivered_at: string | null }>('SELECT delivered_at FROM outbox WHERE dedup_key = ?', d.key);
    if (!row) {
      db.exec("INSERT INTO outbox (dedup_key, kind, task_id, text, created_at, attempts) VALUES (?, 'digest', NULL, ?, ?, 0)", d.key, d.text, now.toISOString());
      db.addEvent('notify-enqueue', null, { key: d.key, kind: 'digest', covers: d.keys.length - 1 });
    } else if (!row.delivered_at) {
      db.exec('UPDATE outbox SET text = ? WHERE dedup_key = ?', d.text, d.key);
    }
    // Which question key each `Q<n>` of this digest stands for: the router routes `Q1 2` back to the asking session.
    if (!row?.delivered_at) db.setMeta(`${DIGEST_QUESTIONS_META}${d.key}`, JSON.stringify(d.questions.map((q) => ({ n: q.n, key: q.key }))));
  });
  return { ...d, status: digestStatus(db, cfg, now) };
}

export function humanDigest(d: Digest): string {
  return `${d.text}\n\n(send with one reply, then: minions notify ack ${d.keys.join(' ')})${d.omitted ? `\n${d.omitted} line(s) not shown (${d.left.length} pending item(s) left for the next digest)` : ''}`;
}

export function humanDigestStatus(s: DigestStatus): string {
  return `digest: ${s.times.join(', ')} ${s.timezone}; last time ${s.slot.local} ${s.deliveredAt ? `sent ${s.deliveredAt}` : s.due ? 'due' : 'not sent'}; next ${s.nextAt}; ${s.held} held`;
}
