// The unattended routine pass (task-68.2, docs/design/unattended-delivery.md phase 1): the pure wake decision, the
// pass with its lock, interval, events and its plan wake to the general session, and the wrapper clock. Everything
// runs with fakes: a fake clock, a fake restart spawn. No tmux, claude or network. No claude is ever restarted to wake
// it (task-152.3).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RoutineLock } from '../../src/runtime/db.js';
import { scheduleDetachedRestart, buildCoordinatorCommand, type DetachedSpawn } from '../../src/runtime/coordinator.js';
import { LAST_OWNER_MESSAGE_META } from '../../src/runtime/coordinator-usage.js';
import { TRANSCRIPT_META } from '../../src/runtime/context-reset.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { writeHolds } from '../../src/runtime/dispatch-state.js';
import {
  coordinatorIdleSince, decideWake, humanReview, humanRoutine, humanRoutineReport, PLAN_PROMPT, PLAN_WAKE_EVENT, REVIEW_PROMPT,
  REVIEW_WAKE_EVENT, reviewReason, reviewStatus,
  ROUTINE_EVENT, routineLast, routineSettings, runRoutinePass, startRoutineClock, WAKE_EVENT,
  type CoordinatorView, type RoutinePassDeps, type RoutineSettings, type WakeInputs, type WakeReason,
} from '../../src/runtime/routine.js';
import { pending } from '../../src/runtime/outbox.js';
import type { StallBlocker } from '../../src/backlog/ready.js';
import { makeUnitEnv, tmp } from './fixtures.js';
import { recordOwnerMessageViaStop } from './transcript-shapes.js';

const T0 = new Date('2026-10-27T12:00:00.000Z');
const ago = (min: number, from = T0) => new Date(from.getTime() - min * 60_000).toISOString();
const ON: RoutineSettings = { enabled: true, tickMinutes: 15, timezone: 'Europe/Berlin', planWhenIdle: true, maxPlanWakesPerDay: 4, minPlanGapMinutes: 120, overnight: '01:00-07:00', blockedRecheckHours: 24, reviewEveryDays: 7, reviewHour: 8 };
const running = (over: Partial<CoordinatorView> = {}): CoordinatorView => ({ running: true, lockAcquiredAt: ago(120), exit: null, ...over });
const down = (over: Partial<CoordinatorView> = {}): CoordinatorView => ({ running: false, lockAcquiredAt: null, exit: null, ...over });
const plan: WakeReason = { kind: 'plan', detail: 'the queue is empty and 1 goal(s) are open: plan the next tasks' };

const inputs = (over: Partial<WakeInputs> = {}): WakeInputs => ({
  now: T0, settings: ON, coordinator: running(), activeLeases: [], drain: null, startsPaused: false, budgetExhausted: false,
  reasons: [plan], idleSince: ago(20), lastOwnerMessageAt: ago(90), ...over,
});

describe('routine settings', () => {
  it('unset = off with the defaults; set fields win', () => {
    const plan = { planWhenIdle: false, maxPlanWakesPerDay: 4, minPlanGapMinutes: 120, overnight: '01:00-07:00', blockedRecheckHours: 24, reviewEveryDays: 7, reviewHour: 8 };
    expect(routineSettings({})).toEqual({ enabled: false, tickMinutes: 15, timezone: 'Europe/Berlin', ...plan });
    expect(routineSettings({ routine: { enabled: true, tickMinutes: 5 } })).toEqual({ enabled: true, tickMinutes: 5, timezone: 'Europe/Berlin', ...plan });
    expect(routineSettings({ routine: { timezone: 'America/New_York' } })).toMatchObject({ timezone: 'America/New_York' });
  });

  it('planWhenIdle: on by default in independent mode, off in supervised; an explicit value wins', () => {
    expect(routineSettings({ mode: 'independent', routine: { enabled: true } }).planWhenIdle).toBe(true);
    expect(routineSettings({ mode: 'supervised', routine: { enabled: true } }).planWhenIdle).toBe(false);
    expect(routineSettings({ mode: 'independent', routine: { planWhenIdle: false } }).planWhenIdle).toBe(false);
    expect(routineSettings({ mode: 'supervised', routine: { planWhenIdle: true, maxPlanWakesPerDay: 1, minPlanGapMinutes: 60 } })).toMatchObject({ planWhenIdle: true, maxPlanWakesPerDay: 1, minPlanGapMinutes: 60 });
  });
});

