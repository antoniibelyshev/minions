// `minions backlog goals` (docs/design/autonomy.md Decision 16): the owner's goals as the runtime sees them (the host's
// copy next to the config), the coordinator's marks, the "nothing worthwhile left" record and the retrospective
// (runtime mode, temp state, an in-memory backlog in place of Backlog.md).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { humanGoalsList } from '../../src/backlog/commands.js';
import { openDb } from '../../src/runtime/db.js';
import { readGoalsState } from '../../src/runtime/goals.js';
import { recordIdle, type IdleState } from '../../src/runtime/idle.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { defaults } from '../helpers.js';
import { runCli as cli } from './harness.js';

vi.mock('../../src/backlog/factory.js', async (orig) => (await import('./harness.js')).mockFactory(await orig()));

let state: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['MINIONS_RUNTIME', 'MINIONS_STATE_DIR', 'MINIONS_CONFIG'] as const;

beforeAll(() => {
  state = mkdtempSync(join(tmpdir(), 'minions-goals-cli-'));
  for (const k of ENV) saved[k] = process.env[k];
  const config = join(state, 'config.json');
  writeFileSync(config, JSON.stringify(defaults()));
  Object.assign(process.env, { MINIONS_RUNTIME: 'host', MINIONS_STATE_DIR: state, MINIONS_CONFIG: config });
});
afterAll(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(state, { recursive: true, force: true });
});

type View = { present: boolean; path: string; goals: { id: string; status: string; fileStatus: string; measure: string | null; body: string }[]; counts: Record<string, number>; exhausted: unknown; retro: { due: boolean; doneSince: number; last?: { at: string } | null } | null; idle: Idle | null };
type Idle = { since: string; minutes: Record<string, number>; intervals: { startedAt: string; endedAt: string | null; reason: string; minutes: number }[] };
const MIN = 60_000;
const idle = (reason: IdleState['reason']): IdleState => ({ reason, openGoals: 1, detail: { goals: { 'win-more-games': reason === 'paused' ? 'pending' : reason as never } } });
/** Writes idle transitions into the runtime DB at the given times (null closes the open interval). */
const writeIdle = (steps: [IdleState['reason'] | null, Date][]) => {
  const db = openDb(runtimePaths().db);
  try { for (const [r, at] of steps) recordIdle(db, r ? idle(r) : null, at); } finally { db.close(); }
};
const view = async () => { const r = await cli(['backlog', 'goals']); expect(r.code, r.out).toBe(0); return r.body.data as View; };

