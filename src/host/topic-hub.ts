// The topic hub (docs/design/minions-server.md S2): the host service is the bot's only getUpdates caller and
// splits what arrives in the owner's forum group. Active only while a group is bound (`telegram.group` in defaults.json).
//
// - Gate: only the owner's own, unforwarded messages in the bound group count, and only the owner's votes. Everything
//   else is dropped without an answer; the log line names the update id and the reason, never its content.
// - A project's update is on disk (<MINIONS_HOME>/service/queue/<project id>.json, denied to agents) before accept()
//   returns, and the caller advances Telegram's offset only after that. accept() throws when it could not write, so the
//   same updates come again; an update already in the queue is not added twice.
// - The project confirms by asking with a higher offset (pending()), as with Telegram itself.
// - Each project with a topic has a Unix socket (0600) that speaks the Bot API over HTTP; the socket identifies the project.
//   It is limited to that topic: chat and topic are set here, only listed methods and fields go on, and polls, files and
//   replied-to messages must be the project's own (<project id>.owned.json next to its queue, and polls.json).
//   The bot token stays in this process: a caller's own `/bot<...>/` part is ignored, and no answer or log carries it.
// - A send into a topic the owner deleted creates the topic again, once, and is repeated there.
// - Everything the server sends into the group goes through one paced queue (Pacer).
import { EventEmitter, once } from 'node:events';
import { chmod, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { ensureDir, readJsonIfExists, writeJson } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { hostRoot } from '../core/paths.js';
import { UPLOAD_TIMEOUT_MS, defaultSleep, isForwarded, retryAfterMs, type Fetch, type TelegramChat, type TelegramMessage, type TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { loadDefaults, saveDefaults } from './auth.js';
import { loadRegistry, setTopic, type Registry } from './registry.js';

/** `allowed_updates` while a group is bound. */
export const HUB_UPDATES = ['message', 'edited_message', 'poll_answer', 'callback_query', 'my_chat_member'];
/** Updates kept per project; beyond that the oldest is dropped and the topic is told. */
export const QUEUE_MAX = 500;
/** Polls remembered; the oldest are forgotten first. */
const POLLS_MAX = 1000;
/** Message ids, and file ids with file paths, remembered per project; the oldest are forgotten first. */
const OWNED_MAX = 2000;
/** Bytes kept of one request on a project's socket; an upload may have Telegram's 50 MB and some room for the form. */
const BODY_MAX = 1024 * 1024;
const UPLOAD_MAX = 51 * BODY_MAX;
/** Telegram's own limits for getUpdates: seconds of a long poll, updates per answer. */
const LONG_POLL_MAX_SECS = 50;
const UPDATES_MAX = 100;
/** Telegram's documented limit for one group, which all projects share. */
export const SENDS_PER_MINUTE = 20;
const MINUTE_MS = 60_000;

const serviceDir = () => join(hostRoot(), 'service');
export const queueFile = (projectId: string) => join(serviceDir(), 'queue', `${projectId}.json`);
const ownedFile = (projectId: string) => join(serviceDir(), 'queue', `${projectId}.owned.json`);
export const pollsFile = () => join(serviceDir(), 'polls.json');
export const socketFile = (projectId: string) => join(serviceDir(), `${projectId.slice(0, 8)}.sock`);

/** Why this minions home cannot have project sockets, or null: `sockaddr_un` holds 104 bytes on macOS and 108 on Linux, with the final NUL. */
export function socketPathProblem(): string | null {
  const max = process.platform === 'darwin' ? 103 : 107;
  const bytes = Buffer.byteLength(socketFile('x'.repeat(8)));
  return bytes <= max ? null : `the project sockets in ${serviceDir()} would have paths of ${bytes} bytes and this system allows ${max}: use a shorter MINIONS_HOME`;
}

/** The sends a project may make and the plain fields passed on. send() adds what it checks itself; anything else in a request is left out. */
const SENDS = new Map([
  ['sendMessage', ['text', 'parse_mode', 'disable_web_page_preview']],
  ['sendPoll', ['question', 'is_anonymous', 'allows_multiple_answers']],
  ['stopPoll', []],
  ['sendPhoto', ['caption']],
  ['sendDocument', ['caption']],
  ['sendChatAction', ['action']],
]);
/** The field that holds the uploaded file. */
const UPLOADS = new Map([['sendPhoto', 'photo'], ['sendDocument', 'document']]);

/** Telegram's 400 for a send into a deleted topic: its default text or the server's own. */
const TOPIC_GONE = /message thread not found|TOPIC_DELETED/i;

/** Why a reply to a forgotten message is refused; the project's side then sends without the reply (src/telegram/topic.ts). */
export const NOT_OWN_REPLY = 'the message to reply to is not one this project received or sent';

/** A request the hub itself refuses, in the Bot API's shape. Never 401, 404 or 409: the client reads those as a rejected token or a second poller. */
class Refusal extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
type Fields = Record<string, unknown>;
interface Answer { status: number; body: { ok?: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number } } }

export type GroupMessage = TelegramMessage & { message_thread_id?: number; is_topic_message?: boolean; sender_chat?: TelegramChat; migrate_to_chat_id?: number };
type GroupUpdate = TelegramUpdate & { my_chat_member?: { chat?: TelegramChat; new_chat_member?: { status?: string; can_manage_topics?: boolean } } };

const QueueSchema = z.object({
  version: z.literal(1),
  updates: z.array(z.looseObject({ update_id: z.number().int() })),
  /** Updates were dropped since the project last confirmed; the topic was told once. */
  overflowed: z.boolean().optional(),
}).strict();
/** Poll id, project id and the poll's message id, oldest first. */
const PollsSchema = z.object({ version: z.literal(1), polls: z.array(z.tuple([z.string(), z.string(), z.number().optional()])) }).strict();
const OwnedSchema = z.object({ version: z.literal(1), messages: z.array(z.number()), files: z.array(z.string()) }).strict();

type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;
interface Send { run: () => Promise<void>; drop: (why: string) => void; gone?: AbortSignal }

/**
 * The one queue of sends into the group. Projects take turns, each with one send under way at a time, so its messages
 * keep their order and a slow upload holds up only its own project. At most SENDS_PER_MINUTE start in any 60 s; a 429
 * with `retry_after` pauses everyone, and the refused send stays the first of its project.
 */
export class Pacer {
  /** Waiting sends per project; the map's order is the turn order. */
  private readonly lanes = new Map<string, Send[]>();
  private readonly busy = new Set<string>();
  private readonly stopped = new AbortController();
  private starts: number[] = [];
  private heldUntil = 0;
  private sleeping = false;

  /** `now` is monotonic by default: a corrected wall clock must not stall the queue. */
  constructor(private readonly now: () => number = () => performance.now(), private readonly sleep: Sleep = defaultSleep) {}

  /**
   * Runs `run` on the project's turn and settles as it does. `run` makes one attempt and lets a 429 through (no
   * callRetry). Rejects without sending when `gone` aborts first or the queue stops.
   */
  enqueue<T>(projectId: string, run: () => Promise<T>, gone?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const send: Send = {
        gone,
        drop: (why) => reject(new Error(`not sent: ${why}`)),
        run: async () => {
          try { resolve(await run()); } catch (e) {
            const ms = retryAfterMs(e);
            if (ms === undefined || this.stopped.signal.aborted) return reject(e as Error);
            this.hold(Math.max(ms, 1000));
            this.lanes.set(projectId, [send, ...this.lanes.get(projectId) ?? []]);
          }
        },
      };
      if (this.stopped.signal.aborted) return send.drop('the server is stopping');
      this.lanes.set(projectId, [...this.lanes.get(projectId) ?? [], send]);
      this.pump();
    });
  }

  /** Starts nothing for `ms` (Telegram's retry_after). */
  hold(ms: number): void { this.heldUntil = Math.max(this.heldUntil, this.now() + ms); }

  /** Rejects what waits; sends under way finish. */
  stop(): void {
    this.stopped.abort();
    for (const send of [...this.lanes.values()].flat()) send.drop('the server is stopping');
    this.lanes.clear();
  }

  private pump(): void {
    while (!this.sleeping && !this.stopped.signal.aborted) {
      for (const [id, sends] of this.lanes) {
        const live = sends.filter((s) => !s.gone?.aborted || s.drop('the caller has gone'));
        if (live.length) this.lanes.set(id, live); else this.lanes.delete(id);
      }
      const id = [...this.lanes.keys()].find((k) => !this.busy.has(k));
      if (id === undefined) return;
      const now = this.now();
      this.starts = this.starts.filter((t) => t > now - MINUTE_MS);
      const wait = Math.max(this.heldUntil - now, this.starts.length < SENDS_PER_MINUTE ? 0 : this.starts[0]! + MINUTE_MS - now);
      if (wait > 0) {
        this.sleeping = true;
        void this.sleep(wait, this.stopped.signal).then(() => { this.sleeping = false; this.pump(); });
        return;
      }
      const [send, ...rest] = this.lanes.get(id)!;
      this.lanes.delete(id); // and back in at the end of the turn order
      if (rest.length) this.lanes.set(id, rest);
      this.busy.add(id);
      this.starts.push(now);
      void send!.run().finally(() => { this.busy.delete(id); this.pump(); });
    }
  }
}

