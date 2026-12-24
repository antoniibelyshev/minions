// Vitest setupFiles for the unit tier only (task-249): drops the `flush: true` (fsync) of fs/promises writeFile, which
// atomicWrite uses for every config, plugin and state file. A flush only matters after a power loss, which no test
// simulates, but each one waits for the disk (macOS F_FULLFSYNC: milliseconds, far more on a busy machine) and was
// most of the unit tier's time. The integration tier keeps the real flush.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const writeFile = fs.promises.writeFile;
fs.promises.writeFile = ((file, data, opts) =>
  writeFile(file, data, opts && typeof opts === 'object' ? { ...opts, flush: false } : opts)) as typeof writeFile;
syncBuiltinESMExports();
