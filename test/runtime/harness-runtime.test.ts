// Process harnesses at run time (docs/design/agent-runtimes.md D1, D9): `harness` in the brief, the phase rules at claim,
// and the lease that records its harness, which the phase 1 producer cap counts by. No loaded config can name a process
// harness; these set one behind validateConfig, for the unreachable runner.
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PHASE_RULES } from '../../src/config/harnesses.js';
import type { MinionsConfig } from '../../src/config/schema.js';
import type { MinionsError } from '../../src/core/errors.js';
import { RuntimeDb, SCHEMA_VERSION } from '../../src/runtime/db.js';
import { Scheduler, leaseHarness } from '../../src/runtime/scheduler.js';
import { makeDefaultEnv, rejection as err, runStage, tmp, type Env } from './fixtures.js';
// Unit tier: git runs on the in-memory fake (./fake-git.ts).
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

const CODEX = { models: { default: 'gpt-6.1-sol', allowed: ['gpt-6.1-sol', 'gpt-6.1-mini'] } };
const gate = (over: Record<string, unknown> = {}) => ({ description: 'Second-opinion review.', promptText: 'Review the head.', contract: 'gate', ...over });
const producer = (over: Record<string, unknown> = {}) => ({ description: 'Makes things.', promptText: 'Make.', contract: 'producer', edits: 'any', ...over });

const set = (c: MinionsConfig, patch: Record<string, unknown>) => Object.assign(c as unknown as Record<string, unknown>, structuredClone(patch));
const schedWith = (e: Env, config: MinionsConfig, phase = PHASE_RULES['1a']) => new Scheduler({ db: e.db, backlog: e.backlog, config, layout: e.layout, phase });
const cloneCfg = (c: MinionsConfig, patch: Record<string, unknown>): MinionsConfig => { const out = structuredClone(c); set(out, patch); return out; };

describe('back-compat: no harnesses', () => {
  it('the brief says harness claude and keeps the Claude model fields; work next launches an agent', async () => {
    const e = makeDefaultEnv();
    e.backlog.add({ id: 'task-1' });
    const n = await e.sched.next();
    expect(n.runnable[0]).toMatchObject({ harness: 'claude', agentType: 'minions:engineer', launch: { kind: 'agent', agentType: 'minions:engineer', agentModel: null } });
    const brief = await e.sched.claim('task-1');
    expect(brief).toMatchObject({ harness: 'claude', model: 'sonnet', allowedModels: ['sonnet', 'opus', 'haiku'], effort: null });
  });
});

