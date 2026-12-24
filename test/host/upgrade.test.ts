// `minions upgrade` core against a fake host runtime (HostUpgradeTarget: the shim exec, the shim regeneration and the
// helpers are fakes): step order, lease drain (wait / timeout / --now), pause ownership, interrupts, failure paths.
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
import type { RunOptions, RunResult } from '../../src/core/exec.js';
import { projectPaths } from '../../src/core/paths.js';
import { checkPlugin, pluginMismatch, refreshDerived, runInit } from '../../src/host/install.js';
import { loadEffectiveConfig, loadProjectJson } from '../../src/host/project.js';
import { STATUS_RETRY_MS, UPGRADE_RELEASE_REASON, formatUpgrade, inheritedPause, runUpgrade, upgradeTimeout, type HostUpgradeTarget, type InterruptHooks, type LeaseInfo, type UpgradeMarker, type UpgradeOptions } from '../../src/host/upgrade.js';
import { makeRepo, withHome } from './fixtures.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const ATTACH = 'tmux -L minions-0123456789ab attach -t coordinator';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const env = (data: unknown) => ok(JSON.stringify({ ok: true, data }) + '\n');
type Exec = (args: string[], o?: RunOptions) => Promise<RunResult>;

let home: ReturnType<typeof withHome>;
beforeEach(() => { home = withHome(); });
afterEach(() => home.cleanup());

interface World {
  paused: { intake: boolean; starts: boolean };
  /** Lease sets returned by successive `status` calls after the first (the last one repeats). */
  leaseTimeline: LeaseInfo[][];
  leases: LeaseInfo[];
  coordinatorRunning: boolean;
  fail?: Partial<Record<'shim' | 'workspace' | 'resume' | 'pause', boolean>>;
  /** Last `controls` event that set starts (the runtime's pauseChanges.starts); ids continue from lastEvent. */
  startsChange: { id: number; at: string; value: boolean } | null;
  lastEvent: number;
  /** A runtime from before task-3.6: no pauseChanges in status or pause output. */
  legacyRuntime?: boolean;
  /** Number of drain status polls (after the preflight read) that fail before they succeed again. */
  statusFailures?: number;
  /** Lease ids whose `work release` answers CONFLICT "already ended" (the lease finished after the last poll). */
  releaseEnded?: string[];
  /** Lease ids whose `work release` fails with another error. */
  releaseFail?: string[];
  /** The runtime drain request (`pause --starts --drain`); null when none is active. */
  draining?: { reason: string; requestedAt: string; eventId: number } | null;
  /** A runtime from before task-3.7: `pause --drain` is an unknown option, status has no draining. */
  noDrain?: boolean;
  /** coordinatorReady states of the status reads after the coordinator restart (the last one repeats); absent: an older runtime. */
  ready?: ('starting' | 'waiting' | 'ready')[];
}

function world(over: Partial<World> = {}): World {
  return { paused: { intake: false, starts: false }, leaseTimeline: [], leases: [], coordinatorRunning: true, startsChange: null, lastEvent: 0, ...over };
}

function harness(w: World) {
  const events: string[] = [];
  const setStarts = (value: boolean) => { w.paused.starts = value; w.startsChange = { id: ++w.lastEvent, at: new Date().toISOString(), value }; };
  const changes = () => (w.legacyRuntime ? {} : { pauseChanges: { intake: null, starts: w.startsChange } });
  const calls: string[][] = [];
  let statusCalls = 0;
  /** The project's minions shim: `minions <verb> ...` against the runtime DB. */
  const exec: Exec = async (args) => {
    calls.push(args);
    const line = args.slice(1).filter((a) => a !== '--json').join(' ');
    if (line === 'status') {
      if (statusCalls > 0 && w.statusFailures) { w.statusFailures--; events.push('status:failed'); return { code: 1, stdout: '', stderr: 'database is locked' }; }
      if (statusCalls++ > 0 && w.leaseTimeline.length) w.leases = w.leaseTimeline.length > 1 ? w.leaseTimeline.shift()! : w.leaseTimeline[0]!;
      const restarted = events.includes('coordinator');
      if (!restarted) events.push('status'); // the readiness reads after the restart show in the coordinator step
      const state = restarted && w.ready ? (w.ready.length > 1 ? w.ready.shift()! : w.ready[0]!) : null;
      return env({ ...(state ? { coordinatorReady: { state, since: '2026-12-23T17:37:00.000Z', attach: ATTACH } } : {}), paused: { ...w.paused }, activeLeases: w.leases, ...changes(), ...(w.noDrain ? {} : { draining: w.draining ?? null }) });
    }
    if (line === 'pause --starts --drain --reason upgrade') {
      if (w.noDrain) return { code: 1, stdout: '', stderr: "error: unknown option '--drain'" };
      events.push(w.paused.starts ? 'drain' : 'pause');
      if (w.fail?.pause) return { code: 1, stdout: '', stderr: 'db locked' };
      if (!w.paused.starts) setStarts(true);
      w.draining ??= { reason: 'upgrade', requestedAt: new Date().toISOString(), eventId: ++w.lastEvent };
      return env({ paused: w.paused, ...changes(), draining: w.draining });
    }
    if (line === 'resume --drain') { events.push('undrain'); w.draining = null; return env({ paused: w.paused, ...changes(), draining: null }); }
    if (line === 'pause --starts') { events.push('pause'); if (w.fail?.pause) return { code: 1, stdout: '', stderr: 'db locked' }; setStarts(true); return env({ paused: w.paused, ...changes() }); }
    if (line === 'resume --starts') { events.push('resume'); if (w.fail?.resume) return { code: 1, stdout: '', stderr: 'db locked' }; setStarts(false); w.draining = null; return env({ paused: w.paused, ...changes() }); }
    if (args[1] === 'work' && args[2] === 'release') {
      events.push(`release:${args[3]}`);
      expect(args[5]).toBe(UPGRADE_RELEASE_REASON);
      // The lease finished on its own after the last poll: it is no longer active.
      if (w.releaseEnded?.includes(args[3]!)) { w.leases = w.leases.filter((l) => l.id !== args[3]); return { code: 4, stdout: JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: `Lease ${args[3]} already ended (completed).` } }) + '\n', stderr: '' }; }
      if (w.releaseFail?.includes(args[3]!)) return { code: 1, stdout: '', stderr: 'db locked' };
      w.leases = w.leases.filter((l) => l.id !== args[3]); w.leaseTimeline = w.leaseTimeline.map((s) => s.filter((l) => l.id !== args[3]));
      return env({ leaseId: args[3] });
    }
    if (line === 'workspace setup') { events.push('workspace'); return w.fail?.workspace ? { code: 1, stdout: '', stderr: 'disk full' } : env({}); }
    if (line === 'coordinator restart --recover') {
      events.push('coordinator');
      // Mirrors task-3.1: refuses while leases are active in a running session.
      if (w.coordinatorRunning && w.leases.length) return ok(JSON.stringify({ ok: false, error: { code: 'PRECONDITION', message: 'leases active' } }));
      const action = w.coordinatorRunning ? 'restarted' : 'started';
      w.coordinatorRunning = true;
      return env({ action, running: true, reason: 'coordinator started with the recovery prompt', telegram: false });
    }
    if (line === 'settings requests') return env({ requests: [] });
    return { code: 1, stdout: '', stderr: `unexpected exec ${line}` };
  };
  const regenerate = async () => { events.push('shim'); if (w.fail?.shim) throw new Error('EACCES'); return 'shims regenerated'; };
  const target = (o: { exec?: Exec; regenerate?: () => Promise<string> } = {}): HostUpgradeTarget => ({
    exec: o.exec ?? exec, prepared: async () => true, cliProblem: async () => null, shimPlan: 'regenerate the shims',
    regenerate: o.regenerate ?? regenerate, helpers: { live: () => [], stop: async () => true },
  });
  let t = 0;
  const opts = (over: Partial<UpgradeOptions> = {}, fakes: { exec?: Exec; regenerate?: () => Promise<string> } = {}): UpgradeOptions => ({
    projectId: ID, host: target(fakes), timeoutSec: 60,
    refresh: async () => { events.push('files'); return []; },
    materialize: async () => { events.push('secrets'); },
    sleep: async (ms) => { t += ms; }, clock: () => t, pollMs: 10_000,
    interrupt: { subscribe: () => () => undefined, exit: () => undefined, notice: () => undefined },
    ...over,
  });
  /** Calls that could change state (anything except reads). */
  const mutating = () => calls.filter((c) => !['status', 'settings requests'].includes(c.slice(1).filter((x) => x !== '--json').join(' ')));
  return { events, calls, exec, opts, mutating, elapsed: () => t };
}