export interface TopicHubOptions {
  group: number;
  ownerId: number;
  log: (line: string) => void;
  /** Sends a plain message into a topic of the group: one attempt, the hub's queue retries a 429. */
  tell: (group: number, topicId: number, text: string) => Promise<unknown>;
  token: string;
  fetch?: Fetch;
  now?: () => number;
  sleep?: Sleep;
}

export class TopicHub {
  /** What is wrong with the bot's place in the group (heartbeat), or null. */
  warning: string | null = null;
  private group: number;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly servers = new Map<string, Server>();
  /** Emits a project's id when an update was queued for it. */
  private readonly arrivals = new EventEmitter().setMaxListeners(0);
  private readonly pacer: Pacer;

  constructor(private readonly o: TopicHubOptions) { this.group = o.group; this.pacer = new Pacer(o.now, o.sleep); }

  stop(): void { this.pacer.stop(); }

  /** Runs one attempt of a send into General on its turn. */
  inGeneral<T>(run: () => Promise<T>): Promise<T> { return this.pacer.enqueue('general', run); }

  /** Queues the projects' updates on disk and returns the rest, to be handled once the offset is saved. Throws when something could not be stored. */
  async accept(updates: TelegramUpdate[]): Promise<{ publisher: TelegramUpdate[]; general: TelegramUpdate[] }> {
    const out = { publisher: [] as TelegramUpdate[], general: [] as TelegramUpdate[] };
    if (!updates.length) return out;
    const { projects } = await loadRegistry();
    for (const u of updates) {
      const to = await this.route(u, projects);
      if (to === 'publisher' || to === 'general') out[to].push(u);
      else if ('drop' in to) this.o.log(`topic hub: update ${u.update_id} dropped: ${to.drop}`);
      else if ('project' in to && await this.enqueue(to.project, u)) this.tellOverflow(to.project, projects[to.project]?.topicId);
    }
    return out;
  }

