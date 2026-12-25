import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assertIntakeOpen, isIntakeCreation } from '../../src/backlog/intake.js';
import type { MinionsError } from '../../src/core/errors.js';
import { collectStatus } from '../../src/runtime/commands.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { defaults } from '../helpers.js';
import { MemoryBacklog, cliState, runCli as cli, type CliBody } from './harness.js';

// The CLI runs in-process against an in-memory backlog (no Backlog.md subprocess); see harness.ts.
vi.mock('../../src/backlog/factory.js', async (orig) => (await import('./harness.js')).mockFactory(await orig()));

describe('intake pause: which creation counts as intake', () => {
  it.each<[boolean, Parameters<typeof isIntakeCreation>[0]]>([
    // Owner requests, tickets and agent ideas are intake.
    [true, { idempotencyKey: 'intake:add-login', provenance: 'user-decision' }],
    [true, { idempotencyKey: 'intake:https://example.com/1', provenance: 'external-requirement' }],
    [true, { idempotencyKey: 'some-request', provenance: 'agent-hypothesis' }],
    [true, { idempotencyKey: 'qa-sweep:m1' }],
    [true, { idempotencyKey: 'no-provenance' }],
    // Creation from existing work is exempt: a parent, split:/followup:/qa: keys, observed-result.
    [false, { idempotencyKey: 'split:task-3:1', parent: 'task-3' }],
    [false, { idempotencyKey: 'split:task-3:2' }],
    [false, { idempotencyKey: 'child-x', parent: 'task-3', provenance: 'user-decision' }],
    [false, { idempotencyKey: 'followup:task-3:docs' }],
    [false, { idempotencyKey: 'qa:task-9:1' }],
    [false, { idempotencyKey: 'flaky-test', provenance: 'observed-result' }],
    // An `intake:` key always is, even with a parent or observed-result provenance.
    [true, { idempotencyKey: 'intake:big-request:1', parent: 'task-5' }],
    [true, { idempotencyKey: 'intake:x', provenance: 'observed-result' }],
  ])('%s for %j', (intake, input) => { expect(isIntakeCreation(input)).toBe(intake); });

  it('assertIntakeOpen refuses intake only while paused, with a resume hint', () => {
    const o = { idempotencyKey: 'intake:add-login', provenance: 'user-decision' as const };
    expect(() => assertIntakeOpen(o, false)).not.toThrow();
    expect(() => assertIntakeOpen({ idempotencyKey: 'split:task-1:1', parent: 'task-1' }, true)).not.toThrow();
    let err: MinionsError | undefined;
    try { assertIntakeOpen(o, true); } catch (e) { err = e as MinionsError; }
    expect(err?.code).toBe('POLICY_DENIED');
    expect(err?.message).toMatch(/Intake is paused/);
    expect(err?.hint).toContain('minions resume --intake');
  });
});

// ---------------------------------------------------------------- CLI in runtime mode (temp state, in-memory backlog)

const state = cliState();

const pausedOf = (body: CliBody) => (body.data as { paused: { intake: boolean; starts: boolean } }).paused;

describe('`minions backlog create` with intake paused', () => {
  const create = (key: string, ...extra: string[]) => cli(['backlog', 'create', '--title', 'Add login', '--key', key, ...extra]);
  const ownerRequest = (key = 'intake:add-login') => create(key, '--provenance', 'user-decision');
  const control = async (...args: string[]) => { const r = await cli(args); expect(r.code, r.out).toBe(0); return pausedOf(r.body); };

  it('refuses intake with POLICY_DENIED and a resume hint, but not work split from existing tasks; pause --starts alone refuses nothing', async () => {
    await control('pause', '--starts');
    expect((await ownerRequest('intake:while-starts-paused')).code).toBe(0);
    await control('pause', '--intake');
    const r = await ownerRequest();
    expect(r.code).toBe(3);
    expect(r.body).toMatchObject({ ok: false, error: { code: 'POLICY_DENIED', message: expect.stringMatching(/Intake is paused/), hint: expect.stringContaining('minions resume --intake') } });
    // Agent ideas and tickets are intake too.
    expect((await create('cache-idea', '--provenance', 'agent-hypothesis')).body.error?.code).toBe('POLICY_DENIED');
    // The documented exemptions: split children, follow-ups, QA findings.
    for (const [key, ...extra] of [['split:task-1:1', '--parent', 'task-1'], ['followup:task-1:docs'], ['qa:task-2:1'], ['flaky-ci', '--provenance', 'observed-result']] as const) {
      const ok = await create(key, ...extra);
      expect(ok.code, ok.out).toBe(0);
    }
  });

  it('resume --intake re-enables it; an existing key is refused while paused and returns its task after', async () => {
    expect((await control('resume', '--intake')).intake).toBe(false);
    expect((await ownerRequest()).body.data).toMatchObject({ created: true });
    await control('pause', '--intake');
    expect((await ownerRequest()).body.error?.code).toBe('POLICY_DENIED');
    await control('resume', '--intake');
    expect((await ownerRequest()).body.data).toMatchObject({ created: false });
  });

  it('plain `pause` pauses intake; `resume --starts` keeps it paused; plain `resume` re-opens it', async () => {
    await control('pause');
    expect((await ownerRequest('intake:both-paused')).body.error?.code).toBe('POLICY_DENIED');
    expect(await control('resume', '--starts')).toEqual({ intake: true, starts: false });
    expect((await ownerRequest('intake:starts-resumed')).body.error?.code).toBe('POLICY_DENIED');
    await control('resume');
    expect((await ownerRequest('intake:all-resumed')).code).toBe(0);
  });

  // `minions status --json` puts collectStatus's report under data (the CLI adds the tmux/launch probes, which spawn).
  it('the status report carries paused.intake, which the intake skill checks via `status --json`', async () => {
    for (const verb of ['pause', 'resume']) {
      await control(verb, '--intake');
      const db = new RuntimeDb(runtimePaths().db);
      try {
        expect((await collectStatus({ db, config: defaults(), backlog: async () => MemoryBacklog.byRoot.get(join(state.dir, 'backlog'))! })).paused.intake).toBe(verb === 'pause');
      } finally { db.close(); }
    }
  });
});