describe('backlog goals', () => {
  it('without a goals file: present false, and idle cannot be recorded', async () => {
    expect(await view()).toMatchObject({ present: false, goals: [], path: join(state, 'goals.md'), idle: null });
    const r = await cli(['backlog', 'goals', 'record', 'idle', '--reason', 'x']);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/no goals file/);
  });

  it('lists the goals with body and measure; set marks one and the file status still shows', async () => {
    writeFileSync(join(state, 'goals.md'), '## Win more games\nMeasure: 55% vs level 5\n\nDetails here.\n\n## Faster search\nStatus: paused\n');
    const v = await view();
    expect(v.goals.map((g) => [g.id, g.status, g.measure])).toEqual([['win-more-games', 'open', '55% vs level 5'], ['faster-search', 'paused', null]]);
    expect(v.goals[0]!.body).toContain('Details here.');
    expect(v.retro).toMatchObject({ due: false, doneSince: 0 });

    const set = await cli(['backlog', 'goals', 'set', 'win-more-games', 'done', '--reason', '57% over 400 games']);
    expect(set.code, set.out).toBe(0);
    expect(set.body.data).toEqual({ id: 'win-more-games', status: 'done', fileStatus: 'open' });
    expect((await view()).goals[0]).toMatchObject({ status: 'done', fileStatus: 'open' });
    expect((await view()).retro).toMatchObject({ due: true }); // a goal marked done since the last retrospective
    // Setting it back to the file's own status drops the mark.
    expect((await cli(['backlog', 'goals', 'set', 'win-more-games', 'open', '--reason', 'regressed'])).code).toBe(0);
    expect(readGoalsState(state).marks).toEqual({});

    expect((await cli(['backlog', 'goals', 'set', 'nope', 'done', '--reason', 'x'])).body).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', message: 'No goal "nope".' } });
    expect((await cli(['backlog', 'goals', 'set', 'win-more-games', 'finished', '--reason', 'x'])).out).toMatch(/Invalid status/);
  });

  it('record idle holds until the goals change; record retro resets the retrospective count', async () => {
    expect((await cli(['backlog', 'goals', 'record', 'idle', '--reason', 'every next step needs the owner'])).code).toBe(0);
    expect((await view()).exhausted).toMatchObject({ reason: 'every next step needs the owner' });
    writeFileSync(join(state, 'goals.md'), '## Win more games\nMeasure: 60% vs level 5\n');
    expect((await view()).exhausted).toBeNull();

    expect((await cli(['backlog', 'create', '--title', 'Done one', '--status', 'done', '--key', 'k1'])).code).toBe(0);
    expect((await view()).retro).toMatchObject({ doneSince: 1 });
    expect((await cli(['backlog', 'goals', 'record', 'retro', '--reason', 'two flaky tests filed'])).code).toBe(0);
    expect((await view()).retro).toMatchObject({ doneSince: 0, due: false });
    expect(readGoalsState(state).log.map((l) => l.what)).toEqual(['set done', 'set open', 'record idle', 'record retro']);
  });

  it('shows the host-written fleet snapshot; null when it is absent or malformed', async () => {
    const fleet = async () => ((await cli(['backlog', 'goals'])).body.data as { fleet: unknown }).fleet;
    const file = join(state, 'fleet-outcomes.json');
    expect(await fleet()).toBeNull();
    const snapshot = { version: 1, writtenAt: '2026-12-23T10:00:00.000Z', projects: [{ projectId: 'p', name: 'shop', reachable: false, sinceReview: null, last30Days: null, experiments: [], controlExperiments: [], error: 'not running' }] };
    writeFileSync(file, JSON.stringify(snapshot));
    expect(await fleet()).toEqual(snapshot);
    for (const bad of ['{"version":1', '{"version":1,"writtenAt":"x","projects":{}}']) { writeFileSync(file, bad); expect(await fleet()).toBeNull(); }
    rmSync(file);
  });

  it('record review stores the mark with the tasks landed since the one before; goals and status show the next review', async () => {
    const land = (id: string, at: string) => {
      const db = openDb(runtimePaths().db);
      try {
        db.exec(`INSERT INTO task_outcomes (task_id, outcome, recorded_at, ended_at, wall_ms, tokens, attempts, repair_cycles, holds, questions, integration_retries)
          VALUES (?, 'landed', ?, ?, 0, 0, 1, 0, 0, 0, 0)`, id, at, at);
      } finally { db.close(); }
    };
    const review = async () => ((await cli(['backlog', 'goals'])).body.data as { review: unknown }).review as { last: unknown; dueAt: string | null; landedSince: number; outcomes: { count: number } };
    const config = process.env.MINIONS_CONFIG!;
    writeFileSync(config, JSON.stringify({ ...defaults(), routine: { enabled: true } }));
    try {
      land('task-901', '2026-01-01T00:00:00.000Z');
      land('task-902', '2026-01-02T00:00:00.000Z');
      expect(await review()).toMatchObject({ last: null, landedSince: 2, outcomes: { count: 2 } });

      const finding = 'docs/process/findings/0001-2026-01-05.md';
      const r = await cli(['backlog', 'goals', 'record', 'review', '--finding', finding]);
      expect(r.code, r.out).toBe(0);
      const mark = readGoalsState(state).review!;
      expect(mark).toEqual({ at: expect.any(String), landed: 2, finding });
      expect(r.body.data).toEqual({ recorded: 'review', ...mark });
      const v = await review();
      expect(v).toMatchObject({ last: mark, landedSince: 0 });
      const days = (Date.parse(v.dueAt!) - Date.parse(mark.at)) / 86_400_000;
      expect(days).toBeGreaterThan(6);
      expect(days).toBeLessThan(8);

      expect((await cli(['backlog', 'goals', 'record', 'review'])).code).toBe(0); // the finding is optional
      expect(readGoalsState(state).review).toMatchObject({ landed: 0, finding: null });
    } finally { writeFileSync(config, JSON.stringify(defaults())); }
    expect((await cli(['backlog', 'goals', 'record', 'retro'])).out).toMatch(/`record retro` needs --reason/);
    expect((await cli(['backlog', 'goals', 'record', 'retro', '--reason', 'x', '--finding', 'y'])).out).toMatch(/--finding is only used/);
  });

  it('record blocked compute asks the owner once; record idle never covers the blocked goal; answer applies the choice', async () => {
    writeFileSync(join(state, 'goals.md'), '## Elo gain\nMeasure: +20 Elo\n\n## Docs\n');
    const job = JSON.stringify({ command: 'scripts/sprt.sh', ref: 'base', wallMinutes: 240, exclusive: true });
    const r = await cli(['backlog', 'goals', 'record', 'blocked', 'elo-gain', '--reason', 'compute', '--detail', 'a 4 h SPRT', '--job', job, '--job-title', 'SPRT']);
    expect(r.code, r.out).toBe(0);
    expect(r.body.data).toMatchObject({ goalId: 'elo-gain', reason: 'compute', skipped: false, poll: { created: true } });
    expect((await cli(['backlog', 'goals', 'record', 'blocked', 'elo-gain', '--reason', 'compute', '--detail', 'x'])).out).toMatch(/needs the job/);
    expect((await cli(['backlog', 'goals', 'record', 'blocked', 'elo-gain', '--reason', 'later', '--detail', 'x'])).out).toMatch(/Invalid reason/);

    const idle = await cli(['backlog', 'goals', 'record', 'idle', '--reason', 'docs are fine']);
    expect(idle.body.data).toMatchObject({ exhausted: ['docs'], blocked: ['elo-gain'] });
    const v = (await cli(['backlog', 'goals'])).body.data as { exhaustedGoals: string[]; blocked: { goalId: string }[] };
    expect(v.exhaustedGoals).toEqual(['docs']);
    expect(v.blocked.map((b) => b.goalId)).toEqual(['elo-gain']);

    const a = await cli(['backlog', 'goals', 'answer', 'elo-gain', 'run-now']);
    expect(a.code, a.out).toBe(0);
    expect(a.body.data).toMatchObject({ choice: 'run-now', created: true, task: { status: 'ready' } });
    expect((await cli(['backlog', 'goals', 'answer', 'elo-gain', 'later'])).out).toMatch(/Invalid choice/);
  });

  it('idle with open goals: per reason since the last retrospective (intervals clipped to it), newest first, and the human line', async () => {
    // Before the retrospective just recorded: entirely excluded from the window.
    writeIdle([['paused', new Date('2024-01-01T00:00:00Z')], ['exhausted', new Date('2024-01-01T01:30:00Z')], [null, new Date('2024-01-01T02:15:00Z')]]);
    const retroAt = readGoalsState(state).retro!.at;
    const t = Date.parse(retroAt);
    // pending spans the retrospective (30 min before, 20 after): only the 20 after count; then 75 min blocked-owner
    // (closed, so the wall clock does not matter).
    writeIdle([['pending', new Date(t - 30 * MIN)], ['blocked-owner', new Date(t + 20 * MIN)], [null, new Date(t + 95 * MIN)]]);
    const v = await view();
    expect(v.retro?.last?.at).toBe(retroAt);
    expect(v.idle!.since).toBe(retroAt);
    expect(v.idle!.minutes).toEqual({ pending: 20, 'blocked-owner': 75 });
    expect(v.idle!.intervals.map((i) => [i.reason, i.minutes])).toEqual([['blocked-owner', 75], ['pending', 20]]);
    expect(humanGoalsList(v as never)).toContain('idle with open goals since the last retrospective: blocked-owner 1h15m, pending 0h20m');
  });
});

