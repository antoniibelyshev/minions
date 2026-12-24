// The channel server's pure core (task-67.2): gate and pairing, reply metadata, the ref footer, the outbound chat check
// and the 409 backoff rule.
import { describe, expect, it } from 'vitest';
import {
  assertAllowedChat, commandReply, conflictBackoffMs, ConflictTracker, CONFLICT_BACKOFF_CAP_MS, downloadTarget, gate, inboxFileName, MessageMap, normalizeRef, parseAccess, pollAnswerNotification, pollArgs, toNotification, withRefFooter,
} from '../src/channel/core.js';
import type { TelegramMessage } from '../src/bot-api.js';

const OWNER = 4242;
const BOT = '123456789';
const NOW = Date.parse('2026-10-29T12:00:00Z');
const dm = (text: string, o: Omit<Partial<TelegramMessage>, 'from'> & { from?: number } = {}): TelegramMessage => {
  const { from, ...rest } = o;
  return { message_id: 10, date: NOW / 1000, text, from: { id: from ?? OWNER, username: 'owner' }, chat: { id: from ?? OWNER, type: 'private' }, ...rest };
};
const allow = parseAccess({ dmPolicy: 'allowlist', allowFrom: [String(OWNER)], groups: {}, pending: {} });

describe('gate', () => {
  it('delivers the allowlisted owner and drops strangers, groups, bots and forwards', () => {
    expect(gate(allow, dm('hi'), NOW, () => 'abc123').action).toBe('deliver');
    expect(gate(allow, dm('hi', { from: 777 }), NOW, () => 'abc123').action).toBe('drop');
    expect(gate(allow, { ...dm('hi'), chat: { id: -100, type: 'supergroup' } }, NOW, () => 'x').action).toBe('drop');
    expect(gate(allow, { ...dm('hi'), from: { id: OWNER, is_bot: true } }, NOW, () => 'x').action).toBe('drop');
    expect(gate(allow, dm('hi', { forward_origin: { type: 'user' } }), NOW, () => 'x').action).toBe('drop');
    expect(gate({ ...allow, dmPolicy: 'disabled' }, dm('hi'), NOW, () => 'x').action).toBe('drop');
  });

  it('gives an unknown DM sender a pairing code under pairing: one resend, then silence; at most three pending', () => {
    let access = parseAccess(null);
    const first = gate(access, dm('hi', { from: 777 }), NOW, () => 'aaa111');
    expect(first).toMatchObject({ action: 'pair', code: 'aaa111', isResend: false });
    if (first.action !== 'pair') throw new Error('expected pair');
    expect(first.access.pending.aaa111).toMatchObject({ senderId: '777', chatId: '777', replies: 1, expiresAt: NOW + 3_600_000 });
    access = first.access;
    const again = gate(access, dm('hi', { from: 777 }), NOW, () => 'zzz999');
    expect(again).toMatchObject({ action: 'pair', code: 'aaa111', isResend: true });
    if (again.action !== 'pair') throw new Error('expected pair');
    expect(gate(again.access, dm('hi', { from: 777 }), NOW, () => 'zzz999').action).toBe('drop');
    let a = again.access;
    for (const [id, code] of [[778, 'b'], [779, 'c']] as const) {
      const r = gate(a, dm('x', { from: id }), NOW, () => code);
      if (r.action !== 'pair') throw new Error('expected pair');
      a = r.access;
    }
    expect(gate(a, dm('x', { from: 780 }), NOW, () => 'd').action).toBe('drop');
    // Expired codes are pruned: a new code is possible again an hour later.
    expect(gate(a, dm('x', { from: 780 }), NOW + 3_600_001, () => 'd').action).toBe('pair');
  });

  it('keeps unknown access.json keys when serializing', () => {
    const a = parseAccess({ dmPolicy: 'allowlist', allowFrom: [1], ackReaction: '👀' });
    expect(a.allowFrom).toEqual(['1']);
    expect(a.rest).toEqual({ ackReaction: '👀' });
  });
});