  /** The routing table of the design; the server's own updates are handled here. */
  private async route(u: GroupUpdate, projects: Registry['projects']): Promise<'publisher' | 'general' | { project: string } | { drop: string } | { server: true }> {
    const { ownerId } = this.o;
    const vote = u.poll_answer;
    if (vote) {
      if (vote.voter_chat || vote.user?.id !== ownerId || vote.user.is_bot) return { drop: 'a vote of another sender' };
      const project = (await this.polls()).find(([id]) => id === vote.poll_id)?.[1];
      return project && projects[project] ? { project } : { drop: 'a vote in an unknown poll' };
    }
    const press = u.callback_query;
    if (press) {
      return press.from?.id === ownerId && !press.from.is_bot && press.message?.chat?.id === this.group ? 'publisher' : { drop: 'a press of another sender or chat' };
    }
    const member = u.my_chat_member;
    if (member) {
      if (member.chat?.id !== this.group) return { drop: 'another chat' };
      const now = member.new_chat_member;
      const ok = now?.status === 'administrator' && now.can_manage_topics === true;
      this.warning = ok ? null : `the bot is not an administrator with Manage Topics in the group (now: ${String(now?.status).slice(0, 20)})`;
      this.o.log(`topic hub: ${this.warning ?? 'the bot is an administrator with Manage Topics in the group'}`);
      return { server: true };
    }
    const m: GroupMessage | undefined = u.message ?? u.edited_message;
    if (!m) return { drop: 'not a kind the server reads' };
    if (m.chat?.id !== this.group) return { drop: 'another chat' };
    // A service message of Telegram's own, so before the sender check: whoever caused it, the group has this id now.
    if (typeof m.migrate_to_chat_id === 'number') { await this.migrate(m.migrate_to_chat_id); return { server: true }; }
    if (m.sender_chat) return { drop: 'an anonymous admin or a channel' };
    if (m.from?.id !== ownerId || m.from.is_bot) return { drop: 'another sender' };
    if (isForwarded(m)) return { drop: 'a forwarded message' };
    // Only is_topic_message proves a topic (a plain reply can carry a thread id); id 1 is General itself.
    if (!m.is_topic_message || m.message_thread_id === undefined || m.message_thread_id === 1) return 'general';
    const project = Object.entries(projects).find(([, e]) => e.topicId === m.message_thread_id)?.[0];
    return project ? { project } : { drop: `unknown topic ${m.message_thread_id}` };
  }

