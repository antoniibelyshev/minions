// CLI wiring of process experiments: `minions control set --experiment ...` and `control experiments` through the real
// commander program and the runtime DB (experiments.test.ts covers the rules). Nothing here spawns a process.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { MinionsError } from '../../src/core/errors.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { defaults } from '../helpers.js';
import { runRegistered } from '../run-cli.js';
import { tmp } from './fixtures.js';

vi.mock('../../src/backlog/factory.js', async (orig) => ({
  ...(await orig<object>()),
  openBacklog: () => ({ getTask: async (id: string) => { if (id !== 'task-7') throw new MinionsError('NOT_FOUND', `no ${id}`); return { id }; } }),
}));

let register: (p: Command) => void;
beforeAll(async () => {
  const root = tmp();
  mkdirSync(join(root, 'state'), { recursive: true });
  writeFileSync(join(root, 'config.json'), JSON.stringify(defaults('independent')));
  vi.stubEnv('MINIONS_RUNTIME', 'host');
  vi.stubEnv('MINIONS_STATE_DIR', join(root, 'state'));
  vi.stubEnv('MINIONS_CONFIG', join(root, 'config.json'));
  vi.stubEnv('MINIONS_WORKSPACE', join(root, 'workspace'));
  register = (await import('../../src/runtime/commands.js')).register;
});
afterAll(() => { vi.unstubAllEnvs(); });

const run = async (...args: string[]) => (await runRegistered(register, ['--json', ...args])).out;

it('starts an experiment from the flags, lists it, and ends it with --end-experiment', async () => {
  const db = new RuntimeDb(runtimePaths().db);
  try {
    db.exec(`INSERT INTO task_outcomes (task_id, outcome, recorded_at, ended_at, wall_ms, tokens, attempts, repair_cycles, holds, questions, integration_retries)
      VALUES ('task-1', 'landed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1, 500, 1, 0, 0, 0, 0)`);
    const set = (task: string) => run('control', 'set', 'roles.reviewer.model', 'sonnet', '--reason', 'H1', '--experiment', 'h1', '--landed', '10', '--metric', 'median_tokens',
      '--threshold', 'median_tokens <= 0.8*baseline', '--baseline-landed', '1', '--project-note', 'first', '--task', task);
    expect(await set('task-8')).toContain('NOT_FOUND');
    expect(JSON.parse(await set('task-7')).data).toMatchObject({ revision: 1, experiment: { id: 'h1', result: 'running' } });
    // roles.* is host-owned, but an experiment sends the owner nothing.
    expect(db.all('SELECT * FROM outbox')).toEqual([]);
    expect(await run('control', 'set', 'roles.reviewer.model', 'opus', '--reason', 'x')).toContain('CONFLICT');
    await run('control', 'unset', 'roles.reviewer.model', '--reason', 'x', '--end-experiment', 'h1');
    expect(JSON.parse(await run('control', 'experiments')).data).toEqual([expect.objectContaining({
      id: 'h1', taskId: 'task-7', result: 'aborted', n: 10, baselineLanded: 1, note: 'first', reason: 'H1', baseline: expect.objectContaining({ median_tokens: 500 }),
    })]);
  } finally { db.close(); }
});
