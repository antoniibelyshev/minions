// The host service's team watch (docs/design/minions-server.md S1) with fakes for the coordinator check, the start runner,
// Telegram and the clock: nothing real is started.
import { describe, expect, it, vi } from 'vitest';
import { autostartPass, realAutostartDeps, type AutostartDeps } from '../../src/host/autostart.js';
import { backgroundQueue, runProjectPasses, type PublisherCore, type PublisherProject } from '../../src/host/publisher.js';
import { loadRegistry, saveRegistry, setAutostart, setTopic } from '../../src/host/registry.js';
import { withHome } from './fixtures.js';

const A: PublisherProject = { projectId: 'a', name: 'shop', repoPath: '/repo/shop', baseBranch: 'main', autostart: true };
describe('team watch', () => {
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
      startsDetached: async () => true, ...over,
    });
    const minutes = async (n: number) => {
      for (let i = 0; i < n; i++) { await runProjectPasses([t.project], [pass], { publisher, log: (l) => logs.push(l) }); t.minute++; }
    };
    return Object.assign(t, { minutes, logs });
  }

  it('after a reboot restarts a hub project (no topic) and a bound-group project; an unmarked one stays down', async () => {
    const layout = { layout: 'checkout' } as PublisherProject['project'];
    const hub: PublisherProject = { ...A, project: layout };
    const bound: PublisherProject = { projectId: 'b', name: 'blog', repoPath: '/repo/blog', baseBranch: 'main', autostart: true, topicId: 11, project: layout };
    const asleep: PublisherProject = { ...A, projectId: 'c', name: 'notes', autostart: undefined, project: layout };
    const live = new Set<string>();
    const starts: string[] = [];
    let minute = 0;
    const boot = async () => { // the service comes up with new memory and finds no coordinator
      live.clear();
      const pass = autostartPass({
        runState: async (p) => ({ state: live.has(p.projectId) ? 'running' : 'stopped' }), now: () => minute * MIN, startsDetached: async () => true,
        start: async (p) => { starts.push(p.name); live.add(p.projectId); return { ok: true, detail: 'started' }; },
      });
      for (let i = 0; i < 5; i++, minute++) await runProjectPasses([hub, bound, asleep], [pass], { publisher: null, log: () => undefined });
    };
    await boot();
    expect(starts).toEqual(['shop', 'blog']);
    await boot();
    expect(starts).toEqual(['shop', 'blog', 'shop', 'blog']);
  });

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
