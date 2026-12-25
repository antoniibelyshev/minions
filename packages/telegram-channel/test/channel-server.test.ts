// The minions-owned channel server (task-67.2, phase 1) with a fake Bot API (an injected fetch behind the real BotApi)
// and a fake MCP client (paired streams through serveStdio). No network, no real token, no claude session.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BotApi, type TelegramUpdate } from '../src/bot-api.js';
import {
  acquireChannelLock, channelBotErrors, ChannelServer, coordinatorEligible, NOT_ACTIVE, OTHER_POLLER, readChannelToken, serveStdio, type ChannelProc,
} from '../src/channel/server.js';
import { DEFAULT_HINTS, resolveConfig, type ChannelConfigInput } from '../src/config.js';

const TOKEN = '123456789:AAHfaketokenfaketokenfaketoken_-1234';
const BOT_ID = '123456789';
const OWNER = 4242;
const STRANGER = 777;
const LAUNCH = 'launch-1';
const WRAPPER = 300;
const CLAUDE = 400;
const SELF = 500;

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tg-channel-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A file the fake Bot API serves: getFile answers with its size and path (or `getFile` as an error status), the file URL with its bytes (or throws). */
interface FakeFile { size?: number; path?: string; bytes?: string; getFile?: number; fetchThrows?: boolean }

type Answer = TelegramUpdate[] | number | { status: number; description?: string; retryAfter?: number } | 'network';
/** A queued answer that is no batch: an HTTP error, or no connection (whose message holds the token). */
function failure(a: Exclude<Answer, TelegramUpdate[]>) {
  if (a === 'network') throw new TypeError(`fetch failed for https://api.telegram.org/bot${TOKEN}/x`);
  const { status, description, retryAfter } = typeof a === 'number' ? { status: a, description: 'Conflict' } as { status: number; description?: string; retryAfter?: number } : a;
  return json(status, { ok: false, description: description ?? `status ${status}`, ...(retryAfter ? { parameters: { retry_after: retryAfter } } : {}) });
}

/**
 * The fake Bot API: getUpdates answers queued batches or failures (then nothing); sendMessage returns ids, or fails as
 * `failSends` says (undefined: answers normally); getFile and the file URL serve `files` by file_id. `rejectHtml.left`
 * HTML sends are answered 400 "can't parse entities" (or `rejectHtml.description`).
 */
function fakeBot(queue: Answer[] = [], files: Record<string, FakeFile> = {}) {
  const calls: { url: string; method: string; body: Record<string, any> }[] = [];
  const failSends: (Exclude<Answer, TelegramUpdate[]> | undefined)[] = [];
  const apiSleeps: number[] = [];
  let nextId = 100;
  const rejectHtml = { left: 0, description: "Bad Request: can't parse entities: Unsupported start tag \"x\" at byte offset 3" };
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes('/file/bot')) {
      const file = Object.values(files).find((x) => x.path && String(url).endsWith(`/${x.path}`));
      calls.push({ url: String(url), method: 'file', body: {} });
      if (!file) return json(404, { ok: false, description: 'Not Found' });
      if (file.fetchThrows) throw new Error(`fetch failed: ${String(url)}`);
      return new Response(file.bytes ?? 'x');
    }
    const method = String(url).split('/').pop()!;
    // A multipart upload (sendPhoto / sendDocument): its string fields, the file as its name and text.
    const body = init?.body instanceof FormData
      ? Object.fromEntries(await Promise.all([...init.body.entries()].map(async ([k, v]) => [k, typeof v === 'string' ? v : { name: v.name, text: await v.text() }])))
      : init?.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    calls.push({ url: String(url), method, body });
    if (method === 'sendMessage' && body.parse_mode === 'HTML' && rejectHtml.left > 0) { rejectHtml.left--; return json(400, { ok: false, description: rejectHtml.description }); }
    const failed = method === 'sendMessage' ? failSends.shift() : undefined;
    if (failed !== undefined) return failure(failed);
    if (method === 'sendMessage' || method === 'sendPhoto' || method === 'sendDocument') return json(200, { ok: true, result: { message_id: nextId++ } });
    if (method === 'sendPoll') return json(200, { ok: true, result: { message_id: nextId++, poll: { id: `poll-${nextId - 1}` } } });
    if (method === 'getFile') {
      const file = files[body.file_id as string];
      if (!file || file.getFile) return json(file?.getFile ?? 400, { ok: false, description: `Bad Request: file not found (bot${TOKEN})` });
      return json(200, { ok: true, result: { file_id: body.file_id, ...(file.size !== undefined ? { file_size: file.size } : {}), ...(file.path ? { file_path: file.path } : {}) } });
    }
    if (method === 'getUpdates') {
      const next = queue.shift();
      if (next === undefined) return json(200, { ok: true, result: [] });
      if (!Array.isArray(next)) return failure(next);
      return json(200, { ok: true, result: next });
    }
    return json(200, { ok: true, result: true });
  }) as typeof fetch;
  return { calls, queue, rejectHtml, failSends, apiSleeps, api: new BotApi({ token: TOKEN, fetch: f, errors: channelBotErrors(DEFAULT_HINTS), sleep: async (ms) => { apiSleeps.push(ms); } }), sends: () => calls.filter((c) => c.method === 'sendMessage') };
}

interface P { cmd: string; parent: number; start: string; alive?: boolean }
/** A process table: the wrapper, the coordinator claude, this server as its child. */
function fakeProc(extra: Record<number, P> = {}) {
  const table: Record<number, P> = {
    [WRAPPER]: { cmd: 'node /usr/local/bin/minions coordinator run', parent: 1, start: 'w' },
    [CLAUDE]: { cmd: 'claude --dangerously-load-development-channels server:minions-telegram', parent: WRAPPER, start: 'c' },
    [SELF]: { cmd: 'node /usr/local/bin/minions telegram channel serve', parent: CLAUDE, start: 's' },
    ...extra,
  };
  const killed: [number, string][] = [];
  const proc: ChannelProc = {
    alive: (pid) => !!table[pid] && table[pid]!.alive !== false,
    cmdline: (pid) => table[pid]?.cmd ?? null,
    parentOf: (pid) => table[pid]?.parent ?? null,
    startTime: (pid) => table[pid]?.start ?? null,
    kill: (pid, s) => { killed.push([pid, s]); },
  };
  return { table, proc, killed };
}

/** A second server of the coordinator, and an official plugin server (900) under a nested `claude -p`. */
const stray = () => fakeProc({
  600: { cmd: 'node /usr/local/bin/minions telegram channel serve', parent: CLAUDE, start: 's2' },
  700: { cmd: 'bash', parent: CLAUDE, start: 'b' }, 800: { cmd: 'claude -p hi', parent: 700, start: 'n' },
  900: { cmd: 'bun server.ts', parent: 800, start: 'stray' },
});

/**
 * A server as minions runs it (coordinatorEligible, server name minions-telegram); `config` overrides options and
 * `plain` drops the eligibility hook (the plain-claude default: first live session wins).
 */
function server(bot: ReturnType<typeof fakeBot>, o: { launchId?: string | undefined; record?: { pid: number; launchId?: string } | null; proc?: ReturnType<typeof fakeProc>; selfPid?: number; config?: ChannelConfigInput; plain?: boolean } = {}) {
  const proc = o.proc ?? fakeProc();
  const logs: string[] = [];
  const slept: number[] = [];
  const seen: { content: string; meta: Record<string, string> }[] = [];
  const eligible = coordinatorEligible({
    launchId: 'launchId' in o ? o.launchId : LAUNCH, proc: proc.proc,
    readLaunch: async () => (o.record === undefined ? { pid: WRAPPER, launchId: LAUNCH } : o.record),
  });
  const s = new ChannelServer({
    config: resolveConfig({ stateDir: dir, serverName: 'minions-telegram', ...o.config }, {}),
    api: bot.api, botId: BOT_ID, ...(o.plain ? {} : { eligible }),
    proc: proc.proc, selfPid: o.selfPid ?? SELF, log: (l) => logs.push(l), sleep: async (ms) => { slept.push(ms); }, random: () => 1,
    newCode: () => 'abc123', now: () => Date.parse('2026-10-29T12:00:00Z'),
  });
  s.onNotification((n) => seen.push(n));
  return { s, bot, logs, slept, seen, proc };
}

