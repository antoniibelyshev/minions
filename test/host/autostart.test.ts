// The host service's start pass (docs/design/multi-project.md part 4) with fakes for the boot id, the state file,
// Docker readiness, the coordinator check, the start runner, the outbox and the clock: nothing real is started.
import { describe, expect, it, vi } from 'vitest';
import { autostartPass, realAutostartDeps, type AutostartDeps, type AutostartState } from '../../src/host/autostart.js';
import { backgroundQueue, runProjectPasses, type PublisherCore, type PublisherProject } from '../../src/host/publisher.js';
import { loadRegistry, saveRegistry, setAutostart, setTopic } from '../../src/host/registry.js';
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
    runState: async () => ({ state: 'stopped' }),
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

  it('a successful start leaves one notice per boot, with the attach hint only for a project with a Telegram token; a pending upgrade is mentioned, never applied', async () => {
    const f = fake({ upgradePending: async (p) => p.projectId === 'b', telegramToken: async (p) => p.projectId === 'a' });
    await f.run([A, B]);
    await f.run([A, B]);
    expect(f.notices.map((n) => [n.project, n.key])).toEqual([['shop', 'autostart:boot-1'], ['blog', 'autostart:boot-1']]);
    expect(f.notices[0]!.text).toContain('attach once for Telegram: minions start in /repo/shop');
    expect(f.notices[0]!.text).not.toContain('upgrade');
    expect(f.notices[1]!.text).not.toContain('attach once for Telegram');
    expect(f.notices[1]!.text).toContain('An upgrade is pending (not applied automatically)');
  });

  it('does nothing for unmarked projects (homes without autostart entries read and write nothing)', async () => {
    const touched: string[] = [];
    const pass = autostartPass({ bootId: async () => { touched.push('boot'); return 'x'; }, load: async () => { touched.push('load'); return null; }, save: async () => { touched.push('save'); } });
    await runProjectPasses([{ ...A, autostart: undefined }, { ...B, autostart: false }], [pass], { publisher: null, log: () => undefined });
    expect(touched).toEqual([]);
  });

  it('skips a project whose coordinator is live, silently, and does not try it again this boot', async () => {
    let live = true;
    const f = fake({ runState: async (p) => ({ state: p.projectId === 'a' && live ? 'running' : 'stopped' }) });
    await f.run([A, B]);
    expect(f.started).toEqual(['blog']);
    expect(f.notices.map((n) => n.project)).toEqual(['blog']);
    expect(f.logs.filter((l) => l.includes('shop'))).toEqual([]);
    live = false;
    await f.run([A, B]);
    expect(f.started).toEqual(['blog']);
  });

  it('a failed start is logged and notified once per boot, with no retry; the log takes the notice when the runtime is down', async () => {
    let tries = 0;
    const sent: string[] = [];
    const f = fake({ start: async (p) => { tries++; if (p === A) return { ok: false, detail: 'image build failed' }; throw new Error('boom'); }, notify: async (_p, _key, text) => { sent.push(text); return false; } });
    await f.run([A, B]);
    await f.run([A, B]);
    expect(tries).toBe(2);
    expect(sent).toEqual([expect.stringMatching(/did not come back after the restart: image build failed.*Run `minions start` in \/repo\/shop/), expect.stringContaining('restart: boom')]);
    expect(f.logs.filter((l) => l.includes('did not come back after the restart: image build failed'))).toHaveLength(1);
    expect(f.logs.filter((l) => l.includes('the notice stays in this log'))).toHaveLength(2);
  });

  it('without a readable boot id (logged once) or a running check (one notice) it starts nothing', async () => {
    const f = fake({ bootId: async () => null });
    await f.run([A, B]);
    await f.run([A, B]);
    expect(f.started).toEqual([]);
    expect(f.logs).toEqual(['host service: autostart is off: the boot id cannot be read']);
    const g = fake({ runState: async () => ({ state: 'unknown', reason: 'no tmux' }) });
    await g.run([A]);
    expect([g.started, g.notices.map((n) => n.text)]).toEqual([[], [expect.stringMatching(/^was not started after the restart: no tmux\./)]]);
  });
});

