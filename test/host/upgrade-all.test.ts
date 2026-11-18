// `minions upgrade --all` (task-169): the fleet loop over the per-project upgrade, with faked per-project steps.
import { describe, expect, it } from 'vitest';
import { MinionsError } from '../../src/core/errors.js';
import type { StatusAllProject } from '../../src/host/status-all.js';
import {
  formatFleetUpgrade, refuseFleetFlags, runFleetUpgrade, type FleetUpgradeOps, type UpgradeResult, type UpgradeStep,
} from '../../src/host/upgrade.js';
import type { SourcePhase } from '../../src/host/upgrade-source.js';

const proj = (projectId: string, name: string, extra: Partial<StatusAllProject> = {}): StatusAllProject =>
  ({ projectId, name, repoPath: `/repos/${name}`, runtime: 'docker', ...extra });
const step = (id: UpgradeStep['id'], status: UpgradeStep['status'], detail: string = id): UpgradeStep => ({ id, status, detail });
const result = (projectId: string, over: Partial<UpgradeResult> = {}): UpgradeResult => ({
  projectId, dryRun: false, ok: true, interrupted: [], coordinator: null, image: { tag: 't', rebuild: false, fingerprint: null, previous: null },
  steps: [step('preflight', 'done'), step('pause', 'done'), step('drain', 'done'), step('recreate', 'done'), step('resume', 'done'), step('coordinator', 'done')],
  ...over,
});
/** What runUpgrade throws when the drain wait ends without --now (its abort resumed the starts it paused). */
const busyError = () => new MinionsError('PRECONDITION', 'Upgrade aborted at drain: 1 worker lease(s) still active after 60s (task-1)', 'Rerun with --now.', {
  steps: [step('preflight', 'done'), step('pause', 'done'), step('drain', 'failed', '1 lease(s) still active after 60s: l1 (task-1, engineer)'), step('resume', 'done', 'starts resumed after the aborted upgrade')],
});

