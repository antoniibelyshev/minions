// Test maturity (docs/design/autonomy.md Decision 29 point 5): churn classification, the brief block and the CLI table.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { BRIEF_LINES, briefMaturity, maturityReport, namedComponents, type MaturityReport } from '../../src/runtime/maturity.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { runCli } from '../backlog/harness.js';
import { defaults } from '../helpers.js';
import { commitFile, makeDefaultEnv, result } from './fixtures.js';

const NOW = new Date('2026-12-23T12:00:00Z');
const HEAD = 'a'.repeat(40);
const START = 'b'.repeat(40);

/** A repository with these merges on main (newest first), answering the git reads of maturityReport. */
interface Repo { merges: { subject: string; at: string; files: string[] }[]; now: string[]; before: string[] | null }
const h = vi.hoisted(() => ({ repo: null as unknown, calls: [] as string[][] }));
const useRepo = (r: Repo) => { h.repo = r; h.calls.length = 0; };

vi.mock('../../src/backlog/factory.js', async (orig) => (await import('../backlog/harness.js')).mockFactory(await orig()));
// The reads of h.repo when a test set one, else the in-memory git of the scheduler tests.
vi.mock('../../src/core/exec.js', async (orig) => {
  const fake = (await import('./fake-git.js')).mockExec(await orig());
  const run: typeof fake.run = async (cmd, args, opts) => {
    const repo = h.repo as Repo | null;
    if (!repo || cmd !== 'git') return fake.run(cmd, args, opts);
    const a = args.slice(args.indexOf('--no-pager') + 1);
    h.calls.push(a);
    const since = a.find((x) => /^--(since|before)=/.test(x))?.split('=')[1] ?? '';
    const lsTree = (names: string[]) => names.map((n) => `${/\.\w+$/.test(n) ? '100644 blob' : '040000 tree'} ${'0'.repeat(40)}\t${n}\n`).join('');
    const stdout = a[0] === 'rev-parse' ? `${HEAD}\n`
      : a[0] === 'rev-list' ? (repo.before ? `${START}\n` : '')
      : a[0] === 'ls-tree' ? lsTree(a[1] === HEAD ? repo.now : repo.before ?? [])
      : a[0] === 'log' ? repo.merges.filter((m) => Date.parse(m.at) >= Date.parse(since)).map((m) => `\0${m.subject}\n\n${m.files.join('\n')}\n`).join('')
      : (() => { throw new Error(`unexpected git ${a.join(' ')}`); })();
    return { code: 0, stdout, stderr: '' };
  };
  return { ...fake, run };
});
afterEach(() => { h.repo = null; });

const merge = (n: number, at: string, ...files: string[]) => ({ subject: `Merge branch 'agent/task-${n}-x'`, at, files });
const TREE = ['src/backlog', 'src/cli.ts', 'src/runtime', 'packages/telegram'];
const REPO: Repo = {
  now: [...TREE, 'src/fresh'], before: TREE,
  merges: [
    merge(5, '2026-12-22T00:00:00Z', 'src/runtime/a.ts', 'src/runtime/sub/b.ts', 'src/cli.ts', 'test/runtime/a.test.ts', 'src/fresh/x.ts'),
    merge(4, '2026-12-20T00:00:00Z', 'src/runtime/a.ts', 'packages/telegram/src/i.ts', 'docs/cli.md'),
    { subject: "Merge branch 'feat/hub'", at: '2026-12-19T00:00:00Z', files: ['src/backlog/a.ts'] },
    merge(3, '2026-12-18T00:00:00Z', 'src/runtime/c.ts', 'src/backlog/a.ts'),
    merge(3, '2026-12-17T00:00:00Z', 'src/backlog/a.ts'), // the same task landed twice
    merge(2, '2026-12-01T00:00:00Z', 'src/backlog/b.ts'),
    merge(1, '2026-11-01T00:00:00Z', 'src/backlog/b.ts'), // before the window
  ],
};
const withMaturity = (m: NonNullable<NonNullable<MinionsConfig['testing']>['maturity']>) => ({ ...defaults(), testing: { maturity: m } });
const table = async (cfg = defaults(), repo = REPO) => {
  useRepo(repo);
  return Object.fromEntries((await maturityReport('/repo', cfg, NOW, { shared: null, landed: null })).components.map((c) => [c.name, `${c.class} ${c.source} ${c.tasks.length}`]));
};

describe('maturityReport', () => {
  it('counts the landed tasks per component in the window: 3 or more are active, fewer or none stable, a new component active', async () => {
    expect(await table()).toEqual({
      'src/runtime': 'active churn 3', 'src/fresh': 'active new 1', 'src/backlog': 'stable churn 2', 'src root': 'stable churn 1', 'packages/telegram': 'stable churn 1',
    });
    expect(h.calls.find((a) => a[0] === 'log')).toEqual(expect.arrayContaining(['--first-parent', '--since=2026-11-23T12:00:00.000Z', HEAD]));
  });

  it('windowDays and activeTasks move the class', async () => {
    expect((await table(withMaturity({ windowDays: 60 })))['src/backlog']).toBe('active churn 3');
    expect((await table(withMaturity({ activeTasks: 4 })))['src/runtime']).toBe('stable churn 3');
  });

  it('the config lists win over churn and over a new component', async () => {
    const t = await table(withMaturity({ active: ['packages/telegram'], stable: ['src/runtime', 'src/fresh'] }));
    expect([t['packages/telegram'], t['src/runtime'], t['src/fresh']]).toEqual(['active config 1', 'stable config 3', 'stable config 1']);
  });

  it('a repository younger than the window has only new components', async () => {
    expect(new Set(Object.values(await table(defaults(), { ...REPO, before: null, merges: [] })))).toEqual(new Set(['active new 0']));
  });
});

