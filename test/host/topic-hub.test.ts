// The topic hub, inbound (docs/design/minions-server.md S2): the host service's real poll loop against a fake Bot API
// that keeps an update until a getUpdates call confirms it with a higher offset, as Telegram does.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, globalAgent, request } from 'node:http';
import { dirname, join } from 'node:path';
import { Duplex, duplexPair } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publisherPaths } from '../../src/core/paths.js';
import { loadDefaults, saveDefaults } from '../../src/host/auth.js';
import { provisionPublisherToken } from '../../src/host/credentials.js';
import { callbackData, fileStateStore, runPublisher, type PublisherOps } from '../../src/host/publisher.js';
import { readHeartbeat } from '../../src/host/publisher-service.js';
import { loadRegistry, saveRegistry } from '../../src/host/registry.js';
import { HUB_UPDATES, Pacer, QUEUE_MAX, SENDS_PER_MINUTE, TopicHub, queueFile, socketFile, type TopicHubOptions } from '../../src/host/topic-hub.js';
import { ignoreLateError, socketFetch } from '../../src/telegram/topic.js';
import { BotApi, type TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { unixSocketsAllowed, withHome } from './fixtures.js';

const TOKEN = `1234567:${'A'.repeat(35)}`;
const OWNER = 4242;
const GROUP = -1001234567890;
const SHOP = '11111111-1111-4111-8111-111111111111';
const BLOG = '22222222-2222-4222-8222-222222222222';
const OLD = '33333333-3333-4333-8333-333333333333'; // has a bot of its own: no topicId

let home: ReturnType<typeof withHome>;
beforeEach(async () => {
  home = withHome(true);
  await provisionPublisherToken({ token: TOKEN });
  await saveDefaults({ telegram: { owner: String(OWNER), group: String(GROUP) } });
  const entry = (name: string) => ({ gitCommonDir: `/r/${name}/.git`, repoPath: `/r/${name}`, visibility: 'private' as const });
  await saveRegistry({ version: 1, projects: { [SHOP]: { ...entry('shop'), topicId: 11 }, [BLOG]: { ...entry('blog'), topicId: 22 }, [OLD]: entry('old') } });
});
afterEach(() => home.cleanup());

let uid = 100;
type Fields = Record<string, unknown>;
const inTopic = (topic: number, over: Fields = {}, kind = 'message') =>
  ({ update_id: uid++, [kind]: { message_id: uid, text: 'secret words', from: { id: OWNER }, chat: { id: GROUP, type: 'supergroup' }, is_topic_message: true, message_thread_id: topic, ...over } }) as TelegramUpdate;
const inGeneral = (over: Fields = {}) => inTopic(0, { is_topic_message: undefined, message_thread_id: undefined, ...over });
const vote = (poll_id: string, over: Fields = {}) => ({ update_id: uid++, poll_answer: { poll_id, user: { id: OWNER }, option_ids: [0], ...over } }) as TelegramUpdate;

/** Telegram's side: `waiting` shrinks only when an offset confirms. */
function telegram(waiting: TelegramUpdate[]) {
  const t = { waiting, polls: [] as Fields[], calls: [] as { method: string; body: Fields }[] };
  const unused = async () => { throw new Error('not called'); };
  const ops: PublisherOps = { projects: async () => [], requests: async () => [], mark: unused, prepare: unused, mode: unused, publish: unused };
  /** Runs the service until nothing waits, or until its first failure; each of `steps` runs during one poll. */
  const serve = async (o: { sendsHang?: boolean; steps?: (() => Promise<void> | void)[] } = {}) => {
    const ac = new AbortController();
    const logs: string[] = [];
    const fetch = (async (url: string, init: { body: string }) => {
      const method = url.split('/').pop()!;
      const body = JSON.parse(init.body) as Fields;
      let result: unknown = true;
      if (method === 'getUpdates') {
        t.polls.push(body);
        t.waiting = t.waiting.filter((u) => u.update_id >= ((body.offset as number | undefined) ?? 0));
        result = t.waiting;
        const step = o.steps?.shift();
        if (step) await step();
        else if (!t.waiting.length) ac.abort();
      } else if (method !== 'setMyCommands') {
        t.calls.push({ method, body });
        if (o.sendsHang) return new Promise(() => undefined);
      }
      return new Response(JSON.stringify({ ok: true, result }));
    }) as unknown as typeof globalThis.fetch;
    await runPublisher({ fetch, ops, passes: [], signal: ac.signal, log: (l) => logs.push(l), cliChanged: () => false, sleep: async () => { ac.abort(); } });
    return logs;
  };
  return Object.assign(t, { serve });
}
const hub = (told: unknown[] = [], over: Partial<TopicHubOptions> = {}) => new TopicHub({ group: GROUP, ownerId: OWNER, log: () => undefined, tell: async (...a) => { told.push(a); }, token: TOKEN, ...over });
const queued = async (project: string) => (await hub().pending(project)).map((u) => u.update_id);
const nothingQueued = async () => { for (const p of [SHOP, BLOG, OLD]) expect(existsSync(queueFile(p))).toBe(false); };

describe('topic hub: the routing table', () => {
  it('messages and edits go to the project of their topic, votes to the project that sent the poll; one poller', async () => {
    await hub().recordPoll(BLOG, 'poll-b');
    const [a, b, edit, v] = [inTopic(11), inTopic(22), inTopic(11, {}, 'edited_message'), vote('poll-b')];
    const t = telegram([a, b, edit, v]);
    await t.serve();
    expect(await queued(SHOP)).toEqual([a.update_id, edit.update_id]);
    expect(await hub().pending(BLOG)).toEqual([b, v]); // stored as Telegram sent them
    expect(t.polls[0]).toMatchObject({ allowed_updates: HUB_UPDATES });
    expect(t.calls).toEqual([]);
    expect(statSync(queueFile(SHOP)).mode & 0o777).toBe(0o600);
  });

  it('General is a message without a topic: also thread id 1, and a plain reply that carries a thread id', async () => {
    const t = telegram([inGeneral(), inTopic(1), inGeneral({ message_thread_id: 11 })]);
    await t.serve();
    expect(t.calls.map((c) => [c.method, c.body.chat_id])).toEqual(Array(3).fill(['sendMessage', GROUP]));
    await nothingQueued();
  });

  it('a button press goes to the publisher', async () => {
    const press = (from: { id: number; is_bot?: boolean }, chat: number) => ({ update_id: uid++, callback_query: { id: `cb${uid}`, data: callbackData('pub', 'a'.repeat(24)), from, message: { message_id: 1, chat: { id: chat } } } }) as TelegramUpdate;
    await fileStateStore.save({ version: 1, prompts: [], handled: [] });
    const mine = press({ id: OWNER }, GROUP);
    const t = telegram([press({ id: 7 }, GROUP), press({ id: OWNER, is_bot: true }, GROUP), press({ id: OWNER }, OWNER), mine]);
    const logs = await t.serve();
    expect(t.calls).toMatchObject([{ method: 'answerCallbackQuery', body: { callback_query_id: mine.callback_query!.id } }]);
    expect(logs.filter((l) => /dropped: a press of another sender or chat/.test(l))).toHaveLength(3);
  });

  it('my_chat_member: a lost right is in the log and the heartbeat until it is back; another chat changes nothing', async () => {
    const member = (status: string, chat = GROUP) => ({ update_id: uid++, my_chat_member: { chat: { id: chat }, from: { id: 7 }, new_chat_member: { status, can_manage_topics: status === 'administrator' } } }) as TelegramUpdate;
    const h = hub();
    await h.accept([member('member')]);
    expect(h.warning).toMatch(/not an administrator with Manage Topics in the group \(now: member\)/);
    await h.accept([member('left', -5)]);
    expect(h.warning).toMatch(/now: member/);
    await h.accept([member('administrator')]);
    expect(h.warning).toBeNull();
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000)); // a heartbeat before every poll
    try { expect((await telegram([member('left')]).serve()).join('\n')).toMatch(/not an administrator .*now: left/); } finally { clock.mockRestore(); }
    expect(await readHeartbeat()).toMatchObject({ state: 'running', detail: expect.stringMatching(/not an administrator .*now: left/) });
  });

  it('migrate_to_chat_id: the new chat id is stored, and later messages are read from it', async () => {
    const moved = -1009999999999;
    const after = inTopic(11, { chat: { id: moved } });
    await telegram([inGeneral({ from: { id: 7 }, migrate_to_chat_id: moved }), after, inTopic(11)]).serve();
    expect((await loadDefaults()).telegram).toEqual({ owner: String(OWNER), group: String(moved) });
    expect(await queued(SHOP)).toEqual([after.update_id]);
  });

  it('an unknown topic, an unknown poll and any other kind are dropped with a log line', async () => {
    const t = telegram([inTopic(33), vote('nobody'), { update_id: uid++, channel_post: { text: 'x' } } as unknown as TelegramUpdate]);
    const logs = (await t.serve()).filter((l) => /dropped/.test(l));
    expect(logs).toEqual([expect.stringMatching(/unknown topic 33/), expect.stringMatching(/unknown poll/), expect.stringMatching(/not a kind/)]);
    await nothingQueued();
  });
});

