// The host service's update pass (docs/design/autonomy.md Decision 25): applies the `upgrade` requests the coordinators
// record when the owner says "update". No model runs here; every step is a fixed command.
//
// Steps: wait until no project has an active worker lease, a drain or a running integration -> keep the installed CLI
// (cli-backup.ts) -> refresh it from the source it was installed from -> `minions upgrade --all` on the new CLI ->
// health check -> one message to the owner through the publisher bot. No tests run before the switch: the build must
// succeed, and a CLI whose coordinators are not healthy within HEALTH_WINDOW_MS is rolled back.
//
// - Progress is in <MINIONS_HOME>/service/update.json, not in the request: the request row is agent-writable, and the
//   file names the backup that is installed on a rollback. The request itself is `confirmed` meanwhile.
// - This process drives the whole pass with the new CLI as child processes, so a new CLI that cannot even start is
//   still rolled back by the code that was running. Its cliChangeWatcher then restarts it (exit 75) after the pass. A
//   service that stopped in the middle continues from the recorded phase.
// - Requests are claims: `--sync` ones (they would build the agents' commits unreviewed) are expired, or left to the
//   owner's `minions upgrade --from-container` once approved. The publisher's poll does not gate the others.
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
import { backupInstalledCli } from './cli-backup.js';
import { HOST_GIT, sanitizeRemoteUrl } from './discovery.js';
import { loadProjectJson } from './project.js';
import type { PassContext, ProjectPass, PublisherProject } from './publisher.js';
import { agentWritableDirs, agentWritableHit, HostRuntime, runtimeOf } from './runtime.js';
import { parseEnvelope } from './transfer.js';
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

const UpdateSchema = z.object({
  projectId: z.string(), requestId: z.string(), startedAt: z.string(),
  phase: z.enum(['refresh', 'upgrade', 'rollback', 'report']),
  /** The coordinators that ran before the update; `poller`: its Telegram poller was up. */
  watch: z.array(z.object({ projectId: z.string(), name: z.string(), poller: z.boolean() })),
  from: z.string(), to: z.string(), notes: z.array(z.string()),
  /** The replaced CLI (null: nothing was replaced yet) and, for a linked install, the checkout its dist/ goes back to. */
  backup: z.string().nullable(), link: z.string().nullable(),
  why: z.string(), upgraded: z.string(),
  outcome: z.enum(['applied', 'failed']).nullable(), text: z.string(), told: z.boolean(), attempts: z.number(),
});
type Update = z.infer<typeof UpdateSchema>;
/** `gitSpec`: the spec of a git install; npm no longer reports it after a rollback from the backup tarball. */
const StateSchema = z.object({ version: z.literal(1), gitSpec: z.string().nullable(), current: UpdateSchema.nullable() });
type State = z.infer<typeof StateSchema>;
export const updateFile = () => join(hostRoot(), 'service', 'update.json');

