// Question items as native Telegram polls: the question and its choices (structured, or `1. ...` lines in the text)
// clipped to Telegram's limits. The gateway (src/runtime/gateway.ts) sends them.
import type { OutboxItem } from './outbox.js';

const oneLine = (t: string, max = 400) => { const s = t.replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const OPTION = /^(?:\(?\d{1,2}[.)]|[-*•])\s+(.+)$/;

/** A question item as a poll: option lines (`1. x`, `- x`) become options; "Other" is always the last one. */
function parsePoll(text: string): { question: string; options: string[] } {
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
 * its answer is one of its three choices (choiceOfVote: 1 Run now, 2 Schedule overnight, 3 Skip).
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
const POLL_LIMITS = { question: 300, minOptions: 2, maxOptions: 10, option: 100 } as const;

/**
 * A poll clipped to Telegram's limits: the question to 300 chars, each option to 100, at most 10 options (a trailing
 * "Other" stays the last one); `multiple` (several answers allowed) is kept. Null when fewer than 2 options remain
 * (Telegram refuses it: send text instead).
 */
function fitPoll(p: { question: string; options: readonly string[]; multiple?: boolean }): { question: string; options: string[]; multiple?: boolean } | null {
  const options = p.options.map((o) => oneLine(o, POLL_LIMITS.option));
  const other = options.length > POLL_LIMITS.maxOptions && /^other$/i.test(options.at(-1) ?? '');
  const capped = other ? [...options.slice(0, POLL_LIMITS.maxOptions - 1), options.at(-1)!] : options.slice(0, POLL_LIMITS.maxOptions);
  if (capped.length < POLL_LIMITS.minOptions) return null;
  return { question: oneLine(p.question, POLL_LIMITS.question), options: capped, ...(p.multiple ? { multiple: true } : {}) };
}

/** A question item as a Telegram poll (pollOf within the limits), or null when it has fewer than 2 options. */
export const questionPoll = (x: Pick<OutboxItem, 'key' | 'text' | 'options' | 'multiple'>) => fitPoll(pollOf(x));
