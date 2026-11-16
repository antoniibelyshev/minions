// Goals from the owner's raw ideas (docs/design/autonomy.md Decision 20): the coordinator drafts, only the owner's
// vote adds.
//
// - `backlog goals propose` (proposeGoal): the runtime, not the model, validates 2-3 drafts (title at most 60
//   characters, 2-4 lines of text, a Measure line, unique ids, an existing --replaces), stores the proposal in
//   goals.json and enqueues into the proposing thread a `status` item with the numbered drafts and one `question`
//   (key `goal:<proposalId>`) whose options are the numbered titles plus a last "None of these". At most 5 proposals
//   are open: older ones close, and the gateway stops their sent polls. A proposal expires after 7 days.
// - The gateway records each poll vote of the owner (isOwner) in `poll_votes` and calls adoptGoal(voteId). adoptGoal
//   writes `<state>/goals-adopted.json` only when the vote row exists, its message is the tg_messages row of the
//   proposal's question, the proposal is open and the option is a draft; the record is the draft stored at propose
//   time. Idempotent per vote and proposal; a later vote on the same poll replaces the record until it is exported.
//   "None of these" closes the proposal.
// - The host exports the records into the owner's goals source and marks them `exportedAt` (markAdoptedExported).
import { z } from 'zod';
import type { MinionsConfig } from '../config/schema.js';
import { MinionsError } from '../core/errors.js';
import { sha256 } from '../core/fsutil.js';
import type { RuntimeDb } from './db.js';
import {
  goalsView, readAdoptedGoals, readGoalsState, slug, withGoalsLock, writeAdoptedGoals, writeGoalsState,
  type AdoptedGoal, type GoalDraft, type GoalProposal, type GoalsState,
} from './goals.js';
import { enqueue } from './outbox.js';
import { parseSessionKey, sessionsSettings } from './sessions.js';

export const GOAL_TITLE_MAX = 60;
export const MAX_OPEN_PROPOSALS = 5;
export const PROPOSAL_TTL_DAYS = 7;
export const NONE_OF_THESE = 'None of these';
export const GOAL_QUESTION = 'Which goal should I add?';
export const SESSIONS_OFF = 'Goals from Telegram need thread sessions (coordinator.sessions.enabled)';
/** Closed proposals older than this are dropped from goals.json at the next propose. */
const PRUNE_DAYS = 30;

export const goalQuestionKey = (proposalId: string): string => `goal:${proposalId}`;
export const goalDraftsKey = (proposalId: string): string => `goal-drafts:${proposalId}`;
/** The proposal id of a goal poll key `goal:<proposalId>`, else null. */
export const proposalOfKey = (key: string | null | undefined): string | null => (key && /^goal:[a-z0-9]{1,40}$/.test(key) ? key.slice(5) : null);

const DraftInput = z.object({
  title: z.string().trim().min(1).max(GOAL_TITLE_MAX).refine((t) => !/[\r\n]/.test(t), 'must be one line'),
  text: z.string().max(1200),
  measure: z.string().trim().min(1).max(300),
}).strict();

/** One draft from its JSON: title (<= 60 characters), text (2-4 lines), measure; the id is the title's slug. */
export function parseGoalDraft(raw: unknown): GoalDraft {
  let v = raw;
  if (typeof raw === 'string') {
    try { v = JSON.parse(raw); } catch { throw new MinionsError('PRECONDITION', 'A draft is not valid JSON.', 'Pass --draft \'{"title":"…","text":"line 1\\nline 2","measure":"…"}\'.'); }
  }
  const r = DraftInput.safeParse(v);
  if (!r.success) {
    throw new MinionsError('PRECONDITION', `Invalid draft: ${r.error.issues.map((i) => `${i.path.join('.') || '(draft)'}: ${i.message}`).join('; ')}.`,
      `Fields: title (at most ${GOAL_TITLE_MAX} characters), text (2-4 lines), measure (how the goal is measured).`);
  }
  const lines = r.data.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2 || lines.length > 4) throw new MinionsError('PRECONDITION', `Draft "${r.data.title}": the text has ${lines.length} line(s); it needs 2-4.`);
  const measure = r.data.measure.replace(/^measure\s*:\s*/i, '').trim();
  if (!measure) throw new MinionsError('PRECONDITION', `Draft "${r.data.title}": the Measure line is empty.`);
  return { id: slug(r.data.title), title: r.data.title, text: lines.join('\n'), measure };
}

export interface IntakeDeps {
  db: RuntimeDb;
  cfg: Pick<MinionsConfig, 'coordinator' | 'execution'>;
  /** The runtime state dir (goals.json, goals-adopted.json). */
  state: string;
  /** The goals file text (the runtime copy), null when there is none. */
  text: string | null;
  now?: Date;
}