describe('decideWake (pure)', () => {
  it('wakes an idle running coordinator to plan within every limit', () => {
    expect(decideWake(inputs())).toEqual({ action: 'wake', why: expect.stringMatching(/1 reason\(s\): the queue is empty/) });
  });

  it.each<[string, Partial<WakeInputs>, RegExp]>([
    ['routine off', { settings: { ...ON, enabled: false } }, /routine.enabled is off/],
    ['nothing needs a model', { reasons: [] }, /nothing needs a model/],
    ['an active lease', { activeLeases: ['lease-1'] }, /1 active worker lease/],
    ['a drain', { drain: { reason: 'upgrade' } }, /drain is in progress/],
    ['starts paused', { startsPaused: true }, /starts are paused/],
    ['an owner message 10 min ago', { lastOwnerMessageAt: ago(10) }, /owner wrote 10 min ago/],
    ['transcript active 3 min ago', { idleSince: ago(3) }, /active 3 min ago/],
    ['the budget used up', { budgetExhausted: true }, /budget is used up/],
  ])('no wake: %s', (_n, over, why) => {
    const d = decideWake(inputs(over));
    expect(d.action).toBe('none');
    expect(d.why).toMatch(why);
  });

  it('an idle-since of null (no session state) is idle; an owner message never recorded is no conversation', () => {
    expect(decideWake(inputs({ idleSince: null, lastOwnerMessageAt: null })).action).toBe('wake');
  });

  it('a coordinator that is not running is never started or restarted, whatever its exit (no crash start)', () => {
    for (const exit of [null, { at: ago(5), code: 0 }, { at: ago(5), code: 1 }, { at: ago(5), code: 137, error: 'boom' }]) {
      expect(decideWake(inputs({ coordinator: down({ exit }) }))).toEqual({ action: 'none', why: expect.stringMatching(/not running: the routine never starts it/) });
    }
  });
});

/** A routine pass over a real DB with a fake clock and fake restarts. */
function passEnv(over: Partial<RoutinePassDeps> = {}) {
  const env = makeUnitEnv((c) => { c.routine = { enabled: true }; });
  let now = T0;
  let coordinator = running();
  const deps: RoutinePassDeps = {
    db: env.db, config: env.config, now: () => now, pid: 1111, procStart: () => 's1', lockAlive: () => true,
    coordinator: async () => coordinator,
    activeLeases: async () => [],
    budgetExhausted: () => false,
    ...over,
  };
  return {
    env, deps,
    setNow: (d: Date) => { now = d; },
    setCoordinator: (c: CoordinatorView) => { coordinator = c; },
  };
}

/** passEnv with the dispatcher holding task-1 for a decision. */
function heldEnv(over: Partial<RoutinePassDeps> = {}) {
  const t = passEnv(over);
  writeHolds(t.env.db, { 'task-1': { taskId: 'task-1', kind: 'blocked', message: 'stuck', leaseId: null, at: ago(60), status: 'blocked' } });
  return t;
}

/** passEnv with open goals and an empty queue: a plan is due (it goes to the general session). */
function planningEnv(over: Partial<RoutinePassDeps> = {}) {
  const calls = { session: 0 };
  const t = passEnv({
    planFacts: async () => ({ goals: { present: true, counts: { open: 1, done: 0, paused: 0 }, exhausted: null }, queued: 0, ideas: 0, intakePaused: false, sessionBusy: null }),
    planSession: async () => { calls.session++; return 'queued for the general session'; },
    ...over,
  });
  return { ...t, planCalls: calls };
}

