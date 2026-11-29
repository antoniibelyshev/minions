// task-68.5 (docs/design/unattended-delivery.md decision 7, phase 4): held notifications and the owner digest.
// Local time in an IANA zone (DST, a missed day), the per-kind default holds, the hold-back, the digest wake in
// the routine pass with catch-up, and the deterministic composition with numbered polls. Fake clock throughout.
import { describe, expect, it } from 'vitest';
import { MinionsConfigSchema } from '../../src/config/schema.js';
import { writeHolds } from '../../src/runtime/dispatch-state.js';
import { LAST_OWNER_MESSAGE_META, USAGE_META_PREFIX } from '../../src/runtime/coordinator-usage.js';
import {
  composeDigest, DEFAULT_HOLDS, digestInput, digestStatus, fitPoll, holdFor, holdUntil, lastDigestSlot, nextDigestAt, parsePoll, prepareDigest, questionPoll, reholdExpired,
  MAX_DIGEST_WAKES_PER_SLOT, type DigestInput,
} from '../../src/runtime/digest.js';
import { ack, enqueue, isHeld, MAX_TEXT_LENGTH, NOTIFICATION_KINDS, pending, type OutboxItem } from '../../src/runtime/outbox.js';
import { choiceOfVote } from '../../src/runtime/goal-blocks.js';
import { COMPUTE_OPTIONS } from '../../src/runtime/goals.js';
import { spendReport } from '../../src/runtime/spend.js';
import { routineSettings, runRoutinePass, WAKE_EVENT, type CoordinatorView, type RoutinePassDeps, type RoutineSettings } from '../../src/runtime/routine.js';
import { localDayStart, localStamp, zonedParts, zonedTimeToUtc } from '../../src/runtime/zoned-time.js';
import { makeUnitEnv } from './fixtures.js';
import { recordOwnerMessageViaStop } from './transcript-shapes.js';

const BERLIN: RoutineSettings = routineSettings({ routine: { enabled: true } });
const at = (iso: string) => new Date(iso);

