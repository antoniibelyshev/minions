// `minions status --all` (docs/design/autonomy.md Decision 19, host view): the task outcome aggregates, spend and queue
// of every project registered on this machine, one row each.
//
// Architecture decisions:
// - Each project is asked through its own runtime (`minions status --json` via the publisher's runtimeHandle, Docker
//   or host), never by opening its database: the runtime owns its DB and its schema version.
// - One project after another, with the handle's exec timeout; a runtime that is not running is reported, never
//   started, and a bad answer becomes `reachable: false` with a short error (the command still exits 0).
// - Only the parts the view needs are kept: `outcomes` as the runtime returned it, `spend` reduced to billing, today
//   and total (per-task and coordinator details stay in the project's own `minions status`).
import { basename } from 'node:path';
import type { RunResult } from '../core/exec.js';
import { displayText } from '../core/control-chars.js';
import type { TaskStatus } from '../backlog/types.js';
import { QUEUED_STATUSES } from '../runtime/goals.js';
import { OUTCOMES, outcomeLine, type Outcome, type OutcomesStatus } from '../runtime/outcomes.js';
import type { SpendFigures } from '../runtime/spend.js';
import { loadProjectJson } from './project.js';
import { runtimeHandle } from './publisher.js';
import { loadRegistry } from './registry.js';
import { runtimeOf } from './runtime.js';
import { parseEnvelope } from './transfer.js';

export interface StatusAllProject { projectId: string; name: string; repoPath: string; runtime: 'docker' | 'host'; error?: string }

export interface StatusAllOps {
  projects(): Promise<StatusAllProject[]>;
  /** The runtime's `minions status --json` run, or null when the runtime is not running. */
  status(p: StatusAllProject): Promise<RunResult | null>;
}

export interface StatusAllSpend { billing?: string; today: Pick<SpendFigures, 'tokens' | 'estimatedUsd'>; total: Pick<SpendFigures, 'tokens' | 'estimatedUsd'> }

export interface StatusAllRow {
  projectId: string; name: string; repoPath: string; runtime: 'docker' | 'host'; reachable: boolean;
  outcomes: OutcomesStatus | null;
  spend: StatusAllSpend | null;
  /** Queued tasks (the runtime's queue counts of the QUEUED_STATUSES: ready through merging) and active leases, when the status had them. */
  queue?: number;
  activeWorkers?: number;
  error?: string;
}

export interface StatusAllReport {
  projects: StatusAllRow[];
  totals: { projects: number; reachable: number; landed: number; cancelled: number; blocked: number; tokensToday: number; tokensTotal: number };
}

const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const shortError = (s: string) => displayText(s.replace(/\s+/g, ' ').trim()).slice(0, 200);

function figures(f: unknown): Pick<SpendFigures, 'tokens' | 'estimatedUsd'> {
  const o = (f ?? {}) as Partial<SpendFigures>;
  return { tokens: num(o.tokens), ...(typeof o.estimatedUsd === 'number' ? { estimatedUsd: o.estimatedUsd } : {}) };
}

