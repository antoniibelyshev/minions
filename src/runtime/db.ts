import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { IdempotencyStore } from '../backlog/types.js';
import { MinionsError } from '../core/errors.js';
import { runtimePaths } from './paths.js';

export const SCHEMA_VERSION = 21;

/** The built-in worker roles (always registered). */
export type BuiltinLeaseRole = 'engineer' | 'tester' | 'reviewer';
/**
 * A lease's worker role: a built-in or a project role registered in the config (src/config/roles.ts),
 * validated against the registry at claim. Leases in the DB keep their role text.
 */
export type LeaseRole = string;
/** active: worker running (or awaiting a correction); completed: valid result; released: no result; unvalidated: invalid after correction. */
export type LeaseStatus = 'active' | 'completed' | 'released' | 'unvalidated';

export interface Lease {
  id: string; task_id: string; role: LeaseRole; attempt: number; holder: string | null;
  worktree: string | null; branch: string | null; base_sha: string | null; head_sha: string | null;
  config_revision: number; started_at: string; ended_at: string | null; status: LeaseStatus;
  result_json: string | null; result_valid: number | null;
  /** Agent runtime the lease was claimed on (agent-runtimes D9 cap); null = a lease from before schema 7, i.e. claude. */
  harness: string | null;
}

export interface EvidenceRow {
  task_id: string; head_sha: string; kind: string; config_revision: number;
  outcome: string; details_json: string | null; recorded_at: string;
}

/**
 * The local integration of an approved task (mode `local`, docs/design/local-auto-integration.md). One row per task,
 * bound to the approved head. queued: the approved head waits for or runs in the local integrator;
 * awaiting-approval: the landing needs a host-signed merge approval; failed: the integration failed (repair, or a
 * blocked transient failure); published: landed on the base. `pending` and rows of other modes come from the removed
 * GitHub delivery.
 */
export type PublicationState = 'pending' | 'queued' | 'awaiting-approval' | 'failed' | 'published';
export interface PublicationRow {
  task_id: string; branch: string; head_sha: string; mode: string; state: PublicationState;
  pr_url: string | null; error_code: string | null; error: string | null;
  config_revision: number; updated_at: string;
}
/** signature: host-signed approval token (src/core/approval.ts); verified again before every publication. */
export interface ApprovalRow { id: number; task_id: string; scope: string; head_sha: string; approved_by: string | null; note: string | null; recorded_at: string; signature: string | null }

/**
 * A change request: an upgrade the coordinator proposes from the runtime (src/runtime/change-requests.ts).
 * proposed: waiting for the host; confirmed: the owner approved it (detail starts "approved by the owner") or the host
 * is applying it; applied / failed: the host's outcome;
 * rejected: the owner said no; expired: superseded by a newer request. Only the host moves a request past proposed.
 * Rows of the removed kinds (config-set, restart) may remain in old databases; they are never listed.
 */
export const CHANGE_REQUEST_STATUSES = ['proposed', 'confirmed', 'applied', 'failed', 'rejected', 'expired'] as const;
export type ChangeRequestStatus = (typeof CHANGE_REQUEST_STATUSES)[number];
/**
 * `upgrade` and `publish` (`settings requests add upgrade|publish` in the runtime, docs/design/autonomy.md Decision 17)
 * `observation` (`/observe` in the chat, docs/design/multi-project.md part 5) and `file-task` (part 6).
 */
export const CHANGE_REQUEST_KINDS = ['upgrade', 'publish', 'observation', 'file-task'] as const;
export type ChangeRequestKind = (typeof CHANGE_REQUEST_KINDS)[number];
export interface ChangeRequestRow {
  id: string; kind: ChangeRequestKind; payload: string; reason: string | null; created_at: string;
  status: ChangeRequestStatus; updated_at: string; detail: string | null;
}

/** A task's workflow position (D6); `stages_json` holds the stage list including runtime insertions. */
export interface TaskStageRow { task_id: string; workflow: string; stages_json: string; position: number; updated_at: string }

/**
 * A headless coordinator session (docs/design/coordinator-sessions.md decision 4; schema 10). key: `general` or
 * `task:<id>`; claude_session_id: the id `--resume` continues (null before the first turn); status: `open` while a
 * process may serve it, `closed` (task delivered, done, cancelled, blocked, or awaiting the owner after a handoff),
 * `failed` (resumes exhausted). config_dir: its persistent CLAUDE_CONFIG_DIR (src/runtime/sessions.ts).
 */
/** `thread`: one Telegram thread (a reply chain, keyed by its root message id; docs/design/autonomy.md Decision 6). */
export type SessionKind = 'task' | 'general' | 'thread';
export type SessionStatus = 'open' | 'closed' | 'failed';
export interface SessionRow {
  key: string; kind: SessionKind; claude_session_id: string | null; status: SessionStatus; model: string | null;
  config_dir: string; opened_at: string; last_wake_at: string | null; closed_at: string | null; resumes: number; failure: string | null;
}
/** A message waiting for a session (router `coordinator send`, supervisor notices); delivered_at is set once handed over. */
export interface SessionInboxRow { id: number; session_key: string; source: string; text: string; meta_json: string | null; created_at: string; delivered_at: string | null }

/** The last `controls` event that set one pause flag: its event id, time and the value it set. */
export interface PauseChange { id: number; at: string; value: boolean }