const ids = (r: { steps: { id: string; status: string }[] }) => r.steps.map((s) => `${s.id}:${s.status}`);
const lease = (id: string, task: string, role = 'engineer'): LeaseInfo => ({ id, task_id: task, role });

describe('runUpgrade: the restarted coordinator\'s startup prompts (task-261)', () => {
  it('a slow start is waited for', async () => {
    const h = harness(world({ ready: ['starting', 'starting', 'ready'] }));
    const r = await runUpgrade(h.opts());
    expect(r.ok).toBe(true);
    expect(r.steps.find((s) => s.id === 'coordinator')).toMatchObject({ status: 'done', detail: expect.stringMatching(/; session ready$/) });
  });

  it.each([['waiting at a prompt', ['starting', 'waiting']], ['still starting at the deadline', ['starting']]] as const)('%s: the upgrade is not healthy and names the attach command', async (_n, ready) => {
    const h = harness(world({ ready: [...ready] }));
    const r = await runUpgrade(h.opts());
    expect(r.ok).toBe(false);
    expect(r.steps.find((s) => s.id === 'coordinator')).toMatchObject({ status: 'failed', detail: expect.stringMatching(new RegExp(`^restarted, but .*startup prompt.*${ATTACH}$`)) });
    expect(r.steps.find((s) => s.id === 'helpers-check')!.detail).not.toContain('did not restart');
    expect(h.elapsed()).toBeLessThanOrEqual(200_000);
  });
});

