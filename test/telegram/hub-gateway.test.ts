// The gateway on telegram-hub (src/telegram/hub-gateway.ts, hub-client.ts): one shared bot in place of a bot of its own.
// The hub is an in-memory stand-in behind `fetch`; it keeps an event until it is acknowledged, like the real one.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { redact } from '../../src/core/output.js';
import { projectPaths } from '../../src/core/paths.js';
import { connectTeam } from '../../src/host/new-project.js';
import { HOST_SECRET_DIRS, readMountedToken } from '../../src/runtime/coordinator.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { deliverDue, routeInbound, runGateway, type GatewayDeps } from '../../src/runtime/gateway.js';
import { enqueue } from '../../src/runtime/outbox.js';
import { knownSecretValues } from '../../src/runtime/secrets.js';
import { getSession, pendingInbox } from '../../src/runtime/session-store.js';
import { botLabel, checkTelegramCredential, connectHubProject, hubAccess, HubClient, parseHubCredential, type HubEvent } from '../../src/telegram/hub-client.js';
import { HUB_CONSUMER, HUB_ID_BASE, HUB_OWNER, HubTransport } from '../../src/telegram/hub-gateway.js';
import { LAUNCH_ENV, TOKEN_FILE_ENV, type ChannelNotification } from '../../packages/telegram-channel/src/index.js';
import { defaults } from '../helpers.js';
import { tmp } from '../runtime/fixtures.js';

const KEY = 'thub_AbCdEfGhIjKlMnOpQrStUvWxYz012345';
// Joined at run time: a whole token-shaped literal would be stopped by the publish scan (src/host/publish.ts).
const BOT_TOKEN = '123456789:' + 'AAHfakefakefakefakefakefakefake_-0123';
const TS = '2026-12-23T10:00:00.000Z';

interface Call { method: string; path: string; body: any; auth: string | null; consumer: string | null }
class FakeHub {
  calls: Call[] = [];
  events: HubEvent[] = [];
  sent: { path: string; body: any }[] = [];
  down = false;
  paired = true;
  /** Overrides an answer: a status and a body, or undefined for the normal one. */
  on: (c: Call) => { status: number; body: unknown } | undefined = () => undefined;
  private keys = new Map<string, unknown>();
  private next = 1;

  fetch = (async (url: string | URL, init: RequestInit = {}) => {
    if (this.down) throw new TypeError('fetch failed');
    const u = new URL(url);
    const h = new Headers(init.headers);
    const options = u.searchParams.get('options');
    const c: Call = {
      method: init.method ?? 'GET', path: u.pathname.replace('/v1/', ''), auth: h.get('authorization'), consumer: h.get('x-hub-consumer'),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : options ? JSON.parse(options) : undefined,
    };
    this.calls.push(c);
    const o = this.on(c) ?? await this.answer(c, init.signal ?? undefined);
    return o.body instanceof Uint8Array ? new Response(new Uint8Array(o.body), { status: o.status }) : Response.json(o.body, { status: o.status });
  }) as typeof fetch;

  private async answer(c: Call, signal?: AbortSignal): Promise<{ status: number; body: unknown }> {
    if (c.path === 'events') {
      if (!this.events.length) await new Promise<void>((res, rej) => { setTimeout(res, 5); signal?.addEventListener('abort', () => rej(signal.reason), { once: true }); });
      return { status: 200, body: { events: this.events } };
    }
    if (c.path === 'events/ack') { this.events = this.events.filter((e) => !c.body.ids.includes(e.id)); return { status: 200, body: {} }; }
    if (c.path === 'project') return { status: 200, body: { name: 'demo', bot: 'hub_bot', paired: this.paired } };
    if (c.path.startsWith('files/')) return { status: 200, body: new Uint8Array([1, 2, 3]) };
    if (['messages', 'polls', 'files'].includes(c.path)) {
      const key = c.body.idempotency_key as string | undefined;
      if (key && this.keys.has(key)) return { status: 200, body: this.keys.get(key) };
      this.sent.push({ path: c.path, body: c.body });
      const id = this.next++;
      const body = { id, status: 'sent', message_ids: [1000 + id], ...(c.path === 'polls' ? { poll_id: `p${id}` } : {}) };
      if (key) this.keys.set(key, body);
      return { status: 200, body };
    }
    return { status: 200, body: {} };
  }
}