describe('runRoutinePass', () => {
  it('records a routine event with the decision, and shows last/next', async () => {
    const t = passEnv();
    const r = await runRoutinePass(t.deps, { trigger: 'clock' });
    expect(r).toMatchObject({ ran: true, trigger: 'clock', decision: { action: 'none', why: 'nothing needs a model' }, nextAt: '2026-10-27T12:15:00.000Z' });
    const ev = t.env.db.lastEventOfKind(ROUTINE_EVENT)!;
    expect(ev.data).toMatchObject({ trigger: 'clock', decision: { action: 'none' } });
    const last = routineLast(t.env.db, t.env.config, T0);
    expect(last).toMatchObject({ enabled: true, tickMinutes: 15, last: { trigger: 'clock' }, nextAt: expect.stringMatching(/T12:15:00/) });
    expect(humanRoutine(last)).toMatch(/routine: every 15 min; last pass .* next 2026-10-27T12:15/);
    expect(humanRoutineReport(r)).toMatch(/^routine pass \(clock\) at 2026-10-27T12:00:00.000Z\n/);
    expect(t.env.db.routineLock()).toBeNull(); // released
  });

  it('routine off: clock and watchdog do nothing; a manual pass runs but never wakes', async () => {
    const t = planningEnv();
    t.env.config.routine = undefined;
    expect(await runRoutinePass(t.deps, { trigger: 'clock' })).toMatchObject({ ran: false, skipped: 'disabled', nextAt: null });
    expect(await runRoutinePass(t.deps, { trigger: 'watchdog' })).toMatchObject({ ran: false, skipped: 'disabled' });
    const m = await runRoutinePass(t.deps, { trigger: 'manual' });
    expect(m).toMatchObject({ ran: true, decision: { action: 'none', why: 'routine.enabled is off' } });
    expect(t.planCalls.session).toBe(0);
  });

  it('interval: at most once per half tick unless --force; the watchdog only after 2 ticks', async () => {
    const t = passEnv();
    await runRoutinePass(t.deps, { trigger: 'clock' });
    t.env.db.exec(`UPDATE events SET at = ? WHERE kind = 'routine'`, ago(5));
    expect(await runRoutinePass(t.deps, { trigger: 'clock' })).toMatchObject({ ran: false, skipped: 'interval' });
    expect(await runRoutinePass(t.deps, { trigger: 'manual', force: true })).toMatchObject({ ran: true });
    t.env.db.exec(`UPDATE events SET at = ? WHERE kind = 'routine'`, ago(29));
    expect(await runRoutinePass(t.deps, { trigger: 'watchdog' })).toMatchObject({ ran: false, skipped: 'fresh' });
    expect(await runRoutinePass(t.deps, { trigger: 'watchdog', force: true })).toMatchObject({ ran: false, skipped: 'fresh' }); // no force for the watchdog
    t.env.db.exec(`UPDATE events SET at = ? WHERE kind = 'routine'`, ago(31));
    expect(await runRoutinePass(t.deps, { trigger: 'watchdog' })).toMatchObject({ ran: true, trigger: 'watchdog' });
  });

  it('the lock refuses a second pass while its live holder runs; a dead or reused holder is taken over', async () => {
    const t = passEnv();
    const alive = new Set<number>([2222]);
    t.deps.lockAlive = (l: RoutineLock) => alive.has(l.pid) && l.start === 's2';
    expect(t.env.db.acquireRoutineLock(2222, 's2', () => false, T0)).not.toBeNull();
    expect(await runRoutinePass(t.deps, { trigger: 'clock' })).toMatchObject({ ran: false, skipped: 'locked', why: expect.stringMatching(/pid 2222/) });
    t.env.db.exec(`UPDATE meta SET value = ? WHERE key = 'routine_lock'`, JSON.stringify({ pid: 2222, start: 'old', at: T0.toISOString() })); // reused pid
    expect(await runRoutinePass(t.deps, { trigger: 'clock' })).toMatchObject({ ran: true });
    alive.clear();
    t.env.db.acquireRoutineLock(2222, 's2', () => false, T0);
    t.env.db.exec(`DELETE FROM events WHERE kind = 'routine'`);
    expect(await runRoutinePass(t.deps, { trigger: 'clock' })).toMatchObject({ ran: true });
  });

  it('a held decision goes to its task session, no wake', async () => {
    const on = heldEnv();
    const r = await runRoutinePass(on.deps, { trigger: 'clock' });
    expect(r).toMatchObject({ decision: { action: 'none', why: 'nothing needs a model' }, reasons: [] });
  });

  it('the plan wake goes to the general session and is recorded as a wake and a plan wake', async () => {
    const t = planningEnv({ mtime: () => Date.parse(ago(40)) });
    const r = await runRoutinePass(t.deps, { trigger: 'clock' });
    expect(r).toMatchObject({ decision: { action: 'wake' }, outcome: { ok: true, detail: 'queued for the general session' } });
    expect(t.planCalls.session).toBe(1);
    expect(t.env.db.lastEventOfKind(WAKE_EVENT)!.data).toEqual({ reasons: ['plan'], detail: 'queued for the general session' });
    expect(t.env.db.lastEventOfKind(PLAN_WAKE_EVENT)!.data).toMatchObject({ via: 'session' });
  });

  it.each<[string, RoutinePassDeps['planSession'], RegExp]>([
    ['without a session to plan in', undefined, /^no session to plan in$/],
    ['whose message fails', async () => { throw new Error('the general session is gone'); }, /gone/],
  ])('a plan due %s is reported and not counted, never a restart', async (_name, planSession, detail) => {
    const t = planningEnv({ planSession });
    const r = await runRoutinePass(t.deps, { trigger: 'clock' });
    expect(r.outcome).toMatchObject({ ok: false, detail: expect.stringMatching(detail) });
    expect(t.env.db.eventsOfKindSince(WAKE_EVENT, ago(60))).toHaveLength(0);
  });

  it('owner activity and transcript activity block the plan (recorded owner message time, transcript mtime)', async () => {
    const t = planningEnv({ mtime: () => Date.parse(ago(2)) });
    t.env.db.setMeta(TRANSCRIPT_META, JSON.stringify({ path: '/x/t.jsonl', at: ago(30) }));
    expect((await runRoutinePass(t.deps, { trigger: 'clock' })).decision!.why).toMatch(/active 2 min ago/);
    t.deps.mtime = () => Date.parse(ago(40));
    t.env.db.setMeta(LAST_OWNER_MESSAGE_META, ago(12));
    expect((await runRoutinePass(t.deps, { trigger: 'manual', force: true })).decision!.why).toMatch(/owner wrote 12 min ago/);
    t.env.db.setMeta(LAST_OWNER_MESSAGE_META, ago(45));
    expect((await runRoutinePass(t.deps, { trigger: 'manual', force: true })).decision!.action).toBe('wake');
    expect(t.planCalls.session).toBe(1);
  });

  it('a real plugin owner message (source="plugin:telegram:telegram") counted by the Stop hook blocks the plan', async () => {
    const t = planningEnv({ mtime: () => Date.parse(ago(40)) });
    expect(recordOwnerMessageViaStop(t.env.db, new Date(ago(10)))).toMatchObject({ recorded: true });
    expect((await runRoutinePass(t.deps, { trigger: 'clock' })).decision).toMatchObject({ action: 'none', why: expect.stringMatching(/owner wrote 10 min ago/) });
  });

  it('a watchdog report carries the coordinator state for "not running since"; a crashed one is not started again', async () => {
    const t = planningEnv();
    t.setCoordinator(down({ exit: { at: ago(45), code: 1 } }));
    const r = await runRoutinePass(t.deps, { trigger: 'watchdog' });
    expect(r.coordinator).toEqual({ running: false, since: ago(45) });
    expect(r.decision!.action).toBe('none');
    expect(r.outcome).toBeUndefined();
    expect(t.planCalls.session).toBe(0);
  });

  it('an upgrade in progress is treated like a drain', async () => {
    const t = planningEnv({ upgradeInProgress: () => 'change request cr_12345678', mtime: () => Date.parse(ago(40)) });
    expect((await runRoutinePass(t.deps, { trigger: 'clock' })).decision!.why).toMatch(/upgrade in progress: change request cr_12345678/);
    expect(t.planCalls.session).toBe(0);
  });
});

