import { afterEach, describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';

const report = vi.hoisted(() => ({ value: { healthy: true, projectId: null as string | null, checks: [] as unknown[] } }));
const fleet = vi.hoisted(() => ({ value: { healthy: true, host: [] as unknown[], projects: [] as unknown[] } }));
vi.mock('../src/core/exec.js', async (orig) => (await import('./host/fs-git.js')).withFsGit(await orig()));
vi.mock('../src/host/doctor.js', async (orig) => ({ ...(await orig<typeof import('../src/host/doctor.js')>()), runDoctor: async () => report.value, runFleetDoctor: async () => fleet.value }));
// Never the real minions home.
const footprint = vi.hoisted(() => ({ projects: [], leftovers: [], warning: null, problems: [] }));
vi.mock('../src/host/footprint.js', async (orig) => ({ ...(await orig<typeof import('../src/host/footprint.js')>()), collectFootprint: async () => footprint }));

const { buildProgram } = await import('../src/program.js');
const { runProgram } = await import('./run-cli.js');

async function run(args: string[]): Promise<{ code: number; out: string }> {
  const runtime = process.env.MINIONS_RUNTIME;
  delete process.env.MINIONS_RUNTIME;
  try { return await runProgram(buildProgram(), args); } finally { if (runtime !== undefined) process.env.MINIONS_RUNTIME = runtime; }
}

describe('doctor exit code', () => {
  afterEach(() => { vi.restoreAllMocks(); report.value = { healthy: true, projectId: null, checks: [] }; });

  it.each([['fail', 1], ['warn', 0]])('a %s check exits %i, still printing the report', async (status, code) => {
    report.value = { healthy: code === 0, projectId: 'p1', checks: [{ name: 'x', status, detail: 'd' }] };
    const r = await run(['doctor', '--json']);
    expect([r.code, JSON.parse(r.out).data.healthy]).toEqual([code, code === 0]);
    expect(JSON.parse(r.out).data.footprint).toEqual(footprint);
  });

  it('outside a repository: --json is { host, projects, footprint } and the exit code is the worst project', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(tmpdir());
    const project = { projectId: 'p1', name: 'alpha', checks: [{ name: 'container', status: 'fail', detail: 'down' }] };
    fleet.value = { healthy: false, host: [{ name: 'node', status: 'ok', detail: 'v22' }], projects: [project, { ...project, projectId: 'p2', name: 'beta', checks: [] }] };
    const r = await run(['doctor', '--json']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).data).toEqual({ host: fleet.value.host, projects: fleet.value.projects, footprint });
    fleet.value = { healthy: true, host: [], projects: [{ ...project, checks: [] }] };
    const h = await run(['doctor']);
    expect(h.code).toBe(0);
    expect(h.out).toContain('alpha (p1): ok');
    expect(h.out).toContain('No leftovers found.');
  });
});
