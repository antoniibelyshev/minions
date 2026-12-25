// task-20.2 QA: the read-only "schema current" fast path must not skip real migrations.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { openDb, SCHEMA_VERSION } from '../../src/runtime/db.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { tmp } from './fixtures.js';

const paths = (root: string) => runtimePaths({ MINIONS_STATE_DIR: join(root, 'state'), MINIONS_SECRETS_DIR: join(root, 'secrets'), MINIONS_WORKSPACE: join(root, 'ws') } as NodeJS.ProcessEnv);

describe('runtime DB upgrade from an older schema', () => {
  it('migrates a schema_version 3 DB (no outbox/task_stages/leases.harness) and keeps its data', () => {
    const p = paths(tmp('minions-open-upgrade-'));
    openDb(p.db).close();
    const raw = new DatabaseSync(p.db);
    raw.exec("INSERT INTO events (kind, task_id, data_json, at) VALUES ('keep', NULL, NULL, 'now')");
    raw.exec('DROP INDEX events_kind_at; DROP TABLE outbox; DROP TABLE task_stages; ALTER TABLE leases DROP COLUMN harness');
    raw.exec("UPDATE meta SET value = '3' WHERE key = 'schema_version'");
    raw.close();
    const db = openDb(p.db);
    try {
      expect(db.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
      for (const t of ['outbox', 'task_stages']) expect(db.get(`SELECT count(*) AS c FROM ${t}`)).toEqual({ c: 0 });
      expect(db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'events_kind_at'")).toBeDefined();
      expect(db.get<{ c: number }>("SELECT count(*) AS c FROM events WHERE kind = 'keep'")!.c).toBe(1);
    } finally { db.close(); }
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