/** A migration: SQL, or a step that inspects the schema first (ADD COLUMN has no IF NOT EXISTS). */
type Migration = string | ((sql: DatabaseSync) => void);
const addColumn = (sql: DatabaseSync, table: string, column: string, type: string) => {
  const cols = (sql.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes(column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
};

const MIGRATIONS: Record<number, Migration> = {
  1: `
    CREATE TABLE IF NOT EXISTS controls (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS leases (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, role TEXT NOT NULL, attempt INTEGER NOT NULL,
      holder TEXT, worktree TEXT, branch TEXT, base_sha TEXT, head_sha TEXT,
      config_revision INTEGER NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
      status TEXT NOT NULL, result_json TEXT, result_valid INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS leases_one_active_per_task ON leases(task_id) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS leases_task ON leases(task_id);
    CREATE TABLE IF NOT EXISTS evidence (
      task_id TEXT NOT NULL, head_sha TEXT NOT NULL, kind TEXT NOT NULL, config_revision INTEGER NOT NULL,
      outcome TEXT NOT NULL, details_json TEXT, recorded_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS evidence_task_head ON evidence(task_id, head_sha);
    CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, task_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS guard (
      id INTEGER PRIMARY KEY CHECK (id = 1), fingerprint TEXT, count INTEGER NOT NULL DEFAULT 0,
      last_reason TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, task_id TEXT, data_json TEXT);
    CREATE TABLE IF NOT EXISTS repairs (task_id TEXT PRIMARY KEY, cycles INTEGER NOT NULL DEFAULT 0);
  `,
  2: `
    CREATE TABLE IF NOT EXISTS publications (
      task_id TEXT PRIMARY KEY, branch TEXT NOT NULL, head_sha TEXT NOT NULL, mode TEXT NOT NULL,
      state TEXT NOT NULL, pr_url TEXT, error_code TEXT, error TEXT,
      config_revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, scope TEXT NOT NULL, head_sha TEXT NOT NULL,
      approved_by TEXT, note TEXT, recorded_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS approvals_task_head ON approvals(task_id, scope, head_sha);
  `,
  // Host-signed approvals: the token is stored with the row; rows without one never authorize publication.
  3: `
    ALTER TABLE approvals ADD COLUMN signature TEXT;
  `,
  // Notification outbox (src/runtime/outbox.ts): one row per dedup key; delivered rows are kept so a key is sent once.
  4: `
    CREATE TABLE IF NOT EXISTS outbox (
      dedup_key TEXT PRIMARY KEY, kind TEXT NOT NULL, task_id TEXT, text TEXT NOT NULL,
      created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
      next_attempt_at TEXT, delivered_at TEXT, delivered_via TEXT);
    CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(delivered_at, created_at);
  `,
  // Workflow position per task (docs/design/roles-and-workflows.md D6), written by claim and record. Tasks
  // without a row (legacy, or never claimed) derive their position from the backlog status.
  5: `
    CREATE TABLE IF NOT EXISTS task_stages (
      task_id TEXT PRIMARY KEY, workflow TEXT NOT NULL, stages_json TEXT NOT NULL,
      position INTEGER NOT NULL, updated_at TEXT NOT NULL);
  `,
  // Role proposals (D2; removed by Decision 8): new databases no longer create the table; old ones keep it.
  6: '',
  // The harness a lease was claimed on (docs/design/agent-runtimes.md D9): the phase 1 process-producer cap counts
  // leases by it, not by the current config. Older rows stay NULL and count as claude.
  7: `
    ALTER TABLE leases ADD COLUMN harness TEXT;
  `,
  // Change requests (docs/design/host-manager.md, task-53.3): setup changes the coordinator proposes from the
  // runtime (settings set, settings restart, upgrade). A row is a claim, never an authorization: the host
  // re-validates it against its own config and applies only after the owner confirms the host-computed plan.
  8: `
    CREATE TABLE IF NOT EXISTS change_requests (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL,
      status TEXT NOT NULL, updated_at TEXT NOT NULL, detail TEXT);
    CREATE INDEX IF NOT EXISTS change_requests_status ON change_requests(status, created_at);
  `,
  // Routine pass (docs/design/unattended-delivery.md, task-68.2): every pass reads the last `routine` event and counts
  // today's wakes and crash starts by kind and time. The index keeps those reads cheap on a long event log.
  9: `
    CREATE INDEX IF NOT EXISTS events_kind_at ON events(kind, at);
  `,
  // Coordinator sessions (docs/design/coordinator-sessions.md, task-57 phase 4): one row per headless session (`general`
  // or `task:<id>`) and the messages waiting for it. Phase 4 adds only the tables; the supervisor (phase 5) writes them.
  // No foreign key: the router may queue a message for a session that is not open yet (the supervisor opens it).
  10: `
    CREATE TABLE IF NOT EXISTS sessions (
      key TEXT PRIMARY KEY, kind TEXT NOT NULL, claude_session_id TEXT, status TEXT NOT NULL, model TEXT,
      config_dir TEXT NOT NULL, opened_at TEXT NOT NULL, last_wake_at TEXT, closed_at TEXT,
      resumes INTEGER NOT NULL DEFAULT 0, failure TEXT);
    CREATE INDEX IF NOT EXISTS sessions_status ON sessions(status, key);
    CREATE TABLE IF NOT EXISTS session_inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL,
      meta_json TEXT, created_at TEXT NOT NULL, delivered_at TEXT);
    CREATE INDEX IF NOT EXISTS session_inbox_pending ON session_inbox(session_key, delivered_at, id);
  `,
  // Router and outbound (docs/design/coordinator-sessions.md phase 8, task-57.12): the session that enqueued an outbox
  // item (an answer to its question routes back to it) and when a question was answered, plus the sent-message map
  // with task-67.3's columns (message id, ref, outbox key, text head, sent at) and the session. Task-67.3 reuses it.
  11: (sql) => {
    addColumn(sql, 'outbox', 'session', 'TEXT');
    addColumn(sql, 'outbox', 'answered_at', 'TEXT');
    sql.exec(`
      CREATE TABLE IF NOT EXISTS tg_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL, ref TEXT, outbox_key TEXT, text_head TEXT,
        session TEXT, sent_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS tg_messages_message ON tg_messages(message_id);
      CREATE INDEX IF NOT EXISTS tg_messages_ref ON tg_messages(ref);
    `);
  },
  // Local integration (docs/design/local-auto-integration.md phase 2, task-82.2, src/runtime/integrator.ts; version 12
  // because task-57.12 took 11): one row per queued integration of an approved head. phase is its state (queued, merging, verifying, landing, or a terminal one);
  // the verify_* columns identify the running verification process group for crash recovery. At most one open row
  // per task.
  12: `
    CREATE TABLE IF NOT EXISTS integrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, branch TEXT NOT NULL, head_sha TEXT NOT NULL,
      base_sha TEXT, candidate_sha TEXT, phase TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
      verify_pid INTEGER, verify_start TEXT, verify_boot TEXT,
      queued_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, outcome TEXT, detail TEXT, log_path TEXT);
    CREATE INDEX IF NOT EXISTS integrations_task ON integrations(task_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS integrations_one_open_per_task ON integrations(task_id)
      WHERE phase IN ('queued', 'merging', 'verifying', 'landing');
  `,
  // Polls (docs/design/autonomy.md Decision 5): a question's choices; the router sends it as a native Telegram poll.
  13: (sql) => { addColumn(sql, 'outbox', 'options_json', 'TEXT'); },
  // Idle with open goals (docs/design/autonomy.md Decision 18.3, src/runtime/idle.ts): one row per interval, written
  // by the dispatcher pass on change; ended_at NULL while it lasts.
  14: `
    CREATE TABLE IF NOT EXISTS idle_intervals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, ended_at TEXT, reason TEXT NOT NULL,
      detail_json TEXT, open_goals INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idle_intervals_ended ON idle_intervals(ended_at);
  `,
  // Task outcome records (docs/design/autonomy.md Decision 19, src/runtime/outcomes.ts): one row per task that reached
  // a terminal status, written once by the dispatcher pass; aggregates are computed on read.
  15: `
    CREATE TABLE IF NOT EXISTS task_outcomes (
      task_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, recorded_at TEXT NOT NULL, started_at TEXT, ended_at TEXT NOT NULL,
      wall_ms INTEGER NOT NULL, tokens INTEGER NOT NULL, attempts INTEGER NOT NULL, repair_cycles INTEGER NOT NULL,
      holds INTEGER NOT NULL, questions INTEGER NOT NULL, integration_retries INTEGER NOT NULL, model TEXT, data_json TEXT);
    CREATE INDEX IF NOT EXISTS task_outcomes_recorded ON task_outcomes(recorded_at);
  `,
  // Jobs (docs/design/autonomy.md Decision 18.1, src/runtime/jobs.ts): one row per queued run of a job task's
  // command. pid/proc_start/boot_id identify the detached job shim, so a restarted dispatcher adopts it. At most one
  // active row per task.
  16: `
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, spec_json TEXT NOT NULL, sha TEXT, state TEXT NOT NULL,
      pid INTEGER, proc_start TEXT, boot_id TEXT, not_before TEXT, queued_at TEXT NOT NULL, started_at TEXT, ended_at TEXT,
      exit_code INTEGER, signal TEXT, stop_reason TEXT, log_tail TEXT, result TEXT, attempt INTEGER NOT NULL DEFAULT 1, close_on_cancel INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS jobs_task ON jobs(task_id, queued_at);
    CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_active_per_task ON jobs(task_id)
      WHERE state IN ('queued', 'starting', 'running', 'collecting');
  `,
  // Owner poll votes (docs/design/autonomy.md Decision 20, src/runtime/goal-intake.ts): one row per poll_answer whose
  // sender passed isOwner, inserted only by the Telegram gateway. message_id is the poll message (a tg_messages row);
  // option_ids the chosen indexes, comma-separated (empty: the vote was retracted).
  17: `
    CREATE TABLE IF NOT EXISTS poll_votes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, poll_id TEXT NOT NULL, message_id INTEGER NOT NULL, user_id TEXT NOT NULL,
      option_ids TEXT NOT NULL, at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS poll_votes_message ON poll_votes(message_id, id);
  `,
  // Multi-choice polls (task-175): 1 when a question's poll allows several answers; options_json stays a string array.
  18: (sql) => { addColumn(sql, 'outbox', 'poll_multiple', 'INTEGER NOT NULL DEFAULT 0'); },
  // Files sent after a notification's text (task-177, `notify enqueue --file`): a JSON array of checked absolute paths.
  19: (sql) => { addColumn(sql, 'outbox', 'files_json', 'TEXT'); },
  // Process experiments (docs/design/autonomy.md Decision 29, src/runtime/experiments.ts): one row per time-boxed control
  // change, with the baseline computed at its start. reported_at NULL: running, or its result not handed over yet.
  20: `
    CREATE TABLE IF NOT EXISTS experiments (
      id TEXT PRIMARY KEY, task_id TEXT, changes_json TEXT NOT NULL, revision INTEGER NOT NULL, reason TEXT NOT NULL, note TEXT,
      metric TEXT NOT NULL, threshold TEXT NOT NULL, landed INTEGER NOT NULL, baseline_landed INTEGER NOT NULL,
      baseline_json TEXT NOT NULL, started_at TEXT NOT NULL, state TEXT NOT NULL, numbers_json TEXT, detail TEXT,
      finished_at TEXT, reported_at TEXT);
  `,
  // The chat a message id belongs to (docs/design/minions-server.md S2): every chat counts from 1. NULL: the project's own bot's chat.
  21: (sql) => { addColumn(sql, 'tg_messages', 'chat_id', 'TEXT'); },
};

let warningFilterInstalled = false;
/** Drops only the node:sqlite ExperimentalWarning (Node 22.x); every other warning passes through. */
function suppressSqliteWarning(): void {
  if (warningFilterInstalled) return;
  warningFilterInstalled = true;
  const original = process.emitWarning.bind(process) as (...a: unknown[]) => void;
  (process as { emitWarning: unknown }).emitWarning = (warning: unknown, ...rest: unknown[]) => {
    const msg = typeof warning === 'string' ? warning : warning instanceof Error ? warning.message : '';
    const type = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: string } | undefined)?.type
      ?? (warning instanceof Error ? warning.name : undefined);
    if (type === 'ExperimentalWarning' && /sqlite/i.test(msg)) return;
    original(warning, ...rest);
  };
}

