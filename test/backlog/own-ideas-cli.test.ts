// task-130: no auto-promotion caps. The coordinator's own ideas (agent-hypothesis) go to ready through
// `minions backlog update|create` with no owner message on record (runtime mode, temp state, an in-memory backlog
// in place of Backlog.md).
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RuntimeDb } from '../../src/runtime/db.js';
import { defaults } from '../helpers.js';
import { cliState, runCli as cli } from './harness.js';

// The CLI runs in-process against an in-memory backlog (no Backlog.md subprocess); see harness.ts.
vi.mock('../../src/backlog/factory.js', async (orig) => (await import('./harness.js')).mockFactory(await orig()));

const state = cliState({ ...defaults(), communication: { ...defaults().communication, channel: 'telegram' } });

const create = async (key: string, extra: string[] = []) => {
  const r = await cli(['backlog', 'create', '--title', `Idea ${key}`, '--provenance', 'agent-hypothesis', '--key', key, ...extra]);
  expect(r.code, r.out).toBe(0);
  return (r.body.data as { task: { id: string } }).task.id;
};
const show = async (id: string) => (await cli(['backlog', 'show', id])).body.data as { status: string; version: string };
const toReady = async (id: string, extra: string[] = []) => cli(['backlog', 'update', id, '--expected-version', (await show(id)).version, '--status', 'ready', ...extra]);

describe('backlog update|create on agent ideas: no caps', () => {
  it('moves more ideas to ready than any old cap allowed, and to changes-requested', async () => {
    const ids: string[] = [];
    for (const k of ['idea-a', 'idea-b', 'idea-c', 'idea-d', 'idea-e']) ids.push(await create(k));
    for (const id of ids.slice(0, 4)) {
      const r = await toReady(id);
      expect(r.code, r.out).toBe(0);
      expect((await show(id)).status).toBe('ready');
    }
    const cr = await cli(['backlog', 'update', ids[4]!, '--expected-version', (await show(ids[4]!)).version, '--status', 'changes-requested']);
    expect(cr.code, cr.out).toBe(0);
    expect((await show(ids[4]!)).status).toBe('changes-requested');
    const db = new RuntimeDb(join(state.dir, 'minions.db'));
    try { expect(db.all('SELECT kind FROM events WHERE kind LIKE ?', 'auto-promote%')).toEqual([]); } finally { db.close(); }
  });

  it('creates an agent idea directly as ready', async () => {
    const r = await cli(['backlog', 'create', '--title', 'Direct', '--provenance', 'agent-hypothesis', '--status', 'ready', '--key', 'idea-direct']);
    expect(r.code, r.out).toBe(0);
    expect((await show((r.body.data as { task: { id: string } }).task.id)).status).toBe('ready');
  });

  it('--owner-approved is still accepted, as a no-op', async () => {
    const id = await create('idea-owner');
    const r = await toReady(id, ['--owner-approved']);
    expect(r.code, r.out).toBe(0);
    expect((await show(id)).status).toBe('ready');
    const c = await cli(['backlog', 'create', '--title', 'Owner flag', '--provenance', 'agent-hypothesis', '--status', 'ready', '--owner-approved', '--key', 'idea-owner-create']);
    expect(c.code, c.out).toBe(0);
  });
});
