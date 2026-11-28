import type { Command } from 'commander';
import { MinionsError } from './errors.js';
import { handleError } from './output.js';

/**
 * - `host`: the trusted host CLI (MINIONS_RUNTIME unset).
 * - `host-runtime`: the agent runtime on the host (MINIONS_RUNTIME=host, set only by the host CLI for the
 *   processes it launches: coordinator, hooks, helpers).
 */
export type RuntimeMode = 'host' | 'host-runtime';
/** `runtime` = the agent runtime (host-runtime). */
export type RequiredMode = 'host' | 'runtime';

export const runtimeMode = (env: NodeJS.ProcessEnv = process.env): RuntimeMode =>
  env.MINIONS_RUNTIME === 'host' ? 'host-runtime' : 'host';


export function requireMode(mode: RequiredMode): void {
  const actual = runtimeMode();
  if (mode === 'runtime' ? actual === 'host-runtime' : actual === mode) return;
  if (mode === 'host') {
    throw new MinionsError('INCOMPATIBLE_RUNTIME', `This command runs only in the host CLI (current: ${actual}).`,
      'Run it from your own terminal; agent processes of the host runtime cannot run host-control commands.');
  }
  throw new MinionsError('INCOMPATIBLE_RUNTIME', `This command runs only in the agent runtime (current: ${actual}).`,
    'It is used by the coordinator inside the host runtime launched by `minions start`.');
}

/** Global flags of the command (incl. root --json). */
export function globalOpts(cmd: Command): { json: boolean; dryRun: boolean } {
  const o = cmd.optsWithGlobals() as { json?: boolean; dryRun?: boolean };
  return { json: !!o.json, dryRun: !!o.dryRun };
}

export const wantsJson = (argv: string[] = process.argv) => argv.includes('--json');

/**
 * Wraps a commander action: errors are emitted respecting --json and exit with the mapped code.
 * The handler receives commander's args unchanged (…positionals, options, command).
 */
export function action<A extends unknown[]>(fn: (...args: A) => unknown | Promise<unknown>): (...args: A) => Promise<void> {
  return async (...args: A) => {
    const cmd = args[args.length - 1] as Command | undefined;
    try {
      await fn(...args);
    } catch (err) {
      const json = cmd && typeof cmd.optsWithGlobals === 'function' ? globalOpts(cmd).json : wantsJson();
      handleError(err, { json });
    }
  };
}
