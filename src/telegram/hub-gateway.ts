// The gateway's Telegram side when the project uses telegram-hub (one bot for every project) instead of a bot of its own.
// The hub owns the bot, the pairing, the topics and voice; this turns its events into the notifications routeInbound
// reads, and sends through it. Routing, polls, budgets and sessions are the gateway's as before.
//
// - At least once: an event is acknowledged after it was routed. The last handled ids are kept in the runtime DB, so an
//   event delivered again after a lost acknowledgement is not routed twice.
// - Only the hub's paired owner writes to it, so every event is the owner's (HUB_OWNER).
// - Message ids: another bot's chat counts its messages from 1 too, and the runtime DB may still hold ids of the bot used
//   before. Ids of the hub's bot are therefore kept with HUB_ID_BASE added, so an old id never matches a new message.
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { inboxFileName, oneLine, POLL_OPTION_MAX, POLL_QUESTION_MAX, pruneInbox, QUOTE_MAX_CHARS, type ChannelNotification } from '../../packages/telegram-channel/src/index.js';
import { ensureDir } from '../core/fsutil.js';
import { MinionsError } from '../core/errors.js';
import type { RuntimeDb } from '../runtime/db.js';
import type { GatewaySender } from '../runtime/gateway.js';
import { HubRequestError, type HubAttachment, type HubClient, type HubEvent, type HubSendOptions, type HubSent } from './hub-client.js';

/** meta.user_id of everything that comes from the hub. */
export const HUB_OWNER = 'hub-owner';
export const HUB_CONSUMER = { name: 'minions', kind: 'durable', edits: true } as const;
export const HUB_ID_BASE = 1_000_000_000_000;
const HANDLED_META = 'telegram_hub:handled';
const POLL_META = 'telegram_hub:poll:';
/** An event whose routing fails this often is given up, and the owner is told. */
const MAX_TRIES = 3;
/** How long an upload may take before the item goes on without it. */
const FILE_WAIT_MS = 5 * 60_000;

const inside = (id: number) => id + HUB_ID_BASE;
/** The hub's id of a stored message; undefined for one of the bot used before. */
const outside = (id: number | null | undefined) => (id && id > HUB_ID_BASE ? id - HUB_ID_BASE : undefined);

const attachmentText = (a: HubAttachment, saved: string | null): string => {
  const what = a.kind === 'photo' ? 'photo' : a.kind === 'voice' ? 'voice message' : `${a.kind} "${oneLine(a.name, 120).replace(/"/g, '_')}"`;
  return saved ? `(${what} saved: ${saved}${a.error ? `; ${oneLine(a.error, 200)}` : ''})` : `(${what}: ${oneLine(a.error ?? 'download failed', 200)})`;
};

export class HubTransport implements GatewaySender {
  constructor(private readonly o: {
    hub: HubClient; db: RuntimeDb; inboxDir: string; signal: AbortSignal; log: (line: string) => void;
    /** Pause between questions about a message the hub has not sent yet, and after a failed request (tests). */
    pollMs?: number; retryMs?: number;
  }) {}

  // ------------------------------------------------------------ outbound

  /** Sends and waits until Telegram has it: the hub keeps trying through an outage, and the message ids are known only then. */
  private async deliver(send: (o: HubSendOptions) => Promise<HubSent>, o: { replyTo?: number | null; key?: string }, waitMs = Infinity): Promise<HubSent> {
    const until = Date.now() + waitMs;
    const reply = outside(o.replyTo);
    const base: HubSendOptions = { wait: 25, ...(o.key ? { idempotency_key: createHash('sha256').update(o.key).digest('hex') } : {}) };
    let r: HubSent;
    try { r = await send({ ...base, ...(reply === undefined ? {} : { reply_to: reply }) }); } catch (e) {
      // The hub has forgotten the message to reply to (after a year, or a new hub): the text still matters.
      if (reply === undefined || !(e instanceof HubRequestError) || e.status !== 404) throw e;
      r = await send(base);
    }
    while (r.status === 'queued' || r.status === 'sending') {
      if (this.o.signal.aborted) throw new MinionsError('NETWORK_RETRYABLE', 'the gateway is stopping');
      if (Date.now() > until) throw new MinionsError('NETWORK_RETRYABLE', 'the upload is still waiting in telegram-hub');
      await this.pause(this.o.pollMs ?? 2000);
      try { r = await this.o.hub.get(r.id); } catch (e) { if (!(e instanceof HubRequestError) || e.status !== undefined) throw e; }
    }
    if (r.status !== 'sent' || !r.message_ids.length) throw new MinionsError('PRECONDITION', `telegram-hub could not send it: ${r.error ?? r.status}`);
    return r;
  }

