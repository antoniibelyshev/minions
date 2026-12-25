// `minions status --dashboard`: the model from a fixture DB, both layouts of the renderer, and the CLI wiring.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Task, TaskStatus } from '../../src/backlog/types.js';
import { collectDashboard, formatDuration, renderDashboard, type DashboardModel } from '../../src/runtime/dashboard.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { writeHolds, type HoldKind } from '../../src/runtime/dispatch-state.js';
import { defaults } from '../helpers.js';
import { runRegistered } from '../run-cli.js';
import { FakeBacklog, tmp } from './fixtures.js';

// Unit tier: no subprocess for the plain status report.
vi.mock('../../src/core/exec.js', async (orig) => ({ ...(await orig<object>()), run: async () => ({ code: 1, stdout: '', stderr: '' }) }));
const factory = vi.hoisted(() => ({ backlog: null as unknown }));
vi.mock('../../src/backlog/factory.js', async (orig) => ({ ...(await orig<object>()), openBacklog: async () => factory.backlog }));
const delegated = vi.hoisted(() => vi.fn(async () => 0));
vi.mock('../../src/host/delegate.js', () => ({ delegateToRuntime: delegated, invalidConfigWarning: async () => null }));
const { register } = await import('../../src/runtime/commands.js');

const MIN = 60_000;
const at = (min: number) => new Date(Date.parse('2026-12-24T08:00:00Z') + min * MIN);
const iso = (min: number) => at(min).toISOString();
const NOW = at(120);

let n = 0;
function lease(d: RuntimeDb, taskId: string, role: string, start: number, end: number | null, o: { tokens?: number[]; head?: string; result?: object; status?: string } = {}): void {
  const id = `lease-${++n}`;
  d.exec(`INSERT INTO leases (id, task_id, role, attempt, holder, head_sha, config_revision, started_at, ended_at, status, result_json, result_valid)
    VALUES (?, ?, ?, 1, 'dispatcher', ?, 1, ?, ?, ?, ?, ?)`, id, taskId, role, o.head ?? null, iso(start), end === null ? null : iso(end),
  o.status ?? (end === null ? 'active' : 'completed'), o.result ? JSON.stringify(o.result) : null, o.result ? 1 : null);
  for (const tokens of o.tokens ?? []) d.addEvent('usage', taskId, { key: `lease:${id}`, scope: 'lease', tokens, model: null, source: 'record' }, iso(end ?? start));
}
const verify = (d: RuntimeDb, taskId: string, head: string, outcome: string, min: number) =>
  d.exec("INSERT INTO evidence (task_id, head_sha, kind, config_revision, outcome, recorded_at) VALUES (?, ?, 'verify', 1, ?, ?)", taskId, head, outcome, iso(min));
const integration = (d: RuntimeDb, taskId: string, phase: string, queued: number, start: number | null, end: number | null) =>
  d.exec("INSERT INTO integrations (task_id, branch, head_sha, phase, attempt, queued_at, started_at, ended_at) VALUES (?, 'b', 'h', ?, ?, ?, ?, ?)",
    taskId, phase, start === null ? 0 : 1, iso(queued), start === null ? null : iso(start), end === null ? null : iso(end));
const outcome = (d: RuntimeDb, taskId: string, end: number) =>
  d.exec(`INSERT INTO task_outcomes (task_id, outcome, recorded_at, ended_at, wall_ms, tokens, attempts, repair_cycles, holds, questions, integration_retries)
    VALUES (?, 'landed', ?, ?, 0, 0, 1, 0, 0, 0, 0)`, taskId, iso(end), iso(end));
const hold = (taskId: string, kind: HoldKind, min: number) => ({ [taskId]: { taskId, kind, message: 'm', leaseId: null, at: iso(min), status: null } });

type T = Pick<Task, 'id' | 'title' | 'status'>;
const task = (id: number, status: TaskStatus, title = `Title of ${id}`): T => ({ id: `task-${id}`, title, status });
const newDb = () => new RuntimeDb(join(tmp('minions-dashboard-'), 'minions.db'));

