// Runs the CLI in-process for a test: output captured, process.exit trapped, the process's own state put back.
import { Command } from 'commander';

export interface CliRun { out: string; code: number; error?: unknown }

/** `code` is what the process would exit with; `error` is what the command threw (or the trapped exit). */
export async function runProgram(program: Command, args: string[]): Promise<CliRun> {
  let out = '';
  const sink = ((s: string | Uint8Array) => { out += String(s); return true; }) as typeof process.stdout.write;
  const capture = (cmd: Command) => { cmd.exitOverride().configureOutput({ writeOut: sink, writeErr: sink }); cmd.commands.forEach(capture); };
  capture(program);
  const { exit, exitCode } = process, { write } = process.stdout, { write: writeErr } = process.stderr;
  process.stdout.write = sink;
  process.stderr.write = sink;
  process.exit = ((c?: number) => { throw Object.assign(new Error('exit'), { exitCode: c ?? 0 }); }) as typeof process.exit;
  process.exitCode = undefined;
  try {
    await program.parseAsync(['node', 'minions', ...args]);
    return { out, code: Number(process.exitCode ?? 0) };
  } catch (error) {
    return { out, code: (error as { exitCode?: number }).exitCode ?? 1, error };
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
    process.exit = exit;
    process.exitCode = exitCode;
  }
}

/** The runtime commands `register` adds, on a bare program; an error that is not an exit is thrown. */
export async function runRegistered(register: (p: Command) => void, args: string[]): Promise<CliRun> {
  const program = new Command().option('--json');
  register(program);
  const r = await runProgram(program, args);
  if (r.error !== undefined && (r.error as { exitCode?: number }).exitCode === undefined) throw r.error;
  return r;
}

/** runRegistered with --json: the envelope it prints last. */
export async function runJson(register: (p: Command) => void, args: string[]): Promise<{ ok: boolean; data?: any; error?: { code: string; message: string; hint?: string; details?: any } }> {
  return JSON.parse((await runRegistered(register, [...args, '--json'])).out.trim().split('\n').pop()!);
}
