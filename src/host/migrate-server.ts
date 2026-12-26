// What is left of `minions upgrade --server` (docs/design/minions-server.md S7): check the project, stop its team, back
// up and bring the commits of its private clone into the owner's repository. Task 24 removed the option and the switch,
// so nothing calls this any more; task 25 removes the file.
import { existsSync } from 'node:fs';
import { chmod, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { BotApi } from '../../packages/telegram-channel/src/index.js';
import { MinionsError } from '../core/errors.js';
import { run } from '../core/exec.js';
import { ensureDir } from '../core/fsutil.js';
import { projectPaths } from '../core/paths.js';
import { hostHardeningFromEnv } from '../runtime/coordinator.js';
import { openDb } from '../runtime/db.js';
import { gateRefusal, seatbeltGate } from '../runtime/gate-sandbox.js';
import { gateGit, hardenedGit } from '../runtime/git-hardening.js';
import { runtimePaths } from '../runtime/paths.js';
import { DB_NAME, STATE_BACKUP_DIRS } from '../runtime/state-backup.js';
import { repoState, saveTeam, TEAM_META } from '../runtime/team-base.js';
import { loadDefaults } from './auth.js';
import { publisherOnHub, readPublisherToken } from './credentials.js';
import { parseHubCredential } from '../telegram/hub-client.js';
import { remoteUrlProblem } from './discovery.js';
import { projectOnHub } from './new-project.js';
import { loadEffectiveConfig, type ProjectJson } from './project.js';
import { serviceHost, serviceState } from './publisher-service.js';
import { loadRegistry, setSleeping } from './registry.js';
import { HostRuntime } from './runtime.js';
import { parkStep, realSleepDeps, type SleepDeps } from './sleep.js';
import { exportRepo, exportState } from './transfer.js';

export interface MigrateDeps {
  host: HostRuntime;
  sleep: SleepDeps;
  serverRunning(): Promise<boolean>;
  /** The group's bot, or null when the server uses telegram-hub; throws when it has no stored token. */
  api(): Promise<Pick<BotApi, 'callRetry'> | null>;
  /** Why the sandbox does not work for the owner's repository; null: it does. */
  sandboxProblem(): Promise<string | null>;
  freeBytes(dir: string): Promise<number>;
  log(line: string): void;
  /** Between two looks at a team that still works. */
  wait(): Promise<void>;
}
export function realMigrateDeps(p: ProjectJson, o: Pick<MigrateDeps, 'log'>): MigrateDeps {
  const host = new HostRuntime(p);
  return {
    ...o, host, sleep: realSleepDeps(),
    serverRunning: async () => (await serviceState(serviceHost())).active === 'running',
    async api() {
      const cred = await readPublisherToken();
      if (!cred) throw refuse('the bot of the group has no stored token', 'Run `minions auth publisher`.');
      if (parseHubCredential(cred.token)) return null;
      return new BotApi({ token: cred.token, errors: {
        auth: { message: 'Telegram rejected the token of the group\'s bot.', hint: 'Store it again with `minions auth publisher`.' }, conflict: { message: 'Another process polls the bot.', hint: 'Try again.' } } });
    },
    async sandboxProblem() {
      const env = new HostRuntime({ ...p, layout: 'checkout' }).env();
      const g = await seatbeltGate({ hardening: () => hostHardeningFromEnv(env, runtimePaths(env)) })(
        { repo: p.repoPath, dir: join(host.paths.workspace, 'integration'), runDir: join(host.paths.state, 'run', 'integration') });
      return 'problem' in g ? gateRefusal(g.problem) : null;
    },
    freeBytes: async (dir) => { const s = await statfs(dir); return s.bavail * s.bsize; },
    wait: () => new Promise((r) => setTimeout(r, 5000)),
  };
}

const refuse = (message: string, hint?: string) => new MinionsError('PRECONDITION', `Not migrated: ${message}.`, hint);

const retiredWorkspace = (host: HostRuntime) => join(host.paths.root, 'retired-workspace');

/** Step 1. Reads only. */
export async function preflight(p: ProjectJson, d: MigrateDeps): Promise<void> {
  if (p.layout) throw refuse('its agents already work in your repository');
  const { config } = await loadEffectiveConfig(p);
  if (config.communication.channel === 'terminal') throw refuse('it talks only in the terminal (communication.channel), so nobody would answer in its topic', 'Run `minions settings set communication.channel auto` first.');
  if (existsSync(retiredWorkspace(d.host))) throw refuse(`${retiredWorkspace(d.host)} exists from an earlier move`);
  if (config.coordinator?.sandbox === false) {
    throw refuse('its sandbox is off (coordinator.sandbox false), so agents could reach your working tree', 'Run `minions settings set coordinator.sandbox true` first.');
  }
  const bad = await repoState(p.repoPath, p.baseBranch, p.gitCommonDir);
  if (bad) throw refuse(bad.message, bad.hint);
  const remote = await remoteUrlProblem(p.repoPath);
  if (remote) throw refuse(remote.message, remote.hint);
  if (!(await d.serverRunning())) throw refuse('the minions server does not run', 'Run `minions start` outside a repository, or see `minions doctor` there.');
  if (await publisherOnHub()) {
    if (!(await projectOnHub(p.projectId))) throw refuse('it is not connected to telegram-hub, which the server uses', 'Run `minions auth telegram --hub` first.');
  } else if (!(await loadDefaults()).telegram?.group) throw refuse('no Telegram group is bound', 'Send /here in the General topic of your group.');
  await d.api();
  if (!(await d.host.prepared()) || !existsSync(d.host.paths.repo)) throw refuse('its team was never started', 'Run `minions start --no-attach` first.');
  const sandbox = await d.sandboxProblem();
  if (sandbox) throw refuse(sandbox, 'It needs macOS with /usr/bin/sandbox-exec; run this from a normal terminal.');
  const { repo, state } = d.host.paths;
  const du = await run('du', ['-sk', join(repo, '.git'), p.gitCommonDir, ...[...STATE_BACKUP_DIRS, DB_NAME].map((f) => join(state, f)).filter(existsSync)], { allowFailure: true });
  // Twice: each bundle and archive is written next to the runtime first, and the clone's objects are copied as well.
  const need = 2 * 1024 * du.stdout.split('\n').reduce((n, l) => n + (parseInt(l, 10) || 0), 0);
  const free = await d.freeBytes(projectPaths(p.projectId).dir);
  if (free < need) throw refuse(`the backup may need ${Math.ceil(need / 2 ** 20)} MiB and ${Math.floor(free / 2 ** 20)} MiB are free`);
}

/** Step 2, as `minions down` does it. The server may be the one that stops the team. */
export async function stopTeam(id: string, d: MigrateDeps): Promise<void> {
  await setSleeping(id, true);
  for (let told = ''; ;) {
    const r = await parkStep(id, d.sleep);
    if (r.state === 'awake' && (await loadRegistry()).projects[id]?.autostart) throw new MinionsError('CONFLICT', 'Not migrated: the project was woken meanwhile.');
    if (r.state !== 'waiting') return;
    if (told !== r.waits) d.log(`Waiting for ${told = r.waits}. \`minions start\` in another terminal cancels.`);
    await d.wait();
  }
}

export interface Backups { clone: string; owner: string; state: string }
/** Step 3. */
export async function backUp(p: ProjectJson, host: HostRuntime): Promise<Backups> {
  const dir = projectPaths(p.projectId).exportsDir;
  await ensureDir(dir);
  const bundle = async (name: string, repo: string) => {
    const file = join(dir, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.bundle`);
    await hardenedGit(repo, ['bundle', 'create', '--quiet', file, '--all'], false, { timeoutMs: 600_000 });
    await chmod(file, 0o600);
    return file;
  };
  const state = (await exportState(p, { target: host.transferTarget() })).archive;
  return { state, clone: await bundle('clone', host.paths.repo), owner: await bundle('owner', p.repoPath) };
}

export interface Copied { base: string; shared: string; branches: string[] }
type Undo = (() => Promise<unknown>)[];

/**
 * Step 4: the clone's base branch becomes minions/<base>, and each agent branch that is not in it a local branch. The
 * steps that take it back go onto `undo`, also when it fails halfway.
 */
export async function copyCommits(p: ProjectJson, host: HostRuntime, undo: Undo): Promise<Copied> {
  const git = async (...args: string[]) => (await gateGit(p.repoPath, args)).stdout.trim();
  const refs = async (...args: string[]) => new Map((await git('for-each-ref', '--format=%(refname) %(objectname)', ...args)).split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]));
  const ours = 'refs/remotes/minions/', team = `${ours}${p.baseBranch}`;
  const before = await refs(ours); // earlier pulls left refs here
  undo.push(async () => {
    const now = await refs(ours);
    for (const [ref, sha] of now) if (!before.has(ref)) await git('update-ref', '--no-deref', '-d', ref, sha);
    for (const [ref, sha] of before) if (now.get(ref) !== sha) await git('update-ref', '--no-deref', ref, sha);
  });
  await exportRepo(p, { target: host.transferTarget() });
  const base = (await refs(team)).get(team);
  if (!base) throw refuse(`the agents' workspace has no branch ${p.baseBranch}`);
  const shared = (await gateGit(p.repoPath, ['merge-base', `refs/heads/${p.baseBranch}`, base], true)).stdout.trim();
  if (!shared) throw refuse(`${p.baseBranch} and minions/${p.baseBranch} have no common commit`);

  const open = [...await refs(`--no-merged=${team}`, `${ours}agent/`)].map(([ref, sha]) => ({ ref: `refs/heads/${ref.slice(ours.length)}`, sha }));
  const mine = await refs('refs/heads/agent/');
  const taken = open.filter((b) => (mine.get(b.ref) ?? b.sha) !== b.sha).map((b) => b.ref.slice('refs/heads/'.length));
  if (taken.length) throw new MinionsError('CONFLICT', `Not migrated: your repository has another commit on ${taken.join(', ')}.`, 'Rename or delete that branch, then run it again.');
  for (const { ref, sha } of open.filter((b) => !mine.has(b.ref))) {
    await git('update-ref', '--no-deref', '-m', 'minions: migrate', ref, sha, ''); // '': only when it is still absent
    undo.push(() => git('update-ref', '--no-deref', '-d', ref, sha));
  }

  const db = openDb(join(host.paths.state, DB_NAME));
  try {
    const old = db.getMeta(TEAM_META);
    undo.push(async () => {
      const again = openDb(join(host.paths.state, DB_NAME));
      try { if (old === undefined) again.deleteMeta(TEAM_META); else again.setMeta(TEAM_META, old); } finally { again.close(); }
    });
    saveTeam(db, { shared, landed: base });
  } finally { db.close(); }
  return { base, shared, branches: open.map((b) => b.ref.slice('refs/heads/'.length)) };
}
