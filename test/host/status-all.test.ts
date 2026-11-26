// `minions status --all` (host): one row per registered project from its runtime's `status --json`. Fakes only: the
// registry and project.json are real files under a temp MINIONS_HOME, the runtimes' answers are canned.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import type { Command } from 'commander';
import type { RunResult } from '../../src/core/exec.js';
import { writeJson } from '../../src/core/fsutil.js';
import { projectPaths } from '../../src/core/paths.js';
import { saveRegistry } from '../../src/host/registry.js';
import { collectStatusAll, humanStatusAll, realStatusAllOps, type StatusAllOps, type StatusAllProject } from '../../src/host/status-all.js';
import { buildProgram } from '../../src/program.js';
import { withHome } from './fixtures.js';

const A = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const B = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const C = '1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d';

const projectJson = (id: string, repoPath: string, runtime?: 'host' | 'docker') => ({
  version: 1, projectId: id, repoPath, gitCommonDir: `${repoPath}/.git`, visibility: 'private', mode: 'independent',
  imageTag: 'minions:test', baseBranch: 'main', remoteUrl: null, gitIdentity: { name: 'n', email: 'e@x' },
  container: { cpus: 2, memoryMiB: 2048, pidsLimit: 256, publishPorts: [], network: 'outbound-internet' },
  runtime: runtime ?? 'host',
});

const aggregate = (landed: number, cancelled: number, blocked: number) => ({
  since: '2026-11-01T00:00:00.000Z', count: landed + cancelled + blocked, byOutcome: { landed, cancelled, blocked },
  tokens: { median: 120_000, max: 300_000 }, wallMs: { median: 40 * 60_000, max: 90 * 60_000 },
  repairs: 1, repairRate: 0.5, holds: 0, questions: 2, integrationRetries: 0, interventionRate: 0.5,
});

const ok = (data: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: '' }) as RunResult;
const statusOf = (o: { landed: number; cancelled: number; blocked: number; today: number; total: number }) => ok({
  paused: { intake: false, starts: false }, queue: { ready: 2, implementing: 1, done: 40, cancelled: 3, idea: 5, blocked: 1 },
  activeLeases: [{ id: 'l1' }, { id: 'l2' }],
  outcomes: { recent: [], sinceRetro: aggregate(o.landed, o.cancelled, o.blocked) },
  spend: { billing: 'subscription', total: { tokens: o.total, attempts: 3 }, today: { tokens: o.today, attempts: 1, since: 'x' }, perTask: [{ taskId: 't', tokens: 1, attempts: 1 }] },
});

let home: ReturnType<typeof withHome>;
beforeEach(() => { home = withHome(); });
afterEach(() => home.cleanup());

async function register(projects: [string, string, ('host' | 'docker')?][]) {
  await saveRegistry({ version: 1, projects: Object.fromEntries(projects.map(([id, repo]) => [id, { gitCommonDir: `${repo}/.git`, repoPath: repo, visibility: 'private' as const }])) });
  for (const [id, repo, rt] of projects) await writeJson(projectPaths(id).projectJson, projectJson(id, repo, rt));
}

/** The registry's projects (real), canned runtime answers by project id (null: not running). */
function ops(answers: Record<string, RunResult | null>): StatusAllOps & { asked: string[] } {
  const asked: string[] = [];
  const real = realStatusAllOps();
  return { asked, projects: () => real.projects(), status: async (p: StatusAllProject) => { asked.push(p.projectId); return answers[p.projectId] ?? null; } };
}

