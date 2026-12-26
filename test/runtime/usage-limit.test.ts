// The Claude plan's usage limit (docs/design/autonomy.md Decision 30): the notice, its reset time, the one pause and the
// dispatcher's side of it. The real processes (fake claude) are in usage-limit-e2e.test.ts.
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { collectStatus, humanStatus, pauseControl } from '../../src/runtime/commands.js';
import { DISPATCH_HOLDER, Dispatcher, dispatchRunDir, readHolds, type DispatchHold, type LaunchInput } from '../../src/runtime/dispatcher.js';
import { claimWithBrief, submitResult } from '../../src/runtime/handoff.js';
import { pending } from '../../src/runtime/outbox.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { limitInLog, limitNotice, noteUsageLimit as noteIn, resetTime, usageLimitPause, usageLimitText } from '../../src/runtime/usage-limit.js';
import { commitFile, makeDbEnv, makeDefaultEnv, result } from './fixtures.js';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

const NOTICE = "You've hit your 5-hour limit · resets 6pm (Europe/Oslo)";
/** With a configured zone no test machine is in, so a backoff shown in the machine's zone fails everywhere. */
const ZONE = 'Asia/Kathmandu';
const noteUsageLimit = (db: Parameters<typeof noteIn>[0], text: string, by: Parameters<typeof noteIn>[2], now: Date, written?: Date) => noteIn(db, text, by, now, ZONE, written);
const at = (iso: string) => new Date(iso);
const T1754 = at('2026-12-23T16:54:00Z'); // 17:54 in Oslo
const jsonl = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
const said = (text: string, over: Record<string, unknown> = {}) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] }, ...over });

describe('the limit notice', () => {
  it('is only the CLI\'s own line, never text that quotes it', () => {
    for (const t of [NOTICE, "You've hit your session limit · resets 6:30pm (Europe/Oslo)", "You've hit your limit · resets Dec 28, 6pm (UTC)", "You've hit your org's monthly usage limit", `${NOTICE}\n`]) expect(limitNotice(t), t).toBe(t.trim());
    for (const t of [null, '', 'ok', `The session only said "${NOTICE}".`, `${NOTICE}\nThat was the log.`, `> ${NOTICE}`, "You've hit your limit on retries, so I stopped."]) expect(limitNotice(t), String(t)).toBeNull();
  });

  it('counts in a worker log only when it ended the last run', () => {
    expect(limitInLog('stderr noise\n' + jsonl(said('working'), said(NOTICE), { type: 'result', is_error: true, result: NOTICE }))).toBe(NOTICE);
    expect(limitInLog(jsonl(said(NOTICE), { type: 'result', subtype: 'success' }))).toBe(NOTICE); // a normal message
    expect(limitInLog(jsonl(said(NOTICE)))).toBe(NOTICE); // cut off before the result
    expect(limitInLog(jsonl(said(NOTICE), said('that is what the log says'), { type: 'result', result: 'that is what the log says' }))).toBeNull();
    expect(limitInLog(jsonl(said('done'), said(NOTICE, { parent_tool_use_id: 'toolu_1' }), { type: 'result', subtype: 'success' }))).toBeNull(); // a subagent
    expect(limitInLog(jsonl({ type: 'result', result: NOTICE }, { type: 'system', subtype: 'init' }))).toBeNull(); // an earlier run
  });
});

describe('the reset time', () => {
  const cases: [string, string, string | null][] = [
    ['resets 6pm (Europe/Oslo)', '2026-12-23T16:54:00Z', '2026-12-23T17:00:00.000Z'],
    ['resets 6:30pm (America/New_York)', '2026-12-23T16:54:00Z', '2026-12-23T23:30:00.000Z'],
    ['resets 18:00 (Asia/Tokyo)', '2026-12-23T16:54:00Z', '2026-12-24T09:00:00.000Z'],
    // Across midnight, and 12am / 12pm.
    ['resets 2am (Europe/Oslo)', '2026-12-23T22:50:00Z', '2026-12-24T01:00:00.000Z'],
    ['resets 12am (UTC)', '2026-12-31T23:00:00Z', '2027-01-01T00:00:00.000Z'],
    ['resets 12pm (UTC)', '2026-12-31T09:00:00Z', '2026-12-31T12:00:00.000Z'],
    // A weekly limit names the day, possibly next year's.
    ['resets Dec 28, 6pm (Europe/Oslo)', '2026-12-23T16:54:00Z', '2026-12-28T17:00:00.000Z'],
    ['resets Jan 2 at 9am (UTC)', '2026-12-30T00:00:00Z', '2027-01-02T09:00:00.000Z'],
    // Just passed (also yesterday's, right after midnight): not tomorrow's same hour.
    ['resets 6pm (Europe/Oslo)', '2026-12-23T17:00:30Z', null],
    ['resets 11:50pm (UTC)', '2026-12-24T00:05:00Z', null],
    // Unreadable.
    ['resets soon', '2026-12-23T16:54:00Z', null],
    ['resets 6 (UTC)', '2026-12-23T16:54:00Z', null],
    ['resets 25:00 (UTC)', '2026-12-23T16:54:00Z', null],
    ['resets 6pm (Mars/Base)', '2026-12-23T16:54:00Z', null],
  ];
  it.each(cases)('%s read at %s', (text, now, want) => {
    expect(resetTime(`You've hit your limit · ${text}`, at(now))?.toISOString() ?? null).toBe(want);
  });
});