type Exec = (args: string[], input?: string) => Promise<RunResult>;
export interface UpdateDeps {
  /** Runs a command in the project's runtime; null when the runtime was never started. */
  handle(p: PublisherProject): Promise<Exec | null>;
  /** The project's coordinator session is up (`upgrade --all` skips the others). */
  running(p: PublisherProject): Promise<boolean>;
  /** npm, git, tar and the installed CLI. */
  runner: Runner;
  installed(): Promise<InstalledCli>;
  check: typeof checkCli;
  apply: typeof applyCli;
  backup: typeof backupInstalledCli;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const hostOf = async (p: PublisherProject) => {
  const project = p.project ?? await loadProjectJson(p.projectId);
  return runtimeOf(project) === 'host' ? new HostRuntime(project) : null;
};
const realDeps = (): UpdateDeps => ({
  async handle(p) {
    const host = await hostOf(p);
    return host && await host.prepared() ? (args, input) => host.exec(args, { input, allowFailure: true, timeoutMs: 120_000 }) : null;
  },
  running: async (p) => (await (await hostOf(p))?.isRunning()) ?? false,
  runner: run, installed: () => detectInstalled(), check: checkCli, apply: applyCli, backup: backupInstalledCli,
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

/** The update pass; `deps` replaces the real host (tests). It runs once per tick, after the other passes of every project. */
export function updatePass(deps: Partial<UpdateDeps> = {}): ProjectPass {
  const o: UpdateDeps = { ...realDeps(), ...deps };
  let waiting = '';
  return {
    name: 'update',
    async run(project, ctx) {
      const projects = ctx.projects ?? [];
      if (projects.at(-1)?.projectId !== project.projectId) return;
      const st: State = (await readJsonIfExists(updateFile(), StateSchema)) ?? { version: 1, gitSpec: null, current: null };
      if (!st.current) {
        const found = await take(o, projects, ctx);
        if (!found) { waiting = ''; return; }
        if (typeof found === 'string') { if (waiting !== found) ctx.log(`host service: update: ${found}`); waiting = found; return; }
        waiting = '';
        st.current = found;
        await save(st);
        await mark(o, projects, found, 'confirmed', 'the host service is applying it');
      }
      await new Updater(o, projects, ctx, st).run();
    },
  };
}

async function save(st: State): Promise<void> {
  await ensureDir(join(hostRoot(), 'service'), 0o700);
  await writeJson(updateFile(), st, { mode: 0o600 });
}

async function markRequest(exec: Exec, id: string, status: string, detail: string): Promise<void> {
  parseEnvelope(await exec(['minions', 'settings', 'requests', 'mark', id, '--status', status, '--detail', detail.slice(0, 900), '--json']), `settings requests mark ${id}`);
}
async function mark(o: UpdateDeps, projects: PublisherProject[], u: Update, status: string, detail: string): Promise<void> {
  const p = projects.find((x) => x.projectId === u.projectId);
  const exec = p && await o.handle(p);
  if (!exec) throw new MinionsError('PRECONDITION', 'the runtime of the request is not reachable');
  await markRequest(exec, u.requestId, status, detail);
}

const statusOf = async (exec: Exec) => parseEnvelope<Partial<StatusReport>>(await exec(['minions', 'status', '--json']), 'status');

/** The update to start (the oldest open request, with every project idle), why it waits, or null when none is open. */
async function take(o: UpdateDeps, projects: PublisherProject[], ctx: PassContext): Promise<Update | string | null> {
  const open: { p: PublisherProject; exec: Exec; r: ChangeRequestView }[] = [];
  for (const p of projects) {
    try {
      const exec = await o.handle(p);
      if (!exec) continue;
      const d = parseEnvelope<{ requests?: ChangeRequestView[] }>(await exec(['minions', 'settings', 'requests', '--json']), 'settings requests');
      for (const r of d.requests ?? []) {
        const approved = ownerApproved(r);
        if (r.kind !== 'upgrade' || (r.status !== 'proposed' && !approved) || !isChangeRequestId(r.id)) continue;
        if (upgradePayloadOf(r.payload ?? {}).sync) {
          if (approved) continue; // the owner applies it: `minions upgrade --from-container`
          await markRequest(exec, r.id, 'expired', 'the host service only updates minions from its install source; run `minions upgrade --from-container` on the host, or say "update"');
          ctx.log(`host service: ${p.name}: upgrade request ${r.id} expired (--sync is not applied by the service)`);
        } else open.push({ p, exec, r });
      }
    } catch (e) { ctx.log(`host service: ${p.name}: upgrade requests not read: ${errText(e)}`); }
  }
  open.sort((a, b) => String(a.r.createdAt).localeCompare(String(b.r.createdAt)));
  const [first, ...newer] = open;
  if (!first) return null;
  const watch: Update['watch'] = [];
  for (const p of projects) {
    const exec = await o.handle(p);
    if (!exec) continue;
    let s: Partial<StatusReport>;
    try { s = await statusOf(exec); } catch (e) {
      if (!(await o.running(p).catch(() => true))) continue; // a stopped project does not block the others
      return `request ${first.r.id} waits: the status of ${p.name} is unreadable (${errText(e)})`;
    }
    const busy = busyReason(s);
    if (busy) return `request ${first.r.id} waits for ${p.name}: ${busy}`;
    if (s.coordinatorLaunch && s.coordinatorLaunch.state !== 'not-running') watch.push({ projectId: p.projectId, name: p.name, poller: !pollerDown(s) });
  }
  for (const x of newer) {
    await markRequest(x.exec, x.r.id, 'expired', `superseded by ${first.r.id}`).catch((e: unknown) => ctx.log(`host service: ${x.p.name}: ${errText(e)}`));
  }
  return {
    projectId: first.p.projectId, requestId: first.r.id, startedAt: new Date(o.now()).toISOString(), phase: 'refresh', watch,
    from: 'unknown', to: 'unknown', notes: [], backup: null, link: null, why: '', upgraded: '', outcome: null, text: '', told: false, attempts: 0,
  };
}

/** One update from its recorded phase to its report. */
class Updater {
  private readonly u: Update;
  constructor(private readonly o: UpdateDeps, private readonly projects: PublisherProject[], private readonly ctx: PassContext, private readonly st: State) { this.u = st.current!; }

  private log(m: string) { this.ctx.log(`host service: update ${this.u.requestId}: ${m}`); }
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
        if (u.backup) throw new Error('the host service stopped while the CLI was being replaced');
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
      let checkout = kind === 'link' ? realPath : this.projects.find((p) => isMinionsCheckout(p.repoPath))?.repoPath;
      if (checkout) u.notes.push(`Source: checkout ${checkout}${await this.checkoutState(checkout)}`);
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
      }
      await o.apply(c, { runner: o.runner, log: (m) => this.log(m), backup: this.keep });
    } finally { if (tmp) await rm(tmp, { recursive: true, force: true }); }
  }