export interface ProposeInput {
  drafts: unknown[];
  replaces?: string;
  session: string;
  /** The caller is a worker process (MINIONS_ROLE / MINIONS_WORKER_LEASE): refused. */
  worker?: boolean;
}

export interface ProposeResult {
  proposalId: string; questionKey: string; statusKey: string; session: string;
  drafts: GoalDraft[]; replaces: string | null;
  /** Proposals closed by this one (over the open limit, or expired). */
  closed: string[];
}

const expired = (p: GoalProposal, now: Date) => now.getTime() - Date.parse(p.at) >= PROPOSAL_TTL_DAYS * 86_400_000;

/**
 * Closes a proposal: its question is answered (an undelivered poll never goes out), and the gateway stops a sent poll
 * (pollsToStop).
 */
function closeProposal(db: RuntimeDb, state: GoalsState, id: string, reason: NonNullable<GoalProposal['closed']>['reason'], at: string): void {
  const p = state.proposals?.[id];
  if (!p || p.closed) return;
  p.closed = { at, reason };
  db.exec("UPDATE outbox SET answered_at = COALESCE(answered_at, ?), delivered_at = COALESCE(delivered_at, ?), delivered_via = COALESCE(delivered_via, 'closed'), next_attempt_at = CASE WHEN delivered_at IS NULL THEN NULL ELSE next_attempt_at END WHERE dedup_key = ?", at, at, p.questionKey);
  state.log.push({ at, what: `proposal closed (${reason})`, id, reason: p.drafts.map((d) => d.title).join(' | ').slice(0, 500) });
}

/** The status message: the drafts, numbered, in full. */
export function draftsText(drafts: GoalDraft[], replaces: string | null): string {
  const head = replaces ? `Goal drafts (replacing goal ${replaces}):` : 'Goal drafts:';
  return [head, ...drafts.map((d, i) => `\n${i + 1}. ${d.title}\n${d.text}\nMeasure: ${d.measure}`), `\nVote in the poll below; "${NONE_OF_THESE}" if none fits.`].join('\n');
}

/** The poll options: the numbered draft titles, then "None of these". */
export const goalPollOptions = (drafts: GoalDraft[]): string[] => [...drafts.map((d, i) => `${i + 1}. ${d.title}`), NONE_OF_THESE];

/** `backlog goals propose`: validates the drafts, stores the proposal and enqueues the drafts and the poll. */
export async function proposeGoal(d: IntakeDeps, input: ProposeInput): Promise<ProposeResult> {
  if (input.worker) throw new MinionsError('POLICY_DENIED', 'Workers cannot propose goals.', 'Only the coordinator proposes goals from the owner\'s ideas.');
  if (!sessionsSettings(d.cfg).enabled) throw new MinionsError('PRECONDITION', `${SESSIONS_OFF}.`, 'Ask the owner to write the goal into goals.md instead.');
  const session = parseSessionKey(input.session.trim()).key;
  if (input.drafts.length < 2 || input.drafts.length > 3) throw new MinionsError('PRECONDITION', `A proposal has 2 or 3 drafts (got ${input.drafts.length}).`);
  const drafts = input.drafts.map(parseGoalDraft);
  const ids = drafts.map((x) => x.id);
  const dup = ids.find((x, i) => ids.indexOf(x) !== i);
  if (dup) throw new MinionsError('PRECONDITION', `Two drafts have the same id "${dup}".`, 'Give each draft a distinct title.');
  const now = d.now ?? new Date();
  const at = now.toISOString();
  return withGoalsLock(d.state, async () => {
    const state = readGoalsState(d.state);
    const adopted = readAdoptedGoals(d.state);
    const view = goalsView(d.text, state, null, {}, adopted);
    const replaces = input.replaces?.trim() || null;
    if (replaces && !view.goals.some((g) => g.id === replaces)) {
      throw new MinionsError('NOT_FOUND', `No goal "${replaces}" to replace.`, `Goals: ${view.goals.map((g) => g.id).join(', ') || 'none'}.`);
    }
    const taken = new Set([...view.goals.map((g) => g.id), ...adopted.filter((a) => !a.exportedAt).map((a) => a.id)]);
    const clash = drafts.find((x) => taken.has(x.id) && x.id !== replaces);
    if (clash) throw new MinionsError('CONFLICT', `A goal "${clash.id}" already exists.`, `Draft a replacement of it with --replaces ${clash.id}, or another title.`);
    const proposals = (state.proposals ??= {});
    // Prune long-closed proposals; close expired ones and the oldest open ones over the limit.
    for (const [id, p] of Object.entries(proposals)) if (p.closed && now.getTime() - Date.parse(p.closed.at) > PRUNE_DAYS * 86_400_000) delete proposals[id];
    const closed: string[] = [];
    for (const [id, p] of Object.entries(proposals)) if (!p.closed && expired(p, now)) { closeProposal(d.db, state, id, 'expired', at); closed.push(id); }
    const open = Object.entries(proposals).filter(([, p]) => !p.closed).sort(([, a], [, b]) => a.at.localeCompare(b.at));
    while (open.length >= MAX_OPEN_PROPOSALS) { const [id] = open.shift()!; closeProposal(d.db, state, id, 'superseded', at); closed.push(id); }
    let proposalId = sha256(`${session}\0${at}\0${JSON.stringify(drafts)}`).slice(0, 12);
    for (let n = 2; proposals[proposalId]; n++) proposalId = sha256(`${proposalId}\0${n}`).slice(0, 12);
    const questionKey = goalQuestionKey(proposalId);
    const statusKey = goalDraftsKey(proposalId);
    d.db.transaction(() => {
      enqueue(d.db, { key: statusKey, kind: 'status', text: draftsText(drafts, replaces), session }, () => now);
      enqueue(d.db, { key: questionKey, kind: 'question', text: GOAL_QUESTION, session, options: goalPollOptions(drafts) }, () => now);
    });
    proposals[proposalId] = { drafts, ...(replaces ? { replaces } : {}), session, questionKey, at };
    state.log.push({ at, what: 'propose', id: proposalId, reason: drafts.map((x) => x.title).join(' | ').slice(0, 500) });
    await writeGoalsState(d.state, state);
    return { proposalId, questionKey, statusKey, session, drafts, replaces, closed };
  });
}

