// The fleet outcomes snapshot (docs/design/multi-project.md part 6): what the weekly review reads about the other
// projects on this device. Each runtime reports its own facts in `minions status --json` (`fleet`); the host service
// (src/host/fleet-pass.ts) collects them and writes `fleet-outcomes.json` next to the effective config, where workers
// can only read it; `minions backlog goals --json` shows it as `fleet`.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Task, TaskStatus } from '../backlog/types.js';
import { TASK_ID_PATTERN } from './change-requests.js';
import type { RuntimeDb } from './db.js';
import { listExperiments } from './experiments.js';
import { QUEUED_STATUSES, readGoalsState } from './goals.js';
import { scrub } from './observation.js';
import { outcomeAggregate, type OutcomeAggregate } from './outcomes.js';

export const FLEET_FILE = 'fleet-outcomes.json';
export const FLEET_PROJECT_MAX_BYTES = 8 * 1024;
const RECENT_DAYS = 30;
const EXPERIMENTS_MAX = 10;
const EXPERIMENT_TEXT_MAX = 120;

const count = z.number().finite().nonnegative();
const FiguresSchema = z.object({
  since: z.string().datetime(), landed: count, medianTokens: count, medianWallMs: count, repairRate: count, holds: count, integrationRetries: count,
  /** Only when the outcome records count them. */
  regressions: count.optional(),
});
export type FleetFigures = z.infer<typeof FiguresSchema>;

/** One project's own facts, as its runtime reports them. */
export const FleetFactsSchema = z.object({
  sinceReview: FiguresSchema, last30Days: FiguresSchema,
  /** `experiment` tasks in flight. */
  experiments: z.array(z.object({ id: z.string().regex(TASK_ID_PATTERN), title: z.string(), status: z.string().max(40) })).max(EXPERIMENTS_MAX),
  /** Unfinished control experiments (experiments.ts): `landed` of the `n` tasks it is measured over. */
  controlExperiments: z.array(z.object({
    id: z.string(), taskId: z.string().regex(TASK_ID_PATTERN).nullable(), metric: z.string().max(40), threshold: z.string(), landed: count, n: count,
  })).max(EXPERIMENTS_MAX),
});
export type FleetFacts = z.infer<typeof FleetFactsSchema>;

const FleetProjectSchema = z.object({
  projectId: z.string(), name: z.string(), reachable: z.boolean(),
  sinceReview: FiguresSchema.nullable(), last30Days: FiguresSchema.nullable(), experiments: FleetFactsSchema.shape.experiments,
  controlExperiments: FleetFactsSchema.shape.controlExperiments,
  error: z.string().optional(),
});
export type FleetProject = z.infer<typeof FleetProjectSchema>;
const FleetSnapshotSchema = z.object({ version: z.literal(1), writtenAt: z.string().datetime(), projects: z.array(FleetProjectSchema) });
export type FleetSnapshot = z.infer<typeof FleetSnapshotSchema>;

function figures(a: OutcomeAggregate & { regressions?: unknown }): FleetFigures {
  return {
    since: a.since, landed: a.byOutcome.landed, medianTokens: a.tokens.median, medianWallMs: a.wallMs.median, repairRate: a.repairRate,
    holds: a.holds, integrationRetries: a.integrationRetries, ...(typeof a.regressions === 'number' ? { regressions: a.regressions } : {}),
  };
}

const isRunning = (s: TaskStatus) => s !== 'ready' && QUEUED_STATUSES.has(s);
/** Masked whole, then cut: a cut must not split a token from the prefix its pattern needs. */
export const fleetText = (text: string): string => scrub(text).replace(/\s+/g, ' ').trim().slice(0, EXPERIMENT_TEXT_MAX);

/** This project's facts: outcomes since the last review and over 30 days, the unfinished control experiments and the `experiment` tasks past `ready` (at most 10 in all). */
export function fleetFacts(db: RuntimeDb, state: string, tasks: readonly Task[] | null, now: Date): FleetFacts {
  const control = listExperiments(db).filter((e) => !e.finishedAt).slice(0, EXPERIMENTS_MAX);
  return {
    sinceReview: figures(outcomeAggregate(db, readGoalsState(state).review?.at ?? new Date(0).toISOString())),
    last30Days: figures(outcomeAggregate(db, new Date(now.getTime() - RECENT_DAYS * 24 * 3600_000).toISOString())),
    experiments: (tasks ?? []).filter((t) => t.labels.includes('experiment') && isRunning(t.status)).slice(0, EXPERIMENTS_MAX - control.length)
      .map((t) => ({ id: t.id, title: fleetText(t.title), status: t.status })),
    controlExperiments: control.map((e) => ({
      id: fleetText(e.id), taskId: e.taskId && TASK_ID_PATTERN.test(e.taskId) ? e.taskId : null, metric: e.metric, threshold: fleetText(e.threshold), landed: e.landed, n: e.n,
    })),
  };
}

/** The host-written snapshot next to the effective config; null when it is absent or malformed. */
export function readFleet(configJson: string): FleetSnapshot | null {
  try { return FleetSnapshotSchema.parse(JSON.parse(readFileSync(join(dirname(configJson), FLEET_FILE), 'utf8'))); } catch { return null; }
}
