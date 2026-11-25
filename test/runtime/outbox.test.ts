// Notification outbox (task-2.3, spec §611): notifications are recorded with a dedup key before they are
// sent, survive a channel outage (and a restart), and are delivered once after recovery. A fake transport
// stands in for Telegram; temp SQLite DBs only.
import { mkdirSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RuntimeDb } from '../../src/runtime/db.js';
import {
  ack, BACKOFF_BASE_MS, BACKOFF_MAX_MS, backoffMs, counts, enqueue, fail, flush, formatCounts, MAX_TEXT_LENGTH, pending, redactError,
  type NotificationTransport, type OutboxItem,
} from '../../src/runtime/outbox.js';
import { collectStatus } from '../../src/runtime/commands.js';
import { checkOutboxFile, checkOutboxFiles, fileRoots, MAX_FILE_BYTES, MAX_PHOTO_BYTES } from '../../src/runtime/outbox-files.js';
import { defaults } from '../helpers.js';
import { tmp } from './fixtures.js';

const dbPath = () => join(tmp('minions-outbox-'), 'state', 'minions.db');

/** A controllable clock: tests move time forward instead of sleeping. */
function clock(start = Date.parse('2026-10-23T10:00:00.000Z')) {
  let t = start;
  const now = () => new Date(t);
  return { now, advance: (ms: number) => { t += ms; } };
}

/** Fake transport: records every successful send; throws while `down`. */
class FakeTransport implements NotificationTransport {
  readonly name = 'fake';
  down = false;
  delivered: OutboxItem[] = [];
  attempts = 0;
  async send(item: OutboxItem): Promise<void> {
    this.attempts++;
    if (this.down) throw new Error('fetch failed: getaddrinfo ENOTFOUND api.telegram.org (bot 123456789:AAAbbbCCCdddEEEfffGGGhhhIIIjjjKKKlll)');
    this.delivered.push(item);
  }
}

describe('multi-choice polls in the outbox (task-175)', () => {
  it('stores multiple in its own column, options_json stays a plain string array; only a poll may allow several answers', () => {
    const db = new RuntimeDb(dbPath());
    try {
      const multi = enqueue(db, { key: 'q:m', kind: 'question', text: 'Which?', options: ['a', 'b'], multiple: true });
      expect(multi.item).toMatchObject({ options: ['a', 'b'], multiple: true });
      expect(enqueue(db, { key: 'q:s', kind: 'question', text: 'Which?', options: ['a', 'b'] }).item.multiple).toBeUndefined();
      const row = db.get<{ options_json: string; poll_multiple: number }>("SELECT options_json, poll_multiple FROM outbox WHERE dedup_key = 'q:m'")!;
      expect(JSON.parse(row.options_json)).toEqual(['a', 'b']);
      expect(row.poll_multiple).toBe(1);
      expect(db.get<{ poll_multiple: number }>("SELECT poll_multiple FROM outbox WHERE dedup_key = 'q:s'")!.poll_multiple).toBe(0);
      expect(() => enqueue(db, { key: 'q:x', kind: 'question', text: 'Which?', multiple: true })).toThrow(/Only a poll allows several answers/);
    } finally { db.close(); }
  });
});