describe('runUpgrade', () => {
  it('runs every step in order', async () => {
    const w = world();
    const h = harness(w);
    const r = await runUpgrade(h.opts());
    expect(r.ok).toBe(true);
    expect(h.events).toEqual(['status', 'pause', 'files', 'secrets', 'shim', 'workspace', 'resume', 'coordinator']);
    expect(ids(r)).toEqual(['preflight:done', 'pause:done', 'drain:done', 'files:done', 'secrets:done', 'shim:done',
      'workspace:done', 'helpers:skipped', 'resume:done', 'coordinator:done', 'helpers-check:skipped']);
    expect(r).not.toHaveProperty('image');
    expect(r.coordinator).toMatchObject({ action: 'restarted', running: true });
    expect(w.paused.starts).toBe(false);
    expect(existsSync(join(projectPaths(ID).dir, 'upgrade.json'))).toBe(false);
    expect(formatUpgrade(r)).toContain('complete');
  });

  it('runs only the drain, setup, resume and restart verbs in the runtime: no import, no re-clone, no backlog writes', async () => {
    const w = world({ leaseTimeline: [[lease('l1', 'task-1')], []], leases: [lease('l1', 'task-1')] });
    const h = harness(w);
    await runUpgrade(h.opts());
    // `settings requests`: the open upgrade requests a successful upgrade marks applied.
    const verbs = h.calls.map((a) => a.slice(1).filter((x) => x !== '--json').slice(0, 2).join(' '));
    expect(new Set(verbs)).toEqual(new Set(['status', 'pause --starts', 'workspace setup', 'resume --starts', 'coordinator restart', 'settings requests']));
  });

  it('waits for active leases to end before touching the runtime', async () => {
    const a = lease('l1', 'task-1'), b = lease('l2', 'task-2', 'reviewer');
    const w = world({ leases: [a, b], leaseTimeline: [[a, b], [b], []] });
    const h = harness(w);
    const r = await runUpgrade(h.opts());
    expect(r.ok).toBe(true);
    expect(r.interrupted).toEqual([]);
    expect(h.events.slice(0, 6)).toEqual(['status', 'pause', 'status', 'status', 'status', 'files']);
    expect(h.elapsed()).toBe(30_000);
  });

  it('aborts on --timeout without --now: starts resumed, runtime untouched', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a], leaseTimeline: [[a]] });
    const h = harness(w);
    const err = await runUpgrade(h.opts({ timeoutSec: 25 })).catch((e) => e);
    expect(err).toMatchObject({ code: 'PRECONDITION' });
    expect(err.message).toMatch(/still active after 25s \(task-1\)/);
    expect(err.hint).toMatch(/--now/);
    expect(h.events.filter((e) => e !== 'status')).toEqual(['pause', 'resume']);
    expect(w.paused.starts).toBe(false);
    expect(w.coordinatorRunning).toBe(true);
    expect(h.elapsed()).toBe(25_000);
    expect(err.details.steps.map((s: { id: string; status: string }) => `${s.id}:${s.status}`)).toEqual(['preflight:done', 'pause:done', 'drain:failed', 'resume:done']);
    expect(existsSync(join(projectPaths(ID).dir, 'upgrade.json'))).toBe(false);
  });

  it('--now releases the remaining leases, reports them interrupted, and preserves the leases for recovery', async () => {
    const a = lease('l1', 'task-1'), b = lease('l2', 'task-2', 'tester');
    const w = world({ leases: [a, b], leaseTimeline: [[a, b]] });
    const h = harness(w);
    const r = await runUpgrade(h.opts({ timeoutSec: 0, now: true }));
    expect(r.ok).toBe(true);
    expect(r.interrupted).toEqual([a, b]);
    expect(h.events).toEqual(['status', 'pause', 'release:l1', 'release:l2', 'files', 'secrets', 'shim', 'workspace', 'resume', 'coordinator']);
    expect(r.steps.find((s) => s.id === 'drain')?.detail).toMatch(/released 2 lease\(s\) as interrupted/);
    expect(formatUpgrade(r)).toMatch(/Interrupted leases .*l1 \(task-1, engineer\), l2 \(task-2, tester\)/);
  });

  it('leaves starts paused by the user paused', async () => {
    const w = world({ paused: { intake: false, starts: true } });
    const h = harness(w);
    const r = await runUpgrade(h.opts());
    expect(h.events).not.toContain('pause');
    expect(h.events).not.toContain('resume');
    expect(w.paused.starts).toBe(true);
    expect(r.steps.find((s) => s.id === 'resume')).toMatchObject({ status: 'skipped', detail: expect.stringMatching(/paused before the upgrade/) });
  });

  it('--dry-run lists every step and changes nothing', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a] });
    const h = harness(w);
    const r = await runUpgrade(h.opts({ dryRun: true, now: true, timeoutSec: 0 }));
    expect(r.dryRun).toBe(true);
    expect(r.steps.map((s) => s.id)).toEqual(['preflight', 'pause', 'drain', 'files', 'secrets', 'shim', 'workspace', 'helpers', 'resume', 'coordinator', 'helpers-check']);
    expect(r.steps.filter((s) => s.id !== 'preflight').every((s) => s.status === 'planned')).toBe(true);
    expect(r.steps.find((s) => s.id === 'drain')?.detail).toMatch(/release 1 active lease\(s\) now .*l1 \(task-1, engineer\)/);
    expect(h.mutating()).toEqual([]);
    expect(h.events.filter((e) => e !== 'status')).toEqual([]);
    expect(existsSync(join(projectPaths(ID).dir, 'upgrade.json'))).toBe(false);
    expect(formatUpgrade(r)).toMatch(/dry run; nothing changed/);
  });

  it('continues after a failure past the shim step: still resumes starts and restarts the coordinator', async () => {
    const w = world({ fail: { workspace: true } });
    const h = harness(w);
    const r = await runUpgrade(h.opts());
    expect(r.ok).toBe(false);
    expect(h.events.slice(-3)).toEqual(['workspace', 'resume', 'coordinator']);
    expect(r.steps.find((s) => s.id === 'workspace')).toMatchObject({ status: 'failed', detail: expect.stringMatching(/disk full/) });
    expect(w.paused.starts).toBe(false);
    expect(w.coordinatorRunning).toBe(true);
  });

  it('a failed shim regeneration remembers its pause, so a rerun resumes starts', async () => {
    const w = world({ fail: { shim: true } });
    const h = harness(w);
    const err = await runUpgrade(h.opts()).catch((e) => e);
    expect(err.message).toMatch(/regenerating the host runtime shims: EACCES/);
    expect(err.hint).toMatch(/Rerun `minions upgrade`/);
    expect(w.paused.starts).toBe(true);
    expect(existsSync(join(projectPaths(ID).dir, 'upgrade.json'))).toBe(true);
    expect(h.events).not.toContain('workspace');

    // The rerun sees starts paused, but by the unfinished upgrade: it resumes them at the end.
    w.fail = {};
    const h2 = harness(w);
    const r = await runUpgrade(h2.opts());
    expect(r.ok).toBe(true);
    expect(h2.events).not.toContain('pause');
    expect(h2.events).toContain('resume');
    expect(w.paused.starts).toBe(false);
    expect(existsSync(join(projectPaths(ID).dir, 'upgrade.json'))).toBe(false);
  });

  it('a failed pause aborts before anything else and still tries to resume', async () => {
    const w = world({ fail: { pause: true } });
    const h = harness(w);
    const err = await runUpgrade(h.opts()).catch((e) => e);
    expect(err.message).toMatch(/aborted at pause/);
    expect(h.events).toEqual(['status', 'pause', 'resume']);
  });
});

