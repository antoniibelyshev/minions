// `minions upgrade` outside a repository (task-169): the fleet loop over the per-project upgrade, with faked per-project steps.
import { describe, expect, it } from 'vitest';
import { MinionsError } from '../../src/core/errors.js';
import type { StatusAllProject } from '../../src/host/status-all.js';
import {
  formatFleetUpgrade, refuseFleetFlags, runFleetUpgrade, type FleetUpgradeOps, type UpgradeResult, type UpgradeStep,
} from '../../src/host/upgrade.js';

const proj = (projectId: string, name: string, extra: Partial<StatusAllProject> = {}): StatusAllProject =>
  ({ projectId, name, repoPath: `/repos/${name}`, runtime: 'docker', ...extra });
const step = (id: UpgradeStep['id'], status: UpgradeStep['status'], detail: string = id): UpgradeStep => ({ id, status, detail });
const result = (projectId: string, over: Partial<UpgradeResult> = {}): UpgradeResult => ({
  projectId, dryRun: false, ok: true, interrupted: [], coordinator: null,
  steps: [step('preflight', 'done'), step('pause', 'done'), step('drain', 'done'), step('shim', 'done'), step('resume', 'done'), step('coordinator', 'done')],
  ...over,
});
/** What runUpgrade throws when the drain wait ends without --now (its abort resumed the starts it paused). */
const busyError = () => new MinionsError('PRECONDITION', 'Upgrade aborted at drain: 1 worker lease(s) still active after 60s (task-1)', 'Rerun with --now.', {
  steps: [step('preflight', 'done'), step('pause', 'done'), step('drain', 'failed', '1 lease(s) still active after 60s: l1 (task-1, engineer)'), step('resume', 'done', 'starts resumed after the aborted upgrade')],
});

type Plan = UpgradeResult | Error | (() => UpgradeResult);
function ops(list: StatusAllProject[], plans: Record<string, Plan>, o: { stopped?: string[]; upToDate?: string[]; gone?: string[] } = {}) {
  const calls: string[] = [];
  const log: string[] = [];
  let inFlight = 0;
  const f: FleetUpgradeOps = {
    projects: async () => list,
    exists: async (p) => !(o.gone ?? []).includes(p),
    running: async (p) => !(o.stopped ?? []).includes(p.projectId),
    current: async (p) => (o.upToDate ?? []).includes(p.projectId),
    upgrade: async (p) => {
      calls.push(p.projectId);
      expect(++inFlight).toBe(1); // never two projects at once
      await new Promise((r) => setImmediate(r));
      inFlight--;
      const plan = plans[p.projectId];
      if (!plan) throw new Error(`unexpected upgrade of ${p.projectId}`);
      if (plan instanceof Error) throw plan;
      return typeof plan === 'function' ? plan() : plan;
    },
    log: (m) => log.push(m),
  };
  return { f, calls, log };
}

