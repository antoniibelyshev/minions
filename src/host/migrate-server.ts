// `minions upgrade --server` (docs/design/minions-server.md S7): check the project, stop its team, back up, bring the
// commits of its private clone into the owner's repository, replace the agents' workspace, create the topic and switch.
// A failure before the switch takes every step back and starts the old team; the backups stay. After it nothing is
// undone: docs/guide.md "Back to the old setup" is the way back.
import { existsSync, realpathSync } from 'node:fs';
import { chmod, rename, rm, statfs } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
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
import { parseWorktreeList } from '../runtime/worktree.js';
import { loadDefaults } from './auth.js';
import { publisherOnHub, readPublisherToken, readTelegramToken } from './credentials.js';
import { HubClient, parseHubCredential } from '../telegram/hub-client.js';
import { projectJsonBytes, writeGenerated } from './install.js';
import { createTopic, projectOnHub } from './new-project.js';
import { loadEffectiveConfig, loadProjectJson, type ProjectJson } from './project.js';
import { serviceHost, serviceState } from './publisher-service.js';
import { loadRegistry, setAutostart, setSleeping, topicIdOf, updateRegistry } from './registry.js';
import { HostRuntime, prepareHostRuntime } from './runtime.js';
import { parkStep, realSleepDeps, type SleepDeps } from './sleep.js';
import { exportRepo, exportState, importRepo } from './transfer.js';

export interface MigrateDeps {
  host: HostRuntime;
  sleep: SleepDeps;
  serverRunning(): Promise<boolean>;
  /** The group's bot, or null when the server uses telegram-hub; throws when it has no stored token. */
  api(): Promise<Pick<BotApi, 'callRetry'> | null>;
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

/** Remotes of `repo` whose URL holds a password or, over HTTP, a user name (tokens are given as one). Never returns the URL. */
async function remotesWithPassword(repo: string): Promise<string[]> {
  const r = await gateGit(repo, ['config', '-z', '--get-regexp', '^remote\\..*\\.(push)?url$'], true);
  if (r.code > 1) throw refuse(`the remotes of ${repo} could not be read`);
  const hits = r.stdout.split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('\n')), l.slice(l.indexOf('\n') + 1)] as const).filter(([, url]) => {
    try { const u = new URL(url); return !!u.password || (!!u.username && /^https?:$/.test(u.protocol)); } catch { return false; } // scp-style: no password
  });
  return [...new Set(hits.map(([key]) => key.replace(/^remote\.(.*)\.(push)?url$/, '$1')))];
}

const retiredWorkspace = (host: HostRuntime) => join(host.paths.root, 'retired-workspace');

