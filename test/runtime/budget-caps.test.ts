// The owner's spend caps (docs/design/autonomy.md Decisions 13 and 15): USD caps (budgets.dailyUsd / taskUsd) are
// shown against the estimate at API prices, never enforced; token caps (budgets.dailyTokens / taskTokens) against the recorded
// tokens are enforced. The day starts at local midnight in routine.timezone.
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { assertBudgetAllowsStart, dayCapWarning, humanSpend, raiseCapText, spendCaps, spendReport } from '../../src/runtime/spend.js';
import { defaults } from '../helpers.js';
import { tmp } from './fixtures.js';

let db: RuntimeDb;
beforeEach(() => { db = new RuntimeDb(join(tmp('minions-caps-'), 'minions.db')); });
afterEach(() => db.close());

const NOW = new Date('2026-10-31T12:00:00.000Z');
/** A worker's cumulative usage figure for a lease of `task` (1M sonnet tokens = ~$3 at the input rate). */
const usage = (task: string, lease: string, tokens: number, at = NOW) =>
  db.addEvent('usage', task, { key: `lease:${lease}`, scope: 'lease', leaseId: lease, tokens, model: 'sonnet', source: 'record' }, at.toISOString());
/** A coordinator session's cumulative figure. */
const session = (id: string, tokens: number, at = NOW) =>
  db.addEvent('usage', null, { key: `session:${id}`, scope: 'session', session: id, tokens, model: 'sonnet', source: 'transcript' }, at.toISOString());
type Budgets = MinionsConfig['budgets'];
const cfg = (budgets: Budgets, timezone?: string): MinionsConfig => ({ ...defaults(), budgets, ...(timezone ? { routine: { timezone } } : {}) });
const off: Budgets = { dailyUsd: null, taskUsd: null };
const ctx = (budgets: Budgets, now = NOW, timezone?: string) => ({ db, config: cfg(budgets, timezone), now });
/** The cap lines of the human status. */
const line = (budgets: Partial<Budgets>) => humanSpend(spendReport(ctx({ ...off, ...budgets }))).split('\n').slice(2);

describe('USD caps', () => {
  it('measures today (local day) and per task, and lists tasks at the per-task cap', () => {
    usage('task-1', 'l1', 2_000_000);
    usage('task-2', 'l2', 1_000_000);
    usage('task-2', 'l0', 1_000_000, new Date('2026-10-30T12:00:00.000Z')); // yesterday: per task, not today
    const c = spendCaps(ctx({ dailyUsd: 10, taskUsd: 5 }), 'task-2');
    expect(c).toEqual({
      timezone: 'Europe/Berlin', dayStart: '2026-10-30T23:00:00.000Z',
      day: { capUsd: 10, usedUsd: 9, capTokens: null, tokens: 3_000_000, exhausted: false },
      task: {
        capUsd: 5, capTokens: null, taskId: 'task-2', usedUsd: 6, usedTokens: 2_000_000, exhausted: false,
        atCap: ['task-1', 'task-2'], atCapUsd: { 'task-1': 6, 'task-2': 6 }, atCapTokens: { 'task-1': 2_000_000, 'task-2': 2_000_000 }, blocked: [],
      },
    });
  });

  it('stop nothing: a task is shown at the cap, not blocked', () => {
    usage('task-1', 'l1', 2_000_000);
    expect(() => assertBudgetAllowsStart(ctx({ dailyUsd: 5, taskUsd: 5 }), 'task-1')).not.toThrow();
    expect(spendCaps(ctx({ dailyUsd: 5, taskUsd: 5 })).task).toMatchObject({ atCap: ['task-1'], blocked: [] });
  });

  it('status shows the caps, the tasks at the per-task cap and that USD is not enforced', () => {
    usage('task-1', 'l1', 2_000_000);
    expect(line({ dailyUsd: 40, taskUsd: 5 })).toEqual(['spend caps: daily ~$6.00 of $40; per-task $5 (reached: task-1 ~$6.00) (not enforced: estimates at API prices)']);
    expect(line(off)).toEqual(['budget: none']);
  });
});

