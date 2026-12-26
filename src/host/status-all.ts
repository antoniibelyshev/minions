// `minions status` outside a repository (docs/design/autonomy.md Decision 19, host view): the task outcome aggregates, spend and queue
// of every project registered on this machine, one row each.
//
// Architecture decisions:
// - Each project is asked through its own runtime (`minions status --json` via the publisher's runtimeHandle, through
//   the host shim), never by opening its database: the runtime owns its DB and its schema version.
// - Projects are asked in parallel (at most STATUS_ALL_CONCURRENCY at a time), each with a short timeout
//   (STATUS_ALL_TIMEOUT_MS), so hung runtimes cost about one timeout, not one each; a runtime that is not running is
//   reported, never started, and a bad or late answer becomes `reachable: false` with a short error (exit 0).
// - The hourly fleet collection asks a late project whose session runs once more, with STATUS_ALL_RETRY_TIMEOUT_MS: the
//   host service runs at background priority, where a busy team's status can take longer than the first limit.
// - project.json is loaded once per project (in projects()) and reused for the status call.
// - Only the parts the view needs are kept: `outcomes` as the runtime returned it, `spend` reduced to billing, today
//   and total (per-task and coordinator details stay in the project's own `minions status`).
import { basename } from 'node:path';
import { z } from 'zod';
import type { RunResult } from '../core/exec.js';
import { MinionsError } from '../core/errors.js';
import { displayText } from '../core/control-chars.js';
import type { TaskStatus } from '../backlog/types.js';
import { FleetFactsSchema, type FleetFacts } from '../runtime/fleet.js';
import { QUEUED_STATUSES } from '../runtime/goals.js';
import type { IntegrationStatus } from '../runtime/integration-status.js';
import { scrub } from '../runtime/observation.js';
import { OUTCOMES, outcomeLine, type Outcome, type OutcomesStatus } from '../runtime/outcomes.js';
import type { SpendFigures } from '../runtime/spend.js';
import { loadProjectJson, type ProjectJson } from './project.js';
import { runtimeHandle } from './publisher.js';
import { loadRegistry } from './registry.js';
import { HostRuntime, runtimeOf, type RunState } from './runtime.js';
import { parseEnvelope } from './transfer.js';

export interface StatusAllProject {
  /** `unknown` when project.json cannot be read (the registry does not record the runtime). */
  projectId: string; name: string; repoPath: string; runtime: 'docker' | 'host' | 'unknown'; error?: string;
  /** The loaded project.json (real ops), reused by status() so it is read once per project. */
  project?: ProjectJson;
  /** The registry's mark; `asleep` never for a Docker project. */
  sleep?: 'awake' | 'falling asleep' | 'asleep';
}

/** Per-project answer limit and parallelism. */
export const STATUS_ALL_TIMEOUT_MS = 15_000;
export const STATUS_ALL_CONCURRENCY = 8;
/** The second try's limit (fleet collection only). Both tries together stay below the service's minute tick. */
export const STATUS_ALL_RETRY_TIMEOUT_MS = 30_000;

export interface StatusAllOps {
  projects(): Promise<StatusAllProject[]>;
  /** The runtime's `minions status --json` run, killed after timeoutMs, or null when the runtime is not running. */
  status(p: StatusAllProject, timeoutMs: number): Promise<RunResult | null>;
  /** The coordinator's session. */
  runState?(p: StatusAllProject): Promise<RunState>;
}

export interface StatusAllSpend { billing?: string; today: Pick<SpendFigures, 'tokens' | 'estimatedUsd'>; total: Pick<SpendFigures, 'tokens' | 'estimatedUsd'> }

