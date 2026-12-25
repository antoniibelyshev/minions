// The Claude plan's usage limit (docs/design/autonomy.md Decision 30): recognised in the stream-json output of workers
// and coordinator sessions, recorded as one pause (meta `usage_limit`), and over by itself at the pause's `until`.
//
// Architecture decisions:
// - Only a turn whose whole final message is the CLI's one-line notice counts ("You've hit your 5-hour limit · resets
//   6pm (Europe/Oslo)"). A worker or session that quotes the notice inside other text never pauses anything.
// - The pause is one row for the whole runtime: the limit belongs to the account, not to a session. It is in force while
//   `until` is in the future; nothing has to clear it, so a restart changes nothing.
// - `until` is the stated reset plus a minute, or a bounded backoff when the notice has no usable reset time. A reset time
//   that has just passed is not usable: the notice was late, and tomorrow's same hour would be wrong.
// - A notice is read against the time it was written, not the time it is found (a worker log read after a dispatcher
//   restart): one whose pause would be over by now records the stop and pauses nothing.
// - The owner gets one message per pause. A retry that hits the limit again at once, without a new reset time, continues
//   the same episode and sends none.
import { isTimeZone } from '../config/schema.js';
import type { RuntimeDb } from './db.js';
import { enqueue } from './outbox.js';
import { localDate, localStamp, zonedTimeToUtc } from './zoned-time.js';

export const USAGE_LIMIT_META = 'usage_limit';
/** One event per worker or session the limit stopped: {source, leaseId?, role?, key?, text, until}. */
export const USAGE_LIMIT_EVENT = 'usage-limit';

const MINUTE = 60_000;
/** Added to the stated reset, which the notice rounds. */
const RESET_MARGIN_MS = MINUTE;
/** Without a usable reset time: 15 min, doubling to at most an hour. */
const BACKOFF_BASE_MS = 15 * MINUTE;
const BACKOFF_MAX_MS = 60 * MINUTE;
/** A limit this soon after a pause ended is the same episode. */
const SAME_EPISODE_MS = 10 * MINUTE;
/** A stated time of day passed at most this long ago is a late notice, not tomorrow's reset. */
const JUST_PASSED_MS = 60 * MINUTE;

