// `minions backlog goals propose|proposals|adopt|adopted` (docs/design/autonomy.md Decision 20): the CLI wiring, the
// worker refusal, `backlog goals --json` with source and proposals, and the host's export interface
// (`adopted --json`, `--mark-exported`). Runtime mode, temp state, an in-memory backlog.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDb } from '../../src/runtime/db.js';
import { recordPollVote } from '../../src/runtime/goal-intake.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { recordSent } from '../../src/runtime/router.js';
import { defaults } from '../helpers.js';
import { runCli as cli } from './harness.js';

vi.mock('../../src/backlog/factory.js', async (orig) => (await import('./harness.js')).mockFactory(await orig()));

let state: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['MINIONS_RUNTIME', 'MINIONS_STATE_DIR', 'MINIONS_CONFIG', 'MINIONS_ROLE'] as const;

beforeAll(() => {
  state = mkdtempSync(join(tmpdir(), 'minions-goals-intake-cli-'));
  for (const k of ENV) saved[k] = process.env[k];
  const config = join(state, 'config.json');
  const cfg = defaults();
  cfg.coordinator = { ...cfg.coordinator, sessions: { enabled: true } };
  writeFileSync(config, JSON.stringify(cfg));
  writeFileSync(join(state, 'goals.md'), '## Elo gain\nMeasure: +20 Elo\n');
  delete process.env.MINIONS_ROLE;
  Object.assign(process.env, { MINIONS_RUNTIME: 'container', MINIONS_STATE_DIR: state, MINIONS_CONFIG: config });
});
afterAll(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(state, { recursive: true, force: true });
});

const draft = (title: string) => JSON.stringify({ title, text: 'one\ntwo', measure: '55%' });

describe('backlog goals propose, adopt, proposals, adopted', () => {
  it('refuses a worker caller', async () => {
    process.env.MINIONS_ROLE = 'engineer';
    try {
      const r = await cli(['backlog', 'goals', 'propose', '--draft', draft('A one'), '--draft', draft('B two'), '--session', 'thread:5']);
      expect(r.body).toMatchObject({ ok: false, error: { code: 'POLICY_DENIED' } });
      expect((await cli(['backlog', 'goals', 'adopt', '1'])).body).toMatchObject({ ok: false, error: { code: 'POLICY_DENIED' } });
    } finally { delete process.env.MINIONS_ROLE; }
  });

  it('proposes, lists the proposal, adopts an owner vote and exposes the record for the host export', async () => {
    const p = await cli(['backlog', 'goals', 'propose', '--draft', draft('Faster openings'), '--draft', draft('Opening book'), '--session', 'thread:5']);
    expect(p.code, p.out).toBe(0);
    const { proposalId, questionKey } = p.body.data as { proposalId: string; questionKey: string };
    const list = await cli(['backlog', 'goals', 'proposals']);
    expect((list.body.data as { proposals: { id: string }[] }).proposals.map((x) => x.id)).toEqual([proposalId]);

    // The gateway sent the poll and recorded the owner's vote.
    const db = openDb(runtimePaths().db);
    let voteId: number;
    try {
      recordSent(db, { messageId: 700, keys: [questionKey] });
      voteId = recordPollVote(db, { pollId: 'p', messageId: 700, userId: '42', optionIds: [1], at: new Date().toISOString() });
    } finally { db.close(); }
    expect((await cli(['backlog', 'goals', 'adopt', 'vote:99'])).body).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    const a = await cli(['backlog', 'goals', 'adopt', String(voteId)]);
    expect(a.body.data).toMatchObject({ outcome: 'adopted', proposalId, goal: { id: 'opening-book' } });
    expect((await cli(['backlog', 'goals', 'adopt', String(voteId)])).body.data).toMatchObject({ outcome: 'unchanged' });

    const v = (await cli(['backlog', 'goals'])).body.data as { goals: { id: string; source: string }[]; proposals: { id: string }[] };
    expect(v.goals.map((g) => [g.id, g.source])).toEqual([['elo-gain', 'file'], ['opening-book', 'adopted']]);
    expect(v.proposals.map((x) => x.id)).toEqual([proposalId]);

    const ad = await cli(['backlog', 'goals', 'adopted']);
    expect((ad.body.data as { adopted: { id: string; exportedAt?: string }[] }).adopted).toMatchObject([{ id: 'opening-book', proposalId }]);
    const m = await cli(['backlog', 'goals', 'adopted', '--mark-exported', 'opening-book', 'nope']);
    expect(m.body.data).toEqual({ marked: ['opening-book'], unknown: ['nope'] });
    expect(((await cli(['backlog', 'goals', 'adopted'])).body.data as { adopted: { exportedAt?: string }[] }).adopted[0]!.exportedAt).toBeTruthy();
    // Exported and not yet in the file: the view drops it (the host appended it to the owner's goals source).
    expect(((await cli(['backlog', 'goals'])).body.data as { goals: { id: string }[] }).goals.map((g) => g.id)).toEqual(['elo-gain']);
  });
});
