// The fleet watch's filing pass (docs/design/multi-project.md part 7) behind the real snapshot pass and collection, with
// fake runtimes (no runtime, no subprocess).
import { homedir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunResult } from '../../src/core/exec.js';
import { ensureDir } from '../../src/core/fsutil.js';
import { projectPaths } from '../../src/core/paths.js';
import { fleetPass, FLEET_REFRESH_MS, type FleetCollection } from '../../src/host/fleet-pass.js';
import { fleetWatchPass } from '../../src/host/fleet-watch.js';
import { NO_INTAKE, runProjectPasses, type PublisherProject } from '../../src/host/publisher.js';
import { collectStatusAll } from '../../src/host/status-all.js';
import { withHome } from './fixtures.js';

const BOT: PublisherProject = { projectId: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'chess-bot', repoPath: '/repo/chess-bot', baseBranch: 'main' };
const MINIONS: PublisherProject = { projectId: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'minions', repoPath: '/repo/minions', baseBranch: 'main', intake: true };
const TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const RED_1 = '2026-12-25T03:00:00.000Z';
const RED_2 = '2026-12-26T03:00:00.000Z';
const REVIEW = '2026-12-20T08:00:00.000Z';
const ok = (data: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: '' });
const err = (message: string): RunResult => ({ code: 1, stdout: `${JSON.stringify({ ok: false, error: { message } })}\n`, stderr: '' });
const opts = (args: string[], name: string) => args.flatMap((a, i) => (args[i - 1] === name ? [a] : []));

const lock = { state: 'live', pid: 7, at: REVIEW };
const HEALTHY = { paused: { intake: false, starts: false }, draining: null, dispatcher: 'live', periodic: { at: RED_1, outcome: 'passed' }, integration: { halted: null, problems: [], lock, current: null, queue: [] } };
const HALTED = { integration: { ...HEALTHY.integration, halted: { at: REVIEW, reason: `main moved ${TOKEN} in ${homedir()}/x` } } };
const red = (at: string) => ({ periodic: { at, outcome: 'red' } });
const figures = { landed: 20, medianTokens: 1, medianWallMs: 1, repairRate: 0.2, holds: 2, integrationRetries: 1, regressions: 0 };
const METRICS = { fleet: { sinceReview: { ...figures, since: REVIEW, landed: 5, repairRate: 0.8, holds: 5, integrationRetries: 2, regressions: 1 }, last30Days: { ...figures, since: '2026-11-26T00:00:00.000Z' }, experiments: [], controlExperiments: [] } };

interface FakeTask { id: string; key: string; title: string; status: string; provenance: string; labels: string[]; description: string }

