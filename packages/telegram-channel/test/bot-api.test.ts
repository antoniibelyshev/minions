// The shared Bot API client (task-67.2): error mapping, token redaction, 429 retry and the persisted offset. A fake
// fetch only; no network and no real token.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotApi, FileTooLargeError, isParseEntitiesError, MESSAGE_MAX_CHARS, nextOffset, OffsetFile, splitMessage } from '../src/bot-api.js';
import { ChannelError } from '../src/util/errors.js';

const TOKEN = '123456789:AAHfaketokenfaketokenfaketoken_-1234';
const ERRORS = {
  auth: { message: 'token rejected', hint: 'store it again' },
  conflict: { message: 'another poller', hint: 'stop it' },
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function api(answers: (() => Response | Promise<Response>)[]) {
  const urls: string[] = [];
  const slept: number[] = [];
  const f = (async (url: string | URL | Request) => {
    urls.push(String(url));
    const next = answers.shift();
    if (!next) throw new Error('no more answers');
    return next();
  }) as typeof fetch;
  return { urls, slept, api: new BotApi({ token: TOKEN, fetch: f, errors: ERRORS, sleep: async (ms) => { slept.push(ms); } }) };
}

const fails = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as ChannelError; } throw new Error('did not throw'); };

describe('BotApi error mapping', () => {
  it('maps 401 and 404 to AUTH_REQUIRED and 409 to CONFLICT with the caller wording', async () => {
    for (const status of [401, 404]) {
      const e = await fails(api([() => json(status, { ok: false })]).api.call('getMe', {}));
      expect(e.code).toBe('AUTH_REQUIRED');
      expect(e.message).toBe('token rejected');
      expect(e.hint).toBe('store it again');
    }
    const c = await fails(api([() => json(409, { ok: false, description: 'Conflict: terminated by other getUpdates request' })]).api.call('getUpdates', {}));
    expect(c.code).toBe('CONFLICT');
    expect(c.message).toBe('another poller');
  });

  it('maps 429 to NETWORK_RETRYABLE with retryAfterMs, and callRetry waits once then succeeds', async () => {
    const e = await fails(api([() => json(429, { ok: false, description: 'Too Many Requests', parameters: { retry_after: 3 } })]).api.call('sendMessage', {}));
    expect(e.code).toBe('NETWORK_RETRYABLE');
    expect(e.details).toEqual({ retryAfterMs: 3000 });
    const r = api([() => json(429, { ok: false, parameters: { retry_after: 2 } }), () => json(200, { ok: true, result: { message_id: 7 } })]);
    expect(await r.api.sendMessage(1, 'hi')).toBe(7);
    expect(r.slept).toEqual([2000]);
  });

  it('does not wait out a 429 longer than 30 s', async () => {
    const r = api([() => json(429, { ok: false, parameters: { retry_after: 60 } })]);
    const e = await fails(r.api.callRetry('sendMessage', {}));
    expect(e.details).toEqual({ retryAfterMs: 60_000 });
    expect(r.slept).toEqual([]);
  });

  it('never puts the token in an error message (fetch failure, Telegram description)', async () => {
    const net = await fails(api([() => { throw new Error(`connect ECONNREFUSED https://api.telegram.org/bot${TOKEN}/getMe`); }]).api.call('getMe', {}));
    expect(net.code).toBe('NETWORK_RETRYABLE');
    expect(net.message).not.toContain(TOKEN);
    expect(net.message).not.toContain('AAHfaketoken');
    const bad = await fails(api([() => json(400, { ok: false, description: `Bad Request: bot${TOKEN} broke` })]).api.call('sendMessage', {}));
    expect(bad.message).toContain('returned 400');
    expect(bad.message).not.toContain('AAHfaketoken');
    expect(new BotApi({ token: TOKEN, errors: ERRORS }).redact(`x ${TOKEN} y`)).not.toContain('AAHfaketoken');
  });

  it('sends the token only in the URL path and a reply as reply_parameters', async () => {
    let body: Record<string, unknown> = {};
    const f = (async (_u: string | URL | Request, init?: RequestInit) => { body = JSON.parse(String(init?.body)); return json(200, { ok: true, result: { message_id: 9 } }); }) as typeof fetch;
    const a = new BotApi({ token: TOKEN, fetch: f, errors: ERRORS });
    await a.sendMessage(42, 'hello', { replyTo: 5 });
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(body).toMatchObject({ chat_id: 42, text: 'hello', reply_parameters: { message_id: 5 } });
  });
});