describe('minions status --all', () => {
  it('reports one row per registered project with totals; an unreachable runtime is a row, not a failure', async () => {
    await register([[A, '/repos/alpha', 'host'], [B, '/repos/beta', 'host'], [C, '/repos/gamma']]);
    const o = ops({
      [A]: statusOf({ landed: 3, cancelled: 1, blocked: 0, today: 50_000, total: 900_000 }),
      [B]: statusOf({ landed: 2, cancelled: 0, blocked: 1, today: 25_000, total: 100_000 }),
      [C]: null,
    });
    const r = await collectStatusAll(o);
    expect(o.asked).toEqual([A, B, C]);
    expect(r.projects.map((p) => [p.name, p.runtime, p.reachable])).toEqual([['alpha', 'host', true], ['beta', 'host', true], ['gamma', 'host', false]]);
    const alpha = r.projects[0]!;
    expect(alpha).toMatchObject({ projectId: A, repoPath: '/repos/alpha', queue: 3, activeWorkers: 2 });
    expect(alpha.outcomes?.sinceRetro.byOutcome).toEqual({ landed: 3, cancelled: 1, blocked: 0 });
    expect(alpha.spend).toEqual({ billing: 'subscription', today: { tokens: 50_000 }, total: { tokens: 900_000 } });
    expect(alpha.error).toBeUndefined();
    expect(r.projects[2]).toEqual({ projectId: C, name: 'gamma', repoPath: '/repos/gamma', runtime: 'host', reachable: false, outcomes: null, spend: null, error: expect.stringContaining('not running') });
    expect(r.totals).toEqual({ projects: 3, reachable: 2, landed: 5, cancelled: 1, blocked: 1, tokensToday: 75_000, tokensTotal: 1_000_000 });

    const text = humanStatusAll(r);
    expect(text).toContain('alpha (host): outcomes since the last retrospective: 3 landed, 1 cancelled');
    expect(text).toContain('tokens today 50k, total 0.9M; queue 3; 2 active workers');
    expect(text).toMatch(/gamma \(host\): not running/);
    expect(text).toContain('total: 3 projects (2 reachable), 5 landed, 1 cancelled, 1 blocked, tokens today 75k');
  });

  it('a project of the removed Docker runtime (runtime missing or "docker") is listed as docker (migrate), never asked', async () => {
    await register([[A, '/repos/alpha', 'docker'], [B, '/repos/beta', 'host'], [C, '/repos/gamma']]);
    const raw = projectJson(C, '/repos/gamma') as Record<string, unknown>;
    delete raw.runtime;
    await writeJson(projectPaths(C).projectJson, raw);
    const o = ops({ [B]: null });
    const r = await collectStatusAll(o);
    expect(o.asked).toEqual([B]);
    expect(r.projects.map((p) => [p.name, p.runtime, p.reachable])).toEqual([['alpha', 'docker', false], ['beta', 'host', false], ['gamma', 'docker', false]]);
    expect(r.projects[0]!.error).toMatch(/Docker runtime, which this minions version no longer supports/);
    const text = humanStatusAll(r);
    expect(text).toMatch(/alpha \(docker \(migrate\)\): uses the Docker runtime/);
    expect(text).toMatch(/gamma \(docker \(migrate\)\): uses the Docker runtime/);
  });

  it('bad JSON, an error envelope or a throwing runtime give reachable false with a short error', async () => {
    await register([[A, '/repos/alpha'], [B, '/repos/beta'], [C, '/repos/gamma']]);
    const answers: Record<string, RunResult> = {
      [A]: { code: 0, stdout: 'not json at all', stderr: '' } as RunResult,
      [B]: { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'db locked' } }), stderr: '' } as RunResult,
    };
    const o = ops(answers);
    o.status = async (p) => { if (p.projectId === C) throw new Error('exec timed out'); return answers[p.projectId]!; };
    const r = await collectStatusAll(o);
    expect(r.projects.every((p) => !p.reachable && p.outcomes === null && p.spend === null)).toBe(true);
    expect(r.projects[0]!.error).toMatch(/unexpected output/);
    expect(r.projects[1]!.error).toMatch(/db locked/);
    expect(r.projects[2]!.error).toBe('exec timed out');
    expect(r.totals).toMatchObject({ projects: 3, reachable: 0, landed: 0, tokensToday: 0 });
  });

  it('a host shim that exits non-zero names the runtime, the exit code and the stderr tail, never "container"', async () => {
    await register([[A, '/repos/gamma', 'host']]);
    const r = await collectStatusAll(ops({ [A]: { code: 3, stdout: '', stderr: 'at open (db.js:12)\nError: database is locked\n' } as RunResult }));
    const row = r.projects[0]!;
    expect(Object.keys(row).sort()).toEqual(['error', 'name', 'outcomes', 'projectId', 'reachable', 'repoPath', 'runtime', 'spend']);
    expect(row.error).toBe('status: unexpected output from the runtime (exit 3: at open (db.js:12) Error: database is locked).');
    const text = humanStatusAll(r);
    expect(text).toContain('gamma (host): status: unexpected output from the runtime (exit 3: at open (db.js:12) Error: database is locked).');
    expect(text).not.toContain('container');
  });

  it('a registry entry without a readable project.json is reported without asking a runtime', async () => {
    await saveRegistry({ version: 1, projects: { [A]: { gitCommonDir: '/repos/alpha/.git', repoPath: '/repos/alpha', visibility: 'private' } } });
    const o = ops({});
    const r = await collectStatusAll(o);
    expect(o.asked).toEqual([]);
    expect(r.projects[0]).toMatchObject({ name: 'alpha', reachable: false, error: expect.stringContaining('project.json') });
  });

  it('a missing or corrupt project.json is reported with runtime unknown (never a guessed docker), told apart, with a hint', async () => {
    await register([[A, '/repos/alpha', 'host'], [B, '/repos/beta', 'host']]);
    await saveRegistry({ version: 1, projects: {
      [A]: { gitCommonDir: '/repos/alpha/.git', repoPath: '/repos/alpha', visibility: 'private' },
      [B]: { gitCommonDir: '/repos/beta/.git', repoPath: '/repos/beta', visibility: 'private' },
      [C]: { gitCommonDir: '/repos/gamma/.git', repoPath: '/repos/gamma', visibility: 'private' },
    } });
    await writeFile(projectPaths(B).projectJson, '{ broken\n');
    const o = ops({ [A]: statusOf({ landed: 1, cancelled: 0, blocked: 0, today: 1, total: 2 }) });
    const r = await collectStatusAll(o);
    expect(o.asked).toEqual([A]);
    expect(r.projects[0]).toMatchObject({ name: 'alpha', runtime: 'host', reachable: true });
    const hint = 're-run `minions init` in the repository, or remove its entry from the registry';
    expect(r.projects[1]).toEqual({ projectId: B, name: 'beta', repoPath: '/repos/beta', runtime: 'unknown', reachable: false, outcomes: null, spend: null,
      error: `project.json unreadable (not valid JSON or invalid fields); ${hint}` });
    expect(r.projects[2]).toMatchObject({ name: 'gamma', runtime: 'unknown', reachable: false, error: `project.json missing; ${hint}` });
    const text = humanStatusAll(r);
    expect(text).toContain(`beta (unknown): project.json unreadable (not valid JSON or invalid fields); ${hint}`);
    expect(text).toContain(`gamma (unknown): project.json missing; ${hint}`);
    expect(text).not.toContain('docker');
  });

  it('hung runtimes are asked in parallel and time out as unreachable rows: the total time is about one timeout', async () => {
    await register([[A, '/repos/alpha'], [B, '/repos/beta'], [C, '/repos/gamma']]);
    const o = ops({});
    let hung = 0;
    o.status = (p) => {
      if (p.projectId === B) return Promise.resolve(statusOf({ landed: 1, cancelled: 0, blocked: 0, today: 1, total: 2 }));
      hung++;
      return new Promise<RunResult>(() => {}); // never answers
    };
    const t0 = Date.now();
    const r = await collectStatusAll(o, { timeoutMs: 200 });
    const took = Date.now() - t0;
    expect(took).toBeLessThan(2 * 200 + 300); // sequential would be at least 2 x 200 ms
    expect(hung).toBe(2);
    expect(r.projects.map((p) => [p.projectId, p.reachable])).toEqual([[A, false], [B, true], [C, false]]);
    expect(r.projects[0]!.error).toMatch(/timed out/);
    expect(r.projects[2]!.error).toMatch(/timed out/);
    expect(r.totals).toMatchObject({ projects: 3, reachable: 1, landed: 1 });
  });

  it('the concurrency bound caps the runtimes asked at once and keeps the registry order', async () => {
    await register([[A, '/repos/alpha'], [B, '/repos/beta'], [C, '/repos/gamma']]);
    const o = ops({});
    let inFlight = 0;
    let maxInFlight = 0;
    o.status = async (p) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((res) => setTimeout(res, p.projectId === A ? 30 : 5));
      inFlight--;
      return null;
    };
    const r = await collectStatusAll(o, { concurrency: 2 });
    expect(maxInFlight).toBe(2);
    expect(r.projects.map((p) => p.projectId)).toEqual([A, B, C]);
  });

  it('projects() loads project.json once and hands it to status()', async () => {
    await register([[A, '/repos/alpha', 'host']]);
    const [p] = await realStatusAllOps().projects();
    expect(p!.project).toMatchObject({ projectId: A, repoPath: '/repos/alpha', runtime: 'host' });
  });

  it('zero registered projects: empty list, zero totals, a plain line', async () => {
    const r = await collectStatusAll(ops({}));
    expect(r).toEqual({ projects: [], totals: { projects: 0, reachable: 0, landed: 0, cancelled: 0, blocked: 0, tokensToday: 0, tokensTotal: 0 } });
    expect(humanStatusAll(r)).toMatch(/No projects registered/);
  });
});

