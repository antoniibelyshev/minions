// The unit/integration split (task-137.1): the list in test/tiers.ts stays exact, and the unit tier's
// subprocess guard is really installed (this file runs in the unit tier).
import cp, { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { INTEGRATION_TESTS, PROCESS_STATE_TESTS } from './tiers.js';

const ROOT = join(import.meta.dirname, '..');
// test/ and the in-repo packages' test dirs (packages/*/test, task-181), as the unit project includes them.
const TEST_DIRS = ['test', ...readdirSync(join(ROOT, 'packages')).map((p) => `packages/${p}/test`).filter((d) => existsSync(join(ROOT, d)))];
const ALL = TEST_DIRS.flatMap((dir) => (readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' }))
  .filter((f) => f.endsWith('.test.ts')).map((f) => relative(ROOT, join(ROOT, dir, f)).split('\\').join('/'))).sort();
const matches = (entry: string, file: string) => (entry.endsWith('/**') ? file.startsWith(entry.slice(0, -2)) : file === entry);

describe('test tiers', () => {
  it('every integration entry names existing test files, once', () => {
    expect(new Set(INTEGRATION_TESTS).size).toBe(INTEGRATION_TESTS.length);
    for (const entry of INTEGRATION_TESTS) expect(ALL.some((f) => matches(entry, f)), entry).toBe(true);
    for (const f of ALL) expect(INTEGRATION_TESTS.filter((e) => matches(e, f)).length, f).toBeLessThanOrEqual(1);
  });

  it('the integration tier stays small (task-137.2.8)', () => {
    // 2026-11-14: 61 entries (60 files, 736 tests, 147 s summed), down from 162 files / 3246 tests / 736 s on
    // 2026-10-30. Raising the cap is a decision: prefer a unit test on a fake (test/host/fs-git.ts, test/runtime/fake-git.ts).
    // 66 since 2026-12-24: team-landing.test.ts (task-215) needs real git, and usage-limit-e2e.test.ts landed beside it.
    // 67: checkout-layout.test.ts (task-217) needs real git worktrees, hooks and a remote.
    // 68: coordinator-ready-tmux.test.ts (task-261), which the owner asked to run in a real tmux session.
    // 69: gate-sandbox.test.ts (task-219) runs the verification gate under the real macOS Seatbelt.
    // 71: new-project.test.ts (task-232) and migrate-server.test.ts (task-228, goes with `upgrade --server`) need real git repositories.
    expect(INTEGRATION_TESTS.length).toBeLessThanOrEqual(71);
  });

  it('the unit tier stays within its size budget (task-249)', () => {
    // 30,700 lines on 2026-12-24. A size, not a time, so a loaded machine cannot fail it. Over budget: first merge or
    // delete tests that repeat a behaviour (docs/troubleshooting.md, "When a new test is worth adding"); raising it is a decision.
    // 36,000 since 2026-12-25: 34,957 on main; raised for task-307, a dedicated prune task brings it back with headroom.
    const unit = ALL.filter((f) => !INTEGRATION_TESTS.some((e) => matches(e, f)));
    const lines = unit.reduce((n, f) => n + readFileSync(join(ROOT, f), 'utf8').split('\n').length - 1, 0);
    expect(lines, `${unit.length} unit test files`).toBeLessThanOrEqual(36_000);
  });

  it('every process-state entry names one existing unit-tier file', () => {
    expect(new Set(PROCESS_STATE_TESTS).size).toBe(PROCESS_STATE_TESTS.length);
    for (const f of PROCESS_STATE_TESTS) {
      expect(ALL, f).toContain(f);
      expect(INTEGRATION_TESTS.some((e) => matches(e, f)), f).toBe(false);
    }
  });

  it('this file is in the unit tier, and the unit tier refuses subprocesses', async () => {
    expect(INTEGRATION_TESTS.some((e) => matches(e, 'test/tiers.test.ts'))).toBe(false);
    const g = globalThis as Record<symbol, unknown>;
    const violations = g[Symbol.for('minions.test.noSubprocess.violations')] as string[];
    const log = process.env.MINIONS_TEST_SPAWN_LOG;
    // Probe with the log off, then drop the recorded violations: the refusal itself is what is under test.
    delete process.env.MINIONS_TEST_SPAWN_LOG;
    try {
      expect(() => execFileSync('true')).toThrow(/unit tier: execFileSync\(`true`\) starts a subprocess/);
      expect(() => spawn('git', ['status'])).toThrow(/unit tier: spawn\(`git status`\)/);
      expect(() => cp.exec('echo hi')).toThrow(/unit tier: exec/);
    } finally {
      violations.splice(0);
      if (log !== undefined) process.env.MINIONS_TEST_SPAWN_LOG = log;
    }
  });
});
