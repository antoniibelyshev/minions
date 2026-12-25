// The host service's update pass (src/host/update-pass.ts) with fake runtimes, npm, git and Telegram: the install
// kinds, the idle wait, the request bookkeeping, the rollback and the one report.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunResult } from '../../src/core/exec.js';
import { callbackData, publishPass, PublisherCore, runProjectPasses, type PassContext, type PublisherOps, type PublisherProject, type PublisherState } from '../../src/host/publisher.js';
import { busyReason, gitInstallSpec, runOwnerUpdate, takeUpdateLock, updateFile, updatePass, type UpdateDeps } from '../../src/host/update-pass.js';
import type { CliCheck, InstalledCli } from '../../src/host/upgrade-source.js';
import { OWNER_APPROVED } from '../../src/runtime/change-requests.js';
import { withHome } from './fixtures.js';

const A: PublisherProject = { projectId: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'shop', repoPath: '/repo/shop', baseBranch: 'main' };
const B: PublisherProject = { projectId: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'blog', repoPath: '/repo/blog', baseBranch: 'main' };
const SHA = 'c'.repeat(40);

interface Req { id: string; kind: string; payload: Record<string, unknown>; status: string; createdAt: string; detail?: string }
const req = (id: string, createdAt: string, over: Partial<Req> = {}): Req => ({ id, kind: 'upgrade', payload: { sync: null }, status: 'proposed', createdAt, ...over });
const ok = (data: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: '' });
const healthy = () => ({ activeLeases: [] as unknown[], draining: null, coordinatorLaunch: { state: 'current' }, coordinatorLock: { pid: 7, acquiredAt: 't' }, telegramPoller: { state: 'ok' } });

let env: ReturnType<typeof withHome>;
beforeEach(() => { env = withHome(); });
afterEach(() => env.cleanup());

