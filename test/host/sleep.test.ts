// Sleep and wake (docs/design/minions-server.md S5) through the real commands: `minions down` and `start` in a repo and
// General's `sleep` and `wake`, with the real registry, marker files and pause control. Only processes are faked: git's
// repository lookup, tmux, and the runtime's CLI, which answers from a real runtime database.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ service: [] as string[], answer: 'y', worktree: async (): Promise<object> => ({}), run: null as unknown as (cmd: string, args: string[], cwd?: string) => Promise<string | null> }));
vi.mock('../../src/core/exec.js', async (original) => (await import('./fs-git.js')).withFsGit({
  ...await original<typeof import('../../src/core/exec.js')>(),
  run: async (cmd, args, o = {}) => {
    const out = await fake.run(cmd, args, o.cwd);
    return { code: out === null ? 1 : 0, stdout: out ?? '', stderr: '' };
  },
}));
vi.mock('../../src/host/transfer.js', async (original) => ({ ...await original<typeof import('../../src/host/transfer.js')>(), addRepoWorktree: () => fake.worktree() }));
vi.mock('../../src/host/publisher-service.js', async (original) => {
  const change = (action: string) => async () => { fake.service.push(action); return { action, kind: null, path: null, started: true, warnings: [] }; };
  return { ...await original<typeof import('../../src/host/publisher-service.js')>(), installPublisherService: change('installed'), removePublisherService: change('removed') };
});
vi.mock('node:readline/promises', () => ({ createInterface: () => ({ question: async () => fake.answer, close: () => undefined }) }));
vi.mock('../../src/plugin/generate.js', () => ({ generatePlugin: async () => [] }));
import { hostRuntimePaths } from '../../src/core/paths.js';
import { handleGeneral } from '../../src/host/general.js';
import { approvalPass } from '../../src/host/approval-pass.js';
import { fileTasksPass } from '../../src/host/fleet-pass.js';
import { backgroundQueue, observationPass, publishPass, PublisherCore, realOps, runProjectPasses, type PublisherState } from '../../src/host/publisher.js';
import { autostartFile, realAutostartDeps } from '../../src/host/autostart.js';
import { provisionTelegramToken } from '../../src/host/credentials.js';
import { loadRegistry, outsideRepo, updateRegistry } from '../../src/host/registry.js';
import { sleepPass } from '../../src/host/sleep.js';
import { humanStatusAll, collectStatusAll } from '../../src/host/status-all.js';
import { updatePass, type UpdateDeps } from '../../src/host/update-pass.js';
import { buildProgram } from '../../src/program.js';
import { listChangeRequests, markChangeRequest, recordRequest } from '../../src/runtime/change-requests.js';
import { pauseControl } from '../../src/runtime/commands.js';
import { openDb, type RuntimeDb } from '../../src/runtime/db.js';
import { initFromTemplate, makeRepo, withHome } from './fixtures.js';

interface Team { id: string; name: string; repo: string; db: RuntimeDb; live: boolean; dispatcher: boolean; workers: number; jobs: string[]; stops: number }
let home: ReturnType<typeof withHome>;
let teams: Record<'shop' | 'blog', Team>;
let service: ReturnType<typeof server>;

async function team(name: string, topicId: number | undefined): Promise<Team> {
  const { repo, projectId: id } = await initFromTemplate(home.root, { name });
  await updateRegistry((r) => { Object.assign(r.projects[id]!, { autostart: true, ...(topicId ? { topicId } : {}) }); return r; });
  const paths = hostRuntimePaths(id); // a runtime that was started before
  mkdirSync(paths.bin, { recursive: true });
  mkdirSync(join(paths.repo, '.git'), { recursive: true });
  writeFileSync(paths.minionsShim, '');
  return { id, name, repo, db: openDb(join(paths.state, 'minions.db')), live: true, dispatcher: true, workers: 0, jobs: [], stops: 0 };
}

