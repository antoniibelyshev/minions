import type { JobSpec } from './job-spec.js';

export type TaskStatus = 'idea' | 'ready' | 'implementing' | 'testing' | 'reviewing' | 'changes-requested'
  | 'awaiting-human' | 'awaiting-ci' | 'merging' | 'done' | 'delivered' | 'blocked' | 'cancelled';

export type Provenance = 'external-requirement' | 'user-decision' | 'agent-hypothesis' | 'observed-result';

export interface Task {
  id: string;               // stable internal id, e.g. "task-12" (Backlog.md id normalized lowercase)
  locator: string;          // backend locator, e.g. "backlogmd:task-12"
  title: string; description: string;
  acceptanceCriteria: { text: string; done: boolean }[];
  status: TaskStatus; priority: 'high' | 'medium' | 'low' | null;
  dependencies: string[]; parent: string | null; externalLinks: string[];
  labels: string[]; authorized: boolean;   // label 'minions:authorized' or intake.startReady
  branch: string | null; commits: string[];
  provenance: Provenance; version: string; // content hash for conflict checks
  milestone?: string | null; // backend milestone, used by intake.scope.milestone
  /** Named workflow (config `workflows`) from the minions meta block; absent = the default workflow. */
  workflow?: string;
  /**
   * A job task's spec (docs/design/autonomy.md Decision 18.1) from the minions meta block: the runtime runs the
   * command detached; no worker stage. `null`: the meta block has a `job` entry that is not a valid spec.
   */
  job?: JobSpec | null;
  /** The landed task whose change caused the bug this task fixes (minions meta block; PROVISIONAL, Decision 29 point 4). */
  regressionOf?: string;
  /**
   * The task's implementation notes (`backlog note`, appended in order, oldest first), bounded to the most
   * recent NOTES_MAX_CHARS with a truncation marker; null when there are none. Only single-task reads
   * (`getTask`, so `backlog show` and the work brief) load it; listings and exports leave it out to stay small.
   */
  notes?: string | null;
}

export interface CreateTaskInput {
  title: string; description?: string; acceptanceCriteria?: string[]; priority?: Task['priority'];
  dependencies?: string[]; parent?: string; labels?: string[]; status?: TaskStatus; provenance?: Provenance; idempotencyKey: string;
  /** Recorded in the minions meta block (e.g. the ticket an intake came from). */
  externalLinks?: string[];
  /** Named workflow, recorded in the minions meta block (absent = default). */
  workflow?: string;
  /** A job task's spec, recorded in the minions meta block (validated by the caller: job-spec.ts parseJobSpec). */
  job?: JobSpec;
  /** The task that caused the bug, recorded in the minions meta block (validated by the caller). */
  regressionOf?: string;
}

/** Mirrors config `intake.scope`; tasks outside it are not ready. */
export interface ScopeFilter { milestone: string | null; requiredLabels: string[]; allowedPaths: string[] }

export interface BacklogAdapter {
  capabilities(): Promise<{ backend: string; version: string; supports: string[] }>;
  listTasks(): Promise<Task[]>;
  /** `completed`: statuses that satisfy a dependency (default done + delivered; see backlog/ready.ts). */
  listReady(limit: number, leasedIds: Set<string>, scope: ScopeFilter, completed?: ReadonlySet<TaskStatus>): Promise<Task[]>;
  getTask(id: string): Promise<Task>;
  createTask(input: CreateTaskInput): Promise<{ task: Task; created: boolean }>; // idempotent by key
  updateTask(id: string, expectedVersion: string, patch: Partial<Pick<Task, 'status' | 'title' | 'description' | 'priority' | 'labels' | 'branch'>> & { workflow?: string | null; regressionOf?: string }): Promise<Task>; // CONFLICT on version mismatch
  addDependency(id: string, dependsOn: string): Promise<Task>;  // rejects cycles with explanation
  addNote(id: string, text: string): Promise<void>;
  closeTask(id: string, status: 'done' | 'delivered' | 'cancelled'): Promise<Task>;
  exportTasks(): Promise<Task[]>;
}

/** Idempotency key -> task id (runtime DB table `idempotency` in production). */
export interface IdempotencyStore {
  get(key: string): string | undefined;
  put(key: string, taskId: string): void;
}