async function cli(args: string[], runtime?: string): Promise<{ code: number; out: string }> {
  const prev = process.env.MINIONS_RUNTIME;
  if (runtime) process.env.MINIONS_RUNTIME = runtime; else delete process.env.MINIONS_RUNTIME;
  const program = buildProgram();
  let out = '';
  const cap = (c: Command) => { c.exitOverride().configureOutput({ writeOut: (s) => { out += s; }, writeErr: (s) => { out += s; } }); c.commands.forEach(cap); };
  cap(program);
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string | Uint8Array) => { out += String(s); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => { out += String(s); return true; }) as typeof process.stderr.write;
  const before = process.exitCode;
  process.exitCode = undefined;
  let exited: number | null = null;
  const exit = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { exited = c ?? 0; throw new Error('exit'); }) as typeof process.exit);
  try {
    await program.parseAsync(['node', 'minions', ...args]).catch((e) => { if (exited === null) throw e; });
    return { code: exited ?? Number(process.exitCode ?? 0), out };
  } finally {
    exit.mockRestore();
    process.stdout.write = write;
    process.stderr.write = writeErr;
    process.exitCode = before;
    if (prev === undefined) delete process.env.MINIONS_RUNTIME; else process.env.MINIONS_RUNTIME = prev;
  }
}

describe('minions status --all on the command line', () => {
  it('a runtime (container or host runtime) refuses --all with a clear message', async () => {
    for (const rt of ['container', 'host']) {
      const r = await cli(['status', '--all', '--json'], rt);
      expect(r.code, rt).not.toBe(0);
      const env = JSON.parse(r.out.trim().split('\n').at(-1)!);
      expect(env.ok).toBe(false);
      expect(env.error.code).toBe('INCOMPATIBLE_RUNTIME');
      expect(env.error.message).toMatch(/status --all.*host CLI/);
    }
  });

  it('on the host with no registered projects it prints the empty report and exits 0', async () => {
    const r = await cli(['status', '--all', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out.trim().split('\n').at(-1)!).data).toEqual({ projects: [], totals: { projects: 0, reachable: 0, landed: 0, cancelled: 0, blocked: 0, tokensToday: 0, tokensTotal: 0 } });
  });
});