let db: RuntimeDb;
let state: string;
let hub: FakeHub;
let stop: AbortController;
let logs: string[];
let t: HubTransport;
beforeEach(() => {
  state = tmp('minions-hub-');
  db = new RuntimeDb(join(state, 'minions.db'));
  hub = new FakeHub();
  stop = new AbortController();
  logs = [];
  t = transport();
});
afterEach(() => { stop.abort(); vi.unstubAllGlobals(); db.close(); });

const transport = () => new HubTransport({
  hub: new HubClient({ key: KEY, port: 47821, consumer: HUB_CONSUMER, fetch: hub.fetch }), db, inboxDir: join(state, 'inbox'), signal: stop.signal, log: (l) => logs.push(l), pollMs: 1, retryMs: 1,
});
const deps = (): GatewayDeps => ({ db, state, config: async () => defaults(), knownTasks: async () => ['task-7'], log: (l) => logs.push(l), sender: t, isOwner: async (id) => id === HUB_OWNER });
const event = (e: Partial<HubEvent> & { id: number }): HubEvent => ({ type: 'message', message_id: e.id + 100, ts: TS, ...e });
/** Reads until every event is acknowledged. */
async function drain(route: (n: ChannelNotification) => Promise<void>): Promise<void> {
  const reading = t.run(route);
  await vi.waitFor(() => { if (hub.events.length) throw new Error('events left'); });
  stop.abort();
  await reading;
}

describe('the stored credential', () => {
  it('is a hub key, with a port when it is not the default one; a bot token stays a bot token', async () => {
    expect(parseHubCredential(`${KEY}\n`)).toEqual({ key: KEY, port: 47821 });
    expect(parseHubCredential(`${KEY}:5000`)).toEqual({ key: KEY, port: 5000 });
    for (const bad of [BOT_TOKEN, 'thub_short', `${KEY}:99999`, `${KEY}:x`, `x${KEY}`, '']) expect(parseHubCredential(bad)).toBeNull();
    expect(checkTelegramCredential(BOT_TOKEN)).toEqual({ token: BOT_TOKEN, botId: '123456789' });
    expect(checkTelegramCredential(`${KEY}:5000`)).toEqual({ token: `${KEY}:5000`, botId: checkTelegramCredential(KEY).botId });
    expect(() => checkTelegramCredential('nonsense')).toThrow();
    const file = join(state, 'telegram-bot-token');
    writeFileSync(file, `${KEY}\n`);
    expect(await readMountedToken(file)).toMatchObject({ state: 'ok', botId: expect.stringMatching(/^hub:[0-9a-f]{8}$/) });
  });
  it('is never shown: redacted by pattern, masked by value, and the hub directory is closed to the agents', async () => {
    const { botId } = checkTelegramCredential(KEY);
    expect(botLabel(botId)).toBe(`telegram-hub (${botId})`);
    expect(KEY).not.toContain(botId.slice(4));
    expect(redact(`key ${KEY}:5000 end`)).toBe('key thub_[REDACTED]:5000 end');
    const file = join(state, 'telegram-bot-token');
    writeFileSync(file, `${KEY}:5000\n`);
    expect(await knownSecretValues({ secretsDir: state, telegramTokenFile: file } as Parameters<typeof knownSecretValues>[0])).toEqual(expect.arrayContaining([`${KEY}:5000`, KEY]));
    expect(HOST_SECRET_DIRS).toContain('.telegram-hub');
  });
});

