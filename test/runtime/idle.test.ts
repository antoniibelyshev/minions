// Idle with open goals (docs/design/autonomy.md Decision 18.3): the reason, the intervals the dispatcher writes, and
// the summaries status and the retrospective read. A fake clock; no subprocess.
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RuntimeDb } from '../../src/runtime/db.js';
import { closeStaleIdle, humanIdle, IDLE_LAST_SEEN_META, idleNow, idleStatus, idleSummary, recordIdle, type IdleFacts } from '../../src/runtime/idle.js';
import { goalsView, type GoalsState } from '../../src/runtime/goals.js';
import { collectStatus, humanStatus } from '../../src/runtime/commands.js';
import { makeDbEnv, tmp } from './fixtures.js';

const at = (min: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + min * 60_000);
const base: IdleFacts = { openGoals: ['elo', 'nps'], exhausted: false, queued: 0, activeLeases: 0, verifying: false, paused: null };
const db = () => new RuntimeDb(join(tmp('minions-idle-'), 'minions.db'));
const rows = (d: RuntimeDb) => d.all<{ started_at: string; ended_at: string | null; reason: string }>('SELECT started_at, ended_at, reason FROM idle_intervals ORDER BY id');

describe('idleNow: whether the team idles with open goals, and why', () => {
  it('is not idle without an open goal or while anything is queued, leased, verified or a job runs', () => {
    expect(idleNow({ ...base, openGoals: [] })).toBeNull();
    expect(idleNow({ ...base, queued: 1 })).toBeNull();
    expect(idleNow({ ...base, activeLeases: 1 })).toBeNull();
    expect(idleNow({ ...base, verifying: true })).toBeNull();
    expect(idleNow({ ...base, jobs: 1 })).toBeNull();
  });

  it('takes the reason by precedence: paused > blocked-compute > blocked-owner > blocked-other > exhausted > pending', () => {
    expect(idleNow(base)).toEqual({ reason: 'pending', openGoals: 2, detail: { goals: { elo: 'pending', nps: 'pending' } } });
    expect(idleNow({ ...base, exhausted: true })!.reason).toBe('exhausted');
    expect(idleNow({ ...base, exhausted: true, paused: 'starts are paused' })).toEqual({
      reason: 'paused', openGoals: 2, detail: { goals: { elo: 'exhausted', nps: 'exhausted' }, paused: 'starts are paused' },
    });
    // Mixed records: the highest precedence names the interval; the per-goal split stays in the detail.
    expect(idleNow({ ...base, exhausted: true, blocked: { nps: 'owner' } })).toEqual({ reason: 'blocked-owner', openGoals: 2, detail: { goals: { elo: 'exhausted', nps: 'blocked-owner' } } });
    expect(idleNow({ ...base, blocked: { elo: 'other', nps: 'compute' } })!.reason).toBe('blocked-compute');
    // A goal without any record keeps a plan pending: blocked and exhausted apply only when every open goal has one.
    expect(idleNow({ ...base, blocked: { nps: 'compute' } })!.reason).toBe('pending');
  });
});