// Graceful-upgrade probes: a live coordinator session during the drain, an upgrade killed mid-drain,
// a stale upgrade.json, the --now release race, and --timeout N --now.
describe('runUpgrade: interruption and recovery', () => {
  const markerFile = () => join(projectPaths(ID).dir, 'upgrade.json');
  const MARKER_AT = '2026-01-01T00:00:00.000Z';
  const writeMarker = (m: Record<string, unknown> = { pausedStarts: true, at: MARKER_AT, eventId: 7 }) => { mkdirSync(projectPaths(ID).dir, { recursive: true }); writeFileSync(markerFile(), JSON.stringify(m)); };
  /** The runtime state an upgrade killed after its pause leaves: starts paused by event 7, the marker's event. */
  const ourPause = () => ({ paused: { intake: false, starts: true }, startsChange: { id: 7, at: '2026-01-01T00:00:01.000Z', value: true }, lastEvent: 7 });

  it('the drain only polls status while the coordinator session runs: nothing is released, killed or regenerated early', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a], leaseTimeline: [[a], [a], [a], []] });
    const h = harness(w);
    let checked = 0;
    const r = await runUpgrade(h.opts({
      timeoutSec: 600,
      sleep: async (ms) => {
        // Every wait happens with the session alive and the runtime untouched.
        expect(w.coordinatorRunning).toBe(true);
        expect(h.events).not.toContain('shim');
        expect(h.mutating().filter((a) => !a.includes('pause'))).toEqual([]);
        checked++;
        await h.opts().sleep!(ms);
      },
    }));
    expect(r.ok).toBe(true);
    expect(checked).toBe(4); // initial read, then three polls still showing l1, then the empty set
    expect(r.interrupted).toEqual([]);
    expect(h.events.filter((e) => e.startsWith('release'))).toEqual([]);
    expect(h.events.indexOf('shim')).toBeGreaterThan(h.events.lastIndexOf('status'));
  });

  it('a run killed mid-drain leaves its pause and marker; the rerun finishes the drain and resumes starts', async () => {
    // State left by a SIGINT/SIGTERM during the wait: starts paused by the upgrade, marker on disk, lease active.
    const a = lease('l1', 'task-1');
    writeMarker();
    const w = world({ ...ourPause(), leases: [a], leaseTimeline: [[a], []] });
    const h = harness(w);
    const r = await runUpgrade(h.opts());
    expect(r.ok).toBe(true);
    expect(r.steps.find((s) => s.id === 'pause')).toMatchObject({ status: 'skipped', detail: expect.stringMatching(/unfinished upgrade/) });
    expect(h.events).not.toContain('pause');
    expect(h.events.slice(-2)).toEqual(['resume', 'coordinator']);
    expect(w.paused.starts).toBe(false);
    expect(existsSync(markerFile())).toBe(false);
  });

  it('a rerun after a killed run that times out again still resumes the inherited pause', async () => {
    const a = lease('l1', 'task-1');
    writeMarker();
    const w = world({ ...ourPause(), leases: [a], leaseTimeline: [[a]] });
    const h = harness(w);
    const err = await runUpgrade(h.opts({ timeoutSec: 10 })).catch((e) => e);
    expect(err).toMatchObject({ code: 'PRECONDITION' });
    // The inherited pause is kept (no new pause event); the drain request rides on it and resuming clears it.
    expect(h.events.filter((e) => e !== 'status')).toEqual(['drain', 'resume']);
    expect(w.paused.starts).toBe(false);
    expect(w.draining).toBeNull();
    expect(existsSync(markerFile())).toBe(false);
  });

  it('a stale marker after the user resumed manually: pauses and resumes normally and clears the marker', async () => {
    writeMarker();
    const w = world();
    const h = harness(w);
    const r = await runUpgrade(h.opts());
    expect(r.ok).toBe(true);
    expect(h.events).toEqual(['status', 'pause', 'files', 'secrets', 'shim', 'workspace', 'resume', 'coordinator']);
    expect(w.paused.starts).toBe(false);
    expect(existsSync(markerFile())).toBe(false);
  });

  it('--dry-run with a stale marker reads it but does not remove it or touch the runtime', async () => {
    writeMarker();
    const w = world(ourPause());
    const h = harness(w);
    const r = await runUpgrade(h.opts({ dryRun: true }));
    expect(r.steps.find((s) => s.id === 'resume')?.status).toBe('planned');
    expect(h.mutating()).toEqual([]);
    expect(existsSync(markerFile())).toBe(true);
  });

  it('--timeout N --now waits N seconds, lets finished leases end normally, then releases only the rest', async () => {
    const a = lease('l1', 'task-1'), b = lease('l2', 'task-2', 'reviewer');
    const w = world({ leases: [a, b], leaseTimeline: [[a, b], [b]] });
    const h = harness(w);
    const r = await runUpgrade(h.opts({ timeoutSec: 30, now: true }));
    expect(r.ok).toBe(true);
    expect(h.elapsed()).toBe(30_000);
    expect(r.interrupted).toEqual([b]);
    expect(h.events.filter((e) => e.startsWith('release'))).toEqual(['release:l2']);
    expect(h.events.indexOf('release:l2')).toBeLessThan(h.events.indexOf('shim'));
  });

  it('--now: a lease that ends between the last poll and its release (CONFLICT "already ended") counts as ended, and the upgrade goes on', async () => {
    const a = lease('l1', 'task-1'), b = lease('l2', 'task-2', 'tester');
    const w = world({ leases: [a, b], leaseTimeline: [[a, b]], releaseEnded: ['l1'] });
    const h = harness(w);
    const r = await runUpgrade(h.opts({ timeoutSec: 0, now: true }));
    expect(r.ok).toBe(true);
    expect(r.interrupted).toEqual([b]);
    expect(h.events).toEqual(['status', 'pause', 'release:l1', 'release:l2', 'files', 'secrets', 'shim', 'workspace', 'resume', 'coordinator']);
    expect(r.steps.find((s) => s.id === 'drain')).toMatchObject({ status: 'done', detail: expect.stringMatching(/released 1 lease\(s\) as interrupted: l2 .*; 1 lease\(s\) ended on their own before the release: l1/) });
    // The human (non-JSON) message from an older CLI is recognized too.
    const w2 = world({ leases: [a], leaseTimeline: [[a]] });
    const h2 = harness(w2);
    const exec: Exec = async (args, o) => {
      if (!args.includes('release')) return h2.exec(args, o);
      w2.leases = []; // it ended on its own
      return { code: 4, stdout: '', stderr: 'Lease l1 already ended (completed).' };
    };
    const r2 = await runUpgrade(h2.opts({ timeoutSec: 0, now: true }, { exec }));
    expect(r2.ok).toBe(true);
    expect(r2.interrupted).toEqual([]);
    expect(h2.events).toContain('shim');
  });

  it('--now: a release that fails for another reason aborts and lists the leases already released', async () => {
    const a = lease('l1', 'task-1'), b = lease('l2', 'task-2', 'tester');
    const w = world({ leases: [a, b], leaseTimeline: [[a, b]], releaseFail: ['l2'] });
    const h = harness(w);
    const err = await runUpgrade(h.opts({ timeoutSec: 0, now: true })).catch((e) => e);
    expect(err.message).toMatch(/aborted at drain: work release l2 failed in the host runtime: db locked; already released \(re-dispatched after the upgrade\): l1 \(task-1, engineer\)/);
    expect(err.details.steps.find((s: { id: string }) => s.id === 'drain')).toMatchObject({ status: 'failed', detail: expect.stringContaining('already released') });
    expect(h.events).not.toContain('shim');
    expect(h.events.at(-1)).toBe('resume');
    expect(w.paused.starts).toBe(false);
    expect(w.coordinatorRunning).toBe(true);
  });

  it('--now: a CONFLICT for another reason (not "already ended") is not taken as ended: the upgrade aborts', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a], leaseTimeline: [[a]] });
    const h = harness(w);
    const conflict = { code: 4, stdout: JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'Lease l1 is held by another coordinator.' } }) + '\n', stderr: 'already ended' };
    const exec: Exec = async (args, o) => (args.includes('release') ? conflict : h.exec(args, o));
    const err = await runUpgrade(h.opts({ timeoutSec: 0, now: true }, { exec })).catch((e) => e);
    expect(err.message).toMatch(/aborted at drain: work release l1 failed/);
    expect(h.events).not.toContain('shim');
    expect(w.paused.starts).toBe(false);
    // Another error code with an "already ended" message is not a race either.
    const w2 = world({ leases: [a], leaseTimeline: [[a]] });
    const h2 = harness(w2);
    const notFound = { code: 3, stdout: JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Lease l1 already ended (completed).' } }) + '\n', stderr: '' };
    const exec2: Exec = async (args, o) => (args.includes('release') ? notFound : h2.exec(args, o));
    const err2 = await runUpgrade(h2.opts({ timeoutSec: 0, now: true }, { exec: exec2 })).catch((e) => e);
    expect(err2.message).toMatch(/aborted at drain/);
    expect(h2.events).not.toContain('shim');
  });

  it('a failed drain poll is retried with backoff; the drain goes on when status answers again', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a], leaseTimeline: [[]], statusFailures: 2 });
    const logs: string[] = [];
    const h = harness(w);
    const r = await runUpgrade(h.opts({ log: (m) => logs.push(m) }));
    expect(r.ok).toBe(true);
    expect(h.events.slice(0, 6)).toEqual(['status', 'pause', 'status:failed', 'status:failed', 'status', 'files']);
    expect(h.elapsed()).toBe(10_000 + STATUS_RETRY_MS[0]! + STATUS_RETRY_MS[1]!);
    expect(logs.filter((l) => /status poll failed .*database is locked.*retrying in 2s/.test(l))).toHaveLength(1);
    expect(logs.filter((l) => /retrying in 5s/.test(l))).toHaveLength(1);
  });

  it('gives up after the retries: aborts at drain, starts resumed, runtime untouched', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a], leaseTimeline: [[a]], statusFailures: 99 });
    const h = harness(w);
    const err = await runUpgrade(h.opts()).catch((e) => e);
    expect(err.message).toMatch(new RegExp(`aborted at drain: the status poll failed ${STATUS_RETRY_MS.length + 1} times in a row`));
    expect(h.events.filter((e) => e === 'status:failed')).toHaveLength(STATUS_RETRY_MS.length + 1);
    expect(h.events.at(-1)).toBe('resume');
    expect(h.events).not.toContain('shim');
    expect(w.paused.starts).toBe(false);
  });

  it('a secrets failure aborts before the shim step: starts resumed, the runtime kept', async () => {
    const w = world();
    const h = harness(w);
    const err = await runUpgrade(h.opts({ materialize: async () => { throw new Error('keychain locked'); } })).catch((e) => e);
    expect(err).toMatchObject({ code: 'PRECONDITION' });
    expect(err.message).toMatch(/aborted at secrets: a stored token is not available to the runtime: keychain locked/);
    expect(err.hint).toMatch(/not regenerated/);
    expect(h.events).toEqual(['status', 'pause', 'files', 'resume']);
    expect(w.paused.starts).toBe(false);
    expect(w.coordinatorRunning).toBe(true);
  });
});