describe('token caps', () => {
  it('the daily cap counts the coordinator and the workers; the per-task cap only the task\'s workers', () => {
    usage('task-1', 'l1', 3_000_000);
    session('s1', 2_000_000);
    const c = spendCaps(ctx({ ...off, dailyTokens: 5_000_000, taskTokens: 4_000_000 }), 'task-1');
    expect(c.day).toEqual({ capUsd: null, usedUsd: 15, capTokens: 5_000_000, tokens: 5_000_000, exhausted: true });
    expect(c.task).toMatchObject({ capTokens: 4_000_000, usedTokens: 3_000_000, exhausted: false, atCap: [], blocked: [] });
  });

  it('are enforced: daily before any start, per task for that task only', () => {
    usage('task-1', 'l1', 4_000_000);
    const sub = (b: Partial<Budgets>) => ctx({ ...off, ...b });
    expect(() => assertBudgetAllowsStart(sub({ taskTokens: 4_000_000 }), 'task-1')).toThrow(/^Per-task spend cap reached for task-1: 4M of 4M tokens\. Its next stage is refused\./);
    expect(() => assertBudgetAllowsStart(sub({ taskTokens: 4_000_000 }), 'task-2')).not.toThrow();
    expect(() => assertBudgetAllowsStart(sub({ dailyTokens: 4_000_000 }), 'task-2')).toThrow(/^Daily spend cap reached: 4M of 4M tokens today \(since 2026-10-30T23:00:00\.000Z, Europe\/Berlin midnight\)/);
    expect(() => assertBudgetAllowsStart(sub({ dailyTokens: 4_000_001 }))).not.toThrow();
    expect(spendCaps(sub({ taskTokens: 4_000_000 })).task.blocked).toEqual(['task-1']);
  });

  it('the day resets at local midnight in routine.timezone, not at UTC midnight', () => {
    const b: Budgets = { ...off, dailyTokens: 1_000_000 };
    // Berlin is UTC+1 here (after the DST change on Oct 25): its Oct 31 starts at 2026-10-30T23:00Z.
    usage('task-1', 'l1', 1_000_000, new Date('2026-10-30T22:30:00.000Z'));
    expect(spendCaps(ctx(b, new Date('2026-10-30T22:50:00.000Z'))).day).toMatchObject({ tokens: 1_000_000, exhausted: true });
    // Past Berlin midnight: a new day, nothing counted yet.
    expect(spendCaps(ctx(b, new Date('2026-10-30T23:10:00.000Z'))).day).toMatchObject({ tokens: 0, exhausted: false });
    // With routine.timezone UTC the same instant is still Oct 30.
    expect(spendCaps(ctx(b, new Date('2026-10-30T23:10:00.000Z'), 'UTC'))).toMatchObject({ dayStart: '2026-10-30T00:00:00.000Z', day: { tokens: 1_000_000, exhausted: true } });
    // A figure that grows across midnight counts only its growth since midnight.
    usage('task-1', 'l1', 1_400_000, new Date('2026-10-30T23:30:00.000Z'));
    expect(spendCaps(ctx(b, new Date('2026-10-30T23:40:00.000Z'))).day.tokens).toBe(400_000);
  });

  it('warns at 50% and 80% of the daily token cap, not below and not at the cap', () => {
    const warn = (tokens: number, b: Partial<Budgets> = { dailyTokens: 10_000_000 }) => {
      db.exec("DELETE FROM events WHERE kind = 'usage'");
      usage('task-1', 'l1', tokens);
      return dayCapWarning(spendCaps(ctx({ ...off, ...b })));
    };
    expect(warn(4_900_000)).toBeNull();
    expect(warn(5_000_000)).toMatchObject({ threshold: 50, key: 'tokens:10000000:50', text: expect.stringMatching(/^Daily spend cap 50% reached: 5M of 10M tokens today \(Europe\/Berlin\)/) });
    expect(warn(8_100_000)).toMatchObject({ threshold: 80, key: 'tokens:10000000:80', text: expect.stringMatching(/change it with e\.g\. \/budget day 20M\.$/) });
    expect(warn(10_000_000)).toBeNull();
    // A USD cap never warns.
    expect(warn(2_000_000, { dailyUsd: 10 })).toBeNull();
  });

  it('the raise commands carry the unit of the reached cap and suggest more tokens than already spent', () => {
    usage('task-1', 'l1', 9_000_000); // ~$27
    const raise = (b: Partial<Budgets>, taskId?: string) => raiseCapText(spendCaps(ctx({ ...off, ...b })), taskId);
    expect(raise({ dailyTokens: 8_000_000 })).toBe('e.g. /budget day 16M');
    expect(raise({ taskTokens: 2_000_000, taskUsd: 5 }, 'task-1')).toBe('e.g. /budget task 16M');
    usage('task-2', 'l2', 400);
    expect(raise({ taskTokens: 400 }, 'task-2')).toBe('e.g. /budget task 800 tokens');
  });

  it('status says enforced when token caps are set and keeps the USD display', () => {
    usage('task-9', 'l9', 6_100_000);
    usage('task-2', 'l2', 1_000_000);
    expect(line({ dailyUsd: 40, taskUsd: 25, dailyTokens: 20_000_000, taskTokens: 4_000_000 })).toEqual([
      'spend caps (day from Europe/Berlin midnight): daily 7.1M of 20M tokens, ~$21.30 of $40; per-task 4M tokens, $25 (reached: task-9 6.1M tokens ~$18.30) (token caps enforced; USD not enforced: estimates at API prices)',
    ]);
    expect(line({ dailyTokens: 5_000_000 })).toEqual(['spend caps (day from Europe/Berlin midnight): daily 7.1M of 5M tokens (reached: new stages wait); per-task off (enforced)']);
    expect(line({ taskTokens: 4_000_000, taskUsd: 25 })).toEqual(['spend caps (day from Europe/Berlin midnight): daily off; per-task 4M tokens, $25 (reached: task-9 6.1M tokens ~$18.30) (token caps enforced; USD not enforced: estimates at API prices)']);
    const json = spendReport(ctx({ ...off, dailyTokens: 20_000_000 })).caps!;
    expect(json).toMatchObject({ timezone: 'Europe/Berlin', day: { capTokens: 20_000_000, tokens: 7_100_000, exhausted: false } });
  });
});