/** An active server with the owner allowlisted; `queue` is what getUpdates answers. */
async function active(queue: Answer[] = [], o: Parameters<typeof server>[1] = {}) {
  ownerAccess();
  const t = server(fakeBot(queue), o);
  await t.s.activate();
  return t;
}

const writeAccess = (v: unknown) => writeFileSync(join(dir, 'access.json'), JSON.stringify(v));
const ownerAccess = (dmPolicy = 'allowlist') => writeAccess({ dmPolicy, allowFrom: [String(OWNER)], groups: {}, pending: {} });
const dm = (update_id: number, text: string, o: { from?: number; reply?: TelegramUpdate['message']; quote?: string; type?: string; edited?: boolean } = {}): TelegramUpdate => ({
  update_id, [o.edited ? 'edited_message' : 'message']: {
    message_id: 1000 + update_id, date: 1_800_000_000, text, from: { id: o.from ?? OWNER, username: 'owner' }, chat: { id: o.from ?? OWNER, type: o.type ?? 'private' },
    ...(o.reply ? { reply_to_message: o.reply } : {}), ...(o.quote ? { quote: { text: o.quote, is_manual: true } } : {}),
  },
});

/** The fake MCP client: writes requests to the server's stdin, collects every line it writes to stdout. */
function mcpClient(s: ChannelServer) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: any[] = [];
  let buf = '';
  output.on('data', (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const done = serveStdio(s, input, output);
  let id = 0;
  const request = async (method: string, params?: unknown) => {
    const myId = ++id;
    input.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, ...(params ? { params } : {}) }) + '\n');
    for (let t = 0; t < 200; t++) {
      const r = lines.find((l) => l.id === myId);
      if (r) return r;
      await new Promise((res) => setTimeout(res, 2));
    }
    throw new Error(`no answer to ${method}`);
  };
  const notify = (method: string) => { input.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'); };
  const close = async () => { input.end(); await done; };
  return { request, notify, close, lines, notifications: () => lines.filter((l) => l.method === 'notifications/claude/channel') };
}

describe('main message flow', () => {
  it('handshake, inbound owner message, reply with reply_to and ref, then the owner replying to that message gets reply_to_ref', async () => {
    ownerAccess();
    const bot = fakeBot([[dm(1, 'deploy?')]]);
    const { s } = server(bot);
    expect(await s.activate()).toEqual({ active: true });
    const c = mcpClient(s);
    const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    expect(init.result.capabilities.experimental).toEqual({ 'claude/channel': {} });
    expect(init.result.serverInfo.name).toBe('minions-telegram');
    c.notify('notifications/initialized');
    expect((await c.request('tools/list')).result.tools.map((t: { name: string }) => t.name)).toEqual(['reply', 'poll', 'close_poll']);

    expect(await s.pollOnce()).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    expect(c.notifications()).toHaveLength(1);
    expect(c.notifications()[0].params).toMatchObject({ content: 'deploy?', meta: { chat_id: String(OWNER), message_id: '1001', user_id: String(OWNER) } });

    const r = await c.request('tools/call', { name: 'reply', arguments: { text: 'Deployed.', reply_to: '1001', ref: '#58' } });
    expect(r.result).toEqual({ content: [{ type: 'text', text: 'sent (id: 100)' }] });
    const sent = bot.sends().at(-1)!.body;
    expect(sent).toMatchObject({ chat_id: String(OWNER), text: 'Deployed.\n\nref: #58', reply_parameters: { message_id: 1001 } });
    expect(statSync(join(dir, 'channel-messages.json')).mode & 0o777).toBe(0o600);
    // The map keeps the text without the ref footer, for replies where Telegram omits reply_to_message.text.
    expect(JSON.parse(readFileSync(join(dir, 'channel-messages.json'), 'utf8')).messages).toMatchObject([{ messageId: 100, ref: '58', textHead: 'Deployed.' }]);

    // Telegram sends the replied message back; the quoted part and the ref come from the message map.
    bot.queue.push([dm(2, 'and staging?', { reply: { message_id: 100, text: 'Deployed.\n\nref: #58', from: { id: Number(BOT_ID), is_bot: true } }, quote: 'Deployed.' })]);
    await s.pollOnce();
    await new Promise((r2) => setTimeout(r2, 5));
    expect(c.notifications()[1].params.meta).toMatchObject({
      reply_to_message_id: '100', reply_to_from: 'bot', reply_to_text: 'Deployed.', quote: 'partial', reply_to_ref: '58',
    });
    // The token never reaches the MCP client.
    expect(JSON.stringify(c.lines)).not.toContain('AAHfaketoken');
    await c.close();
  });

  it('refuses a reply to a chat that is not allowlisted, and an unknown method gets -32601', async () => {
    const { s } = await active();
    const c = mcpClient(s);
    const r = await c.request('tools/call', { name: 'reply', arguments: { text: 'hi', chat_id: '777' } });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toMatch(/not allowlisted/);
    expect((await c.request('resources/list')).error.code).toBe(-32601);
    await c.close();
  });

  it('drops strangers and groups under allowlist; under pairing a stranger gets a code that lands in access.json', async () => {
    const { s, bot, seen } = await active([[dm(1, 'hi', { from: 777 }), dm(2, 'hi group', { type: 'group' })]]);
    await s.pollOnce();
    expect(seen).toEqual([]);
    expect(bot.sends()).toEqual([]);

    writeAccess({ dmPolicy: 'pairing', allowFrom: [String(OWNER)], groups: {}, pending: {} });
    bot.queue.push([dm(3, 'let me in', { from: 777 })]);
    await s.pollOnce();
    expect(seen).toEqual([]);
    expect(bot.sends()[0]!.body).toMatchObject({ chat_id: 777, text: expect.stringContaining('abc123') });
    const access = JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8'));
    expect(access.pending.abc123).toMatchObject({ senderId: '777', chatId: '777', replies: 1 });
    expect(statSync(join(dir, 'access.json')).mode & 0o777).toBe(0o600);
  });

  it('answers /status itself without forwarding it', async () => {
    const { s, bot, seen } = await active([[dm(1, '/status')]]);
    await s.pollOnce();
    expect(seen).toEqual([]);
    expect(bot.sends()[0]!.body.text).toMatch(/^Paired/);
  });

  it('persists the offset before handling, so a restarted server does not replay the batch', async () => {
    const { s, bot } = await active([[dm(7, 'one')]]);
    await s.pollOnce();
    expect(JSON.parse(readFileSync(join(dir, 'channel-offset.json'), 'utf8'))).toEqual({ version: 1, botId: BOT_ID, offset: 8 });
    await s.close();
    const again = server(bot);
    await again.s.activate();
    await again.s.pollOnce();
    expect(bot.calls.filter((c) => c.method === 'getUpdates').at(-1)!.body.offset).toBe(8);
  });
});