describe('connecting a project', () => {
  const setUp = (config = '{}') => {
    mkdirSync(join(state, 'keys'));
    writeFileSync(join(state, 'keys', '_admin.key'), 'admin-key\n');
    writeFileSync(join(state, 'keys', 'demo.key'), `${KEY}\n`);
    writeFileSync(join(state, 'config.json'), config);
    hub.on = (c) => (c.path === 'admin/projects' ? { status: 200, body: { name: 'demo', created: true } } : undefined);
  };
  const connect = () => connectHubProject({ name: 'demo', path: '/repo/demo', env: { TELEGRAM_HUB_DIR: state }, fetch: hub.fetch });

  it('registers the repository with the admin key and returns the project key', async () => {
    setUp();
    expect(await connect()).toEqual({ credential: KEY, project: 'demo', bot: 'hub_bot', paired: true });
    expect(hub.calls[0]).toMatchObject({ method: 'POST', path: 'admin/projects', auth: 'Bearer admin-key', body: { name: 'demo', path: '/repo/demo' } });
    expect(hub.calls[1]).toMatchObject({ path: 'project', auth: `Bearer ${KEY}` });
  });
  it('keeps a port that is not the default one with the key', async () => {
    setUp('{"port":5000}');
    expect((await connect()).credential).toBe(`${KEY}:5000`);
  });
  it('for a team, refuses a project already at the path, unless the team stores its key; a chosen name gets the team\'s own path', async () => {
    setUp();
    vi.stubEnv('TELEGRAM_HUB_DIR', state).stubEnv('MINIONS_HOME', join(state, 'home')).stubGlobal('fetch', hub.fetch);
    onTestFinished(() => { vi.unstubAllGlobals().unstubAllEnvs(); });
    const [id, team] = ['11111111-1111-4111-8111-111111111111', (botId?: string) => connectHubProject({ name: 'demo', path: '/repo/demo', team: { botId } })];
    const refused = { code: 'CONFLICT', message: expect.stringMatching(/"demo" at \/repo\/demo.*consumer/), hint: expect.stringContaining('--hub-project <name>') };
    expect((await team()).credential).toBe(KEY); // fresh
    await connectTeam({ projectId: id, repoPath: '/repo/app', name: 'app', hubProject: 'demo' });
    expect(hub.calls.at(-2)!.body).toEqual({ name: 'demo', path: projectPaths(id).dir });
    hub.on = (c) => (c.path === 'admin/projects' ? { status: 200, body: { name: 'demo', created: false } } : undefined);
    expect((await team(checkTelegramCredential(KEY).botId)).credential).toBe(KEY); // the team's own
    for (const other of [undefined, 'hub:00000000']) await expect(team(other)).rejects.toMatchObject(refused);
  });
  it('for a team, tells a project already at the path by its earlier key file when the hub does not say `created`', async () => {
    setUp();
    const file = join(state, 'keys', 'demo.key');
    const team = (name: string, botId?: string) => connectHubProject({ name, path: '/repo/demo', team: { botId }, env: { TELEGRAM_HUB_DIR: state }, fetch: hub.fetch });
    hub.on = (c) => {
      if (c.path !== 'admin/projects') return undefined;
      writeFileSync(file, `${KEY}\n`); // the hub writes the key of a new project
      return { status: 200, body: { name: 'demo' } };
    };
    // An app's project, also when it is named like the folder.
    for (const name of ['demo', 'other']) await expect(team(name)).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('"demo" at /repo/demo') });
    expect((await team('demo', checkTelegramCredential(KEY).botId)).credential).toBe(KEY); // the team's own
    rmSync(file);
    expect((await team('demo')).credential).toBe(KEY); // fresh
  });
  it('says what to do when the hub is not set up or not running', async () => {
    await expect(connect()).rejects.toMatchObject({ hint: 'Run `telegram-hub setup` first.' });
    setUp();
    hub.down = true;
    await expect(connect()).rejects.toMatchObject({ code: 'NETWORK_RETRYABLE', hint: expect.stringContaining('telegram-hub status') });
  });
  it('status: the pairing is the hub\'s', async () => {
    const file = join(state, 'token');
    writeFileSync(file, BOT_TOKEN);
    expect(await hubAccess(file, hub.fetch)).toBeNull();
    writeFileSync(file, KEY);
    expect(await hubAccess(file, hub.fetch)).toMatchObject({ state: 'ok', allowlisted: 1, detail: expect.stringContaining('@hub_bot') });
    hub.paired = false;
    expect(await hubAccess(file, hub.fetch)).toMatchObject({ state: 'unpaired' });
    hub.on = () => ({ status: 401, body: { error: { message: 'unknown key' } } });
    expect(await hubAccess(file, hub.fetch)).toMatchObject({ state: 'invalid', hint: expect.stringContaining('minions auth telegram --hub') });
  });
});