describe('BotApi file downloads', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  /** A body that streams `chunks` without a Content-Length header. */
  const stream = (chunks: Uint8Array[]) => new Response(new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(x); c.close(); } }), { status: 200 });

  it('getFile calls the Bot API; downloadFile fetches the file URL and writes the bytes 0600', async () => {
    dir = mkdtempSync(join(tmpdir(), 'tg-dl-'));
    const r = api([() => json(200, { ok: true, result: { file_id: 'F', file_size: 5, file_path: 'photos/file_1.jpg' } }), () => stream([new TextEncoder().encode('he'), new TextEncoder().encode('llo')])]);
    expect(await r.api.getFile('F')).toEqual({ file_id: 'F', file_size: 5, file_path: 'photos/file_1.jpg' });
    const dest = join(dir, '7-photo.jpg');
    expect(await r.api.downloadFile('photos/file_1.jpg', dest, 100)).toBe(5);
    expect(r.urls).toEqual([`https://api.telegram.org/bot${TOKEN}/getFile`, `https://api.telegram.org/file/bot${TOKEN}/photos/file_1.jpg`]);
    expect(readFileSync(dest, 'utf8')).toBe('hello');
    expect(statSync(dest).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(['7-photo.jpg']);
  });

  it('refuses a file over the cap by Content-Length and aborts one that streams past it, leaving no file', async () => {
    dir = mkdtempSync(join(tmpdir(), 'tg-dl-'));
    const dest = join(dir, 'x');
    const big = await fails(api([() => new Response('0123456789', { status: 200, headers: { 'content-length': '10' } })]).api.downloadFile('documents/a', dest, 5));
    expect(big).toBeInstanceOf(FileTooLargeError);
    expect((big as FileTooLargeError).bytes).toBe(10);
    const streamed = await fails(api([() => stream([new Uint8Array(4), new Uint8Array(4)])]).api.downloadFile('documents/a', dest, 5));
    expect(streamed).toBeInstanceOf(FileTooLargeError);
    expect((streamed as FileTooLargeError).bytes).toBe(8);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('never puts the token in a download error (fetch failure, HTTP status); 401 is AUTH_REQUIRED', async () => {
    dir = mkdtempSync(join(tmpdir(), 'tg-dl-'));
    const net = await fails(api([() => { throw new Error(`request to https://api.telegram.org/file/bot${TOKEN}/photos/f.jpg failed`); }]).api.downloadFile('photos/f.jpg', join(dir, 'f'), 100));
    expect(net.code).toBe('NETWORK_RETRYABLE');
    expect(net.message).toContain('could not download the Telegram file');
    expect(net.message).not.toContain('AAHfaketoken');
    const missing = await fails(api([() => json(404, { ok: false, description: 'Not Found' })]).api.downloadFile('photos/f.jpg', join(dir, 'f'), 100));
    expect(missing).toMatchObject({ code: 'NETWORK_RETRYABLE', message: 'Telegram file download returned 404' });
    expect((await fails(api([() => json(401, { ok: false })]).api.downloadFile('photos/f.jpg', join(dir, 'f'), 100))).code).toBe('AUTH_REQUIRED');
    expect((await fails(api([() => json(400, { ok: false, description: `bad file bot${TOKEN}` })]).api.getFile('F'))).message).not.toContain('AAHfaketoken');
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('OffsetFile', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('persists the offset per bot with 0600 and ignores a file of another bot', async () => {
    dir = mkdtempSync(join(tmpdir(), 'tg-offset-'));
    const path = join(dir, 'state', 'offset.json');
    const o = new OffsetFile(path, '123456789');
    expect(await o.load()).toBeUndefined();
    await o.save(41);
    expect(await o.load()).toBe(41);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'state')).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, botId: '123456789', offset: 41 });
    expect(await new OffsetFile(path, '987654321').load()).toBeUndefined();
    writeFileSync(path, '{"version":2}');
    await expect(o.load()).rejects.toThrow();
  });

  it('rejects a malformed offset file with INVALID_CONFIG listing every field (the texts of the former zod schema)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'tg-offset-'));
    const path = join(dir, 'offset.json');
    const o = new OffsetFile(path, '123456789');
    writeFileSync(path, JSON.stringify({ version: 2, botId: 1, offset: 1.5, extra: true }));
    const e = await fails(o.load());
    expect(e).toBeInstanceOf(ChannelError);
    expect(e.code).toBe('INVALID_CONFIG');
    expect(e.message).toBe(`Invalid configuration in ${path}:\n  - version: Invalid input: expected 1\n  - botId: Invalid input: expected string, received number\n`
      + '  - offset: Invalid input: expected int, received number\n  - extra: unknown field');
    expect(e.hint).toBe('Fix the listed fields; unknown fields are rejected.');
    writeFileSync(path, JSON.stringify({ version: 1, botId: 'x', offset: -1 }));
    expect((await fails(o.load())).message).toMatch(/offset: Too small: expected number to be >=0$/);
    writeFileSync(path, '[]');
    expect((await fails(o.load())).message).toMatch(/\(root\): Invalid input: expected object, received array$/);
    writeFileSync(path, '{');
    expect((await fails(o.load())).message).toMatch(/\(root\): not valid JSON/);
  });

  it('nextOffset is the highest update id + 1 and never goes back', () => {
    expect(nextOffset(undefined, [{ update_id: 5 }, { update_id: 3 }])).toBe(6);
    expect(nextOffset(10, [{ update_id: 3 }])).toBe(10);
    expect(nextOffset(10, [])).toBe(10);
  });
});

