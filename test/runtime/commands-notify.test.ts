// CLI wiring of the notification outbox and `work cancel` (task-2.3) in the project runtime: the
// coordinator's flow `notify enqueue` -> `notify pending` -> `notify fail` / `notify ack`, with the text
// from a file (never an argument), dedup, masked errors, and cancel argument validation.
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaults } from '../helpers.js';
import { tmp } from './fixtures.js';

const { register } = await import('../../src/runtime/commands.js');

let root = '';
beforeAll(() => {
  root = tmp();
  mkdirSync(join(root, 'state'), { recursive: true });
  writeFileSync(join(root, 'config.json'), JSON.stringify(defaults('independent')));
  process.env.MINIONS_RUNTIME = 'host';
  process.env.MINIONS_STATE_DIR = join(root, 'state');
  process.env.MINIONS_CONFIG = join(root, 'config.json');
  process.env.MINIONS_WORKSPACE = join(root, 'workspace');
});
afterEach(() => { process.exitCode = undefined; vi.restoreAllMocks(); });

async function run(...args: string[]): Promise<{ ok: boolean; data?: any; error?: { code: string; message: string } }> {
  const program = new Command();
  program.exitOverride();
  program.option('--json');
  register(program);
  const out: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw Object.assign(new Error('exit'), { exitCode: c }); }) as typeof process.exit);
  try {
    await program.parseAsync(['node', 'minions', ...args, '--json']);
  } catch (e) {
    if ((e as { exitCode?: number }).exitCode === undefined) throw e;
  } finally {
    vi.restoreAllMocks();
  }
  return JSON.parse(out.join('').trim().split('\n').pop()!);
}

describe('minions notify (runtime)', () => {
  it('enqueue -> pending -> fail (masked) -> ack, with dedup on re-enqueue', async () => {
    const text = join(root, 'msg.txt');
    writeFileSync(text, 'Delivered task-7: https://github.com/o/r/pull/9\n');

    const first = await run('notify', 'enqueue', '--key', 'delivered:task-7:abc', '--kind', 'delivered', '--task', 'task-7', '--text-file', text);
    expect(first).toMatchObject({ ok: true, data: { created: true, item: { key: 'delivered:task-7:abc', text: 'Delivered task-7: https://github.com/o/r/pull/9' } } });
    const again = await run('notify', 'enqueue', '--key', 'delivered:task-7:abc', '--kind', 'delivered', '--text-file', text);
    expect(again).toMatchObject({ ok: true, data: { created: false } });

    expect((await run('notify', 'pending')).data.items.map((i: { key: string }) => i.key)).toEqual(['delivered:task-7:abc']);

    const failed = await run('notify', 'fail', 'delivered:task-7:abc', '--error', 'POST failed: Authorization: Bearer abcdefghijklmnop');
    expect(failed).toMatchObject({ ok: true, data: { attempts: 1 } });
    expect(failed.data.lastError).not.toContain('abcdefghijklmnop');
    // Inside the backoff it is not due, but --all still lists it and the counts show it waiting.
    const waiting = await run('notify', 'pending');
    expect(waiting.data.items).toEqual([]);
    expect(waiting.data.counts).toMatchObject({ pending: 1, waiting: 1 });
    expect((await run('notify', 'pending', '--all')).data.items).toHaveLength(1);

    expect(await run('notify', 'ack', 'delivered:task-7:abc', '--via', 'telegram')).toMatchObject({ ok: true, data: { acked: [{ key: 'delivered:task-7:abc', alreadyDelivered: false }] } });
    expect(await run('notify', 'ack', 'delivered:task-7:abc')).toMatchObject({ ok: true, data: { acked: [{ alreadyDelivered: true }] } });
    expect((await run('notify', 'pending', '--all')).data).toMatchObject({ items: [], counts: { pending: 0, delivered: 1 } });
  });

  it('rejects unknown keys, kinds and empty text', async () => {
    const empty = join(root, 'empty.txt');
    writeFileSync(empty, '  \n');
    expect(await run('notify', 'ack', 'nope')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await run('notify', 'enqueue', '--key', 'k1', '--kind', 'shout', '--text-file', empty)).toMatchObject({ ok: false, error: { code: 'PRECONDITION' } });
    expect(await run('notify', 'enqueue', '--key', 'k1', '--kind', 'status', '--text-file', empty)).toMatchObject({ ok: false, error: { code: 'PRECONDITION' } });
  });
});