describe('runUpgrade: SIGINT/SIGTERM', () => {
  /** Fake signal source: `fire` delivers a signal and waits until its handler is done. */
  function signals() {
    let handler: ((s: NodeJS.Signals) => void) | null = null;
    const notices: string[] = [];
    const exits: number[] = [];
    let unsubscribed = false;
    let done: () => void = () => undefined;
    const hooks: InterruptHooks = {
      subscribe: (h) => { handler = h; return () => { unsubscribed = true; handler = null; }; },
      exit: (code) => { exits.push(code); done(); },
      notice: (m) => notices.push(m),
    };
    const fire = (s: NodeJS.Signals) => new Promise<void>((resolve) => { done = resolve; expect(handler).not.toBeNull(); handler!(s); });
    return { hooks, fire, notices, exits, unsubscribed: () => unsubscribed };
  }

  it('mid-drain: resumes the starts it paused, prints the rerun hint, exits 130, never regenerates the shims', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a], leaseTimeline: [[a]] });
    const h = harness(w);
    const sig = signals();
    let fired = false;
    const err = await runUpgrade(h.opts({ interrupt: sig.hooks, sleep: async () => { if (!fired) { fired = true; await sig.fire('SIGINT'); } } })).catch((e) => e);
    expect(sig.exits).toEqual([130]);
    expect(sig.notices).toHaveLength(1);
    expect(sig.notices[0]).toMatch(/interrupted \(SIGINT\): the shims were not regenerated and starts were resumed\. Rerun `minions upgrade`/);
    expect(h.events.filter((e) => e !== 'status')).toEqual(['pause', 'resume']);
    expect(w.paused.starts).toBe(false);
    expect(existsSync(join(projectPaths(ID).dir, 'upgrade.json'))).toBe(false);
    expect(err.message).toMatch(/interrupted \(SIGINT\)/);
    expect(sig.unsubscribed()).toBe(true);
  });

  it('during the pause itself: waits for the pause to land, then resumes (no pause left behind)', async () => {
    const w = world();
    const base = harness(w);
    const sig = signals();
    let pending: Promise<void> | null = null;
    const exec: Exec = async (args, o) => {
      // The signal arrives from the event loop while the pause exec is still running.
      if (args.includes('pause')) { setTimeout(() => { pending = sig.fire('SIGTERM'); }, 0); await new Promise((r) => setTimeout(r, 5)); }
      return base.exec(args, o);
    };
    const err = await runUpgrade(base.opts({ interrupt: sig.hooks }, { exec })).catch((e) => e);
    await pending;
    expect(sig.exits).toEqual([143]);
    expect(base.events).toEqual(['status', 'pause', 'resume']);
    expect(w.paused.starts).toBe(false);
    expect(err.message).toMatch(/interrupted \(SIGTERM\)/);
  });

  it('with starts paused by the user: nothing is resumed; only the drain request is cleared, then the hint', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ paused: { intake: false, starts: true }, startsChange: { id: 3, at: '2026-01-01T00:00:00.000Z', value: true }, lastEvent: 3, leases: [a], leaseTimeline: [[a]] });
    const h = harness(w);
    const sig = signals();
    await runUpgrade(h.opts({ interrupt: sig.hooks, sleep: async () => { await sig.fire('SIGINT'); } })).catch(() => undefined);
    expect(h.events.filter((e) => e !== 'status')).toEqual(['drain', 'undrain']);
    expect(w.paused.starts).toBe(true);
    expect(w.draining).toBeNull();
    expect(sig.notices[0]).toMatch(/the shims were not regenerated and the drain request cleared \(starts left paused\)\. Rerun `minions upgrade`/);
  });

  it('after the shim regeneration started: only prints the hint (no resume from the handler); the marker stays for the rerun', async () => {
    const w = world();
    const base = harness(w);
    const sig = signals();
    let markerAtSignal: boolean | null = null;
    const regenerate = async () => {
      const before = base.events.length;
      await sig.fire('SIGTERM');
      expect(base.events.length).toBe(before); // the handler ran no runtime command
      markerAtSignal = existsSync(join(projectPaths(ID).dir, 'upgrade.json'));
      return 'shims regenerated';
    };
    await runUpgrade(base.opts({ interrupt: sig.hooks }, { regenerate }));
    expect(sig.exits).toEqual([143]);
    expect(sig.notices).toHaveLength(1);
    expect(sig.notices[0]).toMatch(/interrupted \(SIGTERM\) after the shim regeneration started; the workspace is kept\. Rerun `minions upgrade` to finish/);
    expect(markerAtSignal).toBe(true);
  });

  it('during a status-retry backoff: resumes, prints the hint, stops polling, never regenerates the shims', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a], leaseTimeline: [[a]], statusFailures: 99 });
    const h = harness(w);
    const sig = signals();
    const slept: number[] = [];
    const err = await runUpgrade(h.opts({ interrupt: sig.hooks, sleep: async (ms) => { slept.push(ms); if (ms === STATUS_RETRY_MS[0]) await sig.fire('SIGINT'); } })).catch((e) => e);
    expect(slept).toEqual([10_000, STATUS_RETRY_MS[0]]);
    expect(h.events.filter((e) => e === 'status:failed')).toHaveLength(1);
    expect(h.events.filter((e) => !e.startsWith('status'))).toEqual(['pause', 'resume']);
    expect(w.paused.starts).toBe(false);
    expect(sig.exits).toEqual([130]);
    expect(sig.notices[0]).toMatch(/starts were resumed\. Rerun `minions upgrade`/);
    expect(err.message).toMatch(/interrupted \(SIGINT\)/);
  });

  it('during --now releases: the remaining leases are not released, starts resumed, never regenerates the shims', async () => {
    const a = lease('l1', 'task-1'), b = lease('l2', 'task-2', 'tester');
    const w = world({ leases: [a, b], leaseTimeline: [[a, b]] });
    const base = harness(w);
    const sig = signals();
    const exec: Exec = async (args, o) => {
      if (args.includes('release') && args.includes('l1')) await sig.fire('SIGTERM');
      return base.exec(args, o);
    };
    const err = await runUpgrade(base.opts({ timeoutSec: 0, now: true, interrupt: sig.hooks }, { exec })).catch((e) => e);
    expect(base.events.filter((e) => e !== 'status')).toEqual(['pause', 'resume', 'release:l1']);
    expect(base.events).not.toContain('release:l2');
    expect(base.events).not.toContain('shim');
    expect(sig.exits).toEqual([143]);
    expect(err.message).toMatch(/interrupted \(SIGTERM\)/);
  });

  it('a second signal exits at once, without waiting for the first one to finish', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a], leaseTimeline: [[a]] });
    const base = harness(w);
    let handler: ((s: NodeJS.Signals) => void) | null = null;
    const exits: number[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const exec: Exec = async (args, o) => {
      if (args.includes('resume')) await gate; // the first handler's resume hangs
      return base.exec(args, o);
    };
    const hooks: InterruptHooks = { subscribe: (h) => { handler = h; return () => { handler = null; }; }, exit: (c) => { exits.push(c); }, notice: () => undefined };
    let fired = false;
    const err = await runUpgrade(base.opts({ interrupt: hooks, sleep: async () => {
      if (fired) return;
      fired = true;
      handler!('SIGINT');
      await new Promise((r) => setTimeout(r, 5));
      expect(exits).toEqual([]); // the first signal is still resuming
      handler!('SIGTERM');
      expect(exits).toEqual([143]); // the second exits synchronously
      release();
    } }, { exec })).catch((e) => e);
    expect(err.message).toMatch(/interrupted \(SIGINT\)/);
    await new Promise((r) => setTimeout(r, 0));
    expect(exits).toEqual([143, 130]);
    expect(base.events).not.toContain('shim');
  });

  it('subscribes only for the runtime steps (not in a dry run) and unsubscribes when done', async () => {
    const h = harness(world());
    const sig = signals();
    await runUpgrade(h.opts({ interrupt: sig.hooks, dryRun: true }));
    expect(sig.unsubscribed()).toBe(false);
    await runUpgrade(h.opts({ interrupt: sig.hooks }));
    expect(sig.unsubscribed()).toBe(true);
    expect(sig.exits).toEqual([]);
  });
});