describe('toNotification', () => {
  it('carries the reply metadata: the full replied text, the sender of it and the ref this bot sent', () => {
    const map = new MessageMap();
    map.record({ messageId: 55, chatId: String(OWNER), ref: '58', textHead: 'Deploy done?\n\nref: #58', sentAt: '' });
    const n = toNotification(dm('yes', { reply_to_message: { message_id: 55, text: 'Deploy   done?\n\nref: #58', from: { id: Number(BOT), is_bot: true } } }), { botId: BOT, messages: map });
    expect(n?.content).toBe('yes');
    expect(n?.meta).toMatchObject({ chat_id: String(OWNER), message_id: '10', user: 'owner', user_id: String(OWNER),
      reply_to_message_id: '55', reply_to_from: 'bot', reply_to_text: 'Deploy done? ref: #58', quote: 'full', reply_to_ref: '58' });
  });

  it('uses the partial quote when the owner selected part of the message, cut to one line of 300', () => {
    const long = 'x'.repeat(400);
    const n = toNotification(dm('this one', { quote: { text: `${long}\nmore`, is_manual: true }, reply_to_message: { message_id: 56, text: 'whole', from: { id: OWNER } } }), { botId: BOT, messages: new MessageMap() });
    expect(n?.meta.quote).toBe('partial');
    expect(n?.meta.reply_to_from).toBe('owner');
    expect(n?.meta.reply_to_text).toHaveLength(300);
    expect(n?.meta.reply_to_text).not.toContain('\n');
    expect(n?.meta.reply_to_ref).toBeUndefined();
  });

  it('a reply to an unknown message has no ref; media gets a placeholder; edits are marked', () => {
    const n = toNotification(dm('ok', { reply_to_message: { message_id: 99 } }), { botId: BOT, messages: new MessageMap() });
    expect(n?.meta.reply_to_message_id).toBe('99');
    expect(n?.meta).not.toHaveProperty('reply_to_ref');
    expect(n?.meta).not.toHaveProperty('reply_to_text');
    const photo = toNotification({ ...dm(''), text: undefined, photo: [{ file_id: 'small' }, { file_id: 'big' }] }, { botId: BOT, messages: new MessageMap() });
    expect(photo).toMatchObject({ content: '(photo)', meta: { attachment_kind: 'photo', attachment_file_id: 'big' } });
    expect(toNotification(dm('fixed'), { botId: BOT, messages: new MessageMap(), edited: true })).toMatchObject({ content: '(edited) fixed', meta: { edited: 'true' } });
  });
});

