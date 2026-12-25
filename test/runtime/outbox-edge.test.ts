// Tester edge cases for task-2.3 (notification outbox and owner controls): schema migration 3 -> 4 on a
// populated database, dedup across connections, backoff boundaries and pending ordering, best-effort
// `work cancel` never deleting worktrees or branches, controls not firing on ordinary sentences, and
// credential masking of stored send errors.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RuntimeDb } from '../../src/runtime/db.js';
import {
  ack, BACKOFF_BASE_MS, counts, enqueue, fail, flush, pending, redactError,
  type NotificationTransport, type OutboxItem,
} from '../../src/runtime/outbox.js';
import { cancelWork, formatCancel } from '../../src/runtime/controls.js';
import { makeUnitEnv, tmp } from './fixtures.js';

const dbPath = () => join(tmp('minions-outbox-edge-'), 'state', 'minions.db');

function clock(start = Date.parse('2026-10-23T10:00:00.000Z')) {
  let t = start;
  return { now: () => new Date(t), advance: (ms: number) => { t += ms; } };
}

class FakeTransport implements NotificationTransport {
  readonly name = 'fake';
  failKeys = new Set<string>();
  sent: string[] = [];
  async send(item: OutboxItem): Promise<void> {
    if (this.failKeys.has(item.key)) throw new Error('503 Service Unavailable');
    this.sent.push(item.key);
  }
}

describe('outbox dedup across connections', () => {
  it('two runtime connections enqueueing the same key create exactly one row; ack from one is seen by the other', () => {
    const path = dbPath();
    const a = new RuntimeDb(path);
    const b = new RuntimeDb(path);
    const results = [
      enqueue(a, { key: 'delivered:task-7:abc', kind: 'delivered', taskId: 'task-7', text: 'first' }),
      enqueue(b, { key: 'delivered:task-7:abc', kind: 'delivered', taskId: 'task-7', text: 'second' }),
      enqueue(a, { key: '  delivered:task-7:abc  ', kind: 'delivered', taskId: 'task-7', text: 'third (key trimmed)' }),
    ];
    expect(results.map((r) => r.created)).toEqual([true, false, false]);
    expect(results.every((r) => r.item.text === 'first')).toBe(true);
    expect(a.all('SELECT dedup_key FROM outbox')).toHaveLength(1);
    expect(a.events('task-7').filter((e) => e.kind === 'notify-enqueue')).toHaveLength(1);

    ack(b, 'delivered:task-7:abc', 'telegram');
    expect(enqueue(a, { key: 'delivered:task-7:abc', kind: 'delivered', text: 'again' })).toMatchObject({ created: false, item: { deliveredVia: 'telegram' } });
    expect(pending(a, { includeWaiting: true })).toEqual([]);
    a.close();
    b.close();
  });
});

