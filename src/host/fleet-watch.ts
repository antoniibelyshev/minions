// The fleet watch (docs/design/multi-project.md part 7): `fleetBreaches` (pure) says which faults the hourly status
// collection shows, one per cause and project; the `fleet-watch` pass files each into the intake project's backlog with
// the source project's observation bundle. The intake backlog decides whether a cause is filed again: no state here.
import { INTAKE_KEY_PREFIX } from '../backlog/intake.js';
import { displayText } from '../core/control-chars.js';
import { redact } from '../core/output.js';
import type { ChangeRequestView } from '../runtime/change-requests.js';
import type { FleetFigures } from '../runtime/fleet.js';
import { scrub } from '../runtime/observation.js';
import type { FleetCollection } from './fleet-pass.js';
import { loadProjectJson } from './project.js';
import { createObservation, markIn, NO_INTAKE, realOps, runtimeHandle, type FiledTask, type ObservationDeps, type ProjectPass, type PublisherProject } from './publisher.js';
import { STATUS_ALL_TIMEOUT_MS, type StatusAllRow } from './status-all.js';
import { parseEnvelope } from './transfer.js';

export type FleetCause = 'periodic-red' | 'integration-halted' | 'integration-blocked' | 'dispatcher-stale' | 'status-error'
  | 'repair-rate' | 'integration-retries' | 'holds' | 'regressions';

export interface FleetBreach {
  projectId: string; cause: FleetCause;
  /** Which occurrence it is; always part of `summary`. Absent for a live state. */
  stamp?: string;
  /** The first line of the filed task: the cause and its numbers, masked. */
  summary: string;
}

/**
 * The design's defaults. `ratio`: the per-landed figure against the 30-day one. Rates are in hundredths.
 * `regressions`: the least count since the review; their per-landed rate must also exceed the 30-day one.
 */
export const FLEET_THRESHOLDS = { landed: 5, repairRate: 50, repairRateRise: 20, ratio: 2, integrationRetries: 2, holds: 5, regressions: 2 } as const;
export const FLEET_SUMMARY_MAX_BYTES = 300;
const NAME_MAX_BYTES = 80;

/** Outside text on one line, masked whole before it is cut. */
function line(text: string, max: number): string {
  const b = Buffer.from(scrub(displayText(text)).replace(/\s+/g, ' ').trim());
  return b.length <= max ? b.toString() : b.subarray(0, max).toString().replace(/\uFFFD+$/, '');
}

type Found = Omit<FleetBreach, 'projectId' | 'summary'> & { text: string };

/** The faults the coordinator wrapper repairs by itself: a breach only when two collections in a row show them. */
function lockFaults(r: StatusAllRow | undefined): Found[] {
  if (!r?.running) return [];
  return [
    ...(r.integration?.blocked ? [{ cause: 'integration-blocked' as const, text: r.integration.blocked }] : []),
    ...(r.dispatcher === 'stale' || r.dispatcher === 'none' ? [{ cause: 'dispatcher-stale' as const, text: `the dispatcher lock is ${r.dispatcher}` }] : []),
  ];
}

function metricFaults(recent: FleetFigures, base: FleetFigures): Found[] {
  const T = FLEET_THRESHOLDS;
  if (recent.landed < T.landed) return [];
  const out: Found[] = [];
  const add = (cause: FleetCause, text: string) => out.push({ cause, stamp: recent.since, text });
  const perLanded = (cause: FleetCause, now: number, before: number) =>
    add(cause, `${now} over ${recent.landed} landed since ${recent.since} (30 days: ${before} over ${base.landed} landed)`);
  // Without a review in the last 30 days the recent window contains the base: nothing to compare.
  if (Date.parse(recent.since) > Date.parse(base.since)) {
    // Whole hundredths and cross-multiplied ratios: no floating point error at the limit, no division.
    const [now, before] = [Math.round(recent.repairRate * 100), Math.round(base.repairRate * 100)];
    if (now >= T.repairRate && now - before >= T.repairRateRise) {
      add('repair-rate', `${recent.repairRate.toFixed(2)} since ${recent.since} (30 days: ${base.repairRate.toFixed(2)}; ${recent.landed} landed)`);
    }
    for (const [cause, key] of [['integration-retries', 'integrationRetries'], ['holds', 'holds']] as const) {
      if (recent[key] >= T[key] && recent[key] * base.landed >= T.ratio * base[key] * recent.landed) perLanded(cause, recent[key], base[key]);
    }
    // Absent when the backlog could not be read: no breach.
    const [regressions, usual] = [recent.regressions ?? 0, base.regressions];
    if (usual !== undefined && regressions >= T.regressions && regressions * base.landed > usual * recent.landed) perLanded('regressions', regressions, usual);
  }
  return out;
}