function world(kind: InstalledCli['kind'], o: { requests?: Req[]; resolved?: string; checkoutProject?: boolean } = {}) {
  const root = join(env.root, 'cli');
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'minions', version: '0.1.0', files: ['dist', 'templates'], repository: { url: 'git+https://github.com/o/minions.git' } }));
  const projects = [A, B];
  if (o.checkoutProject) {
    const repoPath = join(env.root, 'checkout');
    mkdirSync(join(repoPath, 'src'), { recursive: true });
    writeFileSync(join(repoPath, 'package.json'), '{"name":"minions"}');
    writeFileSync(join(repoPath, 'src', 'cli.ts'), '');
    projects[1] = { ...B, repoPath };
  }
  const w = {
    build: 'old', clock: Date.parse('2026-12-23T10:00:00Z'), cmds: [] as string[], logs: [] as string[], sent: [] as string[], outbox: [] as string[], outboxOf: [] as string[],
    /** Answers a git call of the pull (null: the default below). */
    git: (_args: string): RunResult | null => null,
    requests: { [A.projectId]: o.requests ?? [req('cr_0000000a', '2026-12-23T09:00:00Z')], [B.projectId]: [] as Req[] } as Record<string, Req[]>,
    /** A project's status; tests replace it to be busy or unhealthy (by the installed build). */
    status: (_p: PublisherProject): unknown => healthy(),
    action: (kind === 'link' ? 'rebuild' : 'reinstall') as CliCheck['action'],
    /** How blog's restart waited for its terminal coordinator's turn. */
    turnWait: '',
    applyError: '', checkouts: [] as string[], backups: [] as { only?: string[] }[], fail: (_cmd: string) => false, sendFails: false, bot: true, dirty: '',
  };
  const deps: UpdateDeps = {
    exportAgents: async () => true,
    handle: async (p) => async (args, input) => {
      const verb = args.slice(1, 4).join(' ');
      if (verb === 'status --json') return ok(w.status(p));
      if (verb === 'settings requests --json') return ok({ requests: w.requests[p.projectId]!.filter((r) => ['proposed', 'confirmed', 'failed'].includes(r.status)) });
      if (verb === 'settings requests mark') { const r = w.requests[p.projectId]!.find((x) => x.id === args[4])!; if (r.status === 'rejected') throw new Error('it is rejected'); r.status = args[6]!; r.detail = args[8]!; return ok(r); }
      if (args[1] === 'notify') { w.outbox.push(input!); w.outboxOf.push(p.name); return ok({}); }
      throw new Error(`unexpected ${args.join(' ')}`);
    },
    running: async () => true,
    runner: async (cmd, args) => {
      const line = `${cmd === process.execPath ? 'node' : cmd} ${args.filter((a) => !a.startsWith('-c') && !a.startsWith('core.')).join(' ')}`;
      if (w.fail(line)) return { code: 1, stdout: '', stderr: 'boom' };
      const git = cmd === 'git' ? w.git(args.slice(args.indexOf('--no-pager') + 1).join(' ')) : null;
      if (git) return git;
      if (cmd === 'git' && args.includes('status')) return { code: 0, stdout: w.dirty, stderr: '' };
      if (cmd === 'git' && args.includes('rev-list')) return { code: 0, stdout: w.dirty ? '2\t1\n' : '0\t0\n', stderr: '' };
      w.cmds.push(line);
      if (cmd === 'npm' && args[0] === 'install') w.build = args.at(-1)!.endsWith('.tgz') ? 'old' : 'new';
      if (cmd === 'tar') w.build = 'old';
      if (args.at(-1) === 'upgrade') return ok({ ok: true, projects: projects.map((p) => ({ projectId: p.projectId, name: p.name, outcome: 'upgraded', detail: 'done', ...(p.name === 'blog' && w.turnWait ? { turnWait: w.turnWait } : {}) })) });
      return { code: 0, stdout: '0.1.0', stderr: '' };
    },
    installed: async () => ({ path: root, realPath: root, kind, version: '0.1.0', stamp: { version: '0.1.0', source: w.build, kind: 'source' }, resolved: o.resolved ?? null, running: true }),
    check: async ({ checkout }) => { w.checkouts.push(checkout); return { action: w.action, reason: 'differs', command: 'the manual command' } as CliCheck; },
    apply: async (c, x) => {
      if (c.action === 'reinstall') await x!.backup!(root, '0.1.0');
      if (w.applyError) throw new Error(w.applyError);
      w.build = 'new';
    },
    backup: async (_dir, version, x) => { w.backups.push({ only: x?.only }); const file = join(env.root, 'backup.tgz'); writeFileSync(file, ''); return { name: 'backup.tgz', file, version: version!, stamp: '' }; },
    now: () => w.clock, sleep: async (ms) => { w.clock += ms; },
  };
  const publisher = { notify: async (t: string) => { if (w.sendFails) throw new Error('telegram is down'); w.sent.push(t); } } as unknown as PublisherCore;
  const pass = () => updatePass(deps);
  let current = pass();
  return Object.assign(w, {
    root, deps, first: () => w.requests[A.projectId]![0]!,
    tick: () => runProjectPasses(projects, [current], { publisher: w.bot ? publisher : null, log: (l) => w.logs.push(l) }),
    projects,
    /** The owner's /update asked in `p`, as the detached process runs it. */
    owner: (p = A) => runOwnerUpdate(p.projectId, projects, (l) => w.logs.push(l), deps),
    restartService: () => { current = pass(); },
    fleetRuns: () => w.cmds.filter((c) => c.endsWith('--json upgrade')).length,
  });
}

