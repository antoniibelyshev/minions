// task-20.2 QA: the read-only "schema current" fast path must not skip real migrations.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { verifyAnyApproval } from '../../src/core/approval.js';
import { openDb, RuntimeDb, SCHEMA_VERSION } from '../../src/runtime/db.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { approvalKeys, tmp } from './fixtures.js';

const paths = (root: string) => runtimePaths({ MINIONS_STATE_DIR: join(root, 'state'), MINIONS_SECRETS_DIR: join(root, 'secrets'), MINIONS_WORKSPACE: join(root, 'ws') } as NodeJS.ProcessEnv);

describe('runtime DB upgrade from an older schema', () => {
  it('migrates a populated DB of each older schema, keeps its rows, and reopens unchanged', () => {
    const outbox = 'DROP INDEX outbox_pending; DROP TABLE outbox';
    const harness = 'ALTER TABLE leases DROP COLUMN harness';
    // Schema version -> what it did not have yet, rolled back from this build's schema.
    for (const [version, rollback] of Object.entries({
      1: `DROP TABLE publications; DROP TABLE approvals; ${harness}`,
      2: `ALTER TABLE approvals DROP COLUMN signature; ${harness}`,
      3: `${outbox}; DROP TABLE task_stages; ${harness}`,
      4: `DROP TABLE task_stages; ${harness}`,
      6: harness,
      7: 'DROP TABLE change_requests',
      8: 'DROP INDEX events_kind_at',
    })) {
      const file = join(tmp('minions-open-upgrade-'), 'minions.db');
      const shape = (db: RuntimeDb) => ({
        objects: db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map((o) => o.name),
        columns: ['leases', 'approvals', 'change_requests'].map((t) => db.all<{ name: string }>(`PRAGMA table_info(${t})`).map((c) => c.name).sort()),
      });
      const old = new RuntimeDb(file);
      const want = shape(old);
      old.exec("INSERT INTO leases (id, task_id, role, attempt, config_revision, started_at, status) VALUES ('lease-x', 'task-1', 'engineer', 1, 1, '2026-01-01T00:00:00Z', 'active')");
      old.addApproval({ task_id: 'task-1', scope: 'publish', head_sha: 'a'.repeat(40), approved_by: 'user', note: null });
      old.addEvent('keep', 'task-1', { before: 'upgrade' });
      old.setPaused({ starts: true });
      old.sql.exec(rollback);
      old.setMeta('schema_version', version);
      old.close();
      for (const round of ['upgrade', 'reopen']) {
        const db = new RuntimeDb(file);
        try {
          const at = `schema ${version}, ${round}`;
          expect(db.getMeta('schema_version'), at).toBe(String(SCHEMA_VERSION));
          expect(shape(db), at).toEqual(want);
          expect(db.lease('lease-x'), at).toMatchObject({ status: 'active', harness: null });
          expect(db.events('task-1', 'keep'), at).toEqual([expect.objectContaining({ data: { before: 'upgrade' } })]);
          expect(db.paused().starts, at).toBe(true);
          // An approval from before signatures is kept, and never verifies.
          const approvals = db.approvals('task-1', 'publish', 'a'.repeat(40));
          expect(approvals.map((a) => a.signature), at).toEqual(version === '1' ? [] : [null]);
          expect(verifyAnyApproval(approvals.map((a) => a.signature), approvalKeys().publicKeyPem, { taskId: 'task-1', head: 'a'.repeat(40) }), at).toMatchObject({ ok: false });
        } finally { db.close(); }
      }
    }
  });

  it('a new DB has no role_proposals table; an old DB that has one still opens and keeps it (Decision 8)', () => {
    const fresh = paths(tmp('minions-open-fresh-'));
    const db0 = openDb(fresh.db);
    try { expect(db0.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'role_proposals'")).toBeUndefined(); } finally { db0.close(); }

    const p = paths(tmp('minions-open-roleprop-'));
    openDb(p.db).close();
    const raw = new DatabaseSync(p.db);
    // A schema_version 6 DB as the old migration 6 left it: role_proposals with a row, no leases.harness yet.
    raw.exec(`CREATE TABLE role_proposals (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL, created_at TEXT NOT NULL,
      state TEXT NOT NULL, updated_at TEXT NOT NULL, applied_revision INTEGER);
      CREATE INDEX role_proposals_name ON role_proposals(name, state);
      INSERT INTO role_proposals (id, name, json, created_at, state, updated_at) VALUES ('rp-1', 'qa', '{}', 'now', 'proposed', 'now');
      ALTER TABLE leases DROP COLUMN harness;`);
    raw.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
    raw.close();
    const db = openDb(p.db);
    try {
      expect(db.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
      expect(db.get('SELECT count(*) AS c FROM role_proposals')).toEqual({ c: 1 });
    } finally { db.close(); }
  });

  it('migrates a DB with a meta table but no schema_version row', () => {
    const p = paths(tmp('minions-open-nometa-'));
    mkdirSync(dirname(p.db), { recursive: true });
    const raw = new DatabaseSync(p.db);
    raw.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    raw.close();
    const db = openDb(p.db);
    try { expect(db.getMeta('schema_version')).toBe(String(SCHEMA_VERSION)); } finally { db.close(); }
  });
});
