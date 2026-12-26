// The minions server's chat (docs/design/minions-server.md S6): the host service's real poll loop with a fake Bot API or a
// fake telegram-hub, and fake project operations: the fleet commands and the publish questions.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChangeRequestView } from '../../src/runtime/change-requests.js';
import { registryPath } from '../../src/core/paths.js';
import { saveDefaults } from '../../src/host/auth.js';
import { provisionPublisherToken } from '../../src/host/credentials.js';
import { fileStateStore, publishPass, runPublisher, type ProjectPass, type PublisherOps } from '../../src/host/publisher.js';
import { HUB_CHAT, HubBot } from '../../src/host/server-hub.js';
import { saveRegistry } from '../../src/host/registry.js';
import type { TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { withHome } from './fixtures.js';

const OWNER = 4242;
const BOT = 1234567;
const SHOP = '11111111-1111-4111-8111-111111111111';
const SHA = '1'.repeat(40);
type Fields = Record<string, unknown>;
type Call = { method: string; body: Fields };

let home: ReturnType<typeof withHome>;
beforeEach(async () => {
  home = withHome();
  await provisionPublisherToken({ token: `${BOT}:${'A'.repeat(35)}` });
  await saveRegistry({ version: 1, projects: { [SHOP]: { gitCommonDir: '/r/shop/.git', repoPath: '/r/shop', visibility: 'private' } } });
  await saveDefaults({ telegram: { owner: String(OWNER) } });
});
afterEach(() => home.cleanup());
let uid = 100;
const press = (call: Call, chat: number, button = 0) => {
  const data = (call.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![button]!.callback_data;
  return { update_id: uid++, callback_query: { id: `cb${uid}`, data, from: { id: OWNER }, message: { message_id: 1, chat: { id: chat } } } } as TelegramUpdate;
};

/** The shop's project operations; `requests` are its publish requests, `published` notes each pushed commit. */
function fakeOps(published: string[], requests: ChangeRequestView[] = []): PublisherOps {
  const plan = { base: 'main', sha: SHA, remote: 'origin', remoteUrl: 'git@example.com:o/shop.git', from: null, commits: 2, subjects: [], files: 1, hits: [], refusal: null };
  return {
    projects: async () => [{ projectId: SHOP, name: 'shop', repoPath: '/r/shop', baseBranch: 'main' }],
    requests: async () => requests,
    mark: async (_p, id, status) => { for (const r of requests) if (r.id === id) r.status = status; },
    prepare: async () => ({ plan, tasks: [] }), mode: async () => 'direct',
    publish: async (_p, pl) => { published.push(pl.sha); return { mode: 'direct', base: 'main', sha: pl.sha, ref: 'refs/heads/main', prUrl: null, checkout: null }; },
  };
}

/** The service with a bot of its own; `requests` are the shop's publish requests. */
function service(over: { requests?: ChangeRequestView[] } = {}) {
  const calls: Call[] = [];
  const published: string[] = [];
  const ops = fakeOps(published, over.requests);
  /** Runs until every batch is handled; a batch may be made from the calls so far. */
  const run = async (...batches: (TelegramUpdate[] | (() => TelegramUpdate[]))[]) => {
    const from = calls.length;
    const ac = new AbortController();
    let id = 500;
    const fetch = (async (url: string, init: { body: string }) => {
      const method = url.split('/').pop()!;
      const body = JSON.parse(init.body) as Fields;
      let result: unknown = { message_id: ++id };
      if (method === 'getUpdates') {
        const next = batches.shift();
        if (!next) ac.abort();
        result = typeof next === 'function' ? next() : next ?? [];
      }
      else calls.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result }));
    }) as unknown as typeof globalThis.fetch;
    await runPublisher({ fetch, ops, passes: [publishPass], signal: ac.signal, log: () => undefined, cliChanged: () => false, sleep: async () => { ac.abort(); } });
    return calls.slice(from).filter((c) => c.method !== 'setMyCommands');
  };
  return { calls, published, run };
}