/** The runtime's CLI. */
function runtime(t: Team, args: string[]): unknown {
  const pause = (name: 'pause' | 'resume') => pauseControl(t.db, { drainFlag: join(home.root, `${t.name}.drain`) }, name, { starts: true });
  switch (args[0]) {
    case 'status': return { paused: t.db.paused(), pauseChanges: t.db.pauseChanges(), draining: null, activeLeases: Array.from({ length: t.workers }, (_, i) => ({ id: `l${i}` })) };
    case 'pause': case 'resume': return pause(args[0]);
    case 'work': return args[1] === 'autopilot' ? { dispatcher: t.dispatcher ? 'live' : 'stale' } : { jobs: t.jobs.map((state) => ({ state })) };
    case 'settings':
      if (args[2] === 'add') return recordRequest(t.db, { kind: 'upgrade', reason: args[5] });
      if (args[2] === 'mark') return markChangeRequest(t.db, args[3]!, args[5]!, args[7]);
      return { requests: listChangeRequests(t.db) };
    case 'coordinator':
      if (args[1] === 'sync') t.live = t.dispatcher = true;
      if (args[1] === 'stop-helpers') t.dispatcher = false;
      return {};
    default: return {};
  }
}

/** Runs a host command in the team's repo, or in a directory; what it printed. */
async function cli(t: Team | string, ...args: string[]): Promise<string> {
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(typeof t === 'string' ? t : t.repo);
  const program = buildProgram();
  const capture = (c: Command) => { c.exitOverride(); c.commands.forEach(capture); };
  capture(program);
  let out = '';
  const sink = ((text: string | Uint8Array) => { out += String(text); return true; }) as typeof process.stdout.write;
  const spies = [vi.spyOn(process.stdout, 'write').mockImplementation(sink), vi.spyOn(process.stderr, 'write').mockImplementation(sink)];
  try { await program.parseAsync(['node', 'minions', ...args]); } catch (e) { throw new Error(`${(e as Error).message}: ${out}`); } finally { for (const s of [cwd, ...spies]) s.mockRestore(); }
  return out;
}

/** The host service: one more of these is a restart. `told` is what arrives in General. */
function server(update: Partial<UpdateDeps> = {}) {
  const told: string[] = [];
  const core = { notify: async (text: string) => { told.push(text); } } as unknown as PublisherCore;
  const queue = backgroundQueue((l) => told.push(l));
  const passes = [sleepPass(), updatePass(update)];
  const idle = () => vi.waitFor(() => expect(queue.busy()).toBe(false));
  return {
    told, queue, idle,
    say: (text: string) => handleGeneral({ update_id: 1, message: { text } } as never, { core, queue, api: {} as never, here: async () => '' }),
    minute: async () => { await runProjectPasses(await realOps().projects(), passes, { publisher: core, log: () => undefined, queue }); },
  };
}
const entry = async (t: Team) => (await loadRegistry()).projects[t.id]!;

beforeEach(async () => {
  home = withHome();
  Object.assign(fake, { service: [], answer: 'y', worktree: async () => ({}) });
  fake.run = async () => '';
  teams = { shop: await team('shop', 11), blog: await team('blog', 12) };
  fake.run = async (cmd, args, cwd) => {
    const all = Object.values(teams);
    if (cmd === 'tmux' && args[0] === '-L') {
      const t = all.find((x) => hostRuntimePaths(x.id).tmuxSocket === args[1])!;
      if (args[2] === 'kill-server') { t.live = false; t.stops++; }
      return t.live ? '' : null;
    }
    const t = all.find((x) => hostRuntimePaths(x.id).minionsShim === cmd);
    if (t) return JSON.stringify({ ok: true, data: runtime(t, args) });
    if (cmd === process.execPath) await cli(all.find((x) => x.repo === cwd)!, ...args.slice(args.indexOf('--json'))); // the service's `minions start`
    return '';
  };
  service = server();
});
afterEach(() => { for (const t of Object.values(teams)) t.db.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); home.cleanup(); });