  /** Uncommitted changes and a diverged branch do not block the build; the report names them. */
  private async checkoutState(dir: string): Promise<string> {
    const git = (args: string[]) => this.o.runner('git', [...HOST_GIT, ...args], { cwd: dir, allowFailure: true, timeoutMs: 60_000 });
    const dirty = (await git(['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
    const lr = await git(['rev-list', '--left-right', '--count', '@{upstream}...HEAD']);
    const [behind, ahead] = lr.code === 0 ? lr.stdout.trim().split(/\s+/).map(Number) : [];
    const what = [...(dirty ? ['uncommitted changes'] : []), ...(behind && ahead ? [`diverged from its upstream: ${ahead} ahead, ${behind} behind`] : [])];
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
   * `upgrade --all` on the installed CLI, then the health of every coordinator that ran before. `unhealthy` decides a
   * rollback; `failed` names the projects whose upgrade failed although their coordinator is healthy.
   */
  private async upgradeAll(): Promise<{ unhealthy: string; failed: string }> {
    const { u, o } = this;
    let r: FleetUpgradeReport;
    try {
      // Outside any project, so the command has no checkout to compare the CLI with (upgradeAll in commands.ts).
      r = parseEnvelope<FleetUpgradeReport>(await o.runner(process.execPath, [cliOf(await o.installed()), '--json', 'upgrade', '--all'],
        { cwd: hostRoot(), allowFailure: true, timeoutMs: UPGRADE_TIMEOUT_MS * Math.max(1, this.projects.length) }), 'upgrade --all');
    } catch (e) { return { unhealthy: errText(e), failed: '' }; }
    const names = (outcome: string) => r.projects.filter((p) => p.outcome === outcome).map((p) => p.name).join(', ');
    u.upgraded = [`Projects upgraded: ${names('upgraded') || 'none'}`, ...(['busy', 'skipped'] as const).filter(names).map((k) => `Not upgraded (${k === 'busy' ? 'busy: run `minions upgrade` there' : 'stopped'}): ${names(k)}`)].join('\n');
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
    const { u, ctx } = this;
    if (!u.told && !u.attempts) {
      u.text = displayTextLines([u.text, u.upgraded, ...u.notes, `Took ${Math.max(1, Math.round((this.o.now() - Date.parse(u.startedAt)) / 60_000))} min (request ${u.requestId}).`]);
      this.log(u.text.replace(/\n/g, ' | '));
    }
    u.attempts++;
    try {
      if (!u.told) { await this.tell(); u.told = true; await save(this.st); }
      await mark(this.o, this.projects, u, u.outcome ?? 'failed', u.text);
    } catch (e) {
      if (u.attempts < REPORT_ATTEMPTS) { await save(this.st); ctx.log(`host service: update ${u.requestId}: not reported yet: ${errText(e)}`); return; }
      this.log(`gave up on ${u.told ? `marking the request ${u.outcome}` : 'the owner message'}: ${errText(e)}`);
    }
    this.st.current = null;
    await save(this.st);
  }

  /** The publisher bot; without one (publishing is off) the outbox of the project that asked. */
  private async tell(): Promise<void> {
    if (this.ctx.publisher) { await this.ctx.publisher.notify(this.u.text); return; }
    const p = this.projects.find((x) => x.projectId === this.u.projectId);
    const exec = p && await this.o.handle(p);
    if (!exec) throw new Error('no publisher bot, and the runtime that asked is not reachable');
    parseEnvelope(await exec(['minions', 'notify', 'enqueue', '--key', `update:${this.u.requestId}`, '--kind', 'status', '--json'], this.u.text), 'notify enqueue');
  }
}

const displayTextLines = (parts: string[]) => parts.filter(Boolean).join('\n').split('\n').map((l) => displayText(l)).join('\n').slice(0, 3500);
