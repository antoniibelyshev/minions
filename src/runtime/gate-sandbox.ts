// The Seatbelt profile of the verification gate (docs/design/minions-server.md, S3
// "Sandbox"). The commands run agent-written code from a worktree of the owner's repository, so they may write only
// their worktree and run directory, never the shared git directory, and read neither the owner's working trees nor
// what worker Bash is denied. Fail closed: a gate without a working profile runs nothing. The network stays open
// (Seatbelt cannot filter by host name).
import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { run } from '../core/exec.js';
import { hostHardeningFromEnv, hostSettings, type HostHardening } from './coordinator.js';
import { gateGit } from './git-hardening.js';
import { npmStoreDir } from './npm-cache.js';
import { rustStoreDir } from './rust-toolchain.js';
import { parseWorktreeList } from './worktree.js';

export interface GateDirs {
  /** The owner's repository or a worktree of it. */
  repo: string;
  /** The gate's worktree. */
  dir: string;
  runDir: string;
}
/** The argv prefix that puts a command under the profile, or why there is none. `nested`: this process is sandboxed itself, and Seatbelt cannot nest. */
export type Gate = (d: GateDirs) => Promise<{ argv: string[] } | { problem: string; nested?: boolean }>;

/** What the gate empties before each run; the rest of the run directory belongs to minions. */
export const GATE_RUN_DIRS = ['home', 'minions-home', 'tmp'];

/** The path as the kernel sees it: links and letter case resolved, also when its last parts do not exist. */
function real(p: string): string {
  try { return realpathSync.native(p); } catch { return dirname(p) === p ? p : join(real(dirname(p)), basename(p)); }
}
const under = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);

/** In a profile the last matching rule wins. */
export function gateProfile(h: HostHardening, d: GateDirs, gitDir: string, ownerTrees: string[]): string {
  const paths = (kind: string, ps: string[]) => [...new Set(ps.map(real))].map((p) => `(${kind} ${JSON.stringify(p)})`).join(' ');
  const { denyRead } = (hostSettings(h).sandbox as { filesystem: { denyRead: string[] } }).filesystem;
  const own = [d.dir, ...GATE_RUN_DIRS.map((s) => join(d.runDir, s))];
  const stores = [rustStoreDir(h.projectDir), npmStoreDir(h.projectDir)];
  const readable = [...(h.readable ?? []), ...stores, gitDir, ...own];
  const parents = new Set<string>();
  for (const p of readable.map(real)) for (let up = dirname(p); up !== dirname(up); up = dirname(up)) parents.add(up);
  return [
    '(version 1)', '(allow default)',
    // Other programs would do the work outside the profile: apps, launchd jobs, and servers such as tmux, docker and
    // ssh-agent. macOS 15 leaves job-creation out of `allow default` already; the deny does not rely on that.
    '(deny appleevent-send)', '(deny lsopen)', '(deny job-creation)', '(deny network-outbound (remote unix-socket))',
    `(allow network-outbound (literal "/private/var/run/mDNSResponder") ${paths('subpath', own)})`,
    '(deny file-write*)',
    `(allow file-write* (regex #"^/dev/(null|zero|tty.*|ptmx|fd/.*|stdout|stderr|dtracehelper)$") ${paths('subpath', own)})`,
    // minions runs git in the gate's worktree afterwards, so its .git file must stay the one git wrote.
    // What a gate could write to the shared stores would reach the next candidate's run.
    `(deny file-write* ${paths('subpath', [gitDir, join(d.dir, '.git'), ...stores])})`,
    `(deny file-write-unlink ${paths('literal', [d.dir])})`,
    `(deny file-read* ${paths('subpath', denyRead.map((p) => p.replace(/^~(?=\/)/, h.home)))})`,
    `(allow file-read* ${paths('subpath', readable)})`,
    // After the tool directories: a tool may be linked from the owner's repository.
    `(deny file-read* ${paths('subpath', ownerTrees)})`,
    `(allow file-read* ${paths('subpath', [gitDir, ...own])})`,
    `(allow file-read-metadata ${paths('literal', [...parents])})`,
  ].join('\n');
}

/** The production gate: builds the profile and applies it once to `true`. */
export const seatbeltGate = (o: { hardening?: () => HostHardening; exec?: typeof run } = {}): Gate => async (d) => {
  try {
    const h = (o.hardening ?? hostHardeningFromEnv)();
    const gitDir = (await gateGit(d.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim();
    // git lists the main working tree as the parent of `.git`; with a separate git directory it is unknown.
    if (basename(gitDir) !== '.git') return { problem: `the working tree of ${gitDir} is unknown (a separate git directory)` };
    const trees = parseWorktreeList((await gateGit(d.repo, ['worktree', 'list', '--porcelain'])).stdout).map((w) => w.path).filter((p) => !under(real(p), real(h.workspace)));
    const argv = ['/usr/bin/sandbox-exec', '-p', gateProfile(h, d, gitDir, trees)];
    const r = await (o.exec ?? run)(argv[0]!, [...argv.slice(1), '/usr/bin/true'], { allowFailure: true, timeoutMs: 15_000 });
    return r.code === 0 ? { argv } : { problem: r.stderr.trim().slice(-300) || `sandbox-exec exited with ${r.code}`, nested: !!process.env.SANDBOX_RUNTIME };
  } catch (e) { return { problem: String((e as Error)?.message ?? e).slice(0, 300) }; }
};

/**
 * The argv prefix of a job's command, which runs outside the gate profile: it may do what it did, except write the
 * shared stores.
 */
export const storeGuard = (...stores: string[]): string[] =>
  ['/usr/bin/sandbox-exec', '-p', `(version 1)\n(allow default)\n(deny job-creation)\n(deny file-write* ${stores.map((s) => `(subpath ${JSON.stringify(real(s))})`).join(' ')})`];

export const gateRefusal = (problem: string): string => `the sandbox profile of the verification commands cannot be applied: ${problem}`;