describe('the weekly review (Decision 29)', () => {
  const T = (iso: string) => new Date(iso);
  const mark = (at: string) => ({ at, landed: 5, finding: null });
  const landed = (db: RoutinePassDeps['db'], n: number, at: string, outcome = 'landed') => {
    for (let i = 0; i < n; i++) {
      db.exec(`INSERT INTO task_outcomes (task_id, outcome, recorded_at, ended_at, wall_ms, tokens, attempts, repair_cycles, holds, questions, integration_retries)
        VALUES (?, ?, ?, ?, 0, 0, 1, 0, 0, 0, 0)`, `${outcome}-${at}-${i}`, outcome, at, at);
    }
  };
  const facts = { dueAt: '2026-10-27T07:00:00.000Z', landedSince: 3, intakePaused: false, sessionBusy: null };

  it('is due 7 local days after the last review at 08:00 in the routine timezone, across a DST change', () => {
    const { db } = makeUnitEnv();
    // Reviewed Tue 20 Oct 10:30 in Berlin (UTC+2); the 27th is UTC+1.
    expect(reviewStatus(db, ON, mark('2026-10-20T08:30:00.000Z'), T0).dueAt).toBe('2026-10-27T07:00:00.000Z');
    // 23:30 UTC is already the 21st in Berlin.
    expect(reviewStatus(db, ON, mark('2026-10-20T23:30:00.000Z'), T0).dueAt).toBe('2026-10-28T07:00:00.000Z');
    expect(reviewStatus(db, { ...ON, reviewEveryDays: 2, reviewHour: 20 }, mark('2026-10-20T08:30:00.000Z'), T0).dueAt).toBe('2026-10-22T18:00:00.000Z');
    expect(reviewStatus(db, ON, null, T0)).toMatchObject({ last: null, dueAt: '2026-10-27T07:00:00.000Z' }); // never reviewed: today
    expect(reviewStatus(db, { ...ON, reviewEveryDays: 0 }, null, T0).dueAt).toBeNull();
    expect(reviewStatus(db, { ...ON, enabled: false }, null, T0).dueAt).toBeNull();
  });

  it('counts only the tasks landed since the last review', () => {
    const { db } = makeUnitEnv();
    landed(db, 4, '2026-10-19T08:00:00.000Z');
    landed(db, 2, '2026-10-21T08:00:00.000Z');
    landed(db, 3, '2026-10-22T08:00:00.000Z', 'cancelled');
    const s = reviewStatus(db, ON, mark('2026-10-20T08:30:00.000Z'), T0);
    expect(s).toMatchObject({ landedSince: 2, outcomes: { count: 5 } });
    expect(reviewStatus(db, ON, null, T0).landedSince).toBe(6);
    expect(humanReview(s)).toBe('review: last 2026-10-20T08:30:00.000Z; next from 2026-10-27T07:00:00.000Z, once 3 tasks landed (2 since the last)');
    expect(humanReview({ ...s, dueAt: null })).toBeNull();
  });

  it('is due from its time with 3 landed tasks', () => {
    expect(reviewReason(facts, T(facts.dueAt)).reason).toMatchObject({ kind: 'review', detail: expect.stringMatching(/3 task\(s\) landed/) });
  });

  it.each<[string, Partial<typeof facts> | { dueAt: null } | { sessionBusy: string }, string, RegExp]>([
    ['before its time', {}, '2026-10-27T06:59:59.000Z', /next review is due 2026-10-27T07:00/],
    ['with fewer than 3 landed', { landedSince: 2 }, '2026-10-27T12:00:00.000Z', /2 task\(s\) landed/],
    ['switched off', { dueAt: null }, '2026-10-27T12:00:00.000Z', /reviewEveryDays is 0/],
    ['with intake paused', { intakePaused: true }, '2026-10-27T12:00:00.000Z', /intake is paused/],
    ['with the general session busy', { sessionBusy: '1 message waiting' }, '2026-10-27T12:00:00.000Z', /1 message waiting/],
  ])('is not due %s', (_n, over, now, why) => {
    const r = reviewReason({ ...facts, ...over }, T(now));
    expect(r.reason).toBeNull();
    expect(r.why).toMatch(why);
  });

  it('a due review replaces the plan message, and counts as a wake and a plan wake', async () => {
    const prompts: string[] = [];
    const t = planningEnv({ mtime: () => Date.parse(ago(40)), reviewFacts: async () => facts, planSession: async (p) => { prompts.push(p); return 'queued'; } });
    const r = await runRoutinePass(t.deps, { trigger: 'clock' });
    expect(r).toMatchObject({ reasons: [{ kind: 'review' }], review: 'review due', decision: { action: 'wake' }, outcome: { ok: true } });
    expect(prompts).toEqual([REVIEW_PROMPT]);
    expect(t.env.db.lastEventOfKind(WAKE_EVENT)!.data).toMatchObject({ reasons: ['review'] });
    expect(t.env.db.eventsOfKindSince(REVIEW_WAKE_EVENT, ago(1))).toHaveLength(1);
    expect(t.env.db.eventsOfKindSince(PLAN_WAKE_EVENT, ago(1))).toHaveLength(1);
    // Not marked yet: the plan gap keeps the next pass from asking again.
    expect((await runRoutinePass(t.deps, { trigger: 'manual', force: true })).decision!.why).toMatch(/minPlanGapMinutes/);
    expect(prompts).toHaveLength(1);
  });

  it('a review not due leaves planning as it is, also when its facts are unreadable', async () => {
    for (const reviewFacts of [async () => ({ ...facts, landedSince: 0 }), async () => { throw new Error('torn'); }]) {
      const prompts: string[] = [];
      const t = planningEnv({ mtime: () => Date.parse(ago(40)), reviewFacts, planSession: async (p) => { prompts.push(p); return 'queued'; } });
      expect(await runRoutinePass(t.deps, { trigger: 'clock' })).toMatchObject({ reasons: [{ kind: 'plan' }], review: expect.stringMatching(/needs 3|unreadable: torn/) });
      expect(prompts).toEqual([PLAN_PROMPT]);
      expect(t.env.db.eventsOfKindSince(REVIEW_WAKE_EVENT, ago(1))).toHaveLength(0);
    }
  });
});