describe('topic hub: the gate', () => {
  it('drops other senders, bots, anonymous admins, forwards and other chats without an answer', async () => {
    await hub().recordPoll(SHOP, 'poll-s');
    const dropped = [
      inTopic(11, { from: { id: 7 } }), inTopic(11, { from: undefined }), inTopic(11, { from: { id: OWNER, is_bot: true } }),
      inTopic(11, { sender_chat: { id: GROUP } }), inTopic(11, { forward_origin: { type: 'user' } }), inTopic(11, { forward_date: 1 }),
      inTopic(11, { from: { id: 7 } }, 'edited_message'), inTopic(11, { chat: { id: -5 } }), inGeneral({ from: { id: 7 } }),
      inGeneral({ chat: { id: OWNER, type: 'private' } }), inGeneral({ chat: { id: -5 }, migrate_to_chat_id: -6 }),
      vote('poll-s', { user: { id: 7 } }), vote('poll-s', { user: undefined, voter_chat: { id: GROUP } }),
    ];
    const t = telegram([...dropped]);
    const logs = await t.serve();
    expect(logs.filter((l) => /dropped: /.test(l))).toHaveLength(dropped.length);
    expect(logs.join('\n')).not.toContain('secret words');
    expect(t.calls).toEqual([]);
    await nothingQueued();
    expect((await loadDefaults()).telegram?.group).toBe(String(GROUP));
  });
});

