import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Command } from 'commander';
import { tmpdir } from 'node:os';

const report = vi.hoisted(() => ({ value: { healthy: true, projectId: null, checks: [] as unknown[] } }));
const fleet = vi.hoisted(() => ({ value: { healthy: true, host: [] as unknown[], projects: [] as unknown[] } }));
vi.mock('../src/core/exec.js', async (orig) => (await import('./host/fs-git.js')).withFsGit(await orig()));
vi.mock('../src/host/doctor.js', async (orig) => ({ ...(await orig<typeof import('../src/host/doctor.js')>()), runDoctor: async () => report.value, runFleetDoctor: async () => fleet.value }));

const { buildProgram } = await import('../src/program.js');

async function run(args: string[]): Promise<{ code: number; out: string }> {
  const runtime = process.env.MINIONS_RUNTIME;
  delete process.env.MINIONS_RUNTIME;
  const program = buildProgram();
  let out = '';
  const cap = (c: Command) => { c.exitOverride().configureOutput({ writeOut: (s) => { out += s; }, writeErr: (s) => { out += s; } }); c.commands.forEach(cap); };
  cap(program);
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string | Uint8Array) => { out += String(s); return true; }) as typeof process.stdout.write;
  const before = process.exitCode;
  process.exitCode = undefined;
  try {
    await program.parseAsync(['node', 'minions', ...args]);
    return { code: Number(process.exitCode ?? 0), out };
  } finally {
    process.stdout.write = write;
    process.exitCode = before;
    if (runtime !== undefined) process.env.MINIONS_RUNTIME = runtime;
  }
}

describe('doctor exit code', () => {
  afterEach(() => { vi.restoreAllMocks(); report.value = { healthy: true, projectId: null, checks: [] }; });

  it.each([['fail', 1], ['warn', 0]])('a %s check exits %i, still printing the report', async (status, code) => {
    report.value = { healthy: code === 0, projectId: null, checks: [{ name: 'x', status, detail: 'd' }] };
    const r = await run(['doctor', '--json']);
    expect([r.code, JSON.parse(r.out).data.healthy]).toEqual([code, code === 0]);
  });

  it('outside a repository: --json is { host, projects } and the exit code is the worst project', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(tmpdir());
    const project = { projectId: 'p1', name: 'alpha', checks: [{ name: 'container', status: 'fail', detail: 'down' }] };
    fleet.value = { healthy: false, host: [{ name: 'node', status: 'ok', detail: 'v22' }], projects: [project, { ...project, projectId: 'p2', name: 'beta', checks: [] }] };
    const r = await run(['doctor', '--json']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).data).toEqual({ host: fleet.value.host, projects: fleet.value.projects });
    fleet.value = { healthy: true, host: [], projects: [{ ...project, checks: [] }] };
    const h = await run(['doctor']);
    expect(h.code).toBe(0);
    expect(h.out).toContain('alpha (p1): ok');
  });
});
