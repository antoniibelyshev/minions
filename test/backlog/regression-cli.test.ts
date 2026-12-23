// `minions backlog create|update --regression-of` in runtime mode (temp state, in-memory backlog): the cause is
// validated, stored and labelled, and `backlog goals` counts it (docs/design/autonomy.md Decision 29 point 4).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RuntimeDb } from '../../src/runtime/db.js';
import { recordOutcomes } from '../../src/runtime/outcomes.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { defaults } from '../helpers.js';
import { runCli } from './harness.js';

// The CLI runs in-process against an in-memory backlog (no Backlog.md subprocess); see harness.ts.
vi.mock('../../src/backlog/factory.js', async (orig) => (await import('./harness.js')).mockFactory(await orig()));

let state: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['MINIONS_RUNTIME', 'MINIONS_STATE_DIR', 'MINIONS_CONFIG'] as const;

beforeAll(() => {
  state = mkdtempSync(join(tmpdir(), 'minions-regcli-'));
  for (const k of ENV) saved[k] = process.env[k];
  const config = join(state, 'config.json');
  writeFileSync(join(state, 'goals.md'), '## Elo\n');
  writeFileSync(config, JSON.stringify(defaults()));
  Object.assign(process.env, { MINIONS_RUNTIME: 'host', MINIONS_STATE_DIR: state, MINIONS_CONFIG: config });
});
afterAll(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(state, { recursive: true, force: true });
});

type Shown = { id: string; version: string; labels: string[]; regressionOf?: string };
const create = async (key: string, ...args: string[]) => runCli(['backlog', 'create', '--title', key, '--key', key, ...args]);
const created = async (key: string, ...args: string[]) => {
  const r = await create(key, ...args);
  expect(r.code, r.out).toBe(0);
  return r.body.data!.task as Shown;
};
const show = async (id: string) => (await runCli(['backlog', 'show', id])).body.data as unknown as Shown;

describe('backlog --regression-of', () => {
  it('create links a done or merging cause and adds the label; show prints it', async () => {
    const done = await created('cause-done', '--status', 'done');
    const merging = await created('cause-merging', '--status', 'merging');
    const fix = await created('fix-1', '--label', 'bug', '--regression-of', done.id.toUpperCase());
    expect(await show(fix.id)).toMatchObject({ regressionOf: done.id, labels: ['bug', 'regression'] });
    expect((await created('fix-2', '--regression-of', merging.id)).regressionOf).toBe(merging.id);
  });

  it('refuses a cause that does not exist or has not landed, and creates nothing', async () => {
    const open = await created('cause-open', '--status', 'ready');
    expect((await create('fix-bad', '--regression-of', 'task-999')).body.error?.code).toBe('NOT_FOUND');
    expect((await create('fix-bad', '--regression-of', open.id)).body.error).toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/is ready/) });
    const { tasks } = (await runCli(['backlog', 'list'])).body.data as { tasks: { title: string }[] };
    expect(tasks.map((t) => t.title)).not.toContain('fix-bad');
  });

  it('update links it, keeping the other labels, and refuses a self-reference', async () => {
    const cause = await created('cause-3', '--status', 'done');
    const fix = await created('fix-3', '--label', 'bug', '--status', 'done');
    const self = await runCli(['backlog', 'update', fix.id, '--expected-version', fix.version, '--regression-of', fix.id]);
    expect(self.body.error).toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/itself/) });
    const ok = await runCli(['backlog', 'update', fix.id, '--expected-version', fix.version, '--regression-of', cause.id]);
    expect(ok.code, ok.out).toBe(0);
    expect(await show(fix.id)).toMatchObject({ regressionOf: cause.id, labels: ['bug', 'regression'] });
  });

  it('backlog goals counts a fix filed after the cause was recorded', async () => {
    const cause = await created('cause-4', '--status', 'done');
    const db = new RuntimeDb(runtimePaths().db);
    try {
      db.addEvent('x', cause.id);
      expect(recordOutcomes(db, [cause as unknown as { id: string; status: string }], new Date())).toEqual([cause.id]);
    } finally { db.close(); }
    const outcomes = async () => ((await runCli(['backlog', 'goals'])).body.data as { retro: { outcomes: unknown } }).retro.outcomes;
    expect(await outcomes()).toMatchObject({ regressions: 0, regressionRate: 0, periodicFailures: 0 });
    await created('fix-4', '--regression-of', cause.id);
    expect(await outcomes()).toMatchObject({ regressions: 1, regressionRate: 1 });
  });
});