describe('the pause', () => {
  const session = (key = 'general') => ({ source: 'session' as const, key, taskId: null });

  it('is shared: many stopped processes, one pause and one owner message; over a minute after the reset', () => {
    const { db } = makeDbEnv();
    for (const k of ['general', 'task:task-1', 'task:task-2']) noteUsageLimit(db, NOTICE, session(k), T1754);
    expect(pending(db, { includeWaiting: true }).map((n) => n.text)).toEqual([expect.stringContaining('usage limit, resumes at 18:01 (Europe/Oslo)')]);
    expect(usageLimitPause(db, at('2026-12-23T17:00:59Z'))).toMatchObject({ until: '2026-12-23T17:01:00.000Z', known: true });
    expect(usageLimitPause(db, at('2026-12-23T17:01:00Z'))).toBeNull();
    expect(db.all("SELECT id FROM events WHERE kind = 'usage-limit'")).toHaveLength(3);
  });

  it('names the day when it ends on another one', () => {
    const { db } = makeDbEnv();
    const now = at('2026-12-23T22:50:00Z');
    expect(usageLimitText(noteUsageLimit(db, "You've hit your limit · resets 2am (Europe/Oslo)", session(), now), now)).toBe('usage limit, resumes at 02:01 on 2026-12-24 (Europe/Oslo)');
  });

  it('without a usable reset time: 15, 30, then 60 minutes at most, and still one message; a stated reset replaces it', () => {
    const { db } = makeDbEnv();
    let now = T1754;
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      const until = at(noteUsageLimit(db, "You've hit your weekly limit", session(), now).until);
      waits.push((until.getTime() - now.getTime()) / 60_000);
      now = new Date(until.getTime() + 20_000); // the retry hits it again at once
    }
    expect(waits).toEqual([15, 30, 60, 60, 60]);
    expect(pending(db, { includeWaiting: true })).toHaveLength(1);
    noteUsageLimit(db, "You've hit your weekly limit", session(), now);
    expect(noteUsageLimit(db, "You've hit your weekly limit · resets Dec 28, 6pm (UTC)", session(), now)).toMatchObject({ until: '2026-12-28T18:01:00.000Z', known: true });
  });

  it('a second limit right after the reset with the old notice backs off; a new reset time is a new message', () => {
    const { db } = makeDbEnv();
    noteUsageLimit(db, NOTICE, session(), T1754);
    const now = at('2026-12-23T17:01:20Z');
    expect(noteUsageLimit(db, NOTICE, session(), now)).toMatchObject({ until: '2026-12-23T17:31:20.000Z', known: false });
    expect(pending(db, { includeWaiting: true })).toHaveLength(1);
    noteUsageLimit(db, "You've hit your 5-hour limit · resets 11pm (Europe/Oslo)", session(), at('2026-12-23T17:31:40Z'));
    expect(pending(db, { includeWaiting: true })).toHaveLength(2);
  });

  it('shows a backoff in the zone of the notice, else of the episode, else the configured one', () => {
    const none = "You've hit your weekly limit";
    const text = (db: Parameters<typeof noteIn>[0], notice: string, now: Date) => usageLimitText(noteUsageLimit(db, notice, session(), now), now);
    const { db } = makeDbEnv();
    expect(text(db, none, T1754)).toBe('usage limit, resumes at 22:54 (Asia/Kathmandu)');
    expect(text(db, NOTICE, at('2026-12-23T17:09:20Z'))).toBe('usage limit, resumes at 18:39 (Europe/Oslo)'); // just passed
    expect(text(db, none, at('2026-12-23T17:39:40Z'))).toBe('usage limit, resumes at 19:39 (Europe/Oslo)');
    expect(text(db, none, at('2026-12-23T23:00:00Z'))).toBe('usage limit, resumes at 05:00 (Asia/Kathmandu)'); // a new episode
    expect(text(makeDbEnv().db, "You've hit your limit · resets 6pm (Mars/Base)", T1754)).toBe('usage limit, resumes at 22:54 (Asia/Kathmandu)');
    const paused = makeDbEnv().db;
    text(paused, none, T1754);
    expect(text(paused, NOTICE, at('2026-12-23T16:55:00Z'))).toBe('usage limit, resumes at 18:01 (Europe/Oslo)'); // a stated reset during a backoff
  });

  it('a notice found late counts from when it was written: over by now, it pauses nothing and undoes no pause', () => {
    const { db } = makeDbEnv();
    const unreadable = "You've hit your weekly limit";
    const sent = () => pending(db, { includeWaiting: true }).length;
    const found = at('2026-12-23T17:30:00Z');
    noteUsageLimit(db, NOTICE, session(), found, T1754);
    noteUsageLimit(db, unreadable, session(), found, T1754); // its 15 minutes are over too
    expect([usageLimitPause(db, found), sent()]).toEqual([null, 0]);
    // Still inside its backoff: only the rest of it.
    expect(noteUsageLimit(db, unreadable, session(), at('2026-12-23T17:00:00Z'), T1754).until).toBe('2026-12-23T17:09:00.000Z');
    // A pause in force is not replaced by one that is over; one that ended since covers the notices written before its end.
    noteUsageLimit(db, "You've hit your limit · resets 5:55pm (Europe/Oslo)", session(), at('2026-12-23T17:05:00Z'), T1754);
    expect(usageLimitPause(db, at('2026-12-23T17:05:00Z'))?.until).toBe('2026-12-23T17:09:00.000Z');
    noteUsageLimit(db, unreadable, session(), at('2026-12-23T17:10:00Z'), at('2026-12-23T17:08:00Z'));
    expect([usageLimitPause(db, at('2026-12-23T17:10:00Z')), sent()]).toEqual([null, 1]);
  });

  it('minions status shows it with the resume time, and `minions resume` ends it early', async () => {
    const env = makeDbEnv();
    vi.useFakeTimers({ now: T1754, toFake: ['Date'] });
    try {
      noteUsageLimit(env.db, NOTICE, session(), T1754);
      const status = async () => humanStatus(await collectStatus({ db: env.db, config: env.config, backlog: async () => env.backlog })).split('\n');
      expect(await status()).toContain('usage limit, resumes at 18:01 (Europe/Oslo)');
      pauseControl(env.db, { drainFlag: join(env.root, 'drain') }, 'resume', { intake: true });
      expect(usageLimitPause(env.db, T1754)).not.toBeNull();
      pauseControl(env.db, { drainFlag: join(env.root, 'drain') }, 'resume', {});
      expect((await status()).join('\n')).not.toMatch(/usage limit/);
    } finally { vi.useRealTimers(); }
  });
});