describe('inbound', () => {
  it('a message opens a thread, the answer replies to it, and a reply to the answer stays in the thread', async () => {
    hub.events = [event({ id: 1, text: 'set up docs' })];
    await drain(async (n) => { await routeInbound(deps(), n); });
    const key = `thread:${HUB_ID_BASE + 101}`;
    expect(getSession(db, key)).toMatchObject({ status: 'open' });
    stop = new AbortController(); t = transport();
    enqueue(db, { key: 'status:1', kind: 'status', text: 'On it.', session: key });
    expect((await deliverDue(deps())).sent).toEqual(['status:1']);
    expect(hub.sent).toMatchObject([{ path: 'messages', body: { text: 'On it.', reply_to: 101 } }]);
    hub.events = [event({ id: 2, text: 'use mkdocs', reply_to: { message_id: 1001, text: 'On it.' } })];
    await drain(async (n) => { expect(await routeInbound(deps(), n)).toEqual({ key, rule: 'reply' }); });
    expect(pendingInbox(db, key).map((m) => m.text)).toEqual(['set up docs', '(in reply to: "On it.")\nuse mkdocs']);
  });
  it('a question is a poll in its thread, and the vote answers it', async () => {
    const key = 'thread:200';
    await routeInbound(deps(), { content: 'which host?', meta: { message_id: '200', chat_id: '1' } }); // the bot used before
    enqueue(db, { key: 'question:1', kind: 'question', text: 'Where?', session: key, options: ['Pages', 'Netlify'] });
    await deliverDue(deps());
    expect(hub.sent).toMatchObject([{ path: 'polls', body: { question: 'Where?', options: ['Pages', 'Netlify', 'Other'] } }]);
    expect(hub.sent[0]!.body).not.toHaveProperty('reply_to'); // that message is in another bot's chat
    hub.events = [event({ id: 3, type: 'poll_answer', message_id: 1001, poll_id: 'p1', question: 'Where?', option_ids: [1], options: ['Netlify'] })];
    await drain(async (n) => { expect(await routeInbound(deps(), n)).toEqual({ key, rule: 'reply' }); });
    expect(db.get<{ answered_at: string | null }>("SELECT answered_at FROM outbox WHERE dedup_key = 'question:1'")?.answered_at).not.toBeNull();
  });
  it('message ids of the bot used before never match a message of the hub', async () => {
    await routeInbound(deps(), { content: 'old thread', meta: { message_id: '1001', chat_id: '1' } });
    hub.events = [event({ id: 4, text: 'new', reply_to: { message_id: 1001 } })];
    await drain(async (n) => { expect((await routeInbound(deps(), n)).valueOf()).not.toMatchObject({ key: 'thread:1001' }); });
  });
  it('commands, edits, retracted votes and voice', async () => {
    expect(await t.notification(event({ id: 1, type: 'command', name: 'budget', args: 'task 5' }))).toMatchObject({ content: '/budget task 5', meta: { user_id: HUB_OWNER } });
    expect(await t.notification(event({ id: 1, type: 'command', name: 'sessions' }))).toMatchObject({ content: '/sessions' });
    expect(await t.notification(event({ id: 1, type: 'message_edited', text: 'fixed' }))).toMatchObject({ content: '(edited) fixed', meta: { edited: 'true' } });
    expect(await t.notification(event({ id: 1, type: 'poll_answer', question: 'Q', option_ids: [], options: [] }))).toMatchObject({ content: '[poll answer] Q: (vote retracted)' });
    expect(await t.notification(event({ id: 1, text: 'spoken', voice: true, attachments: [{ id: 9, kind: 'voice', name: 'v.ogg' }] }))).toMatchObject({ content: 'spoken' });
    expect(await t.notification(event({ id: 1, type: 'button' }))).toBeNull();
    expect(await t.notification(event({ id: 1, type: 'send_failed', send_id: 5, error: 'too long' }))).toBeNull();
    expect(logs.join()).toContain('too long');
  });
  it('/sessions is answered through the hub', async () => {
    hub.events = [event({ id: 1, type: 'command', name: 'sessions' })];
    await drain(async (n) => { expect(await routeInbound(deps(), n)).toEqual({ command: 'sessions' }); });
    expect(hub.sent).toMatchObject([{ body: { reply_to: 101 } }]);
  });
  it('/update through the hub starts the updater', async () => {
    hub.events = [event({ id: 1, type: 'command', name: 'update' })];
    const startUpdate = vi.fn(async () => 'Update started.');
    await drain(async (n) => { expect(await routeInbound({ ...deps(), isOwner: async (id) => id === HUB_OWNER, startUpdate }, n)).toEqual({ command: 'update' }); });
    expect(startUpdate).toHaveBeenCalledTimes(1);
    expect(hub.sent).toMatchObject([{ body: { text: 'Update started.', reply_to: 101 } }]);
  });
  it('an attachment is copied into the inbox of minions, private, under a safe name', async () => {
    const n = await t.notification(event({ id: 1, text: 'look', attachments: [{ id: 7, kind: 'photo', name: 'p' }, { id: 8, kind: 'document', name: '../../etc/a "b".txt' }] }));
    const photo = join(state, 'inbox', '1017-photo.jpg');
    expect(n!.meta).toMatchObject({ attachment_kind: 'photo', image_path: photo, attachment_path: photo });
    const [first, second, text] = n!.content.split('\n');
    expect(first).toBe(`(photo saved: ${photo})`);
    expect(second).toMatch(/^\(document "\.\.\/\.\.\/etc\/a _b_\.txt" saved: .*\/inbox\/1018-[A-Za-z0-9._-]+\)$/);
    expect(text).toBe('look');
    expect([...readFileSync(photo)]).toEqual([1, 2, 3]);
    expect(statSync(photo).mode & 0o777).toBe(0o600);
  });
  it('a failed download still delivers the caption', async () => {
    hub.on = (c) => (c.path === 'files/7' ? { status: 404, body: { error: { message: 'gone' } } } : undefined);
    expect((await t.notification(event({ id: 1, text: 'look', attachments: [{ id: 7, kind: 'photo', name: 'p' }] })))!.content).toBe('(photo: download failed)\nlook');
  });
});