export interface StatusAllRow {
  projectId: string; name: string; repoPath: string; runtime: 'docker' | 'host' | 'unknown'; reachable: boolean;
  outcomes: OutcomesStatus | null;
  /** The project's facts for the fleet snapshot, when its status had well-formed ones. */
  fleet?: FleetFacts;
  spend: StatusAllSpend | null;
  /** Queued tasks (the runtime's queue counts of the QUEUED_STATUSES: ready through merging) and active leases, when the status had them. */
  queue?: number;
  activeWorkers?: number;
  /** The integration base and what holds landings up, when local integration is or was used. */
  base?: string;
  /** What the fleet watch (fleet-watch.ts) reads; absent when the runtime does not report it. */
  periodic?: z.infer<typeof PeriodicSchema>;
  dispatcher?: z.infer<typeof DispatcherSchema>;
  /** Only when the queue is halted, or a stale lock blocks work that may run. */
  integration?: { halted?: z.infer<typeof HaltSchema>; blocked?: string };
  sleep?: StatusAllProject['sleep'];
  /** Whether the coordinator's session runs; absent when unknown or not asked. */
  running?: boolean;
  /** Why the check of the coordinator's session could not run: whether the team runs is then unknown. */
  unchecked?: string;
  error?: string;
}

export interface StatusAllReport {
  projects: StatusAllRow[];
  totals: { projects: number; reachable: number; landed: number; cancelled: number; blocked: number; tokensToday: number; tokensTotal: number };
}

const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
/** Masked whole, then cut: a cut must not split a token from the prefix its pattern needs. */
const shortError = (s: string) => scrub(displayText(s)).replace(/\s+/g, ' ').trim().slice(0, 200);
const PeriodicSchema = z.object({ at: z.string().datetime(), outcome: z.string().max(40) });
const DispatcherSchema = z.enum(['live', 'stale', 'none']);
const HaltSchema = z.object({ at: z.string(), reason: z.string() });

function figures(f: unknown): Pick<SpendFigures, 'tokens' | 'estimatedUsd'> {
  const o = (f ?? {}) as Partial<SpendFigures>;
  return { tokens: num(o.tokens), ...(typeof o.estimatedUsd === 'number' ? { estimatedUsd: o.estimatedUsd } : {}) };
}

/** The integration's halt, or what a stale lock blocks while starts are allowed and no drain runs. */
function integrationFault(s: Record<string, unknown>): StatusAllRow['integration'] {
  const it = s.integration as Partial<IntegrationStatus> | null | undefined;
  if (it?.halted) { const halted = HaltSchema.safeParse(it.halted).data; return halted && { halted }; }
  const waiting = (it?.current ? 1 : 0) + (Array.isArray(it?.queue) ? it.queue.length : 0);
  if (it?.lock?.state !== 'stale' || !waiting || (s.paused as { starts?: unknown } | undefined)?.starts !== false || s.draining) return undefined;
  return { blocked: `stale integration lock (pid ${it.lock.pid ?? '?'} since ${it.lock.at ?? '?'}), ${waiting} waiting` };
}

/** One row from the runtime's status run (null run: not running). */
export function statusRow(p: StatusAllProject, r: RunResult | null): StatusAllRow {
  const base = { projectId: p.projectId, name: p.name, repoPath: p.repoPath, runtime: p.runtime, ...(p.sleep ? { sleep: p.sleep } : {}) };
  const down = (error: string): StatusAllRow => ({ ...base, reachable: false, outcomes: null, spend: null, error: shortError(error) });
  if (p.error) return down(p.error);
  if (!r) return down('not running (the host runtime has not been started)');
  let s: Record<string, unknown>;
  try {
    const d = parseEnvelope<unknown>(r, 'status');
    if (!d || typeof d !== 'object') throw new Error('status: unexpected output from the runtime');
    s = d as Record<string, unknown>;
  } catch (e) { return down(e instanceof Error ? e.message : String(e)); }
  const out = s.outcomes as OutcomesStatus | undefined;
  const outcomes = out && typeof out === 'object' && out.sinceRetro && typeof out.sinceRetro === 'object' ? out : null;
  const fleet = FleetFactsSchema.safeParse(s.fleet).data;
  const sp = s.spend as { billing?: unknown; today?: unknown; total?: unknown } | undefined;
  const spend = sp && typeof sp === 'object'
    ? { ...(typeof sp.billing === 'string' ? { billing: sp.billing } : {}), today: figures(sp.today), total: figures(sp.total) } : null;
  const queue = s.queue && typeof s.queue === 'object' ? Object.entries(s.queue as Record<string, unknown>)
    .filter(([k]) => QUEUED_STATUSES.has(k as TaskStatus)).reduce<number>((a, [, v]) => a + num(v), 0) : undefined;
  const activeWorkers = Array.isArray(s.activeLeases) ? s.activeLeases.length : undefined;
  const it = s.integration as Partial<IntegrationStatus> | undefined;
  const held = it?.halted ? ' (halted)' : it?.problems?.length ? ` (${it.problems.map((x) => x.name).join(', ')})` : '';
  const periodic = PeriodicSchema.safeParse(s.periodic).data;
  const dispatcher = DispatcherSchema.safeParse(s.dispatcher).data;
  const integration = integrationFault(s);
  return { ...base, ...(it ? { base: `${it.base?.slice(0, 12) ?? '-'}${held}` } : {}), reachable: true, outcomes, ...(fleet ? { fleet } : {}), spend, ...(queue !== undefined ? { queue } : {}), ...(activeWorkers !== undefined ? { activeWorkers } : {}),
    ...(periodic ? { periodic } : {}), ...(dispatcher ? { dispatcher } : {}), ...(integration ? { integration } : {}) };
}

