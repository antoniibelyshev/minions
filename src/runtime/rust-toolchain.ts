// The project's shared Rust toolchain store (docs/design/minions-server.md, "The Rust toolchain store"). Gate runs and
// jobs get it as RUSTUP_HOME and only read it. ensureRustToolchain is its only writer: it runs `rustup` outside the
// checkout, before any command of the candidate, and takes nothing from the candidate but validated names.
import { constants, existsSync } from 'node:fs';
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { atomicWrite } from '../core/fsutil.js';
import { supervise } from './runner/supervise.js';

/** Outside the workspace and the state directory, which workers may write. */
export const rustStoreDir = (projectDir: string): string => join(projectDir, 'host', 'rust');

export interface RustNeed { channel: string; components: string[]; targets: string[] }

const CHANNEL = /^(stable|beta|nightly|\d+\.\d+(\.\d+)?(-beta(\.\d+)?)?)(-\d{4}-\d{2}-\d{2})?(-[a-z0-9_]+){0,4}$/;
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const TOOLCHAIN_FILE_MAX = 64 * 1024;

/** A regular file's text, or null when there is none (never through a link: the candidate chose it). */
export async function readPlain(path: string, max = TOOLCHAIN_FILE_MAX): Promise<string | null> {
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!fh) return null;
  try { const s = await fh.stat(); return s.isFile() && s.size <= max ? await fh.readFile('utf8') : null; } finally { await fh.close(); }
}

/**
 * What the checkout in `dir` needs: its root toolchain file, else rustup's own default (stable) for a Cargo project.
 * null: nothing to install (no Rust, or a toolchain `path`).
 */
export async function rustNeed(dir: string): Promise<RustNeed | { problem: string } | null> {
  const text = await readPlain(join(dir, 'rust-toolchain')) ?? await readPlain(join(dir, 'rust-toolchain.toml'));
  if (text === null) return existsSync(join(dir, 'Cargo.toml')) ? { channel: 'stable', components: [], targets: [] } : null;
  const toml = text.replace(/(^|\s)#.*$/gm, '');
  // The old format is the channel alone.
  const section = toml.includes('[') ? /^\s*\[toolchain\]\s*$([\s\S]*?)(?=^\s*\[\w|(?![\s\S]))/m.exec(toml)?.[1] ?? '' : `channel = "${toml.trim()}"`;
  const value = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*["']([^"'\\n]*)["']`, 'm').exec(section)?.[1];
  const list = (key: string) => [...(new RegExp(`^\\s*${key}\\s*=\\s*\\[([^\\]]*)\\]`, 'm').exec(section)?.[1] ?? '').matchAll(/["']([^"'\n]*)["']/g)].map((m) => m[1]!);
  if (value('path') !== undefined) return null;
  const need = { channel: value('channel') ?? 'stable', components: list('components'), targets: list('targets') };
  const bad = CHANNEL.test(need.channel) ? [...need.components, ...need.targets].find((n) => !NAME.test(n)) : need.channel;
  return bad === undefined ? need : { problem: `the Rust toolchain file names ${JSON.stringify(bad.slice(0, 80))}, which minions does not install` };
}

/** The command that fills the store, for the owner's terminal. */
export const rustInstallCommand = (store: string, n: RustNeed): string => [`RUSTUP_HOME='${store.replace(/'/g, `'\\''`)}' rustup`, ...installArgs(n)].join(' ');
const names = (flag: string, xs: string[]) => (xs.length ? [flag, xs.join(',')] : []);
const installArgs = (n: RustNeed) => ['toolchain', 'install', n.channel, '--profile', 'minimal', '--no-self-update', ...names('--component', n.components), ...names('--target', n.targets)];

/** What rustup prints when a toolchain or component is missing and the store is read-only. */
const RUSTUP_ERROR = /^error: (could not create (temp (root|file)|home directory)\b.*(not permitted|denied|read-only)|toolchain '[^']*' is not installed|(the )?'[^']*' (component .*)?is not (installed|available) for the |rustup could not choose a version)/im;

/**
 * Why a failed command is a setup problem: its output shows that rustup lacks a toolchain or component. A candidate
 * can print this too; that only blocks its task, it never lands it.
 */
export async function rustProblem(output: string[], store: string, dir: string): Promise<string | null> {
  const text = output.join('\n');
  const line = RUSTUP_ERROR.exec(text) && text.split('\n').find((l) => RUSTUP_ERROR.test(l));
  if (!line) return null;
  const need = await rustNeed(dir);
  const base = need && !('problem' in need) ? need : { channel: 'stable', components: [], targets: [] };
  const synced = /^info: syncing channel updates for (\S+)|^error: toolchain '([^']+)' is not installed/m.exec(text);
  const channel = synced?.[1] ?? synced?.[2];
  const tool = /'(?:cargo-)?([a-z][a-z0-9-]*)' (?:component |is not )/.exec(line)?.[1];
  const component = tool === 'fmt' ? 'rustfmt' : tool === 'clippy-driver' ? 'clippy' : tool;
  const n = { ...base, channel: channel && CHANNEL.test(channel) ? channel : base.channel, components: [...new Set([...base.components, ...(component ? [component] : [])])] };
  return `a Rust toolchain or component is missing in the shared store, which is read-only here (a setup problem, not a code failure): ${line.trim().slice(0, 300)}; name it in rust-toolchain.toml, or install it with \`${rustInstallCommand(store, n)}\``;
}