describe('runUpgrade: pause ownership (stale marker)', () => {
  const markerFile = () => join(projectPaths(ID).dir, 'upgrade.json');
  const writeMarker = (m: Record<string, unknown>) => { mkdirSync(projectPaths(ID).dir, { recursive: true }); writeFileSync(markerFile(), JSON.stringify(m)); };

  it('records the pause event id in the marker', async () => {
    const w = world({ lastEvent: 41, fail: { shim: true } });
    const h = harness(w);
    await runUpgrade(h.opts()).catch(() => undefined);
    expect(JSON.parse(readFileSync(markerFile(), 'utf8'))).toMatchObject({ pausedStarts: true, eventId: 42, at: expect.any(String) });
  });

  it('a stale marker does not claim a pause the user made after resuming by hand: left paused, marker dropped', async () => {
    // Upgrade paused (event 7) and died; the user resumed (8), later paused again (9) and reruns.
    writeMarker({ pausedStarts: true, at: '2026-01-01T00:00:00.000Z', eventId: 7 });
    const w = world({ paused: { intake: false, starts: true }, startsChange: { id: 9, at: '2026-01-02T00:00:00.000Z', value: true }, lastEvent: 9 });
    const h = harness(w);
    const r = await runUpgrade(h.opts());
    expect(r.ok).toBe(true);
    expect(h.events).not.toContain('pause');
    expect(h.events).not.toContain('resume');
    expect(w.paused.starts).toBe(true);
    expect(r.steps.find((s) => s.id === 'pause')?.detail).toMatch(/already paused \(left paused/);
    expect(r.steps.find((s) => s.id === 'resume')).toMatchObject({ status: 'skipped', detail: expect.stringMatching(/paused before the upgrade/) });
    expect(existsSync(markerFile())).toBe(false);
    // The dry run agrees.
    writeMarker({ pausedStarts: true, at: '2026-01-01T00:00:00.000Z', eventId: 7 });
    const d = await runUpgrade(harness(w).opts({ dryRun: true }));
    expect(d.steps.find((s) => s.id === 'resume')?.status).toBe('skipped');
  });

  it('a marker without an event id owns only a pause recorded right after it', async () => {
    writeMarker({ pausedStarts: true, at: '2026-01-01T00:00:00.000Z' });
    const user = world({ paused: { intake: false, starts: true }, startsChange: { id: 9, at: '2026-01-01T06:00:00.000Z', value: true }, lastEvent: 9 });
    const h = harness(user);
    await runUpgrade(h.opts());
    expect(h.events).not.toContain('resume');
    expect(user.paused.starts).toBe(true);

    writeMarker({ pausedStarts: true, at: '2026-01-01T00:00:00.000Z' });
    const ours = world({ paused: { intake: false, starts: true }, startsChange: { id: 9, at: '2026-01-01T00:00:02.000Z', value: true }, lastEvent: 9 });
    const h2 = harness(ours);
    await runUpgrade(h2.opts());
    expect(h2.events).toContain('resume');
    expect(ours.paused.starts).toBe(false);
  });

  it('an older runtime without pause events: the marker is trusted (previous behavior)', async () => {
    writeMarker({ pausedStarts: true, at: '2026-01-01T00:00:00.000Z' });
    const w = world({ legacyRuntime: true, paused: { intake: false, starts: true } });
    const h = harness(w);
    await runUpgrade(h.opts());
    expect(h.events).toContain('resume');
    expect(w.paused.starts).toBe(false);
  });

  it('inheritedPause: event id match, time window, legacy runtime', () => {
    const m: UpgradeMarker = { pausedStarts: true, at: '2026-01-01T00:00:00.000Z', eventId: 7 };
    const st = (starts: boolean, ch?: { id: number; at: string; value: boolean } | null) => ({ paused: { intake: false, starts }, activeLeases: [], ...(ch === undefined ? {} : { pauseChanges: { starts: ch } }) });
    expect(inheritedPause(m, st(true, { id: 7, at: 'x', value: true }))).toBe(true);
    expect(inheritedPause(m, st(true, { id: 8, at: m.at, value: true }))).toBe(false);
    expect(inheritedPause(m, st(false, { id: 7, at: m.at, value: true }))).toBe(false);
    expect(inheritedPause(m, st(true, null))).toBe(false);
    expect(inheritedPause(m, st(true))).toBe(true);
    expect(inheritedPause(undefined, st(true))).toBe(false);
    expect(inheritedPause(m, null)).toBe(false);
    const old: UpgradeMarker = { pausedStarts: true, at: m.at };
    expect(inheritedPause(old, st(true, { id: 1, at: '2026-01-01T00:01:00.000Z', value: true }))).toBe(true);
    expect(inheritedPause(old, st(true, { id: 1, at: '2026-01-01T01:00:00.000Z', value: true }))).toBe(false);
  });

});

describe('runUpgrade: drain request (workers wind down)', () => {
  const execLines = (h: ReturnType<typeof harness>) => h.calls.map((a) => a.slice(1).join(' '));

  it('requests the drain with the pause, reports the wind-down, and clears it when starts resume at the end', async () => {
    const a = lease('l1', 'task-1'), b = lease('l2', 'task-2', 'reviewer');
    const w = world({ leases: [a, b], leaseTimeline: [[a, b], [b], []] });
    const h = harness(w);
    const logs: string[] = [];
    const r = await runUpgrade(h.opts({ log: (m) => logs.push(m) }));
    expect(r.ok).toBe(true);
    expect(execLines(h)).toContain('pause --starts --drain --reason upgrade --json');
    expect(execLines(h)).not.toContain('pause --starts --json');
    expect(r.steps.find((s) => s.id === 'pause')?.detail).toBe('new starts paused; drain requested');
    expect(logs).toContain('winding down 2 active lease(s): l1 (task-1, engineer), l2 (task-2, reviewer)');
    expect(logs).toContain('winding down 1 active lease(s): l2 (task-2, reviewer)');
    expect(r.steps.find((s) => s.id === 'drain')).toMatchObject({ status: 'done', detail: expect.stringMatching(/2 lease\(s\) wound down; their tasks are re-dispatched/) });
    expect(w.draining).toBeNull();
    expect(w.paused.starts).toBe(false);
    expect(h.events.slice(-2)).toEqual(['resume', 'coordinator']);
  });

  it('an abort on --timeout clears the drain together with the pause', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a], leaseTimeline: [[a]] });
    const h = harness(w);
    const err = await runUpgrade(h.opts({ timeoutSec: 10 })).catch((e) => e);
    expect(err).toMatchObject({ code: 'PRECONDITION' });
    expect(w.draining).toBeNull();
    expect(w.paused.starts).toBe(false);
  });

  it('--now stays the hard fallback: the drain is requested, then the rest is released', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ leases: [a], leaseTimeline: [[a]] });
    const h = harness(w);
    const r = await runUpgrade(h.opts({ timeoutSec: 20, now: true }));
    expect(r.ok).toBe(true);
    expect(r.interrupted).toEqual([a]);
    expect(h.events.filter((e) => e !== 'status').slice(0, 2)).toEqual(['pause', 'release:l1']);
    expect(w.draining).toBeNull();
  });

  it('starts paused by the user: the drain is requested on top, and only the drain is cleared at the end', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ paused: { intake: false, starts: true }, startsChange: { id: 3, at: '2026-01-01T00:00:00.000Z', value: true }, lastEvent: 3, leases: [a], leaseTimeline: [[a], []] });
    const h = harness(w);
    const r = await runUpgrade(h.opts());
    expect(r.ok).toBe(true);
    expect(h.events.filter((e) => e !== 'status')).toEqual(['drain', 'files', 'secrets', 'shim', 'workspace', 'undrain', 'coordinator']);
    expect(w.startsChange?.id).toBe(3); // the user's pause event is untouched
    expect(w.paused.starts).toBe(true);
    expect(w.draining).toBeNull();
    expect(r.steps.find((s) => s.id === 'resume')).toMatchObject({ status: 'done', detail: expect.stringMatching(/drain request cleared; starts were paused before the upgrade/) });
  });

  it('a drain left by an earlier run is cleared at the end even with nothing to wind down', async () => {
    const w = world({ paused: { intake: false, starts: true }, draining: { reason: 'upgrade', requestedAt: '2026-01-01T00:00:00.000Z', eventId: 1 }, lastEvent: 1 });
    const h = harness(w);
    await runUpgrade(h.opts());
    expect(h.events).toContain('undrain');
    expect(h.events).not.toContain('drain');
    expect(w.draining).toBeNull();
  });

  it('a runtime without drain support (older CLI) is paused the old way and only waited for', async () => {
    const a = lease('l1', 'task-1');
    const w = world({ noDrain: true, leases: [a], leaseTimeline: [[a], []] });
    const h = harness(w);
    const logs: string[] = [];
    const r = await runUpgrade(h.opts({ log: (m) => logs.push(m) }));
    expect(r.ok).toBe(true);
    expect(execLines(h).slice(1, 3)).toEqual(['pause --starts --drain --reason upgrade --json', 'pause --starts --json']);
    expect(logs.some((l) => /does not support drain requests/.test(l))).toBe(true);
    expect(logs).toContain('waiting for 1 active lease(s): l1 (task-1, engineer)');
    expect(r.steps.find((s) => s.id === 'pause')?.detail).toBe('new starts paused');
    expect(w.paused.starts).toBe(false);
  });

  it('--dry-run plans the drain request', async () => {
    const a = lease('l1', 'task-1');
    const h = harness(world({ leases: [a] }));
    const r = await runUpgrade(h.opts({ dryRun: true }));
    expect(r.steps.find((s) => s.id === 'pause')?.detail).toMatch(/request a drain/);
    expect(r.steps.find((s) => s.id === 'drain')?.detail).toMatch(/ask 1 worker\(s\) to commit work in progress and return partial results, wait up to 60s/);
    expect(h.mutating()).toEqual([]);
  });
});