// ---------------------------------------------------------------- votes

export interface PollVote { pollId: string; messageId: number; userId: string; optionIds: number[]; at: string }

/** Records an owner's poll vote; only the gateway calls it, after isOwner. Returns the vote id. */
export function recordPollVote(db: RuntimeDb, v: PollVote): number {
  const r = db.exec('INSERT INTO poll_votes (poll_id, message_id, user_id, option_ids, at) VALUES (?, ?, ?, ?, ?)', v.pollId, v.messageId, v.userId, v.optionIds.join(','), v.at);
  return Number(r.lastInsertRowid);
}

/** The goal poll key a sent message carried (the runtime's `goal:<id>` question), else null. */
export function goalQuestionOf(db: RuntimeDb, messageId: number): string | null {
  return db.get<{ k: string }>("SELECT t.outbox_key AS k FROM tg_messages t JOIN outbox o ON o.dedup_key = t.outbox_key WHERE t.message_id = ? AND o.kind = 'question' AND substr(t.outbox_key, 1, 5) = 'goal:' ORDER BY t.id DESC LIMIT 1", messageId)?.k ?? null;
}

export type AdoptOutcome = 'adopted' | 'unchanged' | 'none' | 'closed' | 'retracted';
export interface AdoptResult { outcome: AdoptOutcome; proposalId: string; voteId: number; session: string; goal?: AdoptedGoal; replacedRecord?: AdoptedGoal }

/** A vote reference: the poll_votes id, as `<n>` or `vote:<n>`. */
export function parseVoteRef(ref: string | number): number {
  const m = /^(?:vote:)?([1-9]\d{0,15})$/.exec(String(ref).trim());
  if (!m) throw new MinionsError('PRECONDITION', `Not a vote reference: ${JSON.stringify(String(ref).slice(0, 60))}.`, 'Use the vote id the gateway logged (e.g. vote:12).');
  return Number(m[1]);
}

/**
 * Applies an owner vote row to its goal proposal (see the header). `proposalId`, when given, must be the proposal the
 * vote's poll asked for. Never takes a title or text: the adopted draft is the stored one.
 */