  private async migrate(group: number): Promise<void> {
    const d = await loadDefaults();
    await saveDefaults({ ...d, telegram: { ...d.telegram, group: String(group) } });
    this.group = group;
    this.o.log(`topic hub: the group has a new chat id, ${group}`);
  }

  /** Remembers which project sent a poll: a vote names neither chat nor topic. */
  recordPoll(projectId: string, pollId: string, messageId?: number): Promise<void> {
    return this.serial(async () => {
      await ensureDir(serviceDir(), 0o700);
      await writeJson(pollsFile(), { version: 1, polls: [...await this.polls(), messageId === undefined ? [pollId, projectId] : [pollId, projectId, messageId]].slice(-POLLS_MAX) }, { mode: 0o600 });
    });
  }

  /** The project's waiting updates; those below `offset` are confirmed and removed. */
  pending(projectId: string, offset?: number): Promise<TelegramUpdate[]> {
    return this.serial(async () => {
      const q = await this.queue(projectId);
      const updates = q.updates.filter((u) => offset === undefined || u.update_id >= offset);
      if (updates.length !== q.updates.length) await writeJson(queueFile(projectId), { version: 1, updates }, { mode: 0o600 });
      return updates;
    });
  }

  /** Adds one update; true when this was the first to push an old one out since the project last confirmed. */
  private enqueue(projectId: string, u: TelegramUpdate): Promise<boolean> {
    return this.serial(async () => {
      const q = await this.queue(projectId);
      if (q.updates.some((x) => x.update_id === u.update_id)) return false;
      const updates = [...q.updates, u];
      const overflowed = q.overflowed === true || updates.length > QUEUE_MAX;
      const files: string[] = [];
      JSON.stringify(u, (key, v: unknown) => { if (key === 'file_id' && typeof v === 'string') files.push(v); return v; });
      const id = (u.message ?? u.edited_message)?.message_id;
      await this.own(projectId, id === undefined ? [] : [id], files); // first: what the project can see it can also use
      await writeJson(queueFile(projectId), { version: 1, updates: updates.slice(-QUEUE_MAX), ...(overflowed ? { overflowed } : {}) }, { mode: 0o600 });
      this.arrivals.emit(projectId);
      return overflowed && !q.overflowed;
    });
  }

  /** Remembers message ids and files as the project's. Call inside serial(). */
  private async own(projectId: string, messages: number[], files: string[]): Promise<void> {
    const had = await this.owned(projectId);
    const add = <T>(old: T[], more: T[]) => [...old.filter((x) => !more.includes(x)), ...more].slice(-OWNED_MAX);
    await ensureDir(join(serviceDir(), 'queue'), 0o700);
    await writeJson(ownedFile(projectId), { version: 1, messages: add(had.messages, messages), files: add(had.files, files) }, { mode: 0o600 });
  }

  /** Opens a socket for every project with a topic and closes the others'. One that cannot be opened is logged and tried again on the next call. */
  async listen(): Promise<void> {
    const { projects } = await loadRegistry();
    for (const [id, server] of this.servers) if (projects[id]?.topicId === undefined) { this.servers.delete(id); await closeServer(server); }
    for (const [id, entry] of Object.entries(projects)) {
      if (entry.topicId === undefined || this.servers.has(id)) continue;
      const path = socketFile(id);
      const server = createServer((req, res) => void this.handle(id, req, res));
      try {
        if ([...this.servers.keys()].some((other) => socketFile(other) === path)) throw new Error('another project has the same socket name');
        await ensureDir(serviceDir(), 0o700);
        await chmod(serviceDir(), 0o700); // nobody else gets in before the socket has its own mode
        await rm(path, { force: true }); // left by a crash: the publisher lock allows one server
        server.listen(path);
        await once(server, 'listening');
        await chmod(path, 0o600);
        server.on('error', (e) => this.o.log(`topic hub: socket of project ${id.slice(0, 8)}: ${this.clean(e.message)}`));
        this.servers.set(id, server);
      } catch (e) {
        await closeServer(server);
        this.o.log(`topic hub: no socket for project ${id.slice(0, 8)}: ${this.clean((e as Error).message)}`);
      }
    }
  }