describe('notification outbox', () => {
  it('survives a transport outage (and a restart) and delivers each notification exactly once after recovery', async () => {
    const path = dbPath();
    const c = clock();
    let db = new RuntimeDb(path);
    const transport = new FakeTransport();

    enqueue(db, { key: 'goal-ack:101', kind: 'goal-ack', text: 'Got it: dark mode. Planning now.' }, c.now);
    enqueue(db, { key: 'delivered:task-7:abc123', kind: 'delivered', taskId: 'task-7', text: 'Delivered task-7: https://github.com/o/r/pull/9' }, c.now);
    c.advance(1);
    enqueue(db, { key: 'blocker:task-8:1', kind: 'blocker', taskId: 'task-8', text: 'task-8 is blocked: needs an API key decision.' }, c.now);

    // Outage: the first send fails, the pass stops, nothing is lost.
    transport.down = true;
    const r1 = await flush(db, transport, {}, c.now);
    expect(r1.sent).toEqual([]);
    expect(r1.failed).toHaveLength(1);
    expect(r1.failed[0]!.key).toBe('goal-ack:101');
    expect(r1.failed[0]!.error).not.toContain('AAAbbbCCC'); // credentials are masked in stored errors
    expect(r1.remaining).toBe(3);
    expect(transport.attempts).toBe(1); // stops at the first failure instead of hammering a dead channel

    // The coordinator re-records the same events while the channel is down: dedup keeps one row each.
    expect(enqueue(db, { key: 'goal-ack:101', kind: 'goal-ack', text: 'Got it: dark mode. Planning now.' }, c.now).created).toBe(false);
    expect(enqueue(db, { key: 'delivered:task-7:abc123', kind: 'delivered', text: 'again' }, c.now).created).toBe(false);
    expect(counts(db, c.now)).toMatchObject({ pending: 3, waiting: 1, held: 0, retrying: 1, due: 2, delivered: 0 });

    // A later wake during the outage: the backed-off item waits, the others are tried and fail again.
    const r2 = await flush(db, transport, {}, c.now);
    expect(r2.sent).toEqual([]);
    expect(r2.failed.map((f) => f.key)).toEqual(['delivered:task-7:abc123']);

    // Runtime restart while Telegram is still down: the outbox is durable.
    db.close();
    db = new RuntimeDb(path);
    expect(counts(db, c.now).pending).toBe(3);

    // Recovery: after the backoff, one pass delivers everything in order, once.
    transport.down = false;
    c.advance(BACKOFF_MAX_MS);
    const r3 = await flush(db, transport, {}, c.now);
    expect(r3.failed).toEqual([]);
    expect(r3.sent).toEqual(['goal-ack:101', 'delivered:task-7:abc123', 'blocker:task-8:1']);
    expect(r3.remaining).toBe(0);
    expect(transport.delivered.map((i) => i.text)).toEqual([
      'Got it: dark mode. Planning now.', 'Delivered task-7: https://github.com/o/r/pull/9', 'task-8 is blocked: needs an API key decision.',
    ]);

    // Later passes and re-recording delivered keys never resend.
    await flush(db, transport, {}, c.now);
    expect(enqueue(db, { key: 'delivered:task-7:abc123', kind: 'delivered', text: 'Delivered task-7' }, c.now)).toMatchObject({ created: false, item: { deliveredVia: 'fake' } });
    await flush(db, transport, {}, c.now);
    expect(transport.delivered.map((i) => i.key)).toEqual(['goal-ack:101', 'delivered:task-7:abc123', 'blocker:task-8:1']);
    expect(counts(db, c.now)).toMatchObject({ pending: 0, delivered: 3 });
    db.close();
  });

  it('counts and status split rows held for the digest from failed sends waiting to retry', () => {
    const db = new RuntimeDb(dbPath());
    const c = clock();
    const later = new Date(c.now().getTime() + 3_600_000).toISOString();
    enqueue(db, { key: 'held:1', kind: 'delivered', text: 'held one', holdUntil: later }, c.now);
    enqueue(db, { key: 'held:2', kind: 'delivered', text: 'held two', holdUntil: later }, c.now);
    enqueue(db, { key: 'retry:1', kind: 'blocker', text: 'failed one' }, c.now);
    fail(db, 'retry:1', 'network down', c.now);
    enqueue(db, { key: 'due:1', kind: 'blocker', text: 'due one' }, c.now);
    const n = counts(db, c.now);
    expect(n).toMatchObject({ pending: 4, due: 1, waiting: 3, held: 2, retrying: 1 });
    expect(formatCounts(n)).toBe(`notifications: 4 pending (2 held for digest, 1 waiting to retry), oldest ${n.oldestPendingAt}`);
    // Only digest holds: no "waiting to retry".
    expect(formatCounts({ ...n, waiting: 2, retrying: 0 })).toMatch(/\(2 held for digest\),/);
    // An older status JSON without the split keeps its old wording.
    const { held: _h, retrying: _r, ...old } = n;
    expect(formatCounts(old as typeof n)).toMatch(/\(3 waiting to retry\)/);
    // The hold (and the backoff) end: all due, nothing held.
    c.advance(3_600_001);
    expect(counts(db, c.now)).toMatchObject({ held: 0, waiting: 0, due: 4 }); // the retry's backoff ended too
    db.close();
  });

  it('pending lists due items oldest first; --all includes those inside a backoff', () => {
    const db = new RuntimeDb(dbPath());
    const c = clock();
    enqueue(db, { key: 'a', kind: 'status', text: 'A' }, c.now);
    c.advance(1);
    enqueue(db, { key: 'b', kind: 'status', text: 'B' }, c.now);
    fail(db, 'a', 'timeout', c.now);
    expect(pending(db, {}, c.now).map((i) => i.key)).toEqual(['b']);
    expect(pending(db, { includeWaiting: true }, c.now).map((i) => i.key)).toEqual(['a', 'b']);
    expect(pending(db, { includeWaiting: true, limit: 1 }, c.now).map((i) => i.key)).toEqual(['a']);
    c.advance(BACKOFF_BASE_MS);
    expect(pending(db, {}, c.now).map((i) => i.key)).toEqual(['a', 'b']);
    const item = fail(db, 'a', 'timeout again', c.now);
    expect(item).toMatchObject({ attempts: 2, lastError: 'timeout again' });
    expect(Date.parse(item.nextAttemptAt!) - c.now().getTime()).toBe(2 * BACKOFF_BASE_MS);
  });

  it('backoff doubles per attempt and is capped', () => {
    expect(backoffMs(1)).toBe(BACKOFF_BASE_MS);
    expect(backoffMs(2)).toBe(2 * BACKOFF_BASE_MS);
    expect(backoffMs(50)).toBe(BACKOFF_MAX_MS);
  });

  it('ack is idempotent and keeps the first delivery; fail after delivery changes nothing', () => {
    const db = new RuntimeDb(dbPath());
    const c = clock();
    enqueue(db, { key: 'approval:task-3:abc', kind: 'approval', taskId: 'task-3', text: 'Approve task-3?' }, c.now);
    const first = ack(db, 'approval:task-3:abc', 'telegram', c.now);
    expect(first.alreadyDelivered).toBe(false);
    c.advance(1000);
    const again = ack(db, 'approval:task-3:abc', 'terminal', c.now);
    expect(again).toMatchObject({ alreadyDelivered: true, item: { deliveredVia: 'telegram', deliveredAt: first.item.deliveredAt } });
    expect(fail(db, 'approval:task-3:abc', 'late error', c.now)).toMatchObject({ attempts: 0, lastError: null });
    expect(db.events('task-3').map((e) => e.kind)).toEqual(['notify-enqueue', 'notify-delivered']);
  });

  it('validates keys, kinds and text; unknown keys are NOT_FOUND', () => {
    const db = new RuntimeDb(dbPath());
    const code = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e) { return (e as { code?: string }).code; } };
    expect(code(() => enqueue(db, { key: 'has space', kind: 'status', text: 'x' }))).toBe('PRECONDITION');
    expect(code(() => enqueue(db, { key: 'k', kind: 'shout', text: 'x' }))).toBe('PRECONDITION');
    expect(code(() => enqueue(db, { key: 'k', kind: 'status', text: '   ' }))).toBe('PRECONDITION');
    expect(code(() => enqueue(db, { key: 'k', kind: 'status', text: 'x'.repeat(MAX_TEXT_LENGTH + 1) }))).toBe('PRECONDITION');
    expect(code(() => ack(db, 'missing'))).toBe('NOT_FOUND');
    expect(code(() => fail(db, 'missing', 'e'))).toBe('NOT_FOUND');
  });

  it('masks credentials and truncates stored errors', () => {
    expect(redactError('401 for bot 123456789:AAAbbbCCCdddEEEfffGGGhhhIIIjjjKKKlll')).toBe('401 for bot [redacted]');
    expect(redactError('Authorization: Bearer abcdefghijklmnop')).not.toContain('abcdefghijklmnop');
    expect(redactError('x'.repeat(1000)).length).toBeLessThanOrEqual(300);
  });

  it('minions status reports pending notifications so nothing is lost if the channel never returns', async () => {
    const db = new RuntimeDb(dbPath());
    enqueue(db, { key: 'blocker:task-1:1', kind: 'blocker', taskId: 'task-1', text: 'blocked' });
    const s = await collectStatus({ db, config: defaults('independent'), backlog: async () => { throw new Error('no backlog'); } });
    expect(s.notifications).toMatchObject({ pending: 1, delivered: 0 });
  });
});

