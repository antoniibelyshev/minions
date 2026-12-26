// The host service's cross-project passes (docs/design/multi-project.md part 6).
//
// - `fleet-outcomes`: about once an hour, asks every registered project for its status (status-all.ts: bounded
//   timeouts, a runtime that is not running is never started) and writes the redacted snapshot into each running
//   project's runtime config dir, which agents cannot write. The file's own `writtenAt` is the clock, so a service
//   restart does not collect again; projects due in the same hour share one collection.
//   The collection stays in memory for the `fleet-watch` pass (fleet-watch.ts).
// - `file-tasks`: files a project's `file-task` requests into the target project's backlog through that runtime's CLI.
//   A request is always closed: applied with the task id, or rejected with the reason (never left waiting). The
//   request's key makes one task, so a request recorded again after a lost answer finds the task already filed.
//   The `intake:` prefix of the target key makes the target's intake pause apply whatever the provenance.
import { join } from 'node:path';
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { writeJson } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { projectPaths } from '../core/paths.js';
import { INTAKE_KEY_PREFIX } from '../backlog/intake.js';
import { isChangeRequestId, type ChangeRequestView } from '../runtime/change-requests.js';
import { filedDescription, parseFileTask, SAME_PROJECT, scrubFileTask } from '../runtime/file-task.js';
import { FLEET_FILE, FLEET_PROJECT_MAX_BYTES, fleetText, readFleet, type FleetProject, type FleetSnapshot } from '../runtime/fleet.js';
import { scrub } from '../runtime/observation.js';
import { loadProjectJson } from './project.js';
import { markIn, realOps, runtimeHandle, type ProjectPass, type PublisherProject, type RuntimeHandle } from './publisher.js';
import { HostRuntime, runtimeOf, type RunState } from './runtime.js';
import { collectStatusAll, STATUS_ALL_RETRY_TIMEOUT_MS, STATUS_ALL_TIMEOUT_MS, type StatusAllReport, type StatusAllRow } from './status-all.js';
import { readRuntime } from './tick-reads.js';
import { parseEnvelope } from './transfer.js';

export const FLEET_REFRESH_MS = 3600_000;
/** Requests filed per project and pass, so a slow target cannot hold the service for long. */
export const FILE_TASKS_PER_PASS = 5;

/** The project's coordinator session. */
async function projectState(p: PublisherProject): Promise<RunState> {
  const project = p.project ?? await loadProjectJson(p.projectId);
  return runtimeOf(project) === 'host' ? new HostRuntime(project).runState().catch((): RunState => ({ state: 'stopped' })) : { state: 'stopped' };
}

// ---------------------------------------------------------------- the snapshot

export interface FleetDeps { collect(): Promise<StatusAllReport>; running(p: PublisherProject): Promise<boolean>; now(): Date }

/** The last collection and the one before it; absent until this process has collected once. */
export interface FleetCollection { current?: { rows: StatusAllRow[]; previous: StatusAllRow[] } }

/** One project of the snapshot: masked, at most FLEET_PROJECT_MAX_BYTES (experiments dropped from the end). */
export function fleetProject(row: StatusAllRow): FleetProject {
  const f = row.fleet;
  const p: FleetProject = {
    projectId: row.projectId, name: scrub(displayText(row.name)).slice(0, 200), reachable: row.reachable,
    sinceReview: f?.sinceReview ?? null, last30Days: f?.last30Days ?? null,
    experiments: (f?.experiments ?? []).map((e) => ({ ...e, title: fleetText(displayText(e.title)) })),
    controlExperiments: (f?.controlExperiments ?? []).map((e) => ({ ...e, id: fleetText(displayText(e.id)), threshold: fleetText(displayText(e.threshold)) })),
    ...(row.error ? { error: scrub(row.error).slice(0, 200) } : {}),
  };
  const over = () => Buffer.byteLength(JSON.stringify(p, null, 2)) > FLEET_PROJECT_MAX_BYTES;
  for (const list of [p.experiments, p.controlExperiments]) while (over() && list.length) list.pop();
  return p;
}

export function fleetPass(deps: Partial<FleetDeps> = {}, shared: FleetCollection = {}): ProjectPass {
  const d: FleetDeps = { collect: () => collectStatusAll(undefined, { retryTimeoutMs: STATUS_ALL_RETRY_TIMEOUT_MS }), running: async (p) => (await projectState(p)).state === 'running', now: () => new Date(), ...deps };
  let last: FleetSnapshot | null = null;
  const fresh = (s: FleetSnapshot | null): s is FleetSnapshot => {
    const age = s ? d.now().getTime() - Date.parse(s.writtenAt) : -1;
    return age >= 0 && age < FLEET_REFRESH_MS;
  };
  return {
    name: 'fleet-outcomes',
    async run(project) {
      const dir = projectPaths(project.projectId).runtimeDir;
      if (fresh(readFleet(join(dir, 'config.json'))) || !(await d.running(project))) return;
      if (!fresh(last)) {
        const writtenAt = d.now().toISOString();
        const { projects: rows } = await d.collect();
        shared.current = { rows, previous: shared.current?.rows ?? [] };
        last = { version: 1, writtenAt, projects: rows.map(fleetProject) };
      }
      await writeJson(join(dir, FLEET_FILE), last);
    },
  };
}