/** One row from the runtime's status run (null run: not running). */
export function statusRow(p: StatusAllProject, r: RunResult | null): StatusAllRow {
  const base = { projectId: p.projectId, name: p.name, repoPath: p.repoPath, runtime: p.runtime };
  const down = (error: string): StatusAllRow => ({ ...base, reachable: false, outcomes: null, spend: null, error: shortError(error) });
  if (p.error) return down(p.error);
  if (!r) return down(p.runtime === 'host' ? 'not running (the host runtime has not been started)' : 'not running (the project container is not running)');
  let s: Record<string, unknown>;
  try {
    const d = parseEnvelope<unknown>(r.stdout, 'status');
    if (!d || typeof d !== 'object') throw new Error('status: unexpected output from the runtime');
    s = d as Record<string, unknown>;
  } catch (e) { return down(e instanceof Error ? e.message : String(e)); }
  const out = s.outcomes as OutcomesStatus | undefined;
  const outcomes = out && typeof out === 'object' && out.sinceRetro && typeof out.sinceRetro === 'object' ? out : null;
  const sp = s.spend as { billing?: unknown; today?: unknown; total?: unknown } | undefined;
  const spend = sp && typeof sp === 'object'
    ? { ...(typeof sp.billing === 'string' ? { billing: sp.billing } : {}), today: figures(sp.today), total: figures(sp.total) } : null;
  const queue = s.queue && typeof s.queue === 'object' ? Object.entries(s.queue as Record<string, unknown>)
    .filter(([k]) => QUEUED_STATUSES.has(k as TaskStatus)).reduce<number>((a, [, v]) => a + num(v), 0) : undefined;
  const activeWorkers = Array.isArray(s.activeLeases) ? s.activeLeases.length : undefined;
  return { ...base, reachable: true, outcomes, spend, ...(queue !== undefined ? { queue } : {}), ...(activeWorkers !== undefined ? { activeWorkers } : {}) };
}

/** Asks every registered project's runtime, one after another. */
export async function collectStatusAll(ops: StatusAllOps = realStatusAllOps()): Promise<StatusAllReport> {
  const projects: StatusAllRow[] = [];
  for (const p of await ops.projects()) {
    let r: RunResult | null = null;
    let error: string | undefined;
    if (!p.error) {
      try { r = await ops.status(p); } catch (e) { error = e instanceof Error ? e.message : String(e); }
    }
    projects.push(statusRow(error ? { ...p, error } : p, r));
  }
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

/** The registry's projects (name: basename of the repository) and their runtimes' status runs. */
export function realStatusAllOps(): StatusAllOps {
  return {
    async projects() {
      const out: StatusAllProject[] = [];
      for (const [id, e] of Object.entries((await loadRegistry()).projects)) {
        const pj = await loadProjectJson(id).catch(() => null);
        if (!pj) { out.push({ projectId: id, name: basename(e.repoPath), repoPath: e.repoPath, runtime: 'docker', error: 'project.json missing or unreadable' }); continue; }
        out.push({ projectId: id, name: basename(pj.repoPath), repoPath: pj.repoPath, runtime: runtimeOf(pj) === 'host' ? 'host' : 'docker' });
      }
      return out;
    },
    async status(p) {
      const h = await runtimeHandle(await loadProjectJson(p.projectId));
      return h ? h.exec(['minions', 'status', '--json']) : null;
    },
  };
}

const tok = (n: number) => (n >= 1e5 ? `${Math.round(n / 1e5) / 10}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

export function humanStatusAll(r: StatusAllReport): string {
  if (!r.projects.length) return 'No projects registered on this machine (`minions init` in a repository registers one).';
  const lines = r.projects.map((p) => {
    const head = `${displayText(p.name)} (${p.runtime})`;
    if (!p.reachable) return `${head}: ${p.error ?? 'not running'}`;
    const parts = [
      `outcomes since the last retrospective: ${(p.outcomes && outcomeLine(p.outcomes.sinceRetro)) ?? 'none'}`,
      ...(p.spend ? [`tokens today ${tok(p.spend.today.tokens)}, total ${tok(p.spend.total.tokens)}`] : []),
      ...(p.queue !== undefined ? [`queue ${p.queue}`] : []),
      ...(p.activeWorkers !== undefined ? [`${p.activeWorkers} active worker${p.activeWorkers === 1 ? '' : 's'}`] : []),
    ];
    return `${head}: ${parts.join('; ')}`;
  });
  const t = r.totals;
  lines.push(`total: ${t.projects} project${t.projects === 1 ? '' : 's'} (${t.reachable} reachable), ${t.landed} landed, ${t.cancelled} cancelled, ${t.blocked} blocked, tokens today ${tok(t.tokensToday)}`);
  return lines.join('\n');
}
