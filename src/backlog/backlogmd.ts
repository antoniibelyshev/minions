import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type RunOptions, type RunResult } from '../core/exec.js';
import { exists, sha256 } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { scrubCredentials } from '../core/redact.js';
import { AUTHORIZED_LABEL, cycleIfAdded, filterReady } from './ready.js';
import { fastPathVersionOk, matchesSummary, type ParsedTaskFile, parseTaskFile } from './taskfile.js';
import { jobSpecOf } from './job-spec.js';
import type { BacklogAdapter, CreateTaskInput, IdempotencyStore, Provenance, ScopeFilter, Task, TaskStatus } from './types.js';

export interface BacklogMdOptions {
  /** Backlog.md project root (contains backlog/config.yml). Default /state/backlog. */
  root?: string;
  /** CLI binary. Default: env MINIONS_BACKLOG_BIN, else `backlog` on PATH. */
  bin?: string;
  idempotency: IdempotencyStore;
  /** The config allows starting ready tasks without the minions:authorized label (intake.startReady). */
  startReady?: boolean;
  timeoutMs?: number;
  /** Max concurrent `task view` calls in listings (only for tasks the file reader falls back on). */
  concurrency?: number;
  /**
   * Read task files in-process for listings (default true). False views every listed task with the CLI
   * (the behaviour before task-24.1); tests use it to compare both paths.
   */
  readFiles?: boolean;
  /**
   * `backlog --version` output to assume instead of asking the CLI (tests). By default the adapter asks
   * once, on its first listing that would read task files, and caches the answer for its lifetime. The
   * in-process reader is used only for a tested release (see fastPathVersionOk); any other version, or
   * a failed probe, lists through `task view`.
   */
  cliVersion?: string | null;
  /**
   * Runs one Backlog.md CLI call (default: core/exec `run`, a real subprocess). Unit tests inject an in-process
   * fake CLI so the adapter's argument mapping, error mapping and listing paths run without spawning (task-137.2.3).
   */
  exec?: BacklogExec;
}

/** Same contract as core/exec `run` with `allowFailure: true`: resolves with the exit code, never rejects on failure. */
export type BacklogExec = (cmd: string, args: string[], opts: RunOptions) => Promise<RunResult>;


export const TASK_STATUSES: readonly TaskStatus[] = ['idea', 'ready', 'implementing', 'testing', 'reviewing',
  'changes-requested', 'awaiting-human', 'awaiting-ci', 'merging', 'done', 'delivered', 'blocked', 'cancelled'];
const PROVENANCES: readonly Provenance[] = ['external-requirement', 'user-decision', 'agent-hypothesis', 'observed-result'];
const DEFAULT_PROVENANCE: Provenance = 'user-decision';

// ---------------------------------------------------------------- meta block

export interface MinionsMeta {
  provenance?: Provenance; branch?: string | null; externalLinks?: string[];
  commits?: string[]; workflow?: string; [k: string]: unknown;
}

const META_OPEN = '<!-- minions:meta ';
const META_AT_RE = /^<!-- minions:meta (.*?) -->/;

/**
 * The minions meta block is the one minions appends: the LAST `<!-- minions:meta ... -->` comment (text
 * a human adds after it in Backlog.md is kept as user content). Earlier look-alike blocks (pasted
 * tickets, imported issue bodies) are user content and never parsed as meta; minions also neutralises
 * markers in every user content it writes, so nothing it stores can place a block after the real one.
 */
function lastMeta(text: string): { index: number; length: number; json: string } | null {
  const index = text.lastIndexOf(META_OPEN);
  if (index < 0) return null;
  const m = META_AT_RE.exec(text.slice(index));
  return m ? { index, length: m[0].length, json: m[1]! } : null;
}

/** Neutralises meta markers in user content (`<!-- minions:meta` -> `&lt;!-- minions:meta`). */
const neutralizeMetaMarkers = (text: string) => text.replace(/<!--(\s*)minions:meta/gi, '&lt;!--$1minions:meta');

/** Splits a Backlog.md description into user content and the (last) minions meta block. */
export function parseDescription(raw: string | null | undefined): { user: string; meta: MinionsMeta; hasMeta: boolean } {
  const text = raw ?? '';
  const m = lastMeta(text);
  if (!m) return { user: text.trim(), meta: {}, hasMeta: false };
  let meta: unknown;
  try { meta = JSON.parse(m.json); } catch { return { user: text.trim(), meta: {}, hasMeta: false }; }
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return { user: text.trim(), meta: {}, hasMeta: false };
  const before = text.slice(0, m.index).trimEnd();
  const after = text.slice(m.index + m.length).trimStart();
  return { user: [before, after].filter(Boolean).join('\n\n'), meta: meta as MinionsMeta, hasMeta: true };
}