describe('attachment downloads', () => {
  const opts = { botId: BOT, messages: new MessageMap() };
  const photo = (caption?: string) => ({ ...dm(''), text: undefined, ...(caption ? { caption } : {}), photo: [{ file_id: 'small', file_size: 10 }, { file_id: 'big', file_size: 900 }] });
  const doc = (file_name?: string) => ({ ...dm(''), text: undefined, document: { file_id: 'D', ...(file_name ? { file_name } : {}), file_size: 50 } });

  it('targets the largest photo and a document; voice, audio, video and stickers are not downloaded', () => {
    expect(downloadTarget(photo(), 0)).toEqual({ kind: 'photo', fileId: 'big', fileSize: 900, name: 'photo', fileName: '10-photo.jpg' });
    expect(downloadTarget(doc('report.pdf'), 0)).toEqual({ kind: 'document', fileId: 'D', fileSize: 50, name: 'report.pdf', fileName: '10-report.pdf' });
    for (const m of [{ voice: { file_id: 'v' } }, { audio: { file_id: 'a' } }, { video: { file_id: 'v' } }, { sticker: { file_id: 's', emoji: '👍' } }]) {
      expect(downloadTarget({ ...dm(''), text: undefined, ...m }, 0)).toBeNull();
    }
    expect(toNotification({ ...dm(''), text: undefined, voice: { file_id: 'v' } }, opts)?.content).toBe('(voice message)');
    expect(toNotification({ ...dm(''), text: undefined, sticker: { file_id: 's', emoji: '👍' } }, opts)?.content).toBe('(sticker 👍)');
  });

  it('sanitises file names: no path separators, no traversal, no leading dot, bounded', () => {
    expect(inboxFileName(5, '../../etc/passwd', 'file')).toBe('5-etc_passwd');
    expect(inboxFileName(5, '..\\..\\win.ini', 'file')).toBe('5-win.ini');
    expect(inboxFileName(5, '.bashrc', 'file')).toBe('5-bashrc');
    expect(inboxFileName(5, 'my report (final).pdf', 'file')).toBe('5-my_report_final_.pdf');
    expect(inboxFileName(5, '..', 'file')).toBe('5-file');
    expect(inboxFileName(5, undefined, 'photo.jpg')).toBe('5-photo.jpg');
    expect(inboxFileName('u../7', 'a', 'file')).toBe('7-a');
    const long = inboxFileName(5, `${'x'.repeat(300)}.pdf`, 'file');
    expect(long.length).toBeLessThanOrEqual(102);
    expect(long.endsWith('.pdf')).toBe(true);
    for (const n of ['../../etc/passwd', '/abs/path', 'a/b', '..']) expect(inboxFileName(1, n, 'file')).not.toMatch(/\/|\.\./);
  });

  it('states the download in the content, then the caption; meta keeps attachment_* and adds the path', () => {
    const saved = toNotification(photo('look at this'), { ...opts, download: { saved: '/s/inbox/10-photo.jpg' } });
    expect(saved?.content).toBe('(photo saved: /s/inbox/10-photo.jpg)\nlook at this');
    expect(saved?.meta).toMatchObject({ attachment_kind: 'photo', attachment_file_id: 'big', attachment_path: '/s/inbox/10-photo.jpg', image_path: '/s/inbox/10-photo.jpg' });
    expect(toNotification(photo(), { ...opts, download: { saved: '/s/inbox/10-photo.jpg' } })?.content).toBe('(photo saved: /s/inbox/10-photo.jpg)');
    const d = toNotification(doc('notes "v2".txt'), { ...opts, download: { saved: '/s/inbox/10-notes_v2_.txt' } });
    expect(d?.content).toBe('(document "notes _v2_.txt" saved: /s/inbox/10-notes_v2_.txt)');
    expect(d?.meta).toMatchObject({ attachment_kind: 'document', attachment_name: 'notes _v2_.txt', attachment_path: '/s/inbox/10-notes_v2_.txt' });
    expect(d?.meta).not.toHaveProperty('image_path');
    expect(toNotification(doc('big.zip'), { ...opts, download: { tooLarge: 25 * 1024 * 1024 } })?.content).toBe('(document "big.zip" too large: 25.0 MB, not downloaded)');
    const failed = toNotification(photo('caption'), { ...opts, download: { failed: true } });
    expect(failed?.content).toBe('(photo: download failed)\ncaption');
    expect(failed?.meta).not.toHaveProperty('attachment_path');
    expect(toNotification(doc(), { ...opts, download: { failed: true } })?.content).toBe('(document "file": download failed)');
    expect(toNotification(photo('c'), { ...opts, edited: true, download: { saved: '/p' } })?.content).toBe('(edited) (photo saved: /p)\nc');
  });
});

describe('outbound', () => {
  it('appends the ref footer and validates refs', () => {
    expect(withRefFooter('done  ', '58')).toBe('done\n\nref: #58');
    expect(withRefFooter('done', null)).toBe('done');
    expect(normalizeRef('#task-67')).toBe('task-67');
    expect(normalizeRef(undefined)).toBeNull();
    expect(() => normalizeRef('a b\nref: #1')).toThrow();
  });

  it('assertAllowedChat defaults to the single owner DM and refuses other chats', () => {
    expect(assertAllowedChat(allow)).toBe(String(OWNER));
    expect(assertAllowedChat(allow, String(OWNER))).toBe(String(OWNER));
    expect(() => assertAllowedChat(allow, '777')).toThrow(/not allowlisted/);
    expect(() => assertAllowedChat(parseAccess(null))).toThrow(/No chat is paired/);
  });
});

