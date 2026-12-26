// Per-lease sandbox read fences of a worker launch (docs/design/security-gaps.md B1), unit tier: the settings
// buildWorkerCommand generates, no subprocess. The real Seatbelt check is lease-isolation.test.ts (integration tier).
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_HEADLESS_TOKEN_FILE } from '../../src/core/paths.js';
import { hostHardeningFromEnv, hostSettings, withLeaseFences } from '../../src/runtime/coordinator.js';
import { leaseResultsDir, removeLeaseFiles, submissionPath } from '../../src/runtime/handoff.js';
import { addWorktree, fenceLayout, leaseCommand, type FenceLayout } from './lease-fences-fixture.js';

let dir: string;
let l: FenceLayout;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fences-')); l = fenceLayout(dir); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const added = (all: string[], base: string[]) => all.filter((x) => !base.includes(x));

describe('worker launch: per-lease sandbox fences', () => {
  it('denies the shared per-lease dirs and re-opens exactly the lease\'s own config dir, log, scratch and results subdir', async () => {
    const { settings, configDir, scratchDir } = await leaseCommand(l, 'lease-a');
    const base = (hostSettings(l.host).sandbox.filesystem as { denyRead: string[]; allowRead: string[]; allowWrite: string[] });
    const fs = settings.sandbox!.filesystem;
    const run = join(l.state, 'run');
    const own = [configDir, join(run, 'dispatch', 'lease-a.log'), scratchDir, join(l.state, 'results', 'lease-a')];
    expect(added(fs.denyRead, base.denyRead)).toEqual([join(run, 'dispatch'), join(run, 'sessions'), join(l.state, 'results'), join(l.state, 'cache', 'tmp', 'leases')].map((d) => `${d}/**/*`));
    expect(added(fs.allowRead, base.allowRead)).toEqual([join(run, 'dispatch', 'plugin'), ...own]);
    expect(added(fs.allowWrite, base.allowWrite)).toEqual([...own, join(l.host.checkout.gitCommonDir, 'worktrees', 'task-lease-a1')]);
    // The base lists are kept whole: the secrets dir and the three token files stay denied.
    expect(fs.denyRead.slice(0, base.denyRead.length)).toEqual(base.denyRead);
    expect(fs.denyRead).toEqual(expect.arrayContaining([join(l.secretsDir, 'env'), join(l.secretsDir, 'anthropic-api-key'), join(l.secretsDir, 'telegram-bot-token'), join(l.secretsDir, CLAUDE_HEADLESS_TOKEN_FILE)]));
    // Nothing of another lease is re-opened (the temp root itself may be in a lease-b… scratch dir).
    expect([...fs.allowRead, ...fs.allowWrite].some((p) => p.replace(l.root, '').includes('lease-b'))).toBe(false);
    // The artifacts dirs stay open: written under the state dir, inside no fence (task-339).
    expect(fs.allowWrite).toContain(l.state);
    expect(fs.allowRead).toContain(l.state);
    expect([...fs.denyRead, ...fs.denyWrite].some((p) => `${l.paths.artifacts}/`.startsWith(`${p.replace('/**/*', '')}/`) && p !== l.root)).toBe(false);
    // The lease's results subdir exists before the worker starts (private).
    expect(statSync(join(l.state, 'results', 'lease-a')).mode & 0o777).toBe(0o700);
  });

  it('lets a worker read the shared node_modules copies, never write them (task-323.4)', async () => {
    const copies = join(l.projectDir, 'host', 'deps');
    const addDirs = (argv: string[]) => argv.slice(argv.indexOf('--add-dir') + 1, argv.indexOf('--strict-mcp-config'));
    expect(addDirs((await leaseCommand(l, 'lease-a')).cmd.argv)).toEqual([l.state]);
    mkdirSync(copies);
    const { cmd, settings } = await leaseCommand(l, 'lease-a');
    const fs = settings.sandbox!.filesystem;
    expect(addDirs(cmd.argv)).toEqual([l.state, copies]);
    expect(fs.allowRead).toContain(copies);
    // Claude Code opens a working directory for writes itself: the explicit deny wins over that.
    expect(fs.denyWrite).toContain(copies);
    expect(fs.allowWrite.filter((p) => copies.startsWith(p) || p.startsWith(copies))).toEqual([]);
    expect(settings.permissions.deny).toContain(`Edit(/${copies}/**)`);
  });

  it('fences each lease to its own dirs', async () => {
    const a = (await leaseCommand(l, 'lease-a')).settings.sandbox!.filesystem;
    const b = (await leaseCommand(l, 'lease-b')).settings.sandbox!.filesystem;
    expect(a.denyRead).toEqual(b.denyRead);
    expect(b.allowRead.filter((p) => p.includes('lease-'))).toEqual(a.allowRead.filter((p) => p.includes('lease-')).map((p) => p.split(l.root).map((s) => s.replace(/lease-a/g, 'lease-b')).join(l.root))); // the temp root may be in a lease-a… scratch dir
  });

  it('changes nothing when the sandbox is off (coordinator.sandbox false)', async () => {
    const { settings } = await leaseCommand(l, 'lease-a', { sandbox: false });
    expect(settings).not.toHaveProperty('sandbox');
    expect(withLeaseFences({ permissions: {} }, { shared: ['/s'], readable: [], own: ['/o'] })).toEqual({ permissions: {} });
  });
});

