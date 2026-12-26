// The shared Rust toolchain store without rustup: what a checkout names, the install step and its command, and the
// recognition of a missing toolchain. A stub `rustup` runs in integrator.test.ts, the real profile in gate-sandbox.test.ts.
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { hostSettings, type HostHardening } from '../../src/runtime/coordinator.js';
import { verifyEnv } from '../../src/runtime/integrator.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { ensureRustToolchain, rustNeed, rustProblem } from '../../src/runtime/rust-toolchain.js';
import { ownerCheckout } from '../helpers.js';
import { tmp } from './fixtures.js';

const TOML = (channel: string, components: string[] = [], targets: string[] = []) =>
  `[toolchain]\nchannel = "${channel}" # pinned\ncomponents = [\n${components.map((c) => `  "${c}",\n`).join('')}]\ntargets = ${JSON.stringify(targets)}\n`;

function setup(toolchain?: string) {
  const root = tmp('minions-rust-');
  const [dir, bin, store] = [join(root, 'tree'), join(root, 'bin'), join(root, 'rust')];
  mkdirSync(dir);
  mkdirSync(bin);
  writeFileSync(join(bin, 'rustup'), '');
  const name = (text: string) => writeFileSync(join(dir, 'rust-toolchain.toml'), text);
  if (toolchain !== undefined) name(toolchain);
  const runs: { args: string[]; cwd: string; env: Record<string, string> }[] = [];
  const ensure = (o: { code?: number; stopped?: 'drain'; path?: string } = {}) => ensureRustToolchain({
    store, dir, env: { PATH: o.path ?? bin, GH_TOKEN: 'secret' }, timing: { pollMs: 1 }, shouldStop: () => !!o.stopped, onLine: () => undefined,
    supervise: async (spec, _t, hooks) => {
      runs.push({ args: spec.argv.slice(5), cwd: spec.cwd, env: spec.env });
      hooks.onLine('rustup says');
      return { code: o.code ?? 0, signal: null, stopped: o.stopped ?? null, stderrTail: '', spawnError: null };
    },
  });
  return { root, dir, bin, store, name, runs, ensure };
}

it('gate runs and jobs get a store outside the run, state and workspace directories; agents cannot write it', () => {
  const p = '/m/projects/p';
  const paths = runtimePaths({ MINIONS_STATE_DIR: `${p}/host/state`, MINIONS_WORKSPACE: `${p}/host/workspace` });
  const env = verifyEnv({ PATH: '/bin', RUSTUP_HOME: '/owner' }, `${paths.state}/run/verify`, paths.rustStore);
  expect(env).toMatchObject({ RUSTUP_HOME: `${p}/host/rust`, HOME: `${paths.state}/run/verify/home` });
  expect(env.CARGO_HOME).toBeUndefined();
  const h: HostHardening = { home: '/h', workspace: paths.workspace, state: paths.state, secretsDir: `${p}/secrets`, credentialsDir: '/m/credentials', projectDir: p, hostRoot: '/m', checkout: ownerCheckout() };
  const s = hostSettings(h);
  expect(s.deny).toContain(`Edit(/${paths.rustStore}/**)`);
  const { allowWrite } = (s.sandbox as { filesystem: { allowWrite: string[] } }).filesystem;
  expect(allowWrite.filter((d) => paths.rustStore.startsWith(d))).toEqual([]);
});

it('reads the channel, components and targets of the toolchain file, and refuses names that are not plain', async () => {
  const s = setup(TOML('1.80.0', ['clippy', 'rustfmt'], ['wasm32-unknown-unknown']));
  expect(await rustNeed(s.dir)).toEqual({ channel: '1.80.0', components: ['clippy', 'rustfmt'], targets: ['wasm32-unknown-unknown'] });
  s.name('[toolchain]\npath = "/opt/rust"\n');
  expect(await rustNeed(s.dir)).toBeNull();
  for (const bad of [TOML('--default'), TOML('esp'), TOML('1.80.0', ['--force'])]) {
    s.name(bad);
    expect(await s.ensure()).toEqual({ problem: expect.stringContaining('which minions does not install') });
  }
  expect(s.runs).toEqual([]);
  // The old file format wins, as in rustup.
  writeFileSync(join(s.dir, 'rust-toolchain'), 'nightly-2026-01-02\n');
  expect(await rustNeed(s.dir)).toEqual({ channel: 'nightly-2026-01-02', components: [], targets: [] });
});