  /** Closes every socket, ending the requests on them. */
  async close(): Promise<void> {
    await Promise.all([...this.servers.values()].map(closeServer));
    this.servers.clear();
    await this.tail; // a confirmation being written
  }

  private strip(text: string): string { return text.split(this.o.token).join('[REDACTED_BOT_TOKEN]'); }
  private clean(text: string): string { return redact(this.strip(text)); }

  /** One request on a project's socket: `/bot<ignored>/<method>` or `/file/bot<ignored>/<path>`. */
  private async handle(projectId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const end = new AbortController();
    res.on('close', () => end.abort());
    let answer: Answer;
    try {
      const file = /^\/file\/bot[^/]*\/(.+)$/.exec(req.url ?? '')?.[1];
      if (file) { await readToEnd(req); return await this.download(projectId, file, res, end.signal); }
      answer = await this.call(projectId, /^\/bot[^/]*\/([A-Za-z]{1,40})$/.exec(req.url ?? '')?.[1], req, end);
    } catch (e) {
      await readToEnd(req);
      if (res.destroyed) return; // the caller left
      this.o.log(`topic hub: project ${projectId.slice(0, 8)}: request refused: ${this.clean((e as Error).message)}`);
      const [status, description] = e instanceof Refusal ? [e.status, e.message] : [500, 'the minions server could not handle the request'];
      answer = { status, body: { ok: false, error_code: status, description } };
    }
    res.writeHead(answer.status, { 'content-type': 'application/json' }).end(this.strip(JSON.stringify(answer.body)));
  }

  /** What a project may call. `end` aborts when the caller leaves. */
  private async call(projectId: string, method: string | undefined, req: IncomingMessage, end: AbortController): Promise<Answer> {
    switch (method) {
      case 'getMe': await readToEnd(req); return this.telegram(method, {});
      case 'getUpdates': return { status: 200, body: { ok: true, result: await this.updates(projectId, await readBody(req), end) } };
      case 'getFile': return this.getFile(projectId, (await readBody(req)).file_id);
    }
    if (method === undefined || !SENDS.has(method)) throw new Refusal(403, `the method ${method ?? '(none)'} is not available to a project`);
    return this.send(projectId, method, await readBody(req, UPLOADS.has(method) ? UPLOAD_MAX : BODY_MAX), end.signal);
  }

  /** One send into the project's topic, on its turn. A refusal comes before the queue, so it costs nobody a turn. */
  private async send(projectId: string, method: string, body: Fields, gone: AbortSignal): Promise<Answer> {
    if (await topicOf(projectId) === undefined) throw new Refusal(403, 'this project has no topic');
    if (body.reply_markup != null) throw new Refusal(403, 'reply_markup is not available to a project');
    const out: Fields = {};
    for (const k of SENDS.get(method)!) if (['string', 'number', 'boolean'].includes(typeof body[k])) out[k] = body[k];
    if (method === 'stopPoll') {
      out.message_id = Number(body.message_id);
      if (!(await this.polls()).some(([, project, message]) => project === projectId && message === out.message_id)) throw new Refusal(403, 'this project sent no such poll');
    }
    if (method === 'sendPoll') out.options = pollOptions(body.options);
    const upload = UPLOADS.get(method);
    if (upload) {
      if (!(body[upload] instanceof Blob)) throw new Refusal(400, `${method} needs an uploaded file in ${upload}, not a file id or a URL`);
      out[upload] = body[upload];
    }
    const reply = (method === 'stopPoll' || method === 'sendChatAction') ? undefined : replyOf(body);
    if (reply) {
      if (!(await this.owned(projectId)).messages.includes(reply.message_id)) throw new Refusal(403, NOT_OWN_REPLY);
      out.reply_parameters = reply;
    }
    const answer = await this.pacer.enqueue(projectId, async () => {
      if (method === 'stopPoll') return this.attempt(method, out);
      const current = await topicOf(projectId); // read now: an earlier send may have made a new topic
      if (current === undefined) throw new Refusal(403, 'this project has no topic'); // without a thread id it would land in General
      const a = await this.attempt(method, { ...out, message_thread_id: current });
      if (a.status !== 400 || !TOPIC_GONE.test(a.body.description ?? '')) return a;
      const topicId = await this.recreateTopic(projectId);
      if (topicId === null) return a;
      delete out.reply_parameters; // that message went with the old topic
      return this.attempt(method, { ...out, message_thread_id: topicId });
    }, gone);
    const sent = answer.body.result as TelegramMessage | undefined;
    const id = sent?.message_id;
    if (typeof id === 'number') {
      const writes = [this.serial(() => this.own(projectId, [id], []))];
      if (sent?.poll?.id) writes.push(this.recordPoll(projectId, sent.poll.id, id));
      // The message is out: an error answer would make the project send it again.
      for (const w of await Promise.allSettled(writes)) if (w.status === 'rejected') this.o.log(`topic hub: could not remember a message of project ${projectId.slice(0, 8)}: ${this.clean(String(w.reason))}`);
    }
    return answer;
  }

