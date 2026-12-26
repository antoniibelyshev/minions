// The project's shared npm download cache (docs/design/minions-server.md, "The shared npm cache"). A setup command
// `npm ci` of the gate reads it instead of filling a cache in the fresh HOME. fillNpmCache is its only writer: it runs
// `npm cache add` outside the checkout, which runs no package script, and takes nothing from the candidate but registry
// URLs. The shared cache only saves work: whatever is missing or fails, the run uses its own cache in HOME.
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readPlain } from './rust-toolchain.js';
import { supervise } from './runner/supervise.js';

/** Outside the workspace and the state directory, which workers may write. */
export const npmStoreDir = (projectDir: string): string => join(projectDir, 'host', 'npm');

/**
 * Only this command reads the store. npm writes whatever it does not find, and on a read-only cache that ends the
 * command, so `npx`, `npm install` and an install in another directory keep the cache in HOME.
 */
export const usesNpmStore = (cmd: string): boolean => /^npm ci( --[a-z-]+)*$/.test(cmd.trim());

const LOCKFILE_MAX = 32 * 1024 * 1024;
const TARBALL = /^https:\/\/registry\.npmjs\.org\/(@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+\/-\/[A-Za-z0-9._~+-]+\.tgz$/;
const SHA512 = /^sha512-([A-Za-z0-9+/]{86}==)$/;

interface Tarball { url: string; /** Where npm's cache (cacache) keeps the content; npm checks its hash on every read. */ file: string }
interface LockEntry { resolved?: string; integrity?: string; link?: boolean; inBundle?: boolean; os?: string[]; cpu?: string[] }

const fits = (list: string[] | undefined, own: string) => !list?.length || list.includes(own) || (list.every((x) => x.startsWith('!')) && !list.includes(`!${own}`));

/** The tarballs `npm ci` reads in `dir` on this machine; null when the store cannot hold them all (no lockfile, git or another registry). */
export async function lockedTarballs(dir: string): Promise<Tarball[] | null> {
  const text = await readPlain(join(dir, 'npm-shrinkwrap.json'), LOCKFILE_MAX) ?? await readPlain(join(dir, 'package-lock.json'), LOCKFILE_MAX);
  if (text === null) return null;
  try {
    const out = new Map<string, Tarball>();
    for (const [path, p] of Object.entries((JSON.parse(text) as { packages: Record<string, LockEntry> }).packages)) {
      // The other keys are the project itself and its workspaces.
      if (!/(^|\/)node_modules\//.test(path) || p.link || p.inBundle || !fits(p.os, process.platform) || !fits(p.cpu, process.arch)) continue;
      const hash = SHA512.exec(p.integrity ?? '')?.[1];
      if (!hash || !TARBALL.test(p.resolved ?? '')) return null;
      const hex = Buffer.from(hash, 'base64').toString('hex');
      out.set(hex, { url: p.resolved!, file: join('_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4)) });
    }
    return [...out.values()];
  } catch { return null; }
}

const FILL_TIMEOUT_MS = 10 * 60_000;
/** URLs per call, far below the limit of an argument list. */
const BATCH = 200;

export interface NpmFill {
  store: string;
  /** The checkout whose lockfile is read. */
  dir: string;
  env: NodeJS.ProcessEnv;
  timing?: { pollMs?: number; killGraceMs?: number };
  shouldStop: () => boolean | Promise<boolean>;
  onSpawn?: (pid: number) => void | Promise<void>;
  onLine: (line: string) => void;
  supervise?: typeof supervise;
}

/** Downloads what the lockfile names and the store lacks. `ready`: the store holds all of it. npm's cache allows several writers at once. */
export async function fillNpmCache(i: NpmFill): Promise<'ready' | 'unavailable' | 'stopped'> {
  const all = await lockedTarballs(i.dir);
  if (!all?.length) return 'unavailable';
  const missing = () => all.filter((t) => !existsSync(join(i.store, t.file)));
  const todo = missing();
  if (todo.length) await mkdir(i.store, { recursive: true, mode: 0o700 });
  for (let at = 0; at < todo.length; at += BATCH) {
    const urls = todo.slice(at, at + BATCH).map((t) => t.url);
    i.onLine(`$ npm cache add (${urls.length} packages for the shared npm cache)`);
    const out = await (i.supervise ?? supervise)(
      { argv: ['sh', '-c', 'exec 2>&1; exec "$@"', 'sh', 'npm', 'cache', 'add', '--cache', i.store, '--logs-max=0', '--no-update-notifier', ...urls], cwd: i.store, env: { PATH: i.env.PATH ?? '', HOME: i.store }, stdin: null },
      { timeoutMs: FILL_TIMEOUT_MS, pollMs: i.timing?.pollMs ?? 2_000, killGraceMs: i.timing?.killGraceMs ?? 15_000, interruptGraceMs: 0, drainGraceMs: 0 },
      { onSpawn: async (pid) => { await i.onSpawn?.(pid); }, onLine: i.onLine, poll: async () => (await i.shouldStop()) ? 'drain' : null },
    );
    if (out.stopped && out.stopped !== 'timeout') return 'stopped';
    if (out.code !== 0 || out.stopped) break;
  }
  return missing().length ? 'unavailable' : 'ready';
}
