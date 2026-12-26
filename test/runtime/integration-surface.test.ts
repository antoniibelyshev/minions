// The local integrator's user-facing surface (task-82.4, docs/design/local-auto-integration.md phase 4), unit tier:
// the doctor problems for the status integration block and the backstop kick decision / watch. The end-to-end
// integrator runs live in integrator.test.ts and local-integration.test.ts.
import { describe, expect, it } from 'vitest';
import { integrationDoctorChecks } from '../../src/host/doctor.js';
import { collectIntegrationStatus, integratorKickDecision, startIntegrationWatch, type KickInputs } from '../../src/runtime/integration-status.js';
import { integrationMessage } from '../../src/runtime/integration.js';
import { enqueueIntegration } from '../../src/runtime/integrator.js';
import { makeUnitEnv } from './fixtures.js';

describe('status integration block', () => {
  const head = 'a'.repeat(40);
  const inspect = async () => ({ path: null, state: 'not-checked-out' as const });

  it('awaitingApproval lists only publications whose task is awaiting-human, not a cancelled or blocked one', async () => {
    const { db, config } = makeUnitEnv((c) => { c.delivery = { merge: 'auto-when-eligible' }; });
    const tasks = (['awaiting-human', 'cancelled', 'blocked', 'merging'] as const).map((status) => ({ id: `task-${status}`, status, dependencies: [] }));
    for (const id of [...tasks.map((t) => t.id), 'task-missing']) {
      db.upsertPublication({ task_id: id, branch: `agent/${id}`, head_sha: head, mode: 'local', config_revision: 1 });
      db.setPublicationState(id, 'awaiting-approval', { error: 'needs approval' });
    }
    const listed = async (t: typeof tasks | null) => (await collectIntegrationStatus({ db, config, repo: '/repo', tasks: t, inspect }))!.awaitingApproval.map((a) => a.taskId);
    expect(await listed(tasks)).toEqual(['task-awaiting-human']);
    expect(await listed(null)).toEqual([]); // the backlog could not be read
  });

  describe('awaitingApproval detail (the owner approves on it)', () => {
    const reason = (paths: string[]) => `sensitive paths need a signed merge approval of ${head}: ${paths.join(', ')}`;
    const detailOf = async (error: string) => {
      const { db, config } = makeUnitEnv((c) => { c.delivery = { merge: 'auto-when-eligible' }; });
      db.upsertPublication({ task_id: 'task-1', branch: 'agent/task-1', head_sha: head, mode: 'local', config_revision: 1 });
      db.setPublicationState('task-1', 'awaiting-approval', { error });
      const s = await collectIntegrationStatus({ db, config, repo: '/repo', tasks: [{ id: 'task-1', status: 'awaiting-human', dependencies: [] }], inspect });
      expect(s!.awaitingApproval).toMatchObject([{ taskId: 'task-1', head }]);
      return s!.awaitingApproval[0]!.detail!;
    };

    it('is unchanged when the list fits, up to exactly 300 characters', async () => {
      expect(await detailOf(reason(['CLAUDE.md', 'infra/a.tf']))).toBe(reason(['CLAUDE.md', 'infra/a.tf']));
      const full = reason(['CLAUDE.md', 'x'.repeat(300 - reason(['CLAUDE.md', '']).length)]);
      expect(full).toHaveLength(300);
      expect(await detailOf(full)).toBe(full);
    });

    it('a list that does not fit keeps the full SHA and whole paths, and counts every path left out', async () => {
      const paths = Array.from({ length: 30 }, (_, i) => `.github/workflows/job-${i}.yml`);
      const detail = await detailOf(reason(paths));
      expect(detail.length).toBeLessThanOrEqual(300);
      const [, list, more] = /^(.*), \.\.\. and (\d+) more$/.exec(detail)!;
      const shown = paths.length - Number(more);
      expect(shown).toBeGreaterThan(1);
      expect(list).toBe(reason(paths.slice(0, shown)));
    });

    it('marks a cut inside a single long path, and never drops what follows a newline in a path', async () => {
      const detail = await detailOf(reason([`infra/${'x'.repeat(400)}`]));
      expect(detail).toHaveLength(300);
      expect(detail).toMatch(new RegExp(`${head}: infra/x+\\.\\.\\.$`));
      expect(await detailOf(reason(['infra/a\nb', 'CLAUDE.md']))).toBe(reason(['infra/a b', 'CLAUDE.md']));
    });
  });

  it('a stopped landing with a dirty checkout is a crashed merge, but in a checkout project the owner\'s own edits', async () => {
    const { db, config } = makeUnitEnv((c) => { c.delivery = { merge: 'auto-when-eligible' }; });
    enqueueIntegration(db, { taskId: 'task-1', branch: 'agent/task-1', head });
    db.exec("UPDATE integrations SET phase = 'landing'");
    const dirty = async () => ({ path: '/repo', state: 'dirty' as const, paths: ['README.md'] });
    const problems = async (checkoutProject?: boolean) =>
      (await collectIntegrationStatus({ db, config, repo: '/repo', inspect: dirty, ...(checkoutProject ? { checkoutProject } : {}) }))!.problems;
    expect(await problems()).toEqual([expect.objectContaining({ name: 'integration.checkout', status: 'fail', hint: expect.stringContaining('git checkout --force main') })]);
    expect(await problems(true)).toEqual([]);
  });

  it('doctor: a halted queue warns with --adopt-base; a healthy block is one ok line; no block, no checks', () => {
    const halted = { enabled: true, lock: { state: 'none' }, queue: [{}], problems: [{ name: 'integration.queue', status: 'warn', detail: 'the integration queue is halted since x: main was reset', hint: 'run `minions work integrate --adopt-base`' }] };
    expect(integrationDoctorChecks({ code: 0, stdout: JSON.stringify({ ok: true, data: { integration: halted } }) })).toEqual([
      { name: 'integration.queue', status: 'warn', detail: expect.stringMatching(/halted/), hint: expect.stringMatching(/--adopt-base/) }]);
    expect(integrationDoctorChecks({ code: 0, stdout: JSON.stringify({ ok: true, data: { integration: { enabled: true, lock: { state: 'live' }, queue: [{}, {}], problems: [] } } }) }))
      .toEqual([{ name: 'integration', status: 'ok', detail: 'local integration on; integrator running; 2 queued' }]);
    expect(integrationDoctorChecks({ code: 0, stdout: JSON.stringify({ ok: true, data: {} }) })).toEqual([]);
    expect(integrationDoctorChecks({ code: 1, stdout: '' })).toEqual([]);
  });

});