describe('refresh by install kind', () => {
  it('link: builds the checkout in place even when dirty and diverged, upgrades every project, reports once', async () => {
    const w = world('link');
    w.dirty = ' M src/a.ts';
    w.turnWait = 'waited 2 min for the terminal coordinator\'s turn to end';
    await w.tick();
    await w.tick();
    expect(w.checkouts).toEqual([w.root]);
    expect(w.backups).toEqual([{ only: ['package.json', 'dist', 'templates'] }]); // never the owner's .git
    expect(w.fleetRuns()).toBe(1);
    expect(w.first().status).toBe('applied');
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toContain('0.1.0 (source old) -> 0.1.0 (source new)');
    expect(w.sent[0]).toContain('Projects upgraded: shop, blog\nblog: waited 2 min for the terminal coordinator\'s turn to end');
    expect(w.sent[0]).toContain('built as it is: uncommitted changes; diverged from its upstream: 1 ahead, 2 behind');
    expect(w.sent[0]).toMatch(/Took \d+ min/);
  });

  it('packed: reinstalls from the registered minions checkout, else from a fresh clone of the package repository', async () => {
    const w = world('packed', { checkoutProject: true });
    await w.tick();
    expect(w.checkouts).toEqual([join(env.root, 'checkout')]);
    expect(w.backups).toHaveLength(1);
    expect(w.first().status).toBe('applied');

    const fresh = world('packed');
    await fresh.tick();
    expect(fresh.cmds[0]).toContain('clone --quiet --depth 1 -- https://github.com/o/minions.git');
    expect(fresh.first().status).toBe('applied');
  });

  it('git: backs up, then uninstalls and installs the recorded spec without its pinned commit', async () => {
    const w = world('git', { resolved: `git+ssh://git@github.com/o/minions.git#${SHA}` });
    await w.tick();
    expect(w.backups).toHaveLength(1);
    expect(w.cmds.slice(0, 2)).toEqual(['npm uninstall -g minions', 'npm install -g --no-audit --no-fund github:o/minions']);
    expect(w.first().status).toBe('applied');
    expect(gitInstallSpec(`git+https://example.com/m.git#${SHA}`)).toBe('git+https://example.com/m.git');
  });

  it('unknown installs and unsafe checkouts fail with the manual command; no project is touched', async () => {
    const w = world('unknown');
    await w.tick();
    expect(w.first()).toMatchObject({ status: 'failed', detail: expect.stringContaining('npm install -g github:') });
    const unsafe = world('link');
    unsafe.action = 'manual';
    await unsafe.tick();
    expect(unsafe.sent[0]).toContain('the manual command');
    expect(w.fleetRuns() + unsafe.fleetRuns()).toBe(0);
    expect(w.backups.concat(unsafe.backups)).toEqual([]);
  });
});

describe('taking a request', () => {
  it('waits while any project has a worker, a drain or an integration, and logs the wait once', async () => {
    const w = world('link');
    w.status = (p) => (p === B ? { ...healthy(), activeLeases: [{ id: 'l1' }] } : healthy());
    await w.tick();
    await w.tick();
    expect(w.logs.filter((l) => l.includes('waits for blog: 1 active worker lease(s)'))).toHaveLength(1);
    expect(w.first().status).toBe('proposed');
    expect(w.cmds).toEqual([]);
    w.status = healthy;
    await w.tick();
    expect(w.first().status).toBe('applied');
    expect(busyReason({ ...healthy(), draining: { reason: 'upgrade' } } as never)).toMatch(/drain/);
    expect(busyReason({ ...healthy(), integration: { lock: { state: 'live' } } } as never)).toMatch(/integration/);
    expect(busyReason({ ...healthy(), integration: { lock: { state: 'stale' } } } as never)).toBeNull();
    expect(busyReason({})).not.toBeNull();
  });

  it('a request rejected after the pass read it ("Not now" meanwhile) is dropped: nothing is built, upgraded or reported', async () => {
    const w = world('link');
    const { handle } = w.deps;
    let reads = 0;
    w.deps.handle = async (p) => async (args, input) => {
      const r = await (await handle(p))!(args, input);
      if (p === A && args[3] === '--json' && ++reads === 2) w.first().status = 'rejected'; // 1: the tick's shared read, 2: the one before the start
      return r;
    };
    await w.tick();
    await w.tick();
    expect(w.logs.join()).toContain('it is rejected');
    expect([w.checkouts, w.cmds, w.sent, w.outbox]).toEqual([[], [], [], []]);
    expect(w.first().status).toBe('rejected');
  });

  it("never starts from the tick's shared read: a request that ended while the pass waited in the queue is left alone", async () => {
    const w = world('link');
    const earlier = { name: 'earlier', run: async (p: PublisherProject, ctx: PassContext) => { await ctx.reads!.read(p, 'requests', (await w.deps.handle(p))!); } };
    const ends = { name: 'ends', run: async () => { w.first().status = 'failed'; } };
    await runProjectPasses([A], [earlier, ends, updatePass(w.deps)], { publisher: null, log: (l) => w.logs.push(l) });
    expect([w.first().status, w.cmds, w.logs]).toEqual(['failed', [], []]);
  });

  it('the oldest request wins across projects, newer ones are superseded; --sync (old rows: fromContainer) and failed ones never run', async () => {
    const old = req('cr_58c11b9b', '2026-11-26T09:00:00Z', { payload: { fromContainer: true } });
    const w = world('link', { requests: [old] });
    await w.tick();
    expect(old.status).toBe('proposed');
    expect(w.cmds).toEqual([]);
    w.requests[A.projectId]!.push(req('cr_0000000b', '2026-12-23T09:05:00Z'), req('cr_0000000d', '2026-12-01T09:00:00Z', { status: 'failed' }));
    w.requests[B.projectId]!.push(req('cr_0000000c', '2026-12-23T09:01:00Z'));
    await w.tick();
    expect(w.requests[B.projectId]![0]!.status).toBe('applied');
    expect(w.requests[A.projectId]![1]).toMatchObject({ status: 'expired', detail: 'superseded by cr_0000000c' });
    expect(old).not.toHaveProperty('detail');
    expect(w.sent).toHaveLength(1);
  });
});

