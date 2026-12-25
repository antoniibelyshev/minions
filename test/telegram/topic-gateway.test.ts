// The project's side of its topic (docs/design/minions-server.md S2): the real gateway against the server's real socket
// (TopicHub), with a fake Telegram behind it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectPaths } from '../../src/core/paths.js';
import { saveDefaults } from '../../src/host/auth.js';
import { hostChannelFacts } from '../../src/host/channel-cli.js';
import { materializeSecrets, provisionTelegramToken, telegramCredentialStatus } from '../../src/host/credentials.js';
import { loadRegistry, saveRegistry, setTopic } from '../../src/host/registry.js';
import { TopicHub, NOT_OWN_REPLY } from '../../src/host/topic-hub.js';
import { channelToken, launchFingerprint } from '../../src/runtime/coordinator.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { runGateway } from '../../src/runtime/gateway.js';
import { goalQuestionOf, pollsToStop } from '../../src/runtime/goal-intake.js';
import { repliedOutbox } from '../../src/runtime/observation.js';
import { enqueue } from '../../src/runtime/outbox.js';
import { recordSent, resolveRoute, threadReplyTarget, TOPIC_KEY_BASE } from '../../src/runtime/router.js';
import { pendingInbox } from '../../src/runtime/session-store.js';
import { HUB_ID_BASE } from '../../src/telegram/hub-gateway.js';
import { projectTopic, topicAccess, topicSender } from '../../src/telegram/topic.js';
import { LAUNCH_ENV, type TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { unixSocketsAllowed, withHome } from '../host/fixtures.js';
import { defaults } from '../helpers.js';

const TOKEN = `1234567:${'A'.repeat(35)}`;
const OWNER = 4242;
const GROUP = -1001234567890;
const TOPIC = 11;
const ID = '11111111-1111-4111-8111-111111111111';

let home: ReturnType<typeof withHome>;
let db: RuntimeDb;
beforeEach(async () => {
  home = withHome(true);
  await saveDefaults({ telegram: { owner: String(OWNER), group: String(GROUP) } });
  await saveRegistry({ version: 1, projects: { [ID]: { gitCommonDir: '/r/.git', repoPath: '/r', visibility: 'private', topicId: TOPIC } } });
  db = new RuntimeDb(join(home.root, 'minions.db'));
});
afterEach(() => { db.close(); home.cleanup(); });

let uid = 100;
const say = (message_id: number, over: object): TelegramUpdate =>
  ({ update_id: uid++, message: { message_id, from: { id: OWNER }, chat: { id: GROUP, type: 'supergroup' }, is_topic_message: true, message_thread_id: TOPIC, ...over } });

describe.skipIf(!(await unixSocketsAllowed()))('the gateway in a topic (needs Unix sockets; skipped where the sandbox refuses them with EPERM)', () => {
  it('routes, polls, saves and sends files, and answers /budget and /observe over the socket, without a token', async () => {
    const calls: { method: string; fields: Record<string, unknown> }[] = [];
    let next = 50;
    const telegram = (async (url: string, init?: { body?: string | FormData }) => {
      if (url.includes('/file/')) return new Response('jpeg');
      const method = url.split('/').pop()!;
      const fields: Record<string, unknown> = init?.body instanceof FormData ? Object.fromEntries(init.body) : JSON.parse(init!.body as string);
      calls.push({ method, fields });
      const result = method === 'getFile' ? { file_id: fields.file_id, file_path: 'photos/1.jpg' } : { message_id: next++, ...(method === 'sendPoll' ? { poll: { id: 'poll-1' } } : {}) };
      return new Response(JSON.stringify({ ok: true, result }));
    }) as unknown as typeof fetch;
    const hub = new TopicHub({ group: GROUP, ownerId: OWNER, log: () => undefined, tell: async () => undefined, token: TOKEN, fetch: telegram });
    await hub.listen();
    // The old bot's chat had a message 21 too, of another session.
    enqueue(db, { key: 'old', kind: 'status', text: 'old', session: 'task:task-7' });
    recordSent(db, { messageId: 21, keys: ['old'] });
    db.exec("UPDATE outbox SET delivered_at = '2026-01-01T00:00:00.000Z'");

    const state = join(home.root, 'state');
    const channel = join(home.root, 'channel');
    mkdirSync(state);
    const stop = new AbortController();
    const logs: string[] = [];
    const running = runGateway({
      topic: await projectTopic(ID), env: { [LAUNCH_ENV]: 'L1' }, telegramStateDir: channel, logFile: join(state, 'gateway.log'), tickSeconds: 0.01, signal: stop.signal, echo: (l) => logs.push(l),
      db, state, config: async () => defaults(), controlBase: async () => defaults(), knownTasks: async () => [], tasks: async () => [], task: async () => null,
      fileRoots: { allowed: [state], denied: [] }, billing: 'subscription',
      readLaunch: async () => ({ pid: 42, launchId: 'L1' }), proc: { alive: () => true, cmdline: () => null, parentOf: () => 42, startTime: () => 's', kill: () => undefined },
    });
    const sent = (method: string) => calls.filter((c) => c.method === method).map((c) => c.fields);
    const inbox = (key: string) => pendingInbox(db, key).map((m) => m.text).join('\n');
    try {
      const thread = `thread:${TOPIC_KEY_BASE + 21}`;
      await hub.accept([say(21, { text: 'hello', reply_to_message: { message_id: TOPIC, forum_topic_created: { name: 'shop' } } })]);
      await vi.waitFor(() => expect(inbox(thread)).toBe('hello'));
      await hub.accept([say(22, { caption: 'look', photo: [{ file_id: 'F1' }], reply_to_message: { message_id: 21, text: 'hello' } })]);
      await vi.waitFor(() => expect(inbox(thread)).toMatch(/photo saved: .*22-photo\.jpg\)\nlook/));
      expect(inbox('task:task-7')).toBe('');

      const report = join(state, 'report.txt');
      writeFileSync(report, 'numbers');
      enqueue(db, { key: 'q', kind: 'question', text: 'Ship it?', options: ['Yes', 'No'], session: thread });
      enqueue(db, { key: 'done', kind: 'status', text: 'Done.', files: [report], session: thread });
      await vi.waitFor(() => expect(sent('sendDocument')).toHaveLength(1));
      expect(sent('sendPoll')).toMatchObject([{ question: expect.stringContaining('Ship it?'), reply_parameters: { message_id: 22 } }]);
      await hub.accept([{ update_id: uid++, poll_answer: { poll_id: 'poll-1', user: { id: OWNER }, option_ids: [0] } }]);
      await vi.waitFor(() => expect(inbox(thread)).toMatch(/\[poll answer\] .*: Yes/));
      expect(db.get('SELECT answered_at FROM outbox WHERE dedup_key = ?', 'q')).toMatchObject({ answered_at: expect.any(String) });

      await hub.accept([say(23, { text: '/budget day 20M' }), say(24, { text: '/observe slow today' })]);
      await vi.waitFor(() => expect(sent('sendMessage').map((f) => f.text).join('\n')).toMatch(/Daily token cap set to 20M[\s\S]*Observation queued/));

      const sends = calls.filter((c) => /^send/.test(c.method));
      for (const c of sends) expect([String(c.fields.chat_id), String(c.fields.message_thread_id)]).toEqual([String(GROUP), String(TOPIC)]);
      expect(sent('setMyCommands')).toEqual([]);
      expect(readFileSync(join(channel, 'channel.lock'), 'utf8')).toContain('L1'); // what `status` reads the poller state from
      expect(existsSync(join(channel, 'access.json'))).toBe(false);
      expect(logs.join('\n')).not.toMatch(/failed/);
    } finally {
      stop.abort();
      await running;
      await hub.close();
      hub.stop();
    }
  });

  it('hears the owner in a recreated topic without a restart, and no longer in the old one', async () => {
    const telegram = (async () => new Response(JSON.stringify({ ok: true, result: { message_id: 50 } }))) as unknown as typeof fetch;
    const hub = new TopicHub({ group: GROUP, ownerId: OWNER, log: () => undefined, tell: async () => undefined, token: TOKEN, fetch: telegram });
    await hub.listen();
    const state = join(home.root, 'state');
    mkdirSync(state);
    const topic = (await projectTopic(ID))!;
    let held = Promise.resolve();
    const stop = new AbortController();
    const running = runGateway({
      topic: { ...topic, currentThread: () => held.then(topic.currentThread) }, env: { [LAUNCH_ENV]: 'L1' }, telegramStateDir: join(home.root, 'channel'), logFile: join(state, 'gateway.log'), tickSeconds: 0.01, signal: stop.signal,
      db, state, config: async () => defaults(), controlBase: async () => defaults(), knownTasks: async () => [], tasks: async () => [], task: async () => null,
      fileRoots: { allowed: [state], denied: [] }, billing: 'subscription',
      readLaunch: async () => ({ pid: 42, launchId: 'L1' }), proc: { alive: () => true, cmdline: () => null, parentOf: () => 42, startTime: () => 's', kill: () => undefined },
    });
    const heard = () => db.all<{ text: string }>('SELECT text FROM session_inbox ORDER BY id').map((r) => r.text);
    try {
      await hub.accept([say(21, { text: 'first' })]);
      await vi.waitFor(() => expect(heard()).toEqual(['first']));
      let release!: () => void;
      held = new Promise((res) => { release = res; }); // the old topic's message is gated only after the change
      await hub.accept([say(22, { text: 'from the old topic' })]);
      await setTopic(ID, 44); // as the hub's recreateTopic does
      release();
      await hub.accept([say(23, { text: 'in the new topic', message_thread_id: 44 })]);
      await vi.waitFor(() => expect(heard()).toEqual(['first', 'in the new topic']));
    } finally {
      stop.abort();
      await running;
      await hub.close();
      hub.stop();
    }
  });

  it('a reply to a message the server has forgotten is sent without the reply; other failures are not repeated', async () => {
    const tried: (number | null | undefined)[] = [];
    let why = `returned 403: ${NOT_OWN_REPLY}`;
    const send = async (o: { replyTo?: number | null }) => { tried.push(o.replyTo); if (o.replyTo) throw new Error(why); return 9; };
    const s = topicSender({ send, sendChunks: async (o) => [await send(o)], sendPoll: async (o) => ({ messageId: await send(o), pollId: 'p' }), sendFile: send, stopPoll: async () => undefined });
    expect(await s.sendChunks!({ text: 'x', replyTo: 5 })).toEqual([9]);
    why = 'network down';
    await expect(s.send({ text: 'x', replyTo: 5 })).rejects.toThrow('network down');
    expect(tried).toEqual([5, null, 5]);
  });
});

