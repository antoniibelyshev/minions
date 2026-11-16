// Goals from the owner's raw ideas (docs/design/autonomy.md Decision 20): propose validation, the drafts and the poll
// in the outbox, the gateway recording owner votes and adopting the stored draft, adoptGoal's checks, the goals view
// merge (source adopted, replaces, file by id) and the exhausted hash. Fake clock, temp state, fake sender; no network.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { deliverDue, routeInbound, type GatewayDeps } from '../../src/runtime/gateway.js';
import {
  adoptGoal, GOAL_QUESTION, markAdoptedExported, NONE_OF_THESE, parseGoalDraft, pollsToStop, proposeGoal, recordPollVote, SESSIONS_OFF, type IntakeDeps,
} from '../../src/runtime/goal-intake.js';
import {
  adoptedGoalsPath, goalsView, readAdoptedGoals, readGoalsState, writeAdoptedGoals, writeGoalsState, type AdoptedGoal,
} from '../../src/runtime/goals.js';
import { pending } from '../../src/runtime/outbox.js';
import { recordSent } from '../../src/runtime/router.js';
import { pendingInbox } from '../../src/runtime/session-store.js';
import { defaults } from '../helpers.js';
import { tmp } from './fixtures.js';

const T0 = new Date('2026-11-15T10:00:00.000Z');
const later = (h: number) => new Date(T0.getTime() + h * 3600_000);
const GOALS = '## Elo gain\nMeasure: +20 Elo\n\n## Faster search\nMeasure: 2M nps\n';
const draft = (title: string, text = 'line one\nline two', measure = 'Measure: 55% vs level 5') => JSON.stringify({ title, text, measure });
const OWNER = '42';

let db: RuntimeDb;
let state: string;
let cfg: MinionsConfig;
beforeEach(() => {
  state = tmp('minions-goal-intake-');
  db = new RuntimeDb(join(state, 'minions.db'));
  cfg = defaults();
  cfg.coordinator = { ...cfg.coordinator, sessions: { enabled: true } };
});
afterEach(() => db.close());

const deps = (now = T0, text: string | null = GOALS): IntakeDeps => ({ db, cfg, state, text, now });
const propose = (drafts = [draft('Faster openings'), draft('Opening book')], o: { replaces?: string; now?: Date; worker?: boolean } = {}) =>
  proposeGoal(deps(o.now), { drafts, session: 'thread:5', ...(o.replaces ? { replaces: o.replaces } : {}), ...(o.worker ? { worker: true } : {}) });
/** The poll went out in Telegram message `messageId` (as the gateway records it). */
const sent = (key: string, messageId: number) => recordSent(db, { messageId, keys: [key], now: T0 });
const view = (text: string | null = GOALS) => goalsView(text, readGoalsState(state), null, {}, readAdoptedGoals(state));
const vote = (messageId: number, option: number | null, now = T0) => recordPollVote(db, { pollId: `p${messageId}`, messageId, userId: OWNER, optionIds: option === null ? [] : [option], at: now.toISOString() });

