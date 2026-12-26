// The shared read-only node_modules of the workers' worktrees (src/runtime/shared-deps.ts, task-323.4). That the sandbox
// refuses writes to it: lease-fences.test.ts (settings) and lease-isolation.test.ts (the real profile).
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Runner } from '../../src/core/exec.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { shareablePackage, sharedDeps } from '../../src/runtime/shared-deps.js';
import { commitFile, makeEnv, type Env } from './fixtures.js';
// Unit tier: git runs on the in-memory fake (./fake-git.ts).
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

const pkg = (o: Record<string, unknown> = {}) => ({ version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: 'sha512-x', ...o });
const lockfile = (packages: Record<string, unknown>, root = {}) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'app', ...root }, ...packages } });

// The suite's temp dir is deleted at the end, which read-only directories would refuse.
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) for (const e of existsSync(r) ? readdirSync(r, { recursive: true, withFileTypes: true }) : []) if (e.isDirectory()) chmodSync(join(e.parentPath, e.name), 0o755);
});

/** A project with a lockfile, and an npm that "installs" the packages the lockfile names. */
function setup(mutate?: Parameters<typeof makeEnv>[0], npm?: Runner) {
  const env = makeEnv((c) => { c.verification.setupCommands = ['npm ci']; mutate?.(c); });
  commitFile(env.layout.repo, '.gitignore', 'node_modules/\n');
  commitFile(env.layout.repo, 'package-lock.json', lockfile({ 'node_modules/a': pkg(), 'node_modules/@s/b': pkg() }));
  const dir = join(realpathSync(env.root), 'deps');
  roots.push(dir);
  const calls: { args: string[]; files: string[] }[] = [];
  const exec: Runner = npm ?? (async (_cmd, args, o) => {
    const cwd = o!.cwd!;
    calls.push({ args, files: readdirSync(cwd).sort() });
    const { packages } = JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8')) as { packages: Record<string, unknown> };
    for (const p of Object.keys(packages).filter(Boolean)) { mkdirSync(join(cwd, p), { recursive: true }); writeFileSync(join(cwd, p, 'index.js'), 'original'); }
    return { code: 0, stdout: '', stderr: '' };
  });
  const log: string[] = [];
  let filled = () => undefined as void;
  const linkDeps = sharedDeps({ dir, layout: env.layout, log: (l) => log.push(l), exec, filled: () => filled() });
  const sched = new Scheduler({ db: env.db, backlog: env.backlog, config: env.config, layout: env.layout, linkDeps });
  const claim = (id: string) => { env.backlog.add({ id }); return sched.claim(id, 'engineer'); };
  /** Claims a task whose lockfile has no copy yet and waits for the background fill. */
  const claimAndFill = async (id: string) => { const done = new Promise<void>((r) => { filled = r; }); const brief = await claim(id); await done; return brief; };
  const copies = () => (existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith('.')) : []);
  return { env, dir, calls, log, claim, claimAndFill, copies };
}
const nm = (b: { worktree: string }, ...p: string[]) => join(b.worktree, 'node_modules', ...p);