describe('backlog goals idle before any retrospective', () => {
  it('counts from the epoch: every interval, per reason', async () => {
    // A fresh state dir with a goals file and no retrospective.
    const prev = process.env.MINIONS_STATE_DIR;
    const fresh = mkdtempSync(join(tmpdir(), 'minions-goals-idle-'));
    process.env.MINIONS_STATE_DIR = fresh;
    try {
      writeFileSync(join(fresh, 'goals.md'), '## Win more games\n');
      writeIdle([['paused', new Date('2024-01-01T00:00:00Z')], ['exhausted', new Date('2024-01-01T01:30:00Z')], [null, new Date('2024-01-01T02:15:00Z')]]);
      const v = await view();
      expect(v.retro?.last ?? null).toBeNull();
      expect(v.idle!.since).toBe(new Date(0).toISOString());
      expect(v.idle!.minutes).toEqual({ paused: 90, exhausted: 45 });
      expect(v.idle!.intervals.map((i) => [i.reason, i.startedAt, i.endedAt])).toEqual([
        ['exhausted', '2024-01-01T01:30:00.000Z', '2024-01-01T02:15:00.000Z'],
        ['paused', '2024-01-01T00:00:00.000Z', '2024-01-01T01:30:00.000Z'],
      ]);
      expect(humanGoalsList(v as never)).toContain('idle with open goals since the last retrospective: paused 1h30m, exhausted 0h45m');
    } finally {
      process.env.MINIONS_STATE_DIR = prev;
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});
