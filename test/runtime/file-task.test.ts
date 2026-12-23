// The runtime side of the cross-project work (docs/design/multi-project.md part 6): the `file-task` request, the
// `report-to` route of a result, and this project's facts for the fleet snapshot.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../src/backlog/types.js';
import { listChangeRequests, markChangeRequest } from '../../src/runtime/change-requests.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { filedDescription, recordFileTask, reportToOf } from '../../src/runtime/file-task.js';
import { fleetFacts } from '../../src/runtime/fleet.js';
import { goalsStatePath } from '../../src/runtime/goals.js';
import { MemoryBacklog, runCli } from '../backlog/harness.js';
import { defaults } from '../helpers.js';
import { tmp } from './fixtures.js';

vi.mock('../../src/backlog/factory.js', async (orig) => (await import('../backlog/harness.js')).mockFactory(await orig()));

const LAB = 'aaaaaaaa-1111-4111-8111-111111111111';
const TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
let db: RuntimeDb;
let state: string;
beforeEach(() => { state = tmp('minions-file-task-'); db = new RuntimeDb(join(state, 'minions.db')); });
afterEach(() => { db.close(); vi.unstubAllEnvs(); });

const input = (over: Record<string, unknown> = {}) => ({ project: 'shop', title: 'Try sonnet', description: 'Hypothesis.', labels: ['experiment'], acceptanceCriteria: ['a record'], key: 'h1', ...over });

describe('file-task request', () => {
  it('is stored masked, never replaces another one, and shows its outcome with --all', () => {
    const a = recordFileTask(db, LAB, input({ description: `use ${TOKEN}` }));
    const b = recordFileTask(db, LAB, input({ key: 'h2', provenance: 'user-decision' }));
    expect(a.payload).toMatchObject({ project: 'shop', key: 'h1', provenance: 'agent-hypothesis' });
    expect(JSON.stringify(a.payload)).not.toContain(TOKEN);
    expect(b).toMatchObject({ status: 'proposed', summary: 'file-task h2 for shop', payload: { provenance: 'user-decision' } });
    expect(listChangeRequests(db)).toHaveLength(2);
    markChangeRequest(db, a.id, 'applied', 'filed as task-4 in shop');
    expect(listChangeRequests(db, { all: true }).find((r) => r.id === a.id)).toMatchObject({ status: 'applied', detail: 'filed as task-4 in shop' });
  });

  it.each([
    ['title', { title: 'x'.repeat(121) }], ['title', { title: 'two\nlines' }], ['description', { description: 'é'.repeat(8193) }], ['description', { description: ' ' }],
    ['labels', { labels: Array.from({ length: 11 }, (_, i) => `l${i}`) }], ['labels', { labels: ['minions:authorized'] }], ['labels', { labels: [' MINIONS:authorized'] }],
    ['title', { title: `${'x'.repeat(108)} token: a` }], ['key', { key: undefined }], ['provenance', { provenance: 'guess' }],
  ])('refuses a bad %s and records nothing', (field, over) => {
    expect(() => recordFileTask(db, LAB, input(over))).toThrow(new RegExp(`invalid task: ${field}`));
    expect(listChangeRequests(db)).toEqual([]);
  });

  it('refuses this project as the target', () => {
    expect(() => recordFileTask(db, LAB, input({ project: LAB }))).toThrow(/the target is this project/);
  });
});

