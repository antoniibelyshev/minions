// Process lookups of the session supervisor's reap (src/runtime/supervisor.ts): the ancestry it must spare and the
// environment marker that identifies a session's processes. The /proc root is injectable (tests use a fake tree).
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** `PPid` of /proc/<pid>/status; null when the process is gone or the file unreadable. */
async function parentOf(pid: number, proc: string): Promise<number | null> {
  let text: string;
  try { text = await readFile(join(proc, String(pid), 'status'), 'utf8'); } catch { return null; }
  const m = /^PPid:\s*(\d+)\s*$/m.exec(text);
  return m ? Number(m[1]) : null;
}

/** True when /proc/<pid>/environ has the exact `NAME=value` entry; false when it has not or is unreadable. */
export async function hasEnvEntry(pid: number, entry: string, proc = '/proc'): Promise<boolean> {
  let env: string;
  try { env = await readFile(join(proc, String(pid), 'environ'), 'utf8'); } catch { return false; }
  return env.split('\0').includes(entry);
}

/** The pid and its ancestors (through PPid), nearest first. */
export async function ancestorsOf(pid: number, proc = '/proc'): Promise<number[]> {
  const out: number[] = [];
  const seen = new Set<number>();
  let cur: number | null = pid;
  while (cur !== null && cur > 0 && !seen.has(cur) && out.length < 4096) {
    seen.add(cur);
    out.push(cur);
    cur = await parentOf(cur, proc);
  }
  return out;
}