/** Step 1. Reads only. */
async function preflight(p: ProjectJson, d: MigrateDeps): Promise<void> {
  if (p.layout) throw refuse('its agents already work in your repository');
  const { config } = await loadEffectiveConfig(p);
  if (config.communication.channel === 'terminal') throw refuse('it talks only in the terminal (communication.channel), so nobody would answer in its topic', 'Run `minions settings set communication.channel auto` first.');
  if (existsSync(retiredWorkspace(d.host))) throw refuse(`${retiredWorkspace(d.host)} exists from an earlier move`, 'See "Back to the old setup" in docs/guide.md.');
  if (config.coordinator?.sandbox === false) {
    throw refuse('its sandbox is off (coordinator.sandbox false), so agents could reach your working tree', 'Run `minions settings set coordinator.sandbox true` first.');
  }
  const bad = await repoState(p.repoPath, p.baseBranch, p.gitCommonDir);
  if (bad) throw refuse(bad.message, bad.hint);
  const remotes = await remotesWithPassword(p.repoPath);
  if (remotes.length) throw refuse(`the URL of remote ${remotes.join(', ')} contains a password or token, which agents could read`, 'Use a credential helper or SSH: `git remote set-url <name> <url without it>`.');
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

export interface Moved { retired: string; uncommitted: string[] }
/** Step 5: the old workspace moves aside, with the uncommitted files that are listed, and a worktree of the owner's repository replaces the clone. */
async function replaceWorkspace(p: ProjectJson, host: HostRuntime, undo: Undo): Promise<Moved> {
  const { workspace, repo } = host.paths, retired = retiredWorkspace(host), uncommitted: string[] = [];
  for (const w of parseWorktreeList((await hardenedGit(repo, ['worktree', 'list', '--porcelain'], false)).stdout).filter((t) => existsSync(t.path))) {
    const { stdout } = await hardenedGit(w.path, ['status', '--porcelain', '--no-renames'], false);
    uncommitted.push(...stdout.split('\n').filter(Boolean).map((l) => join(relative(realpathSync(workspace), realpathSync(w.path)), l.slice(3))));
  }
  await rename(workspace, retired);
  undo.push(async () => {
    await hardenedGit(p.repoPath, ['worktree', 'remove', '--force', repo], true);
    await rm(workspace, { recursive: true, force: true });
    await rename(retired, workspace);
  });
  await ensureDir(workspace, 0o700);
  await importRepo({ ...p, layout: 'checkout' }, { target: host.transferTarget() });
  return { retired, uncommitted };
}

/** Step 6: the topic, then the layout, whose write is the switch. Returns the topic's link. */
async function switchOver(p: ProjectJson, api: Pick<BotApi, 'callRetry'> | null, undo: Undo): Promise<string> {
  const id = p.projectId, file = projectPaths(id).projectJson;
  const [topicId, project] = [await topicIdOf(id), await loadProjectJson(id)];
  undo.push(async () => {
    if ((await loadProjectJson(id)).layout) await writeGenerated(id, file, projectJsonBytes(project));
    if (topicId === undefined) await updateRegistry((reg) => { delete reg.projects[id]?.topicId; return reg; });
  });
  const link = await createTopic(api, id, basename(p.repoPath));
  await writeGenerated(id, file, projectJsonBytes({ ...project, layout: 'checkout' }));
  return link;
}

export interface MigrateResult { projectId: string; dryRun: boolean; backups?: Backups; copied?: Copied; moved?: Moved; topic?: string; /** What failed after the switch. */ problems?: string[] }

export async function migrateToServer(p: ProjectJson, d: MigrateDeps, o: { dryRun?: boolean } = {}): Promise<MigrateResult> {
  const id = p.projectId, name = basename(p.repoPath);
  await preflight(p, d);
  if (o.dryRun) return { projectId: id, dryRun: true };
  if (!(await d.confirm(`Agents will be able to read all committed history of ${p.repoPath}: every branch, stash and staged file, not only ${p.baseBranch}. The team stops once its work has finished. Continue? (y/N)`))) {
    throw refuse('not confirmed', 'It asks in a terminal; `--dry-run` only checks.');
  }
  const api = await d.api();
  const entry = (await loadRegistry()).projects[id];
  const awake = !entry?.sleeping && (!!entry?.autostart || await d.sleep.live(id));
  const start = async () => {
    await setAutostart(id, true);
    const r = await d.sleep.start({ projectId: id, name, repoPath: p.repoPath });
    if (!r.ok) throw new Error(`the team did not start (${r.detail}): run \`minions start\``);
  };
  const undo: Undo = [];
  if (awake) undo.push(async () => {
    // Without its workspace the old team would start from a new clone.
    if (existsSync(retiredWorkspace(d.host))) throw new Error(`the team was not started, its workspace is still in ${retiredWorkspace(d.host)}`);
    await start();
  });
  let result: MigrateResult;
  try {
    await prepareHostRuntime(p);
    await stopTeam(id, d);
    d.log('Backing up…');
    const backups = await backUp(p, d.host);
    d.log('Copying the commits…');
    const copied = await copyCommits(p, d.host, undo);
    d.log('Replacing the workspace…');
    if ((await loadRegistry()).projects[id]?.autostart || await d.sleep.live(id)) throw new MinionsError('CONFLICT', 'Not migrated: the project was woken meanwhile.');
    const moved = await replaceWorkspace(p, d.host, undo);
    d.log('Creating the topic…');
    result = { projectId: id, dryRun: false, backups, copied, moved, topic: await switchOver(p, api, undo), problems: [] };
  } catch (failure) {
    const left: string[] = [];
    for (const step of undo.reverse()) await step().catch((e: unknown) => left.push((e as Error)?.message ?? String(e)));
    if (left.length) throw new MinionsError('INTERNAL', `${(failure as Error).message} Not everything was put back: ${left.join('; ')}`, (failure as MinionsError).hint);
    throw failure;
  }
  // Step 7. The project has moved: a failure here is only told.
  const asleep = awake ? '' : ` It is asleep: send "wake ${name}" ${api ? 'in General' : 'to the server\'s topic'}.`;
  const tell = async () => {
    if (!api) {
      const hub = parseHubCredential(await readTelegramToken(id) ?? '');
      if (!hub) throw new Error('its telegram-hub key could not be read');
      await new HubClient(hub).send(`${name} runs on the minions server now.${asleep}`);
      return;
    }
    await api.callRetry('sendMessage', { chat_id: Number((await loadDefaults()).telegram?.group), message_thread_id: await topicIdOf(id),
      text: `${name} now lives here. The old bot no longer answers.${asleep}` });
  };
  for (const step of awake ? [start, tell] : [tell]) await step().catch((e: unknown) => result.problems!.push((e as Error)?.message ?? String(e)));
  return result;
}

export const formatMigrate = (r: MigrateResult): string => r.dryRun ? 'The project can move to the minions server. Nothing was changed.' : [
  `The project lives on the minions server now: ${r.topic}`,
  ...r.problems!.map((w) => `warning: ${w}`),
  `Copied into your repository: ${[`minions base ${r.copied!.base.slice(0, 12)}`, ...r.copied!.branches].join(', ')}`,
  `Backups: ${Object.values(r.backups!).join(', ')}`,
  `Old workspace: ${r.moved!.retired}`,
  ...(r.moved!.uncommitted.length ? [`Files in it that were never committed: ${r.moved!.uncommitted.join(', ')}`] : []),
  'The way back: "Back to the old setup" in docs/guide.md.',
].join('\n');