describe('goals propose', () => {
  it('validates the drafts: 2-3, title length, 2-4 lines, a Measure line, unique ids', async () => {
    await expect(propose([draft('Only one')])).rejects.toThrow(/2 or 3 drafts \(got 1\)/);
    await expect(propose([draft('A one'), draft('B two'), draft('C three'), draft('D four')])).rejects.toThrow(/2 or 3 drafts \(got 4\)/);
    await expect(propose([draft('x'.repeat(61)), draft('B two')])).rejects.toThrow(/Invalid draft: title/);
    await expect(propose([draft('A one', 'just one line'), draft('B two')])).rejects.toThrow(/1 line\(s\); it needs 2-4/);
    await expect(propose([draft('A one', 'a\nb\nc\nd\ne'), draft('B two')])).rejects.toThrow(/5 line\(s\)/);
    await expect(propose([draft('A one', 'a\nb', 'Measure:  '), draft('B two')])).rejects.toThrow(/Measure line is empty/);
    await expect(propose([JSON.stringify({ title: 'A one', text: 'a\nb' }), draft('B two')])).rejects.toThrow(/measure/);
    await expect(propose(['{not json', draft('B two')])).rejects.toThrow(/not valid JSON/);
    await expect(propose([draft('Same title'), draft('Same  Title!')])).rejects.toThrow(/same id "same-title"/);
    expect(parseGoalDraft(draft('Faster openings', ' a \n\n b '))).toEqual({ id: 'faster-openings', title: 'Faster openings', text: 'a\nb', measure: '55% vs level 5' });
    expect(readGoalsState(state).proposals).toBeUndefined();
    expect(pending(db, { includeWaiting: true })).toEqual([]);
  });

  it('refuses an unknown --replaces and a draft that repeats a goal unless it replaces it', async () => {
    await expect(propose(undefined, { replaces: 'nope' })).rejects.toThrow(/No goal "nope" to replace/);
    await expect(propose([draft('Elo gain'), draft('B two')])).rejects.toThrow(/A goal "elo-gain" already exists/);
    const r = await propose([draft('Elo gain'), draft('Elo gain fast')], { replaces: 'elo-gain' });
    expect(r.replaces).toBe('elo-gain');
  });

  it('refuses with sessions off and for a worker', async () => {
    await expect(propose(undefined, { worker: true })).rejects.toThrow(/Workers cannot propose goals/);
    cfg.coordinator = { ...cfg.coordinator, sessions: { enabled: false } };
    await expect(propose()).rejects.toThrow(SESSIONS_OFF);
  });

  it('stores the proposal and enqueues the numbered drafts and one poll whose last option is None of these', async () => {
    const r = await propose([draft('Faster openings', 'Open faster.\nUse the book.'), draft('Opening book'), draft('Book learning')]);
    expect(r.questionKey).toBe(`goal:${r.proposalId}`);
    const p = readGoalsState(state).proposals![r.proposalId]!;
    expect(p).toMatchObject({ session: 'thread:5', questionKey: r.questionKey, at: T0.toISOString() });
    expect(p.drafts.map((d) => d.id)).toEqual(['faster-openings', 'opening-book', 'book-learning']);
    const items = pending(db, {}, () => T0);
    expect(items.map((i) => [i.key, i.kind, i.session])).toEqual([[`goal-drafts:${r.proposalId}`, 'status', 'thread:5'], [r.questionKey, 'question', 'thread:5']]);
    expect(items[0]!.text).toContain('1. Faster openings\nOpen faster.\nUse the book.\nMeasure: 55% vs level 5');
    expect(items[0]!.text).toContain('3. Book learning');
    expect(items[1]!.text).toBe(GOAL_QUESTION);
    expect(items[1]!.options).toEqual(['1. Faster openings', '2. Opening book', '3. Book learning', NONE_OF_THESE]);
    expect(view().proposals.map((x) => x.id)).toEqual([r.proposalId]);
  });

  it('keeps at most 5 open: the oldest closes, its unsent poll never goes out and a sent one is stopped', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await propose([draft(`Idea ${i} a`), draft(`Idea ${i} b`)], { now: later(i) })).proposalId);
    sent(`goal:${ids[0]}`, 900);
    const s = readGoalsState(state);
    expect(s.proposals![ids[0]!]!.closed).toMatchObject({ reason: 'superseded' });
    expect(view().proposals.map((p) => p.id)).toEqual(ids.slice(1));
    expect(pending(db, {}, () => later(10)).map((i) => i.key)).not.toContain(`goal:${ids[0]}`);
    expect(pollsToStop(db, state)).toEqual([{ key: `goal:${ids[0]}`, messageId: 900 }]);
    const stopped: number[] = [];
    await deliverDue(gateway({ stopPoll: async (m) => { stopped.push(m); } }));
    expect(stopped).toEqual([900]);
    expect(pollsToStop(db, state)).toEqual([]);
  });
});

/** Gateway deps with a fake sender; `owner` decides isOwner. */
function gateway(o: { stopPoll?: (m: number) => Promise<void>; owner?: string } = {}): GatewayDeps {
  return {
    db, state, config: async () => cfg, knownTasks: async () => [], log: () => undefined, now: () => T0,
    sender: { send: async () => 1, sendPoll: async () => ({ messageId: 2, pollId: 'p' }), ...(o.stopPoll ? { stopPoll: o.stopPoll } : {}) },
    isOwner: async (u) => u === (o.owner ?? OWNER),
  };
}
const pollAnswer = (messageId: number, option: string, userId = OWNER, text = '[poll answer] Which goal should I add?: 1. Faster openings') =>
  ({ content: text, meta: { chat_id: '1', poll_id: `p${messageId}`, option_ids: option, message_id: String(messageId), reply_to_message_id: String(messageId), user_id: userId } });