describe('topic hub: delivery', () => {
  it('does not advance the offset when the queue cannot be written; the update arrives on the next run', async () => {
    const u = inTopic(11);
    const t = telegram([u]);
    const blocked = join(home.home, 'service');
    writeFileSync(blocked, ''); // a file where the directory belongs
    await t.serve();
    expect(t.waiting).toEqual([u]);
    expect(existsSync(publisherPaths().offsetJson)).toBe(false);
    rmSync(blocked);
    await t.serve();
    expect(t.waiting).toEqual([]);
    expect(await queued(SHOP)).toEqual([u.update_id]);
  });

  it('a crash after the queue write and before the offset repeats nothing and loses nothing', async () => {
    const u = inTopic(11);
    const t = telegram([u]);
    await hub().accept(t.waiting); // and the process dies here
    await t.serve();
    expect(await queued(SHOP)).toEqual([u.update_id]);
    expect(JSON.parse(readFileSync(publisherPaths().offsetJson, 'utf8'))).toMatchObject({ offset: u.update_id + 1 });
  });

  it('keeps an update over a restart until the project asks with a higher offset', async () => {
    const [a, b] = [inTopic(11), inTopic(11)];
    await hub().accept([a, b]);
    expect(await hub().pending(SHOP, a.update_id)).toEqual([a, b]);
    expect(await hub().pending(SHOP, b.update_id)).toEqual([b]);
    expect(await queued(SHOP)).toEqual([b.update_id]);
  });

  const fillQueue = () => {
    const updates = Array.from({ length: QUEUE_MAX }, () => inTopic(11));
    mkdirSync(dirname(queueFile(SHOP)), { recursive: true });
    writeFileSync(queueFile(SHOP), JSON.stringify({ version: 1, updates }));
    return updates;
  };

  it('a full queue drops the oldest and tells the topic once', async () => {
    const updates = fillQueue();
    const told: unknown[] = [];
    await hub(told).accept([inTopic(11), inTopic(11)]);
    expect((await queued(SHOP))[0]).toBe(updates[2]!.update_id);
    expect(await queued(SHOP)).toHaveLength(QUEUE_MAX);
    expect(told).toEqual([[GROUP, 11, expect.stringMatching(/oldest are dropped/)]]);
  });

  it('the service polls on while Telegram does not answer the overflow notice', async () => {
    fillQueue();
    const t = telegram([inTopic(11)]);
    await t.serve({ sendsHang: true });
    expect(t.waiting).toEqual([]);
    expect(t.calls).toMatchObject([{ method: 'sendMessage', body: { chat_id: GROUP, message_thread_id: 11 } }]);
  });

  it('an overflow notice refused with retry_after is sent again after the wait', async () => {
    fillQueue();
    const c = clock();
    const at: number[] = [];
    const h = hub([], { ...c, tell: async () => { at.push(c.now()); if (at.length === 1) throw refused(9); } });
    await h.accept([inTopic(11)]);
    await settled();
    expect(at).toEqual([0, 9000]);
  });
});

/** Time passes only while the queue sleeps, or by hand; `onSleep` runs in the middle of a wait. */
function clock() {
  const c = { t: 0, onSleep: () => undefined as void, now: () => c.t, sleep: async (ms: number) => { c.onSleep(); c.t += ms; } };
  return c;
}
const refused = (secs: number) => Object.assign(new Error('Too Many Requests'), { details: { retryAfterMs: secs * 1000 } });
const settled = () => new Promise((r) => { setImmediate(r); });