describe('owner-approved requests (the publisher poll, `settings requests apply`)', () => {
  it('an approved one is applied; a --sync one, approved or not, is left for the owner; one taken elsewhere is left', async () => {
    const approved = { status: 'confirmed', detail: 'approved by the owner in Telegram; the host applies it' };
    const w = world('link', { requests: [
      req('cr_0000000a', '2026-12-23T09:00:00Z', { ...approved, payload: { sync: true } }),
      req('cr_0000000b', '2026-12-23T09:01:00Z', { payload: { sync: 'main' } }),
      req('cr_0000000c', '2026-12-23T09:02:00Z', { status: 'confirmed', detail: 'the host service is applying it' }),
    ] });
    await w.tick();
    expect(w.requests[A.projectId]!.map((r) => r.status)).toEqual(['confirmed', 'proposed', 'confirmed']);
    expect(w.cmds).toEqual([]);
    w.requests[A.projectId]!.push(req('cr_0000000d', '2026-12-23T09:03:00Z', approved));
    await w.tick();
    expect(w.requests[A.projectId]!.map((r) => r.status)).toEqual(['confirmed', 'proposed', 'confirmed', 'applied']);
    expect(w.fleetRuns()).toBe(1);
  });

  it('a --sync request the publisher asks about survives the update pass of the same tick, and Approve confirms it', async () => {
    const w = world('link', { requests: [req('cr_0000000a', '2026-12-23T09:00:00Z', { payload: { sync: true } })] });
    let st: PublisherState = { version: 1, prompts: [], handled: [] };
    const edits: string[] = [];
    const core = new PublisherCore({
      ownerId: 1, nonce: () => 'a'.repeat(24),
      state: { load: async () => structuredClone(st), save: async (s) => { st = structuredClone(s); } },
      bot: { sendMessage: async () => 5, editMessageText: async (_c: number, _id: number, text: string) => { edits.push(text); }, answerCallbackQuery: async () => undefined },
      ops: {
        projects: async () => [A],
        requests: async (p: PublisherProject) => w.requests[p.projectId]!,
        mark: async (_p: PublisherProject, _id: string, status: string, detail: string) => { Object.assign(w.first(), { status, detail }); },
      } as unknown as PublisherOps,
    });
    const tick = () => runProjectPasses([A], [publishPass, updatePass(w.deps)], { publisher: core, log: (l) => w.logs.push(l) });
    await tick();
    await tick();
    expect(st.prompts).toMatchObject([{ kind: 'upgrade', requestId: 'cr_0000000a', status: 'asked' }]);
    expect(w.first().status).toBe('proposed');
    await core.handleUpdate({ update_id: 1, callback_query: { id: 'cb', data: callbackData('pub', 'a'.repeat(24)), from: { id: 1 }, message: { message_id: 5, chat: { id: 1 } } } });
    expect(w.first()).toMatchObject({ status: 'confirmed', detail: expect.stringMatching(new RegExp(`^${OWNER_APPROVED}`)) });
    expect(edits.at(-1)).toContain('approved. Run `minions upgrade --from-container`');
    await tick();
    expect(w.first().status).toBe('confirmed');
    expect(w.cmds).toEqual([]);
  });
});

