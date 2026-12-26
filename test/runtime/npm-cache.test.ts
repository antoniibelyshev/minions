// The shared npm cache without npm: which commands use it, what a lockfile names, and the fill step. A stub `npm` runs
// in integrator.test.ts, the real profile in gate-sandbox.test.ts.
import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { hostSettings } from '../../src/runtime/coordinator.js';
import { GATE_RUN_DIRS } from '../../src/runtime/gate-sandbox.js';
import { verifyEnv } from '../../src/runtime/integrator.js';
import { fillNpmCache, lockedTarballs, usesNpmStore } from '../../src/runtime/npm-cache.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { ownerCheckout } from '../helpers.js';
import { tmp } from './fixtures.js';

const url = (name: string) => `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-1.0.0.tgz`;
const entry = (name: string, byte: number, more: object = {}) => ({ [`node_modules/${name}`]: { resolved: url(name), integrity: `sha512-${Buffer.alloc(64, byte).toString('base64')}`, ...more } });

function setup(packages: object) {
  const root = tmp('minions-npm-');
  const [dir, store] = [join(root, 'tree'), join(root, 'npm')];
  mkdirSync(dir);
  const lock = (p: object) => writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'p' }, ...p } }));
  lock(packages);
  const runs: { args: string[]; cwd: string; env: Record<string, string> }[] = [];
  /** `npm cache add` that stores the first `stores` tarballs it was not asked for before. */
  const fill = (o: { stores?: number; stopped?: 'drain' } = {}) => fillNpmCache({
    store, dir, env: { PATH: '/bin', GH_TOKEN: 'secret' }, shouldStop: () => false, onLine: () => undefined,
    supervise: async (spec) => {
      const args = spec.argv.slice(4);
      runs.push({ args, cwd: spec.cwd, env: spec.env });
      for (const t of (await lockedTarballs(dir))!.filter((x) => args.includes(x.url)).slice(0, o.stores)) {
        mkdirSync(dirname(join(store, t.file)), { recursive: true });
        writeFileSync(join(store, t.file), '');
      }
      return { code: 0, signal: null, stopped: o.stopped ?? null, stderrTail: '', spawnError: null };
    },
  });
  return { root, dir, store, lock, runs, fill };
}

it('the shared cache is outside the emptied run dirs and not writable for agents; every other cache stays in the fresh HOME', () => {
  const p = '/m/projects/p';
  const paths = runtimePaths({ MINIONS_STATE_DIR: `${p}/host/state`, MINIONS_WORKSPACE: `${p}/host/workspace` });
  expect(paths.npmStore).toBe(`${p}/host/npm`);
  const runDir = `${paths.state}/run/verify`;
  for (const d of GATE_RUN_DIRS) expect(paths.npmStore.startsWith(`${runDir}/${d}`)).toBe(false);
  const s = hostSettings({ home: '/h', workspace: paths.workspace, state: paths.state, secretsDir: `${p}/secrets`, credentialsDir: '/m/credentials', projectDir: p, hostRoot: '/m', checkout: ownerCheckout() });
  expect(s.deny).toContain(`Edit(/${paths.npmStore}/**)`);
  const { allowWrite } = (s.sandbox as { filesystem: { allowWrite: string[] } }).filesystem;
  expect(allowWrite.filter((d) => paths.npmStore.startsWith(d))).toEqual([]);
  const owner = { npm_config_cache: '/o', UV_CACHE_DIR: '/o', PIP_CACHE_DIR: '/o', CARGO_HOME: '/o', XDG_CACHE_HOME: '/o' };
  const env = verifyEnv({ PATH: '/bin', ...owner }, runDir, paths.rustStore);
  expect(env.HOME).toBe(`${runDir}/home`);
  expect(Object.keys(env).filter((k) => k in owner)).toEqual([]);
});

it('only a plain `npm ci` reads the shared cache', () => {
  expect(['npm ci', 'npm ci --no-audit --ignore-scripts'].filter(usesNpmStore)).toHaveLength(2);
  expect(['npm install', 'npx x', 'npm ci && npx x', 'cd web && npm ci', 'npm ci --prefix web', 'npm ci --cache=/x'].filter(usesNpmStore)).toEqual([]);
});

it('lists the registry tarballs for this machine; anything the store cannot hold rules it out', async () => {
  const a = entry('a', 1);
  const s = setup({
    ...a, ...entry('@s/b', 2, { os: [process.platform], cpu: ['!mips'] }), ...entry('c', 3, { os: ['aix'] }), ...entry('d', 4, { cpu: [`!${process.arch}`] }),
    'web': { name: 'web' }, 'node_modules/web': { resolved: 'web', link: true },
  });
  expect(await lockedTarballs(s.dir)).toEqual([
    { url: url('a'), file: `_cacache/content-v2/sha512/01/01/${'01'.repeat(62)}` },
    { url: url('@s/b'), file: `_cacache/content-v2/sha512/02/02/${'02'.repeat(62)}` },
  ]);
  for (const bad of [
    { resolved: 'https://evil.example/x/-/x-1.0.0.tgz' }, { resolved: 'https://registry.npmjs.org/x/-/../../y.tgz' }, { resolved: 'git+ssh://git@github.com/o/r.git#abc' },
    { resolved: '--registry=https://evil.example' }, { integrity: undefined }, { integrity: 'sha1-AAAA' },
  ]) {
    s.lock({ ...a, ...entry('x', 5, bad) });
    expect(await s.fill(), JSON.stringify(bad)).toBe('unavailable');
  }
  renameSync(join(s.dir, 'package-lock.json'), join(s.root, 'elsewhere'));
  symlinkSync(join(s.root, 'elsewhere'), join(s.dir, 'package-lock.json'));
  expect(await lockedTarballs(s.dir)).toBeNull();
  expect(s.runs).toEqual([]);
  expect(existsSync(s.store)).toBe(false);
});

it('fills once, outside the checkout with a clean env, then only what a later lockfile adds; a partial fill is not used', async () => {
  const s = setup(entry('a', 1));
  expect(await s.fill()).toBe('ready');
  expect(s.runs).toEqual([{ args: ['npm', 'cache', 'add', '--cache', s.store, '--logs-max=0', '--no-update-notifier', url('a')], cwd: s.store, env: { PATH: '/bin', HOME: s.store } }]);
  expect(await s.fill()).toBe('ready');
  expect(s.runs).toHaveLength(1);
  s.lock({ ...entry('a', 1), ...entry('b', 2), ...entry('c', 3) });
  expect(await s.fill({ stores: 1 })).toBe('unavailable');
  expect(s.runs[1]!.args.slice(-2)).toEqual([url('b'), url('c')]);
  expect(await s.fill({ stores: 0, stopped: 'drain' })).toBe('stopped');
  expect(await s.fill()).toBe('ready');
  expect(s.runs.at(-1)!.args.slice(-1)).toEqual([url('c')]);
});
