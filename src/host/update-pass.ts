// Updates minions on this machine with fixed commands (docs/design/autonomy.md Decisions 25 and 30). Two triggers, one
// implementation (Updater):
// - `/update` from the paired owner: the gateway starts a detached process (update-launch.ts) that runs runOwnerUpdate().
//   It pulls a linked checkout first (upstream and the agents' landed work) and does not wait for idle projects: the
//   upgrade drains them. The report goes to the chat that asked.
// - The host service's pass, in its background queue: applies the open `upgrade` requests of the runtimes, as below.
//   Agents can write a request, so it never pulls. `update` in General records one (updateFromGeneral).
// One update at a time on the machine: takeUpdateLock().
//
// Steps: (a request only) wait until no project has an active worker lease, a drain or a running integration -> keep the installed CLI
// (cli-backup.ts) -> refresh it from the source it was installed from -> `minions upgrade` in the minions home on the new CLI ->
// health check -> one message to the owner through the publisher bot. No tests run before the switch: the build must
// succeed, and a CLI whose coordinators are not healthy within HEALTH_WINDOW_MS is rolled back.
//
// - Progress is in <MINIONS_HOME>/service/update.json, not in the request: the request row is agent-writable, and the
//   file names the backup that is installed on a rollback. The request itself is `confirmed` meanwhile.
// - This process drives the whole pass with the new CLI as child processes, so a new CLI that cannot even start is
//   still rolled back by the code that was running. Its cliChangeWatcher then restarts it (exit 75) after the pass. A
//   service that stopped in the middle continues from the recorded phase; so does the next `/update`.
// - Requests are claims: `--sync` ones (they would build the agents' commits unreviewed) are never applied here, approved
//   or not: they stay open for the owner's `minions upgrade --from-container`. The publisher's poll does not gate the others.
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { run, type RunResult, type Runner } from '../core/exec.js';
import { ensureDir, readJsonIfExists, writeJson } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { hostRoot } from '../core/paths.js';
import { isChangeRequestId, ownerApproved, upgradePayloadOf, type ChangeRequestView } from '../runtime/change-requests.js';
import type { StatusReport } from '../runtime/commands.js';
import { takeFileLock } from '../runtime/db.js';
import { backupInstalledCli } from './cli-backup.js';
import { HOST_GIT, sanitizeRemoteUrl } from './discovery.js';
import { loadProjectJson } from './project.js';
import { publishEnv } from './publish.js';
import type { PassContext, ProjectPass, PublisherProject } from './publisher.js';
import { fastForwardBase } from './pull.js';
import { loadRegistry } from './registry.js';
import { agentWritableDirs, agentWritableHit, HostRuntime, realPathOf, runtimeOf } from './runtime.js';
import { shellQuote } from './setup.js';
import { readRuntime, type TickReads } from './tick-reads.js';
import { exportRepo, parseEnvelope } from './transfer.js';
import type { FleetUpgradeReport } from './upgrade.js';
import { applyCli, checkCli, detectInstalled, isMinionsCheckout, type InstalledCli } from './upgrade-source.js';

/** The self-update script's window: healthy means HEALTH_SETTLE passing probes in a row with the same coordinator. */
export const HEALTH_WINDOW_MS = 5 * 60_000;
const HEALTH_POLL_MS = 10_000;
const HEALTH_SETTLE = 2;
/** Passes (one a minute) that try to report and mark an outcome before it stays only in the log. */
export const REPORT_ATTEMPTS = 60;
const NPM_TIMEOUT_MS = 30 * 60_000;
const UPGRADE_TIMEOUT_MS = 60 * 60_000;
const REPORT_RETRY_MS = 60_000;
/** Commits the report names. */
const COMMITS_SHOWN = 10;

const UpdateSchema = z.object({
  /** The project that asked; `requestId`: its upgrade request (null: the owner's `/update`). */
  projectId: z.string(), requestId: z.string().nullable(), startedAt: z.string(),
  phase: z.enum(['refresh', 'upgrade', 'rollback', 'report']),
  /** The coordinators that ran before the update; `poller`: its Telegram poller was up. */
  watch: z.array(z.object({ projectId: z.string(), name: z.string(), poller: z.boolean() })),
  from: z.string(), to: z.string(), notes: z.array(z.string()),
  /** The replaced CLI (null: nothing was replaced yet) and, for a linked install, the checkout its dist/ goes back to. */
  backup: z.string().nullable(), link: z.string().nullable(),
  /** Set by the owner's `/update`: the project whose chat gets the report; only then a linked checkout is pulled. */
  chat: z.string().nullable().default(null),
  /** The linked checkout's commit before the pull. */
  base: z.string().nullable().default(null),
  why: z.string(), upgraded: z.string(),
  outcome: z.enum(['applied', 'failed']).nullable(), text: z.string(), told: z.boolean(), attempts: z.number(),
});
type Update = z.infer<typeof UpdateSchema>;
/** `gitSpec`: the spec of a git install; npm no longer reports it after a rollback from the backup tarball. */
const StateSchema = z.object({ version: z.literal(1), gitSpec: z.string().nullable(), current: UpdateSchema.nullable() });
type State = z.infer<typeof StateSchema>;
export const updateFile = () => join(hostRoot(), 'service', 'update.json');
const loadState = async (): Promise<State> => (await readJsonIfExists(updateFile(), StateSchema)) ?? { version: 1, gitSpec: null, current: null };

