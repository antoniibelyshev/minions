// Landing through minions/main for `layout: "checkout"` projects (docs/design/minions-server.md, "Team base and
// landing") on real temporary repositories (integration tier: runs git). The queue, lock and verify runner are in integrator.test.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { integrationCandidate } from '../../src/runtime/integration.js';
import { adoptIntegrationBase, enqueueIntegration, integrationHalt, integrationRows, runIntegrator, VERIFY_EVIDENCE, type IntegratorDeps } from '../../src/runtime/integrator.js';
import { maturityReport } from '../../src/runtime/maturity.js';
import { pending } from '../../src/runtime/outbox.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { saveTeam, teamDue, teamRecord } from '../../src/runtime/team-base.js';
import { worktreeVerifier } from '../../src/runtime/verify-step.js';
import { defaults } from '../helpers.js';
import { commitFile, FakeBacklog, gitSync, initRepo, result, tmp } from './fixtures.js';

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
    db, repo, integrationDir: join(agents, 'integration'), runDir: join(root, 'run'), rustStore: join(root, 'rust'), npmStore: join(root, 'npm'), logDir: join(root, 'logs'), team: { agentsDir: agents, gate: async () => ({ argv: [] }) },
    config: () => cfg, env: { PATH: process.env.PATH }, timing: { pollMs: 50, killGraceMs: 500, reapGraceMs: 500 },
  };
  const ref = (name: string) => gitSync(repo, 'rev-parse', name);
  const main = () => ref('refs/heads/main');
  const minions = () => ref('refs/remotes/minions/main');
  const has = (tip: string, sha: string) => gitSync(repo, 'rev-list', tip).split('\n').includes(sha);
  /** An approved task branch from `from` (the first commit), queued. */
  const queue = (task: string, file = `${task}.txt`, content = 'x\n', from = init) => {
    const wt = join(tmp('minions-team-wt-'), 'wt');
    gitSync(repo, 'worktree', 'add', '-q', '-b', `agent/${task}`, wt, from);
    mkdirSync(dirname(join(wt, file)), { recursive: true });
    const head = commitFile(wt, file, content);
    gitSync(repo, 'worktree', 'remove', '--force', wt);
    enqueueIntegration(db, { taskId: task, branch: `agent/${task}`, head });
    return head;
  };
  const row = (task: string) => integrationRows(db, task).at(-1)!;
  const notices = (kind: string) => pending(db, { includeWaiting: true }).filter((n) => n.key.startsWith(`team-${kind}:`)).map((n) => n.text);
  const due = () => teamDue(repo, { ...teamRecord(db), branch: 'main' });
  /** The owner has an uncommitted change, so main waits. */
  const dirty = () => writeFileSync(join(repo, 'README.md'), 'mine\n');
  const backlog = new FakeBacklog();
  const sched = new Scheduler({ db, backlog, config: cfg, layout: { root: agents, repo, worktrees: join(agents, 'worktrees'), review: join(agents, 'review') } });
  const claim = (id: string) => { backlog.add({ id }); return sched.claim(id, 'engineer'); };
  const adopt = () => adoptIntegrationBase(db, repo, 'main');
  return { root, repo, init, db, deps, ref, main, minions, has, queue, row, notices, due, dirty, claim, adopt, backlog, sched };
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

  it('without a working sandbox profile runs no command and lands nothing, verified before or not, with one notice; lands once it works', async () => {
    const mark = join(tmp('minions-gate-'), 'ran');
    const command = `echo x >> '${mark}'`;
    const s = setup([command]);
    const head = s.queue('task-1');
    s.db.addEvidence({ task_id: 'task-1', head_sha: head, kind: VERIFY_EVIDENCE, config_revision: 1, outcome: 'pass', details_json: JSON.stringify({ tree: s.ref(`${head}^{tree}`), commands: [command] }) });
    const team = (over: object) => ({ ...s.deps, team: { ...s.deps.team, gate: async () => ({ problem: 'no sandbox-exec', ...over }) } });
    expect(await runIntegrator(team({ nested: true }))).toMatchObject({ exit: 'held', settled: [] });
    expect(s.notices('gate')).toEqual([]); // a sandboxed shell started it: not the owner's problem
    for (let i = 0; i < 2; i++) expect(await runIntegrator(team({}))).toMatchObject({ exit: 'held', settled: [] });
    expect(s.notices('gate')).toEqual([expect.stringContaining('cannot be applied: no sandbox-exec')]);
    expect([s.main(), s.row('task-1').phase, s.row('task-1').attempt]).toEqual([s.init, 'queued', 0]);
    const verify = worktreeVerifier({ repo: s.repo, dir: join(s.root, 'agents', 'verify'), runDir: join(s.root, 'run-v'), rustStore: join(s.root, 'rust'), npmStore: join(s.root, 'npm'), logDir: join(s.root, 'logs'), gate: team({}).team.gate });
    expect(await verify({ key: 'k', head, commands: [command], setupCommands: [command], timeoutMs: 5_000, shouldStop: () => false }))
      .toEqual({ state: 'transient', detail: expect.stringContaining('cannot be applied: no sandbox-exec') });
    expect(existsSync(mark)).toBe(false);
    expect((await runIntegrator(s.deps)).settled).toMatchObject([{ taskId: 'task-1', phase: 'landed' }]);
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

  it('a task that conflicts with work on minions/main while main waits is repaired by merging the commit its brief names', async () => {
    const s = setup();
    s.deps.onSettled = async (r) => { if (s.db.publication(r.task_id)) await s.sched.settleIntegration(r); };
    await runIntegrator(s.deps); // creates the ref
    const eng = await s.claim('task-2');
    expect(eng.baseBranch).toBe('main'); // nothing waits yet
    s.dirty();
    s.queue('task-1', 'src/a/shared.txt', 'landed\n');
    await runIntegrator(s.deps);
    expect(s.main()).toBe(s.init);
    // The table counts the landing that main does not have yet.
    const at = new Date(Date.now() + 1000);
    expect((await maturityReport(s.repo, await s.deps.config(), at, teamRecord(s.db))).components).toMatchObject([{ name: 'src/a', tasks: ['task-1'] }]);

    const approve = async (head: string) => {
      await s.backlog.updateTask('task-2', (await s.backlog.getTask('task-2')).version, { status: 'merging' });
      s.db.upsertPublication({ task_id: 'task-2', branch: eng.branch, head_sha: head, mode: 'local', config_revision: 1 });
      enqueueIntegration(s.db, { taskId: 'task-2', branch: eng.branch, head });
    };
    mkdirSync(join(eng.worktree, 'src/a'), { recursive: true });
    const head = commitFile(eng.worktree, 'src/a/shared.txt', 'task\n');
    await s.sched.record(eng.leaseId, result({ branch: eng.branch, headSha: head, modifiedPaths: ['src/a/shared.txt'] }));
    await approve(head);
    await runIntegrator(s.deps);
    expect(s.row('task-2').phase).toBe('conflict');

    const repair = await s.sched.claim('task-2', 'engineer');
    expect(repair).toMatchObject({ baseBranch: 'minions/main', baseSha: s.minions() });
    const command = `git merge ${s.minions()}`;
    expect(repair.merge!.instruction).toContain(`Merge minions/main into the branch (\`${command}\``);
    expect(repair.priorFindings.find((f) => f.role === 'integrator')).toMatchObject({
      findings: [expect.stringContaining(`into minions/main (${s.minions()}) conflicts in: src/a/shared.txt`), expect.not.stringContaining('main')],
      nextAction: expect.stringContaining(`Merge minions/main (\`${command}\`) into the branch`),
    });
    gitSync(repair.worktree, 'merge', '-q', '-X', 'ours', '-m', 'repair', s.minions());
    const repaired = gitSync(repair.worktree, 'rev-parse', 'HEAD');
    await s.sched.record(repair.leaseId, result({ branch: repair.branch, headSha: repaired, modifiedPaths: ['src/a/shared.txt'] }));
    await approve(repaired);
    await runIntegrator(s.deps);
    expect([s.row('task-2').phase, s.main(), s.has(s.minions(), repaired)]).toEqual(['landed', s.init, true]);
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

  it.each([
    ['renamed', ['branch', '-m', 'main', 'trunk']],
    ['missing', ['update-ref', '-d', 'refs/heads/main']],
  ])('a %s main holds landings with one notice, is never created, and landings resume once it is back', async (_, remove) => {
    const s = setup();
    await runIntegrator(s.deps);
    s.queue('task-1');
    gitSync(s.repo, ...remove);
    for (let i = 0; i < 2; i++) expect(await runIntegrator(s.deps)).toMatchObject({ exit: 'held', settled: [] });
    expect(s.notices('repo')).toEqual([expect.stringMatching(/has no branch main\. Restore it, or change git\.baseBranch/)]);
    expect(pending(s.db, { includeWaiting: true })).toHaveLength(1);
    expect(teamRecord(s.db).notified).toBe('repo');
    expect(gitSync(s.repo, 'for-each-ref', 'refs/heads/main')).toBe('');
    expect(s.row('task-1')).toMatchObject({ phase: 'queued', attempt: 0 });

    gitSync(s.repo, 'update-ref', 'refs/heads/main', s.init);
    expect(await runIntegrator(s.deps)).toMatchObject({ exit: 'empty', settled: [{ taskId: 'task-1', phase: 'landed' }] });
    expect(teamRecord(s.db).notified).toBeNull();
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

describe('--adopt-base after a rewritten main', () => {
  const amend = (s: ReturnType<typeof setup>, file: string, content: string) => {
    writeFileSync(join(s.repo, file), content);
    gitSync(s.repo, 'add', file);
    gitSync(s.repo, 'commit', '-q', '--amend', '-m', 'amended');
    return s.main();
  };
  /** task-1 and task-2 landed on top of the owner's commit `own` and wait; then the owner amends `own`. */
  async function waiting(file = 'own.txt', commands?: string[]) {
    const s = setup(commands);
    await runIntegrator(s.deps);
    const own = commitFile(s.repo, 'own.txt', 'own\n');
    s.dirty();
    s.queue('task-1');
    s.queue('task-2');
    await runIntegrator(s.deps);
    const old = s.minions();
    gitSync(s.repo, 'checkout', '-q', '--', 'README.md');
    const accepted = amend(s, file, 'amended\n');
    expect((await runIntegrator(s.deps)).exit).toBe('halted');
    return { ...s, own, old, accepted };
  }
  const events = (s: ReturnType<typeof setup>, kind: string) => s.db.all<{ data_json: string }>('SELECT data_json FROM events WHERE kind = ?', kind).map((e) => JSON.parse(e.data_json) as unknown);

  it.each(['reset', 'amend'])('after a %s, the removed commits come back in neither ref with one more landing; the old SHA is recorded', async (how) => {
    const s = setup();
    const head = s.queue('task-1');
    await runIntegrator(s.deps);
    const old = s.main();
    if (how === 'reset') gitSync(s.repo, 'reset', '-q', '--hard', s.init); else amend(s, 'task-1.txt', 'mine\n');
    const accepted = s.main();
    expect((await runIntegrator(s.deps)).exit).toBe('halted');
    expect(integrationHalt(s.db)?.reason).toContain(`removed: ${old.slice(0, 7)}`);
    expect(await s.adopt()).toMatchObject({ base: accepted, pending: true });
    expect(await s.due()).toBe(true);
    s.queue('task-2');
    expect((await runIntegrator(s.deps)).exit).toBe('empty');
    expect(s.row('task-2')).toMatchObject({ phase: 'landed', base_sha: accepted });
    expect(s.main()).toBe(s.minions());
    expect(s.has(s.main(), old)).toBe(false);
    if (how === 'reset') expect(s.has(s.main(), head)).toBe(false);
    expect(integrationHalt(s.db)).toBeNull();
    expect(events(s, 'team-adopt')).toEqual([expect.objectContaining({ to: accepted, minions: old, shared: old })]);
  });

  it('with nothing queued, records the accepted main as the shared point, so the next check does not halt again', async () => {
    const s = setup();
    commitFile(s.repo, 'own.txt', 'own\n');
    await runIntegrator(s.deps);
    const accepted = amend(s, 'own.txt', 'amended\n');
    expect((await runIntegrator(s.deps)).exit).toBe('halted');
    await s.adopt();
    for (const check of ['adoption', 'next check']) {
      expect((await runIntegrator(s.deps)).exit, check).toBe('empty');
      expect([integrationHalt(s.db), teamRecord(s.db).shared, s.main(), s.minions()], check).toEqual([null, accepted, accepted, accepted]);
    }
    expect(await s.due()).toBe(false);
    expect((await s.claim('task-1')).baseSha).toBe(accepted);
  });

  it('replays landed work that was still waiting as one verified commit naming its tasks', async () => {
    const s = await waiting();
    const seen = join(s.root, 'seen');
    (await s.deps.config()).verification.commands = [`git rev-parse HEAD >> '${seen}'`];
    await s.adopt();
    expect((await runIntegrator(s.deps)).exit).toBe('empty');
    expect(gitSync(s.repo, 'rev-list', '--parents', '-n', '1', s.main()).split(' ')).toEqual([s.minions(), s.accepted]);
    expect(readFileSync(seen, 'utf8').trim()).toBe(s.main());
    expect(gitSync(s.repo, 'log', '-1', '--format=%b', s.main())).toBe('Minions-Task: task-1\nMinions-Task: task-2');
    expect(['own.txt', 'task-1.txt', 'task-2.txt'].map((f) => readFileSync(join(s.repo, f), 'utf8'))).toEqual(['amended\n', 'x\n', 'x\n']);
  });

  it.each(['conflicts', 'verification failed'])('waiting work whose replay fails (%s) gives one notice with its tasks and the old SHA', async (why) => {
    const s = await waiting(why === 'conflicts' ? 'task-1.txt' : 'own.txt');
    if (why !== 'conflicts') (await s.deps.config()).verification.commands = ['false'];
    await s.adopt();
    await runIntegrator(s.deps);
    await runIntegrator(s.deps);
    expect(s.notices('adopt')).toEqual([expect.stringMatching(new RegExp(`${why}.*task-1, task-2\\..*${s.old}`))]);
    expect([s.main(), s.minions()]).toEqual([s.accepted, s.accepted]);
    expect(integrationHalt(s.db)).toBeNull();
  });

  it('a main rewritten again after the acceptance moves nothing; accepting it still replays the waiting work', async () => {
    const s = await waiting();
    await s.adopt();
    const again = amend(s, 'own.txt', 'again\n');
    expect((await runIntegrator(s.deps)).exit).toBe('halted');
    expect(s.minions()).toBe(s.old);
    expect((await runIntegrator(s.deps)).exit).toBe('halted');
    await s.adopt();
    await runIntegrator(s.deps);
    expect(gitSync(s.repo, 'rev-parse', 'main^')).toBe(again);
    expect(existsSync(join(s.repo, 'task-2.txt'))).toBe(true);
  });

  it('a crash before or after any record of the adoption is continued by a repeat', async () => {
    for (let n = 1, pending = true; pending; n++) {
      const s = await waiting();
      await s.adopt();
      let writes = 0;
      const setMeta = s.db.setMeta.bind(s.db);
      // Odd: the process dies before the write (the git step before it happened); even: right after it.
      s.db.setMeta = (k, v) => {
        const die = k === 'team_base' && ++writes === Math.ceil(n / 2);
        if (die && n % 2) throw new Error('crash');
        setMeta(k, v);
        if (die) throw new Error('crash');
      };
      await expect(runIntegrator(s.deps)).rejects.toThrow('crash');
      s.db.setMeta = setMeta;
      pending = !!teamRecord(s.db).adopt;
      if (pending) expect(await s.due()).toBe(true);
      await runIntegrator(s.deps);
      expect([gitSync(s.repo, 'rev-parse', 'main^'), s.minions(), integrationHalt(s.db), teamRecord(s.db).adopt], `crash ${n}`).toEqual([s.accepted, s.main(), null, null]);
      expect(existsSync(join(s.repo, 'task-2.txt'))).toBe(true);
      if (!pending) expect(n).toBe(11); // five records, each crashed before and after
    }
  }, 180_000);

  /** A claimed task branch on the owner's commit `own`, approved and queued; then the owner rewrites `own` (no halt). */
  async function openBranch(file: string, rewrite?: (repo: string) => void) {
    const s = setup();
    await runIntegrator(s.deps);
    const own = commitFile(s.repo, 'own.txt', 'own\n');
    s.deps.onSettled = async (row) => { await s.sched.settleIntegration(row); };
    const { worktree, branch, leaseId } = await s.claim('task-1');
    const approve = async () => {
      const head = gitSync(worktree, 'rev-parse', 'HEAD');
      const t = await s.backlog.getTask('task-1');
      await s.backlog.updateTask('task-1', t.version, { status: 'merging' });
      s.db.upsertPublication({ task_id: 'task-1', branch, head_sha: head, mode: 'local', config_revision: 1 });
      enqueueIntegration(s.db, { taskId: 'task-1', branch, head });
      return head;
    };
    commitFile(worktree, file, 'task\n');
    await s.sched.release(leaseId, 'test');
    const head = await approve();
    if (rewrite) rewrite(s.repo); else amend(s, 'own.txt', 'amended\n');
    return { ...s, own, worktree, approve, head, status: async () => (await s.backlog.getTask('task-1')).status };
  }

  it.each([false, true])('an open branch from a removed commit is replayed, reviewed again, and lands without it (crash after the move: %s)', async (crash) => {
    const s = await openBranch('a.txt');
    const addEvent = s.db.addEvent.bind(s.db);
    if (crash) s.db.addEvent = (kind, ...a) => { if (kind === 'integration-replayed') { s.db.addEvent = addEvent; throw new Error('crash'); } return addEvent(kind, ...a); };
    await runIntegrator(s.deps);
    expect([s.row('task-1').phase, await s.status(), s.db.taskStage('task-1')?.position]).toEqual(['replayed', 'reviewing', 1]);
    const review = await s.sched.claim('task-1', 'reviewer');
    expect(review.expectedHead).toBe(gitSync(s.worktree, 'rev-parse', 'HEAD'));
    expect(gitSync(s.repo, 'diff', '--name-only', 'main', review.expectedHead)).toBe('a.txt');
    expect(gitSync(s.worktree, 'status', '--porcelain')).toBe('');
    await s.sched.release(review.leaseId, 'test');
    await s.approve();
    await runIntegrator(s.deps);
    expect([s.row('task-1').phase, await s.status(), s.has(s.main(), s.own), s.has(s.main(), s.head)]).toEqual(['landed', 'done', false, false]);
  });

  it.each([1, 2])('a branch that cleanly merged main after a reset does not bring back the content of %i removed commit(s)', async (removed) => {
    const s = await openBranch('a.txt', (repo) => gitSync(repo, 'reset', '-q', '--hard', 'HEAD^'));
    const merge = () => gitSync(s.worktree, 'merge', '-q', '-m', 'repair', 'main');
    if (removed === 2) {
      commitFile(s.repo, 'own2.txt', 'own\n');
      merge();
      await s.claim('task-2'); // records it as a base
      gitSync(s.repo, 'reset', '-q', '--hard', 'HEAD^');
    }
    commitFile(s.repo, 'm.txt', 'one\n');
    merge();
    await s.approve();
    commitFile(s.repo, 'm.txt', 'two\n'); // a replay from the removed commit alone would conflict here
    await runIntegrator(s.deps);
    expect(s.row('task-1').phase).toBe('replayed');
    await s.approve();
    await runIntegrator(s.deps);
    expect(s.row('task-1').phase).toBe('landed');
    expect(gitSync(s.repo, 'ls-tree', '--name-only', 'main').split('\n')).toEqual(['README.md', 'a.txt', 'm.txt']);
    expect(gitSync(s.repo, 'show', 'main:m.txt')).toBe('two');
  });

  it('a conflicting replay goes to the repair cycle, and the repaired branch does not bring the commit back', async () => {
    const s = await openBranch('own.txt');
    await runIntegrator(s.deps);
    expect([s.row('task-1').phase, await s.status(), gitSync(s.worktree, 'rev-parse', 'HEAD')]).toEqual(['conflict', 'changes-requested', s.head]);
    gitSync(s.worktree, 'merge', '-q', '-X', 'ours', '-m', 'repair', 'main');
    await s.approve();
    await runIntegrator(s.deps);
    expect(s.row('task-1').phase).toBe('replayed');
    await s.approve();
    await runIntegrator(s.deps);
    expect([s.row('task-1').phase, s.has(s.main(), s.own), readFileSync(join(s.repo, 'own.txt'), 'utf8')]).toEqual(['landed', false, 'task\n']);
  });
});
