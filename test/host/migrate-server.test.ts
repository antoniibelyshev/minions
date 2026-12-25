// `minions upgrade --server` (docs/design/minions-server.md S7, steps 1 to 4) on real temporary repositories: the owner's,
// and the agents' clone with landed, open and uncommitted work. Only the team's processes and the runtime CLI's
// process boundary are fakes: the same export code runs in this process.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Runner } from '../../src/core/exec.js';

vi.mock('../../src/plugin/generate.js', () => ({ generatePlugin: async () => [] }));

import { hostRuntimePaths, projectPaths } from '../../src/core/paths.js';
import { saveDefaults } from '../../src/host/auth.js';
import { copyCommits, migrateToServer, type MigrateDeps } from '../../src/host/migrate-server.js';
import { loadProjectJson } from '../../src/host/project.js';
import { loadRegistry, setAutostart } from '../../src/host/registry.js';
import { HostRuntime, prepareHostRuntime } from '../../src/host/runtime.js';
import { inspectStateBackup } from '../../src/host/transfer.js';
import { buildProgram } from '../../src/program.js';
import { openDb } from '../../src/runtime/db.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { createStateBackup } from '../../src/runtime/state-backup.js';
import { teamBase, teamRecord } from '../../src/runtime/team-base.js';
import { exportWorkspace } from '../../src/runtime/workspace.js';
import { workspaceLayout } from '../../src/runtime/worktree.js';
import { git, initFromTemplate, withHome } from './fixtures.js';

let env: ReturnType<typeof withHome>;
beforeEach(() => {
  env = withHome();
  vi.stubEnv('MINIONS_CREDENTIAL_STORE', 'file');
  vi.stubEnv('MINIONS_RUNTIME', undefined);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); env.cleanup(); });

const refs = (repo: string) => git(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
const sha = (repo: string, rev: string) => git(repo, 'rev-parse', '--verify', '--quiet', rev);
function commit(dir: string, file: string): string {
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, 'add', file);
  git(dir, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-q', '-m', file);
  return git(dir, 'rev-parse', 'HEAD');
}
/** Every file below `dir` with its size and time of change. */
const files = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort().map((f) => { const s = statSync(join(dir, f)); return `${f} ${s.size} ${s.mtimeMs}`; });

/** A running project of the old layout. The owner pulled once (minions/* refs are there) and committed on main since. */
async function setup() {
  const { repo, projectId: id } = await initFromTemplate(env.root);
  const project = await loadProjectJson(id);
  const hp = hostRuntimePaths(id);
  await prepareHostRuntime(project);
  await setAutostart(id, true);
  await saveDefaults({ telegram: { owner: '1', group: '-100' } });
  for (const d of ['backlog', 'notes', 'briefs', 'results']) mkdirSync(join(hp.state, d), { recursive: true });
  writeFileSync(join(hp.state, 'notes', 'n.md'), 'a note\n');
  openDb(join(hp.state, 'minions.db')).close();

  git(env.root, 'clone', '-q', repo, hp.repo);
  const worktree = (name: string) => { const dir = join(hp.workspace, 'worktrees', name); git(hp.repo, 'worktree', 'add', '-q', '-b', `agent/${name}`, dir, 'main'); return dir; };
  const old = sha(repo, 'main');
  const landed = commit(worktree('landed'), 'landed.txt');
  git(hp.repo, 'merge', '-q', '--ff-only', 'agent/landed');
  const open = commit(worktree('open'), 'open.txt');
  const dirty = worktree('uncommitted');
  const uncommitted = commit(dirty, 'first.txt');
  writeFileSync(join(dirty, 'second.txt'), 'not committed\n');
  git(repo, 'update-ref', 'refs/remotes/minions/main', old);
  git(repo, 'update-ref', 'refs/remotes/minions/agent/gone', old); // the next export prunes it
  const mine = commit(repo, 'mine.txt');

  const runner: Runner = async (_cmd, args) => {
    const data = args[1] === 'export' ? { ...await exportWorkspace(args[2]!, { base: 'main', layout: workspaceLayout(hp.workspace) }), tasks: [] }
      : await createStateBackup(runtimePaths({ MINIONS_STATE_DIR: hp.state, MINIONS_SECRETS_DIR: projectPaths(id).secretsDir }), args[2]!);
    return { code: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' };
  };
  const seen: string[] = [];
  const team = { live: true, workers: 0 };
  const deps: MigrateDeps = {
    host: new HostRuntime(project, runner),
    sleep: {
      live: async () => team.live,
      handle: async () => ({ exec: async (args) => ({ code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: args[1] === 'status'
        ? { paused: { starts: true, intake: false }, draining: null, activeLeases: Array.from({ length: team.workers }, (_, i) => ({ id: `l${i}` })) } : { jobs: [] } }) }) }),
      down: async () => { seen.push(`down with ${team.workers} workers`); team.live = false; return true; },
      start: async () => { seen.push('start'); team.live = true; return { ok: true, detail: '' }; },
    },
    serverRunning: async () => true, sandboxProblem: async () => null, freeBytes: async () => 2 ** 40,
    confirm: async () => { seen.push('confirm'); return true; }, log: () => undefined,
    wait: async () => { seen.push('wait'); team.workers = 0; },
  };
  return { repo, id, project, hp, deps, team, seen, dirty, old, landed, open, uncommitted, mine };
}