describe('outbox backoff and ordering', () => {
  it('an item becomes due exactly at nextAttemptAt, not a millisecond before', () => {
    const db = new RuntimeDb(dbPath());
    const c = clock();
    enqueue(db, { key: 'k', kind: 'status', text: 'x' }, c.now);
    fail(db, 'k', 'down', c.now);
    c.advance(BACKOFF_BASE_MS - 1);
    expect(pending(db, {}, c.now)).toEqual([]);
    expect(counts(db, c.now)).toMatchObject({ pending: 1, due: 0, waiting: 1 });
    c.advance(1);
    expect(pending(db, {}, c.now).map((i) => i.key)).toEqual(['k']);
    expect(counts(db, c.now)).toMatchObject({ pending: 1, due: 1, waiting: 0 });
  });

  it('keeps creation order (ties broken by insertion order) and a retried item keeps its original place', () => {
    const db = new RuntimeDb(dbPath());
    const c = clock();
    for (const k of ['z', 'm', 'a']) enqueue(db, { key: k, kind: 'other', text: k }, c.now); // same timestamp
    c.advance(10);
    enqueue(db, { key: 'later', kind: 'other', text: 'later' }, c.now);
    expect(pending(db, {}, c.now).map((i) => i.key)).toEqual(['z', 'm', 'a', 'later']);
    fail(db, 'z', 'down', c.now);
    expect(pending(db, {}, c.now).map((i) => i.key)).toEqual(['m', 'a', 'later']);
    c.advance(BACKOFF_BASE_MS);
    expect(pending(db, {}, c.now).map((i) => i.key)).toEqual(['z', 'm', 'a', 'later']);
  });

  it('flush honours limit, skips items inside a backoff, and records the failure count', async () => {
    const db = new RuntimeDb(dbPath());
    const c = clock();
    const t = new FakeTransport();
    for (const k of ['a', 'b', 'c']) { enqueue(db, { key: k, kind: 'other', text: k }, c.now); c.advance(1); }
    t.failKeys.add('a');
    expect(await flush(db, t, {}, c.now)).toMatchObject({ sent: [], failed: [{ key: 'a', error: '503 Service Unavailable' }], remaining: 3 });
    // 'a' waits; the next wake sends the others, bounded by the limit.
    expect(await flush(db, t, { limit: 1 }, c.now)).toMatchObject({ sent: ['b'], failed: [], remaining: 2 });
    expect(await flush(db, t, {}, c.now)).toMatchObject({ sent: ['c'], remaining: 1 });
    t.failKeys.clear();
    c.advance(BACKOFF_BASE_MS);
    expect(await flush(db, t, {}, c.now)).toMatchObject({ sent: ['a'], remaining: 0 });
    expect(t.sent).toEqual(['b', 'c', 'a']);
    expect(db.get<{ attempts: number; delivered_via: string }>("SELECT attempts, delivered_via FROM outbox WHERE dedup_key = 'a'")).toEqual({ attempts: 1, delivered_via: 'fake' });
  });

  it('an empty error is stored as a generic reason', () => {
    const db = new RuntimeDb(dbPath());
    enqueue(db, { key: 'k', kind: 'other', text: 'x' });
    expect(fail(db, 'k', '   ').lastError).toBe('send failed');
  });
});

// The claim-and-release half (worktree and branch kept) needs a real repository: see controls.test.ts (integration).
describe('minions work cancel never deletes worktrees or branches', () => {
  it('--all with no active leases releases nothing and reports no idle ids', async () => {
    const env = makeUnitEnv();
    const r = await cancelWork({ db: env.db, release: async () => { throw new Error('must not be called'); }, backlog: env.backlog }, { taskIds: [], all: true }, 'x');
    expect(r).toEqual({ released: [], failed: [], blocked: [], blockFailed: [], idle: [] });
  });
});

