// Claude Code `--permission-mode` choices, read from `claude --help`: the coordinator
// (src/runtime/coordinator.ts) checks that auto is offered before it launches in it.
import { run, type RunOptions, type RunResult } from '../core/exec.js';

type HelpRunner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

/**
 * `--permission-mode` choices listed by `claude --help` (commander's `(choices: "a", "b")`), or null
 * when the flag or its choices are not listed. Never guesses: a mode counts only when listed.
 */
export function parsePermissionModes(help: string): string[] | null {
  const at = help.indexOf('--permission-mode');
  if (at < 0) return null;
  const rest = help.slice(at + '--permission-mode'.length);
  const next = rest.search(/\n\s*-{1,2}[A-Za-z]/);
  const m = /\(choices:\s*([^)]*)\)/.exec(next < 0 ? rest : rest.slice(0, next));
  if (!m) return null;
  const modes = [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
  return modes.length ? modes : null;
}

/** Reads the installed Claude Code's `--permission-mode` choices; null when `claude --help` fails or lists none. */
export async function claudePermissionModes(runner: HelpRunner = run): Promise<string[] | null> {
  const help = await runner('claude', ['--help'], { allowFailure: true, timeoutMs: 30_000 }).catch(() => null);
  if (!help || help.code !== 0) return null;
  return parsePermissionModes(help.stdout + help.stderr);
}

