// What the host service's passes read from a project's runtime: each command runs at most once per project and tick
// (runProjectPasses), and every pass parses the same answer.
//
// A project asleep on the minions server is not asked again while its runtime DB is unchanged: the passes get the last
// answer. It is still asked once (after a service start, or when it fell asleep) and after every change of the DB, since
// a request may be open there, and `update` in General may record one in it.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { RunResult } from '../core/exec.js';
import { hostRuntimePaths } from '../core/paths.js';
import type { StatusReport } from '../runtime/commands.js';
import type { PublisherProject } from './publisher.js';
import { parseEnvelope } from './transfer.js';

const COMMANDS = { requests: ['minions', 'settings', 'requests', '--json'], status: ['minions', 'status', '--json'] };
type Read = keyof typeof COMMANDS;
type Exec = (args: string[]) => Promise<RunResult>;
export interface TickReads { read(p: PublisherProject, what: Read, exec: Exec): Promise<RunResult> }

/** Runs the command, or takes this tick's answer. Without `reads` (a tap, a terminal command) it always runs. */
export const readRuntime = (reads: TickReads | null | undefined, p: PublisherProject, what: Read, exec: Exec): Promise<RunResult> =>
  reads ? reads.read(p, what, exec) : exec([...COMMANDS[what]]);

const asleep = (p: PublisherProject) => !p.autostart && !p.sleeping && (p.topicId !== undefined || !!p.project?.layout);

/** Identity, size and mtime of the DB and of a WAL with content (reading leaves an empty one); null: no DB. */
function dbState(db: string): string | null {
  const file = (path: string) => {
    const s = statSync(path, { bigint: true, throwIfNoEntry: false });
    return s?.size ? `${s.ino}:${s.size}:${s.mtimeNs}` : '';
  };
  try { return file(db) && `${file(db)} ${file(`${db}-wal`)}` || null; } catch { return null; }
}

/** Whether the answer holds until the DB changes. A waiting approval also depends on the backlog files, so it is read again. */
function lasting(what: Read, r: RunResult): boolean {
  try {
    const d = parseEnvelope<Partial<StatusReport>>(r, what);
    return what === 'requests' || (!d.backlogError && !d.integration?.awaitingApproval?.length);
  } catch { return false; }
}

/** The last answers of sleeping projects, by DB path and command. */
const kept = new Map<string, { state: string; result: RunResult }>();

/** The reads of one tick. */
export function tickReads(): TickReads {
  const done = new Map<string, Promise<RunResult>>();
  const load = async (p: PublisherProject, what: Read, exec: Exec): Promise<RunResult> => {
    const db = join(hostRuntimePaths(p.projectId).state, 'minions.db');
    const key = `${db} ${what}`;
    const state = asleep(p) ? dbState(db) : null; // before the read: a change during it is read next tick
    const last = kept.get(key);
    if (state && last?.state === state) return last.result;
    kept.delete(key);
    const result = await exec([...COMMANDS[what]]);
    if (state && lasting(what, result)) kept.set(key, { state, result });
    return result;
  };
  return {
    read(p, what, exec) {
      const key = `${p.projectId} ${what}`;
      let r = done.get(key);
      if (!r) done.set(key, r = load(p, what, exec));
      return r;
    },
  };
}