describe('credential masking of stored send errors', () => {
  // Joined at run time: a whole token-shaped literal on one line would be stopped by the publish scan (src/host/publish.ts).
  const BOT_SECRET = 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const GHP = 'ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789';
  const GHS = 'ghs_' + 'abcdefghijklmnopqrstuvwxyz0123';
  const GITHUB_PAT = 'github_pat_' + '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz';
  const expectAll = (cases: readonly (readonly [string, string])[]) => { for (const [input, expected] of cases) expect(redactError(input), input).toBe(expected); };

  it('masks each credential shape', () => {
    for (const [input, secret] of [
      [`401 for bot 123456789:${BOT_SECRET}`, BOT_SECRET],
      [`POST https://api.telegram.org/bot123456789:${BOT_SECRET}/sendMessage failed`, BOT_SECRET],
      [`remote: ${GHP} denied`, GHP],
      [`https://x-access-token:${GHS}@github.com/o/r`, GHS],
      [GITHUB_PAT, GITHUB_PAT],
      ['token=abcdefghijklmnop', 'abcdefghijklmnop'],
      ['PASSWORD: Sup3rS3cret!', 'Sup3rS3cret!'],
      ['db passwd=letmein', 'letmein'],
      ['GET /v1?api_key=k-12345&q=1 failed', 'k-12345'],
      ['ApiKey: abc123xyz', 'abc123xyz'],
      ['api-key = zzz999', 'zzz999'],
      ['secret: s3cr3t', 's3cr3t'],
      ['client_secret=cs_live_42', 'cs_live_42'],
      ['{"password":"p@ss phrase"}', 'phrase'],
      ["password='two words here'", 'words here'],
      ["config {'Secret': 'shh'}", 'shh'],
      ['upstream said token abc123def456ghi', 'abc123def456ghi'],
      ['authorization=Digest username-and-response', 'username-and-response'],
      ['{"Authorization":"token 0123456789abcdef"}', '0123456789abcdef'],
      ['secret_key=sk-abc', 'sk-abc'],
      ['access_key: AKIAEXAMPLE', 'AKIAEXAMPLE'],
      ['private-key=pk_9', 'pk_9'],
      ['AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG', 'wJalrXUtnFEMI'],
    ] as const) {
      expect(redactError(input), input).not.toContain(secret);
      expect(redactError(input), input).toContain('[redacted]');
    }
  });

  it('keeps prose readable: only an actual credential is masked, and the text around it stays', () => {
    for (const prose of ['401: Bearer token is missing', 'token expired, authorization required', '2 secrets found; password reset needed',
      'see https://example.com:8080/path and monkey=banana', 'apikey is missing']) expect(redactError(prose)).toBe(prose);
    expectAll([
      ['invalid Bearer token; Bearer abcdefghijklmnop rejected', 'invalid Bearer token; Bearer [redacted] rejected'],
      ['Authorization: Bearer abcdefghijklmnop', 'Authorization: Bearer [redacted]'],
      ['password=hunter2 api_key=abc', 'password=[redacted] api_key=[redacted]'],
      ['Authorization: token 0123456789abcdef0123456789abcdef01234567', 'Authorization: token [redacted]'],
      ['{"password":"p@ss word","user":"bob"}', '{"password":"[redacted]","user":"bob"}'],
      ['https://bob:hunter2@example.com/r.git', 'https://bob:[redacted]@example.com/r.git'],
      ['apikey sk_live_0123456789abcd rejected', 'apikey [redacted] rejected'],
      // Text after a token68 credential, and the enclosing JSON.
      ['Authorization: Basic dXNlcjpwYXNzd29yZA==, retrying later', 'Authorization: Basic [redacted], retrying later'],
      ['Authorization: NTLM TlRMTVNTUAABAAAAB4IIog== (step 1)', 'Authorization: NTLM [redacted] (step 1)'],
      ['{"Authorization":"Basic dXNlcg==", "x": 1}', '{"Authorization":"Basic [redacted]", "x": 1}'],
      ['["Authorization: Basic dXNlcjpwYXNzd29yZA==","next"]', '["Authorization: Basic [redacted]","next"]'],
      ['error: "Authorization: Basic dXNlcjpwYXNzd29yZA==" rejected', 'error: "Authorization: Basic [redacted]" rejected'],
      ['GET /x?h=Authorization%3A%20Basic%20dXNlcjpwYXNzd29yZA%3D%3D&y=1', 'GET /x?h=Authorization%3A%20Basic%20[redacted]&y=1'],
      // AWS SigV4: the header and the query form.
      ['Authorization: AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-date, Signature=fe5f80f77d5fa3beca failed', 'Authorization: AWS4-HMAC-SHA256 [redacted] failed'],
      ['GET /b?X-Amz-Credential=AKIDEXAMPLE%2F2013&X-Amz-Signature=fe5f80f77d5fa3 403', 'GET /b?X-Amz-Credential=[redacted]&X-Amz-Signature=[redacted] 403'],
    ]);
  });

  it('cuts very long input before masking, and redacts 100 KB adversarial Authorization values quickly', () => {
    expect(redactError(`${'a-'.repeat(100_000)} password=hunter2`).length).toBeLessThanOrEqual(300);
    expect(redactError(`password=hunter2 ${'x'.repeat(10_000)}`)).not.toContain('hunter2');
    for (const unit of ['a-', '="', 'a="', '\\', '\\"', ', a=', ' a=', '= ', ' ', '=\\"', 'a=\\"\\\\', ',', '"', '=', ' =  ', 'a="\\']) {
      const value = unit.repeat(Math.ceil(100_000 / unit.length));
      const t0 = Date.now();
      redactError(`Authorization: Digest ${value}`);
      redactError(`x Authorization: Basic ${value} Proxy-Authorization: Digest ${value}`);
      expect(Date.now() - t0, JSON.stringify(unit)).toBeLessThan(500);
    }
  });

  it('masks every param of a Digest header and keeps the readable text after it', () => {
    const D = 'Authorization: Digest [redacted]';
    expectAll([
      ['Authorization: Digest username="u", realm="r", nonce="n0nce42", uri="/", qop=auth, nc=00000001, cnonce="cn0nce42", response="deadbeef"\nretry later', `${D} retry later`],
      ['Proxy-Authorization: Digest username="u", response="deadbeefcafe1234"', `Proxy-${D}`],
      ['Authorization: Digest username="u", response="deadbeefcafe1234" -> 401 Unauthorized', `${D} -> 401 Unauthorized`],
      ['Authorization: Digest username="u" response="deadbeefcafe1234" nonce=n0nce42 tail words', `${D} tail words`],
      ['Authorization: Digest username = "u" , nc = 00000001, response = "deadbeefcafe1234" end', `${D} end`],
      ['Authorization: Digest realm="a b", response=deadbeefcafe1234; next', `${D} next`],
      // Folded over lines, or cut off inside a quoted value.
      ['Authorization: Digest username="u",\n  response="deadbeefcafe1234"\nretry later', `${D} retry later`],
      ['Authorization: Digest username="u", response="deadbeef cafe…\nnext', `${D} next`],
      // The quote that closes a value: followed by any character, empty, doubled or spaced.
      ['(Authorization: Digest username="u", response="deadbeefcafe1234")', `(${D}`],
      ['Authorization: Digest username="u", response="deadbeefcafe1234".', D],
      ['Authorization: Digest response="deadbeefcafe1234"x nonce="n0nce42"', D],
      ['Authorization: Digest  , response="R3spS3cretVal"', D],
      ['Authorization: Digest username=""response="R3spS3cretVal"', D],
      ['Authorization: Digest response="x"y, cnonce=R3spS3cretVal', D],
      ['Authorization: Digest response= R3spS3cretVal, nc = 1 done', `${D} done`],
      // A backslash-escaped quote in a value, also inside a JSON string (`\"` becomes `\\\"`).
      ['Authorization: Digest username="a\\"b, c", response="deadbeefcafe1234" -> 401', `${D} -> 401`],
      ['{"error":"Authorization: Digest username=\\"a\\\\\\"b c\\", response=\\"deadbeefcafe1234\\"","code":401}', `{"error":"${D}","code":401}`],
      ['{"Authorization":"Digest username=\\"u\\", nonce=\\"n0nce42\\"","x":"y"}', '{"Authorization":"Digest [redacted]","x":"y"}'],
      // Python dict repr: the header value sits in single quotes.
      [`{'Authorization': 'Digest username="u", response="deadbeefcafe1234"'}`, "{'Authorization': 'Digest [redacted]"],
    ]);
    // A stray quote earlier on the line (no JSON string actually open).
    expect(redactError('curl said "oops: Authorization: Digest username="u", response="R3spS3cretVal" -> 401')).not.toContain('R3spS3cretVal');
  });
});