describe('upgradeTimeout (--timeout)', () => {
  it('defaults to 1800, or 0 with --now; takes whole seconds; refuses empty, negative and fractional values', () => {
    expect(upgradeTimeout(undefined, false)).toBe(1800);
    expect(upgradeTimeout(undefined, true)).toBe(0);
    expect(upgradeTimeout('0', false)).toBe(0);
    expect(upgradeTimeout('90', true)).toBe(90);
    for (const bad of ['', ' ', '-1', '1.5', 'abc', '1e3', '0x10']) {
      expect(() => upgradeTimeout(bad, false)).toThrow(/--timeout must be a whole number of seconds/);
    }
  });
});

// task-46: after the cli step rebuilds/reinstalls the CLI, the files step runs in the new CLI (the hand-off)
// and renders the plugin from the new package, so the directory the runtime loads is current.
describe('plugin regeneration after a CLI rebuild in the same upgrade run', () => {
  const NEW_LINE = 'NEW PACKAGE: hand results off with `minions work submit`.';
  let prevTemplates: string | undefined;
  beforeEach(() => { prevTemplates = process.env.MINIONS_TEMPLATES; });
  afterEach(() => { if (prevTemplates === undefined) delete process.env.MINIONS_TEMPLATES; else process.env.MINIONS_TEMPLATES = prevTemplates; });
  const templates = (name: string) => {
    const dir = join(home.root, name); // removed with the test home
    cpSync(join(import.meta.dirname, '..', '..', 'templates', 'plugin'), join(dir, 'plugin'), { recursive: true });
    return dir;
  };

  it('the continued run regenerates the plugin from the rebuilt package and reports that it matches', async () => {
    const oldPkg = templates('old-pkg');
    const newPkg = templates('new-pkg');
    for (const f of ['agents/engineer.md', 'coordinator.md']) appendFileSync(join(newPkg, 'plugin', f), `\n${NEW_LINE}\n`);
    // Installed with the old package.
    process.env.MINIONS_TEMPLATES = oldPkg;
    const init = await runInit({ mode: 'independent', path: makeRepo(home.root), yes: true, visibility: 'private' });
    const project = await loadProjectJson(init.plan.projectId);
    const config = (await loadEffectiveConfig(project)).config;
    const pluginDir = projectPaths(project.projectId).pluginDir;
    const engineer = join(pluginDir, 'agents', 'engineer.md');
    expect(readFileSync(engineer, 'utf8')).not.toContain(NEW_LINE);

    const w = world();
    const h = harness(w);
    const order: string[] = [];
    const r = await runUpgrade(h.opts({
      projectId: project.projectId,
      // The old process must not refresh anything: everything after the cli step runs in the new CLI.
      refresh: async () => { throw new Error('the old CLI must not regenerate files'); },
      source: async () => {
        order.push('cli: rebuilt');
        // The hand-off: the new CLI (a fresh process whose templates are the new package's) runs the rest.
        process.env.MINIONS_TEMPLATES = newPkg;
        const continued = await runUpgrade(h.opts({
          projectId: project.projectId,
          refresh: async () => { order.push('files'); return refreshDerived(project, config); },
          checkPlugin: async () => pluginMismatch(await checkPlugin(project, config)),
        }));
        return { steps: [{ id: 'cli', status: 'done', detail: 'rebuilt' }], ok: true, sync: null, cli: null, stop: null, continued };
      },
    }));
    expect(order).toEqual(['cli: rebuilt', 'files']);
    expect(r.ok).toBe(true);
    expect(r.continued).toBe(true);
    // The plugin regeneration lands before the shim step and the coordinator restart, which loads the new definitions.
    expect(h.events.indexOf('files')).toBeLessThan(h.events.indexOf('shim'));
    expect(h.events.indexOf('files')).toBeLessThan(h.events.indexOf('coordinator'));
    expect(readFileSync(engineer, 'utf8')).toContain(NEW_LINE);
    expect(readFileSync(join(pluginDir, 'coordinator.md'), 'utf8')).toContain(NEW_LINE);
    expect(r.plugin).toEqual({ matches: true, detail: 'matches the installed package' });
    expect(r.steps.find((s) => s.id === 'files')?.detail).toBe('derived files regenerated; plugin matches the installed package');
  });

  it('reports a plugin that still differs after the refresh (a file the user edited is kept)', async () => {
    const w = world();
    const h = harness(w);
    const logs: string[] = [];
    const r = await runUpgrade(h.opts({ log: (m) => logs.push(m), checkPlugin: async () => '1 file(s) differ from the installed package (coordinator.md)' }));
    expect(r.ok).toBe(true);
    expect(r.plugin).toEqual({ matches: false, detail: '1 file(s) differ from the installed package (coordinator.md)' });
    expect(r.steps.find((s) => s.id === 'files')?.detail).toContain('plugin 1 file(s) differ from the installed package');
    expect(logs).toContain('warning: plugin 1 file(s) differ from the installed package (coordinator.md)');
    expect(formatUpgrade(r)).toContain('plugin 1 file(s) differ');
  });

  it('a failing plugin comparison is reported, not fatal', async () => {
    const h = harness(world());
    const r = await runUpgrade(h.opts({ checkPlugin: async () => { throw new Error('templates missing'); } }));
    expect(r.ok).toBe(true);
    expect(r.plugin?.matches).toBe(false);
    expect(r.plugin?.detail).toContain('could not be compared with the installed package: templates missing');
  });
});

// task-190: keys an earlier minions wrote into config.local.json and the schema later dropped (REMOVED_KEYS).
describe('upgrade with a config.local.json written by an earlier minions', () => {
  it('loads the config and runs the upgrade (files step included): the removed keys are dropped, not refused', async () => {
    const init = await runInit({ mode: 'independent', path: makeRepo(home.root), yes: true, visibility: 'private' });
    const project = await loadProjectJson(init.plan.projectId);
    const before = (await loadEffectiveConfig(project)).config;
    writeFileSync(projectPaths(project.projectId).configLocalJson, JSON.stringify({
      delivery: { mode: 'local', provider: 'github' },
      verification: { ciAuthority: 'advisory', testerRequired: true },
      capabilities: { 'pr.merge': 'deny' },
    }));
    const config = (await loadEffectiveConfig(project)).config;
    expect(config).toEqual(before);
    const r = await runUpgrade(harness(world()).opts({ projectId: project.projectId, refresh: async () => refreshDerived(project, (await loadEffectiveConfig(project)).config) }));
    expect(r.ok).toBe(true);
    expect(r.steps.find((s) => s.id === 'files')?.status).toBe('done');
  });
});
