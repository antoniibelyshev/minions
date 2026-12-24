// The topic hub, inbound (docs/design/minions-server.md S2): the host service's real poll loop against a fake Bot API
// that keeps an update until a getUpdates call confirms it with a higher offset, as Telegram does.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publisherPaths } from '../../src/core/paths.js';
import { loadDefaults, saveDefaults } from '../../src/host/auth.js';
import { provisionPublisherToken } from '../../src/host/credentials.js';
import { callbackData, fileStateStore, runPublisher, type PublisherOps } from '../../src/host/publisher.js';
import { readHeartbeat } from '../../src/host/publisher-service.js';
import { saveRegistry } from '../../src/host/registry.js';
import { HUB_UPDATES, QUEUE_MAX, TopicHub, queueFile } from '../../src/host/topic-hub.js';
import type { TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { withHome } from './fixtures.js';

const OWNER = 4242;
const GROUP = -1001234567890;
const SHOP = '11111111-1111-4111-8111-111111111111';
const BLOG = '22222222-2222-4222-8222-222222222222';
const OLD = '33333333-3333-4333-8333-333333333333'; // has a bot of its own: no topicId

let home: ReturnType<typeof withHome>;
beforeEach(async () => {
  home = withHome();
  await provisionPublisherToken({ token: `1234567:${'A'.repeat(35)}` });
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
  /** Runs the service until nothing waits, or until its first failure. */
  const serve = async () => {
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
        if (!t.waiting.length) ac.abort();
      } else if (method !== 'setMyCommands') t.calls.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result }));
    }) as unknown as typeof globalThis.fetch;
    await runPublisher({ fetch, ops, passes: [], signal: ac.signal, log: (l) => logs.push(l), cliChanged: () => false, sleep: async () => { ac.abort(); } });
    return logs;
  };
  return Object.assign(t, { serve });
}
const hub = (told: unknown[] = []) => new TopicHub({ group: GROUP, ownerId: OWNER, log: () => undefined, tell: async (...a) => { told.push(a); } });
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
    const logs = await t.serve();
    expect(logs.filter((l) => /General has no commands yet/.test(l))).toHaveLength(3);
    expect(t.calls).toEqual([]);
    await nothingQueued();
  });

  it('a button press goes to the publisher', async () => {
    const press = (from: { id: number; is_bot?: boolean }, chat: number) => ({ update_id: uid++, callback_query: { id: `cb${uid}`, data: callbackData('pub', 'a'.repeat(24)), from, message: { message_id: 1, chat: { id: chat } } } }) as TelegramUpdate;
    await fileStateStore.save({ version: 1, prompts: [], handled: [] });
    const mine = press({ id: OWNER }, OWNER);
    const t = telegram([press({ id: 7 }, OWNER), press({ id: OWNER, is_bot: true }, OWNER), press({ id: OWNER }, -5), mine]);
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

  it('a full queue drops the oldest and tells the topic once', async () => {
    const updates = Array.from({ length: QUEUE_MAX }, () => inTopic(11));
    mkdirSync(dirname(queueFile(SHOP)), { recursive: true });
    writeFileSync(queueFile(SHOP), JSON.stringify({ version: 1, updates }));
    const told: unknown[] = [];
    await hub(told).accept([inTopic(11), inTopic(11)]);
    expect((await queued(SHOP))[0]).toBe(updates[2]!.update_id);
    expect(await queued(SHOP)).toHaveLength(QUEUE_MAX);
    expect(told).toEqual([[GROUP, 11, expect.stringMatching(/oldest are dropped/)]]);
  });
});

it('without a bound group the service polls and answers in the private chat as before', async () => {
  await saveDefaults({ telegram: { owner: String(OWNER) } });
  const t = telegram([inTopic(11), inGeneral({ chat: { id: OWNER, type: 'private' } })]);
  await t.serve();
  expect(t.polls[0]).toMatchObject({ allowed_updates: ['message', 'callback_query'] });
  expect(t.calls).toMatchObject([{ method: 'sendMessage', body: { chat_id: OWNER } }]);
  await nothingQueued();
});