describe('a stalled queue (every ready task behind a blocked one)', () => {
  const at = (min: number) => new Date(T0.getTime() + min * 60_000);
  const STALL: StallBlocker[] = [{ taskId: 'task-237', status: 'blocked', blocks: ['task-238', 'task-240'] }];
  function stallEnv(over: Partial<RoutinePassDeps> = {}) {
    const prompts: string[] = [];
    let stall: StallBlocker[] | null = STALL;
    const t = passEnv({ mtime: () => Date.parse(ago(40)), stallFacts: async () => stall, planSession: async (p) => { prompts.push(p); return 'queued'; }, ...over });
    const pass = (min: number) => { t.setNow(at(min)); return runRoutinePass(t.deps, { trigger: 'clock' }); };
    return { ...t, prompts, pass, setStall: (s: StallBlocker[] | null) => { stall = s; }, notices: () => pending(t.env.db) };
  }

  it('wakes the coordinator once, naming the blocking task, then tells the owner once a day', async () => {
    const t = stallEnv();
    expect(await t.pass(0)).toMatchObject({ reasons: [{ kind: 'stall' }], decision: { action: 'wake', why: expect.stringMatching(/task-237 is blocked and blocks task-238, task-240/) }, outcome: { ok: true } });
    expect(t.prompts).toEqual([expect.stringMatching(/^\/minions:orchestrate wake\n\nminions routine: .*task-237 is blocked/)]);
    expect(t.env.db.eventsOfKindSince(PLAN_WAKE_EVENT, ago(1))).toHaveLength(0); // the plan cap is untouched
    expect(t.notices()).toEqual([]);

    expect(await t.pass(15)).toMatchObject({ decision: { action: 'none', why: expect.stringMatching(/task-237 is blocked .* woken for it at 2026-10-27T12:00/) } });
    await t.pass(30);
    expect(t.prompts).toHaveLength(1);
    expect(t.notices()).toEqual([expect.objectContaining({ key: 'stall:task-237:2026-10-27', kind: 'blocker', taskId: 'task-237',
      text: expect.stringMatching(/^Nothing runs: task-237 is blocked and blocks task-238, task-240\. The coordinator was woken/) })]);
    await t.pass(24 * 60);
    expect(t.notices().map((n) => n.key)).toEqual(['stall:task-237:2026-10-27', 'stall:task-237:2026-10-28']);
  });

  it('a stall that ended is forgotten: nothing is sent, and a new one wakes again', async () => {
    const t = stallEnv();
    await t.pass(0);
    t.setStall(null);
    expect((await t.pass(15)).decision!.why).toBe('nothing needs a model');
    t.setStall(STALL);
    expect((await t.pass(30)).decision!.action).toBe('wake');
    expect(t.notices()).toEqual([]);
  });

  it('a wake that stays impossible is told to the owner on the second pass, without claiming a wake', async () => {
    const t = stallEnv();
    t.setCoordinator(down());
    await t.pass(0);
    expect(t.notices()).toEqual([]);
    await t.pass(15);
    expect(t.prompts).toEqual([]);
    expect(t.notices()).toEqual([expect.objectContaining({ text: expect.stringMatching(/could not be woken: the coordinator is not running/) })]);
  });

  it('is not held back by the plan wake cap', () => {
    const stall: WakeReason = { kind: 'stall', detail: 'task-237 is blocked' };
    expect(decideWake(inputs({ reasons: [stall], planWakesToday: 4, lastPlanWakeAt: ago(5) })).action).toBe('wake');
  });
});

