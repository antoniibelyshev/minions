// The host service's team watch. A project on the minions server (docs/design/minions-server.md S1: it has a topic or
// `layout`) that is awake (registry `autostart`) is kept running: when its coordinator is gone, `minions start
// --no-attach` runs after 1 minute, then 5, then 15. After the third failure the server posts one notice in General and
// stops until the coordinator is seen live again (a wake), the project was asleep, or the service restarts (a reboot, a
// CLI change). A coordinator that dies within STABLE_MS of a start counts as a failure too. Only the wrapper is watched
// (its tmux session ends with it); the wrapper restarts its own helpers. A project without Telegram is skipped: its
// coordinator starts only in a terminal. When the check itself cannot run (no tmux on the service's PATH), nothing is
// started; one notice in General says so.
//
// Every other project keeps the start pass (docs/design/multi-project.md "Part 4. Teams that come back after a reboot"),
// until the migration: once per boot, every registry entry marked `autostart` (set by `minions start`, cleared by `minions down`) is started again with
// the existing `minions start --no-attach`, one project at a time in registry order (the pass list runs them in turn).
//
// - Once per boot: <MINIONS_HOME>/service/autostart.json holds the boot id and the projects already handled on it. A
//   project is recorded before its start runs, so a service restart (or a crash mid-start) never starts it twice.
// - A live coordinator means the project runs: skipped silently. A lock from before the reboot is stale to `start`
//   itself (pid, start time, boot id), so nothing here inspects locks.
// - A project set up for Docker: its `start` refuses (INCOMPATIBLE_RUNTIME), and the notice says so.
// - One notice per boot per project (dedup key `autostart:<boot id>`), through the runtime's outbox when it is up, else
//   the service log. A pending upgrade is mentioned, never applied. No retry: the wrapper owns restarts once running.
// - Homes without autostart entries: nothing is read or written.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { run } from '../core/exec.js';
import { readJsonIfExists, writeJson } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { hostRoot } from '../core/paths.js';
import { recordedClaudeDir } from './auth.js';
import { parseErrorEnvelope } from '../core/output.js';
import { bootIdFrom, systemCommandRunner } from '../runtime/process-facts.js';
import { ownRunState } from './bot-guard.js';
import { hostChannel } from './channel-cli.js';
import { loadCredentialRefs } from './credentials.js';
import { loadRegistry, outsideRepo, topicIdOf } from './registry.js';
import { loadEffectiveConfig, loadProjectJson } from './project.js';
import type { PassContext, ProjectPass, PublisherProject } from './publisher.js';
import { HostRuntime, runtimeOf, type RunState } from './runtime.js';
import { ownerRepoProblem } from './transfer.js';
import { takeUpdateLock } from './update-pass.js';

export const autostartFile = () => join(hostRoot(), 'service', 'autostart.json');
const StateSchema = z.object({ version: z.literal(1), bootId: z.string(), handled: z.array(z.string()) });
export type AutostartState = z.infer<typeof StateSchema>;

export interface AutostartDeps {
  bootId(): Promise<string | null>;
  load(): Promise<AutostartState | null>;
  save(s: AutostartState): Promise<void>;
  runState(p: PublisherProject): Promise<RunState>;
  /** `minions start --no-attach` in the project's repo, once no update replaces the CLI; `asleep`: put to sleep meanwhile, not started. */
  start(p: PublisherProject): Promise<{ ok: boolean; detail: string; asleep?: boolean }>;
  /** Whether `start --no-attach` launches a coordinator: only a project that uses Telegram gets one without a terminal. */
  startsDetached(p: PublisherProject): Promise<boolean>;
  upgradePending(p: PublisherProject): Promise<boolean>;
  /** Whether the project has a Telegram bot token stored (the notice only then asks to attach once for Telegram). */
  telegramToken(p: PublisherProject): Promise<boolean>;
  /** Enqueues the notice in the project's runtime outbox; false when the runtime is not up or it failed. */
  notify(p: PublisherProject, key: string, text: string): Promise<boolean>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export function readBootId(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'darwin') return bootIdFrom(systemCommandRunner);
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { return null; }
}

/** `minions` itself, as the service runs it (node, the CLI script). */
const cli = () => [process.execPath, ...process.execArgv, process.argv[1]!];