/** The machine-wide update lock. Null: another update runs. Returns the release. */
export const takeUpdateLock = (waitMs = 0): (() => void) | null => takeFileLock(join(hostRoot(), 'service', 'update.lock'), waitMs);

const PHASE: Record<Update['phase'], string> = {
  refresh: 'getting and building the new version', upgrade: 'upgrading the projects (it waits for their workers and for a terminal coordinator in a turn)', rollback: 'restoring the previous version', report: 'sending its report',
};
/** The recorded update: what it is doing, since when, and the kept CLI a rollback installs; null when none is recorded. */
export async function recordedUpdate(): Promise<{ text: string; backup: string | null } | null> {
  const u = (await loadState()).current;
  return u && { text: `${PHASE[u.phase]} (started ${u.startedAt.slice(0, 16).replace('T', ' ')} UTC)`, backup: u.backup };
}
export const runningText = async () => `An update is already running: ${(await recordedUpdate())?.text ?? 'it is just starting'}. Its report follows in the chat that asked.`;

type Exec = (args: string[], input?: string) => Promise<RunResult>;
export interface UpdateDeps {
  /** Runs a command in the project's runtime; null when the runtime was never started. */
  handle(p: PublisherProject): Promise<Exec | null>;
  /** The project's coordinator session is up (the fleet upgrade skips the others). */
  running(p: PublisherProject): Promise<boolean>;
  /** npm, git, tar and the installed CLI. */
  runner: Runner;
  installed(): Promise<InstalledCli>;
  check: typeof checkCli;
  apply: typeof applyCli;
  backup: typeof backupInstalledCli;
  /** Exports the agents' branches into refs/remotes/minions/* of `repo` when they work in a private clone; false when the runtime was never started. */
  exportAgents(p: PublisherProject, repo: string): Promise<boolean>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const hostOf = async (p: PublisherProject) => {
  const project = p.project ?? await loadProjectJson(p.projectId);
  return runtimeOf(project) === 'host' ? new HostRuntime(project) : null;
};
const realDeps = (timeoutMs = 120_000): UpdateDeps => ({
  async handle(p) {
    const host = await hostOf(p);
    return host && await host.prepared() ? (args, input) => host.exec(args, { input, allowFailure: true, timeoutMs }) : null;
  },
  running: async (p) => (await (await hostOf(p))?.isRunning()) ?? false,
  runner: run, installed: () => detectInstalled(), check: checkCli, apply: applyCli, backup: backupInstalledCli,
  async exportAgents(p, repo) {
    const host = await hostOf(p);
    if (!host || !(await host.prepared())) return false;
    if (!host.project.layout) await exportRepo(host.project, { repoPath: repo, target: host.transferTarget() });
    return true;
  },
  now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});

const errText = (e: unknown) => redact(e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 500);
const label = (i: Pick<InstalledCli, 'version' | 'stamp'>) => `${i.version ?? 'unknown'} (source ${i.stamp?.source?.slice(0, 12) ?? 'unknown'})`;
const cliOf = (i: InstalledCli) => join(i.realPath ?? '', 'dist', 'cli.js');
const packageJson = (dir: string) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { files?: string[]; repository?: { url?: string } };

/**
 * The spec that installs the newest commit of a git install's repository: npm records the resolved commit, which would
 * install the same version again, and a GitHub ssh URL even for `github:owner/repo` (which also works without a key).
 */
export function gitInstallSpec(resolved: string): string {
  const spec = resolved.replace(/#[0-9a-f]{40}$/, '');
  const gh = /^git\+ssh:\/\/git@github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?(#.*)?$/.exec(spec);
  return gh ? `github:${gh[1]}${gh[2] ?? ''}` : spec;
}

/** Why a project is not idle (the self-update script's rules), or null. */
export function busyReason(s: Partial<StatusReport>): string | null {
  if (!Array.isArray(s.activeLeases)) return 'its status has no activeLeases';
  if (s.activeLeases.length) return `${s.activeLeases.length} active worker lease(s)`;
  if (s.draining) return 'a drain is in progress';
  if (!s.integration) return null; // no local integrator
  const lock = s.integration.lock?.state;
  return lock === 'none' || lock === 'stale' ? null : lock === 'live' ? 'an integration is running' : 'its integration lock is unreadable';
}

const pollerDown = (s: Partial<StatusReport>) => ['missing', 'dead', 'foreign'].includes(s.telegramPoller?.state ?? '');

/** The update pass; `deps` replaces the real host (tests). It runs once per tick, after the other passes of every project, as one job of the queue. */
export function updatePass(deps: Partial<UpdateDeps> = {}): ProjectPass {
  let waiting = '';
  let queued = false;
  const pass: ProjectPass = {
    name: 'update',
    async run(project, ctx) {
      const projects = ctx.projects ?? [];
      if (projects.at(-1)?.projectId !== project.projectId) return;
      if (ctx.queue) { // after the starts and stops before it: they never meet a half-replaced CLI
        if (!queued) ctx.queue.add(() => pass.run(project, { ...ctx, queue: undefined }).finally(() => { queued = false; }));
        queued = true;
        return;
      }
      const o: UpdateDeps = { ...realDeps(), ...deps }; // not at load time: publisher.ts and this file import each other
      let found: Update | null = null;
      if (!(await loadState()).current) {
        const next = await take(o, projects, ctx);
        if (!next) { waiting = ''; return; }
        if (typeof next === 'string') { if (waiting !== next) ctx.log(`host service: update: ${next}`); waiting = next; return; }
        waiting = '';
        found = next;
      }
      const release = takeUpdateLock();
      if (!release) return; // the owner's /update is running: the next pass tries again
      try {
        const st = await loadState();
        if (!st.current) {
          if (!found) return;
          st.current = found;
          await save(st);
          try { await mark(o, projects, found, 'confirmed', 'the host service is applying it'); } catch (e) {
            st.current = null; // "Not now" was pressed after take() read it, or the runtime is away: an open request is taken again
            await save(st);
            throw e;
          }
        }
        await new Updater(o, projects, ctx, st).run();
      } finally { release(); }
    },
  };
  return pass;
}

/** The running update, or the open request and what it waits for; null: neither. */
export async function updateState(projects: PublisherProject[], o: UpdateDeps = realDeps(15_000)): Promise<string | null> {
  const release = takeUpdateLock();
  release?.();
  if (!release || await recordedUpdate()) return runningText();
  return (await openUpgrades(o, projects, () => undefined)).length ? `An update is requested. ${await waitText(o, projects)}` : null;
}
const waitText = async (o: UpdateDeps, projects: PublisherProject[]) => {
  const { waits } = await survey(o, projects, true);
  return waits ? `Waiting${waits}.` : 'It starts within a minute or two.';
};

/** `update` in General: records one `upgrade` request for the pass, in the minions project or else the first prepared one. */
export async function updateFromGeneral(projects: PublisherProject[]): Promise<string> {
  const o = realDeps(15_000);
  const state = await updateState(projects, o);
  if (state) return state;
  for (const p of [...projects].sort((a, b) => Number(isMinionsCheckout(b.repoPath)) - Number(isMinionsCheckout(a.repoPath)))) {
    const exec = await o.handle(p);
    if (!exec) continue;
    parseEnvelope(await exec(['minions', 'settings', 'requests', 'add', 'upgrade', '--reason', 'owner: update from General', '--json']), 'settings requests add');
    return `Recorded. ${await waitText(o, projects)}`;
  }
  return 'Not recorded: no project was ever started. Run `minions upgrade --all` on the host.';
}

const newUpdate = (o: UpdateDeps, projectId: string, requestId: string | null, chat: string | null, watch: Update['watch']): Update => ({
  projectId, requestId, chat, watch, startedAt: new Date(o.now()).toISOString(), phase: 'refresh', base: null,
  from: 'unknown', to: 'unknown', notes: [], backup: null, link: null, why: '', upgraded: '', outcome: null, text: '', told: false, attempts: 0,
});

/** One message to a project's owner through its outbox; the gateway sends it, also one that starts only after the upgrade. */
async function notifyProject(o: UpdateDeps, p: PublisherProject | undefined, key: string, text: string): Promise<void> {
  const exec = p && await o.handle(p);
  if (!exec) throw new Error('the runtime that asked is not reachable');
  parseEnvelope(await exec(['minions', 'notify', 'enqueue', '--key', key, '--kind', 'status', '--json'], text), 'notify enqueue');
}

/**
 * The owner's `/update` asked in `projectId`, from start to report (the detached process of update-launch.ts; the
 * minions server can call it too). An update that was interrupted is finished instead: a CLI that was being replaced
 * is rolled back, later phases continue; when only its report was missing, the new update follows.
 */
export async function runOwnerUpdate(projectId: string, projects: PublisherProject[], log: (line: string) => void, deps: Partial<UpdateDeps> = {}): Promise<void> {
  const o: UpdateDeps = { ...realDeps(), ...deps };
  const asker = projects.find((p) => p.projectId === projectId);
  if (!asker) throw new MinionsError('NOT_FOUND', `Project ${projectId} is not registered.`);
  const release = takeUpdateLock(3000); // the gateway's own check holds it for a moment
  if (!release) { await notifyProject(o, asker, `update-busy:${o.now()}`, await runningText()); return; }
  const ctx: PassContext = { publisher: null, log };
  try {
    const st = await loadState();
    const finish = async () => {
      while (st.current) {
        await new Updater(o, projects, ctx, st).run();
        if (st.current) await o.sleep(REPORT_RETRY_MS);
      }
    };
    if (st.current && st.current.phase !== 'report') {
      const u = st.current;
      u.chat = projectId;
      if (u.phase === 'refresh' && !u.backup) u.notes = []; // nothing was replaced: it simply starts over
      else u.notes.push(`This finished the update of ${u.startedAt.slice(0, 16).replace('T', ' ')} UTC, which was interrupted. Send /update again for a new one.`);
      await finish();
      return;
    }
    await finish();
    st.current = newUpdate(o, projectId, null, projectId, (await survey(o, projects, false)).watch);
    await save(st);
    await finish();
  } catch (e) {
    log(`update: stopped unexpectedly: ${errText(e)}`);
    await notifyProject(o, asker, `update-error:${o.now()}`, `Minions update stopped unexpectedly: ${errText(e)}\nSend /update again to continue it.`);
  } finally { release(); }
}

async function save(st: State): Promise<void> {
  await ensureDir(join(hostRoot(), 'service'), 0o700);
  await writeJson(updateFile(), st, { mode: 0o600 });
}

async function markRequest(exec: Exec, id: string, status: string, detail: string): Promise<void> {
  parseEnvelope(await exec(['minions', 'settings', 'requests', 'mark', id, '--status', status, '--detail', detail.slice(0, 900), '--json']), `settings requests mark ${id}`);
}
async function mark(o: UpdateDeps, projects: PublisherProject[], u: Update, status: string, detail: string): Promise<void> {
  if (!u.requestId) return;
  const p = projects.find((x) => x.projectId === u.projectId);
  const exec = p && await o.handle(p);
  if (!exec) throw new MinionsError('PRECONDITION', 'the runtime of the request is not reachable');
  await markRequest(exec, u.requestId, status, detail);
}

const statusOf = async (exec: Exec) => parseEnvelope<Partial<StatusReport>>(await exec(['minions', 'status', '--json']), 'status');

/** The open upgrade requests the pass applies, oldest first. */
async function openUpgrades(o: UpdateDeps, projects: PublisherProject[], log: PassContext['log'], reads: TickReads | null = null) {
  const open: { p: PublisherProject; exec: Exec; r: ChangeRequestView }[] = [];
  for (const p of projects) {
    try {
      const exec = await o.handle(p);
      if (!exec) continue;
      const d = parseEnvelope<{ requests?: ChangeRequestView[] }>(await readRuntime(reads, p, 'requests', exec), 'settings requests');
      for (const r of d.requests ?? []) {
        if (r.kind !== 'upgrade' || (r.status !== 'proposed' && !ownerApproved(r)) || !isChangeRequestId(r.id)) continue;
        if (upgradePayloadOf(r.payload ?? {}).sync) continue; // the owner applies it: `minions upgrade --from-container`
        open.push({ p, exec, r });
      }
    } catch (e) { log(`host service: ${p.name}: upgrade requests not read: ${errText(e)}`); }
  }
  return open.sort((a, b) => String(a.r.createdAt).localeCompare(String(b.r.createdAt)));
}

/**
 * The update to start (the oldest open request, with every project idle), why it waits, or null when none is open.
 * The tick's shared reads settle the usual cases (none, or it waits). They may be old by now (the queue ran a start
 * first), so an update never starts from them: everything is read again.
 */
async function take(o: UpdateDeps, projects: PublisherProject[], ctx: PassContext, reads: TickReads | null = ctx.reads ?? null): Promise<Update | string | null> {
  const [first, ...newer] = await openUpgrades(o, projects, ctx.log, reads);
  if (!first) return null;
  const { watch, waits } = await survey(o, projects, true, reads);
  if (waits) return `request ${first.r.id} waits${waits}`;
  if (reads) return take(o, projects, ctx, null);
  for (const x of newer) {
    await markRequest(x.exec, x.r.id, 'expired', `superseded by ${first.r.id}`).catch((e: unknown) => ctx.log(`host service: ${x.p.name}: ${errText(e)}`));
  }
  return newUpdate(o, first.p.projectId, first.r.id, null, watch);
}

/** The coordinators that run now; with `idle`, stops at the first project that is not idle and says why (`waits`). */
async function survey(o: UpdateDeps, projects: PublisherProject[], idle: boolean, reads: TickReads | null = null): Promise<{ watch: Update['watch']; waits: string | null }> {
  const watch: Update['watch'] = [];
  const registry = (await loadRegistry()).projects;
  for (const p of projects) {
    const e = registry[p.projectId];
    if (idle && e && !e.autostart && !e.sleeping && (e.topicId || p.project?.layout)) continue; // asleep: a lease that a reboot left there is taken over on wake
    let s: Partial<StatusReport>;
    try {
      const exec = await o.handle(p);
      if (!exec) continue;
      s = parseEnvelope<Partial<StatusReport>>(await readRuntime(reads, p, 'status', exec), 'status');
    } catch (e) {
      if (!idle || !(await o.running(p).catch(() => true))) continue; // a stopped project does not block the others
      return { watch, waits: `: the status of ${p.name} is unreadable (${errText(e)})` };
    }
    const busy = idle && busyReason(s);
    if (busy) return { watch, waits: ` for ${p.name}: ${busy}` };
    if (s.coordinatorLaunch && s.coordinatorLaunch.state !== 'not-running') watch.push({ projectId: p.projectId, name: p.name, poller: !pollerDown(s) });
  }
  return { watch, waits: null };
}

/** One update from its recorded phase to its report. */
class Updater {
  private readonly u: Update;
  constructor(private readonly o: UpdateDeps, private readonly projects: PublisherProject[], private readonly ctx: PassContext, private readonly st: State) { this.u = st.current!; }

  private get id() { return this.u.requestId ?? this.u.startedAt; }
  private log(m: string) { this.ctx.log(`${this.u.requestId ? 'host service: ' : ''}update ${this.id}: ${m}`); }
  private async to(phase: Update['phase'], over: Partial<Update> = {}) {
    Object.assign(this.u, over, { phase });
    await save(this.st);
    this.log(phase + (over.why ? `: ${over.why}` : ''));
  }
  /** Something went wrong: roll back when the CLI was (or may have been) replaced, else only report. */
  private failed(why: string) {
    return this.u.backup ? this.to('rollback', { why }) : this.to('report', { why, outcome: 'failed', text: `Minions update failed: ${why}\nThe installed CLI was not replaced (${this.u.from}).` });
  }

  async run(): Promise<void> {
    const { u } = this;
    if (u.phase === 'refresh') {
      try {
        if (u.backup) throw new Error('the updater stopped while the CLI was being replaced');
        await this.refresh();
        await this.to('upgrade');
      } catch (e) { await this.failed(errText(e)); }
    }
    if (u.phase === 'upgrade') {
      const r = await this.upgradeAll();
      if (r.unhealthy) await this.failed(r.unhealthy);
      else {
        await this.to('report', { why: r.failed, outcome: r.failed ? 'failed' : 'applied',
          text: `${r.failed ? `Minions CLI updated, but not every project: ${r.failed}` : u.from === u.to ? 'Minions was already at the newest version of its source.' : 'Minions updated.'}\nVersion: ${u.from} -> ${u.to}` });
      }
    }
    if (u.phase === 'rollback') {
      let state: string;
      try {
        await this.restore();
        const r = await this.upgradeAll();
        state = r.unhealthy || r.failed ? `Rolled back to ${u.from}, but it still needs you: ${r.unhealthy || r.failed}` : `Rolled back to ${u.from}; the teams run on it.`;
      } catch (e) { state = `The rollback failed too: ${errText(e)}\nRestore it by hand: npm install -g ${u.backup}`; }
      await this.to('report', { outcome: 'failed', text: `Minions update failed: ${u.why}\n${state}` });
    }
    await this.report();
  }

  /** Keeps the installed CLI before anything replaces it. */
  private keep = async (dir: string, version: string | null, x: Parameters<typeof backupInstalledCli>[2] = {}) => {
    const b = await this.o.backup(dir, version, x);
    this.u.backup = b.file;
    await save(this.st);
    return b;
  };

  private async must(cmd: string, args: string[], cwd: string): Promise<string> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.MINIONS_BUILD_KIND;
    const r = await this.o.runner(cmd, args, { cwd, env, allowFailure: true, timeoutMs: NPM_TIMEOUT_MS });
    if (r.code !== 0) throw new Error(`\`${cmd.split('/').at(-1)} ${args.find((a) => !a.startsWith('-') && !a.includes('=') && !a.includes('/')) ?? args.at(-1)}\` failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-300)}`);
    return r.stdout.trim();
  }

  /** Refreshes the CLI from its install source. Throws with the manual command when the install kind has none. */
  private async refresh(): Promise<void> {
    const { u, o } = this;
    const i = await o.installed();
    u.from = u.to = label(i);
    const agentWritable = this.projects.flatMap((p) => agentWritableDirs(p.projectId));
    const git = i.kind === 'git' && i.resolved ? gitInstallSpec(i.resolved) : i.kind === 'unknown' ? this.st.gitSpec : null;
    if (i.realPath && agentWritableHit([i.realPath], agentWritable)) throw new Error(`the installed CLI at ${i.realPath} is inside a directory agents can write; reinstall it from a checkout outside it`);
    if (git && i.realPath) {
      this.st.gitSpec = git;
      await this.keep(i.realPath, i.version, { log: (m) => this.log(m) });
      // npm cannot replace a global git install in place (docs/guide.md "Install in another project").
      await this.must('npm', ['uninstall', '-g', 'minions'], hostRoot());
      await this.must('npm', ['install', '-g', '--no-audit', '--no-fund', git], hostRoot());
      u.notes.push(`Source: ${sanitizeRemoteUrl(git)}`);
    } else if (i.realPath && (i.kind === 'link' || i.kind === 'packed')) await this.fromCheckout(i, i.realPath, i.kind, agentWritable);
    else throw new Error(`minions cannot tell where the CLI was installed from (${i.kind} install at ${i.path ?? 'an unknown path'}). Update it by hand: npm uninstall -g minions && npm install -g github:antoniibelyshev/minions (or ./install.sh in your checkout), then minions upgrade --all`);
    const after = await o.installed();
    u.to = label(after);
    await this.must(process.execPath, [cliOf(after), '--version'], hostRoot());
  }

  /**
   * link: the linked checkout, built as it is. packed (install.sh builds and packs a checkout; no release tarball
   * exists): the registered minions checkout, else a fresh clone of the package's repository.
   */
  private async fromCheckout(i: InstalledCli, realPath: string, kind: 'link' | 'packed', agentWritable: string[]): Promise<void> {
    const { u, o } = this;
    let tmp: string | null = null;
    try {
      if (kind === 'link' && u.chat) await this.pull(realPath);
      let checkout = kind === 'link' ? realPath : this.projects.find((p) => isMinionsCheckout(p.repoPath))?.repoPath;
      if (checkout) u.notes.push(`Source: checkout ${checkout}${await this.checkoutState(checkout, this.projects.find((p) => realPathOf(p.repoPath) === realPathOf(checkout!))?.baseBranch ?? 'main')}`);
      else {
        const url = packageJson(realPath).repository?.url?.replace(/^git\+/, '');
        if (!url?.startsWith('https://')) throw new Error('the installed package names no https repository to download from');
        tmp = await mkdtemp(join(tmpdir(), 'minions-update-'));
        checkout = join(tmp, 'minions');
        await this.must('git', [...HOST_GIT, 'clone', '--quiet', '--depth', '1', '--', url, checkout], tmp);
        u.notes.push(`Source: ${url}`);
      }
      const c = await o.check({ checkout, runner: o.runner, agentWritable });
      if (c.action === 'manual') throw new Error(`${c.reason}. Update it by hand: ${c.command}`);
      if (c.action === 'none') return;
      if (kind === 'link') {
        // Only what the package ships: not the owner's .git and other files.
        u.link = realPath;
        await this.keep(realPath, i.version, { log: (m) => this.log(m), only: ['package.json', ...(packageJson(realPath).files ?? ['dist'])] });
        // applyCli installs dependencies only when they are missing; pulled commits may have changed them.
        if (u.base && (await this.git(realPath, ['diff', '--quiet', u.base, 'HEAD', '--', 'package-lock.json'])).code === 1) await this.must('npm', ['ci', '--no-audit', '--no-fund'], realPath);
      }
      await o.apply(c, { runner: o.runner, log: (m) => this.log(m), backup: this.keep });
    } finally { if (tmp) await rm(tmp, { recursive: true, force: true }); }
  }

  private git(dir: string, args: string[], timeoutMs = 60_000): Promise<RunResult> {
    return this.o.runner('git', [...HOST_GIT, ...args], { cwd: dir, allowFailure: true, timeoutMs, killGroup: true, env: publishEnv() });
  }

  /**
   * Brings the upstream's new commits and the agents' landed work into the linked checkout, in one fast-forward to the
   * commit that has both, so a refusal leaves the checkout as it was. Throws with the command to run when it cannot.
   */
  private async pull(dir: string): Promise<void> {
    const { u, o } = this;
    const sha = async (ref: string) => { const r = await this.git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return r.code === 0 ? r.stdout.trim() : null; };
    const contains = async (a: string, b: string) => (await this.git(dir, ['merge-base', '--is-ancestor', b, a])).code === 0;
    const at = `cd ${shellQuote(dir)} &&`;
    const again = 'then send /update again';
    const project = this.projects.find((p) => realPathOf(p.repoPath) === realPathOf(dir));
    const current = (await this.git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
    const base = project?.baseBranch ?? current;
    if (!base || current !== base) throw new Error(`the checkout ${dir} is on ${current || 'a detached HEAD'}, not ${base || 'a branch'}. Run: ${at} git switch ${base || '<branch>'}, ${again}`);
    if (!u.base) { u.base = await sha('HEAD'); await save(this.st); }

    const sources: { sha: string; name: string }[] = [];
    const add = async (ref: string) => { const s = await sha(ref); if (s) sources.push({ sha: s, name: ref.replace(/^refs\/(remotes|heads)\//, '') }); };
    const [upstream, remote] = (await this.git(dir, ['for-each-ref', '--format=%(upstream) %(upstream:remotename)', `refs/heads/${base}`])).stdout.trim().split(' ');
    if (!upstream) u.notes.push(`${base} has no upstream; nothing was fetched.`);
    else {
      const f = remote && remote !== '.' ? await this.git(dir, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', remote], 120_000) : null;
      if (f && f.code !== 0) u.notes.push(`Upstream ${remote} could not be reached, so its new commits are not included: ${f.timedOut ? 'timed out' : redact(f.stderr.trim().split('\n')[0] ?? '').slice(0, 200)}`);
      else await add(upstream);
    }
    if (!project) u.notes.push('The checkout is not a minions project, so there is no agents\' work to bring in.');
    else if (await o.exportAgents(project, dir)) await add(`refs/remotes/minions/${base}`);
    else u.notes.push('The agents\' work was not fetched: the project was never started.');

    const missing: typeof sources = [];
    for (const s of sources) if (!(await contains('HEAD', s.sha))) missing.push(s);
    const [a, b] = missing;
    const target = !a || !b ? a : await contains(b.sha, a.sha) ? b : await contains(a.sha, b.sha) ? a : null;
    if (target === null) throw new Error(`${a!.name} and ${b!.name} have diverged; nothing was changed. Run: ${at} git merge ${a!.name} && git merge ${b!.name}, ${again}`);
    if (target) {
      const ff = await fastForwardBase(dir, base, o.runner, { to: target.sha, target: target.name });
      if (!ff.applied) throw new Error(`${ff.reason} (in ${dir}), ${again}`);
    }
    const range = `${u.base}..HEAD`;
    const n = Number((await this.git(dir, ['rev-list', '--count', '--no-merges', range])).stdout.trim()) || 0;
    const log = (await this.git(dir, ['log', '--no-merges', '--no-decorate', '--no-color', '--format=%h %s', '-n', String(COMMITS_SHOWN), range])).stdout.trim();
    u.notes.unshift(n ? [`Commits brought in (${n}):`, ...log.split('\n').map((l) => `- ${redact(l).slice(0, 120)}`), ...(n > COMMITS_SHOWN ? [`... and ${n - COMMITS_SHOWN} more`] : [])].join('\n') : 'No new commits.');
    this.log(`pulled ${dir}: ${n} new commit(s)`);
  }

  /** Uncommitted changes, a diverged branch and landed work that is not in it do not block the build; the report names them. */
  private async checkoutState(dir: string, base: string): Promise<string> {
    const git = (args: string[]) => this.o.runner('git', [...HOST_GIT, ...args], { cwd: dir, allowFailure: true, timeoutMs: 60_000 });
    const dirty = (await git(['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
    const lr = await git(['rev-list', '--left-right', '--count', '@{upstream}...HEAD']);
    const [behind, ahead] = lr.code === 0 ? lr.stdout.trim().split(/\s+/).map(Number) : [];
    const landed = Number((await git(['rev-list', '--count', `refs/heads/${base}..refs/remotes/minions/${base}`])).stdout) || 0;
    const what = [...(landed ? [`your ${base} is ${landed} commit${landed === 1 ? '' : 's'} behind minions/${base}`] : []), ...(dirty ? ['uncommitted changes'] : []), ...(behind && ahead ? [`diverged from its upstream: ${ahead} ahead, ${behind} behind`] : [])];
    return what.length ? ` (built as it is: ${what.join('; ')})` : '';
  }

  /** Puts the kept CLI back: a linked checkout gets its previous dist/ (the link and the sources stay). */
  private async restore(): Promise<void> {
    const { backup, link } = this.u;
    if (!backup || !existsSync(backup)) throw new Error(`the backup ${backup ?? ''} is gone`);
    if (link) await this.must('tar', ['-xzf', backup, '-C', link, '--strip-components', '1', 'package/dist'], link);
    else await this.must('npm', ['install', '-g', '--no-audit', '--no-fund', backup], hostRoot());
  }

  /**
   * `upgrade` of every project on the installed CLI, then the health of every coordinator that ran before. `unhealthy` decides a
   * rollback; `failed` names the projects whose upgrade failed although their coordinator is healthy.
   */
  private async upgradeAll(): Promise<{ unhealthy: string; failed: string }> {
    const { u, o } = this;
    let r: FleetUpgradeReport;
    try {
      // In the minions home it upgrades every project and has no checkout to compare the CLI with (upgradeAll in commands.ts).
      r = parseEnvelope<FleetUpgradeReport>(await o.runner(process.execPath, [cliOf(await o.installed()), '--json', 'upgrade'],
        { cwd: hostRoot(), allowFailure: true, timeoutMs: UPGRADE_TIMEOUT_MS * Math.max(1, this.projects.length) }), 'upgrade');
    } catch (e) { return { unhealthy: errText(e), failed: '' }; }
    const names = (outcome: string) => r.projects.filter((p) => p.outcome === outcome).map((p) => p.name).join(', ');
    u.upgraded = [`Projects upgraded: ${names('upgraded') || 'none'}`, ...(['busy', 'skipped'] as const).filter(names).map((k) => `Not upgraded (${k === 'busy' ? 'busy: run `minions upgrade` there' : 'stopped'}): ${names(k)}`),
      ...r.projects.filter((p) => p.turnWait).map((p) => `${p.name}: ${p.turnWait}`)].join('\n');
    await save(this.st);
    for (const w of u.watch) {
      const p = this.projects.find((x) => x.projectId === w.projectId);
      const bad = p && await this.unhealthy(p, w.poller);
      if (bad) return { unhealthy: `${w.name} is not healthy: ${bad}`, failed: '' };
    }
    // A repository that is gone fails every fleet run; it says nothing about this update.
    return { unhealthy: '', failed: r.projects.filter((p) => p.outcome === 'failed' && p.step !== 'missing').map((p) => `${p.name} failed at ${p.step}: ${p.detail}`).join('; ') };
  }

  /** Why the coordinator did not get healthy within the window (more than one restart in it counts too), or null. */
  private async unhealthy(p: PublisherProject, poller: boolean): Promise<string | null> {
    const end = this.o.now() + HEALTH_WINDOW_MS;
    const holders = new Set<string>();
    let last = '';
    for (let streak = 0; ;) {
      let bad: string | null = null;
      let holder = '';
      try {
        const exec = await this.o.handle(p);
        if (!exec) throw new Error('its runtime is not prepared');
        const s = await statusOf(exec);
        const lock = s.coordinatorLock as { pid?: number; acquiredAt?: string } | null | undefined;
        if (lock?.pid) holders.add(holder = `${lock.pid}@${lock.acquiredAt}`);
        if (s.coordinatorLaunch?.state !== 'current') bad = `the coordinator launch is ${s.coordinatorLaunch?.state ?? 'unknown'}`;
        else if (poller && pollerDown(s)) bad = `the Telegram poller is ${s.telegramPoller!.state}`;
      } catch (e) { bad = errText(e); }
      if (holders.size > 2) return `the coordinator restarted ${holders.size - 1} times`;
      streak = bad ? 0 : holder === last ? streak + 1 : 1;
      last = holder;
      if (streak >= HEALTH_SETTLE) return null;
      if (this.o.now() >= end) return bad ?? 'the coordinator is not stable';
      await this.o.sleep(HEALTH_POLL_MS);
    }
  }

  /** One message to the owner, then the request's outcome; what fails is tried again on the next pass. */
  private async report(): Promise<void> {
    const { u } = this;
    if (!u.told && !u.attempts) {
      u.text = displayTextLines([u.text, u.upgraded, ...u.notes, `Took ${Math.max(1, Math.round((this.o.now() - Date.parse(u.startedAt)) / 60_000))} min${u.requestId ? ` (request ${u.requestId})` : ''}.`]);
      this.log(u.text.replace(/\n/g, ' | '));
    }
    u.attempts++;
    try {
      if (!u.told) { await this.tell(); u.told = true; await save(this.st); }
      await mark(this.o, this.projects, u, u.outcome ?? 'failed', u.text);
    } catch (e) {
      if (u.attempts < REPORT_ATTEMPTS) { await save(this.st); this.log(`not reported yet: ${errText(e)}`); return; }
      this.log(`gave up on ${u.told ? `marking the request ${u.outcome}` : 'the owner message'}: ${errText(e)}`);
    }
    this.st.current = null;
    await save(this.st);
  }

  /** The chat that sent `/update`; a request: the publisher bot, or without one (publishing is off) the project that asked. */
  private async tell(): Promise<void> {
    const { chat, projectId, text } = this.u;
    if (!chat && this.ctx.publisher) { await this.ctx.publisher.notify(text); return; }
    await notifyProject(this.o, this.projects.find((x) => x.projectId === (chat ?? projectId)), `update:${this.id}`, text);
  }
}

const displayTextLines = (parts: string[]) => parts.filter(Boolean).join('\n').split('\n').map((l) => displayText(l)).join('\n').slice(0, 3500);
