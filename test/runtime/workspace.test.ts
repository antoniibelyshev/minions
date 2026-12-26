import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setupState } from '../../src/runtime/workspace.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { tmp } from './fixtures.js';

describe('workspace setup', () => {
  it('setup creates the state layout idempotently', async () => {
    const paths = runtimePaths({ MINIONS_STATE_DIR: join(tmp(), 'state') });
    const calls: string[] = [];
    const write = async (r: string) => { calls.push(r); return { path: join(r, 'backlog', 'config.yml'), changed: calls.length === 1 }; };
    const a = await setupState(paths, write);
    const b = await setupState(paths, write);
    for (const d of [paths.backlog, paths.notes, paths.import, paths.exports]) expect(existsSync(d)).toBe(true);
    expect(existsSync(paths.db)).toBe(true);
    expect(a.backlogConfig.changed).toBe(true);
    expect(b.backlogConfig.changed).toBe(false);
    expect(calls).toEqual([paths.backlog, paths.backlog]);
  });
});
