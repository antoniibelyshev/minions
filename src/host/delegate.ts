// Runs `minions <args>` in the project's host runtime for the repo at cwd and returns the exit code: through the host
// runtime's `minions` shim (same code, MINIONS_RUNTIME=host and the host paths). A Docker project is refused.
import { MinionsError } from '../core/errors.js';
import { loadEffectiveConfig, loadHostProject } from './project.js';
import { projectForPath } from './registry.js';
import { HostRuntime, prepareHostRuntime } from './runtime.js';

export async function delegateToRuntime(args: string[], opts: { json: boolean; cwd?: string; tty?: boolean }): Promise<number> {
  const { projectId } = await projectForPath(opts.cwd ?? process.cwd());
  const argv = ['minions', ...args];
  if (opts.json && !argv.includes('--json')) argv.push('--json');
  const project = await loadHostProject(projectId);
  const host = new HostRuntime(project);
  if (!(await host.prepared())) {
    throw new MinionsError('PRECONDITION', 'The host runtime has not been started for this project.', 'Run `minions start` (or `minions start --no-attach`) first.');
  }
  await prepareHostRuntime(project); // refresh the shim (package may have moved)
  return host.execInherit(argv);
}

/**
 * `minions status` reads the running team's config snapshot (written at start), so it would report ok:true for a
 * project config that `minions doctor` and `minions settings` refuse (an unknown key, a bad value). Returns the
 * strict loader's INVALID_CONFIG message as a warning for the repo at cwd, else null (no project, or other errors:
 * the delegated command reports those itself).
 */
export async function invalidConfigWarning(cwd = process.cwd()): Promise<string | null> {
  try {
    await loadEffectiveConfig(await loadHostProject((await projectForPath(cwd)).projectId));
    return null;
  } catch (e) {
    if (!(e instanceof MinionsError) || e.code !== 'INVALID_CONFIG') return null;
    return `warning: ${e.message}\nThe running team still uses the configuration of its last start; fix the listed fields (\`minions doctor\` checks them).`;
  }
}