export function loadSqlite(): typeof import('node:sqlite') {
  suppressSqliteWarning();
  const mod = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined;
  if (!mod) throw new MinionsError('INCOMPATIBLE_RUNTIME', 'node:sqlite is unavailable in this Node.js build.', 'Use Node.js >= 22.13.');
  return mod;
}

const nowIso = () => new Date().toISOString();

/** busy_timeout for every connection, and the time budget for retrying the WAL switch. */
const BUSY_TIMEOUT_MS = 5000;
/** SQLITE_BUSY (primary result code 5, any extended code) as thrown by node:sqlite. */
export const isBusy = (e: unknown): boolean => {
  const code = (e as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && (code & 0xff) === 5;
};
const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * Takes the exclusive lock kept in `file`: a SQLite transaction, which the system ends with its process, so a holder that
 * died never keeps it (a pid file could name a reused pid). Null: held elsewhere. Returns the release.
 */
export function takeFileLock(file: string, waitMs = 0): (() => void) | null {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new (loadSqlite().DatabaseSync)(file);
  try { db.exec(`PRAGMA busy_timeout = ${waitMs}`); db.exec('BEGIN EXCLUSIVE'); } catch (e) {
    db.close();
    if (isBusy(e)) return null;
    throw e;
  }
  return () => db.close();
}

/** Whether a process with this pid exists (EPERM: exists, owned by someone else). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * `start`: the holder's process start time (/proc/<pid>/stat field 22, clock ticks since boot) when it
 * could be read. With it a reused pid (a tmux client, `minions coordinator sync`) is never the holder.
 */
export interface CoordinatorLock { pid: number; session: string; acquiredAt: string; start?: string }

/**
 * The session supervisor lock (meta `supervisor_lock`, docs/design/coordinator-sessions.md decision 7): holder pid,
 * its process start time (null when unreadable), the boot it ran in, and when it was taken.
 */
export interface SupervisorLock { pid: number; start: string | null; bootId: string | null; at: string }

/** The holder of the leases the autopilot dispatcher claims (docs/design/autonomy.md Decision 1): never the coordinator's own workers. */
export const DISPATCH_HOLDER = 'dispatcher';

/** Meta rows of the deterministic background processes' locks (same liveness rules): the session supervisor and the dispatcher. */
export type ProcessLockKey = 'supervisor_lock' | 'dispatcher_lock';
/**
 * The detached runtime helpers: their lock row and the `minions` command that runs them (doctor's orphan check, the
 * host upgrade and state restore use this one table). Their liveness check is state-backup.ts helperAlive.
 */
export type HelperKind = 'supervisor' | 'dispatcher';
export interface HelperLock { kind: HelperKind; key: ProcessLockKey; command: string }
export const HELPER_LOCKS: readonly HelperLock[] = [
  { kind: 'supervisor', key: 'supervisor_lock', command: 'coordinator supervise' },
  { kind: 'dispatcher', key: 'dispatcher_lock', command: 'work dispatch' },
];
export const helperLock = (kind: HelperKind): HelperLock => HELPER_LOCKS.find((h) => h.kind === kind)!;
/** The routine pass lock: holder pid, its process start time (null when unreadable) and when it was taken. */
export interface RoutineLock { pid: number; start: string | null; at: string }

/** A durable drain request (`minions pause --starts --drain`): workers wind down to a checkpoint and return partial. */
export interface DrainRequest { reason: string; requestedAt: string; eventId: number }
/**
 * How the drain hook tied a delivered notice to a lease: `only` (the single active lease of the role),
 * `transcript` (the lease marker in the subagent's own transcript), `role` (fallback: every active lease
 * of the role, when neither identifies it).
 */
export type DrainNoticeVia = 'only' | 'transcript' | 'role';
/** A `drain-notice` event: the drain hook delivered the notice of drain `eventId` to a worker under `leaseId`. */
export interface DrainNotice { id: number; at: string; taskId: string | null; leaseId: string; eventId: number; agentId: string; agentType: string; tool: string; via: DrainNoticeVia }
type EventRow = { id: number; at: string; task_id: string | null; data_json: string | null };
const drainNoticeOf = (r: EventRow): DrainNotice[] => {
  let d: Record<string, unknown> | null = null;
  try { d = r.data_json ? JSON.parse(r.data_json) as Record<string, unknown> : null; } catch { /* not a notice payload */ }
  if (!d || typeof d.leaseId !== 'string' || typeof d.eventId !== 'number') return [];
  const via = d.via === 'only' || d.via === 'transcript' ? d.via : 'role';
  return [{ id: r.id, at: r.at, taskId: r.task_id, leaseId: d.leaseId, eventId: d.eventId, agentId: String(d.agentId ?? ''), agentType: String(d.agentType ?? ''), tool: String(d.tool ?? ''), via }];
};

/** Options for opening a RuntimeDb. Production callers pass none; tests shorten the WAL retry budget. */
export interface RuntimeDbOptions {
  /** How long to retry the switch to WAL before failing (default BUSY_TIMEOUT_MS). */
  walRetryBudgetMs?: number;
}

function fileIdentity(path: string): { dev: number; ino: number } | null {
  try { const st = statSync(path); return { dev: st.dev, ino: st.ino }; } catch { return null; }
}

/**
 * The supervisor and dispatcher lock rows of a runtime DB, read-only (no migration, no write): for host-side checks
 * (doctor) of a live DB. Null when the DB does not exist or cannot be read.
 */
export function readProcessLocks(path: string): Record<ProcessLockKey, SupervisorLock | null> | null {
  let sql: DatabaseSync | undefined;
  try {
    statSync(path);
    sql = new (loadSqlite().DatabaseSync)(path, { readOnly: true });
    sql.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const get = (key: ProcessLockKey): SupervisorLock | null => {
      try {
        const row = sql!.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined;
        const l = row?.value ? JSON.parse(row.value) as SupervisorLock : null;
        return l && typeof l.pid === 'number' ? { pid: l.pid, start: l.start ?? null, bootId: l.bootId ?? null, at: String(l.at) } : null;
      } catch { return null; }
    };
    return { supervisor_lock: get('supervisor_lock'), dispatcher_lock: get('dispatcher_lock') };
  } catch { return null; } finally { try { sql?.close(); } catch { /* ignore */ } }
}

export class RuntimeDb {
  readonly path: string;
  readonly sql: DatabaseSync;
  private depth = 0;
  /** dev/ino of the file this connection opened (null for :memory: or when unreadable): see replacedOnDisk. */
  private readonly fileId: { dev: number; ino: number } | null;

  constructor(path = runtimePaths().db, opts: RuntimeDbOptions = {}) {
    this.path = path;
    const { DatabaseSync } = loadSqlite();
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    try {
      this.sql = new DatabaseSync(path);
    } catch (e) {
      throw new MinionsError('INTERNAL', `Cannot open runtime database ${path}: ${(e as Error).message}`);
    }
    this.sql.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (path !== ':memory:') this.enableWal(opts.walRetryBudgetMs ?? BUSY_TIMEOUT_MS);
    this.sql.exec('PRAGMA foreign_keys = ON');
    this.migrate();
    this.fileId = path === ':memory:' ? null : fileIdentity(path);
  }

  /**
   * Whether the path now names another file than the one this connection opened (a state restore renamed the DB
   * aside and swapped a backup in) or none at all. A long-running process keeps the old inode and would otherwise
   * see itself as lock holder in a DB nobody else reads. False when the identity is unknown.
   */
  replacedOnDisk(): boolean {
    if (!this.fileId) return false;
    const now = fileIdentity(this.path);
    return !now || now.dev !== this.fileId.dev || now.ino !== this.fileId.ino;
  }

  /**
   * Switches the database to WAL. The switch needs an exclusive lock and SQLite returns SQLITE_BUSY for it
   * at once, without calling the busy handler, so concurrent first opens of a fresh database failed with
   * "database is locked" (task-20.3). Retry with a short bounded backoff, then require WAL or fail loudly.
   * On a database already in WAL the pragma is a no-op that takes no write lock.
   *
   * When another connection holds a plain read lock, SQLite does call the busy handler, so a single attempt
   * could wait the whole busy_timeout after the budget was nearly spent: the budget really allowed about
   * budget + busy_timeout (5.4 s for a 300 ms budget, 7.7 s for the default under load; task-95). Each
   * attempt therefore waits at most what is left of the budget; busy_timeout is restored afterwards.
   */
  private enableWal(budgetMs: number): void {
    const deadline = Date.now() + budgetMs;
    let delay = 5;
    let last = '';
    for (;;) {
      try {
        this.sql.exec(`PRAGMA busy_timeout = ${Math.max(0, deadline - Date.now())}`);
        const mode = (this.sql.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: unknown } | undefined)?.journal_mode;
        if (String(mode).toLowerCase() === 'wal') { this.sql.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`); return; }
        last = `journal_mode is ${String(mode)}`;
      } catch (e) {
        if (!isBusy(e)) { this.sql.close(); throw e; }
        last = (e as Error).message;
      }
      if (Date.now() >= deadline) {
        this.sql.close();
        throw new MinionsError('INTERNAL', `Cannot switch runtime database ${this.path} to WAL mode: ${last}`,
          'Another process kept the database locked; retry, and check for a stuck minions process.');
      }
      sleepSync(Math.max(1, Math.min(delay + Math.floor(Math.random() * delay), deadline - Date.now())));
      delay = Math.min(delay * 2, 100);
    }
  }

  /**
   * Brings the schema up to date. An already-current database is checked with plain reads only: taking
   * the write lock (`BEGIN IMMEDIATE`) on every open made each read-mostly caller (state backup, status,
   * hooks) contend with live writers, and SQLite's busy handler is not fair (it sleeps and polls), so a
   * busy writer could starve an opener past busy_timeout and fail it with "database is locked" (task-20.2).
   */
  private migrate(): void {
    const tooNew = (current: number) => new MinionsError('INCOMPATIBLE_RUNTIME',
      `Runtime database schema ${current} is newer than this build supports (${SCHEMA_VERSION}).`,
      'Upgrade minions; do not downgrade a running installation.');
    if (this.schemaCurrent(tooNew)) return;
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.transaction(() => {
      const current = Number(this.getMeta('schema_version') ?? 0);
      if (current > SCHEMA_VERSION) throw tooNew(current);
      for (let v = current + 1; v <= SCHEMA_VERSION; v++) {
        const m = MIGRATIONS[v]!;
        if (typeof m === 'string') this.sql.exec(m); else m(this.sql);
        this.setMeta('schema_version', String(v));
      }
      this.sql.prepare('INSERT OR IGNORE INTO guard (id, count) VALUES (1, 0)').run();
    });
  }

  /** Read-only check in one read snapshot (no write lock): schema at SCHEMA_VERSION and the guard row present. Throws when newer. */
  private schemaCurrent(tooNew: (current: number) => MinionsError): boolean {
    this.sql.exec('BEGIN DEFERRED');
    try {
      const tables = new Set((this.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'guard')").all() as { name: string }[]).map((r) => r.name));
      if (!tables.has('meta')) return false;
      const current = Number(this.getMeta('schema_version') ?? 0);
      if (current > SCHEMA_VERSION) throw tooNew(current);
      return current === SCHEMA_VERSION && tables.has('guard') && this.sql.prepare('SELECT 1 FROM guard WHERE id = 1').get() !== undefined;
    } finally {
      this.sql.exec('COMMIT');
    }
  }

  close(): void { if (this.sql.isOpen) this.sql.close(); }

  /** Runs fn in a BEGIN IMMEDIATE transaction (nested calls join the outer one). */
  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.sql.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const out = fn();
      this.sql.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.sql.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    } finally {
      this.depth--;
    }
  }

  all<T>(query: string, ...params: SQLInputValue[]): T[] { return this.sql.prepare(query).all(...params) as T[]; }
  get<T>(query: string, ...params: SQLInputValue[]): T | undefined { return this.sql.prepare(query).get(...params) as T | undefined; }
  exec(query: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const r = this.sql.prepare(query).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  getMeta(key: string): string | undefined { return this.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)?.value; }
  setMeta(key: string, value: string): void { this.exec('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value); }
  deleteMeta(key: string): void { this.exec('DELETE FROM meta WHERE key = ?', key); }
  /** The group whose topic the gateway serves; null: the project's own bot's chat. Every tg_messages lookup and row uses it. */
  telegramChat(): string | null { return this.getMeta('telegram_chat') ?? null; }
  setTelegramChat(chatId: number | null): void { if (chatId === null) this.deleteMeta('telegram_chat'); else this.setMeta('telegram_chat', String(chatId)); }

  getControl(key: string): string | undefined { return this.get<{ value: string }>('SELECT value FROM controls WHERE key = ?', key)?.value; }
  setControl(key: string, value: string): void { this.exec('INSERT INTO controls (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value); }

  paused(): { intake: boolean; starts: boolean } {
    return { intake: this.getControl('paused_intake') === '1', starts: this.getControl('paused_starts') === '1' };
  }
  setPaused(which: { intake?: boolean; starts?: boolean }): { intake: boolean; starts: boolean } {
    this.transaction(() => {
      if (which.intake !== undefined) this.setControl('paused_intake', which.intake ? '1' : '0');
      if (which.starts !== undefined) this.setControl('paused_starts', which.starts ? '1' : '0');
      this.addEvent('controls', null, which);
    });
    return this.paused();
  }

  /** The last `controls` event that set intake or starts (lets `minions upgrade` tell its own pause from the user's). */
  lastPauseChange(which: 'intake' | 'starts'): PauseChange | null {
    for (const r of this.all<{ id: number; at: string; data_json: string | null }>("SELECT id, at, data_json FROM events WHERE kind = 'controls' ORDER BY id DESC")) {
      let d: Record<string, unknown> | null = null;
      try { d = r.data_json ? JSON.parse(r.data_json) as Record<string, unknown> : null; } catch { /* not a controls payload */ }
      if (d && typeof d[which] === 'boolean') return { id: r.id, at: r.at, value: d[which] as boolean };
    }
    return null;
  }
  pauseChanges(): { intake: PauseChange | null; starts: PauseChange | null } {
    return { intake: this.lastPauseChange('intake'), starts: this.lastPauseChange('starts') };
  }

  // Drain request (controls row `drain`; the flag file is kept in step by src/runtime/drain.ts)
  drain(): DrainRequest | null {
    const v = this.getControl('drain');
    if (!v) return null;
    try { return JSON.parse(v) as DrainRequest; } catch { return null; }
  }
  /** Records a drain request; an active one is kept as is (same eventId), so a repeated request is a no-op. */
  setDrain(reason: string): DrainRequest {
    return this.transaction(() => {
      const cur = this.drain();
      if (cur) return cur;
      const requestedAt = nowIso();
      const eventId = this.addEvent('drain-request', null, { reason, requestedAt });
      const d: DrainRequest = { reason, requestedAt, eventId };
      this.setControl('drain', JSON.stringify(d));
      return d;
    });
  }
  /** Clears the drain request; returns the cleared one (null when none was active). */
  clearDrain(by: string): DrainRequest | null {
    return this.transaction(() => {
      const cur = this.drain();
      if (!cur) return null;
      this.exec("DELETE FROM controls WHERE key = 'drain'");
      this.exec("DELETE FROM meta WHERE key LIKE 'drain_hits:%'");
      this.addEvent('drain-cleared', null, { by, eventId: cur.eventId });
      return cur;
    });
  }
  /**
   * Records that the drain hook delivered the notice of the active drain `eventId` to a worker under
   * `lease` (task-3.10). The hook writes it only on an agent's first call of a drain, never per call.
   */
  recordDrainNotice(lease: { id: string; task_id: string }, n: { eventId: number; agentId: string; agentType: string; tool: string; via: DrainNoticeVia }): number {
    return this.addEvent('drain-notice', lease.task_id, { leaseId: lease.id, eventId: n.eventId, agentId: n.agentId, agentType: n.agentType, tool: n.tool, via: n.via });
  }
  /**
   * Whether this lease received the notice of a drain that was active when it was delivered: a
   * `drain-notice` event for the lease naming a recorded `drain-request`. A drain the lease merely
   * spanned (requested and cleared between two of its tool calls) never reached it and does not count.
   */
  drainNoticeReceived(lease: { id: string; task_id: string }): boolean {
    return this.drainNotices(lease.task_id).some((n) => n.leaseId === lease.id &&
      !!this.get<{ id: number }>("SELECT id FROM events WHERE id = ? AND kind = 'drain-request'", n.eventId));
  }
  /** The `drain-notice` events of a task, oldest first. */
  drainNotices(taskId: string): DrainNotice[] {
    return this.all<EventRow>("SELECT id, at, task_id, data_json FROM events WHERE kind = 'drain-notice' AND task_id = ? ORDER BY id", taskId).flatMap(drainNoticeOf);
  }
  /** The most recent delivered drain notice of any lease (`minions status`: shows the hook fired in a subagent). */
  lastDrainNotice(): DrainNotice | null {
    const r = this.get<EventRow>("SELECT id, at, task_id, data_json FROM events WHERE kind = 'drain-notice' ORDER BY id DESC LIMIT 1");
    return r ? drainNoticeOf(r)[0] ?? null : null;
  }
  /** Counts one drain-hook hit for a worker (per drain request); returns the new count. */
  drainHit(eventId: number, worker: string): number {
    return this.transaction(() => {
      const key = `drain_hits:${eventId}:${worker}`;
      const n = Number(this.getMeta(key) ?? 0) + 1;
      this.setMeta(key, String(n));
      return n;
    });
  }

  /** `at`: the event time (default now; the routine pass passes its injected clock). */
  addEvent(kind: string, taskId: string | null, data?: unknown, at?: string): number {
    return this.exec('INSERT INTO events (at, kind, task_id, data_json) VALUES (?, ?, ?, ?)',
      at ?? nowIso(), kind, taskId, data === undefined ? null : JSON.stringify(data)).lastInsertRowid;
  }
  /** The newest event of a kind (the routine pass reads its last run). */
  lastEventOfKind(kind: string): { id: number; at: string; kind: string; data: unknown } | null {
    const r = this.get<{ id: number; at: string; kind: string; data_json: string | null }>('SELECT * FROM events WHERE kind = ? ORDER BY id DESC LIMIT 1', kind);
    if (!r) return null;
    let data: unknown = null;
    try { data = r.data_json ? JSON.parse(r.data_json) : null; } catch { data = null; }
    return { id: r.id, at: r.at, kind: r.kind, data };
  }
  /** Events of a kind at or after `since` (ISO time), oldest first. */
  eventsOfKindSince(kind: string, since: string): { id: number; at: string; taskId: string | null; data: unknown }[] {
    return this.all<{ id: number; at: string; task_id: string | null; data_json: string | null }>('SELECT id, at, task_id, data_json FROM events WHERE kind = ? AND at >= ? ORDER BY id', kind, since)
      .map((r) => { let data: unknown = null; try { data = r.data_json ? JSON.parse(r.data_json) : null; } catch { /* unreadable */ } return { id: r.id, at: r.at, taskId: r.task_id, data }; });
  }
  lastEventId(): number { return this.get<{ id: number | null }>('SELECT MAX(id) AS id FROM events')?.id ?? 0; }
  events(taskId: string, kind?: string): { id: number; at: string; kind: string; data: unknown }[] {
    const rows = kind
      ? this.all<{ id: number; at: string; kind: string; data_json: string | null }>('SELECT * FROM events WHERE task_id = ? AND kind = ? ORDER BY id', taskId, kind)
      : this.all<{ id: number; at: string; kind: string; data_json: string | null }>('SELECT * FROM events WHERE task_id = ? ORDER BY id', taskId);
    return rows.map((r) => ({ id: r.id, at: r.at, kind: r.kind, data: r.data_json ? JSON.parse(r.data_json) : null }));
  }

  // Leases
  lease(id: string): Lease | undefined { return this.get<Lease>('SELECT * FROM leases WHERE id = ?', id); }
  activeLeases(): Lease[] { return this.all<Lease>("SELECT * FROM leases WHERE status = 'active' ORDER BY started_at"); }
  leases(opts: { taskId?: string; all?: boolean } = {}): Lease[] {
    const where: string[] = [], params: SQLInputValue[] = [];
    if (!opts.all) where.push("status = 'active'");
    if (opts.taskId) { where.push('task_id = ?'); params.push(opts.taskId); }
    return this.all<Lease>(`SELECT * FROM leases ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY started_at, rowid`, ...params);
  }

  // Evidence
  addEvidence(e: Omit<EvidenceRow, 'recorded_at'>): void {
    this.exec('INSERT INTO evidence (task_id, head_sha, kind, config_revision, outcome, details_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      e.task_id, e.head_sha, e.kind, e.config_revision, e.outcome, e.details_json, nowIso());
  }
  /** Evidence is always looked up by the current head SHA; older commits never satisfy a check. */
  evidenceFor(taskId: string, headSha: string, kind?: string, configRevision?: number): EvidenceRow[] {
    let q = 'SELECT * FROM evidence WHERE task_id = ? AND head_sha = ?';
    const p: SQLInputValue[] = [taskId, headSha];
    if (kind) { q += ' AND kind = ?'; p.push(kind); }
    if (configRevision !== undefined) { q += ' AND config_revision = ?'; p.push(configRevision); }
    return this.all<EvidenceRow>(q + ' ORDER BY recorded_at', ...p);
  }

  /** Every row of one kind for a task, any head, oldest first (e.g. the merge arm/disarm history). */
  evidenceOfKind(taskId: string, kind: string): EvidenceRow[] {
    return this.all<EvidenceRow>('SELECT * FROM evidence WHERE task_id = ? AND kind = ? ORDER BY recorded_at, rowid', taskId, kind);
  }

  // Repairs
  repairCycles(taskId: string): number { return this.get<{ cycles: number }>('SELECT cycles FROM repairs WHERE task_id = ?', taskId)?.cycles ?? 0; }
  incrementRepairs(taskId: string): number {
    this.exec('INSERT INTO repairs (task_id, cycles) VALUES (?, 1) ON CONFLICT(task_id) DO UPDATE SET cycles = cycles + 1', taskId);
    return this.repairCycles(taskId);
  }

  // Workflow position (task_stages)
  taskStage(taskId: string): TaskStageRow | undefined { return this.get<TaskStageRow>('SELECT * FROM task_stages WHERE task_id = ?', taskId); }
  setTaskStage(taskId: string, workflow: string, stages: unknown[], position: number): void {
    this.exec(`INSERT INTO task_stages (task_id, workflow, stages_json, position, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET workflow = excluded.workflow, stages_json = excluded.stages_json, position = excluded.position, updated_at = excluded.updated_at`,
      taskId, workflow, JSON.stringify(stages), position, nowIso());
  }

  // Change requests (upgrade and publish requests)
  changeRequest(id: string): ChangeRequestRow | undefined { return this.get<ChangeRequestRow>('SELECT * FROM change_requests WHERE id = ?', id); }
  /** Open requests (proposed, confirmed, failed: the owner may retry or reject a failed one); all: every status. Oldest first. */
  changeRequests(opts: { all?: boolean } = {}): ChangeRequestRow[] {
    return opts.all
      ? this.all<ChangeRequestRow>('SELECT * FROM change_requests ORDER BY created_at, id')
      : this.all<ChangeRequestRow>("SELECT * FROM change_requests WHERE status IN ('proposed', 'confirmed', 'failed') ORDER BY created_at, id");
  }
  /**
   * Stores a proposed request. Earlier open requests (proposed or failed) of the same kind become `expired`: the newer
   * one replaces them. Observations and file-task requests are independent: they never supersede each other.
   */
  addChangeRequest(r: { id: string; kind: ChangeRequestKind; payload: Record<string, unknown>; reason: string | null }): { row: ChangeRequestRow; expired: string[] } {
    return this.transaction(() => {
      const at = nowIso();
      const expired = r.kind === 'observation' || r.kind === 'file-task' ? [] : this.all<{ id: string }>("SELECT id FROM change_requests WHERE kind = ? AND status IN ('proposed', 'failed')", r.kind).map((x) => x.id);
      for (const id of expired) this.exec("UPDATE change_requests SET status = 'expired', detail = ?, updated_at = ? WHERE id = ?", `superseded by ${r.id}`, at, id);
      this.exec("INSERT INTO change_requests (id, kind, payload, reason, created_at, status, updated_at) VALUES (?, ?, ?, ?, ?, 'proposed', ?)",
        r.id, r.kind, JSON.stringify(r.payload), r.reason, at, at);
      this.addEvent('change-requested', null, { id: r.id, kind: r.kind, expired });
      return { row: this.changeRequest(r.id)!, expired };
    });
  }
  /**
   * Moves a request to a new status (the host reports its outcome). Allowed: proposed or failed -> confirmed, applied,
   * failed, rejected or expired; confirmed -> applied or failed; the same status again is a no-op. applied, rejected
   * and expired are final. Throws NOT_FOUND / CONFLICT.
   */
  setChangeRequestStatus(id: string, status: ChangeRequestStatus, detail: string | null = null): ChangeRequestRow {
    return this.transaction(() => {
      const row = this.changeRequest(id);
      if (!row) throw new MinionsError('NOT_FOUND', `No change request ${id}.`, 'List requests with `minions settings requests --all`.');
      if (row.status === status) {
        // An executor taking an owner-approved request (confirmed) records that it took it.
        if (status === 'confirmed' && detail !== null && detail !== row.detail) this.exec('UPDATE change_requests SET detail = ?, updated_at = ? WHERE id = ?', detail, nowIso(), id);
        return this.changeRequest(id)!;
      }
      const open = row.status === 'proposed' || row.status === 'failed';
      const ok = (open && status !== 'proposed') || (row.status === 'confirmed' && (status === 'applied' || status === 'failed'));
      if (!ok) throw new MinionsError('CONFLICT', `Change request ${id} is ${row.status}; it cannot become ${status}.`, 'List requests with `minions settings requests --all`.');
      this.exec('UPDATE change_requests SET status = ?, detail = ?, updated_at = ? WHERE id = ?', status, detail, nowIso(), id);
      this.addEvent('change-request', null, { id, from: row.status, to: status });
      return this.changeRequest(id)!;
    });
  }

  // Publications (local integrations)
  publication(taskId: string): PublicationRow | undefined { return this.get<PublicationRow>('SELECT * FROM publications WHERE task_id = ?', taskId); }
  /** Starts (or restarts) the publication of an approved head; a new head resets any earlier state. */
  upsertPublication(p: { task_id: string; branch: string; head_sha: string; mode: string; config_revision: number }): PublicationRow {
    this.exec(`INSERT INTO publications (task_id, branch, head_sha, mode, state, pr_url, error_code, error, config_revision, updated_at)
      VALUES (?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET branch = excluded.branch, head_sha = excluded.head_sha, mode = excluded.mode,
        state = 'pending', pr_url = NULL, error_code = NULL, error = NULL, config_revision = excluded.config_revision, updated_at = excluded.updated_at`,
      p.task_id, p.branch, p.head_sha, p.mode, p.config_revision, nowIso());
    return this.publication(p.task_id)!;
  }
  setPublicationState(taskId: string, state: PublicationState, x: { prUrl?: string | null; errorCode?: string | null; error?: string | null } = {}): PublicationRow {
    this.exec('UPDATE publications SET state = ?, pr_url = COALESCE(?, pr_url), error_code = ?, error = ?, updated_at = ? WHERE task_id = ?',
      state, x.prUrl ?? null, x.errorCode ?? null, x.error ?? null, nowIso(), taskId);
    return this.publication(taskId)!;
  }

  // Human approvals, bound to a head SHA (a new commit needs a new approval).
  addApproval(a: { task_id: string; scope: string; head_sha: string; approved_by: string | null; note: string | null; signature?: string | null }): ApprovalRow {
    const id = this.exec('INSERT INTO approvals (task_id, scope, head_sha, approved_by, note, recorded_at, signature) VALUES (?, ?, ?, ?, ?, ?, ?)',
      a.task_id, a.scope, a.head_sha, a.approved_by, a.note, nowIso(), a.signature ?? null).lastInsertRowid;
    return this.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', id)!;
  }
  /** Every approval row for one head, newest first (the runtime verifies their signatures; rows are not trusted). */
  approvals(taskId: string, scope: string, headSha: string): ApprovalRow[] {
    return this.all<ApprovalRow>('SELECT * FROM approvals WHERE task_id = ? AND scope = ? AND head_sha = ? ORDER BY id DESC', taskId, scope, headSha);
  }
  approval(taskId: string, scope: string, headSha: string): ApprovalRow | undefined {
    return this.get<ApprovalRow>('SELECT * FROM approvals WHERE task_id = ? AND scope = ? AND head_sha = ? ORDER BY id DESC LIMIT 1', taskId, scope, headSha);
  }

  /** IdempotencyStore backed by the `idempotency` table (for the backlog adapter). */
  readonly idempotency: IdempotencyStore = {
    get: (key) => this.get<{ task_id: string }>('SELECT task_id FROM idempotency WHERE key = ?', key)?.task_id,
    put: (key, taskId) => {
      const existing = this.idempotency.get(key);
      if (existing !== undefined && existing !== taskId) {
        throw new MinionsError('CONFLICT', `Idempotency key ${key} already maps to ${existing}.`);
      }
      this.exec('INSERT OR IGNORE INTO idempotency (key, task_id) VALUES (?, ?)', key, taskId);
    },
  };

  // Coordinator lock (meta row `coordinator_lock`)
  coordinatorLock(): CoordinatorLock | undefined {
    const v = this.getMeta('coordinator_lock');
    return v ? (JSON.parse(v) as CoordinatorLock) : undefined;
  }
  /**
   * Acquires the project coordinator lock; CONFLICT if another live holder has it. Re-entrant for the
   * same pid+session and process start time. A holder that is not `alive` (crashed wrapper, reused pid)
   * is taken over. Same pid and session but a different recorded start time (both known) is a reused
   * pid, i.e. a new holder: it gets a fresh `acquiredAt` and a `coordinator-lock` event, so a restart
   * watching (pid, acquiredAt) sees the handover (task-40). No live process can share our pid, so no
   * liveness check is needed for it.
   */
  acquireCoordinatorLock(session: string, pid = process.pid, alive: (pid: number, lock?: CoordinatorLock) => boolean = pidAlive, start?: string | null): CoordinatorLock {
    return this.transaction(() => {
      const cur = this.coordinatorLock();
      const samePid = !!cur && cur.pid === pid && cur.session === session;
      const reentrant = samePid && !(cur!.start && start && cur!.start !== start);
      if (cur && !samePid && alive(cur.pid, cur)) {
        throw new MinionsError('CONFLICT', `Another coordinator holds the project lock (pid ${cur.pid}, session ${cur.session}, since ${cur.acquiredAt}).`,
          'Attach to the existing coordinator (minions start) instead of launching a second one.', cur);
      }
      const lock: CoordinatorLock = { pid, session, acquiredAt: reentrant ? cur!.acquiredAt : nowIso(), ...(start ? { start } : {}) };
      this.setMeta('coordinator_lock', JSON.stringify(lock));
      if (!reentrant) this.addEvent('coordinator-lock', null, { ...lock, replaced: cur ?? null });
      return lock;
    });
  }
  /**
   * The routine pass lock (meta row `routine_lock`, {pid, start, at}): taken only when no live holder has it. A
   * holder whose pid is gone, or whose recorded start time differs from the pid's current one (a reused pid), is
   * taken over. Returns the lock taken, or null with the live holder left in place.
   */
  acquireRoutineLock(pid: number, start: string | null, alive: (l: RoutineLock) => boolean, now: Date = new Date()): RoutineLock | null {
    return this.transaction(() => {
      const raw = this.getMeta('routine_lock');
      let cur: RoutineLock | null = null;
      try { cur = raw ? JSON.parse(raw) as RoutineLock : null; } catch { cur = null; }
      if (cur && !(cur.pid === pid && cur.start === start) && alive(cur)) return null;
      const lock: RoutineLock = { pid, start, at: now.toISOString() };
      this.setMeta('routine_lock', JSON.stringify(lock));
      return lock;
    });
  }
  releaseRoutineLock(lock: RoutineLock): boolean {
    return this.transaction(() => {
      const raw = this.getMeta('routine_lock');
      let cur: RoutineLock | null = null;
      try { cur = raw ? JSON.parse(raw) as RoutineLock : null; } catch { cur = null; }
      if (!cur || cur.pid !== lock.pid || cur.at !== lock.at) return false;
      this.deleteMeta('routine_lock');
      return true;
    });
  }
  routineLock(): RoutineLock | null {
    try { const v = this.getMeta('routine_lock'); return v ? JSON.parse(v) as RoutineLock : null; } catch { return null; }
  }
  /**
   * The session supervisor lock (meta row `supervisor_lock`; src/runtime/supervisor.ts). Taken in one IMMEDIATE
   * transaction, so it is never seen half-written, and only when no live holder has it: `alive` decides (pid, start
   * time, boot and command line), so a reused pid never keeps a stale lock. Returns the lock taken, or null with the
   * live holder left in place. An unreadable row counts as no lock.
   */
  acquireSupervisorLock(me: Omit<SupervisorLock, 'at'>, alive: (l: SupervisorLock) => boolean, now: Date = new Date(), key: ProcessLockKey = 'supervisor_lock'): SupervisorLock | null {
    return this.transaction(() => {
      const cur = this.supervisorLock(key);
      if (cur && !(cur.pid === me.pid && cur.start === me.start && cur.bootId === me.bootId) && alive(cur)) return null;
      const lock: SupervisorLock = { pid: me.pid, start: me.start, bootId: me.bootId, at: now.toISOString() };
      this.setMeta(key, JSON.stringify(lock));
      if (!cur || cur.pid !== lock.pid || cur.start !== lock.start) this.addEvent(key.replace('_', '-'), null, { ...lock, replaced: cur });
      return lock;
    });
  }
  /** Drops the lock only when `lock` still is the holder (same pid and time taken). */
  releaseSupervisorLock(lock: Pick<SupervisorLock, 'pid' | 'at'>, key: ProcessLockKey = 'supervisor_lock'): boolean {
    return this.transaction(() => {
      const cur = this.supervisorLock(key);
      if (!cur || cur.pid !== lock.pid || cur.at !== lock.at) return false;
      this.deleteMeta(key);
      return true;
    });
  }
  supervisorLock(key: ProcessLockKey = 'supervisor_lock'): SupervisorLock | null {
    try {
      const v = this.getMeta(key);
      const l = v ? JSON.parse(v) as SupervisorLock : null;
      return l && typeof l.pid === 'number' ? { pid: l.pid, start: l.start ?? null, bootId: l.bootId ?? null, at: String(l.at) } : null;
    } catch { return null; }
  }
  releaseCoordinatorLock(session: string, pid = process.pid): boolean {
    return this.transaction(() => {
      const cur = this.coordinatorLock();
      if (!cur || cur.pid !== pid || cur.session !== session) return false;
      this.deleteMeta('coordinator_lock');
      return true;
    });
  }
}

export const openDb = (path?: string, opts?: RuntimeDbOptions) => new RuntimeDb(path, opts);
