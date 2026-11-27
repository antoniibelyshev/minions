// The host service's start pass (docs/design/multi-project.md part 4) with fakes for the boot id, the state file,
// Docker readiness, the coordinator check, the start runner, the outbox and the clock: nothing real is started.
import { afterEach, describe, expect, it } from 'vitest';
import { DOCKER_WAIT_MS, autostartPass, type AutostartDeps, type AutostartState } from '../../src/host/autostart.js';
import { PROJECT_PASSES, runProjectPasses, startPass, type PublisherProject } from '../../src/host/publisher.js';
import { loadRegistry, saveRegistry, setAutostart } from '../../src/host/registry.js';
import { withHome } from './fixtures.js';

const A: PublisherProject = { projectId: 'a', name: 'shop', repoPath: '/repo/shop', baseBranch: 'main', autostart: true };
const B: PublisherProject = { projectId: 'b', name: 'blog', repoPath: '/repo/blog', baseBranch: 'main', autostart: true };

function fake(over: Partial<AutostartDeps> & { docker?: Set<string> } = {}) {
  let boot = 'boot-1';
  let state: AutostartState | null = null;
  let clock = 0;
  const started: string[] = [];
  const notices: { project: string; key: string; text: string }[] = [];
  const logs: string[] = [];
  let active = 0;
  let maxActive = 0;
  const deps: Partial<AutostartDeps> = {
    bootId: async () => boot,
    load: async () => (state ? structuredClone(state) : null),
    save: async (s) => { state = structuredClone(s); },
    isDocker: async (p) => over.docker?.has(p.projectId) ?? false,
    dockerReady: async () => true,
    coordinatorLive: async () => false,
    start: async (p) => { active++; maxActive = Math.max(maxActive, active); await Promise.resolve(); started.push(p.name); active--; return { ok: true, detail: 'started' }; },
    upgradePending: async () => false,
    telegramToken: async () => true,
    notify: async (p, key, text) => { notices.push({ project: p.name, key, text }); return true; },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    ...over,
  };
  const pass = autostartPass(deps);
  const ctx = { publisher: null, log: (l: string) => logs.push(l) };
  return {
    pass, started, notices, logs, state: () => state, maxActive: () => maxActive, clock: () => clock,
    reboot: (id: string) => { boot = id; },
    run: (projects: PublisherProject[]) => runProjectPasses(projects, [pass], ctx),
  };
}

