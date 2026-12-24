// Sleep and wake of a project's team (docs/design/minions-server.md S5): `sleep` and `wake` in General, `minions down`
// and `minions start` in the repo.
//
// - A park: the registry says `sleeping`, starts are paused, and once no worker, job or integration runs the coordinator
//   is stopped. Nothing is cut short. The registry mark and the marker file are the whole state, so any process (the
//   service after a restart, a terminal without a service) goes on with a park. It has no time limit.
// - <project dir>/sleep.json names the pause that sleep made (the upgrade's marker and inheritedPause rule). An owner's
//   own pause, made before or during the sleep, is another `controls` event and stays after the wake.
// - The minute pass checks a waiting park; only its final stop goes into the background queue, which checks again.
// - The detached dispatcher outlives its coordinator and goes on with the work, so a park waits while either is live. With
//   both gone (a reboot) it does not: nothing would finish the work before the wake, whose recovery takes it over.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { readJsonIfExists, writeJson } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { projectPaths } from '../core/paths.js';
import type { StatusReport } from '../runtime/commands.js';
import { takeFileLock } from '../runtime/db.js';
import type { JobStatus } from '../runtime/jobs.js';
import { realAutostartDeps, updateEnded } from './autostart.js';
import { ownCoordinatorRunning } from './bot-guard.js';
import { clearSecrets } from './credentials.js';
import { loadProjectJson } from './project.js';
import { runtimeHandle, type BackgroundQueue, type ProjectPass, type RuntimeHandle } from './publisher.js';
import { loadRegistry, setAutostart, setSleeping } from './registry.js';
import { HostRuntime } from './runtime.js';
import { parseEnvelope } from './transfer.js';
import { busyReason } from './update-pass.js';
import { inheritedPause, UPGRADE_DRAIN_REASON, type UpgradeMarker } from './upgrade.js';

type Named = { projectId: string; name: string; repoPath: string };
export interface SleepDeps {
  live(projectId: string): Promise<boolean>;
  /** The project's runtime; null: never prepared. */
  handle(projectId: string): Promise<Pick<RuntimeHandle, 'exec'> | null>;
  /** Stops the coordinator and the helpers; whether the coordinator ran. */
  down(projectId: string): Promise<boolean>;
  /** `minions start --no-attach` in the repo. */
  start(p: Named): Promise<{ ok: boolean; detail: string; asleep?: boolean }>;
}
export const realSleepDeps = (): SleepDeps => ({
  live: (id) => ownCoordinatorRunning(id),
  handle: async (id) => runtimeHandle(await loadProjectJson(id), { timeoutMs: 15_000 }),
  async down(id) {
    const was = await new HostRuntime(await loadProjectJson(id)).down();
    await clearSecrets(id);
    return was;
  },
  start: (p) => realAutostartDeps().start({ ...p, baseBranch: '' }),
});

const markerPath = (id: string) => join(projectPaths(id).dir, 'sleep.json');
const count = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const ask = async <T>(h: Pick<RuntimeHandle, 'exec'>, ...args: string[]) => parseEnvelope<T>(await h.exec(['minions', ...args, '--json']), args[0]!);

/** Pauses starts (unless they are) and says what the park waits for; null: the team can be stopped. */
export async function parkWaits(id: string, d: SleepDeps): Promise<string | null> {
  const h = await d.handle(id);
  if (!h) return null;
  if (!(await d.live(id)) && (await ask<{ dispatcher: string }>(h, 'work', 'autopilot', 'status')).dispatcher !== 'live') return null;
  let s = await ask<StatusReport>(h, 'status');
  if (!s.paused.starts) {
    const marker: UpgradeMarker = { pausedStarts: true, at: new Date().toISOString() };
    await writeJson(markerPath(id), marker); // before the pause: a crash in between never makes it the owner's
    const eventId = (await ask<Pick<StatusReport, 'pauseChanges'>>(h, 'pause', '--starts')).pauseChanges.starts?.id;
    await writeJson(markerPath(id), { ...marker, eventId });
    s = await ask<StatusReport>(h, 'status'); // a worker may have started before the pause
  }
  const jobs = (await ask<{ jobs: JobStatus[] }>(h, 'work', 'job', 'status')).jobs.filter((j) => ['starting', 'running', 'collecting'].includes(j.state)).length;
  const other = busyReason({ ...s, activeLeases: [], draining: s.draining?.reason === UPGRADE_DRAIN_REASON ? s.draining : null });
  return [s.activeLeases.length && count(s.activeLeases.length, 'worker'), jobs && count(jobs, 'job'), other].filter(Boolean).join(', ') || null;
}

/** Held while a parked team is stopped, so a `minions start` meanwhile begins after the stop. */
async function stopLock(id: string): Promise<() => void> {
  for (;;) {
    const release = takeFileLock(join(projectPaths(id).dir, 'sleep.lock'));
    if (release) return release;
    await new Promise((r) => setTimeout(r, 100));
  }
}