describe('coordinator wins, strays lose', () => {
  it('does not poll without the launch id, with another launch id, or under a foreign claude; tools say why', async () => {
    ownerAccess();
    for (const o of [{ launchId: undefined }, { record: { pid: WRAPPER, launchId: 'other' } }, { record: null }]) {
      const bot = fakeBot([[dm(1, 'x')]]);
      const { s } = server(bot, o);
      expect((await s.activate()).active).toBe(false);
      expect(await s.pollOnce()).toBe(false);
      expect(bot.calls).toEqual([]);
      const r = await s.callTool('reply', { text: 'hi' });
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain(NOT_ACTIVE);
    }
    // A nested `claude -p` under a worker's Bash under the coordinator claude: its nearest claude is not the coordinator's.
    const proc = fakeProc({ 700: { cmd: 'bash -c claude -p hi', parent: CLAUDE, start: 'b' }, 800: { cmd: 'claude -p hi', parent: 700, start: 'n' },
      900: { cmd: 'node minions telegram channel serve', parent: 800, start: 'x' } });
    const nested = server(fakeBot(), { proc, selfPid: 900 });
    expect(await nested.s.activate()).toEqual({ active: false, reason: 'this server was not started by the coordinator launch' });
    expect(existsSync(join(dir, 'channel.lock'))).toBe(false);
  });

  it('a live lock holder keeps the channel; a stale lock (dead or reused pid) is taken over', async () => {
    const proc = fakeProc({ 600: { cmd: 'node minions telegram channel serve', parent: CLAUDE, start: 'h' } });
    const path = join(dir, 'channel.lock');
    writeFileSync(path, JSON.stringify({ version: 1, pid: 600, start: 'h', launchId: LAUNCH, kills: 0 }));
    expect(await server(fakeBot(), { proc }).s.activate()).toEqual({ active: false, reason: 'channel.lock is held by pid 600' });
    // Same pid, other start time: the pid was reused, the lock is stale.
    writeFileSync(path, JSON.stringify({ version: 1, pid: 600, start: 'old', launchId: LAUNCH, kills: 0 }));
    expect(await acquireChannelLock(path, { pid: SELF, start: 's', launchId: LAUNCH }, proc.proc)).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(SELF);
  });
});

describe('409 handling', () => {
  const botPid = (pid: number) => writeFileSync(join(dir, 'bot.pid'), `${pid}\n`);

  it('a single 409 only retries after a bounded backoff', async () => {
    ownerAccess();
    const bot = fakeBot([409, [dm(1, 'after')]]);
    const { s, slept, proc } = server(bot, { proc: stray() });
    botPid(900);
    await s.activate();
    expect(await s.pollOnce()).toBe(true);
    expect(slept).toEqual([1000]);
    expect(await s.pollOnce()).toBe(true);
    expect(proc.killed).toEqual([]);
    expect(s.status.active).toBe(true);
  });

  it('three in a row stops a stray official server.ts once; a second run after the kill stops polling instead', async () => {
    ownerAccess();
    const bot = fakeBot([409, 409, 409, 409, 409, 409]);
    const { s, proc, slept } = server(bot, { proc: stray() });
    botPid(900);
    await s.activate();
    for (let i = 0; i < 3; i++) expect(await s.pollOnce()).toBe(true);
    expect(proc.killed).toEqual([[900, 'SIGTERM']]);
    expect(JSON.parse(readFileSync(join(dir, 'channel.lock'), 'utf8')).kills).toBe(1);
    expect(slept.every((ms) => ms <= 30_000)).toBe(true);
    expect(await s.pollOnce()).toBe(true);
    expect(await s.pollOnce()).toBe(true);
    expect(await s.pollOnce()).toBe(false);
    expect(proc.killed).toHaveLength(1);
    expect(s.status).toMatchObject({ active: false, reason: expect.stringContaining(OTHER_POLLER) });
    expect((await s.callTool('reply', { text: 'x' })).content[0]!.text).toContain(OTHER_POLLER);
  });

  it('never signals a pid whose argv is not an official server.ts (PID reuse) or one under the coordinator claude', async () => {
    ownerAccess();
    const reused = fakeProc({ 900: { cmd: 'vim notes.txt', parent: 1, start: 'v' } });
    const a = server(fakeBot([409, 409, 409]), { proc: reused });
    botPid(900);
    await a.s.activate();
    for (let i = 0; i < 2; i++) await a.s.pollOnce();
    expect(await a.s.pollOnce()).toBe(false);
    expect(reused.killed).toEqual([]);
    expect(a.s.status).toMatchObject({ active: false, reason: expect.stringContaining('not an official plugin server') });
    await a.s.close();

    const own = fakeProc({ 900: { cmd: 'bun server.ts', parent: CLAUDE, start: 'o' } });
    const b = server(fakeBot([409, 409, 409]), { proc: own });
    await b.s.activate();
    for (let i = 0; i < 3; i++) await b.s.pollOnce();
    expect(own.killed).toEqual([]);
  });

  it('401 stops polling with a reason and the token never reaches the log', async () => {
    ownerAccess();
    const { s, logs } = server(fakeBot([{ status: 400, description: `bad bot${TOKEN}` }, 401]));
    await s.activate();
    expect(await s.pollOnce()).toBe(true);
    expect(await s.pollOnce()).toBe(false);
    expect(s.status).toMatchObject({ active: false, reason: expect.stringContaining('rejected') });
    expect(logs.join('\n')).toContain('returned 400');
    expect(logs.join('\n')).not.toContain('AAHfaketoken');
  });
});

describe('polls and threaded replies (autonomy.md Decision 5)', () => {
  const answer = (update_id: number, poll_id: string, option_ids: number[], from = OWNER): TelegramUpdate =>
    ({ update_id, poll_answer: { poll_id, option_ids, user: { id: from, username: 'owner' } } });

  it('poll sends a non-anonymous sendPoll; the owner\'s vote and its retraction become notifications; close_poll stops it', async () => {
    const { s, bot, logs } = await active();
    const c = mcpClient(s);
    expect(JSON.stringify((await c.request('initialize', {})).result.instructions)).toMatch(/poll answer/);
    const r = await c.request('tools/call', { name: 'poll', arguments: { question: 'Ship which?', options: ['A', 'B', 'C'], multiple: true, reply_to: '77', ref: 'task-9' } });
    expect(JSON.parse(r.result.content[0].text)).toEqual({ poll_id: 'poll-100', message_id: 100 });
    expect(bot.calls.find((x) => x.method === 'sendPoll')!.body).toEqual({
      chat_id: String(OWNER), question: 'Ship which?', options: [{ text: 'A' }, { text: 'B' }, { text: 'C' }], is_anonymous: false, allows_multiple_answers: true,
      reply_parameters: { message_id: 77, allow_sending_without_reply: true },
    });
    expect(JSON.parse(readFileSync(join(dir, 'channel-messages.json'), 'utf8')).messages[0].poll).toEqual({ pollId: 'poll-100', question: 'Ship which?', options: ['A', 'B', 'C'] });

    bot.queue.push([answer(1, 'poll-100', [0, 2]), answer(2, 'poll-100', [], 777), answer(3, 'poll-unknown', [1]), answer(4, 'poll-100', [])]);
    await s.pollOnce();
    await new Promise((res) => setTimeout(res, 5));
    expect(bot.calls.find((x) => x.method === 'getUpdates')!.body.allowed_updates).toEqual(['message', 'edited_message', 'poll_answer']);
    const ns = c.notifications().map((n) => n.params);
    expect(ns).toHaveLength(2);
    expect(ns[0]).toMatchObject({
      content: '[poll answer] Ship which?: A; C',
      meta: { poll_id: 'poll-100', option_ids: '0,2', message_id: '100', reply_to_message_id: '100', reply_to_ref: 'task-9', user_id: String(OWNER) },
    });
    expect(ns[1]).toMatchObject({ content: '[poll answer] Ship which?: (vote retracted)', meta: { option_ids: '' } });
    expect(logs.join('\n')).toMatch(/dropped a poll answer: poll voter not allowlisted[\s\S]*dropped a poll answer: unknown poll/);

    expect((await c.request('tools/call', { name: 'close_poll', arguments: { poll_id: 'poll-100' } })).result.content[0].text).toMatch(/closed/);
    expect(bot.calls.find((x) => x.method === 'stopPoll')!.body).toEqual({ chat_id: String(OWNER), message_id: 100 });
    expect((await c.request('tools/call', { name: 'close_poll', arguments: { poll_id: 'nope' } })).result.isError).toBe(true);
    expect((await c.request('tools/call', { name: 'poll', arguments: { question: 'Q', options: ['only'] } })).result.content[0].text).toMatch(/2 to 10/);
    await c.close();
  });

  it('reply defaults reply_to to the owner\'s newest message (kept across a restart); an explicit reply_to wins; an edit does not move it back', async () => {
    const { s, bot } = await active([[dm(1, 'first'), dm(2, 'second')]]);
    await s.pollOnce();
    await s.callTool('reply', { text: 'ok' });
    expect(bot.sends().at(-1)!.body.reply_parameters).toEqual({ message_id: 1002, allow_sending_without_reply: true });
    bot.queue.push([{ update_id: 3, edited_message: { ...dm(1, 'first!').message!, message_id: 1001 } }]);
    await s.pollOnce();
    await s.callTool('reply', { text: 'explicit', reply_to: '1001' });
    expect(bot.sends().at(-1)!.body.reply_parameters).toEqual({ message_id: 1001, allow_sending_without_reply: true });
    expect((await s.callTool('reply', { text: 'bad', reply_to: 'x' })).isError).toBe(true);

    const again = server(bot).s;
    await again.activate();
    await again.callTool('reply', { text: 'after restart' });
    expect(bot.sends().at(-1)!.body.reply_parameters).toEqual({ message_id: 1002, allow_sending_without_reply: true });
  });

  it('reply without any inbound message sends no reply_parameters', async () => {
    const { s, bot } = await active();
    await s.callTool('reply', { text: 'hello' });
    expect(bot.sends().at(-1)!.body.reply_parameters).toBeUndefined();
  });
});