/** The breaches of one collection; `previous` is the collection before it. Only a project whose session runs has any. */
export function fleetBreaches(rows: readonly StatusAllRow[], previous: readonly StatusAllRow[] = []): FleetBreach[] {
  return rows.filter((r) => r.running).flatMap((r) => {
    const before = new Set(lockFaults(previous.find((p) => p.projectId === r.projectId)).map((f) => f.cause));
    const found: Found[] = [
      ...(r.reachable ? [] : [{ cause: 'status-error' as const, text: r.error ?? 'no status' }]),
      ...(r.periodic?.outcome === 'red' ? [{ cause: 'periodic-red' as const, stamp: r.periodic.at, text: `the run of ${r.periodic.at} is red` }] : []),
      ...(r.integration?.halted ? [{ cause: 'integration-halted' as const, text: `halted since ${r.integration.halted.at || '?'}: ${r.integration.halted.reason}` }] : []),
      ...lockFaults(r).filter((f) => before.has(f.cause)),
      ...(r.fleet ? metricFaults(r.fleet.sinceReview, r.fleet.last30Days) : []),
    ];
    return found.map(({ text, ...f }) => ({
      projectId: r.projectId, ...f, summary: line(`Fleet watch: ${f.cause} in ${line(r.name, NAME_MAX_BYTES)}: ${text}`, FLEET_SUMMARY_MAX_BYTES),
    }));
  });
}

// ---------------------------------------------------------------- the filing pass

/** Breaches handled per project and pass; the rest follow a minute later, so a slow runtime cannot hold the service. */
export const FLEET_WATCH_PER_PASS = 5;
/** Later generations tried when tasks lost their label. */
const GENERATION_TRIES = 5;

type Exec = NonNullable<Awaited<ReturnType<ObservationDeps['handle']>>>;
const reasonOf = (e: unknown) => line(redact((e as Error)?.message ?? String(e)), FLEET_SUMMARY_MAX_BYTES);
const taskNumber = (t: FiledTask) => Number(/\d+$/.exec(t.id)?.[0] ?? 0);

/** Whether an earlier task still stands for the breach: it is open, or it was filed for the same occurrence. */
function covers(t: FiledTask, b: FleetBreach): boolean {
  if (t.status !== 'done' && t.status !== 'cancelled') return true;
  return b.stamp !== undefined && (t.description ?? '').split('\n', 1)[0]!.includes(b.stamp);
}

