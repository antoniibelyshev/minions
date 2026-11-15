// `minions backlog create --job` and `minions work job start|status|log|cancel` in runtime mode (temp state,
// in-memory backlog): the spec is validated and stored on the task with label job; the job is queued, listed and
// cancelled through the CLI (docs/design/autonomy.md Decision 18.1).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaults } from '../helpers.js';
import { runCli } from './harness.js';

vi.mock('../../src/backlog/factory.js', async (orig) => (await import('./harness.js')).mockFactory(await orig()));

let state: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['MINIONS_RUNTIME', 'MINIONS_STATE_DIR', 'MINIONS_CONFIG'] as const;

beforeAll(() => {
  state = mkdtempSync(join(tmpdir(), 'minions-jobcli-'));
  for (const k of ENV) saved[k] = process.env[k];
  const config = join(state, 'config.json');
  writeFileSync(config, JSON.stringify(defaults()));
  Object.assign(process.env, { MINIONS_RUNTIME: 'container', MINIONS_STATE_DIR: state, MINIONS_CONFIG: config });
});
afterAll(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(state, { recursive: true, force: true });
});

const body = (out: string) => JSON.parse(out) as { ok: boolean; data?: Record<string, any>; error?: { code: string; message: string } };
const SPEC = JSON.stringify({ command: 'make sprt', ref: 'base', wallMinutes: 240, exclusive: true });

describe('job tasks on the CLI', () => {
  it('create --job refuses an invalid spec and a workflow beside it', async () => {
    const bad = await runCli(['backlog', 'create', '--title', 'X', '--job', '{"command":"x","ref":"base","wallMinutes":1}', '--key', 'job-bad']);
    expect(body(bad.out).error).toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/Invalid job spec: wallMinutes/) });
    const both = await runCli(['backlog', 'create', '--title', 'X', '--job', SPEC, '--workflow', 'default', '--key', 'job-both']);
    expect(body(both.out).error?.code).toBe('PRECONDITION');
  });

  it('create stores the spec and label job; work job start queues it, status lists it, cancel ends it', async () => {
    const c = await runCli(['backlog', 'create', '--title', 'SPRT of the new eval', '--job', SPEC, '--status', 'ready', '--key', 'job-1']);
    expect(c.code, c.out).toBe(0);
    const task = body(c.out).data!.task as { id: string; labels: string[]; job: unknown };
    expect(task.labels).toContain('job');
    expect(task.job).toEqual({ command: 'make sprt', ref: 'base', wallMinutes: 240, exclusive: true, restartable: true });

    const started = await runCli(['work', 'job', 'start', task.id]);
    expect(started.code, started.out).toBe(0);
    const job = body(started.out).data as { id: string; state: string; exclusive: boolean };
    expect(job).toMatchObject({ state: 'queued', exclusive: true });
    expect(body((await runCli(['work', 'job', 'start', task.id])).out).error?.code).toBe('CONFLICT');

    const status = body((await runCli(['work', 'job', 'status'])).out).data as { jobs: { id: string; taskId: string }[] };
    expect(status.jobs.map((j) => [j.id, j.taskId])).toEqual([[job.id, task.id]]);
    expect(body((await runCli(['work', 'job', 'log', task.id])).out).data).toMatchObject({ id: job.id, log: '' });

    const cancelled = await runCli(['work', 'job', 'cancel', job.id, '--close']);
    expect(body(cancelled.out).data).toMatchObject({ id: job.id, state: 'cancelled' });
    expect((body((await runCli(['backlog', 'show', task.id])).out).data as { status: string }).status).toBe('cancelled');
  });
});