/** One-line meta comment; `<`/`>` are escaped so the JSON can never close the comment. */
export function metaLine(meta: MinionsMeta): string {
  const json = JSON.stringify(meta).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `<!-- minions:meta ${json} -->`;
}

/**
 * New description from user content + meta (meta appended at the end). Meta markers inside the user
 * content are neutralised, so it can never carry a second, forged block.
 */
export function composeDescription(user: string, meta: MinionsMeta): string {
  const u = neutralizeMetaMarkers(user.trim());
  return u ? `${u}\n\n${metaLine(meta)}` : metaLine(meta);
}

/**
 * Replaces the last meta block (the one parseDescription reads) in place, keeping the surrounding user
 * content (meta markers in it neutralised); without one, appends a fresh block.
 */
export function replaceMeta(raw: string, meta: MinionsMeta): string {
  const m = lastMeta(raw);
  if (!m) return composeDescription(raw, meta);
  return (neutralizeMetaMarkers(raw.slice(0, m.index)) + metaLine(meta) + neutralizeMetaMarkers(raw.slice(m.index + m.length))).trim();
}

// ---------------------------------------------------------------- mapping

/** "TASK-12" | "backlogmd:TASK-12" | "task-12" -> "task-12". */
export function normalizeId(id: string): string {
  return id.trim().replace(/^backlogmd:/i, '').toLowerCase();
}
const backendId = (id: string) => normalizeId(id).toUpperCase();

interface RawTask {
  id: string; title?: string; status?: string; priority?: string | null; labels?: string[];
  milestone?: string | null; parentTaskId?: string | null; description?: string | null;
  dependencies?: string[]; acceptanceCriteria?: { index: number; text: string; checked: boolean }[];
  archived?: boolean; [k: string]: unknown;
}

const VERSION_FIELDS = ['id', 'title', 'status', 'archived', 'type', 'priority', 'project', 'assignees', 'reporter',
  'labels', 'milestone', 'parentTaskId', 'references', 'modifiedFiles', 'ordinal', 'dueDate', 'description',
  'dependencies', 'documentation', 'acceptanceCriteria', 'definitionOfDone', 'implementationPlan',
  'implementationNotes', 'comments', 'finalSummary'] as const;

const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
};

/** sha256 over the task's own content (excludes derived fields like dependencyGraph/readiness). */
export function taskVersion(raw: RawTask): string {
  const picked: Record<string, unknown> = {};
  for (const k of VERSION_FIELDS) picked[k] = raw[k] ?? null;
  return sha256(canonical(picked));
}

function mapStatus(s: string | undefined): TaskStatus {
  const v = (s ?? '').toLowerCase();
  return (TASK_STATUSES as readonly string[]).includes(v) ? (v as TaskStatus) : 'idea';
}
function mapPriority(p: string | null | undefined): Task['priority'] {
  const v = (p ?? '').toLowerCase();
  return v === 'high' || v === 'medium' || v === 'low' ? v : null;
}

/** Upper bound (characters) of `Task.notes`; older notes beyond it are cut with a marker. */
export const NOTES_MAX_CHARS = 8000;

/**
 * Keeps the most recent `max` characters of the notes (Backlog.md appends each note at the end, separated by a
 * blank line, so the tail is the newest). The cut moves forward to a line start when one is close, and a
 * marker line says how much was left out. Empty or missing notes are null.
 */
export function boundNotes(text: unknown, max = NOTES_MAX_CHARS): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const t = text.trim();
  if (t.length <= max) return t;
  let start = t.length - max;
  const nl = t.indexOf('\n', start);
  if (nl !== -1 && nl - start < 200) start = nl + 1;
  return `[... ${start} earlier characters of notes omitted ...]\n${t.slice(start)}`;
}