const NOTICE = /^You['’]ve hit your (?:[\w'’-]+ ){0,5}limit(?:\.|\s*[·∙•][^\n]{0,200})?$/;
const RESET = /\bresets\s+(?:at\s+)?(?:([A-Z][a-z]{2})[a-z]*\s+(\d{1,2})(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The limit notice when `text` is nothing else, or null. */
export function limitNotice(text: string | null): string | null {
  const t = text?.trim() ?? '';
  return NOTICE.test(t) ? t : null;
}

/** The time zone a notice names, or null. */
const namedZone = (text: string): string | null => RESET.exec(text)?.[6]?.trim() ?? null;

/** The zone to read a notice's reset time in: the one it names, else this machine's (the CLI prints local times). */
const noticeZone = (text: string): string => namedZone(text) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The instant a notice says the limit resets, or null when it cannot be read (or has just passed). */
export function resetTime(text: string, now: Date): Date | null {
  const m = RESET.exec(text);
  if (!m) return null;
  const [, month, day, h, min, half] = m;
  if (!half && min === undefined) return null;
  let hour = Number(h);
  const minute = Number(min ?? 0);
  if (minute > 59 || (half ? hour < 1 || hour > 12 : hour > 23)) return null;
  if (half) hour = hour % 12 + (half.toLowerCase() === 'pm' ? 12 : 0);
  try {
    const tz = noticeZone(text);
    const today = localDate(now, tz);
    if (month) {
      const mon = MONTHS.indexOf(month.toLowerCase()) + 1;
      if (!mon) return null;
      // No year in the notice: a January date read in December is next year's.
      const at = zonedTimeToUtc(mon < today.month - 6 ? today.year + 1 : today.year, mon, Number(day), hour, minute, tz);
      return at > now ? at : null;
    }
    // The first occurrence of that local time after "just passed" (yesterday's counts right after midnight).
    for (const k of [-1, 0, 1]) {
      const at = zonedTimeToUtc(today.year, today.month, today.day + k, hour, minute, tz);
      if (at.getTime() > now.getTime() - JUST_PASSED_MS) return at > now ? at : null;
    }
    return null;
  } catch { return null; /* an unknown time zone */ }
}

/** Follows the stream-json events of one claude process and keeps the final message of its last turn. */
export class TurnWatch {
  private last: string | null = null;
  event(ev: unknown): void {
    const e = ev as { type?: unknown; subtype?: unknown; parent_tool_use_id?: unknown; result?: unknown; message?: { content?: unknown } } | null;
    if (!e || typeof e !== 'object') return;
    if (e.type === 'system' && e.subtype === 'init') this.last = null;
    else if (e.type === 'result') { if (typeof e.result === 'string' && e.result) this.last = e.result; }
    else if (e.type === 'assistant' && !e.parent_tool_use_id) {
      const blocks = Array.isArray(e.message?.content) ? e.message.content as { type?: unknown; text?: unknown }[] : [];
      this.last = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('\n') || null;
    }
  }
  /** The limit notice when it ended the last turn. */
  limit(): string | null { return limitNotice(this.last); }
}

/** The limit notice that ended the last run in a worker's output log, or null. */
export function limitInLog(log: string): string | null {
  const w = new TurnWatch();
  for (const line of log.split('\n')) {
    if (!line.startsWith('{')) continue;
    try { w.event(JSON.parse(line)); } catch { /* a torn line */ }
  }
  return w.limit();
}

export interface UsageLimitPause {
  /** The notice, as the CLI printed it. */
  text: string;
  since: string;
  /** Work resumes at this instant. */
  until: string;
  /** Whether `until` comes from the notice (else a backoff). */
  known: boolean;
  /** Limits in a row in this episode. */
  tries: number;
  timezone: string;
}

function read(db: Pick<RuntimeDb, 'getMeta'>): UsageLimitPause | null {
  try { return JSON.parse(db.getMeta(USAGE_LIMIT_META) ?? 'null') as UsageLimitPause | null; } catch { return null; }
}

/** The pause while the limit is in force, else null. */
export function usageLimitPause(db: Pick<RuntimeDb, 'getMeta'>, now: Date): UsageLimitPause | null {
  const p = read(db);
  return p && Date.parse(p.until) > now.getTime() ? p : null;
}

/** `minions resume`: the owner ends the pause early (more usage bought, a changed plan). */
export const clearUsageLimit = (db: Pick<RuntimeDb, 'deleteMeta'>): void => db.deleteMeta(USAGE_LIMIT_META);

/** "usage limit, resumes at HH:MM", with the date when that is not today. */
export function usageLimitText(p: UsageLimitPause, now: Date): string {
  const [date, time] = localStamp(new Date(p.until), p.timezone).split('T');
  return `usage limit, resumes at ${time}${date === localStamp(now, p.timezone).slice(0, 10) ? '' : ` on ${date}`} (${p.timezone})`;
}

/**
 * Records that the limit stopped a worker or session: the event, the pause and, for a new pause, the owner's message.
 * A backoff is shown in the zone the notice names, else the episode's, else `zone` (routine.timezone), never the
 * machine's. `written` is when the notice was printed; a pause that is over by `now` is returned but not recorded.
 */
export function noteUsageLimit(db: RuntimeDb, text: string, by: { source: 'worker'; taskId: string; leaseId: string; role: string } | { source: 'session'; taskId: string | null; key: string }, now: Date, zone: string, written: Date = now): UsageLimitPause {
  return db.transaction(() => {
    const prev = read(db);
    const reset = resetTime(text, written);
    const stated = reset ? new Date(reset.getTime() + RESET_MARGIN_MS) : null;
    let pause: UsageLimitPause;
    if (prev && Date.parse(prev.until) > now.getTime()) {
      // Already paused: the other processes the same limit stops change nothing, unless they know a (later) reset.
      const better = stated && stated > now && (!prev.known || stated.getTime() > Date.parse(prev.until));
      pause = better ? { ...prev, text, until: stated.toISOString(), known: true, timezone: noticeZone(text) } : prev;
    } else {
      const sincePrev = prev ? written.getTime() - Date.parse(prev.until) : Infinity;
      const again = sincePrev <= SAME_EPISODE_MS ? prev : null;
      const tries = (again?.tries ?? 0) + 1;
      const named = namedZone(text);
      const timezone = stated ? noticeZone(text) : named && isTimeZone(named) ? named : again?.timezone ?? zone;
      const until = stated ?? new Date(written.getTime() + Math.min(BACKOFF_BASE_MS * 2 ** (tries - 1), BACKOFF_MAX_MS));
      pause = { text, since: again?.since ?? written.toISOString(), until: until.toISOString(), known: !!stated, tries, timezone };
      // Found late: its own wait is over, or it was written before a pause that has ended since.
      const over = until <= now || (!stated && sincePrev < 0);
      if (over) pause = prev ?? pause;
      else if (stated || !again) {
        const how = stated ? '' : ' The reset time could not be read, so minions tries again then, and after that at least once an hour.';
        enqueue(db, { key: `usage-limit:${pause.until}`, kind: 'status', taskId: null,
          text: `Claude usage limit reached ("${text}"). Work is paused: ${usageLimitText(pause, now)}.${how} It continues by itself; you don't need to do anything.` }, () => now);
      }
    }
    if (pause !== prev && Date.parse(pause.until) > now.getTime()) db.setMeta(USAGE_LIMIT_META, JSON.stringify(pause));
    const { taskId, ...data } = by;
    db.addEvent(USAGE_LIMIT_EVENT, taskId, { ...data, text, until: pause.until }, now.toISOString());
    return pause;
  });
}
