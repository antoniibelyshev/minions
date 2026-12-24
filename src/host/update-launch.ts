// Starts the owner's `/update` (docs/design/autonomy.md Decision 30): the gateway calls launchUpdate(), which runs
// `minions settings requests run-update <projectId>` as a detached host process (update-pass.ts runOwnerUpdate). The
// upgrade stops the gateway and its tmux server; the updater leads its own session and survives that.
//
// - Environment: the gateway has the project's runtime environment. The updater gets a host CLI environment from an
//   allowlist: no MINIONS_* runtime variables, no tool caches or TMPDIR inside the agent-writable state, and no PATH
//   entry under the minions home (the shims).
// - A CLI that an interrupted update left broken cannot run the updater. Then it runs from the kept previous CLI
//   (unpacked next to update.json) and rolls back.
import { spawn as nodeSpawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { run, type Runner } from '../core/exec.js';
import { hostRoot, packageRoot } from '../core/paths.js';
import type { DetachedSpawn } from '../runtime/coordinator.js';
import { isInside, passEnv, realPathOf } from './runtime.js';
import { recordedUpdate, runningText, takeUpdateLock } from './update-pass.js';

export const updateLog = () => join(hostRoot(), 'service', 'update.log');

/** The host CLI environment for the updater, from the gateway's runtime environment. */
export function updaterEnv(base: NodeJS.ProcessEnv = process.env, nodeDir: string = dirname(process.execPath)): NodeJS.ProcessEnv {
  const root = hostRoot(base);
  const ours = (p: string) => isInside(p, root) || isInside(realPathOf(p), realPathOf(root));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (passEnv(k) && v !== undefined) env[k] = v;
  if (env.TMPDIR && ours(env.TMPDIR)) delete env.TMPDIR;
  const path = (base.PATH ?? '').split(delimiter).filter((d) => d && isAbsolute(d) && !ours(d));
  if (!path.includes(nodeDir)) path.unshift(nodeDir);
  env.PATH = path.join(delimiter);
  // Only a home that is not the default: the shim always sets the variable, the owner's shell usually does not.
  if (hostRoot(env) !== root) env.MINIONS_HOME = root;
  return env;
}

export interface LaunchDeps { env?: NodeJS.ProcessEnv; runner?: Runner; spawn?: DetachedSpawn; cli?: () => string }

/** Starts the updater for the chat of `projectId`, or says what the running update does. Returns the one-line reply. */
export async function launchUpdate(projectId: string, o: LaunchDeps = {}): Promise<string> {
  const release = takeUpdateLock();
  if (!release) return runningText();
  release();
  const interrupted = await recordedUpdate();
  const env = updaterEnv(o.env);
  const cwd = hostRoot();
  const runner = o.runner ?? run;
  let cli = '';
  try { cli = (o.cli ?? (() => join(packageRoot(), 'dist', 'cli.js')))(); } catch { /* the package is gone */ }
  if (!cli || (await runner(process.execPath, [cli, '--version'], { cwd, env, allowFailure: true, timeoutMs: 60_000 })).code !== 0) {
    const backup = interrupted?.backup;
    if (!backup || !existsSync(backup)) throw new MinionsError('PRECONDITION', 'the installed CLI does not start and no backup is recorded; reinstall it by hand');
    const dir = join(cwd, 'service', 'recovery');
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await runner('tar', ['-xzf', backup, '-C', dir], { cwd, env, timeoutMs: 60_000 });
    cli = join(dir, 'package', 'dist', 'cli.js');
  }
  const fd = openSync(updateLog(), 'a', 0o600);
  try {
    const spawn: DetachedSpawn = o.spawn ?? ((c, a, x) => nodeSpawn(c, a, x));
    const child = spawn(process.execPath, [cli, 'settings', 'requests', 'run-update', projectId], { cwd, detached: true, stdio: ['ignore', fd, fd], env });
    child.on('error', () => { /* reported below: no pid */ });
    if (!child.pid) throw new MinionsError('INTERNAL', 'its process could not be started');
    child.unref();
  } finally { closeSync(fd); }
  return interrupted ? `Continuing the update that was interrupted while ${interrupted.text}. One report follows here.`
    : 'Update started: pull, build, then upgrade every project. The teams restart meanwhile; one report follows here.';
}