describe('team watch (a project on the minions server)', () => {
  const MIN = 60_000;
  const S: PublisherProject = { ...A, topicId: 11 };

  /** One pass a minute; `up` is what each start leaves behind. Everything told in General is in `told`. */
  function team(over: Partial<AutostartDeps> = {}) {
    const t = { live: false, unknown: false, up: false, minute: 0, starts: [] as number[], told: [] as string[], sendFails: false, project: S };
    const logs: string[] = [];
    const publisher = { notify: async (text: string) => { if (t.sendFails) throw new Error('telegram is down'); t.told.push(text); } } as unknown as PublisherCore;
    const pass = autostartPass({
      runState: async () => t.unknown ? { state: 'unknown', reason: 'no tmux' } : { state: t.live ? 'running' : 'stopped' }, now: () => t.minute * MIN,
      start: async () => { t.starts.push(t.minute); t.live = t.up; return t.up ? { ok: true, detail: 'started' } : { ok: false, detail: 'no claude on PATH' }; },
      startsDetached: async () => true,
      bootId: async () => { throw new Error('the once-per-boot pass must not run'); }, ...over,
    });
    const minutes = async (n: number) => {
      for (let i = 0; i < n; i++) { await runProjectPasses([t.project], [pass], { publisher, log: (l) => logs.push(l) }); t.minute++; }
    };
    return Object.assign(t, { minutes, logs });
  }

  it('restarts a dead wrapper after 1, 5 and 15 minutes, then sends one notice in General and stops', async () => {
    const t = team();
    await t.minutes(120);
    expect(t.starts).toEqual([1, 6, 21]);
    expect(t.told).toEqual([expect.stringMatching(/^shop does not stay up: 3 starts failed, the last one: no claude on PATH\..*`minions start` in \/repo\/shop\.$/)]);
  });

  it('a check that cannot run starts nothing: one notice says so instead of "not running"; the watch goes on once it works', async () => {
    const t = team();
    t.unknown = true;
    await t.minutes(60);
    expect(t.starts).toEqual([]);
    expect(t.told).toEqual(['I cannot tell whether shop is running: no tmux.']);
    expect(t.logs.join('\n')).not.toContain('not running');
    t.unknown = false;
    await t.minutes(2);
    expect(t.starts).toHaveLength(1);
  });

  it('a wrapper that comes up and dies again within minutes counts as failing; one that ran for long does not', async () => {
    const crashing = team();
    crashing.up = true;
    for (let i = 0; i < 60; i++) { await crashing.minutes(1); if (i % 3 === 2) crashing.live = false; }
    expect(crashing.starts).toHaveLength(3);
    expect(crashing.told).toEqual([expect.stringContaining('its coordinator did not stay up')]);
    const steady = team();
    steady.up = true;
    for (let i = 0; i < 5; i++) { await steady.minutes(30); steady.live = false; }
    expect(steady.starts).toEqual([1, 31, 61, 91, 121]);
    expect(steady.told).toEqual([]);
  });

  it('tries again after a wake: the owner started it by hand, or put it to sleep and woke it', async () => {
    const t = team();
    await t.minutes(30);
    t.live = true;
    await t.minutes(1);
    t.live = false;
    await t.minutes(30);
    expect([t.starts.length, t.told.length]).toEqual([6, 2]);
    t.project = { ...S, autostart: undefined };
    await t.minutes(30);
    expect(t.starts).toHaveLength(6); // asleep: not started
    t.project = S;
    await t.minutes(30);
    expect(t.starts).toHaveLength(9);
  });

  it('a notice that could not be sent is sent by a later pass, once', async () => {
    const t = team();
    t.sendFails = true;
    await t.minutes(40);
    t.sendFails = false;
    await t.minutes(10);
    expect(t.told).toHaveLength(1);
  });

  it('skips a project without Telegram with one log line: no start, no notice; it is started once it has a topic', async () => {
    let telegram = false;
    const t = team({ startsDetached: async () => telegram });
    t.up = true;
    t.project = { ...A, project: { layout: 'checkout' } as PublisherProject['project'] };
    await t.minutes(60);
    expect([t.starts, t.told]).toEqual([[], []]);
    expect(t.logs).toEqual([expect.stringMatching(/shop: not started: it has no Telegram/)]);
    telegram = true;
    await t.minutes(5);
    expect(t.starts).toEqual([60]);
  });

  it('a project put to sleep while its start waits in the queue is not started', async () => {
    const t = team();
    const queue = backgroundQueue(() => undefined);
    let open!: () => void;
    queue.add(() => new Promise((r) => { open = r; }));
    const pass = autostartPass({ runState: async () => ({ state: 'stopped' }), now: () => t.minute * MIN, start: async () => { t.starts.push(t.minute); return { ok: true, detail: '' }; } });
    const run = (p: PublisherProject) => runProjectPasses([p], [pass], { publisher: null, log: () => undefined, queue });
    await run(S);
    t.minute = 1;
    await run(S);
    await run({ ...S, autostart: undefined });
    open();
    await vi.waitFor(() => expect(queue.busy()).toBe(false));
    expect(t.starts).toEqual([]);
  });

  it('the start itself reads the registry again, so a `minions down` in a terminal meanwhile is respected', async () => {
    const h = withHome();
    try {
      await saveRegistry({ version: 1, projects: { a: { gitCommonDir: '/repo/shop/.git', repoPath: '/repo/shop', visibility: 'private' } } });
      expect(await realAutostartDeps().start(S)).toMatchObject({ asleep: true });
    } finally { h.cleanup(); }
  });
});

describe('registry writes', () => {
  it('two processes that write at once lose no change', async () => {
    const h = withHome();
    try {
      const ids = Array.from({ length: 12 }, (_, i) => `p${i}`);
      await saveRegistry({ version: 1, projects: Object.fromEntries(ids.map((id) => [id, { gitCommonDir: `/repo/${id}/.git`, repoPath: `/repo/${id}`, visibility: 'private' as const }])) });
      vi.resetModules(); // a second copy of the module shares nothing with the first but the files, as another process
      const other = await import('../../src/host/registry.js');
      expect(other.setAutostart).not.toBe(setAutostart);
      await Promise.all(ids.flatMap((id, i) => [setTopic(id, i + 1), other.setAutostart(id, true)]));
      await setAutostart('missing', true); // unregistered: no entry is invented
      expect(Object.values((await loadRegistry()).projects).map((e) => [e.topicId, e.autostart])).toEqual(ids.map((_, i) => [i + 1, true]));
    } finally { h.cleanup(); }
  });
});