describe('outbox files (task-177)', () => {
  const setup = () => {
    const base = realpathSync(tmp('minions-files-'));
    const allowed = join(base, 'workspace');
    const secrets = join(allowed, 'secrets');
    const outside = join(base, 'outside');
    for (const d of [allowed, secrets, outside]) mkdirSync(d, { recursive: true });
    return { allowed, secrets, outside, roots: { allowed: [allowed], denied: [secrets] } };
  };

  it('accepts a regular file under a root (real path), photo only for an image of at most 10 MB', async () => {
    const { allowed, roots } = setup();
    writeFileSync(join(allowed, 'a.PNG'), 'x');
    expect(await checkOutboxFile(join(allowed, 'a.PNG'), roots)).toEqual({ path: join(allowed, 'a.PNG'), bytes: 1, photo: true });
    writeFileSync(join(allowed, 'b.webp'), '');
    truncateSync(join(allowed, 'b.webp'), MAX_PHOTO_BYTES + 1);
    expect((await checkOutboxFile(join(allowed, 'b.webp'), roots)).photo).toBe(false);
    writeFileSync(join(allowed, 'c.log'), 'x');
    expect((await checkOutboxFile(join(allowed, 'c.log'), roots)).photo).toBe(false);
  });

  it('refuses outside the roots, a symlink escaping them, a denied dir, a directory and a file over 50 MB', async () => {
    const { allowed, secrets, outside, roots } = setup();
    writeFileSync(join(outside, 'x.txt'), 'x');
    await expect(checkOutboxFile(join(outside, 'x.txt'), roots)).rejects.toThrow(/outside the allowed roots/);
    symlinkSync(join(outside, 'x.txt'), join(allowed, 'link.txt'));
    await expect(checkOutboxFile(join(allowed, 'link.txt'), roots)).rejects.toThrow(/outside the allowed roots/);
    writeFileSync(join(secrets, 'token'), 'x');
    await expect(checkOutboxFile(join(secrets, 'token'), roots)).rejects.toThrow(/credentials or Claude config dir/);
    writeFileSync(join(allowed, '.credentials.json'), '{}');
    await expect(checkOutboxFile(join(allowed, '.credentials.json'), roots)).rejects.toThrow(/credentials/);
    await expect(checkOutboxFile(allowed, roots)).rejects.toThrow(/not a regular file/);
    writeFileSync(join(allowed, 'huge.bin'), '');
    truncateSync(join(allowed, 'huge.bin'), MAX_FILE_BYTES + 1);
    await expect(checkOutboxFile(join(allowed, 'huge.bin'), roots)).rejects.toThrow(/max 52428800/);
    await expect(checkOutboxFiles(Array.from({ length: 6 }, () => join(allowed, 'huge.bin')), roots)).rejects.toThrow(/At most 5 files/);
  });

  it('fileRoots: the workspace, state, scratch and OS temp dirs allowed; secrets, the channel state and Claude config denied', () => {
    const r = fileRoots({ workspace: '/w', state: '/s', tmp: '/s/cache/tmp', secretsDir: '/opt/sec', telegramStateDir: '/s/tg', claudeUserSettings: '/home/n/.claude/settings.json' }, { CLAUDE_CONFIG_DIR: '/cfg' }, '/t');
    expect(r.allowed).toEqual(['/w', '/s', '/s/cache/tmp', '/t']);
    expect(r.denied).toEqual(expect.arrayContaining(['/opt/sec', '/s/tg', '/home/n/.claude', '/cfg']));
  });

  it('enqueue stores the files; refuses them on a poll, on a digest, and past 5', () => {
    const db = new RuntimeDb(dbPath());
    try {
      expect(enqueue(db, { key: 's:f', kind: 'status', text: 'x', files: ['/w/a.png'] }).item.files).toEqual(['/w/a.png']);
      expect(pending(db)[0]!.files).toEqual(['/w/a.png']);
      expect(enqueue(db, { key: 's:n', kind: 'status', text: 'x' }).item.files).toBeUndefined();
      expect(() => enqueue(db, { key: 'q:f', kind: 'question', text: 'x?', options: ['a', 'b'], files: ['/w/a.png'] })).toThrow(/cannot carry files/);
      expect(() => enqueue(db, { key: 'digest:f', kind: 'digest', text: 'x', files: ['/w/a.png'] })).toThrow(/never carries files/);
      expect(() => enqueue(db, { key: 's:6', kind: 'status', text: 'x', files: ['1', '2', '3', '4', '5', '6'].map((n) => `/w/${n}`) })).toThrow(/At most 5/);
    } finally { db.close(); }
  });
});