class LateAnswer extends Error {
  constructor(timeoutMs: number) { super(`no answer within ${Math.round(timeoutMs / 100) / 10} s (timed out)`); }
}

/** ops.status(p), rejected with LateAnswer when it does not answer within timeoutMs. */
async function statusWithin(ops: StatusAllOps, p: StatusAllProject, timeoutMs: number): Promise<RunResult | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LateAnswer(timeoutMs)), timeoutMs);
  });
  try {
    const r = await Promise.race([ops.status(p, timeoutMs), late]);
    if (r?.timedOut) throw new LateAnswer(timeoutMs); // the run's own limit fired first
    return r;
  } finally { clearTimeout(timer); }
}

/**
 * Asks every registered project's runtime, in parallel (bounded), each within timeoutMs; rows keep the registry order.
 * With retryTimeoutMs, a project whose session runs is asked once more within it when its first answer is late.
 */
export async function collectStatusAll(
  ops: StatusAllOps = realStatusAllOps(),
  opts: { timeoutMs?: number; retryTimeoutMs?: number; concurrency?: number } = {},
): Promise<StatusAllReport> {
  const timeoutMs = opts.timeoutMs ?? STATUS_ALL_TIMEOUT_MS;
  const list = await ops.projects();
  const projects: StatusAllRow[] = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      const p = list[i]!;
      let r: RunResult | null = null;
      let error: string | undefined;
      let unchecked: string | undefined;
      let running: boolean | undefined;
      if (!p.error) {
        const state = ops.runState?.(p).catch(() => null);
        const ask = async (limit: number): Promise<boolean> => {
          error = undefined;
          try { r = await statusWithin(ops, p, limit); } catch (e) { error = e instanceof Error ? e.message : String(e); return e instanceof LateAnswer; }
          return false;
        };
        const late = await ask(timeoutMs);
        const s = await state;
        if (late && opts.retryTimeoutMs && s?.state === 'running') await ask(opts.retryTimeoutMs);
        if (s?.state === 'unknown') unchecked = s.reason;
        else if (s) running = s.state === 'running';
        if (!r) error ??= unchecked;
      }
      const row = { ...statusRow(error ? { ...p, error } : p, r), ...(running !== undefined ? { running } : {}) };
      projects[i] = row.reachable && unchecked ? { ...row, unchecked } : row;
    }
  };
  const n = Math.max(1, Math.min(opts.concurrency ?? STATUS_ALL_CONCURRENCY, list.length));
  await Promise.all(Array.from({ length: n }, worker));
  const by = (o: Outcome) => projects.reduce((a, p) => a + num(p.outcomes?.sinceRetro.byOutcome?.[o]), 0);
  const [landed, cancelled, blocked] = OUTCOMES.map(by) as [number, number, number];
  return {
    projects,
    totals: {
      projects: projects.length, reachable: projects.filter((p) => p.reachable).length, landed, cancelled, blocked,
      tokensToday: projects.reduce((a, p) => a + (p.spend?.today.tokens ?? 0), 0),
      tokensTotal: projects.reduce((a, p) => a + (p.spend?.total.tokens ?? 0), 0),
    },
  };
}