describe('recordIdle: intervals written only on change', () => {
  it('opens, keeps, updates, switches and closes', () => {
    const d = db();
    const exhausted = idleNow({ ...base, exhausted: true });
    expect(recordIdle(d, null, at(0))).toBe('unchanged');
    expect(recordIdle(d, idleNow(base), at(0))).toBe('opened');
    expect(recordIdle(d, idleNow(base), at(1))).toBe('unchanged');
    expect(d.getMeta(IDLE_LAST_SEEN_META)).toBe(at(1).toISOString());
    expect(recordIdle(d, idleNow({ ...base, openGoals: ['elo'] }), at(2))).toBe('updated');
    expect(recordIdle(d, exhausted, at(3))).toBe('switched');
    expect(recordIdle(d, null, at(5))).toBe('closed');
    expect(d.getMeta(IDLE_LAST_SEEN_META)).toBeUndefined();
    expect(rows(d)).toEqual([
      { started_at: at(0).toISOString(), ended_at: at(3).toISOString(), reason: 'pending' },
      { started_at: at(3).toISOString(), ended_at: at(5).toISOString(), reason: 'exhausted' },
    ]);
    expect(d.get<{ open_goals: number }>('SELECT open_goals FROM idle_intervals WHERE id = 1')!.open_goals).toBe(1);
  });

  it('prunes intervals that ended more than 90 days ago when one opens', () => {
    const d = db();
    recordIdle(d, idleNow(base), at(0));
    recordIdle(d, null, at(10));
    recordIdle(d, idleNow(base), at(91 * 24 * 60));
    expect(rows(d).map((r) => r.started_at)).toEqual([at(91 * 24 * 60).toISOString()]);
  });

  it('closeStaleIdle ends a leftover interval at the last pass that saw it', () => {
    const d = db();
    recordIdle(d, idleNow(base), at(0));
    recordIdle(d, idleNow(base), at(7));
    closeStaleIdle(d);
    expect(rows(d)).toEqual([{ started_at: at(0).toISOString(), ended_at: at(7).toISOString(), reason: 'pending' }]);
    expect(d.getMeta(IDLE_LAST_SEEN_META)).toBeUndefined();
  });
});

describe('summaries: status and the retrospective', () => {
  it('sums minutes per reason clipped to the window and reports the current interval', () => {
    const d = db();
    recordIdle(d, idleNow(base), at(0));
    recordIdle(d, idleNow({ ...base, exhausted: true }), at(60));
    recordIdle(d, null, at(90));
    recordIdle(d, idleNow({ ...base, paused: 'draining' }), at(100));
    const s = idleSummary(d, at(30).toISOString(), at(130));
    expect(s.minutes).toEqual({ pending: 30, exhausted: 30, paused: 30 });
    expect(s.current).toMatchObject({ reason: 'paused', startedAt: at(100).toISOString(), endedAt: null, minutes: 30, openGoals: 2 });
    expect(s.intervals.map((i) => i.reason)).toEqual(['paused', 'exhausted', 'pending']);
    expect(idleSummary(d, at(95).toISOString(), at(130)).minutes).toEqual({ paused: 30 });
  });

  it('a status line names the reason, the goals and the 7-day totals', () => {
    const d = db();
    recordIdle(d, idleNow({ ...base, exhausted: true }), at(0));
    const v = idleStatus(d, at(192));
    expect(v.last7d).toEqual({ exhausted: 192 });
    expect(humanIdle(v)).toBe('idle with 2 open goals for 3h12m (exhausted: elo, nps); idle with open goals, last 7 days: exhausted 3h12m');
    recordIdle(d, null, at(192));
    expect(humanIdle(idleStatus(d, at(200)))).toBe('not idle; idle with open goals, last 7 days: exhausted 3h12m');
    expect(humanIdle(idleStatus(db(), at(0)))).toBeNull();
  });

  it('minions status carries goals.idle and prints the idle line', async () => {
    const env = makeDbEnv();
    recordIdle(env.db, idleNow({ ...base, exhausted: true }), new Date(Date.now() - 65 * 60_000));
    const state: GoalsState = { marks: {}, exhausted: null, blocked: {}, skips: [], retro: null, log: [] };
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    let s: Awaited<ReturnType<typeof collectStatus>>;
    try { s = await collectStatus({ db: env.db, config: env.config, backlog: async () => env.backlog, goals: () => goalsView('## Elo\n\n## Nps\n', state) }); } finally { vi.useRealTimers(); }
    expect(s.goals?.idle?.current).toMatchObject({ reason: 'exhausted', minutes: 65 });
    expect(s.goals?.idle?.last7d).toEqual({ exhausted: 65 });
    expect(humanStatus(s)).toContain('idle with 2 open goals for 1h05m (exhausted: elo, nps)');
  });
});
