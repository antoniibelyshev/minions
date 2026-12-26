// What is left of `minions upgrade --server` (docs/design/minions-server.md S7) on real temporary repositories: the owner's,
// and the agents' clone with landed, open and uncommitted work. Only the team's processes and the runtime CLI's
// process boundary are fakes: the same export code runs in this process.
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Runner } from '../../src/core/exec.js';

vi.mock('../../src/plugin/generate.js', () => ({ generatePlugin: async () => [] }));

import { hostRuntimePaths, projectPaths } from '../../src/core/paths.js';
import { saveDefaults } from '../../src/host/auth.js';
import { provisionPublisherToken, provisionTelegramToken } from '../../src/host/credentials.js';
import { backUp, copyCommits, preflight, stopTeam, type MigrateDeps } from '../../src/host/migrate-server.js';
import { loadProjectJson } from '../../src/host/project.js';
import { setAutostart } from '../../src/host/registry.js';
import { HostRuntime, prepareHostRuntime } from '../../src/host/runtime.js';
import { inspectStateBackup } from '../../src/host/transfer.js';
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
  await saveDefaults({ telegram: { owner: '1', group: '-1005' } });
  for (const d of ['backlog', 'notes', 'briefs', 'results']) mkdirSync(join(hp.state, d), { recursive: true });
  writeFileSync(join(hp.state, 'notes', 'n.md'), 'a note\n');
  writeFileSync(join(hp.state, 'backlog', 'task-1.md'), 'a task\n');
  const db = openDb(join(hp.state, 'minions.db'));
  db.addEvent('worker-start', 'task-1', { usd: 1.5 });
  db.addEvent('worker-stop', 'task-1');
  db.setMeta('kept', 'yes');
  db.close();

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
    api: async () => ({ callRetry: async () => ({}) }),
    sleep: {
      live: async () => team.live,
      handle: async () => ({ exec: async (args) => ({ code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: args[1] === 'status'
        ? { paused: { starts: true, intake: false }, draining: null, activeLeases: Array.from({ length: team.workers }, (_, i) => ({ id: `l${i}` })) } : { jobs: [] } }) }) }),
      down: async () => { seen.push(`down with ${team.workers} workers`); team.live = false; return true; },
      start: async () => { seen.push('start'); team.live = true; return { ok: true, detail: '' }; },
    },
    serverRunning: async () => true, sandboxProblem: async () => null, freeBytes: async () => 2 ** 40,
    log: () => undefined,
    wait: async () => { seen.push('wait'); team.workers = 0; },
  };
  return { repo, id, project, hp, deps, team, seen, old, landed, open, uncommitted, mine };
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

it('a branch of the owner at another commit stops the copy, and the steps so far can be taken back', async () => {
  const s = await setup();
  git(s.repo, 'branch', 'agent/uncommitted', 'main');
  const before = refs(s.repo);
  const undo: (() => Promise<unknown>)[] = [];
  await expect(copyCommits(s.project, s.deps.host, undo)).rejects.toThrow(/another commit on agent\/uncommitted/);
  for (const step of undo.reverse()) await step();
  expect(refs(s.repo)).toBe(before);
});

it('waits for the work, stops the team and backs up the state and both repositories', async () => {
  const s = await setup();
  s.team.workers = 1;
  await stopTeam(s.id, s.deps);
  expect(s.seen).toEqual(['wait', 'down with 0 workers']);

  const { clone, owner, state } = await backUp(s.project, s.deps.host);
  for (const f of [clone, owner, state]) {
    expect(f.startsWith(projectPaths(s.id).exportsDir)).toBe(true);
    expect(statSync(f).mode & 0o777).toBe(0o600);
  }
  const heads = (bundle: string) => git(s.repo, 'bundle', 'list-heads', bundle);
  for (const c of [s.landed, s.open, s.uncommitted]) expect(heads(clone)).toContain(c);
  expect(heads(owner)).toContain(`${s.mine} refs/heads/main`);
  expect(heads(owner)).toContain('refs/remotes/minions/agent/gone');
  expect((await inspectStateBackup(state)).manifest.files.map((f) => f.path)).toEqual(expect.arrayContaining(['minions.db', 'notes/n.md']));
});

type Setup = Awaited<ReturnType<typeof setup>>;
const sandboxOff = (s: Setup) => writeFileSync(projectPaths(s.id).configLocalJson, JSON.stringify({ coordinator: { sandbox: false } }));
const REFUSALS: [string, RegExp, (s: Setup) => unknown][] = [
  ['the sandbox is off', /sandbox is off/, sandboxOff],
  ['it talks only in the terminal', /communication\.channel/, (s) => writeFileSync(projectPaths(s.id).configLocalJson, JSON.stringify({ communication: { channel: 'terminal' } }))],
  ['a workspace of an earlier move', /retired-workspace exists/, (s) => mkdirSync(join(s.hp.root, 'retired-workspace'))],
  ['the sandbox does not work', /no profile/, (s) => { s.deps.sandboxProblem = async () => 'no profile'; }],
  ['a password in a remote URL', /remote up\.stream contains/, (s) => git(s.repo, 'remote', 'add', 'up.stream', 'https://me:hunter2@example.com/x.git')],
  ['a token in a push URL', /remote origin contains/, (s) => { git(s.repo, 'remote', 'add', 'origin', 'git@example.com:x.git'); git(s.repo, 'config', 'remote.origin.pushurl', 'https://hunter2@example.com/x.git'); }],
  ['a shallow repository', /shallow clone/, (s) => writeFileSync(join(s.repo, '.git', 'shallow'), `${s.old}\n`)],
  ['no base branch', /has no branch main/, (s) => git(s.repo, 'branch', '-m', 'main', 'trunk')],
  ['the server does not run', /server does not run/, (s) => { s.deps.serverRunning = async () => false; }],
  ['no group is bound', /no Telegram group/, () => saveDefaults({})],
  ['no room for the backup', /MiB are free/, (s) => { s.deps.freeBytes = async () => 1024; }],
];
it.each(REFUSALS)('refuses before any write: %s', async (_name, message, change) => {
  const s = await setup();
  await change(s);
  const before = [files(env.home), files(join(s.repo, '.git'))];
  const e = await preflight(s.project, s.deps).then(() => null, (x: unknown) => x as Error);
  expect(e?.message).toMatch(message);
  expect(JSON.stringify([e, e?.message])).not.toContain('hunter2');
  expect([files(env.home), files(join(s.repo, '.git'))]).toEqual(before);
  expect(s.seen).toEqual([]);
});

it('accepts a project of telegram-hub without a group when the server is there too', async () => {
  const s = await setup();
  await saveDefaults({});
  await provisionPublisherToken({ token: `thub_${'s'.repeat(32)}` });
  s.deps.api = async () => null;
  await expect(preflight(s.project, s.deps)).rejects.toThrow(/not connected to telegram-hub/);
  await provisionTelegramToken({ projectId: s.id, repoPath: s.repo, token: `thub_${'p'.repeat(32)}` });
  await expect(preflight(s.project, s.deps)).resolves.toBeUndefined();
});
