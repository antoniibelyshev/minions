// The host service's start pass (docs/design/multi-project.md "Part 4. Teams that come back after a reboot"): once per
// boot, every registry entry marked `autostart` (set by `minions start`, cleared by `minions down`) is started again with
// the existing `minions start --no-attach`, one project at a time in registry order (the pass list runs them in turn).
//
// - Once per boot: <MINIONS_HOME>/service/autostart.json holds the boot id and the projects already handled on it. A
//   project is recorded before its start runs, so a service restart (or a crash mid-start) never starts it twice.
// - A live coordinator means the project runs: skipped silently. A lock from before the reboot is stale to `start`
//   itself (pid, start time, boot id), so nothing here inspects locks.
// - Docker projects: up to DOCKER_WAIT_MS for Docker Desktop, then given up for this boot (later Docker projects of
//   the same boot do not wait again).
// - One notice per boot per project (dedup key `autostart:<boot id>`), through the runtime's outbox when it is up, else
//   the service log. A pending upgrade is mentioned, never applied. No retry: the wrapper owns restarts once running.
// - Homes without autostart entries: nothing is read or written.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { run } from '../core/exec.js';
import { readJsonIfExists, writeJson } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { hostRoot } from '../core/paths.js';
import { parseErrorEnvelope } from '../core/output.js';
import { bootIdFrom, systemCommandRunner } from '../runtime/process-facts.js';
import { ownCoordinatorRunning } from './bot-guard.js';
import { dockerProbe } from './discovery.js';
import { loadCredentialRefs } from './credentials.js';
import { Compose } from './docker.js';
import { loadProjectJson } from './project.js';
import type { ProjectPass, PublisherProject } from './publisher.js';
import { HostRuntime, runtimeOf } from './runtime.js';

export const DOCKER_WAIT_MS = 5 * 60_000;
const DOCKER_POLL_MS = 5_000;

export const autostartFile = () => join(hostRoot(), 'service', 'autostart.json');
const StateSchema = z.object({ version: z.literal(1), bootId: z.string(), handled: z.array(z.string()) });
export type AutostartState = z.infer<typeof StateSchema>;

export interface AutostartDeps {
  bootId(): Promise<string | null>;
  load(): Promise<AutostartState | null>;
  save(s: AutostartState): Promise<void>;
  isDocker(p: PublisherProject): Promise<boolean>;
  dockerReady(): Promise<boolean>;
  coordinatorLive(p: PublisherProject): Promise<boolean>;
  /** `minions start --no-attach` in the project's repo. */
  start(p: PublisherProject): Promise<{ ok: boolean; detail: string }>;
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
  if (runtimeOf(project) === 'host') {
    const host = new HostRuntime(project);
    return (await host.prepared()) && (await host.exec(args, opts)).code === 0;
  }
  const compose = new Compose(project.projectId);
  return (await compose.isRunning()) && (await compose.exec(args, opts)).code === 0;
}

export function realAutostartDeps(): AutostartDeps {
  return {
    bootId: async () => readBootId(),
    load: async () => (await readJsonIfExists(autostartFile(), StateSchema)) ?? null,
    save: (s) => writeJson(autostartFile(), s, { mode: 0o600 }),
    isDocker: async (p) => runtimeOf(await loadProjectJson(p.projectId)) === 'docker',
    dockerReady: async () => { const s = await dockerProbe()(); return s.daemon && s.compose; },
    coordinatorLive: (p) => ownCoordinatorRunning(p.projectId),
    async start(p) {
      const [bin, ...args] = cli();
      const r = await run(bin!, [...args, '--json', 'start', '--no-attach'], { cwd: p.repoPath, allowFailure: true, timeoutMs: 30 * 60_000 });
      if (r.code === 0) return { ok: true, detail: 'started' };
      const err = parseErrorEnvelope(r.stdout);
      return { ok: false, detail: err?.message ?? ((r.stderr || r.stdout).trim().split('\n').at(-1) || `exit ${r.code}`) };
    },
    upgradePending: async () => false, // no restart check: the host runtime is always upgraded (host-only-runtime.md H5)
    telegramToken: async (p) => !!(await loadCredentialRefs(p.projectId)).telegram,
    notify: (p, key, text) => runtimeExec(p, ['minions', 'notify', 'enqueue', '--key', key, '--kind', 'status'], text).catch(() => false),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/** The start pass; `deps` replaces the real host (tests). */
export function autostartPass(deps: Partial<AutostartDeps> = {}): ProjectPass {
  let real: AutostartDeps | undefined;
  const d = (): AutostartDeps => ({ ...(real ??= realAutostartDeps()), ...deps });
  let dockerGaveUp: string | null = null; // the boot id Docker did not come up on
  let noBootLogged = false;
  return {
    name: 'autostart',
    async run(project, ctx) {
      if (!project.autostart) return;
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
      if (await o.isDocker(project)) {
        let ready = dockerGaveUp !== boot && await o.dockerReady().catch(() => false);
        for (const deadline = o.now() + DOCKER_WAIT_MS; !ready && dockerGaveUp !== boot && o.now() < deadline;) {
          await o.sleep(DOCKER_POLL_MS);
          ready = await o.dockerReady().catch(() => false);
        }
        if (!ready) {
          dockerGaveUp = boot;
          await notice(`not started after the restart: Docker did not answer within ${DOCKER_WAIT_MS / 60_000} minutes. Run \`minions start\` in ${project.repoPath} once Docker runs.`);
          return;
        }
      }
      if (await o.coordinatorLive(project).catch(() => false)) return; // running: nothing to do
      ctx.log(`host service: ${project.name}: starting after the restart (minions start --no-attach)`);
      const r = await o.start(project).catch((e: unknown) => ({ ok: false, detail: (e as Error)?.message ?? String(e) }));
      if (!r.ok) {
        await notice(`did not come back after the restart: ${redact(r.detail).slice(0, 300)}. Run \`minions start\` in ${project.repoPath}.`);
        return;
      }
      const pending = await o.upgradePending(project).catch(() => false);
      const telegram = await o.telegramToken(project).catch(() => false);
      await notice((telegram ? `is back after the restart; attach once for Telegram: minions start in ${project.repoPath}.` : 'is back after the restart.')
        + (pending ? ' An upgrade is pending (not applied automatically): run `minions upgrade` there.' : ''));
    },
  };
}