const PROJECT_JSON_HINT = 're-run `minions init` in the repository, or remove its entry from the registry';

/** The row error for a registry entry whose project.json could not be loaded: missing and corrupt are told apart. */
export function projectJsonError(e: unknown): string {
  return e instanceof MinionsError && e.code === 'NOT_FOUND'
    ? `project.json missing; ${PROJECT_JSON_HINT}`
    : `project.json unreadable (not valid JSON or invalid fields); ${PROJECT_JSON_HINT}`;
}

/** The registry's projects (name: basename of the repository) and their runtimes' status runs. */
export function realStatusAllOps(): StatusAllOps {
  return {
    async projects() {
      const out: StatusAllProject[] = [];
      for (const [id, e] of Object.entries((await loadRegistry()).projects)) {
        let pj: ProjectJson;
        try { pj = await loadProjectJson(id); } catch (err) {
          out.push({ projectId: id, name: basename(e.repoPath), repoPath: e.repoPath, runtime: 'unknown', error: projectJsonError(err) });
          continue;
        }
        const docker = runtimeOf(pj) !== 'host'; // set up for Docker: listed, never asked (host-only-runtime.md H3)
        const sleep = e.sleeping ? 'falling asleep' : e.autostart ? 'awake' : docker ? undefined : 'asleep';
        out.push({ projectId: id, name: basename(pj.repoPath), repoPath: pj.repoPath, runtime: docker ? 'docker' : 'host', project: pj, ...(sleep ? { sleep } : {}), ...(docker ? { error: DOCKER_MIGRATE } : {}) });
      }
      return out;
    },
    async status(p, timeoutMs) {
      const h = await runtimeHandle(p.project ?? await loadProjectJson(p.projectId), { timeoutMs });
      return h ? h.exec(['minions', 'status', '--json']) : null;
    },
    runState: async (p) => new HostRuntime(p.project ?? await loadProjectJson(p.projectId)).runState(),
  };
}

const tok = (n: number) => (n >= 1e5 ? `${Math.round(n / 1e5) / 10}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

/** The row error of a project set up for Docker. */
export const DOCKER_MIGRATE = 'was set up for Docker, which this minions version no longer supports';

/** The runtime column: a Docker project shows `docker (migrate)`. */
const runtimeLabel = (r: StatusAllRow['runtime']) => (r === 'docker' ? 'docker (migrate)' : r);

export function humanStatusAll(r: StatusAllReport): string {
  if (!r.projects.length) return 'No projects registered on this machine (`minions init` in a repository registers one).';
  const lines = r.projects.map((p) => {
    const head = `${displayText(p.name)} (${runtimeLabel(p.runtime)})${p.sleep ? `: ${p.sleep}` : ''}`;
    if (!p.reachable) return `${head}: ${p.error ?? 'not running'}`;
    const parts = [
      ...(p.unchecked ? [p.unchecked] : []),
      `outcomes since the last retrospective: ${(p.outcomes && outcomeLine(p.outcomes.sinceRetro)) ?? 'none'}`,
      ...(p.spend ? [`tokens today ${tok(p.spend.today.tokens)}, total ${tok(p.spend.total.tokens)}`] : []),
      ...(p.queue !== undefined ? [`queue ${p.queue}`] : []),
      ...(p.activeWorkers !== undefined ? [`${p.activeWorkers} active worker${p.activeWorkers === 1 ? '' : 's'}`] : []),
      ...(p.base ? [`base ${displayText(p.base)}`] : []),
    ];
    return `${head}: ${parts.join('; ')}`;
  });
  const t = r.totals;
  lines.push(`total: ${t.projects} project${t.projects === 1 ? '' : 's'} (${t.reachable} reachable), ${t.landed} landed, ${t.cancelled} cancelled, ${t.blocked} blocked, tokens today ${tok(t.tokensToday)}`);
  return lines.join('\n');
}