export type Park = { state: 'waiting'; waits: string } | { state: 'asleep'; wasRunning: boolean } | { state: 'awake' };
/** One step of a park: stops the team when nothing runs any more. `awake`: it was cancelled. */
export async function parkStep(id: string, d: SleepDeps = realSleepDeps()): Promise<Park> {
  const release = await stopLock(id);
  try {
    if (!(await loadRegistry()).projects[id]?.sleeping) return { state: 'awake' };
    const waits = await parkWaits(id, d);
    if (waits) return { state: 'waiting', waits };
    const wasRunning = await d.down(id);
    await setSleeping(id, false);
    return { state: 'asleep', wasRunning };
  } finally { release(); }
}

/**
 * `minions down` outside a repository: every team asleep (`now`: at once), then `remove` takes the server away. The teams
 * that were awake keep their mark, so the next server starts them; after an error the present one does.
 */
export async function sleepAll<T>(teams: Named[], o: { now: boolean; say(line: string): void; remove(): Promise<T> }, d: SleepDeps = realSleepDeps()): Promise<T> {
  const marks = async () => { const reg = (await loadRegistry()).projects; return teams.filter((t) => reg[t.projectId]?.autostart); };
  const awake = await marks();
  try {
    for (const t of teams) await (o.now ? setAutostart(t.projectId, false) : setSleeping(t.projectId, true));
    if (o.now) for (const t of teams) await d.down(t.projectId);
    for (let left = o.now ? [] : teams, told = ''; ;) {
      const waits = new Map<Named, string>();
      for (const t of left) {
        const r = await parkStep(t.projectId, d);
        if (r.state === 'waiting') waits.set(t, `${displayText(t.name)} (${r.waits})`);
      }
      left = [...waits.keys()];
      if (!left.length) break;
      const text = `Falling asleep: ${[...waits.values()].join(', ')}. The server is removed after that; \`minions down --now\` does not wait.`;
      if (told !== text) o.say(told = text);
      await new Promise((r) => setTimeout(r, 60_000));
    }
    const woken = await marks();
    if (woken.length) throw new MinionsError('CONFLICT', `The server was not removed: ${woken.map((t) => displayText(t.name)).join(', ')} was woken meanwhile.`, 'Run `minions down` again.');
    return await o.remove();
  } finally { for (const t of awake) await setAutostart(t.projectId, true); }
}

/** Lifts the pause that sleep made, and no other. During an upgrade it stays; the minute pass lifts it later. */
export async function liftPause(id: string, d: SleepDeps = realSleepDeps()): Promise<void> {
  const marker = await readJsonIfExists<UpgradeMarker>(markerPath(id));
  if (!marker) return;
  const h = await d.handle(id);
  if (h) {
    const s = await ask<StatusReport>(h, 'status');
    if (s.draining?.reason === UPGRADE_DRAIN_REASON) return;
    if (inheritedPause(marker, s)) await ask(h, 'resume', '--starts');
  }
  await rm(markerPath(id), { force: true });
}

/** `minions start`, after it marked the project awake: lets a stop in progress end (`parked`: it was falling asleep), then lifts sleep's pause. */
export async function endSleep(id: string, parked: boolean, d: SleepDeps = realSleepDeps()): Promise<void> {
  if (parked) (await stopLock(id))();
  await liftPause(id, d);
}

/** The minute pass: goes on with a park, and lifts a sleep's pause that a wake left behind. */
export function sleepPass(deps: Partial<SleepDeps> = {}): ProjectPass {
  const queued = new Set<string>();
  return {
    name: 'sleep',
    async run(project, ctx) {
      const d = { ...realSleepDeps(), ...deps };
      const id = project.projectId;
      const entry = (await loadRegistry()).projects[id]; // read now: a wake may have come since the tick began
      if (entry?.autostart) return liftPause(id, d);
      if (!entry?.sleeping || queued.has(id) || await parkWaits(id, d)) return;
      queued.add(id);
      const job = async () => {
        try {
          await updateEnded();
          if ((await parkStep(id, d)).state !== 'asleep') return;
          ctx.log(`host service: ${project.name}: asleep`);
          await ctx.publisher?.notify(`${displayText(project.name)} is asleep.`);
        } finally { queued.delete(id); }
      };
      if (ctx.queue) ctx.queue.add(job); else await job();
    },
  };
}

/** `sleep <project>` in General: the answer. The minute pass does the rest. */
export async function sleepFromGeneral(p: Named, d: SleepDeps): Promise<string> {
  await setSleeping(p.projectId, true);
  const waits = await parkWaits(p.projectId, d).catch(() => 'its state, which cannot be read now');
  return `${displayText(p.name)} is falling asleep${waits ? `: it waits for ${waits}` : ''}. I tell you when it is asleep.`;
}

/** `wake <project>` in General: awake at once; the start runs in the queue and its result is told. */
export async function wakeFromGeneral(p: Named, d: SleepDeps, queue: BackgroundQueue, tell: (text: string) => Promise<void>): Promise<string> {
  await setAutostart(p.projectId, true);
  queue.add(async () => {
    const r = await d.start(p).catch((e: unknown) => ({ ok: false, detail: (e as Error)?.message ?? String(e), asleep: false }));
    if (!r.asleep) await tell(r.ok ? `${displayText(p.name)} is awake.` : `${displayText(p.name)} did not start: ${redact(r.detail).slice(0, 300)}. Run \`minions start\` in ${p.repoPath}.`);
  });
  return `Waking ${displayText(p.name)}.`;
}