async function runtimeExec(p: PublisherProject, args: string[], input: string): Promise<boolean> {
  const project = await loadProjectJson(p.projectId);
  const opts = { input, allowFailure: true, timeoutMs: 60_000 };
  if (runtimeOf(project) !== 'host') return false;
  const host = new HostRuntime(project);
  return (await host.prepared()) && (await host.exec(args, opts)).code === 0;
}

/** The service's environment for `minions start`, with the recorded Claude config dir: `start` records the one it gets. */
export function startEnv(project: Parameters<typeof recordedClaudeDir>[0], base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const dir = recordedClaudeDir(project);
  return dir ? { ...base, CLAUDE_CONFIG_DIR: dir } : base;
}

/** Waits until no update replaces the CLI. The lock is not held: the service's own update runs in the same queue (update-pass.ts). */
export async function updateEnded(): Promise<void> {
  let release: (() => void) | null;
  while (!(release = takeUpdateLock())) await new Promise((r) => setTimeout(r, 5000));
  release();
}

export function realAutostartDeps(): AutostartDeps {
  return {
    bootId: async () => readBootId(),
    load: async () => (await readJsonIfExists(autostartFile(), StateSchema)) ?? null,
    save: (s) => writeJson(autostartFile(), s, { mode: 0o600 }),
    runState: (p) => ownRunState(p.projectId),
    async start(p) {
      await updateEnded();
      if (!(await loadRegistry()).projects[p.projectId]?.autostart) return { ok: false, detail: 'asleep', asleep: true };
      const project = await loadProjectJson(p.projectId);
      const bad = await ownerRepoProblem(project);
      if (bad) return { ok: false, detail: `${bad.message}. ${bad.hint}` };
      // Outside a repository `minions start` installs the server and succeeds: it must not pass for this team's start.
      if (!existsSync(p.repoPath) || await outsideRepo(p.repoPath)) return { ok: false, detail: `repo not found at ${p.repoPath}. Mount its volume or put it back. After a move, run \`minions init --attach\` in the new place.` };
      const [bin, ...args] = cli();
      const r = await run(bin!, [...args, '--json', 'start', '--no-attach'], { cwd: p.repoPath, env: startEnv(project), allowFailure: true, timeoutMs: 30 * 60_000 });
      if (r.code === 0) return { ok: true, detail: 'started' };
      const err = parseErrorEnvelope(r.stdout);
      return { ok: false, detail: err?.message ?? ((r.stderr || r.stdout).trim().split('\n').at(-1) || `exit ${r.code}`) };
    },
    async startsDetached(p) {
      const project = await loadProjectJson(p.projectId);
      return (await hostChannel(project, (await loadEffectiveConfig(project)).config)).wantsTelegram;
    },
    upgradePending: async () => false, // no restart check: the host runtime is always upgraded (host-only-runtime.md H5)
    telegramToken: async (p) => await topicIdOf(p.projectId) !== undefined || !!(await loadCredentialRefs(p.projectId)).telegram,
    notify: (p, key, text) => runtimeExec(p, ['minions', 'notify', 'enqueue', '--key', key, '--kind', 'status'], text).catch(() => false),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/** The waits before the first, second and third start of a coordinator that is gone. */
const WAITS_MS = [60_000, 5 * 60_000, 15 * 60_000];
/** Live this long after a start: the next stop is a new one. */
const STABLE_MS = 15 * 60_000;
interface Watch { starts: number; next: number; detail: string; liveSince?: number; queued?: boolean; told?: boolean; skipped?: boolean }

/** The start pass; `deps` replaces the real host (tests). */
export function autostartPass(deps: Partial<AutostartDeps> = {}): ProjectPass {
  let real: AutostartDeps | undefined;
  const d = (): AutostartDeps => ({ ...(real ??= realAutostartDeps()), ...deps });
  let noBootLogged = false;
  const watched = new Map<string, Watch>();
  /** Projects whose owner was told that the running check cannot run. */
  const unchecked = new Set<string>();
  const runState = (p: PublisherProject) => d().runState(p).catch((): RunState => ({ state: 'stopped' }));

  async function watch(project: PublisherProject, ctx: PassContext): Promise<void> {
    const o = d();
    const id = project.projectId;
    const now = o.now();
    let w = watched.get(id);
    const s = await runState(project);
    if (s.state === 'unknown') {
      if (unchecked.has(id)) return;
      const text = `I cannot tell whether ${project.name} is running: ${s.reason}.`;
      ctx.log(`host service: ${text}`);
      await ctx.publisher?.notify(text); // when it cannot be sent, the next pass tries again
      unchecked.add(id);
      return;
    }
    unchecked.delete(id);
    if (s.state === 'running') {
      if (w && (w.told || now - (w.liveSince ??= now) >= STABLE_MS)) watched.delete(id);
      return;
    }
    if (!w) watched.set(id, w = { starts: 0, next: now + WAITS_MS[0]!, detail: '' });
    if (w.liveSince !== undefined) { // it came up and stopped again
      w.next = now + (WAITS_MS[w.starts] ?? 0);
      delete w.liveSince;
    }
    if (w.told || w.queued || now < w.next) return;
    if (!(await o.startsDetached(project).catch(() => true))) { // unreadable: the start reports why
      if (!w.skipped) ctx.log(`host service: ${project.name}: not started: it has no Telegram, so its coordinator starts only in a terminal (\`minions start\` in ${project.repoPath})`);
      w.skipped = true;
      return;
    }
    if (w.starts >= WAITS_MS.length) {
      const text = `${project.name} does not stay up: ${WAITS_MS.length} starts failed, the last one: ${redact(w.detail).slice(0, 300)}. I stopped trying. Run \`minions start\` in ${project.repoPath}.`;
      ctx.log(`host service: ${text}`);
      await ctx.publisher?.notify(text); // when it cannot be sent, the next pass tries again
      w.told = true;
      return;
    }
    const cur = w;
    cur.queued = true;
    const job = async () => {
      try {
        if (watched.get(id) !== cur || (await runState(project)).state !== 'stopped') return;
        ctx.log(`host service: ${project.name}: its coordinator is not running; start ${cur.starts + 1} of ${WAITS_MS.length} (minions start --no-attach)`);
        const r = await o.start(project).catch((e: unknown) => ({ ok: false, detail: (e as Error)?.message ?? String(e), asleep: false }));
        if (r.asleep) return;
        cur.starts++;
        cur.detail = r.ok ? 'its coordinator did not stay up' : r.detail;
        if (!r.ok) ctx.log(`host service: ${project.name}: the start failed: ${redact(r.detail).slice(0, 300)}`);
      } finally {
        cur.queued = false;
        cur.next = o.now() + (WAITS_MS[cur.starts] ?? 0);
      }
    };
    if (ctx.queue) ctx.queue.add(job); else await job();
  }

  return {
    name: 'autostart',
    async run(project, ctx) {
      if (!project.autostart) { watched.delete(project.projectId); return; }
      if (project.topicId !== undefined || project.project?.layout) return watch(project, ctx);
      const o = d();
      const boot = await o.bootId().catch(() => null);
      if (!boot) {
        if (!noBootLogged) { ctx.log('host service: autostart is off: the boot id cannot be read'); noBootLogged = true; }
        return;
      }
      const prev = await o.load().catch(() => null);
      const st: AutostartState = prev && prev.bootId === boot ? prev : { version: 1, bootId: boot, handled: [] };
      if (st.handled.includes(project.projectId)) return;
      st.handled.push(project.projectId);
      await o.save(st); // before the start: never twice on one boot
      const notice = async (text: string) => {
        ctx.log(`host service: ${project.name}: ${text}`);
        if (!(await o.notify(project, `autostart:${boot}`, text).catch(() => false))) ctx.log(`host service: ${project.name}: the notice stays in this log (the runtime is not up)`);
      };
      const s = await runState(project);
      if (s.state === 'running') return; // nothing to do
      if (s.state === 'unknown') return notice(`was not started after the restart: ${s.reason}. Then run \`minions start\` in ${project.repoPath}.`);
      const job = async () => {
        ctx.log(`host service: ${project.name}: starting after the restart (minions start --no-attach)`);
        const r = await o.start(project).catch((e: unknown) => ({ ok: false, detail: (e as Error)?.message ?? String(e), asleep: false }));
        if (r.asleep) return;
        if (!r.ok) {
          await notice(`did not come back after the restart: ${redact(r.detail).slice(0, 300)}. Run \`minions start\` in ${project.repoPath}.`);
          return;
        }
        const pending = await o.upgradePending(project).catch(() => false);
        const telegram = await o.telegramToken(project).catch(() => false);
        await notice((telegram ? `is back after the restart; attach once for Telegram: minions start in ${project.repoPath}.` : 'is back after the restart.')
          + (pending ? ' An upgrade is pending (not applied automatically): run `minions upgrade` there.' : ''));
      };
      if (ctx.queue) ctx.queue.add(job); else await job();
    },
  };
}
