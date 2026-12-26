// Options of `minions backlog create|update` in runtime mode (temp state, in-memory backlog; see harness.ts):
// `--job` with `minions work job` (docs/design/autonomy.md Decision 18.1), `--workflow` (configured names only, refused
// while the task has an active lease), `--regression-of` (Decision 29 point 4) and the coordinator's own ideas, which go
// to ready with no owner message on record (task-130).
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RuntimeDb } from '../../src/runtime/db.js';
import { recordOutcomes } from '../../src/runtime/outcomes.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { defaults } from '../helpers.js';
import { cliState, runCli } from './harness.js';

vi.mock('../../src/backlog/factory.js', async (orig) => (await import('./harness.js')).mockFactory(await orig()));

// One state for the file: the program keeps its first DB open for the whole process.
const state = cliState({ ...defaults(), workflows: { docs: ['engineer', 'reviewer'] }, communication: { ...defaults().communication, channel: 'telegram' } }, { 'goals.md': '## Elo\n' });

describe('job tasks on the CLI', () => {
  const SPEC = JSON.stringify({ command: 'make sprt', ref: 'base', wallMinutes: 240, exclusive: true });

  it('create --job refuses an invalid spec and a workflow beside it', async () => {
    const bad = await runCli(['backlog', 'create', '--title', 'X', '--job', '{"command":"x","ref":"base","wallMinutes":1}', '--key', 'job-bad']);
    expect(bad.body.error).toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/Invalid job spec: wallMinutes/) });
    const both = await runCli(['backlog', 'create', '--title', 'X', '--job', SPEC, '--workflow', 'default', '--key', 'job-both']);
    expect(both.body.error?.code).toBe('PRECONDITION');
  });

  it('create stores the spec and label job; work job start queues it, status lists it, cancel ends it', async () => {
    const c = await runCli(['backlog', 'create', '--title', 'SPRT of the new eval', '--job', SPEC, '--status', 'ready', '--key', 'job-1']);
    expect(c.code, c.out).toBe(0);
    const task = c.body.data!.task as { id: string; labels: string[]; job: unknown };
    expect(task.labels).toContain('job');
    expect(task.job).toEqual({ command: 'make sprt', ref: 'base', wallMinutes: 240, exclusive: true, restartable: true });

    const started = await runCli(['work', 'job', 'start', task.id]);
    expect(started.code, started.out).toBe(0);
    const job = started.body.data as { id: string; state: string; exclusive: boolean };
    expect(job).toMatchObject({ state: 'queued', exclusive: true });
    expect((await runCli(['work', 'job', 'start', task.id])).body.error?.code).toBe('CONFLICT');

    const status = (await runCli(['work', 'job', 'status'])).body.data as { jobs: { id: string; taskId: string }[] };
    expect(status.jobs.map((j) => [j.id, j.taskId])).toEqual([[job.id, task.id]]);
    expect((await runCli(['work', 'job', 'log', task.id])).body.data).toMatchObject({ id: job.id, log: '' });

    const cancelled = await runCli(['work', 'job', 'cancel', job.id, '--close']);
    expect(cancelled.body.data).toMatchObject({ id: job.id, state: 'cancelled' });
    expect(((await runCli(['backlog', 'show', task.id])).body.data as { status: string }).status).toBe('cancelled');
  });
});