describe('409 backoff', () => {
  it('is 1 s, 2 s, 4 s ... capped at 30 s, jittered down by at most a quarter', () => {
    expect(conflictBackoffMs(1, () => 1)).toBe(1000);
    expect(conflictBackoffMs(2, () => 1)).toBe(2000);
    expect(conflictBackoffMs(3, () => 0)).toBe(3000);
    for (let n = 1; n < 40; n++) expect(conflictBackoffMs(n, Math.random)).toBeLessThanOrEqual(CONFLICT_BACKOFF_CAP_MS);
  });

  it('a single 409 retries; three in a row is persistent; a success resets the run', () => {
    const t = new ConflictTracker(() => 1);
    expect(t.onConflict()).toEqual({ action: 'retry', delayMs: 1000 });
    t.onSuccess();
    expect(t.onConflict().action).toBe('retry');
    expect(t.onConflict().action).toBe('retry');
    expect(t.onConflict().action).toBe('persistent');
  });
});

describe('polls and the reply default (autonomy.md Decision 5)', () => {
  const withPoll = () => {
    const map = new MessageMap(3);
    map.record({ messageId: 50, chatId: String(OWNER), ref: '58', textHead: 'Q?', sentAt: '', poll: { pollId: 'p1', question: 'Q?', options: ['yes', 'no'] } });
    return map;
  };

  it('pollArgs trims and checks the Telegram limits', () => {
    expect(pollArgs({ question: ' Q? ', options: [' a', 'b '] })).toEqual({ question: 'Q?', options: ['a', 'b'], multiple: false });
    expect(pollArgs({ question: 'Q', options: ['a', 'b'], multiple: true }).multiple).toBe(true);
    expect(() => pollArgs({ question: '', options: ['a', 'b'] })).toThrow(/question/);
    expect(() => pollArgs({ question: 'x'.repeat(301), options: ['a', 'b'] })).toThrow(/question/);
    expect(() => pollArgs({ question: 'Q', options: ['a'] })).toThrow(/2 to 10/);
    expect(() => pollArgs({ question: 'Q', options: Array.from({ length: 11 }, (_, i) => `o${i}`) })).toThrow(/2 to 10/);
    expect(() => pollArgs({ question: 'Q', options: ['a', 'x'.repeat(101)] })).toThrow(/1 to 100/);
    expect(() => pollArgs({ question: 'Q', options: ['a', 3] })).toThrow(/1 to 100/);
    expect(() => pollArgs({ question: 'Q', options: ['a', 'a'] })).toThrow(/distinct/);
    expect(() => pollArgs({ question: 'Q', options: ['a', 'b'], multiple: 'yes' })).toThrow(/multiple/);
  });

  it('pollAnswerNotification names the chosen options for the owner and drops everyone and everything else', () => {
    const o = { access: allow, messages: withPoll(), now: NOW };
    const r = pollAnswerNotification({ poll_id: 'p1', option_ids: [1], user: { id: OWNER, username: 'owner' } }, o);
    expect(r).toMatchObject({ action: 'deliver', notification: { content: '[poll answer] Q?: no', meta: {
      chat_id: String(OWNER), message_id: '50', reply_to_message_id: '50', reply_to_from: 'bot', poll_id: 'p1', option_ids: '1', reply_to_ref: '58', user: 'owner',
    } } });
    expect(pollAnswerNotification({ poll_id: 'p1', option_ids: [], user: { id: OWNER } }, o)).toMatchObject({ notification: { content: '[poll answer] Q?: (vote retracted)' } });
    expect(pollAnswerNotification({ poll_id: 'p1', option_ids: [0], user: { id: 777 } }, o)).toEqual({ action: 'drop', why: 'poll voter not allowlisted' });
    expect(pollAnswerNotification({ poll_id: 'p1', option_ids: [0], user: { id: OWNER, is_bot: true } }, o)).toMatchObject({ action: 'drop' });
    expect(pollAnswerNotification({ poll_id: 'p1', option_ids: [0], voter_chat: { id: -1 } }, o)).toMatchObject({ action: 'drop' });
    expect(pollAnswerNotification({ poll_id: 'p2', option_ids: [0], user: { id: OWNER } }, o)).toEqual({ action: 'drop', why: 'unknown poll' });
    expect(pollAnswerNotification({ poll_id: 'p1', option_ids: [0], user: { id: OWNER } }, { ...o, access: { ...allow, dmPolicy: 'disabled' } })).toMatchObject({ action: 'drop' });
  });

  it('the message map keeps polls and the newest inbound id through JSON, and stays bounded', () => {
    const map = withPoll();
    map.noteInbound(String(OWNER), 40);
    map.noteInbound(String(OWNER), 30);
    expect(map.lastInbound(String(OWNER))).toBe(40);
    const back = MessageMap.from(JSON.parse(JSON.stringify(map.toJSON())), 3);
    expect(back.findPoll('p1')).toMatchObject({ messageId: 50, ref: '58', poll: { options: ['yes', 'no'] } });
    expect(back.lastInbound(String(OWNER))).toBe(40);
    for (let i = 1; i <= 3; i++) back.record({ messageId: 60 + i, chatId: String(OWNER), ref: null, textHead: '', sentAt: '' });
    expect(back.findPoll('p1')).toBeUndefined();
    expect(MessageMap.from({ version: 1, messages: [], lastInbound: { x: 'bad' } }).lastInbound('x')).toBeUndefined();
  });
});