describe('splitMessage (task-175)', () => {
  it('keeps text up to the limit whole, exactly at the limit too', () => {
    expect(splitMessage('short')).toEqual(['short']);
    const exact = 'x'.repeat(MESSAGE_MAX_CHARS);
    expect(splitMessage(exact)).toEqual([exact]);
    expect(splitMessage('')).toEqual(['']);
  });

  it('prefers a paragraph break in the second half, else the last line break', () => {
    const a = 'a'.repeat(60); const b = 'b'.repeat(20); const c = 'c'.repeat(15);
    expect(splitMessage(`${a}\n\n${b}\n${c}`, 100)).toEqual([`${a}\n\n${b}\n${c}`]);
    // Over the limit: the paragraph break at 60 (second half of 100) wins over the later line break.
    expect(splitMessage(`${a}\n\n${b}\n${c}${'d'.repeat(10)}`, 100)).toEqual([a, `${b}\n${c}${'d'.repeat(10)}`]);
    // A paragraph break early in the window loses to the last line break.
    const early = `${'e'.repeat(10)}\n\n${'f'.repeat(70)}\n${'g'.repeat(40)}`;
    expect(splitMessage(early, 100)).toEqual([`${'e'.repeat(10)}\n\n${'f'.repeat(70)}`, 'g'.repeat(40)]);
  });

  it('cuts a single very long line hard at the limit, never inside a surrogate pair, dropping nothing', () => {
    const line = 'x'.repeat(250);
    expect(splitMessage(line, 100)).toEqual(['x'.repeat(100), 'x'.repeat(100), 'x'.repeat(50)]);
    const emoji = `${'y'.repeat(99)}😀${'z'.repeat(10)}`;
    const parts = splitMessage(emoji, 100);
    expect(parts).toEqual(['y'.repeat(99), `😀${'z'.repeat(10)}`]);
    expect(parts.join('')).toBe(emoji);
  });

  it('every chunk of a long mixed text fits and nothing but break whitespace is lost', () => {
    const text = Array.from({ length: 300 }, (_, i) => (i % 7 === 0 ? '' : `line ${i} ${'w'.repeat(i % 50)}`)).join('\n') + 'q'.repeat(9000);
    const parts = splitMessage(text);
    expect(parts.every((p) => p.length > 0 && p.length <= MESSAGE_MAX_CHARS)).toBe(true);
    expect(parts.join('').replace(/\s+/g, '')).toBe(text.replace(/\s+/g, ''));
  });
});

describe('BotApi.sendMessage limit', () => {
  it('sends the text as given up to Telegram\'s 4096 and cuts hard beyond, with no note', async () => {
    const bodies: string[] = [];
    const f = (async (_url: string | URL | Request, init?: RequestInit) => { bodies.push(JSON.parse(String(init!.body)).text); return json(200, { ok: true, result: { message_id: 1 } }); }) as typeof fetch;
    const b = new BotApi({ token: TOKEN, fetch: f, errors: ERRORS, sleep: async () => undefined });
    await b.sendMessage(1, 'a'.repeat(4096));
    await b.sendMessage(1, 'b'.repeat(5000));
    expect(bodies).toEqual(['a'.repeat(4096), 'b'.repeat(4096)]);
  });

  it('sets parse_mode HTML only when asked; a "can\'t parse entities" 400 is recognised by its description', async () => {
    const bodies: Record<string, unknown>[] = [];
    const f = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
      bodies.push(body);
      return body.parse_mode ? json(400, { ok: false, description: "Bad Request: can't parse entities: Can't find end tag corresponding to start tag \"b\"" }) : json(200, { ok: true, result: { message_id: 1 } });
    }) as typeof fetch;
    const b = new BotApi({ token: TOKEN, fetch: f, errors: ERRORS, sleep: async () => undefined });
    expect(await b.sendMessage(1, 'plain')).toBe(1);
    const e = await fails(b.sendMessage(1, '<b>x', { html: true }));
    expect(bodies.map((x) => x.parse_mode)).toEqual([undefined, 'HTML']);
    expect(e.code).toBe('NETWORK_RETRYABLE');
    expect(isParseEntitiesError(e)).toBe(true);
    expect(isParseEntitiesError(new ChannelError('NETWORK_RETRYABLE', 'Telegram Bot API sendMessage returned 400: Bad Request: chat not found'))).toBe(false);
    expect(isParseEntitiesError(new Error("can't parse entities"))).toBe(false);
  });
});

