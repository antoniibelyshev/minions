// The job spec of a `job` task (docs/design/autonomy.md Decision 18.1): a command the runtime runs detached, not a
// model. It lives in the task's minions meta block (next to `workflow`), so it is reviewable and travels with the
// backlog. The schema sits with the backlog (not the runtime) because the backlog reads and writes it; the runtime's
// job machine (src/runtime/jobs.ts) imports it.
import { z } from 'zod';
import { MinionsError } from '../core/errors.js';

/** Label every job task carries (added on create): job tasks never go to a worker. */
export const JOB_LABEL = 'job';
export const JOB_COMMAND_MAX = 4096;
export const JOB_MIN_MINUTES = 5;
export const JOB_MAX_MINUTES = 2880;

const relativePath = z.string().min(1).max(512).refine(
  (p) => !p.startsWith('/') && !p.includes('\0') && !p.split(/[\\/]/).some((s) => s === '..'),
  'resultFile must be a relative path inside the job directory (no "..", not absolute)',
);

export const JobSpecSchema = z.object({
  /** One shell line, run as `sh -c` in the job's detached worktree. */
  command: z.string().min(1).max(JOB_COMMAND_MAX).refine((c) => !c.includes('\0'), 'command must not contain NUL'),
  /** `base` (the base head when it starts) or `task:<id>` (that task's branch head); resolved to a SHA at start. */
  ref: z.string().regex(/^(base|task:[a-z0-9][a-z0-9._-]{0,63})$/, 'ref must be "base" or "task:<id>"'),
  /** Wall-time limit in minutes; required (hours are an explicit choice). */
  wallMinutes: z.number().int().min(JOB_MIN_MINUTES).max(JOB_MAX_MINUTES),
  /** Needs an idle machine: starts only when no worker, verification or integration runs, and blocks new starts. */
  exclusive: z.boolean().default(false),
  /** A path relative to the job's cwd the command may write (at most 64 KB) as the job's result. */
  resultFile: relativePath.optional(),
  /** May a `lost` job (shim gone without an exit record) run again from the start once (default true). */
  restartable: z.boolean().default(true),
}).strict();

export type JobSpec = z.output<typeof JobSpecSchema>;

/** Validates a job spec (a parsed object or its JSON text); PRECONDITION naming every problem. */
export function parseJobSpec(raw: unknown): JobSpec {
  let v = raw;
  if (typeof raw === 'string') {
    try { v = JSON.parse(raw); } catch (e) { throw new MinionsError('PRECONDITION', `The job spec is not valid JSON: ${(e as Error).message}`); }
  }
  const r = JobSpecSchema.safeParse(v);
  if (!r.success) {
    const problems = r.error.issues.map((i) => `${i.path.join('.') || '(spec)'}: ${i.message}`).join('; ');
    throw new MinionsError('PRECONDITION', `Invalid job spec: ${problems}`,
      `A job spec is {"command": "<one shell line>", "ref": "base"|"task:<id>", "wallMinutes": ${JOB_MIN_MINUTES}-${JOB_MAX_MINUTES}, "exclusive"?: bool, "resultFile"?: "<relative path>", "restartable"?: bool}.`);
  }
  return r.data;
}

/** The spec of a meta block value, or null when it is not a valid spec. */
export function jobSpecOf(raw: unknown): JobSpec | null {
  const r = JobSpecSchema.safeParse(raw);
  return r.success ? r.data : null;
}