describe('message ids of two chats', () => {
  it('an id recorded in one chat is unknown in the other, in every lookup', () => {
    mkdirSync(join(home.root, 'goals'));
    enqueue(db, { key: 'goal:p1', kind: 'question', text: 'Goal?', options: ['A', 'B'], session: 'task:task-7' });
    recordSent(db, { messageId: 5, keys: ['goal:p1'], ref: '77' });
    const seen = () => [
      resolveRoute(db, { text: 'hm', replyToMessageId: 5 }).rule, resolveRoute(db, { text: 'see #77' }).rule, resolveRoute(db, { text: 'see #5' }).rule,
      threadReplyTarget(db, 'task:task-7'), goalQuestionOf(db, 5), repliedOutbox(db, 5)?.kind ?? null,
    ];
    const known = ['reply', 'ref', 'ref', 5, 'goal:p1', 'question'];
    expect(seen()).toEqual(known);
    db.setTelegramChat(GROUP);
    expect(seen()).toEqual(['general', 'general', 'general', null, null, null]);
    expect(pollsToStop(db, home.root)).toEqual([]);
    expect(resolveRoute(db, { text: 'new', messageId: 5, threads: true }).target).toBe(`thread:${TOPIC_KEY_BASE + 5}`);
    expect(TOPIC_KEY_BASE).toBeGreaterThan(HUB_ID_BASE); // telegram-hub's own thread keys
    db.setTelegramChat(null);
    expect(seen()).toEqual(known);
    expect(resolveRoute(db, { text: 'new', messageId: 5, threads: true }).target).toBe('thread:5');
  });
});