describe('BotApi file uploads (task-177)', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  /** A fake fetch keeping every request's URL, headers and multipart fields (the file as its name, type and text). */
  function uploads(answers: (() => Response)[]) {
    const reqs: { url: string; contentType: string | undefined; fields: Record<string, unknown> }[] = [];
    const f = (async (url: string | URL | Request, init?: RequestInit) => {
      const form = init!.body as FormData;
      expect(form).toBeInstanceOf(FormData);
      const fields: Record<string, unknown> = {};
      for (const [k, v] of form.entries()) fields[k] = typeof v === 'string' ? v : { name: v.name, text: await v.text() };
      reqs.push({ url: String(url), contentType: (init!.headers as Record<string, string> | undefined)?.['content-type'], fields });
      const next = answers.shift();
      if (!next) throw new Error(`fetch failed for ${String(url)}`);
      return next();
    }) as typeof fetch;
    const slept: number[] = [];
    return { reqs, slept, api: new BotApi({ token: TOKEN, fetch: f, errors: ERRORS, sleep: async (ms) => { slept.push(ms); } }) };
  }

  it('sendPhoto and sendDocument post multipart/form-data with chat_id, reply_parameters and the file read at send time', async () => {
    dir = mkdtempSync(join(tmpdir(), 'tg-upload-'));
    writeFileSync(join(dir, 'shot.png'), 'first');
    const u = uploads([() => json(200, { ok: true, result: { message_id: 9 } }), () => json(200, { ok: true, result: { message_id: 10 } })]);
    writeFileSync(join(dir, 'shot.png'), 'PNGDATA');
    expect(await u.api.sendPhoto(42, join(dir, 'shot.png'), { replyTo: 7 })).toBe(9);
    writeFileSync(join(dir, 'run.log'), 'log line');
    expect(await u.api.sendDocument('42', join(dir, 'run.log'))).toBe(10);
    expect(u.reqs[0]).toEqual({
      url: `https://api.telegram.org/bot${TOKEN}/sendPhoto`, contentType: undefined,
      fields: { chat_id: '42', reply_parameters: JSON.stringify({ message_id: 7, allow_sending_without_reply: true }), photo: { name: 'shot.png', text: 'PNGDATA' } },
    });
    expect(u.reqs[1]!.url.endsWith('/sendDocument')).toBe(true);
    expect(u.reqs[1]!.fields).toEqual({ chat_id: '42', document: { name: 'run.log', text: 'log line' } });
  });

  it('maps errors like a JSON call, waits out one 429, never leaks the token, and names a missing file', async () => {
    dir = mkdtempSync(join(tmpdir(), 'tg-upload-'));
    const p = join(dir, 'a.txt');
    writeFileSync(p, 'x');
    expect((await fails(uploads([() => json(401, { ok: false })]).api.sendDocument(1, p))).code).toBe('AUTH_REQUIRED');
    expect((await fails(uploads([() => json(409, { ok: false })]).api.sendDocument(1, p))).code).toBe('CONFLICT');
    const bad = await fails(uploads([() => json(400, { ok: false, description: `Bad Request: bot${TOKEN} file is empty` })]).api.sendDocument(1, p));
    expect(bad.code).toBe('NETWORK_RETRYABLE');
    expect(bad.message).toContain('sendDocument returned 400');
    expect(bad.message).not.toContain(TOKEN);
    const net = await fails(uploads([]).api.sendPhoto(1, p));
    expect(net.code).toBe('NETWORK_RETRYABLE');
    expect(net.message).not.toContain(TOKEN);
    const r = uploads([() => json(429, { ok: false, parameters: { retry_after: 2 } }), () => json(200, { ok: true, result: { message_id: 3 } })]);
    expect(await r.api.sendDocument(1, p)).toBe(3);
    expect(r.slept).toEqual([2000]);
    expect(r.reqs).toHaveLength(2);
    const missing = await fails(uploads([]).api.sendDocument(1, join(dir, 'gone.txt')));
    expect(missing.code).toBe('PRECONDITION');
    expect(missing.message).toBe('could not read gone.txt: ENOENT');
  });
});