describe('at least once', () => {
  it('acknowledges after routing, and routes an event delivered again only once', async () => {
    let lost = true;
    hub.on = (c) => { if (c.path === 'events/ack' && lost) { lost = false; return { status: 500, body: {} }; } return undefined; };
    const routed: string[] = [];
    hub.events = [event({ id: 1, text: 'once' })];
    await drain(async (n) => { expect(hub.calls.some((c) => c.path === 'events/ack')).toBe(false); routed.push(n.content); });
    expect(routed).toEqual(['once']);
  });
  it('gives an event up after three failures, tells the owner, and goes on', async () => {
    const seen: string[] = [];
    hub.events = [event({ id: 1, text: 'bad' }), event({ id: 2, text: 'good' })];
    await drain(async (n) => { seen.push(n.content); if (n.content === 'bad') throw new Error('disk full'); });
    expect(seen.filter((x) => x === 'bad')).toHaveLength(3);
    expect(seen.filter((x) => x === 'good')).toHaveLength(1);
    expect(hub.sent).toMatchObject([{ body: { text: expect.stringContaining('disk full'), reply_to: 101 } }]);
  });
  it('reads on when the hub comes back, with one line in the log', async () => {
    hub.down = true;
    const reading = t.run(async () => undefined);
    await new Promise((r) => setTimeout(r, 30));
    hub.down = false;
    await vi.waitFor(() => expect(logs.at(-1)).toContain('answers again'));
    stop.abort();
    await reading;
    expect(logs).toHaveLength(2);
  });
});