export function toTask(raw: RawTask, opts: { startReady?: boolean; notes?: boolean } = {}): Task {
  const { user, meta } = parseDescription(raw.description);
  const id = normalizeId(raw.id);
  const provenance: Provenance = PROVENANCES.includes(meta.provenance as Provenance) ? meta.provenance as Provenance : DEFAULT_PROVENANCE;
  const labels = raw.labels ?? [];
  const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    id,
    locator: `backlogmd:${raw.id.toUpperCase()}`,
    title: raw.title ?? '',
    description: user,
    acceptanceCriteria: (raw.acceptanceCriteria ?? []).map((a) => ({ text: a.text, done: !!a.checked })),
    status: mapStatus(raw.status),
    priority: mapPriority(raw.priority),
    dependencies: (raw.dependencies ?? []).map(normalizeId),
    parent: raw.parentTaskId ? normalizeId(raw.parentTaskId) : null,
    externalLinks: strArr(meta.externalLinks),
    labels,
    authorized: labels.includes(AUTHORIZED_LABEL) || !!opts.startReady,
    branch: typeof meta.branch === 'string' ? meta.branch : null,
    commits: strArr(meta.commits),
    provenance,
    version: taskVersion(raw),
    milestone: raw.milestone ?? null,
    ...(typeof meta.workflow === 'string' && meta.workflow ? { workflow: meta.workflow } : {}),
    ...(meta.job !== undefined ? { job: jobSpecOf(meta.job) } : {}),
    ...(typeof meta.regressionOf === 'string' && meta.regressionOf ? { regressionOf: normalizeId(meta.regressionOf) } : {}),
    ...(opts.notes ? { notes: boundNotes(raw.implementationNotes) } : {}),
  };
}

// ---------------------------------------------------------------- adapter

type Patch = Parameters<BacklogAdapter['updateTask']>[2];

/**
 * Credential-shaped text is masked here, at the one place every writer passes through (task-195): the CLI commands
 * and the runtime's own notes (scheduler, controls, jobs, which embed worker summaries) alike, so a token never
 * reaches a task file. Same rules as the /observe scrub (src/core/redact.ts).
 */
const scrub = (t: string): string => scrubCredentials(t).text;

export class BacklogMdAdapter implements BacklogAdapter {
  readonly root: string;
  readonly bin: string;
  private readonly idem: IdempotencyStore;
  private readonly startReady: boolean;
  private readonly timeoutMs: number;
  private readonly concurrency: number;
  private readonly readFiles: boolean;
  private readonly exec: BacklogExec;
  private initialized = false;
  /** Cached `backlog --version` (trimmed; null when the probe failed), asked at most once per instance. */
  private version?: Promise<string | null>;
  /** Backlog.md CLI processes this adapter started (diagnostics and tests). */
  spawnCount = 0;

  constructor(opts: BacklogMdOptions) {
    this.root = opts.root ?? '/state/backlog';
    this.bin = opts.bin ?? (process.env.MINIONS_BACKLOG_BIN || 'backlog');
    this.idem = opts.idempotency;
    this.startReady = !!opts.startReady;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.concurrency = Math.max(1, opts.concurrency ?? 4);
    this.readFiles = opts.readFiles ?? true;
    this.exec = opts.exec ?? run;
    if (opts.cliVersion !== undefined) this.version = Promise.resolve(opts.cliVersion);
  }

  /** The installed Backlog.md version, probed once and cached; null when `--version` failed. */
  private cliVersion(): Promise<string | null> {
    this.version ??= this.cli(['--version']).then((v) => v.trim(), () => null);
    return this.version;
  }

  /** True when listings may read task files in-process: readFiles is on and the CLI is a tested release. */
  private async fastPath(): Promise<boolean> {
    return this.readFiles && fastPathVersionOk(await this.cliVersion());
  }

