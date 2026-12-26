// The footprint section of `minions doctor` (task-323.1), on a real temporary minions home whose path has spaces.
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { LEFTOVER_WARNING, collectFootprint, formatBytes, formatFootprint } from '../../src/host/footprint.js';
import { homeEachTest } from './fixtures.js';

const REGISTERED = '11111111-1111-4111-8111-111111111111';
const GONE = '22222222-2222-4222-8222-222222222222';
const env = homeEachTest();
let projects = '';

const put = (path: string, bytes = 10) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'x'.repeat(bytes)); };
const register = (entries: Record<string, string>) => writeFileSync(join(process.env.MINIONS_HOME!, 'registry.json'), JSON.stringify({
  version: 1, projects: Object.fromEntries(Object.entries(entries).map(([id, repoPath]) => [id, { gitCommonDir: `${repoPath}/.git`, repoPath, visibility: 'private' }])),
}));

beforeEach(() => {
  const home = join(env.root, "Application Support", "it's minions");
  process.env.MINIONS_HOME = home;
  mkdirSync(join(home, 'projects'), { recursive: true });
  projects = join(realpathSync(home), 'projects');
  register({ [REGISTERED]: join(env.root, 'alpha') });
});

describe('footprint', () => {
  it('lists the gate homes with their caches, the worktrees and the state of a registered project, which is not a leftover', async () => {
    const host = join(projects, REGISTERED, 'host');
    put(join(host, 'state/run/verify/home/.rustup/toolchains/a'), 100);
    put(join(host, 'state/run/verify/home/.npm/b'), 20);
    put(join(host, 'state/run/verify/setup-hash'), 5);
    put(join(host, 'state/run/integration/home/.cache/c'), 30);
    put(join(host, 'workspace/worktrees/task-1/d'), 40);
    put(join(host, 'state/minions.db'), 50);
    put(join(host, 'state/cache/npm/e'), 7);
    // Never followed: the owner's checkout has far more in it.
    put(join(env.root, 'alpha', 'big'), 9999);
    symlinkSync(join(env.root, 'alpha'), join(host, 'state/run/verify/home/link'));
    symlinkSync(join(env.root, 'alpha'), join(host, 'retired-workspace'));

    const f = await collectFootprint();
    const row = (i: { kind: string; path: string; files: number; bytes: number }) => [i.kind, i.path.slice(host.length + 1), i.files, i.bytes];
    const items = f.projects[0]!.items;
    const link = items[0]!.bytes - 125; // the symlink itself counts as one file
    expect(link).toBeLessThan(1000);
    expect(items.map(row)).toEqual([
      ['gate', 'state/run/verify', 4, 125 + link],
      ['gate', 'state/run/integration', 1, 30],
      ['worktrees', 'workspace/worktrees', 1, 40],
      ['state', 'state', 2, 57],
    ]);
    expect(items[0]!.parts!.map(row)).toEqual([['gate-cache', 'state/run/verify/home/.npm', 1, 20], ['gate-cache', 'state/run/verify/home/.rustup', 1, 100]]);
    expect(f).toMatchObject({ leftovers: [], warning: null, problems: [] });
    expect(formatFootprint(f)).toContain(`  alpha (${REGISTERED})\n    gate home run/verify: 4 files, `);
    expect(formatFootprint(f)).toContain('      .rustup: 1 file, 100 B\n');
  });

  it('lists an unregistered folder, a retired workspace and a stale cache with a quoted removal command and the warning, and deletes nothing', async () => {
    const retired = join(projects, REGISTERED, 'host/retired-workspace');
    const cache = join(projects, REGISTERED, 'host/state/cache');
    put(join(retired, 'repo/.env'), 3);
    put(join(cache, 'npm/x'), 4);
    put(join(cache, 'tmp/leases/y'), 5);
    put(join(cache, 'artifacts/task-1/fix.patch'), 5);
    put(join(projects, GONE, 'host/state/minions.db'), 6);
    put(join(projects, 'not-a-project', 'z'));

    const now = Date.now();
    expect((await collectFootprint({ now: now + 29 * 86_400_000 })).leftovers.map((l) => l.kind)).toEqual(['retired-workspace', 'unregistered-project']);
    const f = await collectFootprint({ now: now + 31 * 86_400_000 });
    // Inside a repository doctor covers that project only.
    expect((await collectFootprint({ projectId: REGISTERED })).leftovers.map((l) => l.kind)).toEqual(['retired-workspace']);
    expect(await collectFootprint({ projectId: GONE })).toMatchObject({ projects: [], leftovers: [] });
    const rm = (p: string) => `rm -rf -- '${p.replace("it's", "it'\\''s")}'`;
    const size = { files: 1, complete: true, unreadable: 0 };
    expect(f.leftovers).toEqual([
      { kind: 'stale-cache', projectId: REGISTERED, path: join(cache, 'npm'), ...size, bytes: 4, remove: rm(join(cache, 'npm')) },
      { kind: 'retired-workspace', projectId: REGISTERED, path: retired, ...size, bytes: 3, remove: rm(retired) },
      { kind: 'unregistered-project', projectId: GONE, path: join(projects, GONE), ...size, bytes: 6, remove: rm(join(projects, GONE)) },
    ]);
    const text = formatFootprint(f);
    for (const l of f.leftovers) expect(text).toContain(`: 1 file, ${l.bytes} B\n    ${l.remove}`);
    // Reads are not reliably recorded (macOS), so the label does not call the cache unused.
    expect(text).toContain(`  cache with nothing written for 30 days, may still be in use (${REGISTERED}): 1 file`);
    expect(f.warning).toBe(LEFTOVER_WARNING);
    expect(text).toContain('may be the only copy');
    for (const l of f.leftovers) expect(existsSync(l.path)).toBe(true);
    expect(readdirSync(projects).sort()).toEqual([REGISTERED, GONE, 'not-a-project']);
  });

  it('makes the read-only node_modules copies of an unregistered project writable in its removal command', async () => {
    const deps = join(projects, GONE, 'host/deps');
    put(join(deps, 'hash/node_modules/pkg/index.js'));
    const quote = (p: string) => `'${p.replace("it's", "it'\\''s")}'`;
    expect((await collectFootprint()).leftovers.map((l) => l.remove)).toEqual([`chmod -R u+w ${quote(deps)} && rm -rf -- ${quote(join(projects, GONE))}`]);
  });

  it('never offers to remove a folder that contains a registered checkout', async () => {
    const repo = join(projects, GONE, 'repo');
    put(join(repo, 'a'));
    register({ [REGISTERED]: repo });
    expect((await collectFootprint()).leftovers).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)('reports an unreadable folder and goes on', async () => {
    const locked = join(projects, GONE);
    const state = join(projects, REGISTERED, 'host/state');
    put(join(locked, 'a'));
    put(join(state, 'secret/b'));
    put(join(state, 'c'), 1);
    chmodSync(locked, 0);
    chmodSync(join(state, 'secret'), 0);
    try {
      const f = await collectFootprint();
      expect(f.projects[0]!.items).toMatchObject([{ kind: 'state', files: 1, bytes: 1, unreadable: 1 }]);
      expect(f.leftovers).toMatchObject([{ path: locked, files: 0, unreadable: 1 }]);
      expect(formatFootprint(f)).toContain(`folder of an unregistered project (${GONE}): unreadable\n`);
      expect(formatFootprint(f)).toContain('1 file, 1 B (1 unreadable)');
    } finally { chmodSync(locked, 0o700); chmodSync(join(state, 'secret'), 0o700); }
  });

  it('stops at the time cap when a folder does not answer', async () => {
    const slow = join(projects, GONE, 'slow');
    put(join(slow, 'a'));
    put(join(projects, GONE, 'b'), 2);
    const f = await collectFootprint({ capMs: 200, list: (d) => d === slow ? new Promise(() => {}) : readdir(d, { withFileTypes: true }) });
    expect(f.leftovers).toMatchObject([{ files: 1, bytes: 2, complete: false }]);
    expect(formatFootprint(f)).toContain('more than 1 file, 2 B, still counting');
  });

  it('works on a fresh install, and calls nothing a leftover when the registry is missing or broken', async () => {
    const registry = join(process.env.MINIONS_HOME!, 'registry.json');
    put(join(projects, GONE, 'a'));
    writeFileSync(registry, '{');
    expect(await collectFootprint()).toMatchObject({ projects: [], leftovers: [], problems: [expect.stringContaining('cannot be read')] });
    register({});
    expect((await collectFootprint()).leftovers).toHaveLength(1);
    process.env.MINIONS_HOME = join(env.root, 'fresh');
    expect(await collectFootprint()).toEqual({ projects: [], leftovers: [], warning: null, problems: [] });
    mkdirSync(join(env.root, 'fresh/projects', GONE), { recursive: true });
    expect(await collectFootprint()).toMatchObject({ leftovers: [], problems: [expect.stringContaining('is missing')] });
  });

  it('formats sizes', () => {
    expect([0, 999, 1000, 1_440_000_000, 26e9, 999_999].map(formatBytes)).toEqual(['0 B', '999 B', '1.0 kB', '1.4 GB', '26 GB', '1.0 MB']);
  });
});