const INSTALL_TIMEOUT_MS = 10 * 60_000;
type Installed = Record<string, { components: string[]; targets: string[] }>;

export interface RustInstall {
  store: string;
  /** The checkout whose toolchain file is read. */
  dir: string;
  env: NodeJS.ProcessEnv;
  timing?: { pollMs?: number; killGraceMs?: number };
  shouldStop: () => boolean | Promise<boolean>;
  onSpawn?: (pid: number) => void | Promise<void>;
  onLine: (line: string) => void;
  supervise?: typeof supervise;
}

/** Installs what the checkout names and the store lacks. null: ready, or nothing to do (no Rust, or no rustup on PATH). */
export async function ensureRustToolchain(i: RustInstall): Promise<null | { problem: string } | { stopped: true }> {
  const need = await rustNeed(i.dir);
  if (!need) return null;
  const rustup = (i.env.PATH ?? '').split(':').filter((d) => isAbsolute(d)).map((d) => join(d, 'rustup')).find((f) => existsSync(f));
  if (!rustup) return null;
  if ('problem' in need) return need;
  // Written after a successful install. rustup is not asked: it would update a present `stable` under a running gate.
  const record = join(i.store, 'minions-installed.json');
  const installed = async (): Promise<Installed> => { try { return JSON.parse(await readFile(record, 'utf8')) as Installed; } catch { return {}; } };
  const missing = (all: Installed) => {
    const have = all[need.channel];
    const lacks = (k: 'components' | 'targets') => need[k].filter((n) => !have?.[k].includes(n));
    return { have, components: lacks('components'), targets: lacks('targets') };
  };
  const ready = (m: ReturnType<typeof missing>) => m.have && !m.components.length && !m.targets.length;
  if (ready(missing(await installed()))) return null;
  await mkdir(i.store, { recursive: true, mode: 0o700 });
  const pollMs = i.timing?.pollMs ?? 2_000;
  const lock = join(i.store, 'minions-install.lock');
  while (!(await takeLock(lock))) {
    if (await i.shouldStop()) return { stopped: true };
    await new Promise((r) => setTimeout(r, pollMs));
  }
  try {
    const all = await installed();
    const m = missing(all);
    if (ready(m)) return null;
    const steps = !m.have ? [installArgs(need)] : [
      ...(m.components.length ? [['component', 'add', '--toolchain', need.channel, ...m.components]] : []),
      ...(m.targets.length ? [['target', 'add', '--toolchain', need.channel, ...m.targets]] : []),
    ];
    for (const args of steps) {
      i.onLine(`$ rustup ${args.join(' ')}`);
      const tail: string[] = [];
      const out = await (i.supervise ?? supervise)(
        { argv: ['sh', '-c', 'exec 2>&1; exec "$@"', 'sh', rustup, ...args], cwd: i.store, env: { PATH: i.env.PATH!, HOME: i.store, RUSTUP_HOME: i.store }, stdin: null },
        { timeoutMs: INSTALL_TIMEOUT_MS, pollMs, killGraceMs: i.timing?.killGraceMs ?? 15_000, interruptGraceMs: 0, drainGraceMs: 0 },
        {
          onSpawn: async (pid) => { await i.onSpawn?.(pid); },
          onLine: (line) => { i.onLine(line); tail.push(line); if (tail.length > 5) tail.shift(); },
          poll: async () => (await i.shouldStop()) ? 'drain' : null,
        },
      );
      if (out.stopped && out.stopped !== 'timeout') return { stopped: true };
      if (out.code !== 0 || out.stopped) {
        const why = out.stopped ? `timed out after ${INSTALL_TIMEOUT_MS / 60_000} min` : out.spawnError ?? `failed (${out.signal ?? `exit ${out.code}`})`;
        return { problem: `the Rust toolchain could not be installed (a setup problem, not a code failure); \`${rustInstallCommand(i.store, need)}\` ${why}: ${tail.join('; ').slice(-500)}` };
      }
    }
    const union = (k: 'components' | 'targets') => [...new Set([...(m.have?.[k] ?? []), ...need[k]])];
    await atomicWrite(record, JSON.stringify({ ...all, [need.channel]: { components: union('components'), targets: union('targets') } }) + '\n', { mode: 0o600 });
    return null;
  } finally { await rm(lock, { force: true }); }
}

/** One install at a time in the store: verify, the integrator and jobs are separate processes. A dead or overdue holder's lock is removed. */
async function takeLock(path: string): Promise<boolean> {
  try { await writeFile(path, String(process.pid), { flag: 'wx', mode: 0o600 }); return true; } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const [pid, s] = [Number(await readFile(path, 'utf8').catch(() => '')), await stat(path).catch(() => null)];
  if (!s) return false;
  const age = Date.now() - s.mtimeMs;
  let alive = true;
  // An empty file is a lock being written.
  if (pid) try { process.kill(pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; }
  if (!alive || age > 3 * INSTALL_TIMEOUT_MS) await rm(path, { force: true });
  return false;
}