describe('commandReply', () => {
  const extra = [{ command: 'sessions', description: 'open threads' }];
  it("an owner's /help lists the gateway's and the server's commands; /start says they are paired", () => {
    const help = commandReply('help', allow, dm('/help'), NOW, extra)!;
    expect(help).toMatch(/new message starts its own thread/);
    for (const c of ['/sessions', '/help', '/status', '/start']) expect(help).toContain(c);
    expect(commandReply('start', allow, dm('/start'), NOW, extra)).toMatch(/^Paired: /);
    expect(commandReply('help', allow, dm('/help'), NOW)).not.toMatch(/thread/);
  });
  it('a stranger under pairing gets the pairing help, never the command list', () => {
    const pairing = parseAccess({ dmPolicy: 'pairing', allowFrom: [String(OWNER)], groups: {}, pending: {} });
    expect(commandReply('help', pairing, dm('/help', { from: 7 }), NOW, extra)).not.toContain('/sessions');
    expect(commandReply('help', allow, dm('/help', { from: 7 }), NOW, extra)).toBeNull();
  });
});

describe('groups: one owner in one topic', () => {
  const groups = { chatId: -100, threadId: 7, ownerId: OWNER };
  const topic = (over: Partial<TelegramMessage> = {}): TelegramMessage => ({ ...dm('hi'), chat: { id: -100, type: 'supergroup' }, is_topic_message: true, message_thread_id: 7, ...over });
  const pass = (m: TelegramMessage, g: typeof groups | { chatId: number; threadId: null; ownerId: number } = groups) => gate(parseAccess(null), m, NOW, () => 'x', g).action;

  it('delivers only the owner\'s own messages of that topic; nobody is asked to pair', () => {
    expect(pass(topic())).toBe('deliver');
    for (const over of [
      { chat: { id: -200, type: 'supergroup' } }, { message_thread_id: 8 }, { is_topic_message: undefined }, { from: { id: 777 } }, { from: { id: OWNER, is_bot: true } },
      { sender_chat: { id: -100 } }, { forward_origin: { type: 'user' } },
    ]) expect(pass(topic(over)), JSON.stringify(over)).toBe('drop');
    expect(pass(dm('hi'))).toBe('drop');
  });

  it('General is a message without a topic, also with thread id 1 or a plain reply\'s thread id', () => {
    const general = { ...groups, threadId: null };
    for (const over of [{ is_topic_message: undefined, message_thread_id: undefined }, { message_thread_id: 1 }, { is_topic_message: undefined }]) expect(pass(topic(over), general)).toBe('deliver');
    expect(pass(topic(), general)).toBe('drop');
  });

  it('the implicit reply to the topic\'s root message is not a reply; an explicit one is', () => {
    const reply = (r: TelegramMessage) => toNotification(topic({ reply_to_message: r }), { botId: BOT, messages: new MessageMap() })!.meta.reply_to_message_id;
    expect(reply({ message_id: 7 })).toBeUndefined();
    expect(reply({ message_id: 9, forum_topic_created: { name: 'shop' } })).toBeUndefined();
    expect(reply({ message_id: 9, text: 'x' })).toBe('9');
  });
});