function fixture(d = newDb()): { db: RuntimeDb; tasks: T[] } {
  // task-1: a red verify, a repair, a green verify, now in review.
  lease(d, 'task-1', 'engineer', 0, 30, { head: 'a1', tokens: [100_000, 250_000], result: { status: 'complete' } });
  verify(d, 'task-1', 'a1', 'red', 32);
  d.incrementRepairs('task-1');
  lease(d, 'task-1', 'engineer-deep', 40, 50, { head: 'a2', tokens: [60_000], result: { status: 'complete' } });
  verify(d, 'task-1', 'a2', 'pass', 53);
  lease(d, 'task-1', 'reviewer', 117, null);
  // task-2: changes requested, no worker.
  lease(d, 'task-2', 'engineer', 10, 40, { head: 'b1', tokens: [80_000] });
  verify(d, 'task-2', 'b1', 'skipped', 41);
  lease(d, 'task-2', 'reviewer', 42, 60, { head: 'b1', tokens: [20_000], result: { status: 'complete', verdict: 'request-changes' } });
  // task-3: merging. task-4: blocked after it started, held. task-5: blocked, never started. task-6: ready but held.
  lease(d, 'task-3', 'engineer', 0, 20, { tokens: [10_000] });
  lease(d, 'task-3', 'reviewer', 21, 30, { tokens: [5_000], result: { status: 'complete', verdict: 'approve' } });
  integration(d, 'task-3', 'conflict', 31, 32, 34);
  integration(d, 'task-3', 'verifying', 40, 115, null);
  lease(d, 'task-4', 'engineer', 0, 5, { result: { status: 'blocked' } });
  writeHolds(d, { ...hold('task-4', 'blocked', 5), ...hold('task-6', 'claim-failed', 1) });
  // Finished: 11 to 13 with outcome rows, 14 by its lease end, 15 unknown to the runtime.
  for (const [id, end] of [[11, 50], [12, 90], [13, 70]] as const) {
    lease(d, `task-${id}`, 'engineer', end - 20, end - 10, { tokens: [40_000] });
    integration(d, `task-${id}`, 'landed', end - 5, end - 4, end);
    outcome(d, `task-${id}`, end);
  }
  lease(d, 'task-14', 'engineer', 70, 80);
  return {
    db: d,
    tasks: [task(1, 'reviewing', 'Дашборд: per-stage “tokens” → time… ▶ and a title that goes on and on well past any column'), task(2, 'changes-requested'), task(3, 'merging'), task(4, 'blocked'),
      task(5, 'blocked'), task(6, 'ready'), task(7, 'ready'), task(8, 'idea'), task(9, 'awaiting-human'), task(11, 'done'), task(12, 'done'), task(13, 'cancelled'), task(14, 'done'), task(15, 'done')],
  };
}
const model = (recent?: number) => { const f = fixture(); return collectDashboard({ ...f, now: NOW, recent }); };
const byId = (m: DashboardModel, id: string) => [...m.inFlight, ...m.recent].find((r) => r.id === id)!;

