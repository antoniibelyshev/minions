// runner/supervise.ts with real child processes: the stop order, the drain grace and that no group member outlives
// its leader. Workers, sessions, jobs and the integrator all depend on it.
import { describe, expect, it } from 'vitest';
import { supervise, type StopReason, type SuperviseTiming } from '../../src/runtime/runner/supervise.js';

const IDLE = 'setInterval(() => {}, 1000);';
const LOG_SIGNALS = "for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => console.log(s));";

/** Runs `script` in node; it prints `ready` once its handlers are in, which starts the clock and the polls' answer. */
async function run(script: string, timing: Partial<SuperviseTiming>, poll: StopReason | null = null) {
  const lines: string[] = [];
  let ready!: () => void;
  const started = new Promise<void>((r) => { ready = r; });
  const outcome = await supervise({ argv: [process.execPath, '-e', script], cwd: process.cwd(), env: {}, stdin: null },
    { timeoutMs: 30_000, pollMs: 20, killGraceMs: 300, interruptGraceMs: 200, drainGraceMs: 100, timeoutStart: started, ...timing }, {
      onSpawn: () => undefined,
      onLine: (l) => { lines.push(l); if (l === 'ready') ready(); },
      poll: async () => (lines.includes('ready') ? poll : null),
    });
  return { outcome, lines };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('supervise', { timeout: 20_000 }, () => {
  it('a timeout sends SIGINT, SIGTERM, then SIGKILL to a child that ignores both', async () => {
    const { outcome, lines } = await run(`${LOG_SIGNALS} ${IDLE} console.log('ready');`, { timeoutMs: 50 });
    expect(lines).toEqual(['ready', 'SIGINT', 'SIGTERM']);
    expect(outcome).toMatchObject({ stopped: 'timeout', signal: 'SIGKILL', spawnError: null });
  });

  it('a child that ends on SIGINT gets nothing more, and a cancel stops it the same way', async () => {
    const { outcome, lines } = await run(`process.on('SIGINT', () => { console.log('SIGINT'); process.exit(0); }); ${IDLE} console.log('ready');`,
      { interruptGraceMs: 10_000, killGraceMs: 10_000 }, 'cancel');
    expect(lines).toEqual(['ready', 'SIGINT']);
    expect(outcome).toMatchObject({ stopped: 'cancel', code: 0 });
  });

  it('a drain lets the child finish within the grace, and stops it after', async () => {
    const finishes = await run("console.log('ready'); setTimeout(() => {}, 100);", { drainGraceMs: 15_000 }, 'drain');
    expect(finishes.outcome).toMatchObject({ stopped: null, code: 0 });
    const stays = await run(`${IDLE} console.log('ready');`, { drainGraceMs: 50 }, 'drain');
    expect(stays.outcome).toMatchObject({ stopped: 'drain', signal: 'SIGINT' });
  });

  it('a group member left behind is killed when the leader exits', async () => {
    const { outcome, lines } = await run(`const c = require('node:child_process').spawn(process.execPath, ['-e', '${IDLE}'], { stdio: 'ignore' }); console.log(c.pid); c.unref();`, {});
    expect(outcome).toMatchObject({ stopped: null, code: 0 });
    const pid = Number(lines[0]);
    expect(pid).toBeGreaterThan(1);
    for (const until = Date.now() + 10_000; alive(pid) && Date.now() < until;) await new Promise((r) => setTimeout(r, 25));
    expect(alive(pid)).toBe(false);
  });
});