  async sendChunks(o: { text: string; replyTo?: number | null; key?: string }): Promise<number[]> {
    return (await this.deliver((s) => this.o.hub.send(o.text, s), { ...o, key: o.key && `${o.key}\n${o.text}` })).message_ids.map(inside);
  }
  async send(o: { text: string; replyTo?: number | null; key?: string }): Promise<number> { return (await this.sendChunks(o)).at(-1)!; }

  async sendPoll(o: { question: string; options: string[]; multiple?: boolean; replyTo?: number | null; key?: string }): Promise<{ messageId: number; pollId: string }> {
    const { question, options, multiple } = o;
    const r = await this.deliver((s) => this.o.hub.poll({ ...s, question, options, ...(multiple ? { multiple } : {}) }), { ...o, key: o.key && JSON.stringify([o.key, question, options]) });
    const messageId = inside(r.message_ids[0]!);
    this.o.db.setMeta(`${POLL_META}${messageId}`, String(r.id));
    return { messageId, pollId: r.poll_id ?? '' };
  }
  async stopPoll(messageId: number): Promise<void> {
    const id = Number(this.o.db.getMeta(`${POLL_META}${messageId}`));
    if (id) await this.o.hub.closePoll(id); // a poll of the bot used before cannot be closed from here
  }
  async sendFile(o: { path: string; photo: boolean; replyTo?: number | null }): Promise<number> {
    return inside((await this.deliver((s) => this.o.hub.sendFile(o.path, { ...s, kind: o.photo ? 'photo' : 'document' }), o, FILE_WAIT_MS)).message_ids[0]!);
  }

  // ------------------------------------------------------------ inbound

  /** Hands every owner message, command and vote to `route`, one at a time, until the signal aborts. */
  async run(route: (n: ChannelNotification) => Promise<void>): Promise<void> {
    const { hub, signal, log } = this.o;
    const tries = new Map<number, number>();
    let trouble = '';
    while (!signal.aborted) {
      let batch: HubEvent[];
      try {
        batch = await hub.events(25, signal);
        if (trouble) log('minions gateway: telegram-hub answers again');
        trouble = '';
      } catch (e) {
        if (signal.aborted) return;
        const why = (e as Error).message;
        if (why !== trouble) log(`minions gateway: ${why}${(e as MinionsError).hint ? ` ${(e as MinionsError).hint}` : ''}`);
        trouble = why;
        await this.pause(this.o.retryMs ?? 5000);
        continue;
      }
      for (const e of batch) {
        if (signal.aborted) return;
        if (!this.handled().includes(e.id)) {
          try {
            const n = await this.notification(e);
            if (n) await route(n);
          } catch (err) {
            const n = (tries.get(e.id) ?? 0) + 1;
            tries.set(e.id, n);
            log(`minions gateway: routing hub event ${e.id} failed (${n} of ${MAX_TRIES}): ${(err as Error).message}`);
            if (n < MAX_TRIES) continue; // not acknowledged: the hub delivers it again in a minute
            await hub.send(`minions could not take this message: ${oneLine((err as Error).message, 300)}`, e.message_id === undefined ? {} : { reply_to: e.message_id }).catch(() => undefined);
          }
          tries.delete(e.id);
          this.o.db.setMeta(HANDLED_META, JSON.stringify([...this.handled(), e.id].slice(-200)));
        }
        await hub.ack([e.id]).catch((err: unknown) => log(`minions gateway: acknowledging hub event ${e.id} failed: ${(err as Error).message}`));
      }
    }
  }