describe('upgrade of every project', () => {
  it('refuses --rebuild-cli (it belongs to one checkout)', () => {
    expect(() => refuseFleetFlags({ rebuildCli: true })).toThrow(/--rebuild-cli: not available for every project at once \(it belongs to one checkout\)/);
    expect(() => refuseFleetFlags({})).not.toThrow();
  });

  it('upgrades every project in turn, sorted by name', async () => {
    const { f, calls, log } = ops([proj('c', 'zeta'), proj('a', 'alpha'), proj('b', 'beta')],
      { a: result('a'), b: result('b'), c: result('c', { requestsApplied: ['req-1'] }) });
    const r = await runFleetUpgrade(f);
    expect(calls).toEqual(['a', 'b', 'c']);
    expect(r.ok).toBe(true);
    expect(r.projects.map((p) => [p.name, p.outcome])).toEqual([['alpha', 'upgraded'], ['beta', 'upgraded'], ['zeta', 'upgraded']]);
    expect(r.projects[2]).toMatchObject({ requestsApplied: ['req-1'], detail: 'request(s) req-1 marked applied' });
    expect(log).toEqual(['== alpha (a) ==', '== beta (b) ==', '== zeta (c) ==']);
    expect(formatFleetUpgrade(r)).toContain('Upgrade: 3 upgraded.');
  });

  it('names the derived files a project kept, also when its upgrade failed', async () => {
    const { f } = ops([proj('a', 'alpha'), proj('b', 'beta')], {
      a: result('a', { warnings: ['x.md is kept'] }), b: result('b', { ok: false, steps: [step('workspace', 'failed', 'disk full')], warnings: ['y.md is kept'] }),
    });
    const text = formatFleetUpgrade(await runFleetUpgrade(f));
    expect(text).toContain('alpha (a): upgraded (done)\n  ! x.md is kept\nbeta (b): failed at workspace: disk full\n  ! y.md is kept');
  });

  it('one failure does not stop the rest; failed carries the step and message; exit is failure', async () => {
    const thrown = new MinionsError('INTERNAL', 'Upgrade failed while regenerating the host runtime shims: EACCES', undefined, {
      steps: [step('preflight', 'done'), step('pause', 'done'), step('drain', 'done'), step('shim', 'failed', 'EACCES')],
    });
    const { f, calls } = ops([proj('a', 'alpha'), proj('b', 'beta'), proj('c', 'gamma'), proj('d', 'delta')], {
      a: thrown, b: new Error('runtime went away'), c: result('c', { ok: false, steps: [step('shim', 'done'), step('workspace', 'failed', 'disk full'), step('coordinator', 'done')] }), d: result('d'),
    });
    const r = await runFleetUpgrade(f);
    expect(calls).toEqual(['a', 'b', 'd', 'c']);
    expect(r.ok).toBe(false);
    const by = Object.fromEntries(r.projects.map((p) => [p.projectId, p]));
    expect(by.a).toMatchObject({ outcome: 'failed', step: 'shim', detail: expect.stringMatching(/EACCES/) });
    expect(by.b).toMatchObject({ outcome: 'failed', step: 'upgrade', detail: 'runtime went away' });
    expect(by.c).toMatchObject({ outcome: 'failed', step: 'workspace', detail: 'disk full' });
    expect(by.d!.outcome).toBe('upgraded');
    const text = formatFleetUpgrade(r);
    expect(text).toContain('alpha (a): failed at shim: Upgrade failed while regenerating the host runtime shims: EACCES');
    expect(text).toContain('1 upgraded, 3 failed');
  });

  it('busy (drain timed out without --now, pause lifted), stopped and already-current projects; none of them fails the run', async () => {
    const { f, calls } = ops([proj('a', 'alpha'), proj('b', 'beta', { runtime: 'host' }), proj('c', 'gamma'), proj('d', 'delta')],
      { a: busyError(), d: result('d') }, { stopped: ['b'], upToDate: ['c'] });
    const r = await runFleetUpgrade(f);
    expect(calls).toEqual(['a', 'd']); // stopped and current projects are never upgraded (or started)
    expect(r.ok).toBe(true);
    const by = Object.fromEntries(r.projects.map((p) => [p.projectId, p]));
    expect(by.a).toMatchObject({ outcome: 'busy', detail: expect.stringMatching(/still active after 60s.*starts resumed/) });
    expect(by.b).toMatchObject({ outcome: 'skipped', detail: expect.stringMatching(/host runtime not running; its next `minions start` uses the installed CLI/) });
    expect(by.c!.outcome).toBe('already current');
    const text = formatFleetUpgrade(r);
    expect(text).toMatch(/alpha \(a\): busy: not upgraded/);
    expect(text).toMatch(/beta \(b\): skipped: stopped/);
    expect(text).toContain('1 upgraded, 1 already current, 1 busy, 1 skipped.');
  });

  it('a drain timeout whose resume failed is a failure, not busy (the pause could not be lifted)', async () => {
    const e = new MinionsError('PRECONDITION', 'Upgrade aborted at drain: still active', undefined, {
      steps: [step('pause', 'done'), step('drain', 'failed', '1 lease(s) still active after 60s: l1'), step('resume', 'failed', 'db locked; run `minions resume --starts`')],
    });
    const r = await runFleetUpgrade(ops([proj('a', 'alpha')], { a: e }).f);
    expect(r.projects[0]).toMatchObject({ outcome: 'failed', step: 'resume' });
    expect(r.ok).toBe(false);
  });

  it('a missing repository is failed (missing) and the next project still runs', async () => {
    const { f, calls } = ops([proj('a', 'alpha'), proj('b', 'beta', { error: 'project.json missing or unreadable' }), proj('c', 'gamma')],
      { a: result('a'), c: result('c') }, { gone: ['/repos/alpha'] });
    const r = await runFleetUpgrade(f);
    expect(calls).toEqual(['c']);
    expect(r.projects.map((p) => [p.projectId, p.outcome, p.step])).toEqual([['a', 'failed', 'missing'], ['b', 'failed', 'missing'], ['c', 'upgraded', undefined]]);
    expect(r.ok).toBe(false);
  });

  it('--dry-run lists every project\'s steps and changes nothing', async () => {
    const planned = (id: string) => () => result(id, { dryRun: true, steps: [step('preflight', 'done', 'host runtime prepared'), step('pause', 'planned', 'pause new starts'), step('shim', 'planned', 'regenerate the shims')] });
    const { f, calls, log } = ops([proj('a', 'alpha'), proj('b', 'beta'), proj('c', 'gamma')], { a: planned('a'), b: planned('b') }, { stopped: ['c'] });
    const r = await runFleetUpgrade(f, { dryRun: true });
    expect(calls).toEqual(['a', 'b']);
    expect(log).toEqual([]);
    expect(r).toMatchObject({ dryRun: true, ok: true });
    expect(r.projects.map((p) => p.outcome)).toEqual(['planned', 'planned', 'skipped']);
    const text = formatFleetUpgrade(r);
    expect(text).toMatch(/alpha \(a\): planned[^]*\[plan\] pause: pause new starts[^]*beta \(b\): planned[^]*\[plan\] shim: regenerate the shims/);
    expect(text).toContain('Upgrade plan (dry run; nothing changed): 2 planned, 1 skipped.');
  });
});