describe('collectDashboard', () => {
  it('shows every started, unfinished or held task, most recently active first, then the last finished ones', () => {
    const m = model();
    expect(m.inFlight.map((r) => r.id)).toEqual(['task-1', 'task-3', 'task-2', 'task-4', 'task-6', 'task-9']);
    expect(m.recent.map((r) => r.id)).toEqual(['task-12', 'task-14', 'task-13', 'task-11']);
    expect(model(2).recent.map((r) => r.id)).toEqual(['task-12', 'task-14']);
    expect(model(0).recent).toEqual([]);
    expect(m).toMatchObject({ running: 1, holds: 2, ready: 2, idea: 1 });
    expect(byId(m, 'task-6')).toMatchObject({ hold: 'claim-failed', status: 'ready', waitingMs: null, tokens: 0 });
  });

  it('sums tokens (latest per lease), time and attempts per stage, with the verify gap and repairs', () => {
    const r = byId(model(), 'task-1');
    expect(r.stages).toEqual({
      engineer: { state: 'ok', outcome: 'complete', tokens: 310_000, wallMs: 40 * MIN, attempts: 2 },
      verify: { state: 'ok', outcome: 'pass', tokens: null, wallMs: 5 * MIN, attempts: 2 },
      review: { state: 'running', outcome: null, tokens: null, wallMs: 3 * MIN, attempts: 1 },
      merge: { state: '-', outcome: null, tokens: null, wallMs: null, attempts: 0 },
    });
    expect(r).toMatchObject({ repairCycles: 1, tokens: 310_000, wallMs: 120 * MIN, runningMs: 3 * MIN, waitingMs: null, attempts: 3 });
  });

  it('gives the waiting time without an active lease, and the state of failed, skipped and merging stages', () => {
    const m = model();
    const two = byId(m, 'task-2');
    expect(two).toMatchObject({ waitingMs: 60 * MIN, wallMs: 50 * MIN, runningMs: null });
    expect(two.stages).toMatchObject({ engineer: { state: 'waiting' }, verify: { state: 'ok', outcome: 'skipped', wallMs: null }, review: { state: 'fail', outcome: 'request-changes' } });
    expect(byId(m, 'task-3').stages.merge).toEqual({ state: 'running', outcome: 'verifying', tokens: null, wallMs: 7 * MIN, attempts: 2 });
    expect(byId(m, 'task-4')).toMatchObject({ hold: 'blocked', waitingMs: 115 * MIN, stages: { engineer: { state: 'fail', outcome: 'blocked' } } });
    expect(byId(m, 'task-12')).toMatchObject({ waitingMs: null, wallMs: 20 * MIN, stages: { merge: { state: 'ok', wallMs: 4 * MIN } } });
  });

  it('marks results from before the latest engineer work as waiting', () => {
    const d = newDb();
    lease(d, 'task-1', 'engineer', 0, 10, { head: 'a' });
    verify(d, 'task-1', 'a', 'pass', 12);
    lease(d, 'task-1', 'reviewer', 13, 20, { result: { status: 'complete', verdict: 'request-changes' } });
    lease(d, 'task-1', 'engineer', 21, 30, { head: 'b' });
    const r = collectDashboard({ db: d, tasks: [task(1, 'reviewing')], now: NOW }).inFlight[0]!;
    expect(r.stages).toMatchObject({ engineer: { state: 'ok' }, verify: { state: 'waiting' }, review: { state: 'waiting' } });
  });

  it('totals the shown rows and the spend of the UTC day', () => {
    const d = newDb();
    lease(d, 'task-20', 'engineer', -24 * 60, -23 * 60, { tokens: [7_000] });
    const m = collectDashboard({ ...fixture(d), now: NOW });
    expect(m.totals).toEqual({ tasks: 10, tokens: 545_000, wallMs: (120 + 120 + 50 + 5 + 3 * 20 + 10) * MIN, attempts: 12, repairCycles: 1 });
    expect(m.today).toEqual({ since: '2026-12-24T00:00:00.000Z', tokens: 545_000, attempts: 12 });
  });

  it('works on a DB without integrations and task_outcomes', () => {
    const f = fixture();
    f.db.exec('DROP TABLE integrations');
    f.db.exec('DROP TABLE task_outcomes');
    const m = collectDashboard({ ...f, now: NOW });
    expect(m.recent.map((r) => r.id)).toEqual(['task-12', 'task-14', 'task-13', 'task-11']);
    expect(byId(m, 'task-3').stages.merge.state).toBe('waiting');
  });
});

describe('renderDashboard', () => {
  it.each([20, 40, 60, 61, 80, 100, 160])('prints ASCII only and no line past width %i', (width) => {
    const out = renderDashboard(model(), { width, now: NOW });
    expect(out).toMatch(/^[\x20-\x7e\n]*$/);
    expect(Math.max(...out.split('\n').map((l) => l.length))).toBeLessThanOrEqual(width);
    expect(out).toContain('-- recent -');
  });

  it.each([100, 160])('starts the header and every cell of a column at the same place (width %i)', (width) => {
    const m = model();
    const lines = renderDashboard(m, { width, now: NOW }).split('\n');
    const head = lines.find((l) => l.startsWith('task '))!;
    const starts = ['task', 'stage', 'engineer', 'verify', 'review', 'merge', 'total'].map((c) => head.indexOf(c));
    const rows = [...m.inFlight, ...m.recent].map((r) => lines.find((l) => l.startsWith(`${r.id} `))!);
    for (const l of rows) {
      for (const s of starts.slice(1)) expect(`${l.slice(s - 2, s)}|${l[s]}`).toMatch(/^ {2}\|\S$/);
    }
    const cells = (id: string) => { const l = rows.find((r) => r.startsWith(`${id} `))!; return starts.map((s, i) => l.slice(s, starts[i + 1]).trim()); };
    expect(cells('task-1').slice(1)).toEqual(['reviewing', '310k 40m x2', 'ok 5m x2', 'run 3m', '-', '310k 2h00 r1']);
    expect(cells('task-2').slice(1)).toEqual(['changes wait 1h00', 'wait 80k 30m', 'skipped', 'fail 20k 18m', '-', '100k 50m']);
    expect(cells('task-12').slice(1)).toEqual(['done', '40k 10m', '-', '-', 'ok 4m', '40k 20m']);
  });

  it('stacks each task at 60 columns or less, wrapped between cells', () => {
    const lines = renderDashboard(model(), { width: 40, now: NOW }).split('\n');
    const i = lines.indexOf('task-1  reviewing (running 3m)');
    expect(lines.slice(i, i + 5)).toEqual([
      'task-1  reviewing (running 3m)',
      '  ???????: per-stage "tokens" -> time...',
      '  eng 310k 40m x2 | verify ok 5m x2',
      '    review running 3m | merge -',
      '  total 310k 2h00 r1',
    ]);
    expect(lines).toContain('task-4  blocked (hold blocked)');
    expect(lines.slice(0, 2)).toEqual(['minions dashboard  2026-12-24 10:00 UTC', 'running 1 | holds 2 | ready 2 | idea 1']);
    expect(renderDashboard(model(), { width: 60, now: NOW })).not.toMatch(/^task +stage/m);
  });

  it('prints the footer totals and an empty dashboard', () => {
    expect(renderDashboard(model(), { width: 100, now: NOW })).toContain('shown: 10 tasks | 545k tokens | 6h05 | 12 attempts | 1 repair\ntoday (UTC): 545k tokens | 12 attempts');
    const empty = renderDashboard(collectDashboard({ db: newDb(), tasks: [], now: NOW }), { width: 100, now: NOW });
    expect(empty).toContain('(no task in flight)');
    expect(empty).not.toContain('recent');
  });

  it('formats durations', () => {
    expect([12_000, 12 * MIN, 68 * MIN, 51 * 60 * MIN].map(formatDuration)).toEqual(['12s', '12m', '1h08', '2d 3h']);
  });
});