describe('sendFile (task-177)', () => {
  it('uploads a photo or a document as a reply, without a caption, and records it in the message map', async () => {
    const { s, bot } = await active();
    writeFileSync(join(dir, 'shot.png'), 'PNG');
    writeFileSync(join(dir, 'run.log'), 'LOG');
    expect(await s.sendFile({ path: join(dir, 'shot.png'), photo: true, replyTo: 77 })).toBe(100);
    expect(await s.sendFile({ path: join(dir, 'run.log'), replyTo: null })).toBe(101);
    const [photo, doc] = bot.calls.filter((c) => c.method === 'sendPhoto' || c.method === 'sendDocument');
    expect(photo).toMatchObject({ method: 'sendPhoto', body: { chat_id: String(OWNER), photo: { name: 'shot.png', text: 'PNG' } } });
    expect(JSON.parse(photo!.body.reply_parameters)).toEqual({ message_id: 77, allow_sending_without_reply: true });
    expect(photo!.body.caption).toBeUndefined();
    expect(doc).toMatchObject({ method: 'sendDocument', body: { chat_id: String(OWNER), document: { name: 'run.log', text: 'LOG' } } });
    expect(doc!.body.reply_parameters).toBeUndefined();
    const map = JSON.parse(readFileSync(join(dir, 'channel-messages.json'), 'utf8'));
    expect(map.messages.map((m: { messageId: number; textHead: string }) => [m.messageId, m.textHead])).toEqual([[100, '(photo) shot.png'], [101, '(file) run.log']]);
  });

  it('refuses when no owner chat is allowlisted', async () => {
    writeAccess({ dmPolicy: 'allowlist', allowFrom: [], groups: {}, pending: {} });
    const bot = fakeBot();
    const { s } = server(bot);
    await s.activate();
    writeFileSync(join(dir, 'a.txt'), 'x');
    await expect(s.sendFile({ path: join(dir, 'a.txt') })).rejects.toThrow();
    expect(bot.calls.some((c) => c.method === 'sendDocument')).toBe(false);
  });
});

describe('long messages (task-175)', () => {
  const para = (c: string, n: number) => Array.from({ length: n }, (_, i) => `${c}${i} ${c.repeat(70)}`).join('\n');

  it('a reply over 4000 characters (footer included) goes out as threaded chunks, footer on the last, every chunk in the map with the ref', async () => {
    const { s, bot, seen } = await active([[dm(1, 'report please')]]);
    await s.pollOnce();
    const text = [para('a', 40), para('b', 40), para('c', 40)].join('\n\n');
    expect(text.length).toBeGreaterThan(8000);
    const r = await s.callTool('reply', { text, ref: 'task-9' });
    const sends = bot.sends();
    expect(sends.length).toBeGreaterThanOrEqual(3);
    expect(r.content[0]!.text).toBe(`sent (id: ${99 + sends.length})`);
    expect(sends.map((x) => x.body.reply_parameters?.message_id)).toEqual([1001, ...sends.slice(0, -1).map((_, i) => 100 + i)]);
    expect(sends.every((x) => x.body.text.length <= 4000)).toBe(true);
    expect(sends.slice(0, -1).some((x) => x.body.text.includes('ref: #'))).toBe(false);
    expect(sends.at(-1)!.body.text.endsWith('\n\nref: #task-9')).toBe(true);
    expect(sends.some((x) => x.body.text.includes('(cut:'))).toBe(false);
    // Nothing lost: the chunks joined back give the text (only whitespace at the breaks differs).
    const joined = sends.map((x) => x.body.text).join('\n').replace('\n\nref: #task-9', '');
    expect(joined.replace(/\s+/g, ' ')).toBe(text.replace(/\s+/g, ' '));
    // Paragraph breaks are preferred: the first chunk ends with the a-paragraph.
    expect(sends[0]!.body.text.endsWith('a'.repeat(70))).toBe(true);
    const map = JSON.parse(readFileSync(join(dir, 'channel-messages.json'), 'utf8')).messages as { messageId: number; ref: string | null; textHead: string }[];
    expect(map.map((m) => [m.messageId, m.ref])).toEqual(sends.map((_, i) => [100 + i, 'task-9']));
    expect(map[1]!.textHead.startsWith('b0 ')).toBe(true);

    // A reply to the first chunk resolves the thread like a reply to the last.
    bot.queue.push([dm(2, 'about the a part', { reply: { message_id: 100, text: sends[0]!.body.text, from: { id: Number(BOT_ID), is_bot: true } } })]);
    await s.pollOnce();
    expect(seen.at(-1)!.meta).toMatchObject({ reply_to_message_id: '100', reply_to_ref: 'task-9' });
  });

  it('a text of exactly 4000 characters with no footer is one message; with the footer it is split so each fits', async () => {
    const { s, bot } = await active();
    const exact = `${'x'.repeat(1999)}\n${'y'.repeat(2000)}`;
    await s.send({ text: exact, replyTo: null });
    expect(bot.sends().map((x) => x.body.text)).toEqual([exact]);
    expect(await s.send({ text: exact, replyTo: 5, ref: 'r1' })).toBe(102);
    expect(bot.sends().slice(1).map((x) => [x.body.text, x.body.reply_parameters?.message_id])).toEqual([['x'.repeat(1999), 5], [`${'y'.repeat(2000)}\n\nref: #r1`, 101]]);
  });

  it('messageSplit off: one message, cut hard at Telegram\'s limit, no note', async () => {
    const { s, bot } = await active([], { config: { messageSplit: false } });
    await s.send({ text: 'z'.repeat(5000), replyTo: null });
    expect(bot.sends().map((x) => x.body.text)).toEqual(['z'.repeat(4096)]);
  });
});

