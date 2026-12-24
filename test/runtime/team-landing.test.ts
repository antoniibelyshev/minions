// Landing through minions/main for `layout: "checkout"` projects (docs/design/minions-server.md, "Team base and
// landing") on real temporary repositories (integration tier: runs git). The old path is integrator.test.ts.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { integrationCandidate } from '../../src/runtime/integration.js';
import { enqueueIntegration, integrationHalt, integrationRows, runIntegrator, type IntegratorDeps } from '../../src/runtime/integrator.js';
import { pending } from '../../src/runtime/outbox.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { saveTeam, teamDue, teamRecord } from '../../src/runtime/team-base.js';
import { defaults } from '../helpers.js';
import { commitFile, FakeBacklog, gitSync, initRepo, tmp } from './fixtures.js';

function setup(commands = ['true']) {
  const root = tmp('minions-team-landing-');
  const repo = join(root, 'owner');
  const init = initRepo(repo);
  const db = new RuntimeDb(join(root, 'minions.db'));
  const cfg = structuredClone(defaults()) as MinionsConfig;
  cfg.verification.commands = commands;
  cfg.verification.setupCommands = [];
  const agents = join(root, 'agents');
  const deps: IntegratorDeps = {
    db, repo, integrationDir: join(agents, 'integration'), runDir: join(root, 'run'), logDir: join(root, 'logs'), team: { agentsDir: agents },
    config: () => cfg, env: { PATH: process.env.PATH }, timing: { pollMs: 50, killGraceMs: 500, reapGraceMs: 500 },
  };
  const ref = (name: string) => gitSync(repo, 'rev-parse', name);
  const main = () => ref('refs/heads/main');
  const minions = () => ref('refs/remotes/minions/main');
  const has = (tip: string, sha: string) => gitSync(repo, 'rev-list', tip).split('\n').includes(sha);
  /** An approved task branch from the first commit, queued. */
  const queue = (task: string, file = `${task}.txt`, content = 'x\n') => {
    const wt = join(tmp('minions-team-wt-'), 'wt');
    gitSync(repo, 'worktree', 'add', '-q', '-b', `agent/${task}`, wt, init);
    const head = commitFile(wt, file, content);
    gitSync(repo, 'worktree', 'remove', '--force', wt);
    enqueueIntegration(db, { taskId: task, branch: `agent/${task}`, head });
    return head;
  };
  const row = (task: string) => integrationRows(db, task).at(-1)!;
  const notices = (kind: string) => pending(db, { includeWaiting: true }).filter((n) => n.key.startsWith(`team-${kind}:`)).map((n) => n.text);
  const due = () => teamDue(repo, { branch: 'main', shared: teamRecord(db).shared });
  /** The owner has an uncommitted change, so main waits. */
  const dirty = () => writeFileSync(join(repo, 'README.md'), 'mine\n');
  const backlog = new FakeBacklog();
  const sched = new Scheduler({ db, backlog, config: cfg, checkout: true, layout: { root: agents, repo, worktrees: join(agents, 'worktrees'), review: join(agents, 'review') } });
  const claim = (id: string) => { backlog.add({ id }); return sched.claim(id, 'engineer'); };
  return { root, repo, init, db, deps, main, minions, has, queue, row, notices, due, dirty, claim };
}

