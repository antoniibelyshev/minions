// `minions doctor` outside a repository (task-168): the fleet wrapper over the per-project doctor, with faked per-project results.
import { describe, expect, it } from 'vitest';
import { formatFleetDoctor, runFleetDoctor, type Check, type DoctorReport, type FleetDoctorOps } from '../../src/host/doctor.js';
import type { StatusAllProject } from '../../src/host/status-all.js';

const proj = (projectId: string, name: string, extra: Partial<StatusAllProject> = {}): StatusAllProject =>
  ({ projectId, name, repoPath: `/repos/${name}`, runtime: 'docker', ...extra });
const report = (projectId: string, checks: Check[]): DoctorReport => ({
  healthy: !checks.some((c) => c.status === 'fail'), projectId,
  checks: [{ name: 'node', status: 'ok', detail: 'host Node' }, ...checks,
    { name: 'features', status: 'unavailable', detail: 'x' }, { name: 'package', status: 'ok', detail: 'minions 0.1.0' }],
});

function ops(list: StatusAllProject[], results: Record<string, DoctorReport | Error>, o: { current?: string; gone?: string[] } = {}) {
  const calls: string[] = [];
  const f: FleetDoctorOps = {
    projects: async () => list,
    exists: async (p) => !(o.gone ?? []).includes(p),
    currentProjectId: async () => o.current ?? null,
    doctor: async (p) => {
      calls.push(p.projectId);
      const r = results[p.projectId];
      if (!r) throw new Error(`unexpected doctor run for ${p.projectId}`);
      if (r instanceof Error) throw r;
      return r;
    },
    host: async () => report('', []),
    server: async () => [{ name: 'server.service', status: 'warn', detail: 'stopped' }],
  };
  return { f, calls };
}

describe('doctor of every project', () => {
  it('runs host-wide checks once, sorts by name with the current project first, and summarises each project', async () => {
    const { f, calls } = ops([proj('c', 'zeta'), proj('a', 'alpha'), proj('b', 'beta')], {
      a: report('a', [{ name: 'project', status: 'ok', detail: 'a' }]),
      b: report('b', [{ name: 'image', status: 'warn', detail: 'not built', hint: 'start' }, { name: 'container', status: 'fail', detail: 'down' }, { name: 'config.x', status: 'unavailable', detail: 'n/a' }]),
      c: report('c', [{ name: 'image', status: 'warn', detail: 'old' }, { name: 'claude.auth', status: 'warn', detail: 'no login' }]),
    }, { current: 'c' });
    const r = await runFleetDoctor(f);
    expect(calls).toEqual(['c', 'a', 'b']);
    expect(r.host.map((c) => c.name)).toEqual(['node', 'features', 'package', 'server.service']);
    expect(r.projects.map((p) => p.name)).toEqual(['zeta', 'alpha', 'beta']);
    expect(r.projects[1]!.checks.map((c) => c.name)).toEqual(['project']);
    expect(r.healthy).toBe(false);
    expect(formatFleetDoctor(r)).toBe([
      '[ok  ] node: host Node',
      '[n/a ] features: x',
      '[ok  ] package: minions 0.1.0',
      '[warn] server.service: stopped',
      'zeta (c): 2 warnings, 0 failures',
      '  [warn] image: old',
      '  [warn] claude.auth: no login',
      'alpha (a): ok',
      'beta (b): 1 warning, 1 failure',
      '  [warn] image: not built',
      '         hint: start',
      '  [FAIL] container: down',
      '',
      'Blocking problems found (FAIL).',
    ].join('\n'));
  });

  it('reports a registry entry whose repo is gone (or whose project.json is unreadable) as one fail check "missing", without running its doctor, and a throwing doctor as a fail check; the others are still checked', async () => {
    const { f, calls } = ops([proj('a', 'alpha'), proj('b', 'beta', { error: 'project.json missing or unreadable' }), proj('c', 'gamma'), proj('d', 'delta')],
      { c: report('c', []), d: new Error('exec exploded') }, { gone: ['/repos/alpha'] });
    const r = await runFleetDoctor(f);
    expect(calls).toEqual(['d', 'c']);
    expect(r.projects[0]).toMatchObject({ projectId: 'a', name: 'alpha', checks: [{ name: 'missing', status: 'fail' }] });
    expect(r.projects[0]!.checks).toHaveLength(1);
    expect(r.projects[1]!.checks).toEqual([{ name: 'missing', status: 'fail', detail: '/repos/beta: project.json missing or unreadable' }]);
    expect(r.projects.slice(2).map((p) => p.checks)).toEqual([[{ name: 'doctor', status: 'fail', detail: 'doctor failed: exec exploded' }], []]);
    expect(r.healthy).toBe(false);
  });

  it('is healthy (exit 0) when no project has a fail, warnings included, and when no project is registered', async () => {
    const { f } = ops([proj('a', 'alpha'), proj('b', 'beta')], { a: report('a', [{ name: 'image', status: 'warn', detail: 'old' }]), b: report('b', []) });
    const r = await runFleetDoctor(f);
    expect(r.healthy).toBe(true);
    expect(formatFleetDoctor(r).endsWith('No blocking problems found.')).toBe(true);
    const none = await runFleetDoctor(ops([], {}).f);
    expect(none).toMatchObject({ healthy: true, host: [{ name: 'node' }, { name: 'features' }, { name: 'package' }, { name: 'server.service' }], projects: [] });
    expect(formatFleetDoctor(none)).toContain('No projects registered');
  });
});