describe('topic hub: the paced send queue', () => {
  /** A queue whose sends note their name and start time. */
  function paced() {
    const c = clock();
    const pacer = new Pacer(c.now, c.sleep);
    const sent: [string, number][] = [];
    const send = (project: string, name: string, o: { gone?: AbortSignal; answer?: () => Promise<unknown> } = {}) =>
      pacer.enqueue(project, async () => { sent.push([name, c.t]); return o.answer?.(); }, o.gone);
    const many = (project: string, name: string, n: number) => Promise.all(Array.from({ length: n }, (_, i) => send(project, `${name}${i + 1}`)));
    return { c, pacer, sent, send, many, names: () => sent.map(([n]) => n) };
  }

  it('starts 20 sends in any 60 s: the 20th at once, the 21st when the first leaves the window', async () => {
    const { c, sent, many } = paced();
    await many(SHOP, 'a', SENDS_PER_MINUTE - 1);
    c.t = 30_000;
    await many(SHOP, 'b', 22);
    const times = sent.map(([, t]) => t);
    expect(times.slice(0, 20)).toEqual([...Array(19).fill(0), 30_000]);
    expect(times.slice(20)).toEqual([...Array(19).fill(60_000), 90_000, 120_000]);
  });

  it('retry_after pauses every project, and the refused send goes again before its project\'s next one', async () => {
    const { c, sent, send } = paced();
    let refusals = 1;
    let b1: Promise<unknown> | undefined;
    c.onSleep = () => { b1 ??= send(BLOG, 'b1'); }; // asked for during the pause
    const a1 = send(SHOP, 'a1', { answer: async () => { if (refusals-- > 0) throw refused(7); return 'id 1'; } });
    const a2 = send(SHOP, 'a2');
    expect(await a1).toBe('id 1');
    await Promise.all([a2, b1]);
    expect(sent).toEqual([['a1', 0], ['a1', 7000], ['b1', 7000], ['a2', 7000]]);
  });

  it('any other failure goes to the caller and the project\'s next send follows', async () => {
    const { send, names } = paced();
    const a1 = send(SHOP, 'a1', { answer: async () => { throw new Error('chat not found'); } });
    const a2 = send(SHOP, 'a2');
    await expect(a1).rejects.toThrow('chat not found');
    await a2;
    expect(names()).toEqual(['a1', 'a2']);
  });

  it('projects take turns: one with many waiting sends does not hold up another', async () => {
    const { c, send, many, names } = paced();
    let b: Promise<unknown> | undefined;
    c.onSleep = () => { b ??= Promise.all([send(BLOG, 'b1'), send(BLOG, 'b2')]); }; // the window is full, 20 of a's still wait
    await many(SHOP, 'a', 40);
    await b;
    expect(names().slice(20, 25)).toEqual(['a21', 'b1', 'a22', 'b2', 'a23']);
  });

  it('a slow upload holds up only its own project', async () => {
    const { send, names } = paced();
    let done!: (v: unknown) => void;
    const upload = send(SHOP, 'upload', { answer: () => new Promise((r) => { done = r; }) });
    const after = send(SHOP, 'after');
    await send(BLOG, 'b1');
    await send(BLOG, 'b2');
    expect(names()).toEqual(['upload', 'b1', 'b2']);
    done('id');
    await Promise.all([upload, after]);
    expect(names()).toEqual(['upload', 'b1', 'b2', 'after']);
  });

  it('never sends for a caller that has gone: while waiting, or before the retry of a refused send', async () => {
    const { c, send, names } = paced();
    const [waiting, refusedOne] = [new AbortController(), new AbortController()];
    c.onSleep = () => { waiting.abort(); refusedOne.abort(); };
    const gone = [
      send(SHOP, 'refused', { gone: refusedOne.signal, answer: async () => { throw refused(5); } }),
      send(SHOP, 'waiting', { gone: waiting.signal }),
      send(BLOG, 'gone before', { gone: AbortSignal.abort() }),
    ].map((p) => expect(p).rejects.toThrow(/the caller has gone/));
    const live = send(SHOP, 'live');
    await Promise.all([...gone, live]);
    expect(names()).toEqual(['refused', 'live']);
  });

  it('stop() rejects what waits and what comes later', async () => {
    const { pacer, send, names } = paced();
    pacer.hold(1000);
    const waiting = expect(send(SHOP, 'a1')).rejects.toThrow(/stopping/);
    pacer.stop();
    await waiting;
    await expect(send(SHOP, 'a2')).rejects.toThrow(/stopping/);
    await settled();
    expect(names()).toEqual([]);
  });
});

it('without a bound group the service polls and answers in the private chat as before', async () => {
  await saveDefaults({ telegram: { owner: String(OWNER) } });
  const t = telegram([inTopic(11), inGeneral({ chat: { id: OWNER, type: 'private' } })]);
  await t.serve();
  expect(t.polls[0]).toMatchObject({ allowed_updates: ['message', 'callback_query'] });
  expect(t.calls).toMatchObject([{ method: 'sendMessage', body: { chat_id: OWNER } }]);
  await nothingQueued();
  expect(existsSync(join(home.home, 'service'))).toBe(false); // no sockets either
});

/** One request as the project's channel server sends it, over the project's socket. */
const ask = (project: string, path: string, body: string | Fields = {}) => new Promise<{ status: number; body: Fields; raw: string }>((resolve, reject) => {
  const req = request({ socketPath: socketFile(project), path, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
    let raw = '';
    res.setEncoding('utf8').on('data', (c: string) => { raw += c; }).on('error', reject).on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(raw) as Fields, raw }));
  });
  req.on('socket', ignoreLateError).on('error', reject).end(typeof body === 'string' ? body : JSON.stringify(body));
});
const isSocket = (project: string) => existsSync(socketFile(project)) && statSync(socketFile(project)).isSocket();

// Over a stream pair in memory, so it also runs where Unix sockets are refused.
it.each(['/bot/getMe', '/file/bot/photos/1.jpg', '/bot/setMyCommands'])('answers %s only after the whole request is read: a caller still sending when the hub closes would crash with EPIPE', async (path) => {
  const h = hub([], { fetch: (async () => new Response(JSON.stringify({ ok: true, result: {} }))) as unknown as typeof globalThis.fetch });
  await h.accept([inTopic(11, { document: { file_id: 'photos/1.jpg' } })]);
  const [near, far] = duplexPair();
  createServer((req, res) => void h['handle'](SHOP, req, res)).emit('connection', far);
  const sent = await new Promise<boolean>((resolve, reject) => {
    const req = request({ createConnection: () => near, path, method: 'POST' }, (res) => { resolve(req.writableFinished); res.resume(); });
    req.on('error', reject);
    for (let i = 0; i < 48; i++) req.write(' '.repeat(64 * 1024)); // in pieces: the pair passes one on only when the hub reads
    req.end();
  });
  expect(sent).toBe(true);
});

