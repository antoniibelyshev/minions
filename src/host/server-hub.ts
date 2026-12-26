// The minions server's chat when it uses telegram-hub (docs/design/minions-server.md, "The server on telegram-hub"): the
// server is a project of the hub with a topic of its own, instead of owning a bot and a group. The publisher core and the
// fleet commands stay as they are; this turns what they send into hub messages, and hub events into their updates.
//
// - Every event comes from the hub's paired owner, and a tap only reaches the project that sent the button. So another
//   project, which has only its own key, can neither press nor see the server's buttons.
// - The server's key is stored like the publisher's bot token: host only, never copied into a project.
// - `chat` is always HUB_CHAT and a message id is the hub's id of the message, so an id of a bot used before is never edited.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { InlineKeyboard, TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { MinionsError } from '../core/errors.js';
import type { HubButton, HubClient, HubEvent } from '../telegram/hub-client.js';
import type { PublisherBot } from './publisher.js';

export const HUB_CHAT = 0;
/** The server's name in the hub: its topic, and `/fleet ...` outside the topics. */
export const HUB_SERVER_PROJECT = 'fleet';
export const HUB_SERVER_CONSUMER = { name: 'minions-server', kind: 'durable', edits: false } as const;

const buttons = (k: InlineKeyboard = []): HubButton[][] => k.map((row) => row.map((b) => ({ text: b.text, data: b.callback_data })));

export class HubBot implements PublisherBot {
  /** The tap being handled. Background messages are sent outside it, so they never count as its answer. */
  private readonly current = new AsyncLocalStorage<{ answer: string | null; said: boolean }>();
  constructor(private readonly hub: Pick<HubClient, 'send' | 'edit'>) {}

  /**
   * Returns the hub's id. A queued message counts as sent: the hub delivers it when Telegram is back. No idempotency key:
   * a send is never retried, and a question asked again has new buttons, so the hub must not answer with the old message.
   */
  async sendMessage(_chat: number, text: string, o: { keyboard?: InlineKeyboard } = {}): Promise<number> {
    const r = await this.hub.send(text, { format: 'plain', wait: 25, ...(o.keyboard ? { buttons: buttons(o.keyboard) } : {}) });
    if (r.status === 'failed' || r.status === 'deleted') throw new MinionsError('PRECONDITION', `telegram-hub could not send it: ${r.error ?? r.status}`);
    this.markSaid();
    return r.id;
  }
  async editMessageText(chat: number, id: number, text: string, keyboard?: InlineKeyboard): Promise<void> {
    // moveQuestions() tries to edit the questions of the bot used before: their ids are not the hub's, so never pass them on.
    if (chat !== HUB_CHAT) throw new MinionsError('PRECONDITION', 'This message is not in the telegram-hub chat, so it cannot be edited there.');
    await this.hub.edit(id, { text, format: 'plain', buttons: buttons(keyboard) });
    this.markSaid();
  }
  /** The hub has answered the tap already. */
  async answerCallbackQuery(_id: string, text: string): Promise<void> {
    const tap = this.current.getStore();
    if (tap) tap.answer = text;
  }
  private markSaid(): void {
    const tap = this.current.getStore();
    if (tap) tap.said = true;
  }

  /** Handles a tap; an answer that no message or edit followed (an expired question) is sent as a message. */
  async tap(handle: () => Promise<void>): Promise<void> {
    const tap = { answer: null as string | null, said: false };
    await this.current.run(tap, handle);
    if (tap.answer && !tap.said) await this.sendMessage(HUB_CHAT, tap.answer);
  }
}

/** A hub event as the update the publisher core or the fleet commands read; null: nothing for the server. */
export function hubUpdate(e: HubEvent, ownerId: number): TelegramUpdate | null {
  const from = { id: ownerId }, chat = { id: HUB_CHAT };
  if (e.type === 'button') return { update_id: e.id, callback_query: { id: String(e.id), from, data: e.data, message: { message_id: e.source?.id ?? 0, chat } } } as TelegramUpdate;
  const text = e.type === 'command' ? `/${e.name}${e.args ? ` ${e.args}` : ''}` : e.type === 'message' ? e.text : undefined;
  return text ? { update_id: e.id, message: { message_id: e.message_id ?? 0, from, chat, text } } as TelegramUpdate : null;
}