describe('outbound', () => {
  it('waits for a queued message and returns the ids of all its parts', async () => {
    let asked = 0;
    hub.on = (c) => (c.path === 'messages' ? { status: 200, body: { id: 5, status: 'queued', message_ids: [] } }
      : c.path === 'messages/5' ? { status: 200, body: ++asked < 3 ? { id: 5, status: 'sending', message_ids: [] } : { id: 5, status: 'sent', message_ids: [11, 12] } } : undefined);
    expect(await t.sendChunks({ text: 'long' })).toEqual([HUB_ID_BASE + 11, HUB_ID_BASE + 12]);
    expect(asked).toBe(3);
  });
  it('a crash after sending does not send twice; the next attempt after a failure is a new message', async () => {
    enqueue(db, { key: 'status:1', kind: 'status', text: 'Done.' });
    await t.send({ text: 'Done.', key: 'status:1#0' }); // sent, and the process died before it was recorded
    expect((await deliverDue(deps())).sent).toEqual(['status:1']);
    expect(hub.sent).toHaveLength(1);
    await t.send({ text: 'Done.', key: 'status:1#1' });
    expect(hub.sent).toHaveLength(2);
  });
  it('a refused message fails its item, which stays for a retry', async () => {
    hub.on = (c) => (c.path === 'messages' ? { status: 200, body: { id: 5, status: 'failed', message_ids: [], error: 'blocked by the owner' } } : undefined);
    enqueue(db, { key: 'status:1', kind: 'status', text: 'Done.' });
    expect((await deliverDue(deps())).sent).toEqual([]);
    expect(db.get<{ delivered_at: string | null; attempts: number }>("SELECT delivered_at, attempts FROM outbox WHERE dedup_key = 'status:1'")).toMatchObject({ delivered_at: null, attempts: 1 });
  });
  it('sends without a reply when the hub no longer knows the message', async () => {
    hub.on = (c) => (c.body?.reply_to ? { status: 404, body: { error: { message: 'no such message' } } } : undefined);
    await t.send({ text: 'hi', replyTo: HUB_ID_BASE + 5 });
    expect(hub.sent.map((s) => s.body.text)).toEqual(['hi']);
  });
  it('closes its own polls, and leaves one of the bot used before', async () => {
    const { messageId } = await t.sendPoll({ question: 'Q', options: ['a', 'b'] });
    await t.stopPoll(messageId);
    await t.stopPoll(77);
    expect(hub.calls.filter((c) => c.path.endsWith('/close')).map((c) => c.path)).toEqual(['polls/1/close']);
  });
  it('uploads a file as a photo or a document', async () => {
    const path = join(state, 'chart.png');
    writeFileSync(path, 'x');
    expect(await t.sendFile({ path, photo: true, replyTo: HUB_ID_BASE + 5 })).toBe(HUB_ID_BASE + 1001);
    expect(hub.sent).toMatchObject([{ path: 'files', body: { kind: 'photo', name: 'chart.png', reply_to: 5 } }]);
  });
  it('stopping the gateway ends a wait', async () => {
    hub.on = (c) => (c.path.startsWith('messages') ? { status: 200, body: { id: 5, status: 'queued', message_ids: [] } } : undefined);
    const sending = expect(t.send({ text: 'x' })).rejects.toThrow('stopping');
    stop.abort();
    await sending;
  });
});

describe('runGateway with a hub key in place of a bot token', () => {
  it('routes, answers, sets the menu and holds the launch lock, and never calls the Bot API', async () => {
    vi.stubGlobal('fetch', hub.fetch);
    const file = join(state, 'telegram-bot-token');
    writeFileSync(file, KEY);
    const channel = join(state, 'telegram');
    mkdirSync(channel);
    hub.events = [event({ id: 1, text: `my key is ${KEY}` })];
    const { sender: _s, log: _l, isOwner: _o, ...rest } = deps();
    const running = runGateway({
      ...rest, env: { [TOKEN_FILE_ENV]: file, [LAUNCH_ENV]: 'L1' }, telegramStateDir: channel, logFile: join(state, 'gateway.log'), tickSeconds: 0.01, signal: stop.signal, echo: (l) => logs.push(l),
      readLaunch: async () => ({ pid: 42, launchId: 'L1' }), proc: { alive: () => true, cmdline: () => null, parentOf: () => 42, startTime: () => 's', kill: () => { throw new Error('no kill'); } },
    });
    const key = `thread:${HUB_ID_BASE + 101}`;
    await vi.waitFor(() => expect(getSession(db, key)).toMatchObject({ status: 'open' }));
    expect(readFileSync(join(channel, 'channel.lock'), 'utf8')).toContain('L1');
    enqueue(db, { key: 'status:1', kind: 'status', text: 'On it.', session: key });
    await vi.waitFor(() => expect(hub.sent).toMatchObject([{ body: { text: 'On it.', reply_to: 101 } }]));
    stop.abort();
    await running;
    expect(hub.calls.find((c) => c.path === 'commands')?.body.commands.map((c: { command: string }) => c.command)).toContain('sessions');
    expect(hub.calls.every((c) => c.auth === `Bearer ${KEY}`)).toBe(true);
    expect(JSON.parse(hub.calls.find((c) => c.path === 'events')!.consumer!)).toEqual(HUB_CONSUMER);
    expect(logs.join('\n') + readFileSync(join(state, 'gateway.log'), 'utf8')).not.toContain(KEY);
  });
});