// ---------------------------------------------------------------- file-task requests

type Exec = Pick<RuntimeHandle, 'exec'>;
export interface FileTaskDeps {
  projects(): Promise<PublisherProject[]>;
  handle(p: PublisherProject): Promise<Exec | null>;
  runState(p: PublisherProject): Promise<RunState>;
}

/** The registered project a request names, by projectId or else by its unique name. */
function targetOf(projects: PublisherProject[], source: PublisherProject, wanted: string): PublisherProject {
  const byId = projects.find((p) => p.projectId === wanted);
  const hits = byId ? [byId] : projects.filter((p) => p.name === wanted);
  if (!hits.length) throw new MinionsError('NOT_FOUND', `unknown project "${displayText(wanted)}"`);
  if (hits.length > 1) throw new MinionsError('CONFLICT', `${hits.length} registered projects are named "${displayText(wanted)}": use the projectId`);
  if (hits[0]!.projectId === source.projectId) throw new MinionsError('PRECONDITION', SAME_PROJECT);
  return hits[0]!;
}

/** Files one request into its target's backlog; throws with the reason to reject it. */
async function fileTask(d: FileTaskDeps, projects: PublisherProject[], source: PublisherProject, r: ChangeRequestView): Promise<string> {
  const t = scrubFileTask(parseFileTask(r.payload));
  const target = targetOf(projects, source, t.project);
  const s = await d.runState(target);
  if (s.state === 'unknown') throw new MinionsError('PRECONDITION', `cannot tell whether ${target.name} is running: ${s.reason}`);
  const h = s.state === 'running' ? await d.handle(target) : null;
  if (!h) throw new MinionsError('PRECONDITION', `the runtime of ${target.name} is not running`);
  const label = displayText(source.name).replace(/[,\s]+/g, '-');
  // `--opt=value`: a text that starts with a dash is never read as an option.
  const created = parseEnvelope<{ task?: { id?: string } }>(await h.exec(['minions', 'backlog', 'create',
    `--key=${INTAKE_KEY_PREFIX}file-task:${source.projectId.slice(0, 8)}:${t.key}`, `--title=${t.title}`,
    ...[...t.labels, `source:${label}`].map((l) => `--label=${l}`), ...t.acceptanceCriteria.map((a) => `--ac=${a}`),
    '--status', 'ready', '--provenance', t.provenance, '--description-file', '-', '--json'], filedDescription(source, r.id, t.description)), 'backlog create');
  if (typeof created.task?.id !== 'string') throw new MinionsError('INTERNAL', 'backlog create: no task id in the answer');
  return `filed as ${created.task.id} in ${target.name}`;
}

export function fileTasksPass(deps: Partial<FileTaskDeps> = {}): ProjectPass {
  const d: FileTaskDeps = {
    projects: () => realOps().projects(), runState: projectState,
    handle: async (p) => runtimeHandle(p.project ?? await loadProjectJson(p.projectId), { timeoutMs: STATUS_ALL_TIMEOUT_MS }), ...deps,
  };
  return {
    name: 'file-tasks',
    async run(project, ctx) {
      const sh = await d.handle(project);
      if (!sh) return;
      const list = parseEnvelope<{ requests?: ChangeRequestView[] }>(await readRuntime(ctx.reads, project, 'requests', sh.exec), 'settings requests').requests;
      const open = (Array.isArray(list) ? list : []).filter((r) => r?.kind === 'file-task' && r.status === 'proposed' && isChangeRequestId(r.id));
      if (!open.length) return;
      const projects = await d.projects();
      for (const r of open.slice(0, FILE_TASKS_PER_PASS)) {
        let status: 'applied' | 'rejected' = 'applied';
        let detail: string;
        try { detail = await fileTask(d, projects, project, r); } catch (e) {
          status = 'rejected';
          detail = `not filed: ${redact((e as Error)?.message ?? String(e)).slice(0, 600)}`;
        }
        ctx.log(`host service: ${project.name}: file-task ${r.id} ${detail}`);
        // A mark that fails leaves the request open: the next pass files it again under the same key (the same task).
        await markIn(sh, r.id, status, detail);
      }
    },
  };
}