  /** One call into the group; a 429 is thrown, for the queue. */
  private async attempt(method: string, fields: Fields): Promise<Answer> {
    const a = await this.telegram(method, { ...fields, chat_id: this.group }); // read now: the group may have migrated while this waited
    if (a.status === 429) throw Object.assign(new Error('Telegram asked the bot to wait'), { details: { retryAfterMs: (a.body.parameters?.retry_after ?? 5) * 1000 } });
    return a;
  }

  /** A new topic in place of the deleted one, stored in the registry; null when Telegram refused. */
  private async recreateTopic(projectId: string): Promise<number | null> {
    const entry = (await loadRegistry()).projects[projectId];
    if (!entry) return null;
    const a = await this.attempt('createForumTopic', { name: basename(entry.repoPath).slice(0, 128) });
    const id = (a.body.result as { message_thread_id?: unknown } | undefined)?.message_thread_id;
    if (typeof id === 'number') await setTopic(projectId, id);
    this.o.log(`topic hub: the topic of project ${projectId.slice(0, 8)} was deleted; ${typeof id === 'number' ? `created topic ${id}` : `could not create it again: ${this.clean(a.body.description ?? String(a.status))}`}`);
    return typeof id === 'number' ? id : null;
  }

  private async getFile(projectId: string, id: unknown): Promise<Answer> {
    if (typeof id !== 'string' || !(await this.owned(projectId)).files.includes(id)) throw new Refusal(403, 'this project received no such file');
    const answer = await this.telegram('getFile', { file_id: id });
    const path = (answer.body.result as { file_path?: unknown } | undefined)?.file_path;
    if (typeof path === 'string') await this.serial(() => this.own(projectId, [], [path]));
    return answer;
  }

  /** Streams a file whose path getFile gave to this project; `path` is as it stands in the URL. */
  private async download(projectId: string, path: string, res: ServerResponse, gone: AbortSignal): Promise<void> {
    if (!(await this.owned(projectId)).files.some((f) => f.split('/').map(encodeURIComponent).join('/') === path)) throw new Refusal(403, 'this project received no such file');
    const r = await this.reach(`file/bot${this.o.token}/${path}`, { signal: AbortSignal.any([gone, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)]) });
    if (!r.ok || !r.body) {
      await r.body?.cancel();
      throw new Refusal(502, `Telegram did not serve the file (${r.status})`);
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    await pipeline(Readable.fromWeb(r.body as Parameters<typeof Readable.fromWeb>[0]), res);
  }

  /** The long poll of a project, from its own queue. */
  private async updates(projectId: string, body: Record<string, unknown>, end: AbortController): Promise<TelegramUpdate[]> {
    const offset = Number.isSafeInteger(body.offset) ? body.offset as number : undefined;
    const timer = setTimeout(() => end.abort(), Math.min(Math.max(Number(body.timeout) || 0, 0), LONG_POLL_MAX_SECS) * 1000);
    try {
      for (;;) {
        const arrived = once(this.arrivals, projectId, { signal: end.signal }).then(() => true, () => false); // before the read, so that nothing slips between
        const updates = await this.pending(projectId, offset);
        if (updates.length || !await arrived) return updates.slice(0, UPDATES_MAX);
      }
    } finally { clearTimeout(timer); end.abort(); }
  }