describe('the dispatcher', () => {
  /** What the worker's log ends with, and whether it submitted a result first. */
  type Run = { log?: string; submit?: Record<string, unknown> };
  function setup(runs: Run[]) {
    const env = makeDefaultEnv((c) => { c.execution.maxActiveTasks = 2; c.execution.maxEngineers = 2; });
    const paths = { briefs: join(env.root, 'state', 'briefs'), results: join(env.root, 'state', 'results'), state: join(env.root, 'state') };
    const clock = { now: T1754 };
    const launches: LaunchInput[] = [];
    const notified: DispatchHold[] = [];
    const writeLog = (leaseId: string, text: string) => {
      const file = join(dispatchRunDir(paths.state), `${leaseId}.log`);
      mkdirSync(dispatchRunDir(paths.state), { recursive: true });
      writeFileSync(file, text);
      utimesSync(file, clock.now, clock.now);
    };
    const make = () => new Dispatcher({
      db: env.db, paths, config: async () => structuredClone(env.config), now: () => clock.now,
      scheduler: async (cfg) => new Scheduler({ db: env.db, backlog: env.backlog, config: cfg, layout: env.layout, handoff: paths, now: () => clock.now }),
      launch: async (i) => {
        const run = runs[launches.push(i) - 1] ?? { submit: i.claim.role === 'reviewer' ? { verdict: 'approve' } : {} };
        if (run.log) writeLog(i.claim.leaseId, run.log);
        if (run.submit) {
          const head = i.claim.role === 'engineer' ? commitFile(i.claim.worktree, `${i.claim.leaseId}.txt`, 'work') : i.claim.expectedHead;
          await submitResult(env.db, paths, i.claim.leaseId, JSON.stringify(result({ branch: i.claim.branch, headSha: head, ...run.submit })), { role: i.claim.role, cwd: i.claim.worktree });
        }
        return { done: Promise.resolve({ code: run.submit ? 0 : 1, signal: null, stopped: null, tokens: 10, model: null, sessionId: 's', stderrTail: '', spawnError: null }), pid: () => 1, sessionId: () => 's' };
      },
      taskStatus: async (_s, id) => (await env.backlog.getTask(id)).status, notify: (h) => { notified.push(h); },
    });
    const drive = async (disp: Dispatcher) => { for (;;) { const r = await disp.pass(); await disp.settled(); if (!r.started.length) return r; } };
    return { env, paths, clock, launches, notified, make, drive, writeLog };
  }
  const limited: Run = { log: jsonl(said('reading'), { type: 'result', is_error: true, result: NOTICE }) };

  it('runs the stopped stage again after the reset, also after a restart: no hold, repair cycle or extra attempt', async () => {
    const s = setup([limited]);
    s.env.backlog.add({ id: 'task-1' });
    s.env.backlog.add({ id: 'task-2', status: 'idea' });
    await s.drive(s.make());
    s.env.backlog.tasks.get('task-2')!.status = 'ready';
    const waiting = await s.drive(s.make());
    expect(waiting.blocked).toMatch(/usage limit, resumes at 18:01/);
    await expect(claimWithBrief(new Scheduler({ db: s.env.db, backlog: s.env.backlog, config: s.env.config, layout: s.env.layout, now: () => s.clock.now }), s.paths, 'task-2', undefined)).rejects.toThrow(/usage limit/);
    expect(s.launches).toHaveLength(1);
    expect(s.env.db.activeLeases()).toEqual([]);
    s.clock.now = at('2026-12-23T17:01:00Z');
    await s.drive(s.make()); // another dispatcher on the same state
    expect([s.env.backlog.status('task-1'), s.env.backlog.status('task-2')]).toEqual(['delivered', 'delivered']);
    expect(s.launches.filter((l) => l.stage.taskId === 'task-1').map((l) => [l.stage.role, l.claim.attempt])).toEqual([['engineer', 1], ['engineer', 1], ['reviewer', 1]]);
    expect([s.notified, readHolds(s.env.db), s.env.db.repairCycles('task-1')]).toEqual([[], {}, 0]);
  });

  it('a limit without a reset time is shown in routine.timezone', async () => {
    const s = setup([{ log: jsonl(said("You've hit your weekly limit")) }]);
    s.env.config.routine = { timezone: ZONE };
    s.env.backlog.add({ id: 'task-1' });
    expect((await s.drive(s.make())).blocked).toMatch(/resumes at 22:54 \(Asia\/Kathmandu\)/);
  });

  it('a worker that quotes the notice and submits nothing is held as before, and nothing pauses', async () => {
    const s = setup([{ log: jsonl(said(`The log ends with: ${NOTICE}`), { type: 'result', result: `The log ends with: ${NOTICE}` }) }]);
    s.env.backlog.add({ id: 'task-1' });
    await s.drive(s.make());
    expect(readHolds(s.env.db)['task-1']?.kind).toBe('no-result');
    expect(usageLimitPause(s.env.db, s.clock.now)).toBeNull();
  });

  it('a result submitted before the limit is recorded; the next stage waits', async () => {
    const s = setup([{ ...limited, submit: {} }]);
    s.env.backlog.add({ id: 'task-1' });
    await s.drive(s.make());
    expect(s.env.backlog.status('task-1')).toBe('reviewing');
    expect(s.launches).toHaveLength(1);
  });

  it('a worker that hit the limit while the dispatcher was down is recognised on recovery', async () => {
    const s = setup([]);
    s.env.backlog.add({ id: 'task-1' });
    const c = await claimWithBrief(s.env.sched, s.paths, 'task-1', undefined, { holder: DISPATCH_HOLDER });
    s.writeLog(c.leaseId, limited.log!);
    s.clock.now = at('2026-12-23T16:58:00Z');
    expect((await s.make().recover()).released).toEqual([c.leaseId]);
    expect((await s.drive(s.make())).blocked).toMatch(/usage limit, resumes at 18:01/);
  });

  it.each(['2026-12-23T18:30:00Z', '2026-12-24T09:00:00Z'])('recovered after the reset (%s): no pause, message or hold; the stage runs again at once', async (when) => {
    const s = setup([]);
    s.env.backlog.add({ id: 'task-1' });
    const c = await claimWithBrief(s.env.sched, s.paths, 'task-1', undefined, { holder: DISPATCH_HOLDER });
    s.writeLog(c.leaseId, limited.log!);
    s.clock.now = at(when);
    const d = s.make();
    expect((await d.recover()).released).toEqual([c.leaseId]);
    expect(usageLimitPause(s.env.db, s.clock.now)).toBeNull();
    await s.drive(d);
    expect(s.launches.map((l) => [l.stage.role, l.claim.attempt])).toEqual([['engineer', 1], ['reviewer', 1]]);
    expect([readHolds(s.env.db), pending(s.env.db, { includeWaiting: true }).filter((n) => /usage limit/i.test(n.text))]).toEqual([{}, []]);
  });
});
