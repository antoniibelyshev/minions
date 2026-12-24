// The coordinator's ready signal, its alert and the kept CLAUDE_CONFIG_DIR (task-261), without processes. The whole path
// with a fake claude in tmux: coordinator-ready-tmux.test.ts.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  configDirChange, coordinatorReady, humanReady, isReady, markReady, READY_TIMEOUT_MS, recordConfigDir, START_ID_ENV, startReadyWatch, waitingNotice, waitingText, withConfigDir, wrapperLog,
} from '../../src/runtime/coordinator-ready.js';
import { openDb } from '../../src/runtime/db.js';
import { enqueue, pending } from '../../src/runtime/outbox.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { tmp } from './fixtures.js';

const T0 = Date.parse('2026-12-23T17:37:00.000Z');
const lock = { pid: 42, acquiredAt: '2026-12-23T17:36:58.000Z' };

function launched(startId?: string) {
  const state = tmp('minions-ready-unit-');
  const paths = runtimePaths({ MINIONS_STATE_DIR: state, MINIONS_TMUX_SOCKET: 'minions-0123456789ab' });
  writeFileSync(paths.coordinatorLaunch, JSON.stringify({ version: 1, pid: 42, startedAt: new Date(T0).toISOString(), ...(startId ? { startId } : {}) }));
  return paths;
}

describe('coordinatorReady', () => {
  it('starting, waiting after the timeout, ready once this launch\'s SessionStart hook ran', async () => {
    const paths = launched('s-2');
    const at = (ms: number) => coordinatorReady(paths, lock, { now: T0 + ms })?.state;
    expect(at(READY_TIMEOUT_MS - 1)).toBe('starting');
    expect(at(READY_TIMEOUT_MS)).toBe('waiting');
    await markReady(paths, { [START_ID_ENV]: 's-1' }); // the previous launch's session
    expect(at(READY_TIMEOUT_MS)).toBe('waiting');
    await markReady(paths, { [START_ID_ENV]: 's-2' });
    expect(at(READY_TIMEOUT_MS)).toBe('ready');
    expect(humanReady(coordinatorReady(paths, lock)!)).toEqual([]);
  });

  it('nothing without a live lock or for a launch of an older minions; starting while the new wrapper has not launched claude', () => {
    expect(coordinatorReady(launched('s'), null)).toBeNull();
    expect(coordinatorReady(launched(), lock)).toBeNull();
    expect(coordinatorReady(launched('s'), { ...lock, pid: 43 })).toMatchObject({ state: 'starting', since: lock.acquiredAt });
  });

  it('a hook outside a coordinator launch records nothing', async () => {
    const paths = launched('s');
    expect(await markReady(paths, {})).toBe(false);
    expect(isReady(paths, 's')).toBe(false);
  });

  it('the text with the attach command fits the upgrade\'s 300-character step errors', () => {
    const text = `restarted, but ${waitingText(coordinatorReady(launched('s'), lock)!)}`;
    expect(text.length).toBeLessThanOrEqual(300);
    expect(text).toMatch(/tmux -L minions-0123456789ab attach -t coordinator$/);
  });
});

describe('the alert', () => {
  function watch(ready: () => boolean, alert: () => void) {
    const timers: { fn: () => void; ms: number; off?: boolean }[] = [];
    const stop = startReadyWatch({ ready, alert, timer: (fn, ms) => { const t: (typeof timers)[number] = { fn, ms }; timers.push(t); return () => { t.off = true; }; } });
    return { timers, stop };
  }

  it('is queued once per launch; not when ready', () => {
    const db = openDb(join(tmp('minions-ready-db-'), 'minions.db'));
    const notice = waitingNotice('s', { since: 'x', attach: 'tmux attach -t coordinator', configDirChange: { from: null, to: '/b' } });
    const w = watch(() => false, () => { enqueue(db, notice); });
    expect(w.timers.map((t) => t.ms)).toEqual([READY_TIMEOUT_MS]);
    w.timers[0]!.fn();
    enqueue(db, notice);
    expect(pending(db).map((i) => i.text)).toEqual([expect.stringMatching(/tmux attach -t coordinator\nCLAUDE_CONFIG_DIR changed from the default/)]);
    expect(w.timers).toHaveLength(1);
    db.close();
    const alert = vi.fn();
    watch(() => true, alert).timers[0]!.fn();
    expect(alert).not.toHaveBeenCalled();
  });

  it('a failed enqueue is tried again until the watch stops', () => {
    const alert = vi.fn().mockImplementationOnce(() => { throw new Error('database is locked'); });
    const w = watch(() => false, alert);
    w.timers[0]!.fn();
    expect(w.timers).toHaveLength(2);
    w.stop();
    expect(w.timers[1]!.off).toBe(true);
    w.timers[1]!.fn();
    expect(alert).toHaveBeenCalledTimes(2);
    expect(w.timers).toHaveLength(2);
  });
});

describe('CLAUDE_CONFIG_DIR', () => {
  it('is compared with the last launch: unset and set differ, a first launch has nothing to compare', async () => {
    const paths = launched();
    expect(configDirChange(paths, { CLAUDE_CONFIG_DIR: '/a' })).toBeNull();
    await recordConfigDir(paths, {});
    expect(configDirChange(paths, {})).toBeNull();
    expect(configDirChange(paths, { CLAUDE_CONFIG_DIR: '/a' })).toEqual({ from: null, to: '/a' });
    await recordConfigDir(paths, { CLAUDE_CONFIG_DIR: '/a' });
    expect(configDirChange(paths, { CLAUDE_CONFIG_DIR: '/a/' })).toBeNull();
    expect(withConfigDir({ X: '1', CLAUDE_CONFIG_DIR: '/a' }, null)).toEqual({ X: '1' });
  });

  it('is recorded outside the agent-writable state dir on the host', () => {
    const root = tmp('minions-ready-host-');
    const env = { MINIONS_RUNTIME: 'host', MINIONS_PROJECT_DIR: root, MINIONS_STATE_DIR: join(root, 'host', 'state'), MINIONS_WORKSPACE: join(root, 'host', 'workspace') };
    expect(runtimePaths(env).coordinatorConfigDir).toBe(join(root, 'host', 'claude', 'coordinator-config-dir.json'));
  });
});

it('the wrapper writes to the terminal only while claude does not own it', () => {
  const dir = tmp('minions-ready-log-');
  mkdirSync(dir, { recursive: true });
  const shown: string[] = [];
  const out = wrapperLog(join(dir, 'logs', 'w.log'), (l) => shown.push(l));
  out.log('before');
  out.claudeRuns(true);
  out.log('minions: routine pass timed out after 5 min');
  out.claudeRuns(false);
  out.log('after');
  expect(shown).toEqual(['before', 'after']);
  expect(readFileSync(join(dir, 'logs', 'w.log'), 'utf8')).toMatch(/^\S+Z minions: routine pass timed out after 5 min\n$/);
});
