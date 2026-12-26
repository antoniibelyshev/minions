import type { ScopeFilter, Task } from './types.js';

/** Statuses that satisfy a dependency by default (local integration narrows this to `done`: config/delivery.ts dependencyDoneStatuses). */
export const COMPLETED_STATUSES: ReadonlySet<Task['status']> = new Set(['done', 'delivered']);

export const AUTHORIZED_LABEL = 'minions:authorized';

/**
 * Small-task lane (task-97): with engineer capacity 2 or more and a runnable engineer stage of a task labelled
 * `small`, `work next` lists at most maxEngineers-1 engineer stages of other tasks (running ones included), so a
 * small follow-up always gets the last engineer slot. Small tasks themselves are not capped by the lane.
 */
export const SMALL_LABEL = 'small';
export const isSmall = (task: Pick<Task, 'labels'>): boolean => task.labels.includes(SMALL_LABEL);

export interface ReadyContext {
  /** Task ids holding an active lease. */
  leased: Set<string>;
  /** Scope from config `intake.scope`. */
  scope: ScopeFilter;
  /** When true (paused_starts), nothing is ready. */
  paused?: boolean;
  /**
   * Dependency lookup. Return undefined when the dependency is unknown or its lookup failed;
   * such a dependency excludes the task.
   */
  lookup: (id: string) => Task | undefined;
  /** Statuses that satisfy a dependency (default COMPLETED_STATUSES; config/delivery.ts dependencyDoneStatuses). */
  completed?: ReadonlySet<Task['status']>;
}

export type ExclusionReason = 'paused' | 'status' | 'unauthorized' | 'scope' | 'leased' | 'dependency';

/** Why a task is not ready, or null when it is ready. */
export function notReadyReason(task: Task, ctx: ReadyContext): ExclusionReason | null {
  if (ctx.paused) return 'paused';
  if (task.status !== 'ready') return 'status';
  if (!task.authorized) return 'unauthorized';
  if (!inScope(task, ctx.scope)) return 'scope';
  if (ctx.leased.has(task.id)) return 'leased';
  for (const dep of task.dependencies) {
    const d = ctx.lookup(dep);
    if (!d || !(ctx.completed ?? COMPLETED_STATUSES).has(d.status)) return 'dependency';
  }
  return null;
}

/** Dependency statuses that never resolve by themselves: a decision has to release, replace or drop the dependency. */
const HALTED_STATUSES: ReadonlySet<Task['status']> = new Set(['blocked', 'cancelled']);

/**
 * The blocked or cancelled tasks `task` waits for, and whether every unmet dependency waits on one (`only`). A `ready`
 * dependency that itself waits on a blocked task is followed to that task: the whole chain stands still.
 */
export function dependencyBlock(task: Task, ctx: Pick<ReadyContext, 'lookup' | 'completed'>, path: string[] = []): { blockers: string[]; only: boolean } {
  const blockers = new Set<string>();
  let only = true;
  for (const dep of task.dependencies) {
    const d = ctx.lookup(dep);
    if (d && (ctx.completed ?? COMPLETED_STATUSES).has(d.status)) continue;
    if (d && HALTED_STATUSES.has(d.status)) { blockers.add(d.id); continue; }
    const up = d?.status === 'ready' && !path.includes(d.id) ? dependencyBlock(d, ctx, [...path, task.id]) : null;
    for (const id of up?.blockers ?? []) blockers.add(id);
    if (!up?.blockers.length || !up.only) only = false;
  }
  return { blockers: [...blockers], only };
}

/** A blocked or cancelled task and the ready tasks that wait for it. */
export interface StallBlocker { taskId: string; status: Task['status']; blocks: string[] }

/** The blocking tasks when every startable ready task waits only on blocked or cancelled ones, else null. */
export function dependencyStall(tasks: Task[], ctx: ReadyContext): StallBlocker[] | null {
  const by = new Map<string, StallBlocker>();
  for (const t of tasks) {
    const reason = notReadyReason(t, ctx);
    if (reason !== null && reason !== 'dependency') continue;
    const { blockers, only } = dependencyBlock(t, ctx);
    if (!blockers.length || !only) return null;
    for (const id of blockers) {
      const b = by.get(id) ?? { taskId: id, status: ctx.lookup(id)!.status, blocks: [] };
      b.blocks.push(t.id);
      by.set(id, b);
    }
  }
  return by.size ? [...by.values()].sort((a, b) => compareIds(a.taskId, b.taskId)) : null;
}

/**
 * Scope check. Tasks carry no path list in v0.1, so `allowedPaths` is not evaluated here;
 * path policy is enforced by the capability rules at edit time.
 */
export function inScope(task: Task, scope: ScopeFilter): boolean {
  if (scope.milestone !== null && (task.milestone ?? null) !== scope.milestone) return false;
  return scope.requiredLabels.every((l) => task.labels.includes(l));
}

/** Ready tasks, ordered by priority then id, at most `limit` (limit <= 0 means none). */
export function filterReady(tasks: Task[], ctx: ReadyContext, limit = Infinity): Task[] {
  if (ctx.paused || limit <= 0) return [];
  return sortByPriority(tasks.filter((t) => notReadyReason(t, ctx) === null)).slice(0, limit);
}

const PRIORITY_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 };
const rank = (p: Task['priority']) => (p === null ? 3 : PRIORITY_RANK[p] ?? 3);

/** Compares ids like "task-2" < "task-10" < "task-10.1" by numeric segments. */
export function compareIds(a: string, b: string): number {
  const segs = (s: string) => (s.match(/\d+/g) ?? []).map(Number);
  const x = segs(a), y = segs(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const xi = x[i], yi = y[i];
    if (xi === undefined) return -1;
    if (yi === undefined) return 1;
    if (xi !== yi) return xi - yi;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** high > medium > low > null, then id numerically. Returns a new array. */
export function sortByPriority<T extends Pick<Task, 'priority' | 'id'>>(tasks: T[]): T[] {
  return [...tasks].sort((a, b) => rank(a.priority) - rank(b.priority) || compareIds(a.id, b.id));
}

/**
 * Cycle that adding the edge `from -> to` would create, or null. The path starts at `from`
 * and ends at `from` (e.g. ["task-1","task-2","task-1"]).
 */
export function cycleIfAdded(graph: ReadonlyMap<string, readonly string[]>, from: string, to: string): string[] | null {
  if (from === to) return [from, from];
  // BFS from `to` looking for `from`.
  const prev = new Map<string, string>();
  const seen = new Set<string>([to]);
  const queue = [to];
  while (queue.length) {
    const n = queue.shift()!;
    if (n === from) {
      const path = [from];
      let cur = from;
      while (cur !== to) { cur = prev.get(cur)!; path.unshift(cur); }
      return [from, ...path];
    }
    for (const m of graph.get(n) ?? []) {
      if (!seen.has(m)) { seen.add(m); prev.set(m, n); queue.push(m); }
    }
  }
  return null;
}