  private async cli(args: string[]): Promise<string> {
    if (!this.initialized) {
      if (!(await exists(join(this.root, 'backlog', 'config.yml')))) {
        throw new MinionsError('PRECONDITION', `Backlog.md project not initialized at ${this.root}`,
          'Run `minions workspace setup` to create backlog/config.yml.');
      }
      this.initialized = true;
    }
    this.spawnCount++;
    const r = await this.exec(this.bin, args, {
      cwd: this.root, allowFailure: true, timeoutMs: this.timeoutMs,
      env: { ...process.env, BACKLOG_CWD: this.root, NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    if (r.code === 0) return r.stdout;
    const err = redact(r.stderr.trim()).slice(-2000);
    const details = { args: args.slice(0, 3).map(redact), code: r.code };
    if (r.timedOut) throw new MinionsError('INTERNAL', `backlog ${args.slice(0, 2).join(' ')} timed out after ${this.timeoutMs}ms`, undefined, details);
    if (r.code === 127 && /ENOENT|not found/i.test(r.stderr)) {
      throw new MinionsError('NOT_FOUND', `Backlog.md CLI not found: ${this.bin}`, 'Install backlog.md or set MINIONS_BACKLOG_BIN.');
    }
    if (/do not exist|not found/i.test(err)) throw new MinionsError('NOT_FOUND', err, undefined, details);
    if (/cycle|cannot depend on itself/i.test(err)) throw new MinionsError('CONFLICT', err, undefined, details);
    if (/^Invalid |error: /im.test(err)) throw new MinionsError('PRECONDITION', err, undefined, details);
    throw new MinionsError('INTERNAL', `backlog ${args.slice(0, 2).join(' ')} failed (exit ${r.code})${err ? `: ${err}` : ''}`, undefined, details);
  }

  private async cliJson<T>(args: string[]): Promise<T> {
    const out = await this.cli(args);
    try { return JSON.parse(out) as T; } catch {
      throw new MinionsError('INTERNAL', `backlog ${args.slice(0, 2).join(' ')} returned invalid JSON`);
    }
  }

  private async viewRaw(id: string): Promise<RawTask> {
    // A missing task: the usual NOT_FOUND message, not the CLI's own text (it points at `backlog browser`).
    const r = await this.cliJson<{ task?: RawTask }>(['task', 'view', backendId(id), '--json']).catch((e: unknown) => {
      if (e instanceof MinionsError && e.code === 'NOT_FOUND' && /^Task \S+ not found/i.test(e.message)) throw new MinionsError('NOT_FOUND', `Task ${id} not found.`, 'List tasks with `minions backlog list`.');
      throw e;
    });
    if (!r.task || typeof r.task.id !== 'string') throw new MinionsError('INTERNAL', `backlog task view ${id}: unexpected output`);
    return r.task;
  }

  private async listRaw(): Promise<RawTask[]> {
    const r = await this.cliJson<{ tasks?: RawTask[] }>(['task', 'list', '--json']);
    return (r.tasks ?? []).filter((t) => typeof t.id === 'string' && !t.archived);
  }

  /**
   * Full details for listed tasks (same order). Parsed in-process from `backlog/tasks/*.md` when the file
   * has the layout Backlog.md writes and agrees with the list summary; viewed with the CLI otherwise. A
   * listing costs one `task list` plus one `task view` per task the reader cannot vouch for (none for
   * files Backlog.md wrote itself). Writes still go through the CLI. The reader is used only when the
   * installed Backlog.md is a tested release (task-24.9); any other version views every listed task.
   */
  private async details(list: RawTask[], tolerant: boolean): Promise<(RawTask | undefined)[]> {
    const files = list.length && await this.fastPath() ? await this.readTaskFiles() : new Map<string, ParsedTaskFile | null>();
    const out: (RawTask | undefined)[] = list.map((s) => {
      const f = files.get(s.id);
      return f && matchesSummary(f, s) ? { ...f } : undefined;
    });
    const missing = out.flatMap((r, i) => (r ? [] : [i]));
    const viewed = await this.viewMany(missing.map((i) => list[i]!.id), tolerant);
    missing.forEach((i, k) => { out[i] = viewed[k]; });
    return out;
  }

  /** Parsed task files by id; null marks an id the reader cannot use (unparseable is absent, duplicates null). */
  private async readTaskFiles(): Promise<Map<string, ParsedTaskFile | null>> {
    const dir = join(this.root, 'backlog', 'tasks');
    const out = new Map<string, ParsedTaskFile | null>();
    let names: string[];
    try { names = (await readdir(dir)).filter((n) => n.endsWith('.md')); } catch { return out; }
    const parsed = await Promise.all(names.map(async (n) => {
      try { return parseTaskFile(await readFile(join(dir, n), 'utf8')); } catch { return null; }
    }));
    for (const p of parsed) {
      if (p) out.set(p.id, out.has(p.id) ? null : p);
    }
    return out;
  }

  private task(raw: RawTask, notes = false): Task { return toTask(raw, { startReady: this.startReady, notes }); }

  /** Views ids with bounded concurrency; failed lookups are undefined when tolerant. */
  private async viewMany(ids: string[], tolerant: boolean): Promise<(RawTask | undefined)[]> {
    const out: (RawTask | undefined)[] = new Array(ids.length);
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const i = next++;
        try { out[i] = await this.viewRaw(ids[i]!); } catch (e) { if (!tolerant) throw e; out[i] = undefined; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, ids.length) }, worker));
    return out;
  }

