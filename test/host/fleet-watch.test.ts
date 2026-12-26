// The fleet watch's evaluation (docs/design/multi-project.md part 7), from canned `status --json` answers through the
// real collection to the breaches. No runtime, no subprocess.
import { describe, expect, it } from 'vitest';
import type { RunResult } from '../../src/core/exec.js';
import { fleetBreaches, FLEET_SUMMARY_MAX_BYTES } from '../../src/host/fleet-watch.js';
import { collectStatusAll, type StatusAllRow } from '../../src/host/status-all.js';

const MONTH = '2026-11-26T00:00:00.000Z';
const REVIEW = '2026-12-20T08:00:00.000Z';
const RED_AT = '2026-12-25T03:00:00.000Z';
const TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const figures = { since: MONTH, landed: 20, medianTokens: 1, medianWallMs: 1, repairRate: 0.3, holds: 5, integrationRetries: 2, regressions: 0 };
const fleet = (recent: object = {}, base: object = {}) => ({
  sinceReview: { ...figures, since: REVIEW, landed: 5, holds: 1, integrationRetries: 0, ...recent }, last30Days: { ...figures, ...base }, experiments: [], controlExperiments: [],
});
const integration = (over: object = {}) => ({ base: 'abc', halted: null, problems: [], lock: { state: 'live', pid: 7, at: MONTH }, current: null, queue: [], ...over });
const STALE = { lock: { state: 'stale', pid: 7, at: MONTH }, queue: [{ taskId: 'task-1' }] };
const healthy = { paused: { intake: false, starts: false }, draining: null, dispatcher: 'live', periodic: { base: 'abc', at: RED_AT, outcome: 'passed' }, integration: integration(), fleet: fleet() };

const answer = (data: object): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' });
type State = 'running' | 'stopped' | 'unknown';
async function row(r: RunResult | Error | null, state: State = 'running', name = 'chess-bot'): Promise<StatusAllRow> {
  const report = await collectStatusAll({
    projects: async () => [{ projectId: 'p1', name, repoPath: '/repo', runtime: 'host' }],
    status: async () => { if (r instanceof Error) throw r; return r; },
    runState: async () => (state === 'unknown' ? { state, reason: 'no tmux' } : { state }),
  });
  return report.projects[0]!;
}
/** The breaches of a status that is healthy but for `over`, the same in two collections. */
async function breaches(over: object, state?: State) {
  const r = await row(answer({ ...healthy, ...over }), state);
  return fleetBreaches([r], [r]);
}
const causes = async (over: object, state?: State) => (await breaches(over, state)).map((b) => b.cause);

const FAULTS = {
  'periodic-red': { periodic: { base: 'abc', at: RED_AT, outcome: 'red' } },
  'integration-halted': { integration: integration({ ...STALE, halted: { at: REVIEW, reason: `main moved ${TOKEN}`, base: null, expected: null } }) },
  'integration-blocked': { integration: integration(STALE) },
  'dispatcher-stale': { dispatcher: 'stale' },
  'repair-rate': { fleet: fleet({ repairRate: 0.7 }, { repairRate: 0.5 }) }, // 0.7 - 0.5 < 0.2 in floating point
  'integration-retries': { fleet: fleet({ integrationRetries: 2 }, { integrationRetries: 4 }) },
  holds: { fleet: fleet({ holds: 5 }, { holds: 10 }) },
  regressions: { fleet: fleet({ regressions: 2 }, { regressions: 2 }) },
};

