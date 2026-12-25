// Upgrade requests, runtime side: the change_requests table (schema 8 migration), `settings requests add upgrade`
// recording a request in the runtime (never applying it), `settings requests` listing them and the hidden `settings requests mark` recording the
// host's outcome; `settings set` and `settings restart` are host-only. Publish requests (docs/design/autonomy.md Decision 17): the base branch at one exact SHA, refused
// without a git remote. Real program, temp state; git in the workspace is faked.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const OFF_BASE = 'c'.repeat(40);
/** Git in the workspace: the base head is HEAD; OLD is on the base, OFF_BASE is not. The tmux probe of `status`: no session. */
vi.mock('../../src/core/exec.js', async (orig) => ({
  ...(await orig<typeof import('../../src/core/exec.js')>()),
  run: async (cmd: string, args: string[]) => {
    if (cmd !== 'git') return { code: 1, stdout: '', stderr: 'no server running' };
    if (args.includes('rev-parse')) return { code: 0, stdout: `${HEAD}\n`, stderr: '' };
    if (args.includes('merge-base')) return { code: args.includes(OFF_BASE) ? 1 : 0, stdout: '', stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected' };
  },
}));
import { RuntimeDb, SCHEMA_VERSION } from '../../src/runtime/db.js';
import {
  isChangeRequestId, parsePublishTasks, publishPayloadOf, quotedReason, REASON_MAX, recordRequest, requestSummary, upgradePayloadOf,
} from '../../src/runtime/change-requests.js';
import { openUpgradeRequests } from '../../src/host/upgrade.js';
import { runCli } from '../backlog/harness.js';
import { defaults } from '../helpers.js';

let state: string;
let configFile: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['MINIONS_RUNTIME', 'MINIONS_STATE_DIR', 'MINIONS_CONFIG', 'MINIONS_WORKSPACE'] as const;

const writeProject = (remoteUrl: string | null) =>
  writeFileSync(join(state, 'project.json'), JSON.stringify({ projectId: defaults().projectId, baseBranch: 'main', remoteUrl }));

beforeAll(() => {
  for (const k of ENV) saved[k] = process.env[k];
});
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), 'minions-cr-'));
  configFile = join(state, 'config.json');
  writeFileSync(configFile, JSON.stringify(defaults()));
  writeProject('git@github.com:owner/repo.git');
  Object.assign(process.env, { MINIONS_RUNTIME: 'host', MINIONS_STATE_DIR: state, MINIONS_CONFIG: configFile, MINIONS_WORKSPACE: join(state, 'ws') });
});
afterEach(() => rmSync(state, { recursive: true, force: true }));
afterAll(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

async function cli(args: string[]) {
  const { code, body } = await runCli(args);
  return { code, env: body as { ok: boolean; data?: any; error?: { code: string; message: string; hint?: string } } };
}

const openState = () => new RuntimeDb(join(state, 'minions.db'));
const rows = () => { const db = openState(); try { return db.changeRequests({ all: true }); } finally { db.close(); } };

describe('change_requests migration', () => {
  it('schema 8 adds change_requests; a schema-7 database migrates and keeps its rows', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(8); // later migrations run on top
    const file = join(state, 'v7.db');
    const v7 = new RuntimeDb(file);
    v7.exec('DROP TABLE change_requests');
    v7.setMeta('schema_version', '7');
    v7.exec("INSERT INTO controls (key, value) VALUES ('paused_starts', '1')");
    v7.close();
    const up = new RuntimeDb(file);
    try {
      expect(up.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
      expect(up.paused().starts).toBe(true);
      const cols = up.all<{ name: string }>('PRAGMA table_info(change_requests)').map((c) => c.name);
      expect(cols).toEqual(['id', 'kind', 'payload', 'reason', 'created_at', 'status', 'updated_at', 'detail']);
    } finally { up.close(); }
  });

  it('open requests recorded before task-144.6 keep their id, kind, status and payload (old `fromContainer` rows)', async () => {
    // A database written by the previous release: same table, upgrade payloads named `fromContainer`.
    const old = openState();
    try {
      const ins = (id: string, kind: string, payload: string, status: string, reason: string | null) => old.exec(
        'INSERT INTO change_requests (id, kind, payload, reason, created_at, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id, kind, payload, reason, '2026-11-01T00:00:00.000Z', status, '2026-11-01T00:00:00.000Z');
      ins('cr_0000a001', 'upgrade', '{"fromContainer":"release/1.2"}', 'proposed', 'old sync');
      ins('cr_0000a002', 'publish', JSON.stringify({ base: 'main', sha: 'a'.repeat(40), tasks: ['task-1'] }), 'failed', 'old publish');
      ins('cr_0000a003', 'upgrade', '{"fromContainer":true}', 'applied', null);
    } finally { old.close(); }
    const list = (await cli(['settings', 'requests', '--all'])).env.data.requests as { id: string; kind: string; status: string; payload: unknown; summary: string }[];
    const byId = Object.fromEntries(list.map((r) => [r.id, r]));
    expect(byId.cr_0000a001).toMatchObject({ kind: 'upgrade', status: 'proposed', reason: 'old sync', payload: { fromContainer: 'release/1.2' }, summary: 'upgrade --sync release/1.2' });
    expect(byId.cr_0000a002).toMatchObject({ kind: 'publish', status: 'failed', payload: { base: 'main', sha: 'a'.repeat(40), tasks: ['task-1'] } });
    expect(byId.cr_0000a003).toMatchObject({ kind: 'upgrade', status: 'applied', summary: 'upgrade --sync' });
    expect(upgradePayloadOf({ fromContainer: true })).toEqual({ sync: true });
    expect(upgradePayloadOf({ sync: 'main', fromContainer: true })).toEqual({ sync: 'main' });
    expect(upgradePayloadOf({ fromContainer: '--evil' })).toEqual({ sync: null });
    // A new upgrade request supersedes the old open one, as before.
    const next = await cli(['settings', 'requests', 'add', 'upgrade', '--reason', 'new']);
    expect(next.env.data.expired).toEqual(['cr_0000a001']);
  });

  it('a newer request expires the open one; status transitions are checked', () => {
    const db = new RuntimeDb(':memory:');
    try {
      db.addChangeRequest({ id: 'cr_00000001', kind: 'upgrade', payload: { sync: null }, reason: 'a' });
      const r = db.addChangeRequest({ id: 'cr_00000002', kind: 'upgrade', payload: { sync: true }, reason: 'b' });
      expect(r.expired).toEqual(['cr_00000001']);
      expect(db.changeRequest('cr_00000001')).toMatchObject({ status: 'expired', detail: 'superseded by cr_00000002' });
      expect(db.changeRequests().map((x) => x.id)).toEqual(['cr_00000002']);
      // proposed -> confirmed -> applied; final states stay final.
      expect(db.setChangeRequestStatus('cr_00000002', 'confirmed').status).toBe('confirmed');
      expect(() => db.setChangeRequestStatus('cr_00000002', 'rejected')).toThrow(/is confirmed; it cannot become rejected/);
      expect(db.setChangeRequestStatus('cr_00000002', 'applied', 'done').detail).toBe('done');
      expect(db.setChangeRequestStatus('cr_00000002', 'applied').status).toBe('applied'); // idempotent
      expect(() => db.setChangeRequestStatus('cr_00000002', 'failed')).toThrow(/is applied/);
      // failed stays open: it can be retried (confirmed) or rejected.
      db.addChangeRequest({ id: 'cr_00000003', kind: 'upgrade', payload: {}, reason: null });
      db.setChangeRequestStatus('cr_00000003', 'failed', 'refused');
      expect(db.setChangeRequestStatus('cr_00000003', 'rejected').status).toBe('rejected');
      expect(() => db.setChangeRequestStatus('cr_00000002', 'proposed')).toThrow(/is applied; it cannot become proposed/);
      expect(() => db.setChangeRequestStatus('cr_99999999', 'applied')).toThrow(/No change request/);
      // An owner-approved request (confirmed) taken by an executor records the taker's detail.
      db.addChangeRequest({ id: 'cr_00000004', kind: 'upgrade', payload: { sync: true }, reason: null });
      db.setChangeRequestStatus('cr_00000004', 'confirmed', 'approved by the owner in Telegram');
      expect(db.setChangeRequestStatus('cr_00000004', 'confirmed', 'taken by the host self-update script')).toMatchObject({ status: 'confirmed', detail: 'taken by the host self-update script' });
      expect(db.setChangeRequestStatus('cr_00000004', 'confirmed').detail).toBe('taken by the host self-update script');
    } finally { db.close(); }
  });

  it('`minions upgrade` on the host covers proposed, failed and owner-approved upgrade requests, not one an executor took', async () => {
    const row = (id: string, status: string, detail: string | null = null, kind = 'upgrade') => ({ id, kind, status, detail });
    const requests = [row('cr_00000001', 'proposed'), row('cr_00000002', 'failed'), row('cr_00000003', 'confirmed', 'approved by the owner in Telegram'),
      row('cr_00000004', 'confirmed', 'taken by the host self-update script'), row('cr_00000005', 'proposed', null, 'publish')];
    const exec = async () => ({ code: 0, stdout: JSON.stringify({ ok: true, data: { requests } }), stderr: '' });
    expect(await openUpgradeRequests(exec)).toEqual(['cr_00000001', 'cr_00000002', 'cr_00000003']);
  });
});

describe('settings requests add upgrade (runtime)', () => {
  it('records an upgrade request with --sync [branch]; publish options and the removed in-runtime upgrade are refused', async () => {
    const plain = await cli(['settings', 'requests', 'add', 'upgrade', '--reason', 'new minions release']);
    expect(plain.code).toBe(0);
    expect(plain.env.data).toMatchObject({ recorded: true, applied: false, dryRun: false });
    expect(isChangeRequestId(plain.env.data.request.id)).toBe(true);
    expect(plain.env.data.request).toMatchObject({ kind: 'upgrade', status: 'proposed', reason: 'new minions release', payload: { sync: null }, summary: 'upgrade' });
    expect(plain.env.data.message).toMatch(/recorded \(proposed, not applied\)/);
    const fc = await cli(['settings', 'requests', 'add', 'upgrade', '--sync', '--reason', 'sync']);
    expect(fc.env.data.request.payload).toEqual({ sync: true });
    expect(fc.env.data.expired).toEqual([plain.env.data.request.id]);
    const fcb = await cli(['settings', 'requests', 'add', 'upgrade', '--sync', 'release/1.2', '--reason', 'sync']);
    expect(fcb.env.data.request).toMatchObject({ payload: { sync: 'release/1.2' }, summary: 'upgrade --sync release/1.2' });
    expect((await cli(['settings', 'requests', 'add', 'upgrade', '--sync', '--evil', '--reason', 'x'])).env.ok).toBe(false);
    expect((await cli(['settings', 'requests', 'add', 'upgrade', '--sync', 'bad..name'])).env.ok).toBe(false);
    for (const flag of [['--summary', 's'], ['--task', 'task-1'], ['--sha', 'a'.repeat(40)]]) {
      const r = await cli(['settings', 'requests', 'add', 'upgrade', ...flag]);
      expect(r.env.error!.code, flag.join(' ')).toBe('PRECONDITION');
      expect(r.env.error!.message).toMatch(/not an option of an upgrade request/);
    }
    expect((await cli(['settings', 'requests', 'add', 'restart'])).env.error!.message).toMatch(/is not a request kind/);
    // The in-runtime branch of `minions upgrade` (which only recorded a request) is gone, and so is --reason.
    const old = await cli(['upgrade']);
    expect(old.env.error).toMatchObject({ code: 'INCOMPATIBLE_RUNTIME', hint: expect.stringContaining('settings requests add upgrade') });
    expect((await cli(['upgrade', '--reason', 'x'])).env.ok).toBe(false);
    expect(rows().filter((r) => r.status === 'proposed')).toHaveLength(1); // each upgrade request replaced the previous one
  });

  it('--dry-run records nothing; reasons are optional, capped and shown quoted and cut', async () => {
    const dry = await cli(['settings', 'requests', 'add', 'upgrade', '--sync', '--reason', 'r', '--dry-run']);
    expect(dry.env.data).toMatchObject({ recorded: false, applied: false, dryRun: true, request: null });
    expect(dry.env.data.message).toMatch(/dry run: would record/);
    expect(rows()).toHaveLength(0);
    expect((await cli(['settings', 'requests', 'add', 'upgrade'])).env.data.request.reason).toBeNull();
    const long = await cli(['settings', 'requests', 'add', 'upgrade', '--reason', 'x'.repeat(REASON_MAX + 50)]);
    expect(long.env.data.request.reason).toHaveLength(REASON_MAX);
    expect(quotedReason(long.env.data.request.reason)).toHaveLength(300 + 3); // quotes + ellipsis
    expect(quotedReason('evil\u001b[2Jtext‮')).toBe('"eviltext<U+202E>"');
  });

  it('settings set and settings restart are host-only in the runtime; nothing is recorded', async () => {
    const set = await cli(['settings', 'set', 'execution.maxActiveTasks', '5']);
    expect(set.env.error).toMatchObject({ code: 'INCOMPATIBLE_RUNTIME', hint: expect.stringContaining('minions control set') });
    const restart = await cli(['settings', 'restart']);
    expect(restart.env.error).toMatchObject({ code: 'INCOMPATIBLE_RUNTIME', hint: expect.stringContaining('minions coordinator restart --recover --detach') });
    expect(rows()).toHaveLength(0);
  });
});

describe('settings requests (runtime)', () => {
  it('lists open requests (--all: every status) and records the host outcome with the hidden mark', async () => {
    const a = (await cli(['settings', 'requests', 'add', 'upgrade', '--reason', 'r'])).env.data.request.id as string;
    const list = await cli(['settings', 'requests']);
    expect(list.env.data.requests).toEqual([expect.objectContaining({ id: a, kind: 'upgrade', status: 'proposed', summary: 'upgrade' })]);
    expect((await cli(['settings', 'requests', 'mark', a, '--status', 'confirmed'])).env.data.status).toBe('confirmed');
    expect((await cli(['settings', 'requests', 'mark', a, '--status', 'applied', '--detail', 'synced'])).env.data).toMatchObject({ status: 'applied', detail: 'synced' });
    const b = (await cli(['settings', 'requests', 'add', 'upgrade'])).env.data.request.id as string;
    expect((await cli(['settings', 'requests', 'mark', b, '--status', 'rejected'])).env.data.status).toBe('rejected');
    expect((await cli(['settings', 'requests'])).env.data.requests).toEqual([]);
    expect((await cli(['settings', 'requests', '--all'])).env.data.requests.map((r: { status: string }) => r.status)).toEqual(['applied', 'rejected']);
    expect((await cli(['settings', 'requests', 'mark', a, '--status', 'proposed'])).env.error!.code).toBe('PRECONDITION');
    expect((await cli(['settings', 'requests', 'mark', a, '--status', 'failed'])).env.error!.code).toBe('CONFLICT');
  });

  it('rows of the removed kinds (config-set, restart) in an old database are never listed', async () => {
    const db = openState();
    try {
      db.exec("INSERT INTO change_requests (id, kind, payload, reason, created_at, status, updated_at) VALUES ('cr_0000000a', 'config-set', '{}', null, '2026-01-01T00:00:00Z', 'proposed', '2026-01-01T00:00:00Z')");
      db.exec("INSERT INTO change_requests (id, kind, payload, reason, created_at, status, updated_at) VALUES ('cr_0000000b', 'restart', '{}', null, '2026-01-01T00:00:00Z', 'proposed', '2026-01-01T00:00:00Z')");
    } finally { db.close(); }
    const id = (await cli(['settings', 'requests', 'add', 'upgrade'])).env.data.request.id as string;
    expect((await cli(['settings', 'requests', '--all'])).env.data.requests.map((r: { id: string }) => r.id)).toEqual([id]);
  });

  it('status lists the open requests', async () => {
    const { humanStatus } = await import('../../src/runtime/commands.js');
    expect((await cli(['status'])).env.data.changeRequests).toEqual({ open: 0, items: [] });
    const id = (await cli(['settings', 'requests', 'add', 'upgrade', '--sync'])).env.data.request.id as string;
    const st = (await cli(['status'])).env.data;
    expect(st.changeRequests).toEqual({ open: 1, items: [expect.objectContaining({ id, kind: 'upgrade', status: 'proposed' })] });
    const text = humanStatus(st);
    expect(text).toContain('upgrade requests: 1 open');
    expect(text).toMatch(new RegExp(`${id} proposed `));
  });
});

describe('settings requests add publish (runtime)', () => {
  it('records the base head with the summary and tasks; nothing is pushed', async () => {
    const { code, env } = await cli(['settings', 'requests', 'add', 'publish', '--summary', 'Login and the settings page', '--task', 'task-3', '--task', 'task-4,TASK-5']);
    expect(code).toBe(0);
    expect(env.data).toMatchObject({ recorded: true, applied: false, request: { kind: 'publish', status: 'proposed', reason: 'Login and the settings page', payload: { base: 'main', sha: HEAD, tasks: ['task-3', 'task-4', 'task-5'] } } });
    expect(env.data.message).toMatch(/not pushed/);
    expect(rows()).toHaveLength(1);
  });

  it('accepts an earlier commit of the base and refuses one that is not on it', async () => {
    expect((await cli(['settings', 'requests', 'add', 'publish', '--summary', 's', '--sha', OLD])).env.data.request.payload.sha).toBe(OLD);
    const off = await cli(['settings', 'requests', 'add', 'publish', '--summary', 's', '--sha', OFF_BASE]);
    expect(off.env.error?.message).toMatch(/is not on main/);
    const short = await cli(['settings', 'requests', 'add', 'publish', '--summary', 's', '--sha', 'abc123']);
    expect(short.env.error?.message).toMatch(/full 40-character/);
  });

  it('is unavailable without a git remote, and says so', async () => {
    writeProject(null);
    const { code, env } = await cli(['settings', 'requests', 'add', 'publish', '--summary', 's']);
    expect(code).not.toBe(0);
    expect(env.error).toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/Publishing is unavailable: this project has no git remote/) });
    expect(rows()).toHaveLength(0);
  });

  it('needs a summary, refuses upgrade options, and a dry run records nothing', async () => {
    expect((await cli(['settings', 'requests', 'add', 'publish'])).env.error?.message).toMatch(/--summary is required/);
    for (const flag of [['--reason', 'r'], ['--sync']]) {
      expect((await cli(['settings', 'requests', 'add', 'publish', '--summary', 's', ...flag])).env.error?.message).toMatch(/not an option of a publish request/);
    }
    const dry = await cli(['settings', 'requests', 'add', 'publish', '--summary', 's', '--dry-run']);
    expect(dry.env.data).toMatchObject({ recorded: false, dryRun: true });
    expect(rows()).toHaveLength(0);
  });

  it('records one request of each kind through the one verb and lists both; a newer publish supersedes the open one; the host marks the outcome', async () => {
    const up = await cli(['settings', 'requests', 'add', 'upgrade', '--reason', 'new minions']);
    const first = (await cli(['settings', 'requests', 'add', 'publish', '--summary', 'one'])).env.data.request.id as string;
    const second = await cli(['settings', 'requests', 'add', 'publish', '--summary', 'two', '--sha', OLD]);
    expect(second.env.data.expired).toEqual([first]);
    const list = (await cli(['settings', 'requests'])).env.data.requests as { id: string; kind: string; summary: string }[];
    expect(list.map((r) => r.kind).sort()).toEqual(['publish', 'upgrade']);
    expect(list.find((r) => r.kind === 'publish')!.summary).toBe(`publish main at ${OLD.slice(0, 12)}`);
    expect(list.some((r) => r.id === up.env.data.request.id)).toBe(true);
    const id = second.env.data.request.id as string;
    expect((await cli(['settings', 'requests', 'mark', id, '--status', 'confirmed'])).code).toBe(0);
    const applied = await cli(['settings', 'requests', 'mark', id, '--status', 'applied', '--detail', `pushed ${OLD} to origin/main`]);
    expect(applied.env.data).toMatchObject({ status: 'applied', detail: `pushed ${OLD} to origin/main` });
    // A confirmed request can only end applied or failed: never back to rejected.
    expect((await cli(['settings', 'requests', 'mark', id, '--status', 'rejected'])).env.error?.code).toBe('CONFLICT');
  });
});