describe('the CLI in the runtime', () => {
  const stdin = process.stdin;
  const withStdin = async (text: string, args: string[]) => {
    Object.defineProperty(process, 'stdin', { value: Readable.from([Buffer.from(text)]), configurable: true });
    try { return await runCli(args); } finally { Object.defineProperty(process, 'stdin', { value: stdin, configurable: true }); }
  };
  beforeEach(() => {
    const config = join(state, 'config.json');
    writeFileSync(config, JSON.stringify(defaults()));
    for (const [k, v] of Object.entries({ MINIONS_RUNTIME: 'host', MINIONS_STATE_DIR: state, MINIONS_CONFIG: config, MINIONS_ROLE: '', MINIONS_WORKER_LEASE: '' })) vi.stubEnv(k, v);
  });

  it('file-task records the request with the description from stdin; a worker is refused', async () => {
    const args = ['settings', 'requests', 'file-task', '--project', 'shop', '--title', 'Try sonnet', '--key', 'h1', '--label', 'experiment', '--ac', 'a record'];
    const r = await withStdin('Hypothesis.\n', args);
    expect(r.code, r.out).toBe(0);
    expect(listChangeRequests(db)).toMatchObject([{ kind: 'file-task', payload: { ...input(), provenance: 'agent-hypothesis' } }]);
    vi.stubEnv('MINIONS_ROLE', 'engineer');
    expect((await withStdin('x', args)).out).toMatch(/Workers cannot file tasks/);
    expect(listChangeRequests(db)).toHaveLength(1);
  });

  it('observe --task on a task another project filed records the result for that project; on any other task it stays with the terminal form', async () => {
    const backlog = new MemoryBacklog(db.idempotency);
    MemoryBacklog.byRoot.set(join(state, 'backlog'), backlog);
    const make = async (key: string, description: string) => (await backlog.createTask({ title: key, description, idempotencyKey: key })).task.id;
    const filed = await make('filed', filedDescription({ projectId: LAB, name: 'lab' }, 'cr_0000000a', 'Hypothesis.\nreport-to: bbbbbbbb-1111-4111-8111-111111111111'));
    const own = await make('own', 'An own task.');
    expect((await withStdin('met: -20% tokens', ['settings', 'requests', 'observe', '--task', filed])).code).toBe(0);
    expect((await withStdin('x', ['settings', 'requests', 'observe', '--task', own])).code).toBe(0);
    vi.stubEnv('MINIONS_ROLE', 'engineer');
    expect((await withStdin('x', ['settings', 'requests', 'observe', '--task', filed])).out).toMatch(/Workers cannot report results/);
    expect(listChangeRequests(db)).toHaveLength(2);
    const payloads = listChangeRequests(db).map((r) => r.payload);
    expect(payloads.find((p) => p.taskId === filed)).toMatchObject({ reportTo: LAB, bundle: expect.stringContaining('met: -20% tokens') });
    expect(payloads.find((p) => p.taskId === filed)).not.toHaveProperty('via');
    expect(payloads.find((p) => p.taskId === own)).toMatchObject({ via: 'terminal' });
    expect(reportToOf('An own task.')).toBeNull();
  });
});

describe('fleet facts', () => {
  it('has the outcomes since the review mark and over 30 days, and the experiments in flight', () => {
    const now = new Date('2026-12-23T10:00:00.000Z');
    const land = (id: string, at: string, tokens: number, repairs: number) => db.exec(`INSERT INTO task_outcomes (task_id, outcome, recorded_at, ended_at, wall_ms, tokens, attempts, repair_cycles, holds, questions, integration_retries)
      VALUES (?, 'landed', ?, ?, 60000, ?, 1, ?, 1, 0, 2)`, id, at, at, tokens, repairs);
    land('task-1', '2026-10-01T00:00:00.000Z', 900, 0);
    land('task-2', '2026-12-01T00:00:00.000Z', 100, 1);
    land('task-3', '2026-12-22T00:00:00.000Z', 300, 0);
    writeFileSync(goalsStatePath(state), JSON.stringify({ review: { at: '2026-12-20T00:00:00.000Z', landed: 2, finding: null } }));
    const experiment = (id: string, state: string, finishedAt: string | null) => db.exec(`INSERT INTO experiments (id, task_id, changes_json, revision, reason, metric, threshold, landed, baseline_landed, baseline_json, started_at, state, finished_at)
      VALUES (?, 'task-9', '[]', 1, 'r', 'median_tokens', ?, 5, 5, '{}', '2026-12-21T00:00:00.000Z', ?, ?)`, id, `median_tokens <= 1 ${TOKEN}`, state, finishedAt);
    experiment('h1', 'running', null);
    experiment('h0', 'kept', '2026-12-22T00:00:00.000Z');
    const task = (id: string, status: string, labels: string[]) => ({ id, status, labels, title: `T ${TOKEN}` }) as unknown as Task;
    const fix = { ...task('task-8', 'ready', ['regression']), regressionOf: 'task-2' }; // task-2 landed before the review mark
    const f = fleetFacts(db, state, [task('task-4', 'implementing', ['experiment']), task('task-5', 'ready', ['experiment']), task('task-6', 'done', ['experiment']), task('task-7', 'reviewing', []), fix], now);
    expect(f.sinceReview).toEqual({ since: '2026-12-20T00:00:00.000Z', landed: 1, medianTokens: 300, medianWallMs: 60_000, repairRate: 0, holds: 1, integrationRetries: 2, regressions: 0 });
    expect(f.last30Days).toMatchObject({ landed: 2, medianTokens: 200, repairRate: 0.5, holds: 2, integrationRetries: 4, regressions: 1 });
    expect(f.experiments.map((e) => e.id)).toEqual(['task-4']);
    expect(f.controlExperiments).toEqual([{ id: 'h1', taskId: 'task-9', metric: 'median_tokens', threshold: expect.stringContaining('REDACTED'), landed: 1, n: 5 }]);
    expect(JSON.stringify(f)).not.toContain(TOKEN);
    const unread = fleetFacts(db, state, null, now); // no backlog: unknown, not 0
    expect(unread.sinceReview).not.toHaveProperty('regressions');
    expect(unread.last30Days).not.toHaveProperty('regressions');
  });
});