const report = (n: number): MaturityReport => ({ windowDays: 30, activeTasks: 3, since: '', components: [
  { name: 'src/runtime', class: 'active', source: 'churn', tasks: ['a', 'b', 'c'] },
  ...Array.from({ length: n - 1 }, (_, i) => ({ name: `src/c${i}`, class: 'stable' as const, source: 'churn' as const, tasks: [] })),
] });

describe('the brief block', () => {
  it('finds the components a text names by path', () => {
    expect(namedComponents('See src/runtime/scheduler.ts, `src/config`, src/cli.ts and packages/telegram/src/x.ts. Then src/runtime.')).toEqual(['src/runtime', 'src/config', 'src root', 'packages/telegram']);
    expect(namedComponents('each src/<dir>, docs/src/x.md, templates/plugin')).toEqual([]);
  });

  it('lists the named components, one not on the base yet as new', () => {
    expect(briefMaturity(report(5), defaults(), 'src/c1/a.ts and src/later/b.ts')).toEqual([
      expect.stringMatching(/^active = .*risky behaviour only; the reviewer asks for no more$/), 'stable = full coverage expected for changed code',
      'src/c1: stable (0 tasks in 30 days)', 'src/later: active (new)',
    ]);
  });

  it('is the whole table when no path is named, at most 20 lines, and absent without components', () => {
    expect(briefMaturity(report(18), defaults(), 'no paths')).toHaveLength(BRIEF_LINES);
    const cut = briefMaturity(report(30), defaults(), 'no paths')!;
    expect(cut).toHaveLength(20);
    expect(cut.at(-1)).toBe('13 more: minions backlog maturity --json');
    expect(briefMaturity({ ...report(1), components: [] }, defaults(), 'no paths')).toBeUndefined();
  });

  it('engineer and reviewer briefs carry it, read once per scheduler', async () => {
    const env = makeDefaultEnv();
    const maturity = vi.fn(async () => report(3));
    const sched = new Scheduler({ db: env.db, backlog: env.backlog, config: env.config, layout: env.layout, maturity });
    env.backlog.add({ id: 'task-1', title: 'T', description: 'Change src/runtime/a.ts' });
    const eng = await sched.claim('task-1', 'engineer');
    expect(eng.testMaturity?.slice(2)).toEqual(['src/runtime: active (3 tasks in 30 days)']);
    await sched.record(eng.leaseId, result({ branch: eng.branch, headSha: commitFile(eng.worktree, 'a.txt', 'x') }));
    expect((await sched.claim('task-1', 'reviewer')).testMaturity).toEqual(eng.testMaturity);
    expect(maturity).toHaveBeenCalledTimes(1);
  });

  it('a table that cannot be read leaves the block out and the claim succeeds', async () => {
    const env = makeDefaultEnv();
    const sched = new Scheduler({ db: env.db, backlog: env.backlog, config: env.config, layout: env.layout, maturity: async () => { throw new Error('git broke'); } });
    env.backlog.add({ id: 'task-1', title: 'T' });
    expect(await sched.claim('task-1', 'engineer')).not.toHaveProperty('testMaturity');
  });
});

describe('minions backlog maturity', () => {
  it('reports the table with task ids from the backlog', async () => {
    const state = mkdtempSync(join(tmpdir(), 'minions-maturity-'));
    vi.stubEnv('MINIONS_RUNTIME', 'host'); vi.stubEnv('MINIONS_STATE_DIR', state); vi.stubEnv('MINIONS_CONFIG', join(state, 'config.json'));
    try {
      writeFileSync(join(state, 'config.json'), JSON.stringify(defaults()));
      expect((await runCli(['backlog', 'create', '--title', 'x', '--key', 'x'])).body.data).toMatchObject({ task: { id: 'task-1' } });
      const at = new Date().toISOString();
      useRepo({ now: ['src/runtime'], before: ['src/runtime'], merges: [merge(1, at, 'src/runtime/a.ts'), merge(9, at, 'src/runtime/a.ts')] });
      const { MemoryBacklog } = await import('../backlog/harness.js');
      const b = [...MemoryBacklog.byRoot.values()].at(-1)!;
      await b.updateTask('task-1', (await b.getTask('task-1')).version, { branch: 'agent/task-1-x' });
      const r = await runCli(['backlog', 'maturity']);
      expect(r.code, r.out).toBe(0);
      expect(r.body.data).toMatchObject({ windowDays: 30, activeTasks: 3, components: [{ name: 'src/runtime', class: 'stable', source: 'churn', tasks: ['task-1', 'task-9-x'] }] });
    } finally { vi.unstubAllEnvs(); rmSync(state, { recursive: true, force: true }); }
  });
});