describe('idle since', () => {
  it('idle since: the transcript of this session, else the lock time', () => {
    const t = passEnv();
    const c = running({ lockAcquiredAt: ago(60) });
    expect(coordinatorIdleSince(t.env.db, c)).toBe(ago(60)); // no transcript record
    t.env.db.setMeta(TRANSCRIPT_META, JSON.stringify({ path: '/x.jsonl', at: ago(90) })); // previous session's
    expect(coordinatorIdleSince(t.env.db, c)).toBe(ago(60));
    t.env.db.setMeta(TRANSCRIPT_META, JSON.stringify({ path: '/x.jsonl', at: ago(20) }));
    expect(coordinatorIdleSince(t.env.db, c, () => Date.parse(ago(7)))).toBe(ago(7));
    expect(coordinatorIdleSince(t.env.db, c, () => null)).toBe(ago(20));
  });
});

describe('restart paths (fake spawn)', () => {
  const spawnRec = () => {
    const calls: string[][] = [];
    const spawn: DetachedSpawn = (_c, a) => { calls.push(a); return { pid: 99, unref() {}, on() { return this; } }; };
    return { calls, spawn };
  };
  // A real log file: the restart closes the fd it opened (fd 0 here would close the worker's stdin and abort node).
  const base = { log: join(tmp('minions-restart-log-'), 'restart.log'), cwd: '/' };

  it('a detached restart has no wake path: --recover and --force only', async () => {
    const s = spawnRec();
    scheduleDetachedRestart({ ...base, spawn: s.spawn, activeLeases: () => [], drain: () => null }, {});
    scheduleDetachedRestart({ ...base, spawn: s.spawn, activeLeases: () => [], drain: () => null }, { recover: true });
    expect(s.calls).toEqual([['coordinator', 'restart'], ['coordinator', 'restart', '--recover']]);
    const root = tmp('minions-run-');
    for (const d of ['plugin', 'secrets', 'state']) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, 'plugin', 'coordinator.md'), 'You are the coordinator.');
    const paths = { ...runtimePaths({ MINIONS_WORKSPACE: join(root, 'ws'), MINIONS_STATE_DIR: join(root, 'state'), MINIONS_SECRETS_DIR: join(root, 'secrets') }), pluginDir: join(root, 'plugin'), coordinatorPrompt: join(root, 'plugin', 'coordinator.md') };
    const c = await buildCoordinatorCommand(makeUnitEnv().config, paths, { detached: true });
    expect(c.args.slice(-3)).toEqual(['minions', 'coordinator', 'run']);
  });
});

