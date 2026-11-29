// Entry of the `telegram-channel` bin (bundled to plugin/server/cli.js): runs src/cli.ts with the real process.
// The process facts here back only the plain-claude lock (first live session wins): whether the lock holder is alive and
// its start time (so a reused pid reads as stale). The channel never signals or inspects other processes outside minions.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import type { ChannelProc } from './channel/server.js';
import { runCli } from './cli.js';

/** Start time of `pid`: field 22 of /proc/<pid>/stat on Linux, `ps -o lstart=` elsewhere; null when unknown. */
function startTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch { /* no /proc */ }
  try {
    const out = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' } }).trim();
    return out || null;
  } catch { return null; }
}

const systemProc: ChannelProc = {
  alive: (pid) => {
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
  },
  startTime,
  cmdline: () => null,
  parentOf: () => null,
  kill: () => undefined,
};

const isTty = !!process.stdin.isTTY && !!process.stdout.isTTY;
process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, isTty, proc: systemProc,
  ask: async (q) => {
    if (!isTty) return null;
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try { return await rl.question(`${q} `); } finally { rl.close(); }
  },
});