describe('fleet watch breaches', () => {
  it.each([
    ['periodic-red', RED_AT, `the run of ${RED_AT} is red`],
    ['integration-halted', undefined, `halted since ${REVIEW}: main moved gh*_[REDACTED]`],
    ['integration-blocked', undefined, `stale integration lock (pid 7 since ${MONTH}), 1 waiting`],
    ['dispatcher-stale', undefined, 'the dispatcher lock is stale'],
    ['repair-rate', REVIEW, `0.70 since ${REVIEW} (30 days: 0.50; 5 landed)`],
    ['integration-retries', REVIEW, `2 over 5 landed since ${REVIEW} (30 days: 4 over 20 landed)`],
    ['holds', REVIEW, `5 over 5 landed since ${REVIEW} (30 days: 10 over 20 landed)`],
    ['regressions', REVIEW, `2 over 5 landed since ${REVIEW} (30 days: 2 over 20 landed)`],
  ] as const)('%s alone, with its numbers; none when the project is stopped or its state is unknown', async (cause, stamp, text) => {
    expect(await breaches(FAULTS[cause])).toEqual([{ projectId: 'p1', cause, ...(stamp ? { stamp } : {}), summary: `Fleet watch: ${cause} in chess-bot: ${text}` }]);
    expect(await breaches(FAULTS[cause], 'stopped')).toEqual([]);
    expect(await breaches(FAULTS[cause], 'unknown')).toEqual([]);
  });

  it('status-error: the session runs but the status failed, was late or malformed; a stopped project is no fault', async () => {
    for (const r of [new Error('no answer within 15 s'), { code: 3, stdout: 'oops', stderr: 'database is locked' }]) {
      expect(fleetBreaches([await row(r)])).toEqual([{ projectId: 'p1', cause: 'status-error', summary: expect.stringMatching(/in chess-bot: .*(no answer within 15 s|exit 3: database is locked)/) }]);
      expect(fleetBreaches([await row(r, 'stopped')])).toEqual([]);
    }
    expect(fleetBreaches([await row(null, 'stopped')])).toEqual([]);
  });

  it('status-error: a late project whose session runs is asked once more, with the longer limit; slow is no breach, no answer twice is one', async () => {
    const collect = async (answers: (RunResult | 'never')[], state: State = 'running') => {
      const limits: number[] = [];
      const { projects } = await collectStatusAll({
        projects: async () => [{ projectId: 'p1', name: 'chess-bot', repoPath: '/repo', runtime: 'host' }],
        status: (_p, ms) => { const a = answers[limits.push(ms) - 1]!; return a === 'never' ? new Promise(() => {}) : Promise.resolve(a); },
        runState: async () => (state === 'unknown' ? { state, reason: 'no tmux' } : { state }),
      }, { timeoutMs: 10, retryTimeoutMs: 20 });
      return { limits, row: projects[0]!, causes: fleetBreaches(projects).map((b) => b.cause) };
    };
    const killed: RunResult = { code: 124, stdout: '', stderr: '', timedOut: true };
    for (const first of ['never', killed] as const) {
      const slow = await collect([first, answer(healthy)]);
      expect(slow).toMatchObject({ limits: [10, 20], causes: [], row: { reachable: true, running: true } });
      expect(slow.row.error).toBeUndefined();
    }
    expect(await collect(['never', 'never'])).toMatchObject({ limits: [10, 20], causes: ['status-error'], row: { reachable: false, error: expect.stringMatching(/timed out/) } });
    expect(await collect([{ code: 3, stdout: '', stderr: 'broken' }])).toMatchObject({ limits: [10], causes: ['status-error'] });
    for (const state of ['stopped', 'unknown'] as const) expect(await collect(['never'], state)).toMatchObject({ limits: [10], causes: [], row: { reachable: false } });
  });

  it('a healthy project and a runtime without the new fields have none', async () => {
    expect(await breaches({})).toEqual([]);
    const old = await row(answer({ integration: STALE }));
    expect(fleetBreaches([old], [old])).toEqual([]);
  });

  it('metrics: nothing below 5 landed tasks, just below a limit, or against equal figures', async () => {
    const worse = { repairRate: 0.9, integrationRetries: 9, holds: 9, regressions: 2 };
    expect(await causes({ fleet: fleet({ ...worse, landed: 4 }) })).toEqual([]);
    expect(await causes({ fleet: fleet(worse) })).toEqual(['repair-rate', 'integration-retries', 'holds', 'regressions']);
    for (const [recent, base] of [
      [{ repairRate: 0.69 }, { repairRate: 0.5 }], [{ repairRate: 0.49 }, { repairRate: 0.1 }],
      [{ integrationRetries: 2 }, { integrationRetries: 5 }], [{ integrationRetries: 1 }, { integrationRetries: 1 }],
      [{ holds: 5 }, { holds: 11 }], [{ holds: 4 }, { holds: 4 }], [{ regressions: undefined }, {}],
      [{ regressions: 1 }, { regressions: 0 }], [{ regressions: 2 }, { regressions: 8 }],
    ]) expect(await causes({ fleet: fleet(recent, base) }), JSON.stringify(recent)).toEqual([]);
    const same = { landed: 20, repairRate: 0.9, integrationRetries: 9, holds: 9, regressions: 0 };
    expect(await causes({ fleet: fleet(same, same) })).toEqual([]);
    // No review in the last 30 days: the recent window contains the base, so nothing is compared.
    expect(await causes({ fleet: fleet({ ...worse, since: MONTH }) })).toEqual([]);
  });

  it('regressions: relative to the 30-day rate, and never a single one', async () => {
    const base = { landed: 35, regressions: 1 };
    expect(await causes({ fleet: fleet({ landed: 27, regressions: 1 }, base) })).toEqual([]);
    expect(await causes({ fleet: fleet({ landed: 20, regressions: 3 }, base) })).toEqual(['regressions']);
  });

  it('the two lock causes need two collections in a row; the lock blocks nothing while starts are paused, a drain runs or nothing waits', async () => {
    const faulty = await row(answer({ ...healthy, ...FAULTS['integration-blocked'], dispatcher: 'none' }));
    const fine = await row(answer(healthy));
    expect(fleetBreaches([faulty], [faulty]).map((b) => b.cause)).toEqual(['integration-blocked', 'dispatcher-stale']);
    for (const previous of [undefined, [fine], [{ ...faulty, running: false }], [{ ...faulty, projectId: 'p2' }]]) expect(fleetBreaches([faulty], previous)).toEqual([]);
    expect(await causes({ integration: integration({ ...STALE, queue: [] }) })).toEqual([]);
    expect(await causes({ integration: integration({ ...STALE, queue: [], current: { taskId: 'task-1' } }) })).toEqual(['integration-blocked']);
    expect(await causes({ ...FAULTS['integration-blocked'], paused: { intake: false, starts: true } })).toEqual([]);
    expect(await causes({ ...FAULTS['integration-blocked'], draining: { reason: 'upgrade' } })).toEqual([]);
  });

  it('masks a token before each cut of the status error and keeps the summary within its size', async () => {
    const late = await row(new Error(`${'x'.repeat(190)} ${TOKEN}`)); // over the 200 character cut
    const tail = await row({ code: 1, stdout: '', stderr: `${TOKEN} ${'x '.repeat(50)}` }); // over the last 120 characters
    for (const r of [late, tail]) {
      expect(r.error).toContain('x');
      expect(r.error).not.toMatch(/ghp_|A1b2|Q7r8/);
    }
    const [wide] = fleetBreaches([await row(answer({ ...healthy, ...FAULTS['periodic-red'] }), 'running', '界'.repeat(200))]);
    expect(Buffer.byteLength(wide!.summary)).toBeLessThanOrEqual(FLEET_SUMMARY_MAX_BYTES);
    expect(wide!.summary).toContain(RED_AT);
    const halt = { at: REVIEW, reason: '界'.repeat(200) };
    const [long] = await breaches({ integration: integration({ halted: halt }) });
    expect(Buffer.byteLength(long!.summary)).toBeLessThanOrEqual(FLEET_SUMMARY_MAX_BYTES);
    expect(long!.summary).not.toContain('\uFFFD');
  });
});