describe('fleet watch pass', () => {
  let home: ReturnType<typeof withHome>;
  beforeEach(async () => { home = withHome(); for (const p of [BOT, MINIONS]) await ensureDir(projectPaths(p.projectId).runtimeDir); });
  afterEach(() => home.cleanup());

  /** `status` is the source project's; the intake project is healthy. */
  function world(status: object | null, projects: PublisherProject[] = [BOT, MINIONS]) {
    const w = {
      status, running: true, intakeUp: true, observe: null as RunResult | null, create: null as RunResult | null,
      tasks: [] as FakeTask[], marks: [] as string[], execs: [] as string[], logs: [] as string[], now: Date.parse('2026-12-26T10:00:00.000Z'),
      count: (cmd: string) => w.execs.filter((e) => e === cmd).length,
      /** One minute pass of the service. */
      tick: () => runProjectPasses(projects, passes, { publisher: null, log: (l) => w.logs.push(l) }),
      /** The pass of the next collection. */
      hour: async () => { w.now += FLEET_REFRESH_MS; await w.tick(); },
      restart: () => { passes = build(); },
    };
    const exec = async (p: PublisherProject, args: string[], input?: string): Promise<RunResult> => {
      const cmd = args[1] === 'settings' ? args[3]! : `${args[1]} ${args[2]}`;
      w.execs.push(cmd);
      if (cmd === 'observe') {
        expect([p, input]).toEqual([BOT, '']);
        return w.observe ?? ok({ id: 'cr_0000000a', kind: 'observation', payload: { taskId: null, via: 'terminal', bundle: `Project observation\n## Spend today\ntoken: ${TOKEN}\n${homedir()}/notes` } });
      }
      if (cmd === 'mark') { w.marks.push(`${opts(args, '--status')[0]}: ${opts(args, '--detail')[0]}`); return ok({}); }
      expect(p).toBe(MINIONS);
      if (cmd === 'backlog list') return ok({ tasks: w.tasks.map(({ id, status: s, labels, description }) => ({ id, status: s, labels, description })) });
      if (cmd !== 'backlog create') return err(`unexpected ${args.join(' ')}`);
      if (w.create) return w.create;
      const key = opts(args, '--key')[0]!;
      const known = w.tasks.find((t) => t.key === key);
      if (known) return ok({ created: false, task: known });
      const task = { id: `task-${w.tasks.length + 9}`, key, title: opts(args, '--title')[0]!, status: opts(args, '--status')[0]!, provenance: opts(args, '--provenance')[0]!, labels: opts(args, '--label'), description: input! };
      w.tasks.push(task);
      return ok({ created: true, task });
    };
    const build = () => {
      const shared: FleetCollection = {};
      return [
        fleetPass({
          now: () => new Date(w.now), running: async (p) => p !== BOT || w.running,
          collect: () => collectStatusAll({
            projects: async () => projects.map((p) => ({ ...p, project: undefined, runtime: 'host' as const })),
            status: async (p) => (p.projectId === MINIONS.projectId ? ok(HEALTHY) : w.status ? ok({ ...HEALTHY, ...w.status }) : err(`database is locked ${TOKEN}`)),
            runState: async (p) => ({ state: p.projectId !== BOT.projectId || w.running ? 'running' : 'stopped' }),
          }),
        }, shared),
        fleetWatchPass(shared, { projects: async () => projects, handle: async (p) => (p === MINIONS && !w.intakeUp ? null : { exec: (args, input) => exec(p, args, input) }) }),
      ];
    };
    let passes = build();
    return w;
  }
  const causes = (w: ReturnType<typeof world>) => w.tasks.map((t) => t.key.split(':').slice(3).join(':')).sort();

  it('files one idea per cause over repeated passes and a restart, with the masked bundle and no chat message', async () => {
    const w = world({ ...red(RED_1), ...HALTED, ...METRICS, dispatcher: 'stale' });
    await w.tick();
    expect(w.tasks).toHaveLength(5); // bounded per pass; the rest follows a minute later
    await w.tick();
    expect(causes(w)).toEqual(['holds:1', 'integration-halted:1', 'integration-retries:1', 'periodic-red:1', 'regressions:1', 'repair-rate:1']);
    await w.hour(); // the lock fault needs a second collection
    await w.tick();
    await w.hour();
    await w.tick();
    w.restart();
    await w.tick(); // within the hour: nothing is collected or filed
    expect(causes(w)).toEqual(['dispatcher-stale:1', 'holds:1', 'integration-halted:1', 'integration-retries:1', 'periodic-red:1', 'regressions:1', 'repair-rate:1']);
    expect(w.count('observe')).toBe(7); // an open task blocks before any bundle is built
    expect(w.tasks.find((t) => t.key.includes('periodic-red'))).toEqual({
      id: 'task-9', key: `intake:fleet:${BOT.projectId}:periodic-red:1`, title: 'Fleet watch: periodic-red in chess-bot', status: 'idea', provenance: 'observed-result',
      labels: ['fleet-watch', 'source:chess-bot', `fleet:${BOT.projectId}:periodic-red`],
      description: expect.stringMatching(new RegExp(`^Fleet watch: periodic-red in chess-bot: the run of ${RED_1} is red\n\nProject observation\n`)),
    });
    for (const t of w.tasks) {
      expect(t.description).toContain('## Spend today');
      expect(t.description).toContain('REDACTED');
      expect(t.description).not.toContain(TOKEN.slice(4));
      expect(t.description).not.toContain(homedir());
    }
    expect(w.marks[0]).toBe('applied: filed as task-9 in minions');
    expect(w.count('notify enqueue')).toBe(0);
  });

  it('after closure files generation 2 once: a live state at the next collection, a red run only when it is a new one', async () => {
    const w = world({ ...red(RED_1), ...HALTED });
    await w.tick();
    w.tasks[0]!.status = 'done';
    w.tasks[1]!.status = 'cancelled';
    await w.tick(); // the same collection
    expect(w.tasks).toHaveLength(2);
    for (let i = 0; i < 2; i++) await w.hour();
    expect(causes(w)).toEqual(['integration-halted:1', 'integration-halted:2', 'periodic-red:1']);
    w.status = { ...red(RED_2), ...HALTED };
    for (let i = 0; i < 2; i++) await w.hour();
    expect(causes(w)).toEqual(['integration-halted:1', 'integration-halted:2', 'periodic-red:1', 'periodic-red:2']);
  });

  it('files no duplicate when the label was edited away, and the next generation once that task is closed', async () => {
    const w = world(HALTED);
    await w.tick();
    w.tasks[0]!.labels = ['fleet-watch'];
    await w.hour();
    expect(w.tasks).toHaveLength(1);
    expect(w.marks.at(-1)).toBe('rejected: not filed: task-9 in minions covers it');
    w.tasks[0]!.status = 'done';
    await w.hour();
    expect(causes(w)).toEqual(['integration-halted:1', 'integration-halted:2']);
  });

  it('a refused create is logged, its request closed, and filed at the next collection', async () => {
    const w = world(HALTED);
    w.create = err('Intake is paused');
    await w.tick();
    expect(w.logs).toEqual([expect.stringMatching(/^host service: chess-bot: fleet-watch: integration-halted not filed: .*Intake is paused/)]);
    expect(w.marks).toEqual([expect.stringMatching(/^rejected: not filed: .*Intake is paused/)]);
    w.create = null;
    await w.hour();
    await w.hour();
    expect(causes(w)).toEqual(['integration-halted:1']);
  });

  it('a status error whose bundle fails too is filed with the masked error alone', async () => {
    const w = world(null);
    w.observe = err(`database is locked ${TOKEN}`);
    await w.tick();
    expect(causes(w)).toEqual(['status-error:1']);
    expect(w.tasks[0]!.description).toMatch(/^Fleet watch: status-error in chess-bot: .*database is locked.*\n\nNo observation bundle: .*database is locked/);
    expect(w.tasks[0]!.description).not.toContain(TOKEN.slice(4));
    expect(w.marks).toEqual([]);
  });

  it.each([
    ['a stopped project', (w: ReturnType<typeof world>) => { w.running = false; }, undefined, 'not checked: the team is not running'],
    ['no intake project', () => undefined, [BOT, { ...MINIONS, intake: undefined }], `1 not filed: ${NO_INTAKE}`],
    ['an intake runtime that is down', (w: ReturnType<typeof world>) => { w.intakeUp = false; }, undefined, '1 not filed: the runtime of the intake project minions is not running'],
  ])('%s files nothing and logs one line', async (_n, change, projects, said) => {
    const w = world(HALTED, projects);
    change(w);
    for (let i = 0; i < 3; i++) await w.tick();
    expect(w.execs).toEqual([]);
    expect(w.logs).toEqual([`host service: chess-bot: fleet-watch: ${said}`]);
  });
});