it('brings landed, open and uncommitted work into the owner\'s repository', async () => {
  const s = await setup();
  const before = refs(s.repo);
  const undo: (() => Promise<unknown>)[] = [];
  const r = await copyCommits(s.project, s.deps.host, undo);

  expect(r).toEqual({ base: s.landed, shared: s.old, branches: ['agent/open', 'agent/uncommitted'] });
  expect(sha(s.repo, 'refs/remotes/minions/main')).toBe(s.landed);
  expect(sha(s.repo, 'refs/heads/agent/open')).toBe(s.open);
  expect(sha(s.repo, 'refs/heads/agent/uncommitted')).toBe(s.uncommitted);
  expect(git(s.repo, 'branch', '--list', 'agent/landed')).toBe('');
  expect(sha(s.repo, 'main')).toBe(s.mine);
  const db = openDb(join(s.hp.state, 'minions.db'));
  try {
    const rec = teamRecord(db);
    expect(rec).toMatchObject({ shared: s.old, landed: s.landed });
    // The owner's commit and the landing are both kept: the integrator merges them.
    expect((await teamBase(s.repo, { ...rec, branch: 'main' })).relation).toBe('diverged');
    for (const step of undo.reverse()) await step();
    expect(teamRecord(db)).toEqual({ shared: null, landed: null });
  } finally { db.close(); }
  expect(refs(s.repo)).toBe(before);
});

it('waits for the work, backs up, copies, and until the switch exists puts everything back', async () => {
  const s = await setup();
  s.team.workers = 1;
  const before = [refs(s.repo), refs(s.hp.repo), git(s.repo, 'status', '--porcelain')];
  const r = await migrateToServer(s.project, s.deps);

  expect(s.seen).toEqual(['confirm', 'wait', 'down with 0 workers', 'start']);
  expect(r).toMatchObject({ undone: true, copied: { base: s.landed, branches: ['agent/open', 'agent/uncommitted'] } });
  const { clone, owner, state } = r.backups!;
  for (const f of [clone, owner, state]) {
    expect(f.startsWith(projectPaths(s.id).exportsDir)).toBe(true);
    expect(statSync(f).mode & 0o777).toBe(0o600);
  }
  const heads = (bundle: string) => git(s.repo, 'bundle', 'list-heads', bundle);
  for (const c of [s.landed, s.open, s.uncommitted]) expect(heads(clone)).toContain(c);
  expect(heads(owner)).toContain(`${s.mine} refs/heads/main`);
  expect(heads(owner)).toContain('refs/remotes/minions/agent/gone');
  expect((await inspectStateBackup(state)).manifest.files.map((f) => f.path)).toEqual(expect.arrayContaining(['minions.db', 'notes/n.md']));

  expect([refs(s.repo), refs(s.hp.repo), git(s.repo, 'status', '--porcelain')]).toEqual(before);
  expect(readFileSync(join(s.dirty, 'second.txt'), 'utf8')).toBe('not committed\n');
  const entry = (await loadRegistry()).projects[s.id]!;
  expect([entry.autostart, entry.sleeping, entry.topicId]).toEqual([true, undefined, undefined]);
  expect((await loadProjectJson(s.id)).layout).toBeUndefined();
});

