import { CommanderError } from 'commander';
import { wantsJson } from './core/cli-helpers.js';
import { handleError } from './core/output.js';
import { buildProgram, fromCommanderError, throwCommanderErrors } from './program.js';

const json = wantsJson();
const program = buildProgram();
if (json) throwCommanderErrors(program);
program.parseAsync(process.argv).catch((err) => {
  if (err instanceof CommanderError && err.exitCode === 0) process.exit(0);
  handleError(fromCommanderError(err), { json });
});
