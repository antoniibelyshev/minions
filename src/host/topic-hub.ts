// The topic hub, inbound (docs/design/minions-server.md S2): the host service is the bot's only getUpdates caller and
// splits what arrives in the owner's forum group. Active only while a group is bound (`telegram.group` in defaults.json).
//
// - Gate: only the owner's own, unforwarded messages in the bound group count, and only the owner's votes. Everything
//   else is dropped without an answer; the log line names the update id and the reason, never its content.
// - A project's update is on disk (<MINIONS_HOME>/service/queue/<project id>.json, denied to agents) before accept()
//   returns, and the caller advances Telegram's offset only after that. accept() throws when it could not write, so the
//   same updates come again; an update already in the queue is not added twice.
// - The project confirms by asking with a higher offset (pending()), as with Telegram itself.
import { join } from 'node:path';
import { z } from 'zod';
import { ensureDir, readJsonIfExists, writeJson } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { hostRoot } from '../core/paths.js';
import { isForwarded, type TelegramChat, type TelegramMessage, type TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { loadDefaults, saveDefaults } from './auth.js';
import { loadRegistry, type Registry } from './registry.js';

/** `allowed_updates` while a group is bound. */
export const HUB_UPDATES = ['message', 'edited_message', 'poll_answer', 'callback_query', 'my_chat_member'];
/** Updates kept per project; beyond that the oldest is dropped and the topic is told. */
export const QUEUE_MAX = 500;
/** Polls remembered; the oldest are forgotten first. */
const POLLS_MAX = 1000;

const serviceDir = () => join(hostRoot(), 'service');
export const queueFile = (projectId: string) => join(serviceDir(), 'queue', `${projectId}.json`);
export const pollsFile = () => join(serviceDir(), 'polls.json');

type GroupMessage = TelegramMessage & { message_thread_id?: number; is_topic_message?: boolean; sender_chat?: TelegramChat; migrate_to_chat_id?: number };
type GroupUpdate = TelegramUpdate & { my_chat_member?: { chat?: TelegramChat; new_chat_member?: { status?: string; can_manage_topics?: boolean } } };

const QueueSchema = z.object({
  version: z.literal(1),
  updates: z.array(z.looseObject({ update_id: z.number().int() })),
  /** Updates were dropped since the project last confirmed; the topic was told once. */
  overflowed: z.boolean().optional(),
}).strict();
/** Poll id and project id, oldest first. */
const PollsSchema = z.object({ version: z.literal(1), polls: z.array(z.tuple([z.string(), z.string()])) }).strict();

export interface TopicHubOptions {
  group: number;
  ownerId: number;
  log: (line: string) => void;
  /** Sends a plain message into a topic of the group. */
  tell: (group: number, topicId: number, text: string) => Promise<unknown>;
}

export class TopicHub {
  /** What is wrong with the bot's place in the group (heartbeat), or null. */
  warning: string | null = null;
  private group: number;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: TopicHubOptions) { this.group = o.group; }

  /** Queues the projects' updates on disk and returns the rest, to be handled once the offset is saved. Throws when something could not be stored. */
  async accept(updates: TelegramUpdate[]): Promise<{ publisher: TelegramUpdate[]; general: TelegramUpdate[] }> {
    const out = { publisher: [] as TelegramUpdate[], general: [] as TelegramUpdate[] };
    if (!updates.length) return out;
    const { projects } = await loadRegistry();
    for (const u of updates) {
      const to = await this.route(u, projects);
      if (to === 'publisher' || to === 'general') out[to].push(u);
      else if ('drop' in to) this.o.log(`topic hub: update ${u.update_id} dropped: ${to.drop}`);
      else if ('project' in to && await this.enqueue(to.project, u)) await this.tellOverflow(projects[to.project]?.topicId);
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
      // The publisher's prompts stay in the owner's private chat until they move to General (task 10 of the design).
      const chat = press.message?.chat?.id;
      return press.from?.id === ownerId && !press.from.is_bot && (chat === this.group || chat === ownerId) ? 'publisher' : { drop: 'a press of another sender or chat' };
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
  recordPoll(projectId: string, pollId: string): Promise<void> {
    return this.serial(async () => {
      await ensureDir(serviceDir(), 0o700);
      await writeJson(pollsFile(), { version: 1, polls: [...await this.polls(), [pollId, projectId]].slice(-POLLS_MAX) }, { mode: 0o600 });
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
      await ensureDir(join(serviceDir(), 'queue'), 0o700);
      await writeJson(queueFile(projectId), { version: 1, updates: updates.slice(-QUEUE_MAX), ...(overflowed ? { overflowed } : {}) }, { mode: 0o600 });
      return overflowed && !q.overflowed;
    });
  }

  private async tellOverflow(topicId: number | undefined): Promise<void> {
    if (topicId === undefined) return;
    await this.o.tell(this.group, topicId, `More than ${QUEUE_MAX} messages wait for this project; the oldest are dropped.`)
      .catch((e: unknown) => this.o.log(`topic hub: could not tell topic ${topicId} about dropped messages: ${redact((e as Error).message)}`));
  }

  private async queue(projectId: string): Promise<z.infer<typeof QueueSchema>> { return await readJsonIfExists(queueFile(projectId), QueueSchema) ?? { version: 1, updates: [] }; }
  private async polls() { return (await readJsonIfExists(pollsFile(), PollsSchema))?.polls ?? []; }

  /** One read-modify-write at a time: polling and a project's confirmation touch the same files. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const r = this.tail.then(fn);
    this.tail = r.catch(() => undefined);
    return r;
  }
}