export async function adoptGoal(d: Omit<IntakeDeps, 'cfg' | 'text'>, voteRef: string | number, proposalId?: string): Promise<AdoptResult> {
  const voteId = parseVoteRef(voteRef);
  const vote = d.db.get<{ id: number; poll_id: string; message_id: number; user_id: string; option_ids: string; at: string }>('SELECT * FROM poll_votes WHERE id = ?', voteId);
  if (!vote) throw new MinionsError('NOT_FOUND', `No owner vote ${voteId}.`, 'A goal is adopted only from an owner\'s poll vote the gateway recorded.');
  const key = goalQuestionOf(d.db, vote.message_id);
  const pid = proposalOfKey(key);
  if (!pid) throw new MinionsError('PRECONDITION', `Vote ${voteId} is not on a goal poll.`);
  if (proposalId !== undefined && proposalId !== pid) throw new MinionsError('CONFLICT', `Vote ${voteId} answered proposal ${pid}, not ${proposalId}.`);
  const now = d.now ?? new Date();
  const at = now.toISOString();
  return withGoalsLock(d.state, async () => {
    const state = readGoalsState(d.state);
    const p = state.proposals?.[pid];
    if (!p || p.questionKey !== key) throw new MinionsError('NOT_FOUND', `No goal proposal ${pid}.`);
    const adopted = readAdoptedGoals(d.state);
    const mine = adopted.find((a) => a.proposalId === pid);
    const base = { proposalId: pid, voteId, session: p.session };
    if (mine && mine.vote.id >= voteId) return { ...base, outcome: 'unchanged', goal: mine };
    if (!p.closed && expired(p, now)) { closeProposal(d.db, state, pid, 'expired', at); await writeGoalsState(d.state, state); }
    if (p.closed || mine?.exportedAt) return { ...base, outcome: 'closed' };
    const ids = vote.option_ids.split(',').filter(Boolean).map(Number);
    if (!ids.length) return { ...base, outcome: 'retracted' };
    const idx = ids[0]!;
    if (idx === p.drafts.length) {
      closeProposal(d.db, state, pid, 'none', at);
      await writeGoalsState(d.state, state);
      return { ...base, outcome: 'none' };
    }
    const draft = p.drafts[idx];
    if (!draft) throw new MinionsError('PRECONDITION', `Vote ${voteId} chose option ${idx}, not a draft of proposal ${pid}.`);
    const rec: AdoptedGoal = {
      id: draft.id, title: draft.title, text: draft.text, measure: draft.measure, ...(p.replaces ? { replaces: p.replaces } : {}), proposalId: pid,
      vote: { id: vote.id, pollId: vote.poll_id, messageId: vote.message_id, userId: vote.user_id, optionId: idx, at: vote.at }, adoptedAt: at,
    };
    // The owner changed the answer: the earlier record of this proposal (not exported) gives way, as does an unexported record of the same id.
    const rest = adopted.filter((a) => a.proposalId !== pid && !(a.id === rec.id && !a.exportedAt));
    await writeAdoptedGoals(d.state, [...rest, rec]);
    state.log.push({ at, what: 'adopt', id: rec.id, reason: `proposal ${pid}, vote ${voteId}` });
    await writeGoalsState(d.state, state);
    return { ...base, outcome: 'adopted', goal: rec, ...(mine ? { replacedRecord: mine } : {}) };
  });
}

/** The thread ack for an adopt outcome; null when there is nothing to say. */
export function adoptAck(r: Pick<AdoptResult, 'outcome' | 'goal'>): string | null {
  if (r.outcome === 'adopted') return `Added goal ${r.goal!.title}; planning picks it up from the next pass`;
  if (r.outcome === 'none') return 'Tell me in your own words what you want';
  if (r.outcome === 'closed') return 'That poll is closed';
  return null;
}

// ---------------------------------------------------------------- polls to stop, export marks

const STOPPED_META = 'goal_poll_stopped:';

/** Sent polls of closed proposals the gateway has not stopped yet. */
export function pollsToStop(db: RuntimeDb, state: string): { key: string; messageId: number }[] {
  const out: { key: string; messageId: number }[] = [];
  for (const p of Object.values(readGoalsState(state).proposals ?? {})) {
    if (!p.closed || db.getMeta(`${STOPPED_META}${p.questionKey}`)) continue;
    for (const r of db.all<{ message_id: number }>('SELECT DISTINCT message_id FROM tg_messages WHERE outbox_key = ?', p.questionKey)) out.push({ key: p.questionKey, messageId: r.message_id });
  }
  return out;
}

export const markPollStopped = (db: RuntimeDb, key: string, at: string): void => db.setMeta(`${STOPPED_META}${key}`, at);

/** `backlog goals adopted --mark-exported <id>...`: the host appended these records to the owner's goals source. */
export async function markAdoptedExported(state: string, ids: string[], now: Date = new Date()): Promise<{ marked: string[]; unknown: string[] }> {
  return withGoalsLock(state, async () => {
    const adopted = readAdoptedGoals(state);
    const marked: string[] = [];
    for (const a of adopted) if (ids.includes(a.id) && !a.exportedAt) { a.exportedAt = now.toISOString(); marked.push(a.id); }
    const unknown = ids.filter((id) => !adopted.some((a) => a.id === id));
    if (marked.length) await writeAdoptedGoals(state, adopted);
    return { marked, unknown };
  });
}