/** Files one breach unless an earlier task covers it; returns the new task's id, or null. */
async function fileBreach(source: PublisherProject, sh: Exec | null, ih: Exec, intake: PublisherProject, b: FleetBreach, tasks: (FiledTask & { labels?: string[] })[]): Promise<string | null> {
  const label = `fleet:${b.projectId}:${b.cause}`;
  const earlier = tasks.filter((t) => t.labels?.includes(label)).sort((x, y) => taskNumber(x) - taskNumber(y));
  // Every task but the latest matters only while it is open.
  if (earlier.some((t, i) => covers(t, i === earlier.length - 1 ? b : { ...b, stamp: undefined }))) return null;
  let request: ChangeRequestView | null = null;
  let bundle: string;
  try {
    if (!sh) throw new Error('the runtime is not prepared');
    // Empty stdin: a text would make it a task observation, without the project's sections.
    request = parseEnvelope<ChangeRequestView>(await sh.exec(['minions', 'settings', 'requests', 'observe', '--json'], ''), 'settings requests observe');
    bundle = String(request.payload.bundle ?? '');
  } catch (e) { bundle = `No observation bundle: ${reasonOf(e)}`; } // a failure without a bundle is still a failure
  const mark = async (status: 'applied' | 'rejected', detail: string) => { if (sh && request) await markIn(sh, request.id, status, detail).catch(() => undefined); };
  const name = line(source.name, NAME_MAX_BYTES);
  try {
    for (let n = earlier.length + 1; n <= earlier.length + GENERATION_TRIES; n++) {
      const { created, task } = await createObservation(ih, {
        key: `${INTAKE_KEY_PREFIX}${label}:${n}`, title: `Fleet watch: ${b.cause} in ${name}`,
        labels: ['fleet-watch', `source:${name.replace(/[,\s]+/g, '-')}`, label], provenance: 'observed-result',
      }, scrub(`${b.summary}\n\n${bundle}`));
      if (created) { await mark('applied', `filed as ${task.id} in ${intake.name}`); return task.id; }
      if (covers(task, b)) { await mark('rejected', `not filed: ${task.id} in ${intake.name} covers it`); return null; }
    }
    throw new Error(`${GENERATION_TRIES} earlier tasks lost the label ${label}`);
  } catch (e) {
    await mark('rejected', `not filed: ${reasonOf(e)}`);
    throw e;
  }
}

/** Files the breaches of each new collection, once per project; what could not be filed is tried at the next collection. */
export function fleetWatchPass(shared: FleetCollection, deps: Partial<ObservationDeps> = {}): ProjectPass {
  const d: ObservationDeps = {
    projects: () => realOps().projects(),
    handle: async (p) => runtimeHandle(p.project ?? await loadProjectJson(p.projectId), { timeoutMs: STATUS_ALL_TIMEOUT_MS }), ...deps,
  };
  const work = new Map<string, { of: FleetCollection['current']; pending: FleetBreach[] }>();
  return {
    name: 'fleet-watch',
    async run(project, ctx) {
      const now = shared.current;
      if (!now) return;
      const say = (text: string) => ctx.log(`host service: ${project.name}: fleet-watch: ${text}`);
      let w = work.get(project.projectId);
      if (w?.of !== now) {
        const rows = now.rows.filter((r) => r.projectId === project.projectId);
        work.set(project.projectId, w = { of: now, pending: fleetBreaches(rows, now.previous) });
        if (rows[0] && !rows[0].running) say(`not checked: ${rows[0].unchecked ?? 'the team is not running'}`);
      }
      const todo = w.pending;
      if (!todo.length) return;
      w.pending = [];
      const intake = (await d.projects()).find((p) => p.intake);
      if (!intake) { say(`${todo.length} not filed: ${NO_INTAKE}`); return; }
      const ih = await d.handle(intake);
      if (!ih) { say(`${todo.length} not filed: the runtime of the intake project ${intake.name} is not running`); return; }
      const sh = intake.projectId === project.projectId ? ih : await d.handle(project);
      const { tasks } = parseEnvelope<{ tasks?: FiledTask[] }>(await ih.exec(['minions', 'backlog', 'list', '--fields', 'id,status,labels,description', '--json']), 'backlog list');
      if (!Array.isArray(tasks)) throw new Error('backlog list: no tasks in the answer');
      for (const b of todo.slice(0, FLEET_WATCH_PER_PASS)) {
        try {
          const id = await fileBreach(project, sh, ih, intake, b, tasks);
          if (id) say(`${b.cause} filed as ${id} in ${intake.name}`);
        } catch (e) { say(`${b.cause} not filed: ${reasonOf(e)}`); }
      }
      w.pending = todo.slice(FLEET_WATCH_PER_PASS);
    },
  };
}