  /** One call to Telegram, its answer passed on; a form when it uploads a file. */
  private async telegram(method: string, fields: Fields): Promise<Answer> {
    let init: RequestInit = { headers: { 'content-type': 'application/json' }, body: JSON.stringify(fields), signal: AbortSignal.timeout(15_000) };
    if (UPLOADS.has(method)) {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) if (v instanceof Blob) form.append(k, v); else form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
      init = { body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) };
    }
    const r = await this.reach(`bot${this.o.token}/${method}`, { method: 'POST', ...init });
    const body = await r.json().catch(() => null) as Answer['body'] | null;
    if (!body) throw new Refusal(502, `Telegram gave no readable answer (${r.status})`);
    return { status: r.status, body };
  }

  /** The error of a failed fetch can carry the URL, and so the token: it is not passed on. */
  private reach(path: string, init: RequestInit): Promise<Response> {
    return (this.o.fetch ?? fetch)(`https://api.telegram.org/${path}`, init).catch(() => { throw new Refusal(502, 'could not reach the Telegram Bot API'); });
  }

  /** Queued, not awaited: polling goes on while the notice waits for its turn. */
  private tellOverflow(projectId: string, topicId: number | undefined): void {
    if (topicId === undefined) return;
    void this.pacer.enqueue(projectId, () => this.o.tell(this.group, topicId, `More than ${QUEUE_MAX} messages wait for this project; the oldest are dropped.`))
      .catch((e: unknown) => this.o.log(`topic hub: could not tell topic ${topicId} about dropped messages: ${redact((e as Error).message)}`));
  }

  private async queue(projectId: string): Promise<z.infer<typeof QueueSchema>> { return await readJsonIfExists(queueFile(projectId), QueueSchema) ?? { version: 1, updates: [] }; }
  private async owned(projectId: string): Promise<z.infer<typeof OwnedSchema>> { return await readJsonIfExists(ownedFile(projectId), OwnedSchema) ?? { version: 1, messages: [], files: [] }; }
  private async polls() { return (await readJsonIfExists(pollsFile(), PollsSchema))?.polls ?? []; }

  /** One read-modify-write at a time: polling and a project's confirmation touch the same files. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const r = this.tail.then(fn);
    this.tail = r.catch(() => undefined);
    return r;
  }
}

const topicOf = async (projectId: string) => (await loadRegistry()).projects[projectId]?.topicId;

const closeServer = (server: Server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });

/** A form carries a nested value as JSON text. */
function nested(v: unknown): unknown {
  try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return undefined; }
}

/** The text of each option, nothing else: an option can also name a file. */
function pollOptions(v: unknown): { text: string }[] {
  const options = nested(v);
  const texts = Array.isArray(options) ? options.map((o: unknown) => (typeof o === 'string' ? o : (o as Fields | null)?.text)) : [undefined];
  if (!texts.every((t) => typeof t === 'string')) throw new Refusal(400, 'options must be a list of texts');
  return texts.map((text) => ({ text }));
}

/** The reply a request asks for, in the current or the older form, without a chat or a quote. */
function replyOf(body: Fields): { message_id: number; allow_sending_without_reply: boolean } | undefined {
  if (body.reply_parameters == null && body.reply_to_message_id == null) return undefined;
  const r = (body.reply_parameters == null ? { ...body, message_id: body.reply_to_message_id } : nested(body.reply_parameters)) as Fields | null | undefined;
  return { message_id: Number(r?.message_id), allow_sending_without_reply: String(r?.allow_sending_without_reply) === 'true' };
}

/**
 * Drops the rest of a request; call before every answer that does not need the body. A caller that has the answer and is
 * still sending when the hub closes gets a broken pipe, which Node's http client then throws as an uncaught `write EPIPE`.
 */
const readToEnd = (req: IncomingMessage) => finished(req.resume()).catch(() => undefined);

async function readBody(req: IncomingMessage, max = BODY_MAX): Promise<Fields> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) if ((size += c.length) <= max) chunks.push(c);
  if (size > max) throw new Refusal(413, 'the request is too large');
  if (!size) return {};
  const type = req.headers['content-type'] ?? '';
  try {
    if (/^multipart\/form-data/i.test(type)) return Object.fromEntries(await new Response(Buffer.concat(chunks), { headers: { 'content-type': type } }).formData());
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof body === 'object' && body !== null) return body as Fields;
  } catch { /* refused below */ }
  throw new Refusal(400, 'the request body is not a JSON object or a form');
}