describe('minions status --dashboard', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); delegated.mockClear(); });

  const run = async (...args: string[]) => (await runRegistered(register, ['status', ...args])).out;

  it('prints the dashboard or, with --json, the model; plain status keeps its report', async () => {
    const root = tmp('minions-dashboard-cli-');
    const state = join(root, 'state');
    mkdirSync(state);
    writeFileSync(join(root, 'config.json'), JSON.stringify(defaults('independent')));
    for (const [k, v] of Object.entries({ MINIONS_RUNTIME: 'host', MINIONS_STATE_DIR: state, MINIONS_CONFIG: join(root, 'config.json'), MINIONS_WORKSPACE: join(root, 'workspace') })) vi.stubEnv(k, v);
    const { db, tasks } = fixture(new RuntimeDb(join(state, 'minions.db')));
    db.close();
    const backlog = new FakeBacklog();
    for (const t of tasks) backlog.add(t);
    factory.backlog = backlog;

    const json = JSON.parse(await run('--dashboard', '--recent', '1', '--json'));
    expect(json).toMatchObject({ ok: true, data: { running: 1, holds: 2, recent: [{ id: 'task-12' }], today: { since: expect.any(String) } } });
    expect(json.data.inFlight).toHaveLength(6);

    expect(await run('--dashboard', '--width', '120')).toMatch(/^task +stage +engineer +verify +review +merge +total$/m);
    const narrow = await run('--dashboard', '--width', '40');
    expect(narrow).toMatch(/^task-1 {2}reviewing \(running /m);
    expect(Math.max(...narrow.split('\n').map((l) => l.length))).toBeLessThanOrEqual(40);

    expect(json.data).not.toHaveProperty('sessionFirstCalls');
    const projects = join(state, 'run', 'sessions', 'task:task-1', 'config', 'projects', '-repo');
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, 's1.jsonl'), '{"type":"assistant","timestamp":"2026-12-24T09:00:00.000Z","message":{"id":"m1","model":"claude-opus-5-6","usage":{"cache_read_input_tokens":6000,"cache_creation_input_tokens":28400}}}\n');
    expect(JSON.parse(await run('--dashboard', '--sessions', '20', '--json')).data.sessionFirstCalls).toMatchObject([{ key: 'task:task-1', first: { cacheWrite: 28_400 } }]);
    expect(await run('--dashboard', '--sessions', '20')).toMatch(/^session first calls: mean cache write 28\S*k, read 6\S*k \(1\)\n2026-12-24 09:00 +task:task-1 +claude-opus-5-6 +write 28/m);

    const plain = await run();
    expect(plain).toMatch(/^config revision /);
    expect(plain).not.toContain('minions dashboard');
    const plainJson = JSON.parse(await run('--json')).data;
    expect(plainJson).toHaveProperty('queue');
    expect(plainJson).not.toHaveProperty('inFlight');
  });

  it('refuses bad flag combinations and values, and delegates on the host', async () => {
    vi.stubEnv('MINIONS_RUNTIME', '');
    expect(await run('--recent', '3')).toContain('only used with --dashboard');
    expect(await run('--dashboard', '--recent', '-1')).toContain('--recent must be');
    expect(await run('--dashboard', '--width', '5')).toContain('--width must be');
    expect(delegated).not.toHaveBeenCalled();
    await run('--dashboard', '--width', '40');
    expect(delegated).toHaveBeenCalledTimes(1);
  });
});