describe('phase rules at claim', () => {
  const engineerOnCodex = (c: MinionsConfig) => set(c, { harnesses: { codex: CODEX }, roles: { engineer: { harness: 'codex' } } });

  it('phase 1 (b) refuses a process-harness producer even when the config skipped validation', async () => {
    const e = makeDefaultEnv(engineerOnCodex);
    e.backlog.add({ id: 'task-1' });
    const x = await err(e.sched.claim('task-1'));
    expect(x.code).toBe('POLICY_DENIED');
    expect(x.message).toMatch(/Role engineer cannot run on harness codex: phase 1, option \(b\)/);
    expect(e.db.activeLeases()).toEqual([]);
  });

  it('phase 1 (a): at most one process-harness producer lease squad-wide (claim and work next)', async () => {
    const e = makeDefaultEnv(engineerOnCodex);
    const sched = schedWith(e, e.config, PHASE_RULES['1a']);
    e.backlog.add({ id: 'task-1', priority: 'high' });
    e.backlog.add({ id: 'task-2' });
    expect(e.config.execution.maxByRole?.engineer ?? e.config.execution.maxEngineers).toBe(2);
    const before = await sched.next();
    expect(before.runnable.map((r) => r.taskId)).toEqual(['task-1']);
    expect(before.runnable[0]).toMatchObject({ harness: 'codex' });
    expect(before.waiting).toEqual([expect.objectContaining({ taskId: 'task-2', waitingOn: 'harness-capacity', why: expect.stringMatching(/process-harness producer cap \(1\/1/) })]);

    const brief = await sched.claim('task-1');
    expect(brief).toMatchObject({ harness: 'codex', model: 'gpt-6.1-sol', allowedModels: ['gpt-6.1-sol', 'gpt-6.1-mini'] });
    const x = await err(sched.claim('task-2'));
    expect(x.code).toBe('CAPACITY');
    expect(x.message).toMatch(/Process-harness producer cap reached \(1\/1/);
    expect((await sched.next()).waiting).toEqual([expect.objectContaining({ taskId: 'task-2', waitingOn: 'harness-capacity' })]);

    // Releasing the running producer frees the slot.
    await sched.release(brief.leaseId, 'test');
    expect((await sched.claim('task-2')).harness).toBe('codex');
  });

  it('phase 2 lifts the producer cap', async () => {
    const e = makeDefaultEnv(engineerOnCodex);
    const sched = schedWith(e, e.config, PHASE_RULES['2']);
    e.backlog.add({ id: 'task-1' });
    e.backlog.add({ id: 'task-2' });
    expect((await sched.next()).runnable.map((r) => r.taskId).sort()).toEqual(['task-1', 'task-2']);
    await sched.claim('task-1');
    expect((await sched.claim('task-2')).harness).toBe('codex');
  });
});

describe('(2) the lease records its harness at claim; the producer cap counts by it', () => {
  const engineerOnCodex = { harnesses: { codex: CODEX }, roles: { engineer: { harness: 'codex' } } };

  it('claim stores the harness: claude for a Claude role, the process harness otherwise', async () => {
    const e = makeDefaultEnv((c) => set(c, { harnesses: { codex: CODEX }, roles: { 'codex-reviewer': gate({ harness: 'codex' }) }, workflows: { pilot: ['engineer', 'codex-reviewer'] } }));
    e.backlog.add({ id: 'task-1', workflow: 'pilot' });
    const { brief: eng } = await runStage(e, 'task-1', 'engineer', ['a.txt']);
    expect(e.db.lease(eng.leaseId)!.harness).toBe('claude');
    const rev = await e.sched.claim('task-1');
    expect(e.db.lease(rev.leaseId)).toMatchObject({ role: 'codex-reviewer', harness: 'codex' });
  });

  it('a lease claimed on a process harness keeps counting after the config moves its role back to claude', async () => {
    const e = makeDefaultEnv((c) => set(c, engineerOnCodex));
    const a = schedWith(e, e.config);
    e.backlog.add({ id: 'task-1' });
    const brief = await a.claim('task-1');
    expect(e.db.lease(brief.leaseId)!.harness).toBe('codex');
    // Later config: the engineer is back on claude; a project producer runs on codex.
    const later = cloneCfg(e.config, { roles: { maker: producer({ harness: 'codex' }) }, workflows: { make: ['maker', 'reviewer'] } });
    e.backlog.add({ id: 'task-3', workflow: 'make' });
    const b = schedWith(e, later);
    const n = await b.next();
    expect(n.runnable).toEqual([]);
    expect(n.waiting).toEqual([expect.objectContaining({ taskId: 'task-3', role: 'maker', waitingOn: 'harness-capacity', why: expect.stringMatching(/\(1\/1/) })]);
    const x = await b.claim('task-3').then(() => null, (x: MinionsError) => x);
    expect(x?.code).toBe('CAPACITY');
    expect(x?.message).toMatch(/Process-harness producer cap reached \(1\/1/);
  });

  it('a lease claimed on claude does not count after the config moves its role onto a process harness', async () => {
    const e = makeDefaultEnv();
    e.backlog.add({ id: 'task-1', priority: 'high' });
    e.backlog.add({ id: 'task-2' });
    const brief = await e.sched.claim('task-1');
    expect(e.db.lease(brief.leaseId)!.harness).toBe('claude');
    const b = schedWith(e, cloneCfg(e.config, engineerOnCodex));
    const n = await b.next();
    expect(n.runnable).toEqual([expect.objectContaining({ taskId: 'task-2', harness: 'codex' })]);
    expect(n.waiting).toEqual([]);
    expect((await b.claim('task-2')).harness).toBe('codex');
  });

  it('a lease from before schema 7 (no harness) counts as claude', async () => {
    const e = makeDefaultEnv((c) => set(c, engineerOnCodex));
    e.db.exec(`INSERT INTO leases (id, task_id, role, attempt, holder, branch, config_revision, started_at, status)
      VALUES ('lease-old', 'task-9', 'engineer', 1, 'test', 'agent/task-9', ?, '2026-01-01T00:00:00Z', 'active')`, e.config.configRevision);
    expect(e.db.lease('lease-old')!.harness).toBeNull();
    expect(leaseHarness(e.db.lease('lease-old')!)).toBe('claude');
    expect(leaseHarness({ harness: 'not-a-harness' })).toBe('claude');
    e.backlog.add({ id: 'task-1' });
    const b = schedWith(e, e.config);
    expect((await b.next()).runnable).toEqual([expect.objectContaining({ taskId: 'task-1', harness: 'codex' })]);
    expect((await b.claim('task-1')).harness).toBe('codex');
  });
});

describe('(2) migration 7: leases.harness', () => {
  it('adds the column to a populated v6 database; existing leases keep NULL (claude); reopening is idempotent', () => {
    const path = join(tmp('minions-mig7-'), 'minions.db');
    const v6 = new RuntimeDb(path);
    v6.exec('ALTER TABLE leases DROP COLUMN harness');
    v6.setMeta('schema_version', '6');
    v6.exec("INSERT INTO leases (id, task_id, role, attempt, config_revision, started_at, status) VALUES ('lease-a', 'task-1', 'engineer', 1, 3, '2026-10-23T00:00:00Z', 'active')");
    v6.close();
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(7); // later migrations run on top
    for (const round of [1, 2]) {
      const db = new RuntimeDb(path);
      try {
        expect(db.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
        const [l] = db.activeLeases();
        expect(l).toMatchObject({ id: 'lease-a', harness: round === 1 ? null : 'codex' });
        expect(leaseHarness(l!)).toBe(round === 1 ? 'claude' : 'codex');
        if (round === 1) db.exec("UPDATE leases SET harness = 'codex' WHERE id = 'lease-a'");
      } finally { db.close(); }
    }
  });
});