// One rule ends an Authorization credential: the end of the enclosing double-quoted (JSON) string, or in
// plain text the last credential item. Whatever character follows the credential, no part of a secret
// may survive and a JSON text must stay valid JSON.
describe('Authorization credential masking over every follower and context', () => {
  const FOLLOWERS = ['\\', '"', "'", ')', ']', '.', ',', ';', '-', ' ', '\n', '\\"', '"}', "\"}'", '""', '). retrying'];
  const CREDENTIALS: { name: string; scheme: string; credential: string; secrets: string[] }[] = [
    { name: 'Bearer', scheme: 'Bearer', credential: 'eyJhbGciOiJIUzI1NiJ9.c2VjcmV0Sk3y.S1gnatur3XyZ', secrets: ['eyJhbGciOiJIUzI1NiJ9.c2VjcmV0Sk3y.S1gnatur3XyZ'] },
    { name: 'Basic with padding', scheme: 'Basic', credential: 'dXNlcjpwYXNzd29yZA==', secrets: ['dXNlcjpwYXNzd29yZA'] },
    { name: 'Basic without padding', scheme: 'Basic', credential: 'QWxhZGRpbjpvcGVuIHNlc2FtZQ', secrets: ['QWxhZGRpbjpvcGVuIHNlc2FtZQ'] },
    {
      name: 'Digest, quoted params', scheme: 'Digest',
      credential: 'username="u", realm="r", nonce="N0nceS3cretVal", qop=auth, nc=00000001, response="R3spS3cretVal"',
      secrets: ['N0nceS3cretVal', 'R3spS3cretVal'],
    },
    { name: 'Digest, unquoted params', scheme: 'Digest', credential: 'username=u, nonce=N0nceS3cretVal, response=R3spS3cretVal', secrets: ['N0nceS3cretVal', 'R3spS3cretVal'] },
  ];
  /** Every 6-character window of each secret: a partly masked secret leaks too. */
  const windows = (secrets: string[]) => secrets.flatMap((s) => Array.from({ length: s.length - 5 }, (_, i) => s.slice(i, i + 6)));

  it.each(CREDENTIALS)('$name, whatever follows it', ({ scheme, credential, secrets }) => {
    for (const follower of FOLLOWERS) {
      const value = `${scheme} ${credential}${follower}`;
      const header = `Authorization: ${value}`;
      const plain = [header, `${header} retrying`, `send failed: ${header} -> 401 Unauthorized`, `Proxy-Authorization: ${value} (retrying)`, `{'Authorization': '${value}'}`];
      const json = [
        JSON.stringify({ error: `bad header ${header}`, code: 401 }),
        JSON.stringify({ error: `${header} -> 401`, code: 401 }),
        JSON.stringify([header, 'next']),
        JSON.stringify({ Authorization: value, x: 'y' }),
        JSON.stringify({ headers: { 'Proxy-Authorization': value }, status: 407 }, null, 2),
        JSON.stringify(header),
      ];
      for (const input of [...plain, ...json]) {
        const out = redactError(input);
        for (const w of windows(secrets)) expect(out, `${JSON.stringify(input)} -> ${JSON.stringify(out)}`).not.toContain(w);
        expect(out).toContain('[redacted]');
        if (json.includes(input)) expect(() => JSON.parse(out), `${JSON.stringify(input)} -> ${JSON.stringify(out)}`).not.toThrow();
      }
    }
  });

  it('keeps JSON valid when a credential value holds quotes', () => {
    for (const input of [
      JSON.stringify({ secret: 'hunter2pw"x', a: 1 }),
      JSON.stringify({ error: 'login failed: password="hunter2pw" for bob', a: 1 }),
      JSON.stringify({ error: 'api_key=hunter2pw" rejected' }),
      JSON.stringify({ error: 'token hunter2pw3def456ghi"' }),
      JSON.stringify({ url: 'GET /x?h=Authorization%3A%20Basic%20hunter2pw"&y=1' }),
      JSON.stringify({ error: 'msg "oops password="hunter2pw" rejected', a: 1 }),
      JSON.stringify({ error: 'he said "hi; Authorization: Bearer "hunter2pw" and api_key="hunter2pw"' }),
      JSON.stringify(['Bearer "hunter2pw"', 'Authorization: Token "hunter2pw"']),
    ]) {
      const out = redactError(input);
      expect(out, input).not.toContain('hunter2pw');
      expect(() => JSON.parse(out), `${input} -> ${out}`).not.toThrow();
    }
    for (const [input, expected] of [
      [{ secret: 'hunter2pw"x', a: 1 }, '{"secret":"[redacted]","a":1}'],
      [{ error: 'bad Authorization: Bearer abcdefghijklmnop"', code: 401 }, '{"error":"bad Authorization: Bearer [redacted]","code":401}'],
      // A bare Bearer token (no Authorization header) stops before the `\` of a `\"` escape.
      [{ error: 'got Bearer abcdefghijklmnop" back' }, '{"error":"got Bearer [redacted]\\" back"}'],
      // A single-quoted value inside a JSON string ends where that string ends.
      [{ e: "password='hunter2pw", n: 1 }, `{"e":"password='[redacted]","n":1}`],
      [{ url: 'https://bob:hunter2"pw@example.com/r.git' }, '{"url":"https://bob:[redacted]@example.com/r.git"}'],
    ] as const) expect(redactError(JSON.stringify(input))).toBe(expected);
  });

  it('does not take the quote that closes a JSON string for the opening quote of a value', () => {
    // An empty value at the end of a JSON string: nothing to mask, the JSON stays as it is.
    for (const input of ['["password=","n"]', '{"msg":"bad Authorization: ","code":401}', '["token:"]', '["https://u:","b@c"]',
      '["Authorization: Bearer ","x"]', '{"Bearer ":12345678}', '{"m":"x \\"password=\\"","n":1}']) {
      expect(redactError(input), input).toBe(input);
    }
    // Outside a string a quote after the separator still opens the value.
    expect(redactError('{"password": "p@ss word", "user": "bob"}')).toBe('{"password": "[redacted]", "user": "bob"}');
  });
});