// The owner's repository (docs/design/minions-server.md, S3 "Sandbox"). lease-isolation.test.ts runs these rules under Seatbelt.
describe('the owner\'s repository', () => {
  let repo: string, g: string;
  const put = (file: string, text = '') => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  beforeEach(() => {
    ({ repoPath: repo, gitCommonDir: g } = l.host.checkout);
    put(join(repo, 'src', 'a.ts')); put(join(repo, '.github', 'x.yml'));
    put(join(g, 'refs', 'heads', 'main')); put(join(g, 'refs', 'heads', 'agent', 'x')); put(join(g, 'refs', 'heads', 'api', 'v2'));
    put(join(g, 'packed-refs'), '# pack-refs with: peeled\nabc refs/heads/archive/old\nabc refs/heads/agent/y\n');
    addWorktree(l.host, 'task-lease-a', join(l.workspace, 'review', 'task-lease-a'));
    addWorktree(l.host, 'mine', join(l.root, 'home', 'mine'));
  });

  it('closes the working tree and opens only objects, agent branches and the lease\'s own git dir', async () => {
    const { settings } = await leaseCommand(l, 'lease-a');
    const fs = settings.sandbox!.filesystem;
    const own = join(g, 'worktrees', 'task-lease-a1');
    expect(fs.denyRead).toContain(repo);
    expect(fs.allowRead).toContain(g);
    expect(fs.allowWrite.filter((p) => p.startsWith(repo))).toEqual([...['objects', 'refs/heads/agent', 'logs/refs/heads/agent'].map((p) => join(g, p)), own]);
    expect(fs.denyWrite).toEqual(expect.arrayContaining(['config', 'hooks', 'info', 'HEAD', 'index', 'packed-refs', 'objects/pack', 'objects/info', 'refs/remotes',
      'refs/stash', 'refs/tags', 'refs/heads/main', 'refs/heads/[0-9_b-z]*', 'refs/heads/api', 'refs/heads/archive', 'worktrees/task-lease-a', 'worktrees/mine',
      'worktrees/*/gitdir', 'worktrees/*/commondir', 'worktrees/*/config.worktree'].map((p) => join(g, p))));
    // A write deny on one of these would refuse every commit; an `Edit` deny becomes one.
    const writeDenies = [...fs.denyWrite, ...settings.permissions.deny.filter((d) => d.startsWith('Edit(//')).map((d) => d.slice(6, -1).replace(/\/\*\*$/, ''))];
    for (const p of [repo, g, join(g, 'objects'), join(g, 'refs', 'heads', 'agent'), join(g, 'worktrees'), own]) expect(writeDenies).not.toContain(p);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining([`Read(/${repo}/**)`, `Edit(/${repo}/src/**)`, `Edit(/${repo}/.github/**)`, `Edit(/${g}/hooks/**)`]));
  });

  it('opens no worktree\'s git dir for a session without a lease', () => {
    const fs = hostSettings(l.host).sandbox.filesystem as { allowWrite: string[]; denyWrite: string[] };
    expect(fs.denyWrite).toContain(join(g, 'worktrees'));
    expect(fs.allowWrite.some((p) => p.startsWith(join(g, 'worktrees')))).toBe(false);
  });

  it('refuses a worktree path an agent replaced by a link to the owner\'s worktree', async () => {
    mkdirSync(join(l.root, 'home', 'mine'));
    symlinkSync(join(l.root, 'home', 'mine'), join(l.paths.worktrees, 'task-lease-c'));
    await expect(leaseCommand(l, 'lease-c')).rejects.toThrow(/is not a worktree of/);
  });

  it('takes the repository from the runtime\'s project.json, and refuses a project without it', () => {
    const file = join(dirname(l.paths.configJson), 'project.json');
    const load = () => hostHardeningFromEnv({ MINIONS_PROJECT_DIR: l.projectDir, MINIONS_HOME: l.root }, l.paths);
    put(file, JSON.stringify({ baseBranch: 'main', layout: 'checkout', repoPath: repo, gitCommonDir: g }));
    expect(load().checkout).toEqual(l.host.checkout);
    put(file, JSON.stringify({ baseBranch: 'main', layout: 'checkout' }));
    expect(() => hostSettings(load())).toThrow(/No sandbox rules/);
  });

  it('the server\'s files are denied to Read and Edit', async () => {
    l.host.home = '/Users/u'; // the fixture's home is inside the data root, which is then no safe deny target
    const { deny } = (await leaseCommand(l, 'lease-a')).settings.permissions;
    for (const file of ['service/update.json', 'service/queue/0b1c.json']) {
      for (const tool of ['Read', 'Edit']) {
        expect(deny.some((d) => d.startsWith(`${tool}(//`) && d.endsWith('/**)') && join(l.root, file).startsWith(d.slice(tool.length + 2, -3))), `${tool} ${file}`).toBe(true);
      }
    }
  });
});

describe('per-lease results dir (a write-only shared dir would refuse the atomic rename under Seatbelt)', () => {
  it('puts the submission in <results>/<lease>/ and removes the whole subdir when the lease ends', async () => {
    const p = { briefs: join(l.state, 'briefs'), results: l.paths.results };
    expect(submissionPath(p, 'lease-a')).toBe(join(l.paths.results, 'lease-a', 'lease-a.json'));
    mkdirSync(leaseResultsDir(p, 'lease-a'), { recursive: true });
    writeFileSync(submissionPath(p, 'lease-a'), '{}');
    expect(await removeLeaseFiles(p, 'lease-a')).toEqual([]);
    expect(existsSync(leaseResultsDir(p, 'lease-a'))).toBe(false);
    expect(() => leaseResultsDir(p, '../x')).toThrow(/Invalid lease id/);
  });
});