describe('backstops: routine-tick watch and --recover', () => {
  const base: KickInputs = { enabled: true, queued: 1, running: 0, lock: 'none', halted: false, draining: false, startsPaused: false };
  it('starts only with a queued entry (or a dead holder to recover) and no live holder, halt, drain or pause', () => {
    expect(integratorKickDecision(base)).toMatchObject({ start: true });
    expect(integratorKickDecision({ ...base, queued: 0 })).toMatchObject({ start: false, why: 'nothing queued' });
    expect(integratorKickDecision({ ...base, queued: 0, teamDue: true })).toMatchObject({ start: true, why: 'the team base needs a check' });
    expect(integratorKickDecision({ ...base, queued: 0, lock: 'stale', running: 1 })).toMatchObject({ start: true, why: expect.stringMatching(/recover/) });
    for (const over of [{ enabled: false }, { lock: 'live' as const }, { halted: true }, { draining: true }, { startsPaused: true }]) {
      expect(integratorKickDecision({ ...base, ...over }).start, JSON.stringify(over)).toBe(false);
    }
  });

  it('the wrapper watch checks at once and every tick, without a second start inside the grace window', async () => {
    let fire: (() => void) | null = null;
    let now = 0;
    let starts = 0;
    let inputs: KickInputs = base;
    const lines: string[] = [];
    const stop = startIntegrationWatch({ decide: () => inputs, start: () => { starts++; return 42; }, timer: (fn) => { fire = fn; return () => { fire = null; }; }, clock: () => now, say: (l) => lines.push(l) });
    await new Promise((r) => setTimeout(r, 0));
    expect(starts).toBe(1);
    expect(lines[0]).toMatch(/started the local integrator \(pid 42\): 1 queued/);
    now = 10_000; fire!(); await new Promise((r) => setTimeout(r, 0));
    expect(starts).toBe(1);
    now = 61_000; inputs = { ...base, lock: 'live' }; fire!(); await new Promise((r) => setTimeout(r, 0));
    expect(starts).toBe(1);
    inputs = base; fire!(); await new Promise((r) => setTimeout(r, 0));
    expect(starts).toBe(2);
    stop();
    expect(fire).toBeNull();
  });
});

it('the merge message rejects control characters (no trailer injection) and a short SHA', () => {
  expect(() => integrationMessage({ branch: "agent/x'\n\nMinions-Approved-Head: b", taskId: 't', head: 'a'.repeat(40) })).toThrow(/invalid branch/);
  expect(() => integrationMessage({ branch: 'agent/x', taskId: 't', head: 'abc' })).toThrow(/full SHA/);
});
