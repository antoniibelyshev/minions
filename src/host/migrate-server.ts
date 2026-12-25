// `minions upgrade --server` (docs/design/minions-server.md S7), steps 1 to 4: check the project, stop its team, back up,
// and bring the commits of its private clone into the owner's repository. Hidden until the switch exists (steps 5 to 7):
// until then the copy is undone and the team starts again, on success as on a failure; the backups stay.
import { existsSync } from 'node:fs';
import { chmod, statfs } from 'node:fs/promises';
import { basename, join } from 'node:path';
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
import { loadEffectiveConfig, type ProjectJson } from './project.js';
import { serviceHost, serviceState } from './publisher-service.js';
import { loadRegistry, setAutostart, setSleeping } from './registry.js';
import { HostRuntime, prepareHostRuntime } from './runtime.js';
import { parkStep, realSleepDeps, type SleepDeps } from './sleep.js';
import { exportRepo, exportState } from './transfer.js';

export interface MigrateDeps {
  host: HostRuntime;
  sleep: SleepDeps;
  serverRunning(): Promise<boolean>;
  /** Why the sandbox does not work for the owner's repository; null: it does. */
  sandboxProblem(): Promise<string | null>;
  freeBytes(dir: string): Promise<number>;
  confirm(question: string): Promise<boolean>;
  log(line: string): void;
  /** Between two looks at a team that still works. */
  wait(): Promise<void>;
}
export function realMigrateDeps(p: ProjectJson, o: Pick<MigrateDeps, 'confirm' | 'log'>): MigrateDeps {
  const host = new HostRuntime(p);
  return {
    ...o, host, sleep: realSleepDeps(),
    serverRunning: async () => (await serviceState(serviceHost())).active === 'running',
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

/** Remotes of `repo` whose URL holds a password or, over HTTP, a user name (tokens are given as one). Never returns the URL. */
async function remotesWithPassword(repo: string): Promise<string[]> {
  const r = await gateGit(repo, ['config', '-z', '--get-regexp', '^remote\\..*\\.(push)?url$'], true);
  if (r.code > 1) throw refuse(`the remotes of ${repo} could not be read`);
  const hits = r.stdout.split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('\n')), l.slice(l.indexOf('\n') + 1)] as const).filter(([, url]) => {
    try { const u = new URL(url); return !!u.password || (!!u.username && /^https?:$/.test(u.protocol)); } catch { return false; } // scp-style: no password
  });
  return [...new Set(hits.map(([key]) => key.replace(/^remote\.(.*)\.(push)?url$/, '$1')))];
}

/** Step 1. Reads only. */
async function preflight(p: ProjectJson, d: MigrateDeps): Promise<void> {
  if (p.layout) throw refuse('its agents already work in your repository');
  if ((await loadEffectiveConfig(p)).config.coordinator?.sandbox === false) {
    throw refuse('its sandbox is off (coordinator.sandbox false), so agents could reach your working tree', 'Run `minions settings set coordinator.sandbox true` first.');
  }
  const bad = await repoState(p.repoPath, p.baseBranch, p.gitCommonDir);
  if (bad) throw refuse(bad.message, bad.hint);
  const remotes = await remotesWithPassword(p.repoPath);
  if (remotes.length) throw refuse(`the URL of remote ${remotes.join(', ')} contains a password or token, which agents could read`, 'Use a credential helper or SSH: `git remote set-url <name> <url without it>`.');
  if (!(await d.serverRunning())) throw refuse('the minions server does not run', 'Run `minions start` outside a repository, or see `minions doctor`.');
  if (!(await loadDefaults()).telegram?.group) throw refuse('no Telegram group is bound', 'Send /here in the General topic of your group.');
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
async function stopTeam(id: string, d: MigrateDeps): Promise<void> {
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
async function backUp(p: ProjectJson, host: HostRuntime): Promise<Backups> {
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

export interface MigrateResult { projectId: string; dryRun: boolean; backups?: Backups; copied?: Copied; undone: boolean }

export async function migrateToServer(p: ProjectJson, d: MigrateDeps, o: { dryRun?: boolean } = {}): Promise<MigrateResult> {
  const id = p.projectId;
  await preflight(p, d);
  if (o.dryRun) return { projectId: id, dryRun: true, undone: false };
  if (!(await d.confirm(`Agents will be able to read all committed history of ${p.repoPath}: every branch, stash and staged file, not only ${p.baseBranch}. The team stops once its work has finished. Continue? (y/N)`))) {
    throw refuse('not confirmed', 'It asks in a terminal; `--dry-run` only checks.');
  }
  const entry = (await loadRegistry()).projects[id];
  const awake = !entry?.sleeping && (!!entry?.autostart || await d.sleep.live(id));
  const undo: Undo = [];
  if (awake) undo.push(async () => {
    await setAutostart(id, true);
    const r = await d.sleep.start({ projectId: id, name: basename(p.repoPath), repoPath: p.repoPath });
    if (!r.ok) throw new Error(`the team did not start (${r.detail}): run \`minions start\``);
  });
  let result: MigrateResult | undefined, failure: unknown;
  try {
    await prepareHostRuntime(p);
    await stopTeam(id, d);
    d.log('Backing up…');
    const backups = await backUp(p, d.host);
    d.log('Copying the commits…');
    result = { projectId: id, dryRun: false, backups, copied: await copyCommits(p, d.host, undo), undone: true };
  } catch (e) { failure = e; }
  const left: string[] = [];
  for (const step of undo.reverse()) await step().catch((e: unknown) => left.push((e as Error)?.message ?? String(e)));
  if (left.length) throw new MinionsError('INTERNAL', [...(failure ? [(failure as Error).message] : []), `Not everything was put back: ${left.join('; ')}`].join(' '), (failure as MinionsError | undefined)?.hint);
  if (!result) throw failure;
  return result;
}

export const formatMigrate = (r: MigrateResult): string => r.dryRun ? 'The project can move to the minions server. Nothing was changed.' : [
  `Backups: ${Object.values(r.backups!).join(', ')}`,
  `Copied ${[`minions base ${r.copied!.base.slice(0, 12)}`, ...r.copied!.branches].join(', ')} into your repository, then undid it: the switch to the minions server is not built yet.`,
].join('\n');
