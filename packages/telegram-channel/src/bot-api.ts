// The Telegram Bot API client of the minions-owned channel server (packages/telegram-channel/src/channel/server.ts);
// docs/design/telegram-channel.md, "Server shape", layer 1.
//
// - fetch only, JSON bodies; sendMessage is plain text unless the caller passes `html` (parse_mode HTML, task-178).
//   The token travels only in the request URL path; every error message is redacted (the token itself and anything
//   token-shaped) and never includes it.
// - Error mapping: 401/404 is a rejected token (AUTH_REQUIRED); 409 is "another process polls this bot" (CONFLICT);
//   anything else that is not `ok` is NETWORK_RETRYABLE, with `details.retryAfterMs` when Telegram sent retry_after
//   (429). A fetch failure is NETWORK_RETRYABLE too. The wording of the AUTH and CONFLICT errors is per caller.
// - callRetry waits out one 429 (at most 30 s) and tries once more.
// - getFile + downloadFile fetch an owner's photo or document (https://api.telegram.org/file/bot<token>/<file_path>):
//   same timeout and error mapping as a call, streamed to a 0600 temp file and renamed, aborted past maxBytes.
// - sendPhoto / sendDocument upload a local file as multipart/form-data (read at send time with fs.openAsBlob): the same
//   error mapping and redaction as a JSON call, a longer timeout (UPLOAD_TIMEOUT_MS) since a file is up to 50 MB.
// - OffsetFile persists the getUpdates offset per bot (0600 file, 0700 dir), so a restart does not replay updates.
import { randomBytes } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { chmod, open, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { displayText, truncateCodePoints } from './util/control-chars.js';
import { ChannelError } from './util/errors.js';
import { ensureDir, readJsonIfExists, writeJson, type FieldIssue } from './util/fsutil.js';
import { redact } from './util/redact.js';

export type Fetch = typeof fetch;

/** The size of one outbound chunk: ChannelServer.send splits longer text into several messages (splitMessage). */
export const MESSAGE_MAX_CHARS = 4000;
/** Telegram's own limit per message; BotApi cuts longer text hard there only so the call is not rejected. */
export const TELEGRAM_MAX_CHARS = 4096;

/** One line, plain, bounded. */
export const oneLine = (s: string, max = 300): string => {
  const t = displayText(s).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${truncateCodePoints(t, max - 1)}…` : t;
};
/**
 * Text split into chunks of at most `max` characters, nothing dropped but the whitespace at a break: at the last
 * paragraph break (blank line) in the second half of the window, else at the last line break, else a hard cut at
 * `max` (never inside a surrogate pair). Text of at most `max` characters is one chunk, unchanged.
 */
export function splitMessage(text: string, max = MESSAGE_MAX_CHARS): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max + 1);
    const para = window.lastIndexOf('\n\n');
    const cut = para >= max / 2 ? para : window.lastIndexOf('\n');
    let chunk: string;
    if (cut > 0 && rest.slice(0, cut).trim()) {
      chunk = rest.slice(0, cut).replace(/\s+$/, '');
      rest = rest.slice(cut).replace(/^\n+/, '');
    } else {
      chunk = truncateCodePoints(rest, max) || rest.slice(0, 2);
      rest = rest.slice(chunk.length);
    }
    chunks.push(chunk);
  }
  if (rest.trim() || !chunks.length) chunks.push(rest);
  return chunks;
}

/** True for Telegram's 400 rejecting a message's markup ("can't parse entities"); matched by the description, not the code. */
export const isParseEntitiesError = (e: unknown): boolean =>
  e instanceof ChannelError && e.code === 'NETWORK_RETRYABLE' && /can't parse entities/i.test(e.message);

/** The parts of a Bot API user / chat / message / update minions reads. */
export interface TelegramUser { id: number; is_bot?: boolean; username?: string; first_name?: string }
export interface TelegramChat { id: number; type?: string }
export interface TelegramMessage {
  message_id?: number; date?: number; text?: string; caption?: string;
  from?: TelegramUser; chat?: TelegramChat;
  /** Set on a forwarded message (forward_origin in Bot API 7+, forward_from / forward_from_chat / forward_date before). */
  forward_origin?: unknown; forward_from?: unknown; forward_from_chat?: unknown; forward_date?: unknown;
  /** The message this one replies to (Bot API: a Message without its own reply_to_message). */
  reply_to_message?: TelegramMessage;
  /** The part of the replied message the sender selected (Bot API 7.0 TextQuote). */
  quote?: { text?: string; is_manual?: boolean };
  photo?: { file_id: string; file_size?: number }[];
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  voice?: { file_id: string; mime_type?: string; file_size?: number };
  audio?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  video?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  sticker?: { file_id: string; emoji?: string };
  poll?: { id?: string };
  /** Set when an anonymous admin or a linked channel wrote it. */
  sender_chat?: TelegramChat;
  /** Only `is_topic_message` proves a forum topic: an ordinary group reply can carry a thread id too. */
  message_thread_id?: number; is_topic_message?: boolean; forum_topic_created?: unknown;
}
/** A vote in a non-anonymous poll (Bot API PollAnswer; empty option_ids: the vote was retracted). */
export interface TelegramPollAnswer { poll_id?: string; user?: TelegramUser; voter_chat?: TelegramChat; option_ids?: number[] }
export interface TelegramCallbackQuery { id?: string; data?: string; from?: TelegramUser; message?: TelegramMessage }
export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  poll_answer?: TelegramPollAnswer;
}

/** True for a forwarded message, in the current (forward_origin) or the older (forward_from, forward_date, ...) shape. */
export function isForwarded(m: TelegramMessage): boolean {
  return m.forward_origin != null || m.forward_from != null || m.forward_from_chat != null || m.forward_date != null;
}

/** The Bot API File object (getFile); file_path is absent when Telegram cannot serve the file. */
export interface TelegramFile { file_id: string; file_size?: number; file_path?: string }

/** Bot API getFile serves files up to 20 MB. */
export const BOT_API_FILE_MAX_BYTES = 20 * 1024 * 1024;

/** A download refused or aborted because the file exceeds the cap; `bytes` is its size (or what arrived before the abort). */
export class FileTooLargeError extends ChannelError {
  constructor(public readonly bytes: number, maxBytes: number) {
    super('PRECONDITION', `the file is larger than ${maxBytes} bytes`, undefined, { bytes });
    this.name = 'FileTooLargeError';
  }
}

/** Telegram's caption limit (a photo or document caption). */
export const CAPTION_MAX_CHARS = 1024;
/** The timeout of one file upload (sendPhoto / sendDocument); a JSON call has 15 s. */
export const UPLOAD_TIMEOUT_MS = 120_000;

export type InlineKeyboard = { text: string; callback_data: string }[][];

/** The caller-specific wording of the two errors a human acts on. */
/** One entry of the bot's "/" menu. */
export interface BotMenuCommand { command: string; description: string }

export interface BotApiErrorText {
  auth: { message: string; hint: string };
  conflict: { message: string; hint: string };
}

export interface BotApiOptions {
  token: string;
  fetch?: Fetch;
  errors: BotApiErrorText;
  /** The forum topic messages, polls and files are sent to; absent: none (General, a private chat). */
  threadId?: number;
  /** The timeout of a JSON call (default 15 s): a transport that queues sends needs more. */
  timeoutMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface BotApiBody { ok?: boolean; result?: unknown; description?: string; parameters?: { retry_after?: number } }

export const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

/** retry_after of a 429 ChannelError, in ms; undefined for any other error. */
export const retryAfterMs = (e: unknown): number | undefined => {
  const v = ((e as ChannelError | undefined)?.details as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  return typeof v === 'number' ? v : undefined;
};

export class BotApi {
  private readonly f: Fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(private readonly opts: BotApiOptions) {
    this.f = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  private get thread() { return this.opts.threadId === undefined ? {} : { message_thread_id: this.opts.threadId }; }

  /** Redacts the token (literally and by shape) from any text. */
  redact(text: string): string {
    return redact(this.opts.token ? text.split(this.opts.token).join('[REDACTED_BOT_TOKEN]') : text);
  }

  /** One Bot API call. Errors are ChannelErrors without the token; `details.retryAfterMs` on 429. */
  async call(method: string, body: Record<string, unknown>, timeoutMs = this.opts.timeoutMs ?? 15_000, signal?: AbortSignal): Promise<unknown> {
    return this.post(method, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs, signal);
  }

  /**
   * One Bot API call as multipart/form-data: the string `fields` plus the local file at `file.path` (read now, at send
   * time). Same error mapping and redaction as call; a file that cannot be opened is a PRECONDITION error.
   */
  async callMultipart(method: string, fields: Record<string, string>, file: { field: string; path: string; name?: string }, timeoutMs = UPLOAD_TIMEOUT_MS): Promise<unknown> {
    let blob: Blob;
    try {
      if (!(await stat(file.path)).isFile()) throw Object.assign(new Error('not a regular file'), { code: 'not a regular file' });
      blob = await openAsBlob(file.path);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      throw new ChannelError('PRECONDITION', `could not read ${basename(file.path)}: ${code ?? oneLine(this.redact(String((e as Error)?.message ?? e)), 120)}`);
    }
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append(file.field, blob, file.name ?? basename(file.path));
    return this.post(method, { body: form }, timeoutMs);
  }

  private async post(method: string, init: { headers?: Record<string, string>; body: string | FormData }, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await this.f(`https://api.telegram.org/bot${this.opts.token}/${method}`, {
        method: 'POST', ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      throw new ChannelError('NETWORK_RETRYABLE', `could not reach the Telegram Bot API (${method}): ${truncateCodePoints(this.redact(String((e as Error)?.message ?? e)), 200)}`);
    }
    if (res.status === 401 || res.status === 404) throw new ChannelError('AUTH_REQUIRED', this.opts.errors.auth.message, this.opts.errors.auth.hint);
    if (res.status === 409) throw new ChannelError('CONFLICT', this.opts.errors.conflict.message, this.opts.errors.conflict.hint);
    const parsed = await res.json().catch((): BotApiBody => ({})) as BotApiBody;
    if (!res.ok || parsed.ok !== true) {
      const retry = typeof parsed.parameters?.retry_after === 'number' ? parsed.parameters.retry_after * 1000 : undefined;
      const why = typeof parsed.description === 'string' ? `: ${oneLine(this.redact(parsed.description), 200)}` : '';
      throw new ChannelError('NETWORK_RETRYABLE', `Telegram Bot API ${method} returned ${res.status}${why}`, undefined, retry !== undefined ? { retryAfterMs: retry } : undefined);
    }
    return parsed.result;
  }

  /** A call that waits out one 429 (at most 30 s) and tries once more. */
  async callRetry(method: string, body: Record<string, unknown>): Promise<unknown> {
    return this.retryOnce(() => this.call(method, body));
  }

  private async retryOnce<T>(attempt: () => Promise<T>): Promise<T> {
    try { return await attempt(); } catch (e) {
      const retry = retryAfterMs(e);
      if (typeof retry !== 'number' || retry > 30_000) throw e;
      await this.sleep(Math.max(retry, 1000));
      return attempt();
    }
  }

  /** getUpdates long poll; only well-formed updates come back. */
  async getUpdates(o: { offset?: number; timeoutSecs: number; allowed: string[]; signal?: AbortSignal }): Promise<TelegramUpdate[]> {
    const updates = await this.call('getUpdates', {
      ...(o.offset !== undefined ? { offset: o.offset } : {}), timeout: o.timeoutSecs, allowed_updates: o.allowed,
    }, (o.timeoutSecs + 15) * 1000, o.signal);
    if (!Array.isArray(updates)) return [];
    return (updates as TelegramUpdate[]).filter((u) => typeof u?.update_id === 'number' && Number.isSafeInteger(u.update_id));
  }

  /**
   * sendMessage (plain text, or Telegram HTML with `html`; no link preview; cut hard at Telegram's limit, callers split
   * first); the new message id, or null when Telegram sent none.
   */
  async sendMessage(chatId: number | string, text: string, o: { keyboard?: InlineKeyboard; replyTo?: number; html?: boolean } = {}): Promise<number | null> {
    const r = await this.callRetry('sendMessage', {
      chat_id: chatId, ...this.thread, text: truncateCodePoints(text, TELEGRAM_MAX_CHARS), disable_web_page_preview: true,
      ...(o.html ? { parse_mode: 'HTML' } : {}),
      ...(o.replyTo !== undefined ? { reply_parameters: { message_id: o.replyTo, allow_sending_without_reply: true } } : {}),
      ...(o.keyboard ? { reply_markup: { inline_keyboard: o.keyboard } } : {}),
    }) as { message_id?: unknown } | null;
    return typeof r?.message_id === 'number' ? r.message_id : null;
  }

  /** sendPoll (non-anonymous, so answers arrive as poll_answer updates); the message and poll ids, or null when Telegram sent none. */
  async sendPoll(chatId: number | string, question: string, options: string[], o: { multiple?: boolean; replyTo?: number } = {}): Promise<{ messageId: number; pollId: string } | null> {
    const r = await this.callRetry('sendPoll', {
      chat_id: chatId, ...this.thread, question, options: options.map((text) => ({ text })), is_anonymous: false, allows_multiple_answers: o.multiple === true,
      ...(o.replyTo !== undefined ? { reply_parameters: { message_id: o.replyTo, allow_sending_without_reply: true } } : {}),
    }) as TelegramMessage | null;
    return typeof r?.message_id === 'number' && typeof r.poll?.id === 'string' ? { messageId: r.message_id, pollId: r.poll.id } : null;
  }

  /** sendPhoto: uploads the image at `path` (Telegram's photo limit is 10 MB); the new message id, or null when Telegram sent none. */
  async sendPhoto(chatId: number | string, path: string, o: { replyTo?: number; caption?: string } = {}): Promise<number | null> {
    return this.sendFile('sendPhoto', 'photo', chatId, path, o);
  }

  /** sendDocument: uploads the file at `path` as a document (up to 50 MB); the new message id, or null when Telegram sent none. */
  async sendDocument(chatId: number | string, path: string, o: { replyTo?: number; caption?: string } = {}): Promise<number | null> {
    return this.sendFile('sendDocument', 'document', chatId, path, o);
  }

  private async sendFile(method: string, field: string, chatId: number | string, path: string, o: { replyTo?: number; caption?: string }): Promise<number | null> {
    const fields: Record<string, string> = {
      chat_id: String(chatId),
      ...(this.opts.threadId === undefined ? {} : { message_thread_id: String(this.opts.threadId) }),
      ...(o.caption ? { caption: truncateCodePoints(o.caption, CAPTION_MAX_CHARS) } : {}),
      ...(o.replyTo !== undefined ? { reply_parameters: JSON.stringify({ message_id: o.replyTo, allow_sending_without_reply: true }) } : {}),
    };
    const r = await this.retryOnce(() => this.callMultipart(method, fields, { field, path })) as { message_id?: unknown } | null;
    return typeof r?.message_id === 'number' ? r.message_id : null;
  }

  /** setMyCommands: the bot's "/" menu in every chat. */
  async setMyCommands(commands: BotMenuCommand[]): Promise<void> {
    await this.callRetry('setMyCommands', { commands });
  }

  /** stopPoll: closes a poll the bot sent (no more votes). */
  async stopPoll(chatId: number | string, messageId: number): Promise<void> {
    await this.callRetry('stopPoll', { chat_id: chatId, message_id: messageId });
  }

  /** editMessageText (drops the buttons unless a keyboard is given). */
  async editMessageText(chatId: number | string, messageId: number, text: string, keyboard?: InlineKeyboard): Promise<void> {
    await this.callRetry('editMessageText', {
      chat_id: chatId, message_id: messageId, text: truncateCodePoints(text, TELEGRAM_MAX_CHARS), ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
  }

  /** answerCallbackQuery with a short toast (cut to 190 characters). */
  async answerCallbackQuery(callbackId: string, text: string): Promise<void> {
    await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: truncateCodePoints(text, 190) });
  }

  /** getFile: the file's path on Telegram's file server (valid for at least an hour). */
  async getFile(fileId: string): Promise<TelegramFile> {
    const r = await this.call('getFile', { file_id: fileId }) as Partial<TelegramFile> | null;
    if (typeof r?.file_id !== 'string') throw new ChannelError('NETWORK_RETRYABLE', 'Telegram Bot API getFile returned no file');
    return {
      file_id: r.file_id,
      ...(typeof r.file_size === 'number' ? { file_size: r.file_size } : {}),
      ...(typeof r.file_path === 'string' ? { file_path: r.file_path } : {}),
    };
  }

  /**
   * Downloads `filePath` (from getFile) to `dest` (0600): streamed to a temp file next to it, renamed when complete,
   * aborted with FileTooLargeError past `maxBytes` (Content-Length first, then the bytes that arrive). Errors are
   * ChannelErrors without the token (the URL carries it); a partial file never stays behind. Returns the byte count.
   */
  async downloadFile(filePath: string, dest: string, maxBytes: number, timeoutMs = 60_000, signal?: AbortSignal): Promise<number> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const fail = (why: string) => new ChannelError('NETWORK_RETRYABLE', `could not download the Telegram file: ${truncateCodePoints(this.redact(why), 200)}`);
    let res: Response;
    try {
      res = await this.f(`https://api.telegram.org/file/bot${this.opts.token}/${filePath.split('/').map(encodeURIComponent).join('/')}`, { method: 'GET', signal: sig });
    } catch (e) {
      throw fail(String((e as Error)?.message ?? e));
    }
    if (res.status === 401) throw new ChannelError('AUTH_REQUIRED', this.opts.errors.auth.message, this.opts.errors.auth.hint);
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      throw new ChannelError('NETWORK_RETRYABLE', `Telegram file download returned ${res.status}`);
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body.cancel().catch(() => undefined);
      throw new FileTooLargeError(declared, maxBytes);
    }
    const tmp = join(dirname(dest), `.${basename(dest)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    const reader = res.body.getReader();
    let bytes = 0;
    const fh = await open(tmp, 'wx', 0o600);
    try {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > maxBytes) throw new FileTooLargeError(bytes, maxBytes);
          await fh.write(value);
        }
      } finally {
        await fh.close();
      }
      await chmod(tmp, 0o600); // umask may have narrowed it
      await rename(tmp, dest);
      return bytes;
    } catch (e) {
      await reader.cancel().catch(() => undefined);
      await rm(tmp, { force: true }).catch(() => undefined);
      if (e instanceof ChannelError) throw e;
      throw fail(String((e as Error)?.message ?? e));
    }
  }

  async sendChatAction(chatId: number | string, action = 'typing'): Promise<void> {
    await this.call('sendChatAction', { chat_id: chatId, action });
  }
}

/** Zod's name for a JSON value's type, for the offset file issues. */
const kind = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** The offset file shape `{version: 1, botId: string, offset: int >= 0}`, no other keys (the issue texts of the zod schema it replaced). */
export function offsetFileIssues(raw: unknown): FieldIssue[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [{ path: '', message: `Invalid input: expected object, received ${kind(raw)}` }];
  const o = raw as Record<string, unknown>;
  const issues: FieldIssue[] = [];
  if (o.version !== 1) issues.push({ path: 'version', message: 'Invalid input: expected 1' });
  if (typeof o.botId !== 'string') issues.push({ path: 'botId', message: `Invalid input: expected string, received ${kind(o.botId)}` });
  if (typeof o.offset !== 'number' || Number.isNaN(o.offset)) issues.push({ path: 'offset', message: `Invalid input: expected number, received ${kind(o.offset)}` });
  else if (!Number.isSafeInteger(o.offset)) issues.push({ path: 'offset', message: 'Invalid input: expected int, received number' });
  else if (o.offset < 0) issues.push({ path: 'offset', message: 'Too small: expected number to be >=0' });
  for (const k of Object.keys(o)) if (!['version', 'botId', 'offset'].includes(k)) issues.push({ path: k, message: 'unknown field' });
  return issues;
}

/**
 * The persisted getUpdates offset of one bot: `{version: 1, botId, offset}` at `path` (0600, its dir 0700). A file of
 * another bot is ignored. Callers save before handling a batch (at-most-once), so a restart never replays it.
 */
export class OffsetFile {
  constructor(private readonly path: string, private readonly botId: string) {}

  /** The stored offset, or undefined (absent, another bot). Throws on an unreadable or malformed file. */
  async load(): Promise<number | undefined> {
    const v = await readJsonIfExists<{ version: 1; botId: string; offset: number }>(this.path, offsetFileIssues);
    return v && v.botId === this.botId ? v.offset : undefined;
  }

  async save(offset: number): Promise<void> {
    const dir = dirname(this.path);
    await ensureDir(dir, 0o700);
    await chmod(dir, 0o700);
    await writeJson(this.path, { version: 1, botId: this.botId, offset }, { mode: 0o600 });
  }
}

/** The next offset after a batch (the highest update_id + 1, never lower than the current one). */
export const nextOffset = (current: number | undefined, batch: TelegramUpdate[]): number | undefined =>
  batch.length ? Math.max(current ?? 0, ...batch.map((u) => u.update_id + 1)) : current;