describe('notify enqueue --multiple (task-175)', () => {
  it('records a multi-choice poll; options_json stays a plain string array; without the flag the poll is single-choice', async () => {
    const q = join(root, 'multi.txt');
    writeFileSync(q, 'Which audits should run?\n');
    const multi = await run('notify', 'enqueue', '--key', 'q:multi', '--kind', 'question', '--option', 'a', '--option', 'b', '--option', 'c', '--multiple', '--text-file', q);
    expect(multi).toMatchObject({ ok: true, data: { created: true, item: { options: ['a', 'b', 'c'], multiple: true } } });
    const single = await run('notify', 'enqueue', '--key', 'q:single', '--kind', 'question', '--option', 'a', '--option', 'b', '--text-file', q);
    expect(single.ok).toBe(true);
    expect(single.data.item.multiple).toBeUndefined();
    const { RuntimeDb } = await import('../../src/runtime/db.js');
    const db = new RuntimeDb(join(root, 'state', 'minions.db'));
    try {
      const row = db.get<{ options_json: string; poll_multiple: number }>('SELECT options_json, poll_multiple FROM outbox WHERE dedup_key = ?', 'q:multi');
      expect(JSON.parse(row!.options_json)).toEqual(['a', 'b', 'c']);
      expect(row!.poll_multiple).toBe(1);
    } finally { db.close(); }
  });

  it('refuses --multiple without --option or on another kind; --option validation is unchanged', async () => {
    const q = join(root, 'multi-bad.txt');
    writeFileSync(q, 'Which ones?\n');
    expect(await run('notify', 'enqueue', '--key', 'q:noopt', '--kind', 'question', '--multiple', '--text-file', q))
      .toMatchObject({ ok: false, error: { code: 'PRECONDITION', message: expect.stringContaining('Only a poll allows several answers') } });
    expect(await run('notify', 'enqueue', '--key', 'q:status', '--kind', 'status', '--option', 'a', '--option', 'b', '--multiple', '--text-file', q))
      .toMatchObject({ ok: false, error: { code: 'PRECONDITION', message: expect.stringContaining('Only a question has options') } });
    expect(await run('notify', 'enqueue', '--key', 'q:one', '--kind', 'question', '--option', 'a', '--multiple', '--text-file', q))
      .toMatchObject({ ok: false, error: { code: 'PRECONDITION', message: expect.stringContaining('2 to 10 options') } });
    expect(await run('notify', 'enqueue', '--key', 'q:dup', '--kind', 'question', '--option', 'a', '--option', 'a', '--multiple', '--text-file', q))
      .toMatchObject({ ok: false, error: { code: 'PRECONDITION', message: expect.stringContaining('distinct') } });
  });
});

describe('notify enqueue: nothing is held back (task-208)', () => {
  it('delivered, feature and question items are listed by pending at once, with the routine on', async () => {
    const t = join(root, 'now.txt');
    writeFileSync(t, 'Which one?\n');
    const keys = ['delivered', 'feature', 'question'].map((k) => `${k}:now`);
    for (const key of keys) {
      const r = await run('notify', 'enqueue', '--key', key, '--kind', key.split(':')[0]!, '--text-file', t);
      expect(r).toMatchObject({ ok: true, data: { created: true, item: { nextAttemptAt: null } } });
    }
    expect((await run('notify', 'pending')).data.items.map((i: { key: string }) => i.key)).toEqual(expect.arrayContaining(keys));
  });
});

describe('notify enqueue --file (task-177)', () => {
  it('records checked real paths (repeatable) in files_json; the item lists them', async () => {
    const dir = join(root, 'state', 'qa');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'shot.png'), 'png');
    writeFileSync(join(dir, 'run.log'), 'log');
    const t = join(root, 'files.txt');
    writeFileSync(t, 'QA run: screenshot and log\n');
    const r = await run('notify', 'enqueue', '--key', 'status:files', '--kind', 'status', '--file', join(dir, 'shot.png'), '--file', join(dir, 'run.log'), '--text-file', t);
    const real = realpathSync(dir);
    expect(r).toMatchObject({ ok: true, data: { created: true, item: { files: [join(real, 'shot.png'), join(real, 'run.log')] } } });
    const { RuntimeDb } = await import('../../src/runtime/db.js');
    const db = new RuntimeDb(join(root, 'state', 'minions.db'));
    try {
      expect(JSON.parse(db.get<{ files_json: string }>('SELECT files_json FROM outbox WHERE dedup_key = ?', 'status:files')!.files_json)).toEqual([join(real, 'shot.png'), join(real, 'run.log')]);
    } finally { db.close(); }
  });

  it('refuses a relative path, a missing file, a path outside the roots, a .claude dir, more than 5 files and files on a poll, with a hint naming the roots', async () => {
    const t = join(root, 'files-bad.txt');
    writeFileSync(t, 'x\n');
    const ok = join(root, 'state', 'ok.txt');
    writeFileSync(ok, 'ok');
    const enq = (key: string, ...extra: string[]) => run('notify', 'enqueue', '--key', key, '--kind', 'status', '--text-file', t, ...extra);
    const relative = await enq('f:rel', '--file', 'ok.txt');
    expect(relative).toMatchObject({ ok: false, error: { code: 'PRECONDITION', message: expect.stringContaining('not absolute') } });
    expect(JSON.stringify(relative)).toContain(realpathSync(join(root, 'state')));
    expect(await enq('f:missing', '--file', join(root, 'state', 'nope.txt'))).toMatchObject({ ok: false, error: { message: expect.stringContaining('no such file') } });
    expect(await enq('f:out', '--file', '/etc/hosts')).toMatchObject({ ok: false, error: { message: expect.stringContaining('outside the allowed roots') } });
    mkdirSync(join(root, 'state', '.claude'), { recursive: true });
    writeFileSync(join(root, 'state', '.claude', 'settings.json'), '{}');
    expect(await enq('f:claude', '--file', join(root, 'state', '.claude', 'settings.json'))).toMatchObject({ ok: false, error: { message: expect.stringContaining('credentials or Claude config dir') } });
    expect(await enq('f:six', ...Array.from({ length: 6 }, () => ['--file', ok]).flat())).toMatchObject({ ok: false, error: { message: expect.stringContaining('At most 5 files') } });
    expect(await run('notify', 'enqueue', '--key', 'f:poll', '--kind', 'question', '--option', 'a', '--option', 'b', '--file', ok, '--text-file', t))
      .toMatchObject({ ok: false, error: { message: expect.stringContaining('cannot carry files') } });
    expect((await run('notify', 'pending', '--all')).data.items.map((i: { key: string }) => i.key).filter((k: string) => k.startsWith('f:'))).toEqual([]);
  });
});