describe('zoned time (Intl, no dependency)', () => {
  it('maps Berlin wall-clock times to instants across both DST changes of 2026', () => {
    // Summer (CEST, UTC+2), winter (CET, UTC+1); DST ends Sun 25 Oct 2026 and starts Sun 29 Mar 2026.
    expect(zonedTimeToUtc(2026, 10, 24, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-10-24T06:00:00.000Z');
    expect(zonedTimeToUtc(2026, 10, 25, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-10-25T07:00:00.000Z');
    expect(zonedTimeToUtc(2026, 3, 28, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-03-28T07:00:00.000Z');
    expect(zonedTimeToUtc(2026, 3, 29, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-03-29T06:00:00.000Z');
    // A time inside the spring-forward gap lands after it (02:30 does not exist: 03:30 CEST).
    expect(localStamp(zonedTimeToUtc(2026, 3, 29, 2, 30, 'Europe/Berlin'), 'Europe/Berlin')).toBe('2026-03-29T03:30');
    // Day overflow is normalised; other zones work too.
    expect(zonedTimeToUtc(2026, 12, 32, 8, 0, 'America/New_York').toISOString()).toBe('2027-01-01T13:00:00.000Z');
  });

  it('local parts and the local day start (the routine\'s "today")', () => {
    expect(zonedParts(at('2026-10-26T23:30:00Z'), 'Europe/Berlin')).toMatchObject({ year: 2026, month: 10, day: 27, hour: 0, minute: 30 });
    expect(localDayStart(at('2026-10-26T23:30:00Z'), 'Europe/Berlin')).toBe('2026-10-26T23:00:00.000Z');
    expect(localDayStart(at('2026-07-01T12:00:00Z'), 'Europe/Berlin')).toBe('2026-06-30T22:00:00.000Z');
    expect(localDayStart(at('2026-10-26T23:30:00Z'), 'UTC')).toBe('2026-10-26T00:00:00.000Z');
  });

  it('config: digestAt must be HH:MM, timezone an IANA zone', () => {
    const base = MinionsConfigSchema.shape.routine;
    expect(base.safeParse({ digestAt: ['08:00', '18:30'], timezone: 'Europe/Berlin' }).success).toBe(true);
    expect(base.safeParse({ digestAt: ['8:00'] }).success).toBe(false);
    expect(base.safeParse({ digestAt: ['24:00'] }).success).toBe(false);
    expect(base.safeParse({ digestAt: [] }).success).toBe(false);
    expect(base.safeParse({ timezone: 'Mars/Olympus' }).success).toBe(false);
  });
});

describe('digest times', () => {
  it('the last time at or before now and the next one, in the local zone across DST', () => {
    expect(lastDigestSlot(at('2026-10-27T07:00:00Z'), BERLIN)).toEqual({ at: '2026-10-27T07:00:00.000Z', local: '2026-10-27T08:00', key: 'digest:2026-10-27T08:00' });
    expect(lastDigestSlot(at('2026-10-27T06:59:00Z'), BERLIN).local).toBe('2026-10-26T08:00');
    expect(nextDigestAt(at('2026-10-27T06:59:00Z'), BERLIN)).toBe('2026-10-27T07:00:00.000Z');
    expect(nextDigestAt(at('2026-10-27T07:00:00Z'), BERLIN)).toBe('2026-10-28T07:00:00.000Z');
    // Saturday 24 Oct (CEST) -> Sunday 25 Oct (CET): the next 08:00 is 25 h later in UTC.
    expect(nextDigestAt(at('2026-10-24T06:30:00Z'), BERLIN)).toBe('2026-10-25T07:00:00.000Z');
    const two = { digestAt: ['08:00', '18:00'], timezone: 'Europe/Berlin' };
    expect(lastDigestSlot(at('2026-10-27T18:00:00Z'), two).local).toBe('2026-10-27T18:00');
    expect(nextDigestAt(at('2026-10-27T12:00:00Z'), two)).toBe('2026-10-27T17:00:00.000Z');
  });
});

describe('holds', () => {
  const now = at('2026-10-27T10:00:00Z');
  const next = '2026-10-28T07:00:00.000Z';
  const ctx = { settings: BERLIN, now, lastOwnerMessageAt: null };

  it('the per-kind default table: deliveries, features and questions wait; owner replies, approvals and blockers do not', () => {
    expect(Object.keys(DEFAULT_HOLDS).sort()).toEqual([...NOTIFICATION_KINDS].sort());
    const held = NOTIFICATION_KINDS.filter((k) => holdUntil(k, undefined, ctx) !== null);
    expect(held).toEqual(['delivered', 'feature', 'question']);
    expect(holdUntil('delivered', 'default', ctx)).toBe(next);
    for (const k of ['goal-ack', 'status', 'approval', 'blocker', 'other'] as const) expect(holdUntil(k, undefined, ctx)).toBeNull();
  });

  it('explicit holds win; defaults only while the routine is on and the owner is not in the chat', () => {
    expect(holdUntil('status', 'digest', ctx)).toBe(next);
    expect(holdUntil('question', 'none', ctx)).toBeNull();
    const off = { ...ctx, settings: { ...BERLIN, enabled: false } };
    expect(holdUntil('delivered', undefined, off)).toBeNull();
    expect(holdUntil('delivered', 'digest', off)).toBe(next); // explicit: still held until the next digest time
    expect(holdUntil('question', undefined, { ...ctx, lastOwnerMessageAt: '2026-10-27T09:45:00.000Z' })).toBeNull(); // 15 min ago
    expect(holdUntil('question', undefined, { ...ctx, lastOwnerMessageAt: '2026-10-27T09:00:00.000Z' })).toBe(next);
    expect(() => holdUntil('digest', 'digest', ctx)).toThrow(/cannot be held/);
    expect(() => holdUntil('question', 'later', ctx)).toThrow(/Unknown hold/);
  });

  it('a held item is not pending before its time; the hold-back keeps it for the digest while the routine is on', () => {
    const env = makeUnitEnv((c) => { c.routine = { enabled: true }; });
    const clock = () => now;
    enqueue(env.db, { key: 'delivered:task-1:abc', kind: 'delivered', taskId: 'task-1', text: 'Delivered task-1', holdUntil: holdFor(env.db, env.config, 'delivered', undefined, now) }, clock);
    enqueue(env.db, { key: 'blocker:task-2:1', kind: 'blocker', taskId: 'task-2', text: 'task-2 is blocked', holdUntil: holdFor(env.db, env.config, 'blocker', undefined, now) }, clock);
    expect(pending(env.db, {}, clock).map((i) => i.key)).toEqual(['blocker:task-2:1']);
    const item = pending(env.db, { includeWaiting: true }, clock).find((i) => i.key === 'delivered:task-1:abc')!;
    expect(item).toMatchObject({ nextAttemptAt: next, attempts: 0 });
    expect(isHeld(item)).toBe(true);
    // The digest time comes but the digest did not go out yet: the hold-back moves it on to the next digest time.
    const later = at('2026-10-28T07:10:00Z');
    expect(reholdExpired(env.db, env.config, later)).toBe(1);
    expect(pending(env.db, {}, () => later).map((i) => i.key)).toEqual(['blocker:task-2:1']);
    expect(pending(env.db, { includeWaiting: true }, () => later).find((i) => i.key === 'delivered:task-1:abc')!.nextAttemptAt).toBe('2026-10-29T07:00:00.000Z');
  });

  it('turning the routine off releases held items at once (notify pending), not at the stored digest time', () => {
    const env = makeUnitEnv((c) => { c.routine = { enabled: true }; });
    const clock = () => now;
    enqueue(env.db, { key: 'delivered:task-1:abc', kind: 'delivered', taskId: 'task-1', text: 'Delivered task-1', holdUntil: holdFor(env.db, env.config, 'delivered', undefined, now) }, clock);
    enqueue(env.db, { key: 'status:x', kind: 'status', text: 'explicitly held', holdUntil: holdFor(env.db, env.config, 'status', 'digest', now) }, clock);
    enqueue(env.db, { key: 'digest:2026-10-27T08:00', kind: 'digest', text: 'a digest' }, clock);
    expect(pending(env.db, {}, clock).map((i) => i.key)).toEqual(['digest:2026-10-27T08:00']);
    // A failed send (attempts > 0) keeps its retry backoff: only holds are released.
    enqueue(env.db, { key: 'blocker:b', kind: 'blocker', text: 'b' }, clock);
    env.db.exec("UPDATE outbox SET attempts = 1, next_attempt_at = '2026-10-27T11:00:00.000Z' WHERE dedup_key = 'blocker:b'");
    const off = { ...env.config, routine: { enabled: false } };
    const soon = at('2026-10-27T10:01:00Z');
    expect(reholdExpired(env.db, off, soon)).toBe(2);
    expect(pending(env.db, {}, () => soon).map((i) => i.key).sort()).toEqual(['delivered:task-1:abc', 'digest:2026-10-27T08:00', 'status:x']);
    expect(digestStatus(env.db, off, soon).held).toBe(0);
    expect(reholdExpired(env.db, off, soon)).toBe(0);
  });

  it('the owner message time (Stop hook meta) turns default holds off', () => {
    const env = makeUnitEnv((c) => { c.routine = { enabled: true }; });
    env.db.setMeta(LAST_OWNER_MESSAGE_META, '2026-10-27T09:50:00.000Z');
    expect(holdFor(env.db, env.config, 'question', undefined, now)).toBeNull();
  });

  it('a real plugin owner message (source="plugin:telegram:telegram") counted by the Stop hook turns default holds off', () => {
    const env = makeUnitEnv((c) => { c.routine = { enabled: true }; });
    expect(holdFor(env.db, env.config, 'question', undefined, now)).not.toBeNull();
    expect(recordOwnerMessageViaStop(env.db, at('2026-10-27T09:50:00Z'))).toMatchObject({ recorded: true });
    expect(holdFor(env.db, env.config, 'question', undefined, now)).toBeNull();
  });
});

describe('digest due (with catch-up)', () => {
  const cfg = { routine: { enabled: true } };
  /** The runtime existed long before the slots under test (catch-up only applies then). */
  const existed = (env: ReturnType<typeof makeUnitEnv>) => env.db.addEvent('started', null, {}, '2026-10-01T00:00:00.000Z');

  it('due at its time, not before; once delivered it is done until the next time', () => {
    const env = makeUnitEnv((c) => { c.routine = { enabled: true }; });
    // 07:50 Berlin: the last time is yesterday's 08:00 (never sent: due as a catch-up).
    const before = digestStatus(env.db, cfg, at('2026-10-27T06:50:00Z'));
    expect(before.slot.local).toBe('2026-10-26T08:00');
    ack(env.db, (() => { enqueue(env.db, { key: before.slot.key, kind: 'digest', text: 'old digest' }); return before.slot.key; })());
    expect(digestStatus(env.db, cfg, at('2026-10-27T06:50:00Z')).due).toBeNull();
    const s = digestStatus(env.db, cfg, at('2026-10-27T07:05:00Z'));
    expect(s).toMatchObject({ slot: { local: '2026-10-27T08:00' }, missed: false, deliveredAt: null });
    expect(s.due).toMatch(/^digest 2026-10-27T08:00 \(Europe\/Berlin\) due$/);
    expect(digestStatus(env.db, { routine: { enabled: false } }, at('2026-10-27T07:05:00Z')).due).toBeNull();
  });

  it('a missed time (host asleep) is caught up at the first pass after it; a missed day sends one digest, not two', () => {
    const env = makeUnitEnv();
    existed(env);
    // Asleep from Sunday evening to Tuesday 14:00 Berlin: only Tuesday 08:00 counts.
    const s = digestStatus(env.db, cfg, at('2026-10-27T13:00:00Z'));
    expect(s.slot.local).toBe('2026-10-27T08:00');
    expect(s.missed).toBe(true);
    expect(s.due).toMatch(/missed at its time: caught up 360 min late/);
  });

  it('a fresh project does not catch up a time from before it existed', () => {
    const env = makeUnitEnv();
    env.db.addEvent('started', null, {}, '2026-10-27T12:00:00.000Z');
    expect(digestStatus(env.db, cfg, at('2026-10-27T13:00:00Z')).due).toBeNull();
    expect(digestStatus(env.db, cfg, at('2026-10-28T07:05:00Z')).due).toMatch(/^digest 2026-10-28T08:00/);
  });

  it('a digest wake counts: no second wake for the same time until the retry, at most two', () => {
    const env = makeUnitEnv();
    existed(env);
    env.db.addEvent(WAKE_EVENT, null, { digest: true }, '2026-10-27T07:01:00.000Z');
    expect(digestStatus(env.db, cfg, at('2026-10-27T07:30:00Z')).due).toBeNull();
    expect(digestStatus(env.db, cfg, at('2026-10-27T08:05:00Z')).due).toMatch(/retry/);
    env.db.addEvent(WAKE_EVENT, null, { digest: true }, '2026-10-27T08:05:00.000Z');
    expect(MAX_DIGEST_WAKES_PER_SLOT).toBe(2);
    expect(digestStatus(env.db, cfg, at('2026-10-27T12:00:00Z')).due).toBeNull();
    // A wake for runnable work is not a digest wake.
    const env2 = makeUnitEnv();
    env2.db.addEvent(WAKE_EVENT, null, { digest: false }, '2026-10-27T07:01:00.000Z');
    expect(digestStatus(env2.db, cfg, at('2026-10-27T07:30:00Z')).due).not.toBeNull();
  });
});

describe('the digest wake in the routine pass (fake clock)', () => {
  function passEnv(over: Partial<RoutinePassDeps> = {}) {
    const env = makeUnitEnv((c) => { c.routine = { enabled: true }; });
    let now = at('2026-10-26T15:00:00Z');
    const wakes: string[] = [];
    const coordinator: CoordinatorView = { running: true, lockAcquiredAt: '2026-10-20T00:00:00.000Z', exit: null };
    env.db.addEvent('started', null, {}, '2026-10-01T00:00:00.000Z');
    // Yesterday's digest was sent: the pass starts from a clean state.
    enqueue(env.db, { key: 'digest:2026-10-26T08:00', kind: 'digest', text: 'x' }); ack(env.db, 'digest:2026-10-26T08:00');
    const deps: RoutinePassDeps = {
      db: env.db, config: env.config, now: () => now, pid: 1, procStart: () => 's', lockAlive: () => false,
      coordinator: async () => coordinator, activeLeases: async () => [],
      budgetExhausted: () => false,
      holdBack: (n) => reholdExpired(env.db, env.config, n),
      planSession: async () => { wakes.push(now.toISOString()); return 'queued'; },
      ...over,
    };
    return { env, deps, wakes, setNow: (d: string) => { now = at(d); } };
  }

  it('the router running: a due digest never restarts it (its coordinator wait sends it), before or after 08:00', async () => {
    const t = passEnv({ budgetExhausted: () => true });
    t.setNow('2026-10-27T06:45:00Z'); // 07:45 Berlin
    expect((await runRoutinePass(t.deps, { trigger: 'clock' })).decision).toMatchObject({ action: 'none' });
    t.setNow('2026-10-27T07:00:00Z');
    const r = await runRoutinePass(t.deps, { trigger: 'clock' });
    expect(r.decision).toMatchObject({ action: 'none', why: 'nothing needs a model' });
    expect(r.reasons).toEqual([]);
    expect(t.wakes).toEqual([]);
  });

  it('a held decision goes to its task session: no wake, even at 100% budget', async () => {
    const t = passEnv({ budgetExhausted: () => true });
    writeHolds(t.env.db, { 'task-1': { taskId: 'task-1', kind: 'blocked', message: 'stuck', leaseId: null, at: '2026-10-26T00:00:00.000Z', status: 'blocked' } });
    t.setNow('2026-10-27T05:00:00Z');
    expect((await runRoutinePass(t.deps, { trigger: 'clock' })).decision).toMatchObject({ action: 'none', why: 'nothing needs a model' });
    expect(t.wakes).toEqual([]);
  });

  it('the pass runs the hold-back and records it', async () => {
    const t = passEnv();
    enqueue(t.env.db, { key: 'question:task-3:1', kind: 'question', text: 'Which?', holdUntil: '2026-10-26T16:00:00.000Z' });
    t.setNow('2026-10-26T16:30:00Z');
    const r = await runRoutinePass(t.deps, { trigger: 'manual', force: true });
    expect(r.reheld).toBe(1);
    expect((t.env.db.lastEventOfKind('routine')!.data as { reheld: number }).reheld).toBe(1);
  });

  it('routine off: the next pass (even a skipped clock pass) releases held items', async () => {
    const off = { ...passEnv().env.config, routine: { enabled: false } };
    const t = passEnv();
    t.deps.config = off;
    t.deps.holdBack = (n) => reholdExpired(t.env.db, off, n);
    enqueue(t.env.db, { key: 'question:task-3:1', kind: 'question', text: 'Which?', holdUntil: '2026-10-27T07:00:00.000Z' });
    t.setNow('2026-10-26T16:30:00Z');
    expect(pending(t.env.db, {}, () => at('2026-10-26T16:30:00Z')).map((i) => i.key)).toEqual([]);
    expect(await runRoutinePass(t.deps, { trigger: 'clock' })).toMatchObject({ ran: false, skipped: 'disabled', reheld: 1 });
    expect(pending(t.env.db, {}, () => at('2026-10-26T16:30:00Z')).map((i) => i.key)).toEqual(['question:task-3:1']);
  });
});

const item = (over: Partial<OutboxItem> & { key: string; kind: OutboxItem['kind'] }): OutboxItem => ({
  taskId: null, text: 'text', createdAt: '2026-10-26T10:00:00.000Z', attempts: 0, lastError: null, nextAttemptAt: '2026-10-27T07:00:00.000Z', deliveredAt: null, deliveredVia: null, session: null, answeredAt: null, ...over,
});

function input(over: Partial<DigestInput> = {}): DigestInput {
  return {
    now: at('2026-10-27T07:00:00Z'), timezone: 'Europe/Berlin', key: 'digest:2026-10-27T08:00', since: '2026-10-26T07:00:00.000Z',
    items: [
      item({ key: 'question:task-6:1', kind: 'question', taskId: 'task-6', createdAt: '2026-10-26T12:00:00.000Z', text: 'Which database for task-6?\n1. Postgres (recommended)\n2. SQLite\n3. Other' }),
      item({ key: 'delivered:task-4:abc', kind: 'delivered', taskId: 'task-4', createdAt: '2026-10-26T11:00:00.000Z', text: 'Delivered task-4 Login form:\nhttps://github.com/o/r/pull/4' }),
      item({ key: 'question:task-9:1', kind: 'question', taskId: null, createdAt: '2026-10-26T13:00:00.000Z', text: 'Should I start the docs epic now?' }),
      item({ key: 'blocker:task-7:2', kind: 'blocker', taskId: 'task-7', createdAt: '2026-10-26T09:00:00.000Z', text: 'task-7 is blocked: CI red three times', nextAttemptAt: null }),
    ],
    tasks: [
      { id: 'task-10', title: 'Search', status: 'ready', priority: 'low' },
      { id: 'task-4', title: 'Login form', status: 'delivered', priority: null },
      { id: 'task-5', title: 'Settings page', status: 'delivered', priority: null },
      { id: 'task-6', title: 'Storage', status: 'awaiting-human', priority: 'high' },
      { id: 'task-7', title: 'Flaky CI', status: 'blocked', priority: null },
      { id: 'task-8', title: 'Export', status: 'ready', priority: 'high' },
    ],
    merged: [{ taskId: 'task-3', at: '2026-10-26T20:00:00.000Z' }],
    approvals: [{ taskId: 'task-5', head: 'a'.repeat(40) }],
    spend: { window: 'last-digest', tokens: 1_234_567, budget: { percent: 45, text: '5M tokens', exhausted: false }, wakes: 2, wakeTokens: 310_000 },
    runnable: [],
    ...over,
  };
}

describe('composeDigest (deterministic)', () => {
  it('composes the sections in a fixed order with numbered polls, and returns the keys it covers', () => {
    const d = composeDigest(input());
    expect(d.text).toBe([
      'Digest Tue 27 Oct 08:00 (Europe/Berlin)',
      '',
      'Waiting for you:',
      `- task-5 Settings page: merge approval, on the host: minions work approve task-5 --head ${'a'.repeat(40)}`,
      '- task-6 Storage: needs your answer (Q1)',
      '',
      'Blockers:',
      '- task-7 Flaky CI (blocked)',
      '- task-7 is blocked: CI red three times',
      '',
      'Merged:',
      '- task-3',
      '',
      'Delivered, waiting for a merge:',
      '- task-5 Settings page',
      '',
      'Updates:',
      '- Delivered task-4 Login form: https://github.com/o/r/pull/4',
      '',
      'Spend since last digest:',
      '- 1.2M tokens; coordinator wakes 2 (310k tokens)',
      '- budget 45% of "5M tokens"',
      '',
      'Next up:',
      '- task-8 Export',
      '- task-10 Search',
      '',
      'Questions:',
      'Q1 (task-6) Which database for task-6?',
      '  1. Postgres (recommended)',
      '  2. SQLite',
      '  3. Other',
      'Q2 Should I start the docs epic now?',
      '  reply `Q2 <answer>`',
      '',
      'Answer by number, e.g. `Q1 1`; for Other: `Q1 <n> <your answer>`.',
      '',
      'ref: #digest',
    ].join('\n'));
    expect(d.keys).toEqual(['digest:2026-10-27T08:00', 'blocker:task-7:2', 'delivered:task-4:abc', 'question:task-6:1', 'question:task-9:1']);
    expect(d.left).toEqual([]);
    expect(d.omitted).toBe(0);
    expect(d.questions.map((q) => [q.n, q.key, q.options])).toEqual([[1, 'question:task-6:1', ['Postgres (recommended)', 'SQLite', 'Other']], [2, 'question:task-9:1', []]]);
  });

  it('the same state in another order gives the same text', () => {
    const a = composeDigest(input());
    const i = input();
    const b = composeDigest({ ...i, items: [...i.items].reverse(), tasks: [...i.tasks!].reverse(), merged: [...i.merged, ...i.merged] });
    expect(b.text).toBe(a.text);
    expect(b.keys).toEqual(a.keys);
  });

  it('runnable stages are "next up" when there are any; an empty state still says something', () => {
    expect(composeDigest(input({ runnable: [{ taskId: 'task-8', role: 'engineer' }] })).text).toContain('Next up:\n- task-8 Export (engineer)\n');
    const empty = composeDigest(input({ items: [], tasks: [], merged: [], approvals: [], spend: null }));
    expect(empty.text).toBe('Digest Tue 27 Oct 08:00 (Europe/Berlin)\n\nNothing new.\n\nref: #digest');
    expect(empty.keys).toEqual(['digest:2026-10-27T08:00']);
    const used = composeDigest(input({ spend: { window: 'day', tokens: 5_000_000, budget: { percent: 100, text: '5M tokens', exhausted: true }, wakes: 1, wakeTokens: 0 } }));
    expect(used.text).toContain('budget 100% of "5M tokens": used up, new starts are refused until you raise it');
  });

  it("shows the USD estimate with a dollar sign", () => {
    const d = composeDigest(input({ spend: { window: "last-digest", tokens: 1_000_000, usd: 1.5, budget: null, wakes: 1, wakeTokens: 0 } }));
    expect(d.text).toContain("(~$1.50 est.)");
  });

  it('stays under the Telegram limit: whole items are left for the next digest, never cut, and not acked', () => {
    const many = Array.from({ length: 40 }, (_, n) => item({ key: `feature:f${n}:x`, kind: 'feature', createdAt: `2026-10-26T10:${String(n).padStart(2, '0')}:00.000Z`, text: `Feature ${n} ${'x'.repeat(150)}` }));
    const d = composeDigest(input({ items: [...input().items, ...many] }));
    expect(d.text.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
    expect(d.left.length).toBeGreaterThan(0);
    for (const k of d.left) expect(d.keys).not.toContain(k);
    expect(d.omitted).toBeGreaterThanOrEqual(d.left.length); // state lines left out (spend, next up) count too
    expect(d.text).toContain(`\n\n${d.omitted} more item(s): send /status\n`);
    expect(d.keys.length + d.left.length).toBe(1 + 4 + 40);
    // The actionable lines and the questions are kept ahead of the features.
    expect(d.text).toContain('minions work approve task-5');
    expect(d.text).toContain('- task-7 Flaky CI (blocked)');
    expect(d.keys).toEqual(expect.arrayContaining(['blocker:task-7:2', 'question:task-6:1', 'question:task-9:1']));
  });

  it('never over MAX_TEXT_LENGTH and never drops an approval or a blocker silently (no questions, many state lines)', () => {
    const features = Array.from({ length: 200 }, (_, n) => item({ key: `feature:f${n}:x`, kind: 'feature', createdAt: `2026-10-26T${String(10 + Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}:00.000Z`, text: `Feature ${n} ${'y'.repeat(120)}` }));
    const blocked = Array.from({ length: 100 }, (_, n) => ({ id: `task-b${n}`, title: `Blocked thing ${n}`, status: 'blocked' as const, priority: null }));
    const approval = { taskId: 'task-5', head: 'c'.repeat(40), scope: 'merge' as const };
    const d = composeDigest(input({ items: features, tasks: [...input().tasks!, ...blocked], approvals: [approval] }));
    expect(d.text.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
    // The approval comes first and is always there; the blockers fill the room before any feature.
    expect(d.text).toContain(`minions work approve task-5 --head ${'c'.repeat(40)}`);
    expect(d.text.indexOf('Waiting for you:')).toBeLessThan(d.text.indexOf('Blockers:'));
    expect(d.text).not.toContain('Feature 0 ');
    // Every line left out (state lines too) is counted in the closing line.
    const shownBlocked = blocked.filter((b) => d.text.includes(`- ${b.id} ${b.title} (blocked)`)).length;
    expect(shownBlocked).toBeGreaterThan(0);
    expect(shownBlocked).toBeLessThan(100);
    expect(d.left.length).toBe(200);
    expect(d.omitted).toBeGreaterThan(200 + (100 - shownBlocked) - 1);
    expect(d.text).toMatch(new RegExp(`\n\n${d.omitted} more item\\(s\\): send /status\n\nref: #digest$`));
    // Questions too: still within the cap with the poll footer.
    const qs = Array.from({ length: 60 }, (_, n) => item({ key: `question:q${n}:1`, kind: 'question', createdAt: `2026-10-26T12:${String(n).padStart(2, '0')}:00.000Z`, text: `Question ${n} ${'z'.repeat(100)}?\n1. Yes\n2. No` }));
    const q = composeDigest(input({ items: [...features, ...qs], tasks: [...input().tasks!, ...blocked], approvals: [approval] }));
    expect(q.text.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
    expect(q.text).toContain('minions work approve task-5');
    for (const len of [3990, 3999, 4000, 4001]) {
      // Lengths around the cap: a single long line per feature, many features.
      const pad = Array.from({ length: 30 }, (_, n) => item({ key: `feature:p${n}:x`, kind: 'feature', text: `P${n} ${'w'.repeat(len % 397)}` }));
      expect(composeDigest(input({ items: pad })).text.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
    }
  });

  it('approvals that alone exceed the limit: as many as fit, the rest counted', () => {
    const approvals = Array.from({ length: 80 }, (_, n) => ({ taskId: `task-a${n}`, head: 'd'.repeat(40), scope: 'publish' as const }));
    const d = composeDigest(input({ items: [], approvals, merged: [], spend: null }));
    expect(d.text.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
    const shown = approvals.filter((a) => d.text.includes(`minions work approve ${a.taskId} `)).length;
    expect(shown).toBeGreaterThan(10);
    expect(d.text).toContain(`${d.omitted} more item(s): send /status`);
    expect(d.omitted).toBeGreaterThanOrEqual(80 - shown);
  });

  it('a question with structured options (--option) renders them numbered, then Other', () => {
    const d = composeDigest(input({ items: [item({ key: 'question:task-2:1', kind: 'question', taskId: 'task-2', text: 'Which schema?', options: ['Postgres', 'SQLite'] })], tasks: [], approvals: [], merged: [], spend: null }));
    expect(d.questions.map((q) => [q.question, q.options])).toEqual([['Which schema?', ['Postgres', 'SQLite', 'Other']]]);
    expect(d.text).toContain(['Questions:', 'Q1 (task-2) Which schema?', '  1. Postgres', '  2. SQLite', '  3. Other'].join('\n'));
    expect(d.text).not.toContain('<answer>');
  });

  it('a multi-choice question (--multiple) gets "(several allowed)" after its question line; the layout is otherwise unchanged', () => {
    const base = { kind: 'question' as const, taskId: 'task-2', text: 'Which audits?', options: ['Docs', 'Tests'] };
    const single = composeDigest(input({ items: [item({ key: 'question:task-2:1', ...base })], tasks: [], approvals: [], merged: [], spend: null }));
    const multi = composeDigest(input({ items: [item({ key: 'question:task-2:1', ...base, multiple: true })], tasks: [], approvals: [], merged: [], spend: null }));
    expect(multi.text).toContain(['Questions:', 'Q1 (task-2) Which audits? (several allowed)', '  1. Docs', '  2. Tests', '  3. Other'].join('\n'));
    expect(multi.text.replace(' (several allowed)', '')).toBe(single.text);
    expect(multi.questions[0]).toMatchObject({ options: ['Docs', 'Tests', 'Other'], multiple: true });
    expect(single.questions[0]!.multiple).toBeUndefined();
    const polled = composeDigest(input({ polls: true, items: [item({ key: 'question:task-2:1', ...base, multiple: true })], tasks: [], approvals: [], merged: [], spend: null }));
    expect(polled.text).toContain('Q1 (task-2) Which audits? (several allowed) (answer in the poll below)');
    expect(questionPoll({ key: 'question:x:1', text: 'Pick', options: ['A', 'B'], multiple: true })).toEqual({ question: 'Pick', options: ['A', 'B', 'Other'], multiple: true });
  });

  it('the compute poll renders its three choices, numbered as choiceOfVote reads them', () => {
    const options = Object.values(COMPUTE_OPTIONS);
    const text = 'Goal Speed: the next step is Benchmark, about 3 h of machine time. Run it?';
    const d = composeDigest(input({ items: [item({ key: 'compute:g1:abc.12345678', kind: 'question', text, options })], tasks: [], approvals: [], merged: [], spend: null }));
    expect(d.questions[0]!.options).toEqual(['Run now', 'Schedule overnight', 'Skip']);
    expect(d.text).toContain([`Q1 ${text}`, '  1. Run now', '  2. Schedule overnight', '  3. Skip'].join('\n'));
    expect(d.text).not.toContain('4. Other');
    expect([1, 2, 3].map((k) => choiceOfVote(`Q1 ${k}`))).toEqual(['run-now', 'overnight', 'skip']);
  });

  it('with polls (the gateway): each question with options is one pointer line, no numbered options, no answer footer', () => {
    const d = composeDigest(input({ polls: true, items: [
      item({ key: 'question:task-2:1', kind: 'question', taskId: 'task-2', text: 'Which schema?', options: ['Postgres', 'SQLite'] }),
      item({ key: 'question:task-6:1', kind: 'question', taskId: 'task-6', createdAt: '2026-10-26T12:00:00.000Z', text: 'Which database?\n1. Postgres\n2. SQLite' }),
      item({ key: 'question:task-9:1', kind: 'question', createdAt: '2026-10-26T13:00:00.000Z', text: 'Name for the docs site?' }),
    ], tasks: [], approvals: [], merged: [], spend: null }));
    expect(d.text).toContain(['Questions:', 'Q1 (task-2) Which schema? (answer in the poll below)', 'Q2 (task-6) Which database? (answer in the poll below)', 'Q3 Name for the docs site?', '  reply `Q3 <answer>`'].join('\n'));
    expect(d.text).not.toMatch(/Answer by number|^ {2}\d\. /m);
    // The gateway sends the polls from `questions`; the `Q<n>` numbers stay for an owner who types.
    expect(d.questions.map((q) => [q.n, q.key, q.options])).toEqual([[1, 'question:task-2:1', ['Postgres', 'SQLite', 'Other']], [2, 'question:task-6:1', ['Postgres', 'SQLite', 'Other']], [3, 'question:task-9:1', []]]);
    expect(d.keys).toEqual(['digest:2026-10-27T08:00', 'question:task-2:1', 'question:task-6:1', 'question:task-9:1']);
  });

  it('fitPoll: Telegram limits (question 300, option 100, 2-10 options with Other kept last); fewer than 2 is no poll', () => {
    const many = [...Array.from({ length: 12 }, (_, k) => `option ${k + 1} ${'x'.repeat(150)}`), 'Other'];
    const p = fitPoll({ question: 'q'.repeat(700), options: many })!;
    expect(p.question).toHaveLength(300);
    expect(p.options).toHaveLength(10);
    expect(p.options.at(-1)).toBe('Other');
    expect(p.options.every((o) => o.length <= 100)).toBe(true);
    expect(fitPoll({ question: 'q', options: ['Other'] })).toBeNull();
    expect(questionPoll({ key: 'question:x:1', text: 'Free text?' })).toBeNull();
    expect(questionPoll({ key: 'question:x:1', text: 'Pick\n1. A\n2. B' })).toEqual({ question: 'Pick', options: ['A', 'B', 'Other'] });
    // The compute poll keeps its own three choices, no Other.
    expect(questionPoll({ key: 'compute:g:f', text: 'Run?', options: ['Run now', 'Schedule overnight', 'Skip'] })!.options).toEqual(['Run now', 'Schedule overnight', 'Skip']);
  });

  it('parsePoll: options from numbered or bulleted lines; "Other" always last, never twice', () => {
    expect(parsePoll('Pick one\n- A (recommended)\n- B')).toEqual({ question: 'Pick one', options: ['A (recommended)', 'B', 'Other'] });
    expect(parsePoll('Pick\n1) A\n2) other: say what')).toEqual({ question: 'Pick', options: ['A', 'Other'] });
    expect(parsePoll('Free text?')).toEqual({ question: 'Free text?', options: [] });
  });
});

describe('prepareDigest: stored under its key; acking the keys marks the time done', () => {
  it('compose -> ack -> not due; held items are covered and delivered; a later call composes an extra digest', () => {
    const env = makeUnitEnv((c) => { c.routine = { enabled: true }; });
    const t0 = at('2026-10-27T07:05:00Z');
    enqueue(env.db, { key: 'question:task-6:1', kind: 'question', taskId: 'task-6', text: 'Which?\n1. A (recommended)\n2. B', holdUntil: '2026-10-28T07:00:00.000Z' }, () => t0);
    env.db.addEvent('integrated', 'task-3', {}, '2026-10-27T01:00:00.000Z');
    env.db.upsertPublication({ task_id: 'task-5', branch: 'agent/task-5-five', head_sha: 'b'.repeat(40), mode: 'local', config_revision: 1 });
    env.db.setPublicationState('task-5', 'awaiting-approval');
    env.db.addEvent('auto-promote', 'task-11', {}, '2026-10-27T03:00:00.000Z'); // left over from the removed caps (task-130): ignored
    const tasks = [{ id: 'task-5', title: 'Five', status: 'delivered' as const, priority: null }];
    const d = prepareDigest(env.db, env.config, { tasks, runnable: [], spend: null }, t0);
    expect(d.key).toBe('digest:2026-10-27T08:00');
    expect(d.text).toContain('Merged:\n- task-3\n');
    expect(d.text).toContain(`minions work approve task-5 --head ${'b'.repeat(40)}`);
    expect(d.text).not.toMatch(/Auto-promoted|task-11/);
    expect(d.text).toContain('Q1 (task-6) Which?');
    expect(d.keys).toEqual(['digest:2026-10-27T08:00', 'question:task-6:1']);
    // Composing again before the send replaces the stored text (same key), it does not add a row.
    const again = prepareDigest(env.db, env.config, { tasks, runnable: [], spend: null }, t0);
    expect(again.text).toBe(d.text);
    expect(env.db.all('SELECT dedup_key FROM outbox WHERE kind = ?', 'digest')).toHaveLength(1);
    for (const k of d.keys) ack(env.db, k, 'telegram', () => t0);
    const st = digestStatus(env.db, env.config, t0);
    expect(st.deliveredAt).not.toBeNull();
    expect(st.due).toBeNull();
    expect(st.held).toBe(0);
    // An extra digest after the scheduled one (the owner asked): a new key, the old one untouched.
    const extra = prepareDigest(env.db, env.config, { tasks, runnable: [], spend: null }, at('2026-10-27T09:00:00Z'));
    expect(extra.key).toBe('digest:2026-10-27T10:00');
    expect(extra.text).not.toContain('task-3'); // merged before the previous digest
  });
});

describe('digest spend: one window since the previous digest (task-89)', () => {
  const sessionState = (id: string, firstAt: string, tokens: number, woken: boolean) => JSON.stringify({
    version: 1, sessionId: id, path: '', offset: 0, firstAt, lastAt: firstAt, role: 'coordinator', model: null,
    components: { input: tokens, cacheRead: 0, cacheWrite: 0, output: 0 }, turns: 1, contextSum: 0, maxContext: 0, ownerMessages: 0,
    recovered: false, woken, overhead: 0, overheadDone: true, recentIds: [],
  });
  const usage = (env: ReturnType<typeof makeUnitEnv>, tokens: number, at: string) =>
    env.db.addEvent('usage', null, { key: 'session:s1', scope: 'session', session: 's1', tokens, model: null, source: 'manual' }, at);
  const spend = (env: ReturnType<typeof makeUnitEnv>, now: Date) => spendReport({ db: env.db, config: env.config, billing: 'subscription', now });

  it('tokens, wakes and wake tokens all count from the previous digest, across UTC and local midnight', () => {
    const env = makeUnitEnv((c) => { c.routine = { enabled: true }; });
    // The previous digest (08:00 Berlin = 07:00Z) was delivered at 07:02Z on 26 Oct.
    const prevAt = at('2026-10-26T07:02:00Z');
    enqueue(env.db, { key: 'digest:2026-10-26T08:00', kind: 'digest', text: 'yesterday' }, () => prevAt);
    ack(env.db, 'digest:2026-10-26T08:00', 'telegram', () => prevAt);
    // Cumulative session figures: 1000 before the boundary, then +4000 (afternoon), +4000 (before UTC midnight), +1000 (after).
    usage(env, 1000, '2026-10-26T06:00:00.000Z');
    usage(env, 5000, '2026-10-26T12:00:00.000Z');
    usage(env, 9000, '2026-10-26T23:30:00.000Z');
    usage(env, 10_000, '2026-10-27T01:00:00.000Z');
    // Wakes: one before the boundary; one at 23:30 Berlin (26 Oct, before local midnight); one after UTC midnight.
    for (const t of ['2026-10-26T06:30:00.000Z', '2026-10-26T22:30:00.000Z', '2026-10-27T00:30:00.000Z']) env.db.addEvent(WAKE_EVENT, null, { digest: false }, t);
    env.db.setMeta(`${USAGE_META_PREFIX}a`, sessionState('a', '2026-10-26T06:30:00.000Z', 3000, true));
    env.db.setMeta(`${USAGE_META_PREFIX}b`, sessionState('b', '2026-10-26T22:30:00.000Z', 2000, true));
    env.db.setMeta(`${USAGE_META_PREFIX}c`, sessionState('c', '2026-10-27T00:30:00.000Z', 1500, true));

    const now = at('2026-10-27T07:05:00Z');
    const s = spend(env, now);
    expect(s.today.tokens).toBe(1000); // `minions status` keeps the UTC day
    const input = digestInput(env.db, env.config, { tasks: [], runnable: [], spend: s }, now);
    expect(input.since).toBe(prevAt.toISOString());
    expect(input.spend).toMatchObject({ window: 'last-digest', tokens: 9000, wakes: 2, wakeTokens: 3500 });
    const d = prepareDigest(env.db, env.config, { tasks: [], runnable: [], spend: s }, now);
    expect(d.text).toContain('Spend since last digest:\n- 9000 tokens; coordinator wakes 2 (3500 tokens)');
  });

  it('without a previous digest the window is the last 24h, for tokens and wakes alike', () => {
    const env = makeUnitEnv((c) => { c.routine = { enabled: true }; });
    usage(env, 1000, '2026-10-26T06:00:00.000Z'); // more than 24h before now
    usage(env, 3000, '2026-10-26T20:00:00.000Z');
    env.db.addEvent(WAKE_EVENT, null, {}, '2026-10-26T06:30:00.000Z');
    env.db.addEvent(WAKE_EVENT, null, {}, '2026-10-26T20:30:00.000Z');
    const now = at('2026-10-27T07:05:00Z');
    const d = prepareDigest(env.db, env.config, { tasks: [], runnable: [], spend: spend(env, now) }, now);
    expect(d.text).toContain('Spend, last 24h:\n- 2000 tokens; coordinator wakes 1 (0 tokens)');
  });
});