describe('formatting (task-178)', () => {
  it('a reply goes out as Telegram HTML (parse_mode HTML) with the ref footer plain; the message map keeps the raw text', async () => {
    const { s, bot } = await active();
    await s.send({ text: '# Done\n- **task-1** merged: `a < b`', replyTo: null, ref: 'task-1' });
    expect(bot.sends().map((x) => [x.body.parse_mode, x.body.text])).toEqual([['HTML', '<b>Done</b>\n• <b>task-1</b> merged: <code>a &lt; b</code>\n\nref: #task-1']]);
    const map = JSON.parse(readFileSync(join(dir, 'channel-messages.json'), 'utf8')).messages as { textHead: string }[];
    expect(map[0]!.textHead).toBe('# Done\n- **task-1** merged: `a < b`');
  });

  it('formatting plain: the text goes out as typed, no parse_mode', async () => {
    const { s, bot } = await active([], { config: { formatting: 'plain' } });
    await s.send({ text: '**x** <y>', replyTo: null });
    expect(bot.sends().map((x) => [x.body.parse_mode, x.body.text])).toEqual([[undefined, '**x** <y>']]);
  });

  it('Telegram rejecting the HTML resends that chunk once as plain text, logs it, and loses or repeats nothing', async () => {
    const { s, bot, logs } = await active();
    bot.rejectHtml.left = 1;
    const ids = await s.sendChunks({ text: `**a**\n${'a'.repeat(3990)}\n\n**second** part`, replyTo: 7, ref: 'r1' });
    // Chunk 1: HTML rejected (no id), then plain; chunk 2: HTML accepted, threaded under chunk 1's plain resend.
    expect(bot.sends().map((x) => [x.body.parse_mode, x.body.text.slice(0, 12), x.body.reply_parameters?.message_id])).toEqual([
      ['HTML', '<b>a</b>\naaa', 7], [undefined, '**a**\naaaaaa', 7], ['HTML', '<b>second</b', 100],
    ]);
    expect(ids).toEqual([100, 101]);
    expect(bot.sends()[2]!.body.text.endsWith('\n\nref: #r1')).toBe(true);
    expect(logs.join('\n')).toMatch(/rejected the HTML of a message \(.*can't parse entities.*\); resending it as plain text/);
  });

  it('a second rejection or another 400 is not retried as plain', async () => {
    const { s, bot } = await active();
    bot.rejectHtml.left = 1;
    bot.rejectHtml.description = 'Bad Request: chat not found';
    await expect(s.send({ text: '**x**', replyTo: null })).rejects.toThrow(/chat not found/);
    expect(bot.sends()).toHaveLength(1);
  });
});

describe('token sources', () => {
  it('a file source reads only that file, never TELEGRAM_BOT_TOKEN, and never echoes a bad file', async () => {
    const file = join(dir, 'token');
    writeFileSync(file, `${TOKEN}\n`);
    expect(await readChannelToken({ file }, { TELEGRAM_BOT_TOKEN: 'ignored' })).toEqual({ token: TOKEN, botId: BOT_ID });
    writeFileSync(file, 'sk-not-a-bot-token-but-secret');
    const e = await readChannelToken({ file }).catch((x: Error) => x);
    expect((e as Error).message).toMatch(/does not hold a bot token/);
    expect((e as Error).message).not.toContain('sk-not-a-bot');
    await expect(readChannelToken({ file: join(dir, 'missing') }, {}, { token: 'run the token command' })).rejects.toMatchObject({ message: expect.stringMatching(/unreadable \(ENOENT\)/), hint: 'run the token command' });
  });

  it('an env source reads the variable once and deletes it from the env; a missing or bad value is named, never echoed', async () => {
    const env: Record<string, string | undefined> = { MY_BOT_TOKEN: TOKEN, OTHER: 'x' };
    expect(await readChannelToken({ env: 'MY_BOT_TOKEN' }, env)).toEqual({ token: TOKEN, botId: BOT_ID });
    expect(env).toEqual({ OTHER: 'x' });
    await expect(readChannelToken({ env: 'MY_BOT_TOKEN' }, env)).rejects.toThrow(/MY_BOT_TOKEN .*is not set/);
    const e = await readChannelToken({ env: 'MY_BOT_TOKEN' }, { MY_BOT_TOKEN: 'sk-secret-not-a-token' }).catch((x: Error) => x);
    expect((e as Error).message).toMatch(/MY_BOT_TOKEN does not hold a bot token/);
    expect((e as Error).message).not.toContain('sk-secret');
  });
});

describe('ChannelConfig options in the server', () => {
  it('refFooter off: no footer on reply or poll, and a reply to an older message that carried a ref gets no reply_to_ref', async () => {
    ownerAccess();
    // A message this bot sent earlier with the footer on: the map remembers its ref.
    writeFileSync(join(dir, 'channel-messages.json'), JSON.stringify({ version: 1, messages: [{ messageId: 90, chatId: String(OWNER), ref: '58', textHead: 'old', sentAt: '' }], lastInbound: {} }));
    const bot = fakeBot([[dm(1, 'and now?', { reply: { message_id: 90, text: 'old\n\nref: #58', from: { id: Number(BOT_ID), is_bot: true } } })]]);
    const { s } = server(bot, { config: { refFooter: false } });
    await s.activate();
    const seen: { meta: Record<string, string> }[] = [];
    s.onNotification((n) => seen.push(n));
    await s.pollOnce();
    expect(seen[0]!.meta).toMatchObject({ reply_to_message_id: '90', reply_to_from: 'bot' });
    expect(seen[0]!.meta.reply_to_ref).toBeUndefined();

    expect((await s.callTool('reply', { text: 'Deployed.', ref: '#58' })).isError).toBeUndefined();
    expect(bot.sends().at(-1)!.body).toMatchObject({ text: 'Deployed.', reply_parameters: { message_id: 1001 } });
    await s.callTool('poll', { question: 'Ship?', options: ['yes', 'no'], ref: '58' });
    const map = JSON.parse(readFileSync(join(dir, 'channel-messages.json'), 'utf8')).messages as { messageId: number; ref: string | null }[];
    expect(map.filter((m) => m.messageId !== 90).map((m) => m.ref)).toEqual([null, null]);
  });

  it('pollerPolicy none: active without the coordinator check or a lock file; a persistent 409 stops polling, no kill', async () => {
    ownerAccess();
    const proc = fakeProc({ 900: { cmd: 'bun server.ts', parent: 1, start: 'stray' } });
    writeFileSync(join(dir, 'bot.pid'), '900\n');
    const { s, logs } = server(fakeBot([409, 409, 409]), { launchId: undefined, proc, config: { pollerPolicy: 'none' } });
    expect(await s.activate()).toEqual({ active: true });
    expect(existsSync(join(dir, 'channel.lock'))).toBe(false);
    expect(logs.join('\n')).toContain('poller policy none');
    expect(await s.pollOnce()).toBe(true);
    expect(await s.pollOnce()).toBe(true);
    expect(await s.pollOnce()).toBe(false);
    expect(proc.killed).toEqual([]);
    expect(s.status).toMatchObject({ active: false, reason: expect.stringContaining(OTHER_POLLER) });
    await s.close();
    expect(existsSync(join(dir, 'channel.lock'))).toBe(false);
  });

  it('pollerPolicy lock without a hook: the first live server takes the lock, a second one stays inactive, no stray kill', async () => {
    ownerAccess();
    const first = server(fakeBot([409, 409, 409]), { plain: true, launchId: undefined });
    expect(await first.s.activate()).toEqual({ active: true });
    expect(JSON.parse(readFileSync(join(dir, 'channel.lock'), 'utf8'))).toMatchObject({ pid: SELF, launchId: expect.stringMatching(/^[0-9a-f]{16}$/) });
    const second = server(fakeBot(), { plain: true, selfPid: CLAUDE });
    expect(await second.s.activate()).toMatchObject({ active: false, reason: `channel.lock is held by pid ${SELF}` });
    for (let i = 0; i < 2; i++) expect(await first.s.pollOnce()).toBe(true);
    expect(await first.s.pollOnce()).toBe(false);
    expect(first.proc.killed).toEqual([]);
  });

  it('serverName, access.policy and botCommands come from the config', async () => {
    const bot = fakeBot([[dm(1, 'hi', { from: 777 })], [dm(2, '/help')]]);
    const { s } = server(bot, { config: { serverName: 'telegram', access: { policy: 'allowlist' }, botCommands: [{ command: 'help', description: 'what I do' }] } });
    await s.activate();
    const init = (await s.handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }))!.result as { serverInfo: { name: string }; instructions: string };
    expect(init.serverInfo.name).toBe('telegram');
    expect(init.instructions).toContain('<channel source="telegram" chat_id');
    // No access.json: the configured default policy (allowlist) drops a stranger instead of pairing.
    await s.pollOnce();
    expect(bot.sends()).toEqual([]);
    expect(existsSync(join(dir, 'access.json'))).toBe(false);
    ownerAccess();
    await s.pollOnce();
    expect(bot.sends()[0]!.body.text).toContain('/help - what I do');
    expect(bot.sends()[0]!.body.text).not.toContain('/status');
  });
});