describe('a project with a topic needs no token', () => {
  it('a stored token is not copied to its secrets directory, and the launch takes the topic instead', async () => {
    const file = projectPaths(ID).telegramTokenFile;
    const reg = await loadRegistry();
    const topicId = reg.projects[ID]!.topicId;
    delete reg.projects[ID]!.topicId;
    await saveRegistry(reg);
    await provisionTelegramToken({ projectId: ID, token: TOKEN, repoPath: '/r', platform: 'linux', env: {} });
    await materializeSecrets(ID);
    expect(readFileSync(file, 'utf8')).toContain(TOKEN); // its own bot: as before
    const own = await channelToken(ID, file);
    expect(own).toMatchObject({ token: TOKEN });
    expect([await projectTopic(ID), await topicAccess(ID)]).toEqual([null, null]);

    reg.projects[ID]!.topicId = topicId;
    await saveRegistry(reg);
    expect((await materializeSecrets(ID)).telegram).toBe(false);
    expect(existsSync(file)).toBe(false);
    const topic = await channelToken(ID, file);
    expect(topic).toMatchObject({ state: 'ok' });
    expect(JSON.stringify(topic)).not.toContain(TOKEN);
    expect(launchFingerprint(defaults(), topic)).not.toBe(launchFingerprint(defaults(), own)); // the switch restarts the coordinator
    expect(await hostChannelFacts({ projectId: ID } as never)).toMatchObject({ token: 'ok' });
    expect(await telegramCredentialStatus(ID)).toMatchObject({ state: 'ok', detail: expect.stringContaining('topic') });
    expect(await topicAccess(ID)).toMatchObject({ state: 'ok', policy: 'topic' });
    await saveDefaults({ telegram: { owner: String(OWNER) } });
    await expect(projectTopic(ID)).rejects.toThrow(/no telegram\.group/);
    expect(await topicAccess(ID)).toMatchObject({ state: 'invalid' });
  });
});
