// Vitest globalSetup (task-265): keeps a Mac from idle-sleeping while the suite runs. A sleep freezes every
// worker, but the clock behind the test timeout keeps counting: on wake, the tests that were running fail with
// "Test timed out in 20000ms" after the length of the sleep (11-15 min), and the run can pass its own time limit.
// `caffeinate -i` only blocks idle sleep, also on battery (a closed lid still sleeps), and `-w` ends it with this
// process even when Vitest is killed.
import { spawn } from 'node:child_process';

export function keepAwake(platform: NodeJS.Platform = process.platform, start: typeof spawn = spawn): () => void {
  if (platform !== 'darwin') return () => {};
  const child = start('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
  child.on('error', () => { /* best effort: the suite runs without it */ });
  child.unref();
  return () => { child.kill(); };
}

// Vitest calls a setup with its project as the argument, so the parameters above are not the default export's.
export default function setup(): () => void { return keepAwake(); }
