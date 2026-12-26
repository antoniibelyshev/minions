// The Seatbelt profile text of the verification gate and its refusals, without git or sandbox-exec. The real profile runs in
// gate-sandbox.test.ts.
import { afterEach, expect, it, vi } from 'vitest';
import type { HostHardening } from '../../src/runtime/coordinator.js';
import { ownerCheckout } from '../helpers.js';

const git = vi.hoisted(() => ({ common: '/o/repo/.git' }));
vi.mock('../../src/runtime/git-hardening.js', async (original) => ({ ...await original<object>(), gateGit: async (_cwd: string, args: string[]) =>
  ({ code: 0, stderr: '', stdout: args[0] === 'rev-parse' ? `${git.common}\n` : 'worktree /o/repo\n\nworktree /m/projects/p/host/workspace/repo\n\nworktree /o/second\n' }) }));
const { seatbeltGate } = await import('../../src/runtime/gate-sandbox.js');

const W = '/m/projects/p/host/workspace';
const h: HostHardening = { home: '/h', workspace: W, state: '/m/projects/p/host/state', secretsDir: '/m/projects/p/secrets', credentialsDir: '/m/credentials', projectDir: '/m/projects/p', hostRoot: '/m', readable: ['/h/.nvm'], checkout: ownerCheckout() };
const dirs = { repo: `${W}/repo`, dir: `${W}/integration`, runDir: '/m/projects/p/host/state/run/integration' };
const gate = (code: number, stderr = '') => seatbeltGate({ hardening: () => h, exec: async () => ({ code, stdout: '', stderr }) })(dirs);
afterEach(() => { git.common = '/o/repo/.git'; vi.unstubAllEnvs(); });

it('writes only the worktree and run directories; denies secrets, the data root and every owner worktree', async () => {
  const g = await gate(0);
  if ('problem' in g) throw new Error(g.problem);
  expect(g.argv.slice(0, 2)).toEqual(['/usr/bin/sandbox-exec', '-p']);
  const lines = g.argv[2]!.split('\n');
  const at = (start: string, ...parts: string[]) => {
    const i = lines.findLastIndex((l) => l.startsWith(start) && parts.every((p) => l.includes(`"${p}"`)));
    expect(i, `${start} ${parts.join(' ')}`).toBeGreaterThan(-1);
    return i;
  };
  for (const op of ['appleevent-send', 'lsopen', 'job-creation', 'network-outbound (remote unix-socket)']) expect(lines).toContain(`(deny ${op})`);
  expect(g.argv[2]).not.toMatch(/\(allow (appleevent-send|lsopen|job-creation)/);
  const run = ['home', 'minions-home', 'tmp'].map((d) => `${dirs.runDir}/${d}`);
  const writes = lines[at('(allow file-write*', dirs.dir, ...run)]!;
  expect(writes.match(/\(subpath /g)).toHaveLength(4);
  // The last matching rule wins, so the order is the point.
  expect(at('(deny file-write* (subpath', '/o/repo/.git', `${dirs.dir}/.git`)).toBeGreaterThan(lines.indexOf(writes));
  const order = [at('(deny file-read*', '/h/.ssh', '/m', '/m/credentials'), at('(allow file-read*', '/h/.nvm'), at('(deny file-read*', '/o/repo', '/o/second'), at('(allow file-read* (subpath', '/o/repo/.git', dirs.dir, ...run)];
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(lines[order[2]!]).not.toContain(W);
});

it('lets a gate read the Rust toolchain store and the npm cache but not write them', async () => {
  const g = await gate(0);
  if ('problem' in g) throw new Error(g.problem);
  const lines = g.argv[2]!.split('\n');
  for (const store of ['rust', 'npm']) {
    const naming = lines.filter((l) => l.includes(`"/m/projects/p/host/${store}"`)).map((l) => l.split(' (')[0]);
    expect(naming).toEqual(['(deny file-write*', '(allow file-read*']);
  }
});

it('gives no command prefix when the profile cannot be applied or the owner\'s working tree is unknown', async () => {
  vi.stubEnv('SANDBOX_RUNTIME', undefined);
  expect(await gate(71, 'sandbox_apply: Operation not permitted')).toEqual({ problem: 'sandbox_apply: Operation not permitted', nested: false });
  vi.stubEnv('SANDBOX_RUNTIME', '1');
  expect(await gate(71)).toEqual({ problem: 'sandbox-exec exited with 71', nested: true });
  git.common = '/o/separate-git-dir';
  expect(await gate(0)).toEqual({ problem: expect.stringContaining('separate git directory') });
});