const votes = () => db.all<{ id: number }>('SELECT id FROM poll_votes');
const acks = () => pending(db, {}, () => later(1)).filter((i) => i.kind === 'goal-ack').map((i) => [i.text, i.session]);

describe('gateway votes', () => {
  it('an owner vote is recorded and adopts the stored draft; the ack goes to the thread and the vote to the session', async () => {
    const r = await propose();
    sent(r.questionKey, 700);
    await routeInbound(gateway(), pollAnswer(700, '1', OWNER, '[poll answer] Which goal should I add?: 2. Something else entirely'));
    expect(votes()).toHaveLength(1);
    const [a] = readAdoptedGoals(state);
    expect(a).toMatchObject({ id: 'opening-book', title: 'Opening book', text: 'line one\nline two', measure: '55% vs level 5', proposalId: r.proposalId,
      vote: { pollId: 'p700', messageId: 700, userId: OWNER, optionId: 1 } });
    expect(acks()).toEqual([['Added goal Opening book; planning picks it up from the next pass', 'thread:5']]);
    expect(pendingInbox(db, 'thread:5').at(-1)!.text).toContain('[poll answer]');
  });

  it('a non-owner vote, a vote on another question, a free-text reply and a None vote adopt nothing', async () => {
    const r = await propose();
    sent(r.questionKey, 700);
    await routeInbound(gateway(), pollAnswer(700, '0', '99'));
    expect(votes()).toEqual([]);
    db.exec("INSERT INTO outbox (dedup_key, kind, text, created_at, attempts, options_json) VALUES ('question:x:1', 'question', 'Pages or Netlify?', ?, 0, '[\"Pages\",\"Netlify\"]')", T0.toISOString());
    sent('question:x:1', 701);
    await routeInbound(gateway(), pollAnswer(701, '0'));
    await routeInbound(gateway(), { content: 'take 1. Faster openings', meta: { chat_id: '1', message_id: '702', reply_to_message_id: '700', user_id: OWNER } });
    expect(votes()).toEqual([]);
    expect(readAdoptedGoals(state)).toEqual([]);
    await routeInbound(gateway(), pollAnswer(700, '2'));
    expect(readAdoptedGoals(state)).toEqual([]);
    expect(readGoalsState(state).proposals![r.proposalId]!.closed).toMatchObject({ reason: 'none' });
    expect(acks()).toEqual([['Tell me in your own words what you want', 'thread:5']]);
  });

  it('a vote on an expired proposal is ignored with "That poll is closed"', async () => {
    const r = await propose();
    sent(r.questionKey, 700);
    const g = { ...gateway(), now: () => later(24 * 7 + 1) };
    await routeInbound(g, pollAnswer(700, '0'));
    expect(readAdoptedGoals(state)).toEqual([]);
    expect(readGoalsState(state).proposals![r.proposalId]!.closed).toMatchObject({ reason: 'expired' });
    expect(pending(db, {}, () => later(24 * 8)).filter((i) => i.kind === 'goal-ack').map((i) => i.text)).toEqual(['That poll is closed']);
  });
});