describe('shared node_modules', () => {
  it('the first claim installs its own while the copy is filled without scripts or project files; the next one gets links', async () => {
    const t = setup();
    const first = await t.claimAndFill('task-1');
    expect(first.nodeModules).toBeUndefined();
    expect(existsSync(nm(first))).toBe(false);
    expect(t.calls).toEqual([{ args: expect.arrayContaining(['ci', '--ignore-scripts', join(t.dir, '.npm-cache')]), files: ['package-lock.json', 'package.json'] }]);

    const next = await t.claim('task-2');
    expect(next.nodeModules).toMatch(/Do not run `npm ci`/);
    expect(readdirSync(nm(next), { withFileTypes: true }).map((e) => [e.name, e.isSymbolicLink()])).toEqual([['@s', true], ['a', true]]);
    expect(readFileSync(nm(next, '@s', 'b', 'index.js'), 'utf8')).toBe('original');
    expect(t.calls).toHaveLength(1);
  });

  it('a worktree cannot change the copy, but tools can write their own directory in node_modules', async () => {
    const t = setup();
    await t.claimAndFill('task-1');
    const b = await t.claim('task-2');
    expect(() => writeFileSync(nm(b, 'a', 'index.js'), 'changed')).toThrow(/EACCES/);
    expect(() => writeFileSync(nm(b, 'a', 'new.js'), 'x')).toThrow(/EACCES/);
    expect(() => rmSync(nm(b, 'a', 'index.js'))).toThrow(/EACCES/);
    mkdirSync(nm(b, '.vite'));
    writeFileSync(nm(b, '.vite', 'results.json'), '{}');
    // Deleting node_modules (what npm ci does first) removes the links only.
    rmSync(nm(b), { recursive: true });
    expect(readFileSync(join(t.dir, t.copies()[0]!, 'node_modules', 'a', 'index.js'), 'utf8')).toBe('original');
  });

  it('a changed lockfile gets a new copy; an old copy goes once no worktree links to it', async () => {
    const t = setup();
    const change = (name: string) => commitFile(t.env.layout.repo, 'package-lock.json', lockfile({ [`node_modules/${name}`]: pkg() }));
    t.env.config.execution.maxActiveTasks = 9;
    t.env.config.execution.maxEngineers = 9;
    await t.claimAndFill('task-1');
    const [old] = t.copies();
    const linked = await t.claim('task-2');
    change('c');
    await t.claimAndFill('task-3');
    expect(t.copies()).toHaveLength(2);
    expect(readdirSync(nm(await t.claim('task-4')))).toEqual(['c']);
    expect(readFileSync(nm(linked, 'a', 'index.js'), 'utf8')).toBe('original');

    rmSync(nm(linked), { recursive: true });
    change('d');
    await t.claimAndFill('task-5');
    expect(t.copies()).toHaveLength(2); // c (task-4 links to it) and d
    expect(t.copies()).not.toContain(old);
  });

  it('a failed fill leaves nothing behind, is tried once, and never fails a claim', async () => {
    let tries = 0;
    const t = setup(undefined, async () => { tries++; throw new Error('registry down'); });
    expect((await t.claimAndFill('task-1')).nodeModules).toBeUndefined();
    expect((await t.claim('task-2')).nodeModules).toBeUndefined();
    expect(tries).toBe(1);
    expect(readdirSync(t.dir)).toEqual([]);
    expect(t.log.join('\n')).toMatch(/registry down/);
  });

  it.each<[string, (e: Env) => void]>([
    ['the sandbox is off', (e) => { e.config.coordinator = { ...e.config.coordinator, sandbox: false }; }],
    ['the project does not set up with `npm ci`', (e) => { e.config.verification.setupCommands = ['pnpm i']; }],
    ['git does not ignore node_modules', (e) => { commitFile(e.layout.repo, '.gitignore', 'dist/\n'); }],
  ])('no copy when %s', async (_name, change) => {
    const t = setup();
    change(t.env);
    expect((await t.claim('task-1')).nodeModules).toBeUndefined();
    expect(existsSync(t.dir)).toBe(false);
  });
});

it('shares only a lockfile of checksummed registry packages that work without install scripts', () => {
  const root = { name: 'app', devDependencies: { a: '^1' } };
  const good = { 'node_modules/a': pkg(), 'node_modules/@s/b/node_modules/c.d': pkg(), 'node_modules/esbuild': pkg({ hasInstallScript: true }), 'node_modules/x': { inBundle: true } };
  expect(shareablePackage(lockfile(good, root))).toEqual(root);
  const bad: Record<string, unknown>[] = [
    { 'node_modules/a': pkg({ integrity: undefined }) }, { 'node_modules/a': pkg({ resolved: 'git+ssh://git@github.com/a/a.git#1' }) },
    { 'node_modules/a': pkg({ resolved: 'file:../a' }) }, { 'node_modules/a': pkg({ hasInstallScript: true }) },
    { 'node_modules/a': { link: true, resolved: 'packages/a' } }, { 'packages/a': pkg() }, { '../a': pkg() }, { 'node_modules/..': pkg() }, { 'node_modules/a/../../b': pkg() },
  ];
  for (const b of bad) expect(shareablePackage(lockfile({ ...good, ...b })), JSON.stringify(b)).toBeNull();
  for (const text of ['', '/etc/passwd', '{}', '{"dependencies":{}}']) expect(shareablePackage(text)).toBeNull();
});