describe('publish request model', () => {
  it('validates tasks, payloads and the one-line summary (the row is runtime-written)', () => {
    expect(parsePublishTasks(['task-1, task-2.1', 'task-1'])).toEqual(['task-1', 'task-2.1']);
    expect(() => parsePublishTasks(['rm -rf'])).toThrow(/not a task id/);
    expect(publishPayloadOf({ base: 'main', sha: HEAD, tasks: ['task-1', 'evil\u0007', 7] })).toEqual({ base: 'main', sha: HEAD, tasks: ['task-1'] });
    expect(publishPayloadOf({ base: 'main', sha: 'HEAD' })).toBeNull();
    expect(publishPayloadOf({ base: '--force', sha: HEAD })).toBeNull();
    expect(requestSummary({ base: 'main', sha: HEAD, tasks: ['task-1'] }, 'publish')).toBe(`publish main at ${HEAD.slice(0, 12)} (1 task: task-1)`);
    expect(requestSummary({}, 'publish')).toBe('publish (malformed request)');
  });

  it('recordRequest refuses without a remote and stores the summary as the reason', () => {
    const db = new RuntimeDb(join(state, 'minions.db'));
    try {
      expect(() => recordRequest(db, { kind: 'publish', base: 'main', sha: HEAD, tasks: [], summary: 's', remoteUrl: null })).toThrow(/no git remote/);
      const r = recordRequest(db, { kind: 'publish', base: 'main', sha: HEAD, tasks: ['task-9'], summary: '  ship it  ', remoteUrl: 'https://example.com/r.git' });
      expect(r.request).toMatchObject({ kind: 'publish', reason: 'ship it', status: 'proposed' });
    } finally { db.close(); }
  });
});
