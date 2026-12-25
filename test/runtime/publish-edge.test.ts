import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RuntimeDb, SCHEMA_VERSION } from '../../src/runtime/db.js';
import { taskSlug, branchFor } from '../../src/runtime/worktree.js';
import { tmp } from './fixtures.js';

function openRaw(path: string) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  return new DatabaseSync(path);
}

describe('runtime db migration failures', () => {
  const v1Db = () => {
    const path = join(tmp(), 'minions.db');
    // Build a genuine v1 database with this build's own code, then roll its schema back.
    const db = new RuntimeDb(path);
    db.sql.exec('DROP TABLE publications; DROP TABLE approvals; ALTER TABLE leases DROP COLUMN harness');
    db.sql.prepare("INSERT INTO leases (id, task_id, role, attempt, config_revision, started_at, status) VALUES ('lease-x','task-1','engineer',1,1,'2026-01-01T00:00:00Z','ended')").run();
    db.setMeta('schema_version', '1');
    db.close();
    return path;
  };

  it('a failing migration rolls back completely and leaves the v1 database intact', () => {
    const path = v1Db();
    const raw = openRaw(path);
    raw.exec('CREATE TABLE approvals (junk TEXT)'); // incompatible: the v2 index on approvals(scope) cannot be created
    raw.close();
    expect(() => new RuntimeDb(path)).toThrow();
    const check = openRaw(path);
    expect((check.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }).value).toBe('1');
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name='publications'").get()).toBeUndefined();
    expect(check.prepare("SELECT id FROM leases WHERE id='lease-x'").get()).toBeTruthy();
    check.close();
  });

  it('a newer schema than the build supports fails clearly (old binary on a v2+ database)', () => {
    const path = join(tmp(), 'minions.db');
    const db = new RuntimeDb(path);
    db.setMeta('schema_version', String(SCHEMA_VERSION + 1));
    db.close();
    expect(() => new RuntimeDb(path)).toThrow(/newer than this build supports/);
  });
});

// Sensitive-path detection over the gate: publish-gate.test.ts (injected history); end to end: publish.test.ts.
describe('branch names', () => {
  it('hostile task id/title produce a safe branch slug', () => {
    for (const [id, title] of [['task-1', '--upload-pack=evil; rm -rf /'], ['../../x', 'a b..c~^:?*[\\ @{'], ['$(id)', '`x`\n-flag']] as const) {
      const b = branchFor(taskSlug(id, title));
      expect(b).toMatch(/^agent\/[a-z0-9][a-z0-9-]*$/);
    }
  });
});