it.each(['a bound group', 'telegram-hub'])('a project on %s falls asleep with `down` and starts again', async (server) => {
  const { shop } = teams;
  if (server === 'telegram-hub') {
    vi.stubEnv('MINIONS_CREDENTIAL_STORE', 'file');
    await provisionTelegramToken({ projectId: shop.id, token: `thub_${'a'.repeat(32)}`, repoPath: shop.repo }); // clears the topic
  }
  expect((await entry(shop)).topicId).toBe(server === 'telegram-hub' ? undefined : 11);
  expect(await cli(shop, 'down')).toContain('Asleep: the team is stopped');
  expect([shop.live, shop.db.paused().starts, (await entry(shop)).autostart]).toEqual([false, true, undefined]);
  await cli(shop, 'start', '--no-attach');
  expect([shop.live, shop.db.paused().starts, (await entry(shop)).autostart]).toEqual([true, false, true]);
});

it('start fails before the coordinator when workspace/repo is refused (a leftover clone)', async () => {
  const { shop } = teams;
  await cli(shop, 'down');
  fake.worktree = async () => { throw new Error('not a worktree of the repository'); };
  await expect(cli(shop, 'start', '--no-attach')).rejects.toThrow('not a worktree of the repository');
  expect(shop.live).toBe(false);
});

describe('sleep and wake', () => {
  it('sleep lets workers and jobs finish, also across a restart of the service; wake starts the team with starts resumed', async () => {
    const { shop } = teams;
    Object.assign(shop, { workers: 2, jobs: ['running', 'queued'] });
    await service.say('/sleep shop');
    expect(service.told).toEqual([expect.stringContaining('shop is falling asleep: it waits for 2 workers, 1 job.')]);
    expect(shop.db.paused()).toEqual({ intake: false, starts: true });
    await service.minute();
    expect(humanStatusAll(await collectStatusAll())).toContain('shop (host): falling asleep');

    service = server(); // a restart: only the registry and the marker file are left
    shop.workers = 0;
    await service.minute();
    await service.idle();
    expect([shop.stops, (await entry(shop)).sleeping]).toEqual([0, true]); // the job still runs
    shop.jobs = ['queued'];
    await service.minute();
    await service.idle();
    expect([shop.stops, shop.live, service.told]).toEqual([1, false, ['shop is asleep.']]);
    expect(await entry(shop)).not.toHaveProperty('autostart');
    expect(await entry(shop)).not.toHaveProperty('sleeping');

    await service.say('wake shop');
    await service.idle();
    expect(service.told.slice(1)).toEqual(['Waking shop.', 'shop is awake.']);
    expect([shop.live, shop.db.paused().starts, (await entry(shop)).autostart]).toEqual([true, false, true]);
  });

  it.each([['before the sleep', true], ['while asleep', false]])('keeps a pause the owner made %s', async (_, before) => {
    const { shop } = teams;
    if (before) shop.db.setPaused({ starts: true });
    await cli(shop, 'down');
    if (!before) shop.db.setPaused({ starts: true });
    await cli(shop, 'start', '--no-attach');
    expect([shop.live, shop.db.paused().starts]).toEqual([true, true]);
  });

  it('a park that waits does not hold up another project\'s wake, and a wake cancels the park', async () => {
    const { shop, blog } = teams;
    await cli(blog, 'down');
    shop.workers = 1;
    await service.say('sleep shop');
    await service.minute();
    await service.say('wake blog');
    await service.idle();
    expect(blog.live).toBe(true);
    expect(await entry(shop)).toMatchObject({ sleeping: true });

    // The last worker ends and the stop is queued; the owner wakes the team before its turn.
    let open!: () => void;
    service.queue.add(() => new Promise((r) => { open = r; }));
    shop.workers = 0;
    await service.minute();
    await service.say('wake shop');
    open();
    await service.idle();
    expect([shop.stops, shop.live, shop.db.paused().starts]).toEqual([0, true, false]);
  });

  it.each([['worker', { workers: 1 }], ['job', { jobs: ['running'] }]])('without a coordinator, a park still waits for a %s of the live dispatcher', async (what, work) => {
    const { shop } = teams;
    Object.assign(shop, { live: false, ...work });
    await service.say('sleep shop');
    expect(service.told).toEqual([expect.stringContaining(`it waits for 1 ${what}.`)]);
    await service.minute();
    await service.idle();
    expect([shop.stops, shop.dispatcher, shop.db.paused().starts, (await entry(shop)).sleeping]).toEqual([0, true, true, true]);
    Object.assign(shop, { workers: 0, jobs: [] });
    await service.minute();
    await service.idle();
    expect([shop.stops, shop.dispatcher, service.told.at(-1)]).toEqual([1, false, 'shop is asleep.']);
  });

  it('with coordinator and dispatcher gone, as after a reboot, a leftover lease is not waited for', async () => {
    const { shop } = teams;
    Object.assign(shop, { live: false, dispatcher: false, workers: 1 });
    expect(await cli(shop, 'down')).toContain('Asleep: the team is stopped');
    expect([shop.stops, shop.db.paused().starts, await entry(shop)]).toEqual([1, false, expect.not.objectContaining({ sleeping: true })]);
  });

  it('a pause that a wake could not lift is lifted by the next pass', async () => {
    const { shop } = teams;
    shop.workers = 1;
    await service.say('sleep shop');
    await updateRegistry((r) => { delete r.projects[shop.id]!.sleeping; r.projects[shop.id]!.autostart = true; return r; });
    await service.minute();
    expect(shop.db.paused().starts).toBe(false);
  });
});

