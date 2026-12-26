// The fleet watch's evaluation (docs/design/multi-project.md part 7): which faults the hourly status collection shows,
// one per cause and project. Pure: the pass that files them is separate.
import { displayText } from '../core/control-chars.js';
import type { FleetFigures } from '../runtime/fleet.js';
import { scrub } from '../runtime/observation.js';
import type { StatusAllRow } from './status-all.js';

export type FleetCause = 'periodic-red' | 'integration-halted' | 'integration-blocked' | 'dispatcher-stale' | 'status-error'
  | 'repair-rate' | 'integration-retries' | 'holds' | 'regressions';

export interface FleetBreach {
  projectId: string; cause: FleetCause;
  /** Which occurrence it is; always part of `summary`. Absent for a live state. */
  stamp?: string;
  /** The first line of the filed task: the cause and its numbers, masked. */
  summary: string;
}

/** The design's defaults. `ratio`: the per-landed figure against the 30-day one. Rates are in hundredths. */
export const FLEET_THRESHOLDS = { landed: 5, repairRate: 50, repairRateRise: 20, ratio: 2, integrationRetries: 2, holds: 5, regressions: 1 } as const;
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
  const perLanded = (cause: FleetCause, now: number, before: number | undefined) =>
    add(cause, `${now} over ${recent.landed} landed since ${recent.since} (30 days: ${before ?? '?'} over ${base.landed} landed)`);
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
  }
  if ((recent.regressions ?? 0) >= T.regressions) perLanded('regressions', recent.regressions!, base.regressions);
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
