// One read-only node_modules per lockfile, linked into the workers' worktrees (task-323.4; numbers and design:
// docs/process/findings/0004-2026-12-26.md). Without it every worktree gets about 3,100 files of its own.
//
// - Only workers use a copy. `verify` and `integration` keep their own `npm ci`, so no copy can change what they run.
// - The copies are in <project>/host/deps, outside every directory agents may write (hostSettings also denies it by name).
//   Only the unsandboxed dispatcher fills it, in the background: a claim never waits, and until the copy is there a
//   worker installs its own as before.
// - The lockfile is a candidate's file. Filling runs none of its code: `npm ci --ignore-scripts` in a directory with only
//   the lockfile (read from the commit, so never through a symlink) and a package.json made from it, and only when every
//   package is a tarball of registry.npmjs.org with a checksum. Never from git: npm runs a nested `npm install` in the
//   cloned repository, whose .npmrc can name programs to run. A changed lockfile has another hash, so another copy.
// - A worktree gets a real node_modules directory with one link per top-level entry: `node_modules/` stays ignored by git,
//   and tools can write `.vite` or `.cache` there.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, renameSync, symlinkSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { MinionsConfig } from '../config/schema.js';
import { run, type Runner } from '../core/exec.js';
import { ensureRealDir, sha256 } from '../core/fsutil.js';
import { gateGit } from './git-hardening.js';
import type { WorkspaceLayout } from './worktree.js';

/** Gives a new worktree at commit `head` its links. True: its node_modules is linked. Never throws. */
export type LinkDeps = (worktree: string, head: string, cfg: MinionsConfig) => Promise<boolean>;

/** The worker's brief when its node_modules is linked. */
export const LINKED_DEPS_NOTE = 'node_modules is ready: links to a shared read-only install of this commit\'s package-lock.json. Do not run `npm ci`. '
  + 'Install scripts did not run: when you need the output of the project\'s own (such as `prepare`), run that script with `npm run`. '
  + 'To change dependencies, delete node_modules first, then run `npm install`.';

/** Packages with an install script that work without it. Any other one: every worktree installs its own. */
const WORKS_WITHOUT_SCRIPT = new Set(['esbuild', 'fsevents']);
const PACKAGE_PATH = /^node_modules\/(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*(?:\/node_modules\/(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*)*$/;
/** As text, not parsed: npm reads some https URLs as git repositories (https://github.com/a/b). */
const REGISTRY_TARBALL = /^https:\/\/registry\.npmjs\.org\/[\w@.~\/%+-]+\.tgz$/;
/** A version range or tag, also behind an `npm:` alias; no git, URL or file spec. */
const REGISTRY_SPEC = /^(?:npm:(?:@[\w.~-]+\/)?[\w.~-]+(?:@|$))?(?!\.)[\w\s.^~<>=|*+-]*$/;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const FILL_TIMEOUT_MS = 15 * 60_000;

/** The package.json for filling a copy of this lockfile, or null when the copy could run code or would not be complete. */
export function shareablePackage(lockfile: string): Record<string, unknown> | null {
  try {
    const { '': root, ...packages } = (JSON.parse(lockfile) as { packages: Record<string, Record<string, unknown>> }).packages;
    // The specs too: `npm ci` fetches a package again when its lockfile entry does not match what asks for it.
    const specsOk = (p: Record<string, unknown>) => DEPENDENCY_FIELDS.every((f) => Object.values(p[f] ?? {}).every((s) => typeof s === 'string' && REGISTRY_SPEC.test(s)));
    const ok = Object.entries(packages).every(([path, p]) => PACKAGE_PATH.test(path) && !p.link && !p.hasShrinkwrap && specsOk(p)
      && typeof p.integrity === 'string' && typeof p.resolved === 'string' && REGISTRY_TARBALL.test(p.resolved)
      && (!p.hasInstallScript || WORKS_WITHOUT_SCRIPT.has(path.split('node_modules/').at(-1)!)));
    if (!root || !ok || !specsOk(root)) return null;
    // Only the dependencies: `workspaces` or `overrides` would bring in what was not checked.
    return Object.fromEntries([...DEPENDENCY_FIELDS, 'peerDependenciesMeta'].filter((f) => root[f]).map((f) => [f, root[f]]));
  } catch { return null; }
}

function setWritable(dir: string, on: boolean): void {
  if (on) chmodSync(dir, 0o755);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) setWritable(p, on);
    else if (e.isFile() && !on) chmodSync(p, lstatSync(p).mode & 0o555);
  }
  if (!on) chmodSync(dir, 0o555);
}

const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };

/** The copies that the links in a worktree's node_modules point to. */
function linksIn(nodeModules: string): Set<string> {
  const copies = new Set<string>();
  for (const name of list(nodeModules)) {
    try { copies.add(dirname(dirname(readlinkSync(join(nodeModules, name))))); } catch { /* not a link */ }
  }
  return copies;
}

/** The dispatcher's LinkDeps over the copies in `dir`. One process only: linking and pruning rely on being synchronous. */
export function sharedDeps(o: { dir: string; layout: WorkspaceLayout; log(line: string): void; exec?: Runner; filled?: () => void }): LinkDeps {
  const failed = new Set<string>();
  let filling = false;

  const link = (copy: string, worktree: string) => {
    const tmp = mkdtempSync(join(o.dir, '.link-'));
    for (const name of readdirSync(join(copy, 'node_modules'))) symlinkSync(join(copy, 'node_modules', name), join(tmp, name));
    // Renamed into place: never half done, and never written through something another worker put there.
    renameSync(tmp, join(worktree, 'node_modules'));
  };

  const discard = async (path: string) => {
    if (existsSync(join(path, 'node_modules'))) setWritable(join(path, 'node_modules'), true);
    await rm(path, { recursive: true, force: true });
  };

  const fill = async (copy: string, lockfile: string, pkg: Record<string, unknown>) => {
    // What a killed dispatcher left behind.
    for (const n of readdirSync(o.dir).filter((x) => /^\.(fill|link|old)-/.test(x))) await discard(join(o.dir, n));
    const staging = mkdtempSync(join(o.dir, '.fill-'));
    try {
      await writeFile(join(staging, 'package.json'), JSON.stringify(pkg));
      await writeFile(join(staging, 'package-lock.json'), lockfile);
      const npm = (args: string[]) => (o.exec ?? run)('npm', args, { cwd: staging, timeoutMs: FILL_TIMEOUT_MS, killGroup: true });
      // An older npm ignores the option. It must hold: a package npm looks up again can depend on a git repository.
      if (!/^(all|none|root)$/.test((await npm(['config', 'get', 'allow-git'])).stdout.trim())) throw new Error('this npm has no allow-git option, update npm');
      // A cache of its own: workers can write the shared one.
      await npm(['ci', '--include=dev', '--ignore-scripts', '--allow-git=none', '--no-audit', '--no-fund', '--cache', join(o.dir, '.npm-cache')]);
      mkdirSync(join(staging, 'node_modules'), { recursive: true });
      setWritable(join(staging, 'node_modules'), false);
      renameSync(staging, copy);
      o.log(`dispatch: shared node_modules ready: ${copy}`);
    } catch (e) { await discard(staging); throw e; }
    const used = new Set([o.layout.worktrees, o.layout.review].flatMap((root) => list(root).flatMap((wt) => [...linksIn(join(root, wt, 'node_modules'))])));
    const unused = readdirSync(o.dir).filter((x) => !x.startsWith('.') && join(o.dir, x) !== copy && !used.has(join(o.dir, x)));
    // All out of the way before the first await: a claim in between must not link to one of them.
    for (const n of unused) renameSync(join(o.dir, n), join(o.dir, `.old-${n}`));
    for (const n of unused) await discard(join(o.dir, `.old-${n}`));
  };

  return async (worktree, head, cfg) => {
    try {
      // `npm ci` is what the owner chose for this project; without the sandbox a worker could write the copy.
      if (!cfg.verification.setupCommands?.includes('npm ci') || cfg.coordinator?.sandbox === false) return false;
      const lock = await gateGit(worktree, ['show', `${head}:package-lock.json`], true);
      const copy = join(o.dir, sha256(`${process.platform} ${process.arch}\n${lock.stdout}`));
      const own = join(worktree, 'node_modules');
      // A reused worktree keeps what it has, also when its lockfile changed since: then `npm ci` replaces the links.
      if (lstatSync(own, { throwIfNoEntry: false })) return linksIn(own).has(copy);
      const pkg = lock.code === 0 ? shareablePackage(lock.stdout) : null;
      if (!pkg || (await gateGit(worktree, ['check-ignore', '-q', 'node_modules/'], true)).code !== 0) return false;
      await ensureRealDir(o.dir, 0o700);
      if (existsSync(copy)) { link(copy, worktree); return true; }
      if (!filling && !failed.has(copy)) {
        filling = true;
        void fill(copy, lock.stdout, pkg).catch((e: unknown) => {
          failed.add(copy);
          o.log(`dispatch: no shared node_modules, worktrees install their own: ${(e as Error).message.slice(0, 300)}`);
        }).finally(() => { filling = false; o.filled?.(); });
      }
      return false;
    } catch (e) {
      o.log(`dispatch: node_modules of ${worktree} not linked: ${(e as Error).message.slice(0, 300)}`);
      return false;
    }
  };
}