describe('landing on minions/main', () => {
  it('creates the ref, lands, and fast-forwards a clean checked-out main; then nothing is due', async () => {
    const s = setup();
    s.queue('task-1');
    expect(await s.due()).toBe(true);
    expect(await runIntegrator(s.deps)).toMatchObject({ exit: 'empty', settled: [{ taskId: 'task-1', phase: 'landed' }] });
    const C = s.row('task-1').candidate_sha;
    expect([s.main(), s.minions(), teamRecord(s.db).shared, teamRecord(s.db).landed]).toEqual([C, C, C, C]);
    expect(existsSync(join(s.repo, 'task-1.txt'))).toBe(true);
    expect(await s.due()).toBe(false);
  });

  it('lands while main waits, with one notice per waiting period; the watch moves main later and claims use the landed work', async () => {
    const s = setup();
    s.dirty();
    s.queue('task-1');
    s.queue('task-2');
    expect((await runIntegrator(s.deps)).settled.map((x) => x.phase)).toEqual(['landed', 'landed']);
    await runIntegrator(s.deps); // the watch, still waiting
    expect(s.main()).toBe(s.init);
    expect(s.minions()).toBe(s.row('task-2').candidate_sha);
    expect(readFileSync(join(s.repo, 'README.md'), 'utf8')).toBe('mine\n');
    expect(s.notices('waiting')).toEqual([expect.stringMatching(/^1 task landed on minions\/main\. .*uncommitted changes.*`git merge --ff-only minions\/main`/)]);
    expect((await s.claim('task-3')).baseSha).toBe(s.minions());

    gitSync(s.repo, 'checkout', '-q', '--', 'README.md');
    expect(await s.due()).toBe(true);
    expect((await runIntegrator(s.deps)).exit).toBe('empty');
    expect(s.main()).toBe(s.minions());
    s.dirty(); // a new period
    s.queue('task-4');
    await runIntegrator(s.deps);
    expect(s.notices('waiting')).toHaveLength(2);
  });

  it('a landing after a hand-made commit, with minions/main still behind main, contains that commit', async () => {
    const s = setup();
    await runIntegrator(s.deps); // creates the ref
    const own = commitFile(s.repo, 'own.txt', 'own\n');
    s.queue('task-1');
    expect(s.minions()).toBe(s.init);
    await runIntegrator(s.deps);
    expect(s.row('task-1')).toMatchObject({ phase: 'landed', base_sha: own });
    expect(s.has(s.minions(), own)).toBe(true);
    expect(s.main()).toBe(s.minions());
  });

  it('an owner commit during the verification requeues the task, which lands on the new base', async () => {
    const s = setup();
    const flag = join(s.root, 'committed');
    const cfg = await s.deps.config();
    cfg.verification.commands = [`[ -f '${flag}' ] || { touch '${flag}'; git -C '${s.repo}' -c user.name=O -c user.email=o@example.com commit -q --allow-empty -m own; }`];
    s.queue('task-1');
    await runIntegrator(s.deps);
    expect(s.db.events('task-1', 'integration-requeued').map((e) => e.data)).toEqual([expect.objectContaining({ outcome: 'base-moved', counted: false })]);
    const own = gitSync(s.repo, 'rev-parse', `${s.row('task-1').candidate_sha}^1`);
    expect(gitSync(s.repo, 'log', '-1', '--format=%s', own)).toBe('own');
    expect(s.row('task-1')).toMatchObject({ phase: 'landed', base_sha: own });
  });

  it('an owner commit just before the swap survives; the diverged refs get one verified merge', async () => {
    const s = setup();
    s.queue('task-1');
    // The swap is recorded between the second read of main and the compare-and-swap.
    let own = '';
    const setMeta = s.db.setMeta.bind(s.db);
    s.db.setMeta = (k, v) => { if (!own && v.includes('"swap":{')) own = commitFile(s.repo, 'own.txt', 'own\n'); setMeta(k, v); };
    expect((await runIntegrator(s.deps)).exit).toBe('empty');
    const C = s.row('task-1').candidate_sha!;
    expect(s.row('task-1').phase).toBe('landed');
    expect(s.db.all("SELECT 1 FROM events WHERE kind = 'team-merge'")).toHaveLength(1);
    expect(gitSync(s.repo, 'rev-list', '--parents', '-n', '1', s.minions()).split(' ').slice(1)).toEqual([C, own]);
    expect(s.main()).toBe(s.minions());
  });
});

