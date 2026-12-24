// The suite holds a macOS idle-sleep assertion while it runs (test/setup/keep-awake.ts, task-265).
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { keepAwake } from './setup/keep-awake.js';

function fakeSpawn() {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn(), kill: vi.fn() });
  const start = vi.fn(() => child);
  return { child, start, spawn: start as unknown as typeof spawn };
}

describe('keepAwake', () => {
  it('on macOS blocks idle sleep for the life of this process, does not hold it open, and stops at teardown', () => {
    const f = fakeSpawn();
    const stop = keepAwake('darwin', f.spawn);
    expect(f.start).toHaveBeenCalledWith('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    expect(f.child.unref).toHaveBeenCalled();
    expect(f.child.kill).not.toHaveBeenCalled();
    stop();
    expect(f.child.kill).toHaveBeenCalledTimes(1);
  });

  it('a failed start does not fail the suite', () => {
    const f = fakeSpawn();
    keepAwake('darwin', f.spawn);
    expect(() => f.child.emit('error', new Error('ENOENT'))).not.toThrow();
  });

  it('starts nothing on other platforms', () => {
    const f = fakeSpawn();
    keepAwake('linux', f.spawn)();
    expect(f.start).not.toHaveBeenCalled();
  });
});