  async capabilities() {
    const v = (await this.cli(['--version'])).trim();
    this.version ??= Promise.resolve(v);
    return { backend: 'backlogmd', version: v, supports: ['create', 'update', 'dependencies', 'notes', 'labels', 'priority', 'parent', 'acceptance-criteria', 'milestone'] };
  }

  async listTasks(): Promise<Task[]> {
    const list = await this.listRaw();
    const raws = await this.details(list, false);
    return raws.map((r) => this.task(r!));
  }

  async listReady(limit: number, leasedIds: Set<string>, scope: ScopeFilter, completed?: ReadonlySet<TaskStatus>): Promise<Task[]> {
    if (limit <= 0) return [];
    const list = await this.listRaw();
    const summary = new Map(list.map((t) => [normalizeId(t.id), this.task(t)]));
    // Only candidates need full details (dependencies); dependency status comes from the list.
    const candidates = list.filter((t) => mapStatus(t.status) === 'ready');
    const viewed = (await this.details(candidates, true)).filter((r): r is RawTask => !!r).map((r) => this.task(r));
    return filterReady(viewed, { leased: new Set([...leasedIds].map(normalizeId)), scope, lookup: (id) => summary.get(id), ...(completed ? { completed } : {}) }, limit);
  }

  /** One task, with its bounded notes (listings leave notes out). */
  async getTask(id: string): Promise<Task> {
    return this.task(await this.viewRaw(id), true);
  }

  async createTask(input: CreateTaskInput): Promise<{ task: Task; created: boolean }> {
    const key = input.idempotencyKey?.trim();
    if (!key) throw new MinionsError('PRECONDITION', 'createTask requires an idempotency key');
    const known = this.idem.get(key);
    if (known) {
      try { return { task: await this.getTask(known), created: false }; } catch (e) {
        if (!(e instanceof MinionsError && e.code === 'NOT_FOUND')) throw e;
      }
    }
    const title = scrub(input.title ?? '').trim();
    if (!title || /[\r\n]/.test(title)) throw new MinionsError('PRECONDITION', 'Task title must be a non-empty single line');
    const labels = input.labels ?? [];
    checkLabels(labels);
    const meta: MinionsMeta = { provenance: input.provenance ?? DEFAULT_PROVENANCE };
    if (input.externalLinks?.length) meta.externalLinks = [...input.externalLinks];
    if (input.workflow) meta.workflow = input.workflow;
    if (input.job) meta.job = input.job;
    if (input.regressionOf) meta.regressionOf = input.regressionOf;
    const args = ['task', 'create', `--description=${composeDescription(scrub(input.description ?? ''), meta)}`];
    for (const ac of input.acceptanceCriteria ?? []) args.push(`--ac=${scrub(ac)}`);
    if (input.priority) args.push(`--priority=${input.priority}`);
    if (labels.length) args.push(`--labels=${labels.join(',')}`);
    if (input.dependencies?.length) args.push(`--dep=${input.dependencies.map(backendId).join(',')}`);
    if (input.parent) args.push(`--parent=${backendId(input.parent)}`);
    if (input.status) args.push(`--status=${input.status}`);
    args.push('--', title);
    const out = await this.cli(args);
    const m = /Created task (\S+)/.exec(out);
    if (!m) throw new MinionsError('INTERNAL', 'backlog task create: could not parse the created task id', undefined, { stdout: out.slice(0, 500) });
    const id = normalizeId(m[1]!);
    this.idem.put(key, id);
    return { task: await this.getTask(id), created: true };
  }