describe('held, halted and recovered', () => {
  /** main and minions/main both have new commits: a landing waited while the owner committed `content` to a.txt. */
  async function diverged(content: string) {
    const s = setup();
    s.dirty();
    s.queue('task-1', 'a.txt', 'agents\n');
    await runIntegrator(s.deps);
    gitSync(s.repo, 'checkout', '-q', '--', 'README.md');
    commitFile(s.repo, content ? 'a.txt' : 'b.txt', content || 'b\n');
    return s;
  }

  it('a conflict holds claims and landings with one notice until the owner merges', async () => {
    const s = await diverged('mine\n');
    s.queue('task-2');
    const landed = s.minions();
    expect((await runIntegrator(s.deps)).exit).toBe('held');
    commitFile(s.repo, 'more.txt', 'more\n'); // the same conflict
    expect((await runIntegrator(s.deps)).exit).toBe('held');
    expect(s.notices('conflict')).toEqual([expect.stringMatching(/merge conflicts.*`git merge minions\/main`/)]);
    expect(s.row('task-2').phase).toBe('queued');
    expect(s.minions()).toBe(landed);
    await expect(s.claim('task-3')).rejects.toMatchObject({ code: 'CAPACITY' });
    expect(s.db.activeLeases()).toEqual([]);

    gitSync(s.repo, 'merge', '-q', '-X', 'ours', '-m', 'resolved', 'minions/main');
    expect((await runIntegrator(s.deps)).exit).toBe('empty');
    expect(s.row('task-2').phase).toBe('landed');
  });

  it('a merge that fails verification is held like a conflict and not verified again', async () => {
    const s = await diverged('');
    const count = join(s.root, 'runs');
    (await s.deps.config()).verification.commands = [`echo run >> '${count}'; false`];
    expect((await runIntegrator(s.deps)).exit).toBe('held');
    expect((await runIntegrator(s.deps)).exit).toBe('held');
    expect(readFileSync(count, 'utf8')).toBe('run\nrun\n'); // one verification: the command and its one rerun
    expect(s.notices('conflict')).toEqual([expect.stringMatching(/fails verification/)]);
  });

  it.each([
    ['a setup command that fails', 'false', 60_000, /setup command `.*` failed/],
    ['a setup command that times out', 'sleep 30', 300, /setup command `.*` timed out/],
  ])('%s twice is recorded and announced as a setup failure', async (_name, end, commandTimeoutMs, reason) => {
    const s = await diverged('');
    const count = join(s.root, 'runs');
    (await s.deps.config()).verification.setupCommands = [`echo run >> '${count}'; ${end}`];
    s.deps.timing = { ...s.deps.timing, commandTimeoutMs };
    expect((await runIntegrator(s.deps)).exit).toBe('held');
    expect((await runIntegrator(s.deps)).exit).toBe('held');
    expect(readFileSync(count, 'utf8')).toBe('run\nrun\n'); // one retry, then held
    expect(teamRecord(s.db).failedMerge).toMatchObject({ main: s.main(), minions: s.minions(), setup: expect.stringMatching(reason) });
    const notices = s.notices('conflict');
    expect(notices).toEqual([expect.stringMatching(/a setup failure, not a code failure/)]);
    expect(notices[0]).toMatch(reason);
    expect(notices[0]).not.toMatch(/fails verification/);
  });

  it('a verification command that times out twice is announced with the timeout, not as a setup failure', async () => {
    const s = await diverged('');
    const count = join(s.root, 'runs');
    (await s.deps.config()).verification.commands = [`echo run >> '${count}'; sleep 30`];
    s.deps.timing = { ...s.deps.timing, commandTimeoutMs: 300 };
    expect((await runIntegrator(s.deps)).exit).toBe('held');
    expect((await runIntegrator(s.deps)).exit).toBe('held');
    expect(readFileSync(count, 'utf8')).toBe('run\nrun\n'); // one retry, then held
    const failed = teamRecord(s.db).failedMerge;
    expect(failed).toMatchObject({ main: s.main(), minions: s.minions(), unverified: expect.stringMatching(/sleep 30` timed out after/) });
    expect(failed).not.toHaveProperty('setup');
    const notices = s.notices('conflict');
    expect(notices).toEqual([expect.stringMatching(/could not be verified: `.*sleep 30` timed out after/)]);
    expect(notices[0]).not.toMatch(/setup failure|fails verification/);
  });

  it('a main reset below a landing halts instead of moving forward again', async () => {
    const s = setup();
    s.queue('task-1');
    await runIntegrator(s.deps);
    gitSync(s.repo, 'reset', '-q', '--hard', s.init);
    expect((await runIntegrator(s.deps)).exit).toBe('halted');
    expect(integrationHalt(s.db)?.reason).toMatch(/no longer contains/);
    expect(s.main()).toBe(s.init);
  });

  it('a crash after the swap is recovered as landed, with the shared point read before it', async () => {
    const s = setup();
    await runIntegrator(s.deps);
    const own = commitFile(s.repo, 'own.txt', 'own\n');
    s.dirty();
    const head = s.queue('task-1');
    const c = await integrationCandidate(s.repo, { base: own, head, branch: 'agent/task-1', taskId: 'task-1', identity: (await s.deps.config()).git.identity });
    if (c.state !== 'clean') throw new Error(c.state);
    s.db.exec("UPDATE integrations SET phase = 'landing', base_sha = ?, candidate_sha = ?", own, c.candidate);
    saveTeam(s.db, { swap: { to: c.candidate, shared: own } });
    gitSync(s.repo, 'update-ref', 'refs/remotes/minions/main', c.candidate);
    expect((await runIntegrator(s.deps)).recovered).toMatchObject([{ taskId: 'task-1', outcome: 'landed' }]);
    expect(s.row('task-1').phase).toBe('landed');
    expect(teamRecord(s.db)).toMatchObject({ shared: own, landed: c.candidate, swap: null });
  });
});