describe('owner photos and documents (task-176)', () => {
  const media = (update_id: number, m: Partial<NonNullable<TelegramUpdate['message']>>): TelegramUpdate => {
    const u = dm(update_id, '');
    delete u.message!.text;
    return { update_id, message: { ...u.message!, ...m } };
  };
  const MB = 1024 * 1024;
  /** Polls once and returns the notifications the server emitted. */
  async function poll(s: ChannelServer) {
    const got: { content: string; meta: Record<string, string> }[] = [];
    s.onNotification((n) => got.push(n));
    await s.activate();
    await s.pollOnce();
    return got;
  }

  it('refuses an inbox dir that is a symlink: nothing written, pruned or chmodded there', async () => {
    ownerAccess();
    const target = join(dir, 'elsewhere');
    mkdirSync(target, { mode: 0o755 });
    writeFileSync(join(target, 'old.txt'), 'keep');
    utimesSync(join(target, 'old.txt'), 1, 1);
    symlinkSync(target, join(dir, 'inbox'));
    const { s } = server(fakeBot([[media(1, { photo: [{ file_id: 'p', file_size: 3 }] })]], { p: { size: 3, path: 'photos/f.jpg', bytes: 'JPG' } }));
    expect((await poll(s)).map((n) => n.content)).toEqual(['(photo: download failed)']);
    expect(readdirSync(target)).toEqual(['old.txt']);
    expect(statSync(target).mode & 0o777).toBe(0o755);
  });

  it('downloads the largest photo and a document into <stateDir>/inbox (0700, files 0600) and names the absolute path', async () => {
    ownerAccess();
    const bot = fakeBot([[
      media(1, { caption: 'the error', photo: [{ file_id: 'small', file_size: 10 }, { file_id: 'large', file_size: 900 }] }),
      media(2, { document: { file_id: 'doc', file_name: 'build log.txt', file_size: 20 } }),
    ]], { large: { size: 900, path: 'photos/file_9.jpg', bytes: 'JPEGDATA' }, doc: { size: 20, path: 'documents/file_3.txt', bytes: 'log line' } });
    const { s } = server(bot);
    const got = await poll(s);
    const inbox = join(dir, 'inbox');
    expect(got.map((n) => n.content)).toEqual([
      `(photo saved: ${join(inbox, '1001-photo.jpg')})\nthe error`,
      `(document "build log.txt" saved: ${join(inbox, '1002-build_log.txt')})`,
    ]);
    expect(got[0]!.meta).toMatchObject({ attachment_kind: 'photo', attachment_file_id: 'large', image_path: join(inbox, '1001-photo.jpg') });
    expect(bot.calls.filter((c) => c.method === 'getFile').map((c) => c.body.file_id)).toEqual(['large', 'doc']);
    expect(readFileSync(join(inbox, '1001-photo.jpg'), 'utf8')).toBe('JPEGDATA');
    expect(readFileSync(join(inbox, '1002-build_log.txt'), 'utf8')).toBe('log line');
    expect(statSync(inbox).mode & 0o777).toBe(0o700);
    expect(statSync(join(inbox, '1001-photo.jpg')).mode & 0o777).toBe(0o600);
  });

  it('a hostile document name stays inside the inbox', async () => {
    ownerAccess();
    const bot = fakeBot([[media(1, { document: { file_id: 'doc', file_name: '../../access.json' } })]], { doc: { path: 'documents/a', bytes: 'evil' } });
    const { s } = server(bot);
    const got = await poll(s);
    expect(got[0]!.content).toBe(`(document "../../access.json" saved: ${join(dir, 'inbox', '1001-access.json')})`);
    expect(readdirSync(join(dir, 'inbox'))).toEqual(['1001-access.json']);
    expect(readFileSync(join(dir, 'access.json'), 'utf8')).not.toContain('evil');
  });

  it('does not download a file over 20 MB (message file_size, else getFile file_size); the message still arrives', async () => {
    ownerAccess();
    const bot = fakeBot([[
      media(1, { caption: 'video dump', document: { file_id: 'huge', file_name: 'dump.bin', file_size: 25 * MB } }),
      media(2, { document: { file_id: 'unsized', file_name: 'b.bin' } }),
    ]], { huge: { size: 25 * MB, path: 'documents/huge' }, unsized: { size: 21 * MB, path: 'documents/unsized' } });
    const { s, logs } = server(bot);
    const got = await poll(s);
    expect(got.map((n) => n.content)).toEqual(['(document "dump.bin" too large: 25.0 MB, not downloaded)\nvideo dump', '(document "b.bin" too large: 21.0 MB, not downloaded)']);
    expect(bot.calls.filter((c) => c.method === 'getFile').map((c) => c.body.file_id)).toEqual(['unsized']);
    expect(bot.calls.filter((c) => c.method === 'file')).toEqual([]);
    expect(logs.join('\n')).toContain('too large');
  });

  it('a failed getFile or download delivers "(photo: download failed)" and logs it, never the token', async () => {
    ownerAccess();
    const bot = fakeBot([[
      media(1, { caption: 'see', photo: [{ file_id: 'gone' }] }),
      media(2, { photo: [{ file_id: 'broken' }] }),
    ]], { gone: { getFile: 400 }, broken: { path: 'photos/broken.jpg', fetchThrows: true } });
    const { s, logs } = server(bot);
    const got = await poll(s);
    expect(got.map((n) => n.content)).toEqual(['(photo: download failed)\nsee', '(photo: download failed)']);
    const log = logs.join('\n');
    expect(log).toMatch(/downloading the photo of message 1001 failed: Telegram Bot API getFile returned 400/);
    expect(log).toMatch(/downloading the photo of message 1002 failed: could not download the Telegram file/);
    expect(log).not.toContain('AAHfaketoken');
    expect(JSON.stringify(got)).not.toContain('AAHfaketoken');
    expect(existsSync(join(dir, 'inbox')) ? readdirSync(join(dir, 'inbox')) : []).toEqual([]);
  });

  it('voice, audio, video and stickers keep their placeholders and are not downloaded', async () => {
    ownerAccess();
    const bot = fakeBot([[
      media(1, { voice: { file_id: 'v' } }), media(2, { audio: { file_id: 'a', file_name: 'a.mp3' } }),
      media(3, { video: { file_id: 'vid' } }), media(4, { sticker: { file_id: 's' } }),
    ]]);
    const { s } = server(bot);
    expect((await poll(s)).map((n) => n.content)).toEqual(['(voice message)', '(audio)', '(video)', '(sticker)']);
    expect(bot.calls.filter((c) => c.method === 'getFile' || c.method === 'file')).toEqual([]);
  });

  it('prunes the inbox to the newest 200 files and drops files older than 7 days on each download', async () => {
    ownerAccess();
    const inbox = join(dir, 'inbox');
    mkdirSync(inbox, { recursive: true });
    const now = Date.parse('2026-10-29T12:00:00Z');
    for (let i = 0; i < 205; i++) {
      const p = join(inbox, `old-${i}`);
      writeFileSync(p, 'x');
      const t = (now - (i + 1) * 60_000) / 1000;
      utimesSync(p, t, t);
    }
    writeFileSync(join(inbox, 'stale'), 'x');
    utimesSync(join(inbox, 'stale'), (now - 8 * 86_400_000) / 1000, (now - 8 * 86_400_000) / 1000);
    const bot = fakeBot([[media(1, { photo: [{ file_id: 'p' }] })]], { p: { path: 'photos/p.jpg' } });
    const { s } = server(bot);
    await poll(s);
    const left = readdirSync(inbox);
    expect(left).toHaveLength(200);
    expect(left).toContain('1001-photo.jpg');
    expect(left).toContain('old-0');
    expect(left).not.toContain('stale');
    expect(left).not.toContain('old-204');
  });
});