// A `"` stops masking only where it can close a string (the end, or whitespace , : ; . ) ] } ' after it):
// in valid JSON that is the only kind of unescaped quote inside a string. Any other `"` is a quoted value
// or a stray quote, so it never lets a credential through.
describe('quoted credentials and stray quotes in plain text', () => {
  it('masks a quoted credential after the scheme or key, also after an unbalanced quote', () => {
    for (const [input, expected] of [
      ["Authorization: Bearer 'Zq9S3cr3tVal'", 'Authorization: Bearer [redacted]'],
      ['Authorization: Token "abc123def456"', 'Authorization: Token [redacted]'],
      ['Authorization: Basic "dXNlcjpwYXNzd29yZA=="', 'Authorization: Basic [redacted]'],
      ['auth failed; Authorization: Bearer "Zq9S3cr3tVal", retrying', 'auth failed; Authorization: Bearer [redacted], retrying'],
      ['Proxy-Authorization: Bearer "Zq9S3cr3tVal" (retrying)', 'Proxy-Authorization: Bearer [redacted] (retrying)'],
      ["got Bearer 'Zq9S3cr3tVal' back", "got Bearer '[redacted]' back"],
      // The JSON-escaped form inside a JSON string.
      [JSON.stringify({ error: 'Authorization: Bearer "Zq9S3cr3tVal"', code: 401 }), '{"error":"Authorization: Bearer [redacted]","code":401}'],
      [JSON.stringify({ error: 'got Bearer "Zq9S3cr3tVal" back' }), '{"error":"got Bearer \\"[redacted]\\" back"}'],
      ['msg "oops password=hunter2 user=bob', 'msg "oops password=[redacted] user=bob'],
      ['login "failed: password="Zq9S3cr3tVal" rejected', 'login "failed: password="[redacted]" rejected'],
      ['""password":"Zq9S3cr3tVal', '""password":"[redacted]'],
      ["msg \"oops api_key='Zq9S3cr3tVal' end", "msg \"oops api_key='[redacted]' end"],
      // Over-masking accepted: after a stray quote the credential runs to where that "string" ends.
      ['he said "hi; Authorization: Bearer "Zq9S3cr3tVal" and password="hunter2pw"', 'he said "hi; Authorization: Bearer [redacted]'],
      ['retry "1 of 3": Authorization: Basic "dXNlcjpwYXNzd29yZA==", password=hunter2pw, api_key="k-123456"', 'retry "1 of 3": Authorization: Basic [redacted]'],
      ['msg "oops Bearer "Zq9S3cr3tVal" then token=abc123def456ghi', 'msg "oops Bearer "[redacted]" then token=[redacted]'],
      ['x "a" Authorization: Token "abc123def456" password="hunter2pw" done', 'x "a" Authorization: Token [redacted] done'],
    ] as const) expect(redactError(input), input).toBe(expected);
  });

  it('masks every stray-quote prefix, quoted credential and follower combination', () => {
    const prefixes = ['', 'msg "', 'msg "oops ', '"', '""', '"a" "', "it's ", 'x="', '\\"', 'login "failed: '];
    const credentials = [
      'Authorization: Bearer "Zq9S3cr3tVal"', "Authorization: Bearer 'Zq9S3cr3tVal'", 'Authorization: Bearer \\"Zq9S3cr3tVal\\"',
      'Authorization: Token "Zq9S3cr3tVal"', 'Authorization: Digest username="u", response="Zq9S3cr3tVal"',
      'password=Zq9S3cr3tVal', 'password="Zq9S3cr3tVal"', "password='Zq9S3cr3tVal'", 'api_key="Zq9S3cr3tVal"',
      'API_KEY: "Zq9S3cr3tVal"', 'Bearer "Zq9S3cr3tVal"',
    ];
    const followers = ['', '"', '" rejected', ' rejected', ', retrying', '")', '"x', '\\', ' and password=Zq9S3cr3tVal'];
    for (const p of prefixes) for (const c of credentials) for (const f of followers) {
      const input = `${p}${c}${f}`;
      const out = redactError(input);
      for (const w of ['Zq9S3c', 'S3cr3t', 'cr3tVa', '3tVal']) expect(out, `${JSON.stringify(input)} -> ${JSON.stringify(out)}`).not.toContain(w);
    }
  });
});