type Plan = UpgradeResult | Error | (() => UpgradeResult);
function ops(list: StatusAllProject[], plans: Record<string, Plan>, o: { current?: string; stopped?: string[]; upToDate?: string[]; gone?: string[]; source?: SourcePhase<unknown> | null } = {}) {
  const calls: string[] = [];
  const log: string[] = [];
  let sources = 0;
  let inFlight = 0;
  const f: FleetUpgradeOps = {
    projects: async () => list,
    exists: async (p) => !(o.gone ?? []).includes(p),
    currentProjectId: async () => o.current ?? null,
    source: async () => { sources++; return o.source ?? null; },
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
  return { f, calls, log, sources: () => sources };
}

describe('upgrade --all', () => {
  it('refuses the source-phase flags with --all (they belong to one checkout)', () => {
    expect(() => refuseFleetFlags({ fromContainer: true })).toThrow(/--from-container: not available with --all \(they belong to one checkout\)/);
    expect(() => refuseFleetFlags({ fromContainer: 'main', rebuildCli: true, syncOnly: true })).toThrow(/--from-container, --rebuild-cli, --sync-only: not available with --all/);
    expect(() => refuseFleetFlags({})).not.toThrow();
  });

  it('upgrades every project in turn, sorted by name with the current directory project first, source phase once', async () => {
    const { f, calls, log, sources } = ops([proj('c', 'zeta'), proj('a', 'alpha'), proj('b', 'beta')],
      { a: result('a'), b: result('b'), c: result('c', { requestsApplied: ['req-1'] }) }, { current: 'c' });
    const r = await runFleetUpgrade(f);
    expect(sources()).toBe(1);
    expect(calls).toEqual(['c', 'a', 'b']);
    expect(r.ok).toBe(true);
    expect(r.projects.map((p) => [p.name, p.outcome])).toEqual([['zeta', 'upgraded'], ['alpha', 'upgraded'], ['beta', 'upgraded']]);
    expect(r.projects[0]).toMatchObject({ requestsApplied: ['req-1'], detail: 'request(s) req-1 marked applied' });
    expect(log).toEqual(['== zeta (c) ==', '== alpha (a) ==', '== beta (b) ==']);
    expect(formatFleetUpgrade(r)).toContain('Upgrade --all: 3 upgraded.');
  });

  it('one failure does not stop the rest; failed carries the step and message; exit is failure', async () => {
    const thrown = new MinionsError('INTERNAL', 'Upgrade failed while recreating the container: compose up failed', undefined, {
      steps: [step('preflight', 'done'), step('pause', 'done'), step('drain', 'done'), step('recreate', 'failed', 'compose up failed')],
    });
    const { f, calls } = ops([proj('a', 'alpha'), proj('b', 'beta'), proj('c', 'gamma'), proj('d', 'delta')], {
      a: thrown, b: new Error('docker went away'), c: result('c', { ok: false, steps: [step('recreate', 'done'), step('workspace', 'failed', 'disk full'), step('coordinator', 'done')] }), d: result('d'),
    });
    const r = await runFleetUpgrade(f);
    expect(calls).toEqual(['a', 'b', 'd', 'c']);
    expect(r.ok).toBe(false);
    const by = Object.fromEntries(r.projects.map((p) => [p.projectId, p]));
    expect(by.a).toMatchObject({ outcome: 'failed', step: 'recreate', detail: expect.stringMatching(/compose up failed/) });
    expect(by.b).toMatchObject({ outcome: 'failed', step: 'upgrade', detail: 'docker went away' });
    expect(by.c).toMatchObject({ outcome: 'failed', step: 'workspace', detail: 'disk full' });
    expect(by.d!.outcome).toBe('upgraded');
    const text = formatFleetUpgrade(r);
    expect(text).toContain('alpha (a): failed at recreate: Upgrade failed while recreating the container: compose up failed');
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
    const planned = (id: string) => () => result(id, { dryRun: true, steps: [step('preflight', 'done', 'container running'), step('pause', 'planned', 'pause new starts'), step('recreate', 'planned', 'docker compose up')] });
    const { f, calls, log } = ops([proj('a', 'alpha'), proj('b', 'beta'), proj('c', 'gamma')], { a: planned('a'), b: planned('b') }, { stopped: ['c'] });
    const r = await runFleetUpgrade(f, { dryRun: true });
    expect(calls).toEqual(['a', 'b']);
    expect(log).toEqual([]);
    expect(r).toMatchObject({ dryRun: true, ok: true });
    expect(r.projects.map((p) => p.outcome)).toEqual(['planned', 'planned', 'skipped']);
    const text = formatFleetUpgrade(r);
    expect(text).toMatch(/alpha \(a\): planned[^]*\[plan\] pause: pause new starts[^]*beta \(b\): planned[^]*\[plan\] recreate: docker compose up/);
    expect(text).toContain('Upgrade plan (dry run; nothing changed): 2 planned, 1 skipped.');
  });

  it('a source phase that stops (installed CLI differs from the checkout) touches no project and fails the run', async () => {
    const source: SourcePhase<unknown> = {
      steps: [{ id: 'cli', status: 'failed', detail: 'installed CLI differs' }], ok: false, sync: null, cli: null, continued: null,
      stop: { reason: 'installed CLI differs', command: 'npm install -g ./minions.tgz', rerun: 'minions upgrade --all' },
    };
    const { f, calls } = ops([proj('a', 'alpha')], { a: result('a') }, { source });
    const r = await runFleetUpgrade(f);
    expect(calls).toEqual([]);
    expect(r).toMatchObject({ ok: false, projects: [], stopped: { rerun: 'minions upgrade --all' } });
    expect(formatFleetUpgrade(r)).toContain('Stopped before any project (nothing changed): installed CLI differs.');
  });

  it('a source stop asking for --rebuild-cli never suggests it together with --all', async () => {
    const source: SourcePhase<unknown> = {
      steps: [{ id: 'cli', status: 'failed', detail: 'checkout ahead' }], ok: false, sync: null, cli: null, continued: null,
      stop: { reason: 'checkout ahead', command: 'npm install -g ./minions.tgz', rerun: 'minions upgrade --all --timeout 60 --now --rebuild-cli' },
    };
    const r = await runFleetUpgrade(ops([proj('a', 'alpha')], { a: result('a') }, { source }).f);
    expect(r.stopped?.rerun).toBe('minions upgrade --rebuild-cli (in the minions checkout), then minions upgrade --all --timeout 60 --now');
    const text = formatFleetUpgrade(r);
    expect(text).not.toMatch(/--all[^\n]*--rebuild-cli/);
    expect(text).toContain('then minions upgrade --all --timeout 60 --now');
  });

  it('--json carries the same per-project outcomes', async () => {
    const r = await runFleetUpgrade(ops([proj('a', 'alpha'), proj('b', 'beta')], { a: busyError() }, { stopped: ['b'] }).f);
    const json = JSON.parse(JSON.stringify(r)) as typeof r;
    expect(json.projects.map((p) => ({ projectId: p.projectId, name: p.name, outcome: p.outcome }))).toEqual([
      { projectId: 'a', name: 'alpha', outcome: 'busy' }, { projectId: 'b', name: 'beta', outcome: 'skipped' }]);
  });
});