describe('groups', () => {
  it('serves the topic without access.json: commands and votes of the owner, silence for others, sends to the group', async () => {
    const chat = { id: -100, type: 'supergroup' };
    const say = (update_id: number, text: string, over = {}): TelegramUpdate => ({ update_id, message: { message_id: update_id, text, from: { id: OWNER }, chat, is_topic_message: true, message_thread_id: 7, ...over } });
    const bot = fakeBot([[say(1, '/help'), say(2, '/help', { from: { id: 777 } }), say(3, 'hello')]]);
    const { s } = server(bot, { config: { groups: { chatId: -100, threadId: 7, ownerId: OWNER } } });
    const got: string[] = [];
    s.onNotification((n) => got.push(n.content));
    await s.activate();
    await s.pollOnce();
    expect(got).toEqual(['hello']);
    expect(bot.sends()).toMatchObject([{ body: { chat_id: -100, text: expect.stringContaining('/status') } }]);
    const { pollId } = await s.sendPoll({ question: 'Ship?', options: ['Yes', 'No'] });
    bot.queue.push([{ update_id: 4, poll_answer: { poll_id: pollId, user: { id: 777 }, option_ids: [1] } }, { update_id: 5, poll_answer: { poll_id: pollId, user: { id: OWNER }, option_ids: [0] } }]);
    await s.pollOnce();
    expect(got.slice(1)).toEqual(['[poll answer] Ship?: Yes']);
    expect(bot.calls.find((c) => c.method === 'sendPoll')!.body.chat_id).toBe('-100');
    await expect(s.send({ text: 'x', chatId: String(OWNER) })).rejects.toThrow(/not allowlisted/);
    expect(existsSync(join(dir, 'access.json'))).toBe(false);
  });
});

describe('getUpdates errors: the poll loop keeps going with bounded waits', () => {
  it('waits out a 429 retry_after (clamped to 60 s), retries a network failure after 5 s, and never logs the token', async () => {
    const { s, slept, logs, seen } = await active([{ status: 429, retryAfter: 3 }, { status: 429, retryAfter: 600 }, 'network', { status: 502 }, [dm(1, 'through')]]);
    for (let i = 0; i < 4; i++) expect(await s.pollOnce()).toBe(true);
    expect(slept).toEqual([3000, 60_000, 5000, 5000]);
    expect(s.status.active).toBe(true);
    expect(await s.pollOnce()).toBe(true);
    expect(seen.map((n) => n.content)).toEqual(['through']);
    expect(logs.join('\n')).toContain('could not reach the Telegram Bot API');
    expect(logs.join('\n')).not.toContain('AAHfaketoken');
  });

  it('an aborted long poll ends run() without a retry sleep', async () => {
    const { s, slept } = await active(['network']);
    const stop = new AbortController();
    stop.abort();
    await s.run(stop.signal);
    expect(await s.pollOnce(stop.signal)).toBe(true);
    expect(slept).toEqual([]);
  });
});

describe('reply tool: Bot API errors become tool errors, the channel stays up', () => {
  it('a 403 (owner blocked the bot) is an isError result without the token; the next reply works', async () => {
    const { s, bot } = await active();
    bot.failSends.push({ status: 403, description: `Forbidden: bot was blocked by the user (bot${TOKEN})` });
    const r = await s.callTool('reply', { text: 'hello' });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/sendMessage returned 403/);
    expect(r.content[0]!.text).not.toContain('AAHfaketoken');
    expect(s.status.active).toBe(true);
    expect((await s.callTool('reply', { text: 'again' })).content[0]!.text).toBe('sent (id: 100)');
  });

  it('a 429 on sendMessage is waited out once and sent; a second 429 is an error', async () => {
    const { s, bot } = await active();
    bot.failSends.push({ status: 429, retryAfter: 2 }, undefined, { status: 429, retryAfter: 2 }, { status: 429, retryAfter: 2 });
    expect((await s.callTool('reply', { text: 'one' })).content[0]!.text).toBe('sent (id: 100)');
    expect(bot.apiSleeps).toEqual([2000]);
    const second = await s.callTool('reply', { text: 'two' });
    expect(second.isError).toBe(true);
    expect(bot.sends()).toHaveLength(4);
  });

  it('a bad ref or reply_to sends nothing', async () => {
    const { s, bot } = await active();
    expect((await s.callTool('reply', { text: 'x', ref: 'bad ref; rm -rf' })).isError).toBe(true);
    expect((await s.callTool('reply', { text: 'x', reply_to: 'abc' })).content[0]!.text).toBe('reply_to must be a message_id');
    expect((await s.callTool('reply', { text: '   ' })).content[0]!.text).toBe('text is required');
    expect(bot.sends()).toEqual([]);
  });
});

describe('access.json failure modes and edits', () => {
  it('a corrupt access.json drops the owner too, refuses replies, and is never rewritten', async () => {
    writeFileSync(join(dir, 'access.json'), '{"dmPolicy": "allowlist", "allowFrom": ["4242"');
    const bot = fakeBot([[dm(1, 'hi'), dm(2, 'let me in', { from: STRANGER })]]);
    const { s, seen, logs } = server(bot);
    await s.activate();
    await s.pollOnce();
    expect(seen).toEqual([]);
    expect(bot.sends()).toEqual([]);
    const r = await s.callTool('reply', { text: 'x' });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/disabled/);
    expect(readFileSync(join(dir, 'access.json'), 'utf8')).toBe('{"dmPolicy": "allowlist", "allowFrom": ["4242"');
    expect(logs.join('\n')).toContain('not valid JSON');
  });

  it('an absent access.json is the plugin default (pairing): a stranger gets a code, nothing is forwarded', async () => {
    const bot = fakeBot([[dm(1, 'hello', { from: STRANGER })]]);
    const { s, seen } = server(bot);
    await s.activate();
    await s.pollOnce();
    expect(seen).toEqual([]);
    expect(bot.sends()[0]!.body.text).toContain('abc123');
    expect(JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8'))).toMatchObject({ dmPolicy: 'pairing', allowFrom: [], pending: { abc123: { senderId: String(STRANGER) } } });
  });

  it('an edit by a stranger never issues a code; an edit by the owner is forwarded as edited', async () => {
    ownerAccess('pairing');
    const bot = fakeBot([[dm(1, 'sneaky', { from: STRANGER, edited: true }), dm(2, 'fixed typo', { edited: true }), dm(3, '/status', { edited: true })]]);
    const { s, seen } = server(bot);
    await s.activate();
    await s.pollOnce();
    expect(bot.sends()).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8')).pending).toEqual({});
    expect(seen.map((n) => [n.content, n.meta.edited])).toEqual([['(edited) fixed typo', 'true'], ['(edited) /status', 'true']]);
  });

  it('bot commands from a stranger under allowlist get no answer', async () => {
    const { s, bot, seen } = await active([[dm(1, '/start', { from: STRANGER }), dm(2, '/status', { from: STRANGER }), dm(3, '/help@SomeBot', { from: STRANGER })]]);
    await s.pollOnce();
    expect(seen).toEqual([]);
    expect(bot.sends()).toEqual([]);
  });
});