  async updateTask(id: string, expectedVersion: string, input: Patch): Promise<Task> {
    const patch: Patch = { ...input };
    if (patch.title !== undefined) patch.title = scrub(patch.title);
    if (patch.description !== undefined) patch.description = scrub(patch.description);
    const raw = await this.viewRaw(id);
    const cur = this.task(raw);
    if (cur.version !== expectedVersion) {
      throw new MinionsError('CONFLICT', `Task ${cur.id} changed since version ${expectedVersion.slice(0, 12)} (now ${cur.version.slice(0, 12)})`,
        'Re-read the task (minions backlog show) and retry with the current version.', { id: cur.id, expected: expectedVersion, actual: cur.version });
    }
    const args: string[] = [];
    if (patch.title !== undefined && patch.title !== cur.title) {
      if (!patch.title.trim() || /[\r\n]/.test(patch.title)) throw new MinionsError('PRECONDITION', 'Task title must be a non-empty single line');
      args.push(`--title=${patch.title}`);
    }
    if (patch.status !== undefined && patch.status !== cur.status) args.push(`--status=${patch.status}`);
    if (patch.priority !== undefined && patch.priority !== cur.priority) {
      if (patch.priority === null) throw new MinionsError('PRECONDITION', 'Backlog.md cannot clear a task priority', 'Set high, medium or low instead.');
      args.push(`--priority=${patch.priority}`);
    }
    if (patch.labels !== undefined) {
      checkLabels(patch.labels);
      const add = patch.labels.filter((l) => !cur.labels.includes(l));
      const remove = cur.labels.filter((l) => !patch.labels!.includes(l));
      if (patch.labels.length === 0 && cur.labels.length) args.push('--clear-labels');
      else {
        if (add.length) args.push(`--add-label=${add.join(',')}`);
        if (remove.length) args.push(`--remove-label=${remove.join(',')}`);
      }
    }
    const descChanged = patch.description !== undefined && patch.description.trim() !== cur.description;
    const branchChanged = 'branch' in patch && patch.branch !== undefined && patch.branch !== cur.branch;
    const workflowChanged = patch.workflow !== undefined && (patch.workflow ?? undefined) !== cur.workflow;
    const regressionChanged = patch.regressionOf !== undefined && patch.regressionOf !== cur.regressionOf;
    if (descChanged || branchChanged || workflowChanged || regressionChanged) {
      const parsed = parseDescription(raw.description);
      const meta: MinionsMeta = { provenance: cur.provenance, ...parsed.meta };
      if (branchChanged) meta.branch = patch.branch ?? null;
      if (workflowChanged) { if (patch.workflow) meta.workflow = patch.workflow; else delete meta.workflow; }
      if (regressionChanged) meta.regressionOf = patch.regressionOf;
      const desc = descChanged ? composeDescription(patch.description!, meta) : replaceMeta(raw.description ?? '', meta);
      args.push(`--description=${desc}`);
    }
    if (!args.length) return cur;
    await this.cli(['task', 'edit', backendId(cur.id), ...args]);
    return this.getTask(cur.id);
  }

  async addDependency(id: string, dependsOn: string): Promise<Task> {
    // One listing (task-24.2): both ends and the cycle graph come from it; an id it lacks (archived,
    // unknown) is viewed as before, so a missing task still fails NOT_FOUND.
    const all = await this.listTasks();
    const byId = new Map(all.map((t) => [t.id, t]));
    const find = async (x: string) => byId.get(normalizeId(x)) ?? this.getTask(x);
    const [task, dep] = await Promise.all([find(id), find(dependsOn)]);
    if (task.dependencies.includes(dep.id)) return task;
    const graph = new Map(all.map((t) => [t.id, t.dependencies]));
    graph.set(task.id, task.dependencies);
    const cycle = cycleIfAdded(graph, task.id, dep.id);
    if (cycle) {
      throw new MinionsError('CONFLICT', `Adding dependency ${task.id} -> ${dep.id} would create a cycle: ${cycle.join(' -> ')}`,
        'Remove one of the dependencies in the cycle or split the task.', { cycle });
    }
    await this.cli(['task', 'edit', backendId(task.id), `--dep=${[...task.dependencies, dep.id].map(backendId).join(',')}`]);
    return this.getTask(task.id);
  }

  async addNote(id: string, text: string): Promise<void> {
    if (!text.trim()) throw new MinionsError('PRECONDITION', 'Note text is empty');
    await this.cli(['task', 'edit', backendId(id), `--append-notes=${scrub(text)}`]);
  }

  async closeTask(id: string, status: 'done' | 'delivered' | 'cancelled'): Promise<Task> {
    await this.cli(['task', 'edit', backendId(id), `--status=${status}`]);
    return this.getTask(id);
  }

  exportTasks(): Promise<Task[]> { return this.listTasks(); }
}

function checkLabels(labels: string[]): void {
  for (const l of labels) {
    if (!l.trim() || /[,\r\n]/.test(l)) throw new MinionsError('PRECONDITION', `Invalid label "${l}": labels must be non-empty and contain no commas or newlines`);
  }
}
