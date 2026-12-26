// Process identities and lookups on a fake /proc tree (runner/record.ts, runner/escapees.ts): what the supervisor and
// the integrator check before they signal a process. The macOS `ps` view is in process-facts.test.ts.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ancestorsOf, hasEnvEntry } from '../../src/runtime/runner/escapees.js';
import { groupMembers, hostIdentity, isAlive, procIdentity } from '../../src/runtime/runner/record.js';
import { tmp } from './fixtures.js';

interface Proc { pid: number; ppid: number; pgrp?: number; start?: number; state?: string; env?: string[] }

function fakeProc(procs: Proc[]): string {
  const root = tmp('minions-proc-');
  for (const p of procs) {
    const dir = join(root, String(p.pid));
    mkdirSync(dir, { recursive: true });
    const rest = [p.state ?? 'S', p.ppid, p.pgrp ?? p.pid, ...Array<number>(16).fill(0), p.start ?? 100];
    writeFileSync(join(dir, 'stat'), `${p.pid} (x) y) ${rest.join(' ')} 0 0\n`);
    writeFileSync(join(dir, 'status'), `Name:\tx\nPPid:\t${p.ppid}\n`);
    if (p.env) writeFileSync(join(dir, 'environ'), p.env.map((e) => `${e}\0`).join(''));
  }
  mkdirSync(join(root, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), 'boot-1\n');
  return root;
}

describe('process identities on /proc', () => {
  it('isAlive needs the same start time and no zombie; hostIdentity is the boot and the start of pid 1', async () => {
    const proc = fakeProc([{ pid: 1, ppid: 0, start: 7 }, { pid: 50, ppid: 1, start: 500 }, { pid: 60, ppid: 1, start: 600, state: 'Z' }]);
    expect(await procIdentity(50, proc)).toEqual({ pid: 50, startTime: '500' });
    expect(await isAlive({ pid: 50, startTime: '500' }, proc)).toBe(true);
    expect(await isAlive({ pid: 50, startTime: '499' }, proc)).toBe(false); // a reused pid
    expect(await isAlive({ pid: 60, startTime: '600' }, proc)).toBe(false);
    expect(await isAlive({ pid: 70, startTime: '700' }, proc)).toBe(false);
    expect(await hostIdentity(proc)).toEqual({ bootId: 'boot-1', containerStart: '7' });
  });

  it('groupMembers: live members of the group, none that started before it', async () => {
    const proc = fakeProc([{ pid: 50, ppid: 1, start: 500 }, { pid: 51, ppid: 50, pgrp: 50, start: 510 }, { pid: 52, ppid: 1, pgrp: 50, start: 90 },
      { pid: 53, ppid: 50, pgrp: 50, start: 520, state: 'Z' }, { pid: 60, ppid: 1, start: 500 }]);
    expect((await groupMembers(50, '500', proc)).sort()).toEqual([50, 51]);
  });

  it('ancestorsOf: nearest first, ends at init, and at a cycle or a process that is gone', async () => {
    const proc = fakeProc([{ pid: 1, ppid: 0 }, { pid: 50, ppid: 1 }, { pid: 51, ppid: 50 }, { pid: 70, ppid: 71 }, { pid: 71, ppid: 70 }, { pid: 80, ppid: 81 }]);
    expect(await ancestorsOf(51, proc)).toEqual([51, 50, 1]);
    expect(await ancestorsOf(70, proc)).toEqual([70, 71]);
    expect(await ancestorsOf(80, proc)).toEqual([80, 81]);
  });

  it('hasEnvEntry matches the exact entry only; an unreadable environ is no match', async () => {
    const proc = fakeProc([{ pid: 50, ppid: 1, env: ['PATH=/bin', 'MINIONS_SESSION=task:task-1'] }, { pid: 51, ppid: 1 }]);
    expect(await hasEnvEntry(50, 'MINIONS_SESSION=task:task-1', proc)).toBe(true);
    expect(await hasEnvEntry(50, 'MINIONS_SESSION=task:task', proc)).toBe(false);
    expect(await hasEnvEntry(50, 'SESSION=task:task-1', proc)).toBe(false);
    expect(await hasEnvEntry(51, 'PATH=/bin', proc)).toBe(false);
  });
});