describe('one kill per launch', () => {
  // Regression (QA, task-67.2): close() used to delete channel.lock and with it the kill count, so a server of the same
  // launch started after a clean exit (claude restarting the MCP server, `/mcp reconnect minions-telegram`) could
  // SIGTERM a stray poller again. close() now leaves a released record that keeps launchId and kills.
  it('a server restarted after a clean exit in the same launch does not kill a second time', async () => {
    ownerAccess();
    writeFileSync(join(dir, 'bot.pid'), '900\n');
    const proc = stray();
    const first = server(fakeBot([409, 409, 409]), { proc });
    await first.s.activate();
    for (let i = 0; i < 3; i++) await first.s.pollOnce();
    expect(proc.killed).toEqual([[900, 'SIGTERM']]);
    await first.s.close();
    expect(JSON.parse(readFileSync(join(dir, 'channel.lock'), 'utf8'))).toMatchObject({ released: true, kills: 1 });

    const second = server(fakeBot([409, 409, 409]), { proc, selfPid: 600 });
    await second.s.activate();
    expect(second.s.kills).toBe(1);
    for (let i = 0; i < 3; i++) await second.s.pollOnce();
    expect(proc.killed).toHaveLength(1);
  });

  it('a released lock is taken over even while its pid lives; a new launch starts with a fresh kill budget', async () => {
    const path = join(dir, 'channel.lock');
    const alive = { alive: () => true, startTime: () => 's' };
    writeFileSync(path, JSON.stringify({ version: 1, pid: 600, start: 's', launchId: 'launch-a', kills: 1, released: true }));
    const same = await acquireChannelLock(path, { pid: 601, start: 's', launchId: 'launch-a' }, alive);
    expect(same).toMatchObject({ ok: true, lock: { pid: 601, kills: 1 } });
    expect(JSON.parse(readFileSync(path, 'utf8')).released).toBeUndefined();

    writeFileSync(path, JSON.stringify({ version: 1, pid: 600, start: 's', launchId: 'launch-a', kills: 1, released: true }));
    expect(await acquireChannelLock(path, { pid: 602, start: 's', launchId: 'launch-b' }, alive)).toMatchObject({ ok: true, lock: { kills: 0 } });
  });

  // Regression (QA, task-67.2 retest): the takeover of a released (or stale) lock used to be write-then-read-back, not
  // a mutex. Two servers racing interleaved as write A, read A, write B, read B and both returned ok, so two pollers
  // ran. The takeover now goes through a guard file created with link() and a compare step.
  const racers = (path: string, record: object, proc: Pick<ChannelProc, 'alive' | 'startTime'> = { alive: () => true, startTime: () => 's' }) => async () => {
    writeFileSync(path, JSON.stringify(record));
    return Promise.all([601, 602, 603].map((pid) => acquireChannelLock(path, { pid, start: 's', launchId: 'launch-a' }, proc)));
  };
  // Each round is real file-system work (no sleeps): ~20 ms idle, but 5x that on a loaded machine, where 200 rounds ran
  // into the 20 s test timeout (task-188). So the rounds stop at `max` or, once `min` rounds ran, when the wall-clock
  // budget is spent. Every round that runs still asserts exactly one winner; only how many races are sampled shrinks.
  const ROUND_BUDGET_MS = 5_000;
  const forRounds = async (min: number, max: number, round: (i: number) => Promise<void>) => {
    const until = Date.now() + ROUND_BUDGET_MS;
    let i = 0;
    for (; i < max && (i < min || Date.now() < until); i++) await round(i);
    return i;
  };

  it('two servers taking over the same released lock at once: exactly one wins and keeps the kill count', async () => {
    const path = join(dir, 'channel.lock');
    const race = racers(path, { version: 1, pid: 600, start: 's', launchId: 'launch-a', kills: 1, released: true });
    const ran = await forRounds(25, 200, async (i) => {
      const got = await race();
      const won = got.filter((g) => g.ok);
      expect(won.length, `round ${i}`).toBe(1);
      expect(won[0]).toMatchObject({ lock: { kills: 1 } });
      expect(JSON.parse(readFileSync(path, 'utf8')).pid, `round ${i}`).toBe((won[0] as { lock: { pid: number } }).lock.pid);
    });
    expect(ran).toBeGreaterThanOrEqual(25);
    expect(readdirSync(dir)).toEqual(['channel.lock']); // no guard or temp file left behind
  });

  it('two servers taking over the same stale lock (dead holder) at once: exactly one wins and keeps the kill count', async () => {
    const path = join(dir, 'channel.lock');
    const proc = { alive: (pid: number) => pid !== 600, startTime: () => 's' };
    const race = racers(path, { version: 1, pid: 600, start: 's', launchId: 'launch-a', kills: 1 }, proc);
    const ran = await forRounds(25, 100, async (i) => { expect((await race()).filter((g) => g.ok), `round ${i}`).toEqual([expect.objectContaining({ lock: expect.objectContaining({ kills: 1 }) })]); });
    expect(ran).toBeGreaterThanOrEqual(25);
  });

  it('a takeover guard left by a server that died mid-takeover does not block the lock for good', async () => {
    const path = join(dir, 'channel.lock');
    const record = JSON.stringify({ version: 1, pid: 600, start: 's', launchId: 'launch-a', kills: 1, released: true });
    writeFileSync(path, record);
    const guard = `${path}.take-${createHash('sha256').update(record).digest('hex').slice(0, 16)}-0`;
    writeFileSync(guard, JSON.stringify({ pid: 650, start: 'dead' }));
    const alive = (pid: number) => pid !== 650;
    // While the guard's taker lives, it is the one taking over.
    expect(await acquireChannelLock(path, { pid: 601, start: 's', launchId: 'launch-a' }, { alive: () => true, startTime: (pid) => (pid === 650 ? 'dead' : 's') })).toEqual({ ok: false, holder: 650 });
    expect(await acquireChannelLock(path, { pid: 601, start: 's', launchId: 'launch-a' }, { alive, startTime: () => 's' })).toMatchObject({ ok: true, lock: { pid: 601, kills: 1 } });
    expect(readdirSync(dir)).toEqual(['channel.lock']);
  });

  it('a lock taken over by a new server is not released by the old holder closing late', async () => {
    ownerAccess();
    const proc = fakeProc();
    const first = server(fakeBot(), { proc });
    await first.s.activate();
    // The lock is taken from under the first server (e.g. it was judged stale); its close() must leave the new lock alone.
    const path = join(dir, 'channel.lock');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), released: true }));
    expect(await acquireChannelLock(path, { pid: SELF, start: 's', launchId: LAUNCH }, proc.proc)).toMatchObject({ ok: true });
    await first.s.close();
    expect(JSON.parse(readFileSync(path, 'utf8')).released).toBeUndefined();
    expect(first.s.status.active).toBe(false);
  });
});