it('never follows a linked toolchain file; a Cargo project without a file gets stable, another project nothing', async () => {
  const s = setup();
  writeFileSync(join(s.root, 'elsewhere'), TOML('1.80.0'));
  symlinkSync(join(s.root, 'elsewhere'), join(s.dir, 'rust-toolchain.toml'));
  expect(await rustNeed(s.dir)).toBeNull();
  expect(await s.ensure()).toBeNull();
  expect(existsSync(s.store)).toBe(false);
  writeFileSync(join(s.dir, 'Cargo.toml'), '');
  expect(await rustNeed(s.dir)).toEqual({ channel: 'stable', components: [], targets: [] });
});

it('installs once, outside the checkout with a clean env, and adds only what a later checkout names on top', async () => {
  const s = setup(TOML('stable', ['clippy']));
  expect(await s.ensure()).toBeNull();
  expect(s.runs).toEqual([{ args: ['toolchain', 'install', 'stable', '--profile', 'minimal', '--no-self-update', '--component', 'clippy'], cwd: s.store, env: { PATH: s.bin, HOME: s.store, RUSTUP_HOME: s.store } }]);
  expect(await s.ensure()).toBeNull();
  expect(s.runs).toHaveLength(1);
  // Not a second `toolchain install`: it would update stable under a running gate.
  s.name(TOML('stable', ['clippy', 'rustfmt'], ['wasm32-wasip1']));
  expect(await s.ensure()).toBeNull();
  expect(s.runs.slice(1).map((r) => r.args)).toEqual([['component', 'add', '--toolchain', 'stable', 'rustfmt'], ['target', 'add', '--toolchain', 'stable', 'wasm32-wasip1']]);
  expect(existsSync(join(s.store, 'minions-install.lock'))).toBe(false);
});

it('a failed install is a setup problem with the command and is tried again; without rustup on PATH nothing is installed', async () => {
  const s = setup(TOML('1.80.0'));
  expect(await s.ensure({ path: '/nowhere' })).toBeNull();
  const r = await s.ensure({ code: 1 });
  expect(r).toEqual({ problem: expect.stringMatching(/setup problem, not a code failure.*rustup toolchain install 1\.80\.0 --profile minimal.*failed \(exit 1\): rustup says/) });
  expect(await s.ensure({ stopped: 'drain' })).toEqual({ stopped: true });
  expect(await s.ensure()).toBeNull();
  expect(s.runs).toHaveLength(3);
});

it('waits for another install and takes over the lock of a dead process', async () => {
  const s = setup(TOML('1.80.0'));
  mkdirSync(s.store);
  const lock = join(s.store, 'minions-install.lock');
  writeFileSync(lock, String(process.pid));
  expect(await s.ensure({ stopped: 'drain' })).toEqual({ stopped: true });
  expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
  expect(s.runs).toEqual([]);
  writeFileSync(lock, '2147483646');
  expect(await s.ensure()).toBeNull();
  expect(s.runs).toHaveLength(1);
});

it('recognises rustup\'s errors for a missing toolchain or component, not an ordinary failure', async () => {
  const s = setup(TOML('1.80.0', ['rustfmt']));
  const problem = (...out: string[]) => rustProblem(out, s.store, s.dir);
  const install = (rest: string) => `\`RUSTUP_HOME='${s.store}' rustup toolchain install ${rest}\``;
  expect(await problem('info: syncing channel updates for 1.70.0-aarch64-apple-darwin', 'error: could not create temp file /s/tmp/x_file: Operation not permitted (os error 1)'))
    .toContain(install('1.70.0-aarch64-apple-darwin --profile minimal --no-self-update --component rustfmt'));
  expect(await problem("error: 'cargo-clippy' is not installed for the toolchain '1.80.0-aarch64-apple-darwin'.")).toContain(install('1.80.0 --profile minimal --no-self-update --component rustfmt,clippy'));
  expect(await problem("error: the 'miri' component which provides the command 'cargo-miri' is not available for the '1.80.0-aarch64-apple-darwin' toolchain")).toContain('--component rustfmt,miri');
  expect(await problem('error: could not create home directory: \'/s\': Operation not permitted (os error 1)')).toMatch(/setup problem/);
  expect(await problem('error[E0308]: mismatched types', 'error: could not compile `p` (lib) due to 1 previous error', 'error: could not create file: Permission denied')).toBeNull();
});
