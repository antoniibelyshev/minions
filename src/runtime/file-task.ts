// `minions settings requests file-task` (docs/design/multi-project.md part 6): the coordinator records a task for
// another project's backlog as a `file-task` change request; the host service files it (src/host/fleet-pass.ts).
//
// - The text is masked like an observation bundle before it is stored, and again on the host, which validates the row
//   with the same schema: the row is runtime-written.
// - `report-to: <projectId>` on the first line of the filed description names where the result goes: `settings requests
//   observe --task <id>` in the target runtime reads it (reportToOf) and the host files that observation there.
import { z } from 'zod';
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { newChangeRequestId, requestView, type ChangeRequestView } from './change-requests.js';
import type { RuntimeDb } from './db.js';
import { scrub } from './observation.js';

export const FILE_TASK_DESCRIPTION_MAX_BYTES = 16 * 1024;
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}]*$/u, 'must be one line without control characters');

export const FileTaskSchema = z.object({
  /** The target: a projectId, or the name of a registered project. */
  project: line(200),
  title: line(120),
  description: z.string().trim().min(1, 'is required (on stdin)').refine((s) => Buffer.byteLength(s, 'utf8') <= FILE_TASK_DESCRIPTION_MAX_BYTES, 'must be at most 16 KB'),
  /** `minions:` labels carry the target owner's decisions (`minions:authorized` starts a held task): never from outside. */
  labels: z.array(line(60).regex(/^[^,]*$/, 'must not contain a comma').regex(/^(?!minions:)/i, 'must not start with "minions:"')).max(10),
  acceptanceCriteria: z.array(line(1000)).max(20),
  /** One task per key and source project in the target's backlog. */
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,99}$/, 'must be 1-100 letters, digits or : . _ -'),
  provenance: z.enum(['external-requirement', 'user-decision', 'agent-hypothesis', 'observed-result']).default('agent-hypothesis'),
}).strict();
export type FileTask = z.infer<typeof FileTaskSchema>;

export const SAME_PROJECT = 'the target is this project: create the task with `minions backlog create`';

/** The validated task, or a PRECONDITION error naming each bad field. */
export function parseFileTask(input: unknown): FileTask {
  const r = FileTaskSchema.safeParse(input);
  if (r.success) return r.data;
  throw new MinionsError('PRECONDITION', `invalid task: ${r.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'request'}: ${i.message}`).join('; ')}`);
}

/** The task with every free text masked. */
export const scrubFileTask = (t: FileTask): FileTask => ({
  ...t, title: scrub(t.title), description: scrub(t.description), labels: t.labels.map((l) => scrub(l)), acceptanceCriteria: t.acceptanceCriteria.map((a) => scrub(a)),
});

/**
 * Validates, masks and records the request; validated again once masked, since a mask can lengthen a text.
 * File-task requests are independent: a newer one never replaces another.
 */
export function recordFileTask(db: RuntimeDb, ownProjectId: string, input: unknown): ChangeRequestView {
  const t = parseFileTask(scrubFileTask(parseFileTask(input)));
  if (t.project === ownProjectId) throw new MinionsError('PRECONDITION', `Refused: ${SAME_PROJECT}.`);
  return requestView(db.addChangeRequest({ id: newChangeRequestId(), kind: 'file-task', payload: { ...t }, reason: t.title }).row);
}

export const formatFileTask = (v: ChangeRequestView): string =>
  `File-task request ${v.id} recorded for ${displayText(String(v.payload.project))}; the host service files it within about a minute. The outcome (the task id, or why it was rejected): \`minions settings requests --all\`.`;

const REPORT_TO = /^report-to: ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\s*$/m;
/** The filed description: where the result goes, who asked, then the text. */
export const filedDescription = (source: { projectId: string; name: string }, requestId: string, description: string): string =>
  `report-to: ${source.projectId}\nFiled by the project ${displayText(source.name)} (request ${requestId}).\n\n${description}`;
/** The project a task's result is reported to (its first `report-to:` line), or null. */
export const reportToOf = (description: string | null | undefined): string | null => REPORT_TO.exec(description ?? '')?.[1] ?? null;