describe('backlog --workflow', () => {
  it('create refuses an unconfigured workflow name', async () => {
    const r = await runCli(['backlog', 'create', '--title', 'X', '--workflow', 'research', '--key', 'wf-unknown']);
    expect(r.body.error).toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/Unknown workflow "research" \(configured: default, docs\)/) });
  });

  it('create stores the name; update is refused while a lease is active and applied after it ends', async () => {
    const c = await runCli(['backlog', 'create', '--title', 'Docs task', '--workflow', 'docs', '--status', 'ready', '--key', 'wf-docs']);
    expect(c.code, c.out).toBe(0);
    const task = c.body.data!.task as { id: string; workflow?: string; version: string };
    expect(task.workflow).toBe('docs');

    const shown = (await runCli(['backlog', 'show', task.id])).body.data as { workflow?: string; version: string };
    expect(shown.workflow).toBe('docs');

    const unknown = await runCli(['backlog', 'update', task.id, '--expected-version', shown.version, '--workflow', 'nope']);
    expect(unknown.body.error?.code).toBe('PRECONDITION');

    const db = new RuntimeDb(runtimePaths().db);
    try {
      db.exec(`INSERT INTO leases (id, task_id, role, attempt, holder, branch, config_revision, started_at, status)
        VALUES ('lease-wf', ?, 'engineer', 1, 'test', 'agent/x', 1, ?, 'active')`, task.id, new Date().toISOString());
      const refused = await runCli(['backlog', 'update', task.id, '--expected-version', shown.version, '--workflow', 'default']);
      expect(refused.code).toBe(4);
      expect(refused.body.error).toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/active stage/) });
      expect(((await runCli(['backlog', 'show', task.id])).body.data as { workflow?: string }).workflow).toBe('docs');

      // A non-workflow update is not affected by the lease check.
      const title = await runCli(['backlog', 'update', task.id, '--expected-version', shown.version, '--title', 'Docs task 2']);
      expect(title.code, title.out).toBe(0);
      const v2 = (title.body.data as { version: string; workflow?: string });
      expect(v2.workflow).toBe('docs');

      db.exec("UPDATE leases SET status = 'completed', ended_at = ? WHERE id = 'lease-wf'", new Date().toISOString());
      const ok = await runCli(['backlog', 'update', task.id, '--expected-version', v2.version, '--workflow', 'default']);
      expect(ok.code, ok.out).toBe(0);
      // An explicit 'default' is stored as the name (it resolves to the default workflow).
      expect((ok.body.data as { workflow?: string }).workflow).toBe('default');
    } finally { db.close(); }
  });
});

describe('backlog --regression-of', () => {
  type Shown = { id: string; version: string; labels: string[]; regressionOf?: string };
  const create = async (key: string, ...args: string[]) => runCli(['backlog', 'create', '--title', key, '--key', key, ...args]);
  const created = async (key: string, ...args: string[]) => {
    const r = await create(key, ...args);
    expect(r.code, r.out).toBe(0);
    return r.body.data!.task as Shown;
  };
  const show = async (id: string) => (await runCli(['backlog', 'show', id])).body.data as unknown as Shown;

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

describe('backlog update|create on agent ideas: no caps', () => {
  const create = async (key: string, extra: string[] = []) => {
    const r = await runCli(['backlog', 'create', '--title', `Idea ${key}`, '--provenance', 'agent-hypothesis', '--key', key, ...extra]);
    expect(r.code, r.out).toBe(0);
    return (r.body.data as { task: { id: string } }).task.id;
  };
  const show = async (id: string) => (await runCli(['backlog', 'show', id])).body.data as { status: string; version: string };
  const toReady = async (id: string, extra: string[] = []) => runCli(['backlog', 'update', id, '--expected-version', (await show(id)).version, '--status', 'ready', ...extra]);

  it('moves more ideas to ready than any old cap allowed, and to changes-requested', async () => {
    const ids: string[] = [];
    for (const k of ['idea-a', 'idea-b', 'idea-c', 'idea-d', 'idea-e']) ids.push(await create(k));
    for (const id of ids.slice(0, 4)) {
      const r = await toReady(id);
      expect(r.code, r.out).toBe(0);
      expect((await show(id)).status).toBe('ready');
    }
    const cr = await runCli(['backlog', 'update', ids[4]!, '--expected-version', (await show(ids[4]!)).version, '--status', 'changes-requested']);
    expect(cr.code, cr.out).toBe(0);
    expect((await show(ids[4]!)).status).toBe('changes-requested');
    const db = new RuntimeDb(join(state.dir, 'minions.db'));
    try { expect(db.all('SELECT kind FROM events WHERE kind LIKE ?', 'auto-promote%')).toEqual([]); } finally { db.close(); }
  });

  it('creates an agent idea directly as ready', async () => {
    const r = await runCli(['backlog', 'create', '--title', 'Direct', '--provenance', 'agent-hypothesis', '--status', 'ready', '--key', 'idea-direct']);
    expect(r.code, r.out).toBe(0);
    expect((await show((r.body.data as { task: { id: string } }).task.id)).status).toBe('ready');
  });

  it('--owner-approved is still accepted, as a no-op', async () => {
    const id = await create('idea-owner');
    const r = await toReady(id, ['--owner-approved']);
    expect(r.code, r.out).toBe(0);
    expect((await show(id)).status).toBe('ready');
    const c = await runCli(['backlog', 'create', '--title', 'Owner flag', '--provenance', 'agent-hypothesis', '--status', 'ready', '--owner-approved', '--key', 'idea-owner-create']);
    expect(c.code, c.out).toBe(0);
  });
});