it('stops at a branch of the owner with the same name and another commit, and puts everything back', async () => {
  const s = await setup();
  git(s.repo, 'branch', 'agent/uncommitted', 'main');
  const before = refs(s.repo);
  await expect(migrateToServer(s.project, s.deps)).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('agent/uncommitted') });
  expect(refs(s.repo)).toBe(before);
  expect(s.seen.at(-1)).toBe('start');
});

it('names what could not be put back, next to the cause', async () => {
  const s = await setup();
  git(s.repo, 'branch', 'agent/open', 'main');
  s.deps.sleep.start = async () => ({ ok: false, detail: 'no tmux' });
  await expect(migrateToServer(s.project, s.deps)).rejects.toThrow(/another commit on agent\/open.*Not everything was put back: the team did not start \(no tmux\)/);
});

it('leaves a sleeping project asleep', async () => {
  const s = await setup();
  await setAutostart(s.id, false);
  s.team.live = false;
  await migrateToServer(s.project, s.deps);
  expect(s.seen).not.toContain('start');
  expect((await loadRegistry()).projects[s.id]!.autostart).toBeUndefined();
});

type Setup = Awaited<ReturnType<typeof setup>>;
const sandboxOff = (s: Setup) => writeFileSync(projectPaths(s.id).configLocalJson, JSON.stringify({ coordinator: { sandbox: false } }));
const REFUSALS: [string, RegExp, (s: Setup) => unknown][] = [
  ['the sandbox is off', /sandbox is off/, sandboxOff],
  ['the sandbox does not work', /no profile/, (s) => { s.deps.sandboxProblem = async () => 'no profile'; }],
  ['a password in a remote URL', /remote up\.stream contains/, (s) => git(s.repo, 'remote', 'add', 'up.stream', 'https://me:hunter2@example.com/x.git')],
  ['a token in a push URL', /remote origin contains/, (s) => { git(s.repo, 'remote', 'add', 'origin', 'git@example.com:x.git'); git(s.repo, 'config', 'remote.origin.pushurl', 'https://hunter2@example.com/x.git'); }],
  ['a shallow repository', /shallow clone/, (s) => writeFileSync(join(s.repo, '.git', 'shallow'), `${s.old}\n`)],
  ['no base branch', /has no branch main/, (s) => git(s.repo, 'branch', '-m', 'main', 'trunk')],
  ['the server does not run', /server does not run/, (s) => { s.deps.serverRunning = async () => false; }],
  ['no group is bound', /no Telegram group/, () => saveDefaults({})],
  ['no room for the backup', /MiB are free/, (s) => { s.deps.freeBytes = async () => 1024; }],
  ['no confirmation', /not confirmed/, (s) => { s.deps.confirm = async () => false; }],
];
it.each(REFUSALS)('refuses before any write: %s', async (_name, message, change) => {
  const s = await setup();
  await change(s);
  const before = [files(env.home), files(join(s.repo, '.git'))];
  const e = await migrateToServer(s.project, s.deps).then(() => null, (x: unknown) => x as Error);
  expect(e?.message).toMatch(message);
  expect(JSON.stringify([e, e?.message])).not.toContain('hunter2');
  expect([files(env.home), files(join(s.repo, '.git'))]).toEqual(before);
  expect(s.seen).toEqual([]);
});

it('`minions upgrade --server` in the repository runs these checks, takes no other upgrade option and stays out of the help', async () => {
  const s = await setup();
  sandboxOff(s);
  vi.spyOn(process, 'cwd').mockReturnValue(s.repo);
  vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
  const cli = async (...args: string[]) => {
    let out = '';
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((t: string) => { out += t; return true; }) as never);
    const program = buildProgram();
    const capture = (c: Command) => { c.exitOverride(); c.commands.forEach(capture); };
    capture(program);
    await program.parseAsync(['node', 'minions', '--json', ...args]).catch(() => undefined);
    write.mockRestore();
    return out;
  };
  expect(await cli('upgrade', '--server', '--dry-run')).toContain('sandbox is off');
  expect(await cli('upgrade', '--server', '--all')).toContain('--server goes with no other option');
  for (const args of [['upgrade', '--help'], ['help', 'upgrade']]) {
    const help = await cli(...args);
    expect(help).toContain('--rebuild-cli');
    expect(help).not.toContain('--server');
  }
  expect(existsSync(projectPaths(s.id).exportsDir) ? readdirSync(projectPaths(s.id).exportsDir) : []).toEqual([]);
});