// The CI failure of task-318. `req.end(body)` queues an empty write behind the body; on a full socket buffer it goes out in
// a later turn, so the hub can read everything, answer and close before it. Linux hands the client the answer first.
it('a project whose last, empty write fails after the hub answered and closed does not crash', async () => {
  const h = hub();
  const [near, far] = duplexPair();
  createServer((req, res) => void h['handle'](SHOP, req, res)).emit('connection', far);
  let failTail!: () => void;
  const socket = new Duplex({
    read() { near.resume(); },
    writev(chunks, done) {
      failTail = () => done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      near.write(Buffer.concat(chunks.map((c) => Buffer.from(c.chunk as Uint8Array))));
    },
  });
  Object.assign(socket, { setTimeout: () => socket, setKeepAlive: () => socket, ref: () => socket, unref: () => socket }); // what the agent uses of a net.Socket
  near.on('data', (d) => socket.push(d));
  const unhandled = vi.fn(); // instead of the uncaught exception of an 'error' without a listener
  const emit = socket.emit.bind(socket) as (event: string, ...a: unknown[]) => boolean;
  socket.emit = ((event: string, ...a: unknown[]) => (event === 'error' && !socket.listenerCount('error') ? unhandled(a[0]) : emit(event, ...a)) as boolean) as typeof socket.emit;
  const connect = vi.spyOn(globalAgent, 'createConnection').mockReturnValue(socket);
  try {
    const res = await socketFetch('unused')('http://hub/bot/setMyCommands', { method: 'POST', body: ' '.repeat(100_000) });
    expect(await res.json()).toMatchObject({ error_code: 403 });
    await settled();
    const closed = new Promise((r) => { socket.once('close', r); }); // comes after 'error'
    failTail();
    await closed;
    expect(unhandled).not.toHaveBeenCalled();
  } finally { connect.mockRestore(); }
});

describe.skipIf(!(await unixSocketsAllowed()))('topic hub: the project sockets (needs Unix sockets; skipped where the sandbox refuses them with EPERM)', () => {
  let open: TopicHub | undefined;
  afterEach(async () => { await open?.close(); open = undefined; });
  const listening = async (over: Partial<TopicHubOptions> = {}) => { open = hub([], over); await open.listen(); return open; };

  it('the service opens one per project with a topic, follows the registry, and closes them when it stops', async () => {
    mkdirSync(join(home.home, 'service'), { recursive: true, mode: 0o755 });
    writeFileSync(socketFile(SHOP), ''); // left by a crash
    const seen: unknown[] = [];
    const look = () => { seen.push([SHOP, BLOG, OLD].map(isSocket)); };
    await telegram([]).serve({ steps: [async () => {
      look();
      seen.push([dirname(socketFile(SHOP)), socketFile(SHOP), socketFile(BLOG)].map((p) => statSync(p).mode & 0o777));
      const reg = await loadRegistry();
      delete reg.projects[SHOP]!.topicId;
      reg.projects[OLD]!.topicId = 33;
      await saveRegistry(reg);
    }, look] });
    expect(seen).toEqual([[true, true, false], [0o700, 0o600, 0o600], [false, true, true]]);
    expect([SHOP, BLOG, OLD].map((p) => existsSync(socketFile(p)))).toEqual([false, false, false]);
  });

  it('a minions home too long for a socket path stops the service, and the message names MINIONS_HOME', async () => {
    process.env.MINIONS_HOME = join(home.root, 'x'.repeat(100)); // home.cleanup() restores it
    await provisionPublisherToken({ token: TOKEN });
    await saveDefaults({ telegram: { owner: String(OWNER), group: String(GROUP) } });
    const logs: string[] = [];
    const fetch = vi.fn();
    expect(await runPublisher({ fetch, passes: [], log: (l) => logs.push(l), cliChanged: () => false })).toBe(1);
    expect(logs).toEqual([expect.stringMatching(/not started: .* bytes .*shorter MINIONS_HOME/)]);
    expect(await readHeartbeat()).toMatchObject({ state: 'error', detail: expect.stringMatching(/MINIONS_HOME/) });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('getUpdates waits for the project\'s own updates, and a higher offset confirms them', async () => {
    const h = await listening();
    expect((await ask(SHOP, '/bot/getUpdates', { timeout: 0 })).body).toEqual({ ok: true, result: [] });
    const pending = vi.spyOn(h, 'pending');
    const poll = ask(SHOP, '/bot/getUpdates', { timeout: 50 });
    await vi.waitFor(() => expect(pending).toHaveBeenCalled());
    expect(await pending.mock.results[0]!.value).toEqual([]); // it has read an empty queue and waits
    const [other, mine, next] = [inTopic(22), inTopic(11), inTopic(11)];
    await h.accept([other, mine]);
    expect(await poll).toMatchObject({ status: 200, body: { ok: true, result: [mine] } });
    await h.accept([next]);
    expect((await ask(SHOP, '/bot/getUpdates', { offset: mine.update_id + 1, timeout: 50 })).body.result).toEqual([next]);
    expect(await queued(SHOP)).toEqual([next.update_id]);
    expect(await queued(BLOG)).toEqual([other.update_id]);
  });

  it('closing ends a waiting poll', async () => {
    const h = await listening();
    const pending = vi.spyOn(h, 'pending');
    const poll = ask(SHOP, '/bot/getUpdates', { timeout: 50 }).then(() => 'answered', () => 'closed');
    await vi.waitFor(() => expect(pending).toHaveBeenCalled());
    await h.close();
    expect(await poll).toBe('closed');
  });

  it('getMe is passed on with the server\'s token; every other method and a bad body are refused in the Bot API\'s shape', async () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => { urls.push(url); return new Response(JSON.stringify({ ok: true, result: { id: 1234567, is_bot: true } })); }) as unknown as typeof globalThis.fetch;
    await listening({ fetch });
    expect(await ask(SHOP, '/botanything/getMe')).toMatchObject({ status: 200, body: { ok: true, result: { id: 1234567 } } });
    for (const path of ['/bot/setMyCommands', '/bot/editMessageText', '/bot/toString', '/bot/getme', '/']) {
      expect(await ask(SHOP, path, { chat_id: OWNER, text: 'x' })).toMatchObject({ status: 403, body: { ok: false, error_code: 403, description: expect.stringMatching(/not available to a project/) } });
    }
    expect(await ask(SHOP, '/bot/getUpdates', 'no json')).toMatchObject({ status: 400, body: { ok: false, error_code: 400 } });
    const large = ' '.repeat(3 * 1024 * 1024);
    expect(await ask(SHOP, '/bot/getUpdates', large)).toMatchObject({ status: 413, body: { ok: false, error_code: 413 } });
    expect(await ask(SHOP, '/bot/setMyCommands', large)).toMatchObject({ status: 403 });
    expect(urls).toEqual([`https://api.telegram.org/bot${TOKEN}/getMe`]);
  });

  it('the token is in no answer and no log line', async () => {
    const leak = `bad request to https://api.telegram.org/bot${TOKEN}/getMe`;
    const logs: string[] = [];
    let down = false;
    const fetch = (async () => { if (down) throw new Error(leak); return new Response(JSON.stringify({ ok: false, error_code: 400, description: leak }), { status: 400 }); }) as unknown as typeof globalThis.fetch;
    const h = await listening({ fetch, log: (l) => logs.push(l) });
    const refused = await ask(SHOP, `/bot${TOKEN}/getMe`);
    expect(refused).toMatchObject({ status: 400, body: { ok: false, error_code: 400, description: expect.stringMatching(/^bad request to .*REDACTED/) } });
    down = true;
    const unreachable = await ask(SHOP, `/bot${TOKEN}/getMe`);
    expect(unreachable).toMatchObject({ status: 502, body: { ok: false, error_code: 502 } });
    vi.spyOn(h, 'pending').mockRejectedValueOnce(new Error(leak));
    const broken = await ask(SHOP, `/bot${TOKEN}/getUpdates`);
    expect(broken).toMatchObject({ status: 500, body: { ok: false, error_code: 500 } });
    await h.close();
    await runPublisher({ fetch, passes: [], log: (l) => logs.push(l), cliChanged: () => false, signal: AbortSignal.timeout(10_000), sleep: async () => { throw new Error('stop'); } }).catch(() => undefined);
    expect(logs.join('\n')).toMatch(/request refused: bad request.*REDACTED[^]*publisher: could not reach/);
    expect([refused.raw, unreachable.raw, broken.raw, ...logs].join('\n')).not.toContain(TOKEN.split(':')[1]);
  });
});

