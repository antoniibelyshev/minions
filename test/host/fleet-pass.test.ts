// The host service's cross-project passes (docs/design/multi-project.md part 6): the fleet outcomes snapshot and the
// filing of `file-task` requests, with fake runtimes (no runtime, no subprocess).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunResult } from '../../src/core/exec.js';
import { ensureDir } from '../../src/core/fsutil.js';
import { projectPaths } from '../../src/core/paths.js';
import type { ChangeRequestView } from '../../src/runtime/change-requests.js';
import type { FleetSnapshot } from '../../src/runtime/fleet.js';
import { fileTasksPass, fleetPass, fleetProject, FLEET_REFRESH_MS, type FileTaskDeps } from '../../src/host/fleet-pass.js';
import type { PublisherProject } from '../../src/host/publisher.js';
import { statusRow, type StatusAllReport, type StatusAllRow } from '../../src/host/status-all.js';
import { withHome } from './fixtures.js';

const project = (c: string, name: string): PublisherProject => ({ projectId: `${c.repeat(8)}-1111-4111-8111-111111111111`, name, repoPath: `/repo/${name}`, baseBranch: 'main' });
const LAB = project('a', 'lab');
const SHOP = project('b', 'shop');
const BLOG = project('c', 'blog');
const TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const ok = (data: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: '' });
const err = (message: string): RunResult => ({ code: 1, stdout: `${JSON.stringify({ ok: false, error: { message } })}\n`, stderr: '' });
const ctx = (logs: string[] = []) => ({ publisher: null, log: (l: string) => logs.push(l) });

describe('fleet outcomes snapshot', () => {
  const figures = { since: '2026-12-01T00:00:00.000Z', landed: 7, medianTokens: 120_000, medianWallMs: 2_400_000, repairRate: 0.29, holds: 1, integrationRetries: 2 };
  const status = (fleet: unknown) => ok({ queue: {}, activeLeases: [], outcomes: null, fleet });
  const row = (p: PublisherProject, r: RunResult | null): StatusAllRow => statusRow({ projectId: p.projectId, name: p.name, repoPath: p.repoPath, runtime: 'host' }, r);
  const file = (p: PublisherProject) => join(projectPaths(p.projectId).runtimeDir, 'fleet-outcomes.json');
  const read = (p: PublisherProject) => JSON.parse(readFileSync(file(p), 'utf8')) as FleetSnapshot;
  let home: ReturnType<typeof withHome>;
  beforeEach(async () => { home = withHome(); for (const p of [LAB, SHOP, BLOG]) await ensureDir(projectPaths(p.projectId).runtimeDir); });
  afterEach(() => home.cleanup());

  it('writes every registered project into each running one, at most hourly, from one collection', async () => {
    let now = Date.parse('2026-12-23T10:00:00.000Z');
    let collected = 0;
    const rows = [row(LAB, status({ sinceReview: { ...figures, regressions: 1 }, last30Days: figures, experiments: [{ id: 'task-9', title: `Sonnet reviewer ${TOKEN}`, status: 'implementing' }],
        controlExperiments: [{ id: 'h1', taskId: null, metric: 'median_tokens', threshold: `median_tokens <= 1 ${TOKEN}`, landed: 1, n: 5 }] })),
      row(SHOP, status({ sinceReview: 'broken' })), row(BLOG, null)];
    const deps = { collect: async () => { collected++; return { projects: rows } as StatusAllReport; }, running: async (p: PublisherProject) => p !== BLOG, now: () => new Date(now) };
    const pass = fleetPass(deps);
    const tick = async (p = pass) => { for (const x of [LAB, SHOP, BLOG]) await p.run(x, ctx()); };
    await tick();
    expect(collected).toBe(1);
    expect(existsSync(file(BLOG))).toBe(false);
    expect(read(SHOP)).toEqual(read(LAB));
    expect(read(LAB)).toEqual({
      version: 1, writtenAt: '2026-12-23T10:00:00.000Z', projects: [
        { projectId: LAB.projectId, name: 'lab', reachable: true, sinceReview: { ...figures, regressions: 1 }, last30Days: figures, experiments: [{ id: 'task-9', title: expect.stringMatching(/^Sonnet reviewer .*REDACTED/), status: 'implementing' }],
          controlExperiments: [{ id: 'h1', taskId: null, metric: 'median_tokens', threshold: expect.stringMatching(/^median_tokens <= 1 .*REDACTED/), landed: 1, n: 5 }] },
        { projectId: SHOP.projectId, name: 'shop', reachable: true, sinceReview: null, last30Days: null, experiments: [], controlExperiments: [] },
        { projectId: BLOG.projectId, name: 'blog', reachable: false, sinceReview: null, last30Days: null, experiments: [], controlExperiments: [], error: expect.stringContaining('not running') },
      ],
    });
    expect(readFileSync(file(LAB), 'utf8')).not.toContain(TOKEN);

    now += FLEET_REFRESH_MS - 1;
    await tick();
    await tick(fleetPass(deps)); // a restarted service reads the file's own time
    expect(collected).toBe(1);
    now += 1;
    writeFileSync(file(SHOP), 'torn'); // malformed counts as due
    await tick();
    expect(collected).toBe(2);
    expect(read(SHOP).writtenAt).toBe(new Date(now).toISOString());
  });

  it('keeps a project within 8 KB by dropping experiments', () => {
    const experiments = Array.from({ length: 10 }, (_, i) => ({ id: `task-${i + 1}`, title: '界'.repeat(500), status: 'x'.repeat(40) }));
    const wide = fleetProject({ ...row(LAB, status(null)), fleet: { sinceReview: figures, last30Days: figures, experiments: [...experiments, ...experiments, ...experiments], controlExperiments: [] } });
    expect(Buffer.byteLength(JSON.stringify(wide, null, 2))).toBeLessThanOrEqual(8 * 1024);
    expect(wide.experiments.length).toBeGreaterThan(5);
    expect(wide.experiments.length).toBeLessThan(30);
  });
});