it("the publisher's own bot asks and is answered in the owner's private chat", async () => {
  const request: ChangeRequestView = { id: 'cr_0000000a', kind: 'publish', payload: { base: 'main', sha: SHA, tasks: [] }, reason: null, createdAt: '2026-12-24T10:00:00Z', status: 'proposed', updatedAt: '2026-12-24T10:00:00Z', detail: null, summary: 'publish' };
  const s = service({ requests: [request] });
  const sent = await s.run(() => [press(s.calls.find((c) => c.method === 'sendMessage')!, -100777)], () => {
    expect(s.published).toEqual([]); // the press in another chat did not count
    return [press(s.calls.find((c) => c.method === 'sendMessage')!, OWNER)];
  });
  expect(s.published).toEqual([SHA]);
  expect(sent.map((c) => [c.method, c.body.chat_id])).toEqual([['sendMessage', OWNER], ['answerCallbackQuery', undefined], ['editMessageText', OWNER], ['editMessageText', OWNER]]);
});

describe('on telegram-hub', () => {
  const KEY = `thub_${'k'.repeat(32)}`;
  type Ev = Record<string, unknown> & { type: string };
  /** The service against a hub that keeps an event until it is acknowledged; a batch may be made from what was sent. */
  function onHub(over: { requests?: ChangeRequestView[]; passes?: ProjectPass[]; cliChanged?: () => boolean; refuse?: (path: string) => number | undefined } = {}) {
    const calls: { at: string; body: any }[] = [];
    const published: string[] = [];
    const ops = fakeOps(published, over.requests);
    let n = 0;
    const run = async (...batches: (() => Ev[])[]) => {
      const ac = new AbortController();
      const logs: string[] = [];
      let waiting: Ev[] = [];
      const fetch = (async (url: string | URL, init: RequestInit = {}) => {
        const path = new URL(url).pathname.replace('/v1/', '');
        const at = `${init.method ?? 'GET'} ${path}`;
        expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${KEY}`);
        const status = over.refuse?.(path);
        if (status) return Response.json({ error: { code: 'AUTH_REQUIRED', message: 'unknown project key' } }, { status });
        if (path === 'events') {
          const next = batches.shift();
          if (!next) ac.abort();
          waiting = (next?.() ?? []).map((e) => ({ id: ++n, ts: '2026-12-25T10:00:00Z', message_id: n, ...e }));
          return Response.json({ events: waiting });
        }
        const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ at, body });
        return Response.json(path === 'messages' ? { id: ++n + 1000, status: 'sent', message_ids: [n] } : {});
      }) as typeof globalThis.fetch;
      const code = await runPublisher({ fetch, ops, passes: over.passes ?? [publishPass], signal: ac.signal, log: (l) => logs.push(l), cliChanged: over.cliChanged ?? (() => false), sleep: async () => { ac.abort(); } });
      return { code, logs };
    };
    const sent = () => calls.filter((c) => c.at === 'POST messages').map((c) => c.body);
    const edits = () => calls.filter((c) => c.at.startsWith('PATCH messages/'));
    const tap = (button: number): Ev => ({ type: 'button', data: sent().find((m) => m.buttons).buttons[0][button].data, source: { id: 1002 } });
    return { calls, published, run, sent, edits, tap };
  }
  const request = (): ChangeRequestView => ({ id: 'cr_00000001', kind: 'publish', status: 'proposed', payload: { base: 'main', sha: SHA, tasks: [] }, reason: 'ready' }) as unknown as ChangeRequestView;
  beforeEach(async () => { await provisionPublisherToken({ token: KEY }); await saveDefaults({}); }); // no owner id

  it('answers the fleet commands, in and outside the topic', async () => {
    const h = onHub();
    await h.run(() => [{ type: 'message', text: 'help' }, { type: 'command', name: 'help', args: '' }, { type: 'command', name: 'publish', args: '' }, { type: 'poll_answer' }]);
    expect(h.sent().map((m) => m.text)).toEqual([expect.stringMatching(/^Commands in this topic/), expect.stringMatching(/^Commands in this topic/), expect.stringMatching(/shop/)]);
    expect(h.calls.filter((c) => c.at === 'PUT commands')).toHaveLength(1);
    expect(h.calls.filter((c) => c.at === 'POST events/ack')).toHaveLength(4);
  });

  it('status and publish work with and without the slash; free text gets the command list; nothing is configured', async () => {
    const files = () => [registryPath(), join(home.home, 'defaults.json')].map((f) => readFileSync(f, 'utf8'));
    const before = files();
    const h = onHub();
    await h.run(() => ['status', '/status shop', 'status nope', 'publish', '/publish@minions_bot shop', 'please set the mode to supervised', 'new project', '/new project blog', undefined]
      .map((text) => ({ type: 'message', text }))); // a photo without text is no command
    expect(h.sent().map((m) => m.text)).toEqual([
      expect.stringMatching(/^shop [^]*\ntotal: 1 project /), expect.stringMatching(/^shop [^\n]*$/), 'No project named "nope". Send status for the list.',
      expect.stringMatching(/^Projects:\n- shop \(main\)/), expect.stringMatching(/^Publish 2 commits to main/),
      expect.stringMatching(/^Commands in this topic/), expect.stringMatching(/^Send new project <name>/), expect.stringMatching(/^Not created: .*`minions defaults set auth login`/),
    ]);
    expect(files()).toEqual(before);
  });

  it('answers chat while a start runs in the background queue, and does not restart for a new CLI until it ends', async () => {
    let end!: () => void;
    let ended = false;
    const order: string[] = [];
    const passes: ProjectPass[] = [{ name: 'starts', run: async (_p, ctx) => {
      ctx.queue!.add(async () => { order.push('first'); await new Promise<void>((r) => { end = r; }); ended = true; });
      ctx.queue!.add(async () => { order.push(`second, first ended: ${ended}`); });
    } }];
    const h = onHub({ passes, cliChanged: () => order.length > 0 });
    const answered: [number, boolean][] = [];
    const { logs } = await h.run(() => [{ type: 'message', text: 'help' }], () => { answered.push([h.sent().length, ended]); end(); return []; }, () => []);
    expect(answered).toEqual([[1, false]]); // the answer went out before the start ended
    expect(order).toEqual(['first', 'second, first ended: true']);
    expect(logs).toContainEqual(expect.stringContaining('exiting for a restart on the new version'));
  });

  it('pushes the commit of the question on a tap, once', async () => {
    const requests = [request()];
    const h = onHub({ requests });
    const { logs } = await h.run(() => [h.tap(0)], () => [h.tap(0)]);
    expect(h.published, logs.join('\n')).toEqual([SHA]);
    expect(requests[0]!.status).toBe('applied');
    expect(h.edits().at(-1)!.body).toMatchObject({ text: expect.stringMatching(/published/), buttons: [] });
    expect(h.sent().at(-1).text).toMatch(/expired or was superseded/); // the second tap is answered, not ignored
  });

  it('answers an expired tap also when a background message is sent meanwhile', async () => {
    const sent: string[] = [];
    const bot = new HubBot({ send: async (text) => { sent.push(text); return { id: sent.length, status: 'sent', message_ids: [] }; }, edit: async () => ({}) });
    let tapped!: () => void;
    const background = new Promise<void>((resolve) => { tapped = resolve; }).then(() => bot.sendMessage(HUB_CHAT, 'update finished'));
    await bot.tap(async () => { tapped(); await background; await bot.answerCallbackQuery('1', 'This question expired.'); });
    expect(sent).toEqual(['update finished', 'This question expired.']);
  });

  it('pushes nothing on "Not now", a made-up button or a typed one', async () => {
    const h = onHub({ requests: [request()] });
    await h.run(() => [{ type: 'button', data: `pub:${'0'.repeat(24)}`, source: { id: 1002 } }, { type: 'message', text: h.tap(0).data as string }, h.tap(1)]);
    expect(h.published).toEqual([]);
    expect(h.edits().at(-1)!.body.text).toMatch(/not published/);
  });

  it('asks again on the hub what was open in the chat of the bot before', async () => {
    await provisionPublisherToken({ token: `${BOT}:${'A'.repeat(35)}` });
    await saveDefaults({ telegram: { owner: String(OWNER) } });
    const requests = [request()];
    await service({ requests }).run([]);
    await provisionPublisherToken({ token: KEY });
    const h = onHub({ requests });
    await h.run(() => []);
    expect(h.sent()).toEqual([expect.objectContaining({ buttons: [expect.any(Array)] })]);
    expect(h.sent()[0]).not.toHaveProperty('idempotency_key'); // a question asked again is a new message with new buttons
    expect(h.edits()).toEqual([]); // its message ids mean nothing here
    expect((await fileStateStore.load()).prompts).toHaveLength(1);
  });

  it('says what to run when the hub no longer knows the key', async () => {
    const { logs } = await onHub({ refuse: () => 401 }).run(() => []);
    expect(logs.join('\n')).toMatch(/unknown project key/);
    expect(readFileSync(join(home.root, 'home', 'publisher', 'heartbeat.json'), 'utf8')).toMatch(/minions auth publisher --hub/);
  });
});