describe('update in General', () => {
  it('waits for the busy project by name, records one request, and applies it in the queue while chat is answered', async () => {
    const { shop, blog } = teams;
    let built!: () => void;
    const root = join(home.root, 'cli');
    service = server({
      installed: async () => ({ path: root, realPath: root, kind: 'link', version: '0.1.0', stamp: null, resolved: null, running: true }),
      check: () => new Promise((r) => { built = () => r({ action: 'none' } as never); }),
      runner: async (_c, args) => ({ code: 0, stdout: args.at(-1) === 'upgrade' ? JSON.stringify({ ok: true, data: { projects: [] } }) : '', stderr: '' }),
    });
    mkdirSync(join(blog.repo, 'src'), { recursive: true }); // the minions project
    writeFileSync(join(blog.repo, 'src', 'cli.ts'), '');
    writeFileSync(join(blog.repo, 'package.json'), '{"name":"minions"}');
    const requests = () => [shop, blog].map((t) => listChangeRequests(t.db, { all: true }).map((r) => [r.reason, r.status]));
    const reason = 'owner: update from General';
    await cli(blog, 'down');
    blog.workers = 1; // left behind by a reboot: a team that sleeps is not waited for
    shop.workers = 2;

    await service.say('update the readme'); // not the command: records nothing
    await service.say('update');
    await service.say('/update@minions_bot');
    await service.say('status');
    expect(service.told.slice(1)).toEqual([
      'Recorded. Waiting for shop: 2 active worker lease(s).', 'An update is requested. Waiting for shop: 2 active worker lease(s).',
      expect.stringMatching(/\nAn update is requested\. Waiting for shop: 2 active worker lease\(s\)\.$/),
    ]);
    await service.minute();
    await service.idle();
    expect(requests()).toEqual([[], [[reason, 'proposed']]]);

    shop.workers = 0;
    await cli(shop, 'down'); // every project sleeps
    service.told.length = 0;
    let started!: () => void;
    service.queue.add(() => new Promise((r) => { started = r; })); // a start never meets a half-replaced CLI
    await service.minute();
    expect(requests()).toEqual([[], [[reason, 'proposed']]]);
    started();
    await vi.waitFor(() => expect(built).toBeTypeOf('function'));
    await service.say('update');
    await service.say('wake shop');
    await service.minute();
    expect([service.told, shop.live]).toEqual([[expect.stringMatching(/^An update is already running: getting and building/), 'Waking shop.'], false]);
    built();
    await service.idle();
    expect(service.told.slice(2)).toEqual([expect.stringMatching(/^Minions was already at the newest version/), 'shop is awake.']);
    expect([shop.live, blog.live]).toEqual([true, false]);
    expect(requests()).toEqual([[], [[reason, 'applied']]]);
  });
});

