// Opening the runtime DB: migrations from every older schema that had a rule of its own, and (task-20.2) an
// already-current DB opened with reads only. It used to run `BEGIN IMMEDIATE` in migrate() on every open, so a state
// backup (or any reader) opened while another process kept committing could fail with "database is locked".
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { verifyAnyApproval } from '../../src/core/approval.js';
import { RuntimeDb, SCHEMA_VERSION } from '../../src/runtime/db.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { createStateBackup } from '../../src/runtime/state-backup.js';
import { approvalKeys, tmp } from './fixtures.js';

const HEAD = 'a'.repeat(40);
const LEASE = "INSERT INTO leases (id, task_id, role, attempt, config_revision, started_at, status) VALUES ('lease-x','task-1','engineer',1,1,'2026-01-01T00:00:00Z','ended');";
const raw = <T>(path: string, fn: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(path); try { return fn(db); } finally { db.close(); } };
const open = <T>(path: string, fn: (db: RuntimeDb) => T): T => { const db = new RuntimeDb(path); try { return fn(db); } finally { db.close(); } };
const paths = () => runtimePaths({ MINIONS_STATE_DIR: join(tmp('minions-open-'), 'state') } as NodeJS.ProcessEnv);
/** A DB this build created, with `sql` rolling its schema back to what `version` had (and planting rows to keep). */
function older(version: number, sql: string): string {
  const path = paths().db;
  open(path, () => undefined);
  raw(path, (db) => { db.exec(sql); db.exec(`UPDATE meta SET value = '${version}' WHERE key = 'schema_version'`); });
  return path;
}
const V1 = `DROP TABLE publications; DROP TABLE approvals; ALTER TABLE leases DROP COLUMN harness; ${LEASE}`;
const table = (db: RuntimeDb, name: string) => db.get<{ type: string }>('SELECT type FROM sqlite_master WHERE name = ?', name)?.type;