describe('adoptGoal', () => {
  it('needs a vote row, on this proposal\'s question; is idempotent; a later vote replaces the record until it is exported', async () => {
    const r = await propose();
    const other = await propose([draft('Other a'), draft('Other b')]);
    sent(r.questionKey, 700);
    sent(other.questionKey, 800);
    await expect(adoptGoal({ db, state, now: T0 }, 99)).rejects.toThrow(/No owner vote 99/);
    const onOther = vote(800, 0);
    await expect(adoptGoal({ db, state, now: T0 }, onOther, r.proposalId)).rejects.toThrow(new RegExp(`answered proposal ${other.proposalId}, not ${r.proposalId}`));
    const v1 = vote(700, 0);
    const a = await adoptGoal({ db, state, now: T0 }, `vote:${v1}`);
    expect(a).toMatchObject({ outcome: 'adopted', goal: { id: 'faster-openings' } });
    const file = readFileSync(adoptedGoalsPath(state), 'utf8');
    expect((await adoptGoal({ db, state, now: later(1) }, v1)).outcome).toBe('unchanged');
    expect(readFileSync(adoptedGoalsPath(state), 'utf8')).toBe(file);
    // The owner changes the answer: the record is replaced, and the earlier vote cannot bring it back.
    const v2 = vote(700, 1);
    expect(await adoptGoal({ db, state, now: T0 }, v2)).toMatchObject({ outcome: 'adopted', goal: { id: 'opening-book' }, replacedRecord: { id: 'faster-openings' } });
    expect((await adoptGoal({ db, state, now: T0 }, v1)).outcome).toBe('unchanged');
    expect(readAdoptedGoals(state).map((x) => x.id)).toEqual(['opening-book']);
    // After export a new vote on the same poll changes nothing.
    expect(await markAdoptedExported(state, ['opening-book', 'nope'], later(2))).toEqual({ marked: ['opening-book'], unknown: ['nope'] });
    expect((await adoptGoal({ db, state, now: T0 }, vote(700, 0))).outcome).toBe('closed');
    expect(readAdoptedGoals(state)).toMatchObject([{ id: 'opening-book', exportedAt: later(2).toISOString() }]);
  });

  it('a vote row on a question that is no goal poll adopts nothing', async () => {
    db.exec("INSERT INTO outbox (dedup_key, kind, text, created_at, attempts) VALUES ('question:x:1', 'question', 'Q?', ?, 0)", T0.toISOString());
    sent('question:x:1', 701);
    await expect(adoptGoal({ db, state, now: T0 }, vote(701, 0))).rejects.toThrow(/not on a goal poll/);
    expect(readAdoptedGoals(state)).toEqual([]);
  });
});

describe('the goals view with adopted goals', () => {
  const rec = (id: string, title: string, o: Partial<AdoptedGoal> = {}): AdoptedGoal => ({
    id, title, text: 'a\nb', measure: 'm', proposalId: 'p1', vote: { id: 1, pollId: 'p', messageId: 1, userId: OWNER, optionId: 0, at: T0.toISOString() }, adoptedAt: T0.toISOString(), ...o,
  });

  it('merges adopted goals after the file\'s (source adopted), hides a replaced goal, and the file wins by id', async () => {
    await writeAdoptedGoals(state, [rec('opening-book', 'Opening book'), rec('elo-gain', 'Elo gain'), rec('fast-search-v2', 'Fast search v2', { replaces: 'faster-search' }), rec('old', 'Old', { exportedAt: T0.toISOString() })]);
    const v = view();
    expect(v.goals.map((g) => [g.id, g.source, g.status, g.fileStatus])).toEqual([
      ['elo-gain', 'file', 'open', 'open'], ['opening-book', 'adopted', 'open', 'open'], ['fast-search-v2', 'adopted', 'open', 'open']]);
    expect(v.goals[1]).toMatchObject({ measure: 'm', body: 'a\nb\nMeasure: m' });
    // Without a goals file the adopted goals still make a view.
    expect(view(null)).toMatchObject({ present: true, counts: { open: 3 } });
    // A replacement with the replaced goal's own id shows the adopted text until it is exported.
    await writeAdoptedGoals(state, [rec('elo-gain', 'Elo gain', { replaces: 'elo-gain', text: 'new\ntext' })]);
    expect(view().goals.map((g) => [g.id, g.source])).toEqual([['faster-search', 'file'], ['elo-gain', 'adopted']]);
  });

  it('goals set marks apply to adopted goals (fileStatus open)', async () => {
    await writeAdoptedGoals(state, [rec('opening-book', 'Opening book')]);
    const s = readGoalsState(state);
    s.marks['opening-book'] = { status: 'done', fileStatus: 'open', at: T0.toISOString(), reason: 'met' };
    await writeGoalsState(state, s);
    expect(view().goals.find((g) => g.id === 'opening-book')).toMatchObject({ status: 'done', fileStatus: 'open', source: 'adopted' });
  });

  it('an adoption changes the hash, so the exhausted record lifts', async () => {
    const before = view();
    const s = readGoalsState(state);
    s.exhausted = { hash: before.hash!, at: T0.toISOString(), reason: 'nothing left', goals: ['elo-gain', 'faster-search'] };
    await writeGoalsState(state, s);
    expect(view().exhausted).not.toBeNull();
    const r = await propose();
    sent(r.questionKey, 700);
    expect((await adoptGoal({ db, state, now: T0 }, vote(700, 0))).outcome).toBe('adopted');
    const after = view();
    expect(after.hash).not.toBe(before.hash);
    expect(after.exhausted).toBeNull();
    expect(after.exhaustedGoals).toEqual([]);
  });
});