describe('autostart pass', () => {
  it('starts each marked project once per boot id, in order and one at a time; a service restart starts nothing again', async () => {
    const f = fake();
    await f.run([A, B]);
    expect(f.started).toEqual(['shop', 'blog']);
    expect(f.maxActive()).toBe(1);
    expect(f.state()).toEqual({ version: 1, bootId: 'boot-1', handled: ['a', 'b'] });
    await f.run([A, B]); // the next minute
    // A service restart: a new pass instance reading the same state file.
    const again = autostartPass({ bootId: async () => 'boot-1', load: async () => f.state(), save: async () => undefined,
      start: async () => { throw new Error('must not start'); } });
    await runProjectPasses([A, B], [again], { publisher: null, log: () => undefined });
    expect(f.started).toEqual(['shop', 'blog']);
    f.reboot('boot-2');
    await f.run([A, B]);
    expect(f.started).toEqual(['shop', 'blog', 'shop', 'blog']);
    expect(f.state()).toEqual({ version: 1, bootId: 'boot-2', handled: ['a', 'b'] });
  });

  it('a successful start leaves one notice per boot with the attach hint; a pending upgrade is mentioned, never applied', async () => {
    const f = fake({ upgradePending: async (p) => p.projectId === 'b' });
    await f.run([A, B]);
    await f.run([A, B]);
    expect(f.notices.map((n) => [n.project, n.key])).toEqual([['shop', 'autostart:boot-1'], ['blog', 'autostart:boot-1']]);
    expect(f.notices[0]!.text).toContain('attach once for Telegram: minions start in /repo/shop');
    expect(f.notices[0]!.text).not.toContain('upgrade');
    expect(f.notices[1]!.text).toContain('An upgrade is pending (not applied automatically)');
  });

  it('the attach-for-Telegram hint only goes to projects with a Telegram token', async () => {
    const f = fake({ telegramToken: async (p) => p.projectId === 'a' });
    await f.run([A, B]);
    expect(f.notices[0]!.text).toContain('attach once for Telegram');
    expect(f.notices[1]!.text).toBe('is back after the restart.');
  });

  it('does nothing for unmarked projects (homes without autostart entries read and write nothing)', async () => {
    const touched: string[] = [];
    const pass = autostartPass({ bootId: async () => { touched.push('boot'); return 'x'; }, load: async () => { touched.push('load'); return null; }, save: async () => { touched.push('save'); } });
    await runProjectPasses([{ ...A, autostart: undefined }, { ...B, autostart: false }], [pass], { publisher: null, log: () => undefined });
    expect(touched).toEqual([]);
  });

  it('skips a project whose coordinator is live, silently, and does not try it again this boot', async () => {
    let live = true;
    const f = fake({ coordinatorLive: async (p) => p.projectId === 'a' && live });
    await f.run([A, B]);
    expect(f.started).toEqual(['blog']);
    expect(f.notices.map((n) => n.project)).toEqual(['blog']);
    expect(f.logs.filter((l) => l.includes('shop'))).toEqual([]);
    live = false;
    await f.run([A, B]);
    expect(f.started).toEqual(['blog']);
  });

  it('a failed start is logged and notified once per boot, with no retry; the log takes it when the runtime is down', async () => {
    let tries = 0;
    const f = fake({ start: async () => { tries++; return { ok: false, detail: 'image build failed' }; }, notify: async () => false });
    await f.run([A]);
    await f.run([A]);
    expect(tries).toBe(1);
    expect(f.logs.filter((l) => l.includes('did not come back after the restart: image build failed'))).toHaveLength(1);
    expect(f.logs.filter((l) => l.includes('the notice stays in this log'))).toHaveLength(1);
  });

  it('a failure goes through the runtime outbox when it is up', async () => {
    const f = fake({ start: async () => { throw new Error('boom'); } });
    await f.run([A]);
    expect(f.notices).toHaveLength(1);
    expect(f.notices[0]!.text).toContain('did not come back after the restart: boom');
    expect(f.notices[0]!.text).toContain('Run `minions start` in /repo/shop');
  });

  it('waits for Docker up to 5 minutes, then gives up on the project for this boot (and later Docker projects do not wait again)', async () => {
    let probes = 0;
    const f = fake({ docker: new Set(['a', 'b']), dockerReady: async () => { probes++; return false; } });
    await f.run([A, B]);
    expect(f.started).toEqual([]);
    expect(f.clock()).toBeGreaterThanOrEqual(DOCKER_WAIT_MS);
    expect(f.clock()).toBeLessThan(DOCKER_WAIT_MS + 10_000);
    expect(probes).toBeLessThanOrEqual(DOCKER_WAIT_MS / 5_000 + 1); // the second Docker project did not wait again
    expect(f.notices.map((n) => n.project)).toEqual(['shop', 'blog']);
    expect(f.notices[0]!.text).toContain('Docker did not answer within 5 minutes');
    await f.run([A, B]);
    expect(f.started).toEqual([]);
  });

  it('starts a Docker project once Docker answers within the wait', async () => {
    let calls = 0;
    const f = fake({ docker: new Set(['a']), dockerReady: async () => ++calls >= 3 });
    await f.run([A]);
    expect(f.started).toEqual(['shop']);
    expect(f.clock()).toBeLessThan(DOCKER_WAIT_MS);
  });

  it('without a readable boot id it starts nothing (logged once)', async () => {
    const f = fake({ bootId: async () => null });
    await f.run([A, B]);
    await f.run([A, B]);
    expect(f.started).toEqual([]);
    expect(f.logs).toEqual(['host service: autostart is off: the boot id cannot be read']);
  });

  it('is one of the host service passes, after publishing', () => {
    expect(PROJECT_PASSES).toContain(startPass);
    expect(PROJECT_PASSES.indexOf(startPass)).toBeGreaterThan(0);
  });
});

describe('registry autostart mark', () => {
  let cleanup = () => undefined as void;
  afterEach(() => cleanup());

  it('start sets it, down clears it (and the cleared project is no longer started)', async () => {
    const h = withHome();
    cleanup = h.cleanup;
    await saveRegistry({ version: 1, projects: { a: { gitCommonDir: '/repo/shop/.git', repoPath: '/repo/shop', visibility: 'private' } } });
    await setAutostart('a', true);
    expect((await loadRegistry()).projects.a?.autostart).toBe(true);
    await setAutostart('a', false);
    expect((await loadRegistry()).projects.a).toEqual({ gitCommonDir: '/repo/shop/.git', repoPath: '/repo/shop', visibility: 'private' });
    await setAutostart('missing', true); // unregistered: no entry is invented
    expect(Object.keys((await loadRegistry()).projects)).toEqual(['a']);
    const f = fake();
    await f.run([{ ...A, autostart: (await loadRegistry()).projects.a?.autostart }]);
    expect(f.started).toEqual([]);
  });
});