describe('file-task requests', () => {
  const request = (id: string, over: Record<string, unknown> = {}): ChangeRequestView => ({
    id, kind: 'file-task', payload: { project: 'shop', title: '--status of the reviewer', description: 'Hypothesis: fewer tokens.', labels: ['experiment'], acceptanceCriteria: ['a record'], key: 'h1', ...over },
    reason: null, createdAt: '', status: 'proposed', updatedAt: '', detail: null, summary: '',
  });
  /** A source runtime with requests and target runtimes with a backlog keyed by --key. */
  function world(requests: ChangeRequestView[], o: { projects?: PublisherProject[]; stopped?: PublisherProject[]; unknown?: boolean; create?: () => RunResult | null; failMarks?: number } = {}) {
    const created: { project: string; args: string[]; input?: string }[] = [];
    const keys = new Map<string, string>();
    const logs: string[] = [];
    let failMarks = o.failMarks ?? 0;
    const deps: FileTaskDeps = {
      projects: async () => o.projects ?? [LAB, SHOP, BLOG],
      runState: async (p) => o.unknown ? { state: 'unknown', reason: 'no tmux' } : ({ state: o.stopped?.includes(p) ? 'stopped' : 'running' }),
      handle: async (p) => ({ exec: async (args, input) => {
        if (args[3] === 'mark') {
          if (failMarks-- > 0) return err('database is locked');
          Object.assign(requests.find((r) => r.id === args[4])!, { status: args[args.indexOf('--status') + 1], detail: args[args.indexOf('--detail') + 1] });
          return ok({});
        }
        if (args[1] === 'settings') return ok({ requests });
        const refused = o.create?.();
        if (refused) return refused;
        created.push({ project: p.name, args, input });
        const key = args.find((a) => a.startsWith('--key='))!;
        if (!keys.has(key)) keys.set(key, `task-${keys.size + 1}`);
        return ok({ task: { id: keys.get(key) } });
      } }),
    };
    return { created, keys, logs, run: () => fileTasksPass(deps).run(LAB, ctx(logs)) };
  }

  it('files the task as ready with report-to and marks the request applied with its id', async () => {
    const requests = [request('cr_0000000a', { description: `Hypothesis: fewer tokens. token: ${TOKEN}` }), request('cr_0000000b', { project: BLOG.projectId, key: 'h2', provenance: 'observed-result' })];
    const w = world(requests);
    await w.run();
    expect(requests.map((r) => [r.status, r.detail])).toEqual([['applied', 'filed as task-1 in shop'], ['applied', 'filed as task-2 in blog']]);
    expect(w.created[0]!.args).toEqual(['minions', 'backlog', 'create', '--key=intake:file-task:aaaaaaaa:h1', '--title=--status of the reviewer', '--label=experiment', '--label=source:lab',
      '--ac=a record', '--status', 'ready', '--provenance', 'agent-hypothesis', '--description-file', '-', '--json']);
    expect(w.created[0]!.input).toMatch(new RegExp(`^report-to: ${LAB.projectId}\\n[^]*Hypothesis: fewer tokens\\.`));
    expect(w.created[0]!.input).not.toContain(TOKEN);
    expect(w.created[1]!.args).toContain('observed-result');
    await w.run(); // closed requests are not filed again
    expect(w.created).toHaveLength(2);
  });

  it('is idempotent by key: a lost mark and a second request with the key find the same task', async () => {
    const requests = [request('cr_0000000a')];
    const w = world(requests, { failMarks: 1 });
    await expect(w.run()).rejects.toThrow(/locked/);
    expect(requests[0]!.status).toBe('proposed');
    requests.push(request('cr_0000000b'));
    await w.run();
    expect(requests.map((r) => r.detail)).toEqual(['filed as task-1 in shop', 'filed as task-1 in shop']);
    expect(w.keys.size).toBe(1);
  });

  it.each([
    ['an unknown project', { project: 'nope' }, {}, /unknown project "nope"/],
    ['an ambiguous name', {}, { projects: [LAB, SHOP, { ...BLOG, name: 'shop' }] }, /use the projectId/],
    ['the source itself', { project: 'lab' }, {}, /the target is this project/],
    ['a stopped runtime', {}, { stopped: [SHOP] }, /runtime of shop is not running/],
    ['a target whose check cannot run', {}, { unknown: true }, /cannot tell whether shop is running: no tmux/],
    ['an invalid task', { title: 'x'.repeat(121) }, {}, /invalid task: title/],
    ['the target owner\'s authorization label', { labels: ['experiment', 'Minions:authorized'] }, {}, /invalid task: labels\.1/],
    ['a paused intake', {}, { create: () => err('Intake is paused: not creating "h1".') }, /Intake is paused/],
    ['no answer in time', {}, { create: (): RunResult => ({ code: 124, stdout: '', stderr: 'timed out' }) }, /unexpected output/],
  ])('rejects %s with the reason instead of leaving it queued', async (_n, over, o, reason) => {
    const requests = [request('cr_0000000a', over)];
    const w = world(requests, o);
    await w.run();
    expect(requests[0]).toMatchObject({ status: 'rejected', detail: expect.stringMatching(reason) });
    expect(w.created).toHaveLength(0);
  });
});
