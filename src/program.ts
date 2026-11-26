import { Command, CommanderError } from 'commander';
import { VERSION } from './core/version.js';
import { MinionsError } from './core/errors.js';
import { register as registerHost } from './host/commands.js';
import { register as registerRuntime } from './runtime/commands.js';
import { register as registerBacklog } from './backlog/commands.js';
import { applySurface } from './surface.js';

/** Builds the root program with every command registered and the user-facing surface applied. */
export function buildProgram(): Command {
  const program = new Command('minions')
    .description('Run a containerized Claude Code agent team on your project')
    .version(VERSION, '-v, --version')
    .option('--json', 'machine-readable output: {"ok":true,"data":...} or {"ok":false,"error":...}')
    .showHelpAfterError();
  registerHost(program);
  registerRuntime(program);
  registerBacklog(program);
  applySurface(program);
  return program;
}

/**
 * For --json: commander's own errors (unknown command or option, missing argument or required option)
 * are thrown instead of printed as usage text, so the caller reports them as an `ok:false` envelope
 * (see fromCommanderError). Help and version output (stdout) are unchanged.
 */
export function throwCommanderErrors(program: Command): void {
  const apply = (cmd: Command) => {
    cmd.exitOverride().showHelpAfterError(false).configureOutput({ outputError: () => {}, writeErr: () => {} });
    cmd.commands.forEach(apply);
  };
  apply(program);
}

/** Maps a CommanderError (thrown after throwCommanderErrors) to a MinionsError; other errors pass through. */
export function fromCommanderError(err: unknown): unknown {
  if (!(err instanceof CommanderError)) return err;
  const hint = 'Run `minions help <command>` for usage, `minions help --all` to list every command.';
  if (err.code === 'commander.help') return new MinionsError('PRECONDITION', 'A subcommand is required.', hint);
  const message = err.message.replace(/^error: /, '').replace(/\s*\n\s*/g, ' ').trim();
  return new MinionsError(err.code === 'commander.unknownCommand' ? 'NOT_FOUND' : 'PRECONDITION', message, hint);
}