describe('minions work cancel argument validation', () => {
  it('needs task ids or --all, not both, and never neither', async () => {
    expect(await run('work', 'cancel')).toMatchObject({ ok: false, error: { code: 'PRECONDITION' } });
    expect(await run('work', 'cancel', 'task-1', '--all')).toMatchObject({ ok: false, error: { code: 'PRECONDITION' } });
  });
});

describe('task-57 phase 8: sessions and the router', () => {
  afterEach(() => { delete process.env.MINIONS_SESSION; });

  it('notify enqueue takes its default session from MINIONS_SESSION; the router records none; --session wins', async () => {
    const text = join(root, 'q.txt');
    writeFileSync(text, 'Q1: merge now?\n');
    process.env.MINIONS_SESSION = 'task:task-9';
    expect((await run('notify', 'enqueue', '--key', 'question:task-9:1', '--kind', 'question', '--text-file', text)).data.item.session).toBe('task:task-9');
    process.env.MINIONS_SESSION = 'general';
    expect((await run('notify', 'enqueue', '--key', 'question:general:1', '--kind', 'question', '--text-file', text)).data.item.session).toBe('general');
    process.env.MINIONS_SESSION = 'session:terminal';
    expect((await run('notify', 'enqueue', '--key', 'status:router:1', '--kind', 'status', '--text-file', text)).data.item.session).toBeNull();
    expect((await run('notify', 'enqueue', '--key', 'status:router:2', '--kind', 'status', '--session', 'task:task-3', '--text-file', text)).data.item.session).toBe('task:task-3');
    delete process.env.MINIONS_SESSION;
    expect((await run('notify', 'enqueue', '--key', 'status:none:1', '--kind', 'status', '--text-file', text)).data.item.session).toBeNull();
    expect(await run('notify', 'enqueue', '--key', 'status:bad:1', '--kind', 'status', '--session', 'router', '--text-file', text)).toMatchObject({ ok: false, error: { code: 'PRECONDITION' } });
  });

  it('router restarts ignore task and general session leases; a live run (no exceptSessions) counts every lease', async () => {
    const { leaseBlockers } = await import('../../src/runtime/commands.js');
    const holders: Record<string, string> = { 'l-task': 'task:task-1', 'l-gen': 'general', 'l-coord': 'coordinator', 'l-router': 'router' };
    const db = { lease: (id: string) => (holders[id] ? { holder: holders[id] } : undefined) } as never;
    // withOpenRuns labels an unfinished run without an active lease "<leaseId> (unfinished process run)"; the lease id is the first word.
    const leases = () => [{ id: 'l-task' }, { id: 'l-gen (unfinished process run)' }, { id: 'l-coord' }, { id: 'l-router' }, { id: 'l-gone' }];
    expect(leaseBlockers(db, leases, { exceptSessions: true })().map((l) => l.id)).toEqual(['l-coord', 'l-router', 'l-gone']);
    expect(leaseBlockers(db, leases)().map((l) => l.id)).toEqual(leases().map((l) => l.id));
    expect(leaseBlockers(db, leases, { exceptSessions: false })()).toHaveLength(5);
  });
});