/** The project's side of build 9: its own Bot API client, with the transport that goes to the socket. */
const client = (project: string) => new BotApi({
  token: 'none', errors: { auth: { message: 'auth', hint: '' }, conflict: { message: 'conflict', hint: '' } }, fetch: socketFetch(socketFile(project)),
});

describe.skipIf(!(await unixSocketsAllowed()))('topic hub: scoped sends and files (needs Unix sockets; skipped where the sandbox refuses them with EPERM)', () => {
  let open: TopicHub | undefined;
  afterEach(async () => { await open?.close(); open = undefined; });

  /** Telegram, noting each call; `answer` may replace its answer. */
  async function start(over: Partial<TopicHubOptions> = {}, answer: (method: string) => Response | undefined = () => undefined) {
    const calls: { method: string; fields: Fields }[] = [];
    let id = 500;
    const fetch = (async (url: string, init: RequestInit) => {
      const [, download, method] = /^https:\/\/api\.telegram\.org\/(file\/)?bot1234567:A{35}\/(.+)$/.exec(url)!;
      const fields = init.body instanceof FormData ? Object.fromEntries(init.body) : init.body ? JSON.parse(init.body as string) as Fields : {};
      calls.push({ method: method!, fields });
      const other = answer(method!);
      if (other) return other;
      if (download) return new Response('file bytes');
      const result = method === 'getFile' ? { file_id: fields.file_id, file_path: 'photos/file 1.jpg' }
        : method === 'sendChatAction' ? true
          : method === 'stopPoll' ? { id: 'poll-1', is_closed: true }
            : { message_id: ++id, ...(method === 'sendPoll' ? { poll: { id: `poll-${id}` } } : {}) };
      return new Response(JSON.stringify({ ok: true, result }));
    }) as unknown as typeof globalThis.fetch;
    const restart = async () => { await open?.close(); open = hub([], { fetch, ...over }); await open.listen(); return open; };
    return { calls, restart, hub: await restart() };
  }
  const refusal = (status: number, why: RegExp) => ({ status, body: { ok: false, error_code: status, description: expect.stringMatching(why) } });
  const localFile = () => { const path = join(home.root, 'note.txt'); writeFileSync(path, 'my file'); return path; };

  it('the project\'s Bot API client works over the socket; the hub sets chat and topic, whatever the project sent', async () => {
    const { calls, hub: h, restart } = await start();
    const api = client(SHOP);
    const received = inTopic(11, { message_id: 77, photo: [{ file_id: 'small' }, { file_id: 'large' }] });
    await h.accept([received]);
    const first = await api.sendMessage(OWNER, '<b>hi</b>', { html: true, replyTo: 77 });
    expect(first).toBe(501);
    const poll = await api.sendPoll(-5, 'Which?', ['a', 'b'], { multiple: true });
    expect(poll).toEqual({ messageId: 502, pollId: 'poll-502' });
    expect(await api.sendPhoto(-5, localFile(), { caption: 'look', replyTo: first! })).toBe(503); // a reply to its own message
    expect(await api.sendDocument(-5, localFile())).toBe(504);
    await api.sendChatAction(-5);
    await restart(); // what belongs to the project is on disk
    await api.stopPoll(-5, poll!.messageId);
    const file = await api.getFile('large');
    await api.downloadFile(file.file_path!, join(home.root, 'got'), 100);
    expect(readFileSync(join(home.root, 'got'), 'utf8')).toBe('file bytes');

    const to = { chat_id: GROUP, message_thread_id: 11 };
    const form = { chat_id: String(GROUP), message_thread_id: '11' };
    expect(calls).toEqual([
      { method: 'sendMessage', fields: { ...to, text: '<b>hi</b>', parse_mode: 'HTML', disable_web_page_preview: true, reply_parameters: { message_id: 77, allow_sending_without_reply: true } } },
      { method: 'sendPoll', fields: { ...to, question: 'Which?', options: [{ text: 'a' }, { text: 'b' }], is_anonymous: false, allows_multiple_answers: true } },
      { method: 'sendPhoto', fields: { ...form, caption: 'look', photo: expect.any(File), reply_parameters: '{"message_id":501,"allow_sending_without_reply":true}' } },
      { method: 'sendDocument', fields: { ...form, document: expect.any(File) } },
      { method: 'sendChatAction', fields: { ...to, action: 'typing' } },
      { method: 'stopPoll', fields: { chat_id: GROUP, message_id: 502 } },
      { method: 'getFile', fields: { file_id: 'large' } },
      { method: 'photos/file%201.jpg', fields: {} },
    ]);
    const sent = calls[3]!.fields.document as File;
    expect([sent.name, await sent.text()]).toEqual(['note.txt', 'my file']);
    const answer = vote('poll-502');
    await open!.accept([answer]); // the hub recorded the poll as the project's
    expect(await queued(SHOP)).toEqual([received.update_id, answer.update_id]);
  });

  it('passes only listed fields on', async () => {
    const { calls, hub: h } = await start();
    await h.accept([inTopic(11, { message_id: 77 })]);
    const extra = { chat_id: OWNER, message_thread_id: 22, business_connection_id: 'x', entities: [], link_preview_options: { url: 'https://e.example' } };
    await ask(SHOP, '/bot/sendMessage', { ...extra, text: 'a', parse_mode: { a: 1 }, reply_parameters: { message_id: 77, chat_id: -5, quote: 'q' } });
    await ask(SHOP, '/bot/sendMessage', { ...extra, text: 'b', reply_to_message_id: 77 });
    await ask(SHOP, '/bot/sendPoll', { ...extra, question: 'q', options: ['a', { text: 'b', media: { type: 'photo', media: 'https://e.example/x.jpg' } }], media: { type: 'photo', media: 'id' } });
    const to = { chat_id: GROUP, message_thread_id: 11 };
    const reply_parameters = { message_id: 77, allow_sending_without_reply: false };
    expect(calls.map((c) => c.fields)).toEqual([
      { ...to, text: 'a', reply_parameters }, { ...to, text: 'b', reply_parameters }, { ...to, question: 'q', options: [{ text: 'a' }, { text: 'b' }] },
    ]);
  });

  describe('refused in the Bot API\'s shape, and nothing reaches Telegram', () => {
    // BLOG owns message 88, poll message 501, the file `theirs` and its path; SHOP owns message 77.
    it.each<[string, string, Fields, number, RegExp]>([
      ['another project\'s poll', '/bot/stopPoll', { message_id: 501 }, 403, /sent no such poll/],
      ['a message that is no poll', '/bot/stopPoll', { message_id: 77 }, 403, /sent no such poll/],
      ['another project\'s file', '/bot/getFile', { file_id: 'theirs' }, 403, /received no such file/],
      ['the path of another project\'s file', '/file/bot/photos/file%201.jpg', {}, 403, /received no such file/],
      ['a path outside the files', '/file/bot/../bot/getMe', {}, 403, /received no such file/],
      ['a file id instead of an upload', '/bot/sendPhoto', { photo: 'theirs' }, 400, /not a file id or a URL/],
      ['a URL instead of an upload', '/bot/sendDocument', { document: 'https://e.example/x' }, 400, /not a file id or a URL/],
      ['buttons', '/bot/sendMessage', { text: 'x', reply_markup: { inline_keyboard: [] } }, 403, /reply_markup/],
      ['a reply to another project\'s message', '/bot/sendMessage', { text: 'x', reply_parameters: { message_id: 88 } }, 403, /message to reply to/],
      ['the same in the older form', '/bot/sendMessage', { text: 'x', reply_to_message_id: 88 }, 403, /message to reply to/],
      ['a poll option without a text', '/bot/sendPoll', { question: 'q', options: [{ media: 'x' }] }, 400, /list of texts/],
    ])('%s', async (_, path, body, status, why) => {
      const { calls, hub: h } = await start();
      await h.accept([inTopic(11, { message_id: 77 }), inTopic(22, { message_id: 88, document: { file_id: 'theirs' } })]);
      expect(await client(BLOG).sendPoll(GROUP, 'q', ['a', 'b'])).toMatchObject({ messageId: 501 });
      await client(BLOG).getFile('theirs');
      calls.length = 0;
      expect(await ask(SHOP, path, body)).toMatchObject(refusal(status, why));
      expect(calls).toEqual([]);
    });
  });

  it('every send goes through the pacer: a 429 is waited out and the send repeated', async () => {
    const c = clock();
    let refuse = false;
    const { calls } = await start(c, () => {
      refuse = !refuse;
      return refuse ? new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 7 } }), { status: 429 }) : undefined;
    });
    const api = client(SHOP);
    await open!.recordPoll(SHOP, 'p', 9);
    const sends = [() => api.sendMessage(1, 'x'), () => api.sendPoll(1, 'q', ['a', 'b']), () => api.stopPoll(1, 9), () => api.sendPhoto(1, localFile()), () => api.sendDocument(1, localFile()), () => api.sendChatAction(1)];
    for (const [i, send] of sends.entries()) {
      await send();
      expect(c.t).toBe((i + 1) * 7000);
    }
    expect(calls).toHaveLength(2 * sends.length);
  });

  it('a queued send whose project loses its topic meanwhile is refused, never posted in General', async () => {
    const c = clock();
    const dropTopic = async (ms: number) => {
      c.t += ms;
      const registry = await loadRegistry();
      delete registry.projects[SHOP]!.topicId;
      await saveRegistry(registry);
    };
    const { calls } = await start({ now: c.now, sleep: dropTopic }, () => new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 0 } }), { status: 429 }));
    expect(await ask(SHOP, '/bot/sendMessage', { text: 'x' })).toMatchObject(refusal(403, /has no topic/));
    expect(calls.map((call) => call.fields.message_thread_id)).toEqual([11]);
  });

  it.each(['Bad Request: message thread not found', 'Bad Request: TOPIC_DELETED'])('a deleted topic is recreated once and the send repeated there (%s)', async (description) => {
    let creates = true;
    const { calls, hub: h } = await start({}, (method) => {
      const { fields } = calls.at(-1)!;
      if (method === 'createForumTopic' && creates) return new Response(JSON.stringify({ ok: true, result: { message_thread_id: 44 } }));
      return method === 'createForumTopic' || fields.message_thread_id === 11 ? new Response(JSON.stringify({ ok: false, error_code: 400, description }), { status: 400 }) : undefined;
    });
    await h.accept([inTopic(11, { message_id: 77 })]);
    creates = false; // Telegram refuses: its error is the answer, and nothing is repeated
    expect(await ask(SHOP, '/bot/sendMessage', { text: 'x' })).toMatchObject({ status: 400 });
    expect(calls.map((c) => c.method)).toEqual(['sendMessage', 'createForumTopic']);
    creates = true;
    calls.length = 0;
    const answers = await Promise.all([ask(SHOP, '/bot/sendMessage', { text: 'a', reply_parameters: { message_id: 77 } }), ask(SHOP, '/bot/sendMessage', { text: 'b' })]);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(calls.map((c) => [c.method, c.fields.message_thread_id ?? c.fields.name])).toEqual([['sendMessage', 11], ['createForumTopic', 'shop'], ['sendMessage', 44], ['sendMessage', 44]]);
    expect((await loadRegistry()).projects).toMatchObject({ [SHOP]: { topicId: 44 }, [BLOG]: { topicId: 22 } });
    const next = inTopic(44);
    await h.accept([next]);
    expect(await queued(SHOP)).toContain(next.update_id);
  });

  it('Telegram\'s own error is passed on, and a sent message is answered as sent even when it cannot be remembered', async () => {
    const logs: string[] = [];
    let gone = true;
    await start({ log: (l) => logs.push(l) }, () => (gone ? new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: message text is empty' }), { status: 400 }) : undefined));
    expect(await ask(SHOP, '/bot/sendMessage', { text: 'x' })).toMatchObject(refusal(400, /text is empty/));
    gone = false;
    writeFileSync(join(home.home, 'service', 'queue'), ''); // a file where the directory belongs
    expect(await ask(SHOP, '/bot/sendMessage', { text: 'x' })).toMatchObject({ status: 200, body: { ok: true, result: { message_id: 501 } } });
    expect(logs).toEqual([expect.stringMatching(/could not remember a message/)]);
  });

  it('the token is in no answer, file path or log line of a send, a getFile or a download', async () => {
    const leak = `bad request to https://api.telegram.org/bot${TOKEN}/x`;
    const logs: string[] = [];
    let mode: 'ok' | 'error' | 'down' = 'ok';
    const { hub: h } = await start({ log: (l) => logs.push(l) }, () => {
      if (mode === 'down') throw new Error(leak);
      return mode === 'error' ? new Response(JSON.stringify({ ok: false, error_code: 400, description: leak }), { status: 400 }) : undefined;
    });
    await h.accept([inTopic(11, { document: { file_id: 'mine' } })]);
    const raw: string[] = [];
    const all = async () => {
      const answers = [await ask(SHOP, `/bot${TOKEN}/getFile`, { file_id: 'mine' }), await ask(SHOP, `/bot${TOKEN}/sendMessage`, { text: 'x' })];
      if (mode !== 'ok') answers.push(await ask(SHOP, `/file/bot${TOKEN}/photos/file%201.jpg`));
      raw.push(...answers.map((a) => a.raw));
      return answers.map((a) => a.status);
    };
    expect(await all()).toEqual([200, 200]);
    mode = 'error';
    expect(await all()).toEqual([400, 400, 502]);
    mode = 'down';
    expect(await all()).toEqual([502, 502, 502]);
    expect(logs).toHaveLength(4);
    expect([...raw, ...logs].join('\n')).not.toContain(TOKEN.split(':')[1]);
  });
});