describe('runtime reads of the minute pass', () => {
  it('one read of each kind per project and tick, shared by the passes; none for a sleeping project until its DB changes', async () => {
    const { shop, blog } = teams;
    let st: PublisherState = { version: 1, prompts: [], handled: [] };
    const asked: string[] = [];
    const core = new PublisherCore({
      ownerId: 1, ops: realOps(), state: { load: async () => structuredClone(st), save: async (s) => { st = structuredClone(s); } },
      bot: { sendMessage: async (_c, text) => asked.push(text), editMessageText: async () => undefined, answerCallbackQuery: async () => undefined },
    });
    const calls: string[] = [];
    const { run } = fake;
    fake.run = async (cmd, args, cwd) => {
      const t = [shop, blog].find((x) => hostRuntimePaths(x.id).minionsShim === cmd);
      if (t) calls.push(`${t.name} ${args.join(' ')}`);
      return run(cmd, args, cwd);
    };
    const passes = [publishPass, sleepPass(), observationPass(), fileTasksPass(), approvalPass(), updatePass()];
    const minute = async () => {
      calls.length = 0;
      const queue = backgroundQueue((l) => asked.push(l));
      await runProjectPasses(await realOps().projects(), passes, { publisher: core, log: () => undefined, queue });
      await vi.waitFor(() => expect(queue.busy()).toBe(false));
      return [...calls].sort();
    };
    const reads = (name: string) => [`${name} settings requests --json`, `${name} status --json`];

    expect(await minute()).toEqual([...reads('blog'), ...reads('shop')]);
    expect(await minute()).toEqual([...reads('blog'), ...reads('shop')]);

    await cli(shop, 'down');
    expect(await minute()).toEqual([...reads('blog'), ...reads('shop')]); // what it left open when it fell asleep
    expect(await minute()).toEqual(reads('blog'));

    blog.workers = 1; // the request waits: the update pass reads every project's requests and blog's status too
    recordRequest(shop.db, { kind: 'upgrade', reason: 'owner: update from General' });
    expect(await minute()).toEqual([...reads('blog'), ...reads('shop')]);
    expect(asked).toEqual([expect.stringMatching(/^Upgrade shop\?/)]);
    expect(await minute()).toEqual(reads('blog'));
    expect(asked).toHaveLength(1);
    expect(st.prompts).toHaveLength(1); // still open
  });
});

describe('minions down in a repo', () => {
  it('stops an idle team at once; with work and no service it waits itself, and --now does not wait', async () => {
    const { shop, blog } = teams;
    expect(await cli(shop, 'down')).toContain('Asleep: the team is stopped');
    expect([shop.stops, await entry(shop)]).toEqual([1, expect.not.objectContaining({ sleeping: true })]);

    blog.workers = 1;
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const down = cli(blog, 'down');
      await vi.waitFor(async () => expect(vi.getTimerCount()).toBeGreaterThan(0));
      expect(blog.stops).toBe(0);
      blog.workers = 0;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await down).toMatch(/Falling asleep: waits for 1 worker\.[^]*Asleep: the team is stopped/);
    } finally { vi.useRealTimers(); }
    expect(blog.stops).toBe(1);

    Object.assign(shop, { live: true, workers: 1 });
    await cli(shop, 'down', '--now');
    expect(shop.stops).toBe(2);
  });
});