describe('runtime DB upgrade from an older schema', () => {
  it.each<[string, number, string, (db: RuntimeDb) => void]>([
    ['1: adds publications and approvals', 1, V1, (db) => {
      expect(db.lease('lease-x')).toBeDefined();
      expect([table(db, 'publications'), table(db, 'approvals')]).toEqual(['table', 'table']);
    }],
    ['2: adds approvals.signature; the unsigned rows stay and never verify', 2, `ALTER TABLE approvals DROP COLUMN signature; ALTER TABLE leases DROP COLUMN harness;
      INSERT INTO approvals (task_id, scope, head_sha, approved_by, note, recorded_at) VALUES ('task-1', 'publish', '${HEAD}', 'user', NULL, '2026-01-01T00:00:00Z')`, (db) => {
      const rows = db.approvals('task-1', 'publish', HEAD);
      expect(rows).toMatchObject([{ approved_by: 'user', signature: null }]);
      expect(verifyAnyApproval(rows.map((r) => r.signature), approvalKeys().publicKeyPem, { taskId: 'task-1', head: HEAD }))
        .toMatchObject({ ok: false, reason: expect.stringMatching(/no host-signed approval/) });
    }],
    ['3: adds outbox, task_stages, leases.harness and the events index', 3, `DROP INDEX events_kind_at; DROP TABLE outbox; DROP TABLE task_stages; ALTER TABLE leases DROP COLUMN harness; ${LEASE}
      INSERT INTO events (kind, task_id, data_json, at) VALUES ('note', 'task-1', '{"before":"upgrade"}', '2026-01-01T00:00:00Z');
      INSERT INTO approvals (task_id, scope, head_sha, approved_by, note, recorded_at, signature) VALUES ('task-1', 'publish', '${HEAD}', 'owner', NULL, '2026-01-01T00:00:00Z', 'sig')`, (db) => {
      expect(db.lease('lease-x')).toBeDefined();
      expect(db.events('task-1', 'note')).toEqual([expect.objectContaining({ data: { before: 'upgrade' } })]);
      expect(db.approvals('task-1', 'publish', HEAD)).toMatchObject([{ signature: 'sig' }]);
      expect(['outbox', 'outbox_pending', 'task_stages', 'events_kind_at'].map((n) => table(db, n))).toEqual(['table', 'index', 'table', 'index']);
    }],
    // As the old migration 6 left it; a new DB has no such table (Decision 8).
    ['6: keeps an old role_proposals table', 6, `CREATE TABLE role_proposals (id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL, created_at TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL, applied_revision INTEGER);
      CREATE INDEX role_proposals_name ON role_proposals(name, state); ALTER TABLE leases DROP COLUMN harness;
      INSERT INTO role_proposals (id, name, json, created_at, state, updated_at) VALUES ('rp-1', 'qa', '{}', 'now', 'proposed', 'now')`, (db) => {
      expect(db.get('SELECT count(*) AS c FROM role_proposals')).toEqual({ c: 1 });
    }],
    ['7: adds change_requests', 7, "DROP TABLE change_requests; INSERT INTO controls (key, value) VALUES ('paused_starts', '1')", (db) => {
      expect(db.paused().starts).toBe(true);
      expect(db.all<{ name: string }>('PRAGMA table_info(change_requests)').map((c) => c.name)).toEqual(['id', 'kind', 'payload', 'reason', 'created_at', 'status', 'updated_at', 'detail']);
    }],
  ])('schema %s', (_what, version, sql, check) => {
    const path = older(version, sql);
    for (let i = 0; i < 2; i++) open(path, (db) => { expect(db.getMeta('schema_version')).toBe(String(SCHEMA_VERSION)); check(db); }); // reopening changes nothing
  });

  it('a new DB has the current schema and no role_proposals; a meta table without schema_version and a missing guard row are migrated', () => {
    const path = paths().db;
    open(path, (db) => { expect(db.getMeta('schema_version')).toBe(String(SCHEMA_VERSION)); expect(table(db, 'role_proposals')).toBeUndefined(); });
    raw(path, (db) => db.exec('DELETE FROM guard'));
    open(path, (db) => expect(db.get('SELECT count(*) AS c FROM guard WHERE id = 1')).toEqual({ c: 1 }));
    const bare = join(tmp(), 'minions.db');
    raw(bare, (db) => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'));
    open(bare, (db) => expect(db.getMeta('schema_version')).toBe(String(SCHEMA_VERSION)));
  });

  it('a failing migration rolls back completely and leaves the v1 database intact', () => {
    const path = older(1, `${V1} CREATE TABLE approvals (junk TEXT)`); // incompatible: the v2 index on approvals(scope) cannot be created
    expect(() => new RuntimeDb(path)).toThrow();
    raw(path, (db) => {
      expect(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({ value: '1' });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='publications'").get()).toBeUndefined();
      expect(db.prepare("SELECT id FROM leases WHERE id='lease-x'").get()).toBeTruthy();
    });
  });
});

describe('runtime DB open while another connection holds the write lock', () => {
  /** Before the fix these blocked for the whole busy_timeout (5 s) and then threw "database is locked". */
  async function underWriteLock(path: string, fn: () => unknown): Promise<void> {
    const other = new DatabaseSync(path);
    other.exec("BEGIN IMMEDIATE; INSERT INTO events (kind, task_id, data_json, at) VALUES ('held', NULL, NULL, 'now')");
    const started = Date.now();
    try { await fn(); expect(Date.now() - started).toBeLessThan(2000); } finally { other.exec('ROLLBACK'); other.close(); }
  }

  it('an already-current DB opens with reads only, and a state backup (VACUUM INTO) is taken', async () => {
    const p = paths();
    open(p.db, () => undefined);
    await underWriteLock(p.db, () => open(p.db, (db) => { expect(db.getMeta('schema_version')).toBe(String(SCHEMA_VERSION)); expect(db.activeLeases()).toEqual([]); }));
    await underWriteLock(p.db, async () => expect((await createStateBackup(p, join(tmp('minions-open-out-'), 'state.tar.gz'))).schemaVersion).toBe(SCHEMA_VERSION));
  });

  it('a newer schema than the build supports is refused', async () => {
    const path = older(SCHEMA_VERSION + 1, '');
    await underWriteLock(path, () => expect(() => new RuntimeDb(path)).toThrow(expect.objectContaining({ code: 'INCOMPATIBLE_RUNTIME', message: expect.stringMatching(/newer than this build supports/) })));
  });
});
