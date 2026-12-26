// Process identities shared by the supervisor, the integrator, the dispatcher and the jobs: a process is identified by
// pid plus start time, and a host by its boot and container (or launchd) start, so a record never matches a reused pid.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { systemProcessFacts, type ProcessFacts } from '../process-facts.js';

/** A process, identified by pid plus start time (/proc/<pid>/stat field 22, clock ticks since boot). */
export interface ProcIdentity { pid: number; startTime: string }

/** The boot and container instance a record was written in; a record from another one has no live processes. */
export interface HostIdentity { bootId: string; containerStart: string }

/**
 * Where process facts come from: a /proc root (Linux, or a fake tree in tests), or a ProcessFacts view (`ps` and
 * `sysctl`, src/runtime/process-facts.ts). The default `/proc` resolves to the `ps` view on darwin, which has no /proc.
 */
export type ProcSource = string | ProcessFacts;
const psSource = (proc: ProcSource): ProcessFacts | null =>
  typeof proc !== 'string' ? proc : proc === '/proc' ? systemProcessFacts() : null;

/**
 * Field 22 (start time) and field 5 (pgrp) of /proc/<pid>/stat; null when the process is gone. From `ps` the start
 * time is in epoch seconds and the state is the first `stat` letter (`Z` = zombie, as in /proc).
 */
export async function procStat(pid: number, proc: ProcSource = '/proc'): Promise<{ startTime: string; pgrp: number; state: string } | null> {
  const ps = psSource(proc);
  if (ps) {
    const p = ps.process(pid);
    return p ? { startTime: p.startTime, pgrp: p.pgid, state: p.state } : null;
  }
  if (typeof proc !== 'string') return null;
  try {
    const text = await readFile(join(proc, String(pid), 'stat'), 'utf8');
    const f = text.slice(text.lastIndexOf(')') + 2).split(' ');
    // f[0] is field 3 (state); field n is f[n - 3].
    const startTime = f[19], pgrp = Number(f[2]), state = f[0] ?? '';
    if (!startTime || !/^\d+$/.test(startTime)) return null;
    return { startTime, pgrp, state };
  } catch { return null; }
}

export async function procIdentity(pid: number, proc: ProcSource = '/proc'): Promise<ProcIdentity | null> {
  const s = await procStat(pid, proc);
  return s ? { pid, startTime: s.startTime } : null;
}

/** Alive and the same process (not a reused pid); a zombie counts as gone. */
export async function isAlive(p: ProcIdentity | null, proc: ProcSource = '/proc'): Promise<boolean> {
  if (!p) return false;
  const s = await procStat(p.pid, proc);
  return !!s && s.startTime === p.startTime && s.state !== 'Z';
}

/** The boot id and the start time of pid 1 (the container's init; launchd on macOS, where the boot id is from sysctl). */
export async function hostIdentity(proc: ProcSource = '/proc'): Promise<HostIdentity | null> {
  const ps = psSource(proc);
  if (ps) {
    const bootId = ps.bootId();
    const init = ps.process(1);
    return bootId && init ? { bootId, containerStart: init.startTime } : null;
  }
  if (typeof proc !== 'string') return null;
  try {
    const bootId = (await readFile(join(proc, 'sys', 'kernel', 'random', 'boot_id'), 'utf8')).trim();
    const init = await procStat(1, proc);
    if (!bootId || !init) return null;
    return { bootId, containerStart: init.startTime };
  } catch { return null; }
}

export const sameHost = (a: HostIdentity | null, b: HostIdentity | null): boolean =>
  !!a && !!b && a.bootId === b.bootId && a.containerStart === b.containerStart;

/** Live members of process group `pgid` started no earlier than `notBefore` (guards against a reused pgid). */
export async function groupMembers(pgid: number, notBefore: string, proc: ProcSource = '/proc'): Promise<number[]> {
  const out: number[] = [];
  const ps = psSource(proc);
  if (ps) return ps.list().filter((s) => s.pgid === pgid && s.state !== 'Z' && BigInt(s.startTime) >= BigInt(notBefore)).map((s) => s.pid);
  if (typeof proc !== 'string') return out;
  let names: string[];
  try { names = await readdir(proc); } catch { return out; }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    const s = await procStat(Number(n), proc);
    if (s && s.pgrp === pgid && s.state !== 'Z' && BigInt(s.startTime) >= BigInt(notBefore)) out.push(Number(n));
  }
  return out;
}