describe('rollback', () => {
  it('a coordinator not healthy within 5 minutes: the old dist goes back, the projects are upgraded again, one report', async () => {
    const w = world('link');
    w.status = (p) => (w.build === 'new' && p === B ? { ...healthy(), coordinatorLaunch: { state: 'not-running' } } : healthy());
    const t0 = w.clock;
    await w.tick();
    expect(w.clock - t0).toBeGreaterThanOrEqual(5 * 60_000);
    expect(w.cmds.find((c) => c.startsWith('tar'))).toBe(`tar -xzf ${join(env.root, 'backup.tgz')} -C ${w.root} --strip-components 1 package/dist`);
    expect(w.fleetRuns()).toBe(2);
    expect(w.build).toBe('old');
    expect(w.first().status).toBe('failed');
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatch(/blog is not healthy: the coordinator launch is not-running[^]*Rolled back to 0\.1\.0 \(source old\)/);
  });

  it('a failed install or a CLI that does not start is rolled back from the backup tarball', async () => {
    const w = world('git', { resolved: `git+https://example.com/m.git#${SHA}` });
    w.fail = (line) => line.endsWith('m.git');
    await w.tick();
    expect(w.cmds).toContain(`npm install -g --no-audit --no-fund ${join(env.root, 'backup.tgz')}`);
    expect(w.fleetRuns()).toBe(1); // only on the restored CLI
    expect(w.sent[0]).toMatch(/failed[^]*Rolled back/);

    const broken = world('packed');
    broken.fail = (line) => broken.build === 'new' && line.endsWith('--version');
    await broken.tick();
    expect(broken.build).toBe('old');
    expect(broken.first().status).toBe('failed');
  });

  it('a coordinator that did not run, or had no poller, before the update is not held against it', async () => {
    const w = world('link');
    w.status = (p) => (p === B ? { ...healthy(), coordinatorLaunch: { state: 'not-running' } } : { ...healthy(), telegramPoller: { state: 'missing' } });
    await w.tick();
    expect(w.first().status).toBe('applied');
  });
});

describe('progress and report', () => {
  it('a restarted service continues: after the CLI switch it upgrades without building again; mid-install it rolls back', async () => {
    const w = world('link');
    w.sendFails = true;
    await w.tick();
    const st = JSON.parse(readFileSync(updateFile(), 'utf8')) as { current: Record<string, unknown> };
    w.sendFails = false;
    writeFileSync(updateFile(), JSON.stringify({ ...st, current: { ...st.current, phase: 'upgrade', attempts: 0 } }));
    w.restartService();
    await w.tick();
    expect(w.checkouts).toHaveLength(1);
    expect(w.first().status).toBe('applied');
    expect(w.sent).toHaveLength(1);

    writeFileSync(updateFile(), JSON.stringify({ ...st, current: { ...st.current, phase: 'refresh', attempts: 0 } }));
    w.restartService();
    await w.tick();
    expect(w.sent[1]).toMatch(/stopped while the CLI was being replaced[^]*Rolled back/);
  });

  it('an unsent message is retried on the next pass; without a publisher bot it goes through the project outbox', async () => {
    const w = world('link');
    w.sendFails = true;
    await w.tick();
    expect(w.first().status).toBe('confirmed');
    w.sendFails = false;
    await w.tick();
    await w.tick();
    expect(w.sent).toHaveLength(1);
    expect(w.first().status).toBe('applied');
    expect(w.fleetRuns()).toBe(1);

    const off = world('link');
    off.bot = false;
    await off.tick();
    expect(off.outbox).toHaveLength(1);
    expect(off.sent).toEqual([]);
  });
});