describe('startRoutineClock (fake clock)', () => {
  function fakeTimer() {
    const pending: { fn: () => void; ms: number; cancelled: boolean }[] = [];
    return {
      timer: (fn: () => void, ms: number) => { const t = { fn, ms, cancelled: false }; pending.push(t); return () => { t.cancelled = true; }; },
      fire: async () => { const t = pending.filter((x) => !x.cancelled).shift(); if (!t) return false; pending.splice(pending.indexOf(t), 1); t.fn(); for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); return true; },
      pending: () => pending.filter((x) => !x.cancelled),
    };
  }
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

  it('ticks every tickMinutes while enabled, re-reads the settings, skips while off, and stops', async () => {
    const ft = fakeTimer();
    let s: RoutineSettings = { ...ON, tickMinutes: 15 };
    let runs = 0;
    const stop = startRoutineClock({ settings: async () => s, run: async () => { runs++; }, timer: ft.timer });
    await settle();
    expect(ft.pending().map((p) => p.ms)).toEqual([15 * 60_000]);
    expect(runs).toBe(0); // the first pass one tick after the start
    await ft.fire();
    expect(runs).toBe(1);
    s = { ...s, enabled: false, tickMinutes: 5 };
    await ft.fire();
    expect(runs).toBe(1); // off: no pass, the clock keeps checking
    expect(ft.pending().map((p) => p.ms)).toEqual([5 * 60_000]);
    stop();
    expect(ft.pending()).toHaveLength(0);
  });

  it('a pass that throws never stops the clock; an unreadable config uses the default interval', async () => {
    const ft = fakeTimer();
    let fail = true;
    const log: string[] = [];
    startRoutineClock({ settings: async () => { if (fail) throw new Error('bad config'); return ON; }, run: async () => { throw new Error('boom'); }, timer: ft.timer, log: (l) => log.push(l) });
    await settle();
    expect(ft.pending().map((p) => p.ms)).toEqual([15 * 60_000]);
    await ft.fire();
    expect(log.join()).toMatch(/config unreadable/);
    fail = false;
    await ft.fire();
    expect(log.join()).toMatch(/routine pass failed: boom/);
    expect(ft.pending()).toHaveLength(1);
  });

  it('a pass still running is never doubled', async () => {
    const ft = fakeTimer();
    let release!: () => void;
    let runs = 0;
    startRoutineClock({ settings: async () => ON, run: () => { runs++; return new Promise<void>((r) => { release = r; }); }, timer: ft.timer });
    await settle();
    void ft.fire(); // starts a pass that hangs; the next tick is scheduled only after it
    await settle();
    expect(runs).toBe(1);
    expect(ft.pending()).toHaveLength(0);
    release();
    await settle();
    expect(ft.pending()).toHaveLength(1);
  });
});