describe('outside a repository', () => {
  const tty = process.stdin.isTTY;
  beforeEach(() => { process.stdin.isTTY = true; });
  afterEach(() => { process.stdin.isTTY = tty; process.exitCode = undefined; });

  it('down asks, puts every team to sleep, then removes the server; start installs it and the awake teams are still marked', async () => {
    const { shop, blog } = teams;
    fake.answer = 'n';
    await expect(cli(home.root, 'down')).rejects.toThrow('nothing was changed');
    expect([shop.stops, blog.stops, fake.service]).toEqual([0, 0, []]);

    fake.answer = 'y';
    blog.workers = 1;
    mkdirSync(join(home.home, 'service'), { recursive: true });
    writeFileSync(autostartFile(), '{}');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const down = cli(home.root, 'down');
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      expect([shop.stops, blog.stops, fake.service]).toEqual([1, 0, []]);
      blog.workers = 0;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await down).toMatch(/Falling asleep: blog \(1 worker\)[^]*Asleep: shop, blog\. Minions server: removed/);
    } finally { vi.useRealTimers(); }
    expect([blog.stops, fake.service, existsSync(autostartFile())]).toEqual([1, ['removed'], false]);
    for (const t of [shop, blog]) expect([(await entry(t)).autostart, (await entry(t)).sleeping]).toEqual([true, undefined]);

    expect(await cli(home.root, 'start')).toContain('Minions server: installed');
    expect(fake.service).toEqual(['removed', 'installed']);
  });

  it('down keeps the server when a team was woken meanwhile; --now does not wait, and a sleeping team stays asleep', async () => {
    const { shop, blog } = teams;
    await cli(blog, 'down');
    shop.workers = 1;
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const down = expect(cli(home.root, 'down')).rejects.toThrow('shop was woken meanwhile');
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      await updateRegistry((r) => { Object.assign(r.projects[shop.id]!, { autostart: true, sleeping: undefined }); return r; });
      await vi.advanceTimersByTimeAsync(60_000);
      await down;
    } finally { vi.useRealTimers(); }
    expect([shop.stops, fake.service]).toEqual([0, []]);
    await cli(home.root, 'down', '--now');
    expect([shop.stops, blog.stops, fake.service, (await entry(shop)).autostart, (await entry(blog)).autostart]).toEqual([1, 1, ['removed'], true, undefined]);
  });

  it('status and doctor cover every project and upgrade does in the minions home, and in a repository only that project with the CLI source phase; none has --all', async () => {
    await cli(teams.blog, 'down');
    const status = await cli(home.root, 'status');
    expect(status).toMatch(/shop \(host\): awake: [^]*blog \(host\): asleep: [^]*total: 2 projects/);
    const doctor = await cli(home.root, 'doctor');
    expect(doctor).toMatch(/blog \([^]*shop \(/);
    expect(doctor.match(/\] node:/g)).toHaveLength(1);
    for (const command of ['status', 'doctor', 'upgrade']) await expect(cli(home.root, command, '--all')).rejects.toThrow("unknown option '--all'");
    await expect(cli(teams.shop, 'upgrade', '--all')).rejects.toThrow("unknown option '--all'");
    const { projects } = JSON.parse(await cli(home.home, '--json', 'upgrade', '--dry-run')).data;
    expect(projects.map((p: { name: string; outcome: string }) => [p.name, p.outcome])).toEqual([['blog', 'skipped'], ['shop', 'planned']]);
    expect(projects[1].steps.map((s: { id: string }) => s.id)).not.toContain('cli');
    const one = JSON.parse(await cli(teams.shop, '--json', 'upgrade', '--dry-run')).data;
    expect([one.projectId, one.steps[0].id]).toEqual([teams.shop.id, 'cli']);
  });

  it('a repository that is not registered, or that git cannot read, gives the setup hint and never a fleet action; nor does the service\'s start of a team whose repository is gone', async () => {
    const repo = makeRepo(home.root, 'other');
    const before = await loadRegistry();
    for (const args of [['status'], ['upgrade'], ['start'], ['down'], ['down', '--now']]) {
      await expect(cli(repo, ...args), args.join(' ')).rejects.toThrow(/No minions project is registered[^]*minions setup/);
    }
    const doctor = await cli(repo, 'doctor');
    expect(doctor).toMatch(/No minions project is registered[^]*hint: Run `minions setup`/);
    expect(doctor).not.toContain('shop');
    for (const gone of [join(teams.shop.repo, '.git'), teams.shop.repo]) {
      rmSync(gone, { recursive: true });
      expect(await realAutostartDeps().start({ projectId: teams.shop.id, name: 'shop', repoPath: teams.shop.repo, baseBranch: 'main' }))
        .toMatchObject({ ok: false, detail: expect.stringContaining(`repo not found at ${teams.shop.repo}`) });
    }
    expect([teams.shop.stops, fake.service, await loadRegistry()]).toEqual([0, [], before]);

    const broken = join(home.root, 'broken', 'sub');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(home.root, 'broken', '.git'), 'gitdir: /gone\n');
    expect([await outsideRepo(broken), await outsideRepo(home.root)]).toEqual([false, true]);
  });
});