describe("the owner's /update (runOwnerUpdate)", () => {
  const out = (stdout = '', code = 0): RunResult => ({ code, stdout, stderr: '' });
  /** git of a linked checkout on `main` at `old`; `fork`: origin/main and minions/main each have a commit the other lacks. */
  const checkout = (w: ReturnType<typeof world>, o: { fork?: boolean; branch?: string; lock?: boolean } = {}) => {
    const git: string[] = [];
    let head = 'old';
    const has: Record<string, string[]> = { old: ['old'], up: ['old', 'up'], agents: o.fork ? ['old', 'agents'] : ['old', 'up', 'agents'] };
    w.projects[0] = { ...A, repoPath: w.root };
    w.git = (line) => {
      git.push(line);
      if (line.startsWith('symbolic-ref')) return out(o.branch ?? 'main');
      if (line.startsWith('for-each-ref')) return out('refs/remotes/origin/main origin');
      if (line.startsWith('rev-parse --verify')) return out(line.includes('origin/') ? 'up' : line.includes('minions/') ? 'agents' : /\^\{commit\}/.test(line) && !/HEAD|heads/.test(line) ? line.split(' ').at(-1)!.split('^')[0]! : head);
      if (line.startsWith('merge-base')) { const [a, b] = line.split(' ').slice(-2) as [string, string]; return out('', has[b === 'HEAD' ? head : b]!.includes(a) ? 0 : 1); }
      if (line.startsWith('merge --ff-only')) { head = line.split(' ').at(-1)!; return out(); }
      if (line.startsWith('rev-list --count')) return out('12');
      if (line.startsWith('log ')) return out('abc1234 Fix the thing\ndef5678 Add the other');
      if (line.startsWith('diff --quiet')) return out('', o.lock ? 1 : 0);
      if (line.startsWith('diff --name-only') || line.startsWith('fetch')) return out();
      return null;
    };
    return { git, head: () => head };
  };

  it('pulls upstream and agents in one fast-forward, builds, upgrades busy projects too, and reports once in the chat that asked', async () => {
    const w = world('link', { requests: [] });
    const c = checkout(w, { lock: true });
    w.status = () => ({ ...healthy(), activeLeases: [{ id: 'l1' }], draining: { reason: 'x' } });
    await w.owner();
    expect(c.head()).toBe('agents');
    expect(c.git.filter((l) => l.startsWith('merge --ff-only'))).toHaveLength(1);
    expect(w.cmds).toContain('npm ci --no-audit --no-fund'); // the pull changed package-lock.json
    expect(w.fleetRuns()).toBe(1);
    expect(w.sent).toEqual([]);
    expect(w.outboxOf).toEqual(['shop']);
    expect(w.outbox[0]).toMatch(/^Minions updated\.\nVersion: 0\.1\.0 \(source old\) -> 0\.1\.0 \(source new\)\nProjects upgraded: shop, blog\nCommits brought in \(12\):\n- abc1234 Fix the thing\n- def5678 Add the other\n\.\.\. and 2 more\n[^]*Took 1 min\.$/);
    expect(JSON.parse(readFileSync(updateFile(), 'utf8'))).toMatchObject({ current: null });
  });

  it('a pull that is not clean stops before the build with the command to run', async () => {
    for (const [o, why] of [[{ fork: true }, /origin\/main and minions\/main have diverged; nothing was changed\. Run: cd .* git merge origin\/main && git merge minions\/main, then send \/update again/],
      [{ branch: 'wip' }, /is on wip, not main\. Run: cd .* git switch main/]] as const) {
      const w = world('link', { requests: [] });
      const c = checkout(w, o);
      await w.owner();
      expect(w.outbox).toHaveLength(1);
      expect(w.outbox[0]).toMatch(why);
      expect(w.outbox[0]).toContain('The installed CLI was not replaced');
      expect(c.head()).toBe('old');
      expect([w.build, w.fleetRuns(), w.backups.length]).toEqual(['old', 0, 0]);
    }
  });

  it('while one runs, another answers with its state and the service pass does nothing', async () => {
    const w = world('packed');
    let during: Promise<unknown> | undefined;
    const apply = w.deps.apply;
    w.deps.apply = async (c, x) => { during = Promise.all([w.owner(B), w.tick()]); await during; await apply(c, x); };
    await w.owner();
    expect(w.outboxOf).toEqual(['blog', 'shop']);
    expect(w.outbox[0]).toMatch(/^An update is already running: getting and building the new version \(started 2026-12-23 10:00 UTC\)/);
    expect(w.fleetRuns()).toBe(1);
    expect(w.first().status).toBe('proposed');
    const release = takeUpdateLock();
    expect(release).not.toBeNull(); // released at the end
    release!();
  });

  it('the next /update finishes an interrupted one: a CLI that was being replaced is rolled back, and it reports to the new asker', async () => {
    const w = world('packed', { requests: [] });
    const save = w.deps.apply;
    let left = '';
    w.deps.apply = async (c, x) => { await save(c, x); left = readFileSync(updateFile(), 'utf8'); };
    await w.owner();
    writeFileSync(updateFile(), left); // as an updater that died during the install left it
    w.build = 'broken';
    w.outbox.length = w.outboxOf.length = 0;
    await w.owner(B);
    expect(w.build).toBe('old');
    expect(w.outboxOf).toEqual(['blog']);
    expect(w.outbox[0]).toMatch(/the updater stopped while the CLI was being replaced\nRolled back[^]*was interrupted\. Send \/update again/);
  });
});