describe('tester adversarial inputs for quoted credentials (task-2.6 QA)', () => {
  const SECRET = 'Zq9S3cr3tVal';
  it('masks quoted, escaped and doubled-quote credentials and keys after earlier quotes', () => {
    for (const input of [
      'Authorization: Bearer \\"Zq9S3cr3tVal\\"',
      'Authorization: Bearer ""Zq9S3cr3tVal""',
      'Authorization: Bearer   "Zq9S3cr3tVal"',
      'Authorization = Bearer "Zq9S3cr3tVal"',
      'Proxy-Authorization: Basic Zq9S3cr3tVal',
      'got "x Authorization: Bearer "Zq9S3cr3tVal" ok',
      'he said "no" then "maybe password="Zq9S3cr3tVal"',
      'failed "connect" password="Zq9S3cr3tVal"',
      '"oops api_key=Zq9S3cr3tVal" next',
      'x"y password = "Zq9S3cr3tVal"',
      'x"y "password": "Zq9S3cr3tVal"',
      'x"y https://u:Zq9S3cr3tVal@host/',
    ]) {
      const out = redactError(input);
      expect(out, `${JSON.stringify(input)} -> ${JSON.stringify(out)}`).not.toContain(SECRET);
    }
  });

  it('keeps nested command lines inside JSON valid while masking them', () => {
    for (const value of [
      'curl -H "Authorization: Bearer Zq9S3cr3tVal" x',
      'run password="Zq9S3cr3tVal"',
      'mysql --password=Zq9S3cr3tVal',
      'auth "x" password=Zq9S3cr3tVal, retry',
    ]) {
      for (const input of [JSON.stringify({ cmd: value }), JSON.stringify({ cmd: value }, null, 2)]) {
        const out = redactError(input);
        expect(out, input).not.toContain(SECRET);
        expect(() => JSON.parse(out), `${input} -> ${out}`).not.toThrow();
      }
    }
  });
});