  private handled(): number[] {
    try { return JSON.parse(this.o.db.getMeta(HANDLED_META) ?? '[]') as number[]; } catch { return []; }
  }

  /** The event in the form the channel server gives an owner message (packages/telegram-channel core.ts toNotification); null: nothing to route. */
  async notification(e: HubEvent): Promise<ChannelNotification | null> {
    const meta: Record<string, string> = { chat_id: 'hub', user: 'owner', user_id: HUB_OWNER, ts: e.ts, ...(e.message_id === undefined ? {} : { message_id: String(inside(e.message_id)) }) };
    if (e.type === 'poll_answer') {
      const question = oneLine(e.question ?? '', POLL_QUESTION_MAX);
      const answer = e.options?.length ? e.options.map((x) => oneLine(x, POLL_OPTION_MAX)).join('; ') : '(vote retracted)';
      return { content: `[poll answer] ${question}: ${answer}`, meta: { ...meta, reply_to_message_id: meta.message_id ?? '', reply_to_from: 'bot', reply_to_text: question, quote: 'full', poll_id: e.poll_id ?? '', option_ids: (e.option_ids ?? []).join(',') } };
    }
    if (e.reply_to) {
      meta.reply_to_message_id = String(inside(e.reply_to.message_id));
      if (e.reply_to.text) { meta.reply_to_text = oneLine(e.reply_to.text, QUOTE_MAX_CHARS); meta.quote = e.reply_to.quote ? 'partial' : 'full'; }
    }
    if (e.type === 'command') return { content: `/${e.name}${e.args ? ` ${e.args}` : ''}`, meta };
    if (e.type !== 'message' && e.type !== 'message_edited') {
      if (e.type === 'send_failed') this.o.log(`minions gateway: telegram-hub gave up on message ${e.send_id}: ${e.error}`);
      return null;
    }
    const lines: string[] = [];
    for (const a of e.attachments ?? []) {
      if (a.kind === 'voice' && e.voice) continue; // its words are the text
      const saved = await this.save(e, a);
      lines.push(attachmentText(a, saved));
      if (!meta.attachment_kind) {
        meta.attachment_kind = a.kind;
        meta.attachment_name = oneLine(a.name, 120);
        if (saved) { meta.attachment_path = saved; if (a.kind === 'photo') meta.image_path = saved; }
      }
    }
    const content = [...lines, e.text].filter(Boolean).join('\n');
    if (!content) return null;
    if (e.type === 'message_edited') return { content: `(edited) ${content}`, meta: { ...meta, edited: 'true' } };
    return { content, meta };
  }

  /** Copies an attachment into minions' own inbox: the agents' sandbox cannot read the hub's directory. */
  private async save(e: HubEvent, a: HubAttachment): Promise<string | null> {
    try {
      const bytes = await this.o.hub.file(a.id);
      const dir = this.o.inboxDir;
      await ensureDir(dir, 0o700);
      await chmod(dir, 0o700);
      const dest = join(dir, inboxFileName(`${e.message_id ?? e.id}${a.id}`, a.kind === 'photo' ? undefined : a.name, a.kind === 'photo' ? 'photo.jpg' : 'file'));
      await writeFile(dest, bytes, { mode: 0o600 });
      await pruneInbox(dir, Date.now());
      return dest;
    } catch (err) {
      this.o.log(`minions gateway: fetching ${a.kind} of hub event ${e.id} failed: ${(err as Error).message}`);
      return null;
    }
  }

  private pause(ms: number): Promise<void> {
    const { signal } = this.o;
    return new Promise((res) => {
      if (signal.aborted) { res(); return; }
      const done = () => { clearTimeout(t); signal.removeEventListener('abort', done); res(); };
      const t = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
