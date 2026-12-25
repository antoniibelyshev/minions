// A temp runtime state for the CLI tests of one file: state dir, config.json in it, and the MINIONS_* variables that
// point the commands there, put back after the file.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import { defaults } from './helpers.js';

/** Call at the top level of a test file, before its own beforeAll. MINIONS_ROLE is unset: the caller is no worker. */
export function cliState(config: unknown = defaults()): { root: string; state: string; config: string } {
  const root = mkdtempSync(join(tmpdir(), 'minions-cli-state-'));
  const state = join(root, 'state');
  const file = join(state, 'config.json');
  mkdirSync(state);
  writeFileSync(file, JSON.stringify(config));
  const set: Record<string, string | undefined> = {
    MINIONS_RUNTIME: 'host', MINIONS_STATE_DIR: state, MINIONS_CONFIG: file, MINIONS_WORKSPACE: join(root, 'workspace'), MINIONS_ROLE: undefined,
  };
  const apply = (vars: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  };
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => { for (const k of Object.keys(set)) saved[k] = process.env[k]; apply(set); });
  afterAll(() => { apply(saved); rmSync(root, { recursive: true, force: true }); });
  return { root, state, config: file };
}
