// A minimal client of telegram-hub, a local service that shares one Telegram bot between every project on the machine. The
// hub owns the bot; minions talks to its HTTP API on 127.0.0.1 with the project's key.
//
// The key is stored where a bot token would be (`minions auth telegram --hub`), so it has the same store, copies, sandbox
// denies and masking. Its stored form is `thub_<key>`, or `thub_<key>:<port>` when the hub does not use the default port.
import { openAsBlob } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { checkTelegramTokenFormat, type TelegramAccessStatus } from '../../packages/telegram-channel/src/index.js';
import { MinionsError, type ErrorCode } from '../core/errors.js';

export const HUB_DEFAULT_PORT = 47821;
const HUB_CREDENTIAL = /^(thub_[A-Za-z0-9_-]{20,64})(?::(\d{2,5}))?$/;

export interface HubCredential { key: string; port: number }

/** The key and port of a stored hub credential; null when `raw` is something else (a bot token). */
export function parseHubCredential(raw: string): HubCredential | null {
  const m = HUB_CREDENTIAL.exec(raw.trim());
  const port = m?.[2] === undefined ? HUB_DEFAULT_PORT : Number(m[2]);
  return m && port > 0 && port < 65536 ? { key: m[1]!, port } : null;
}

/** What the Telegram credential slot may hold: a bot token, or a telegram-hub key (`botId` is then `hub:<hash>`, not a secret). */
export function checkTelegramCredential(raw: string): { token: string; botId: string } {
  const hub = parseHubCredential(raw);
  return hub ? { token: raw.trim(), botId: `hub:${createHash('sha256').update(hub.key).digest('hex').slice(0, 8)}` } : checkTelegramTokenFormat(raw);
}

/** "bot 123456789", or "telegram-hub (hub:1a2b3c4d)". */
export const botLabel = (botId: string): string => (botId.startsWith('hub:') ? `telegram-hub (${botId})` : `bot ${botId}`);

export interface HubAttachment { id: number; kind: 'photo' | 'document' | 'voice' | 'audio' | 'video'; name: string; size?: number; error?: string }
export interface HubEvent {
  id: number; type: string; message_id?: number; ts: string;
  text?: string; attachments?: HubAttachment[]; voice?: boolean; reply_to?: { message_id: number; text?: string; quote?: boolean };
  name?: string; args?: string;
  poll_id?: string; question?: string; option_ids?: number[]; options?: string[];
  send_id?: number; error?: string;
  /** A tap: what the button carried, and the hub's id of its message. */
  data?: string; source?: { id: number };
}
export interface HubButton { text: string; data: string }
export interface HubSent { id: number; status: 'sent' | 'queued' | 'sending' | 'failed' | 'deleted'; message_ids: number[]; error?: string; poll_id?: string }
export interface HubSendOptions { reply_to?: number; idempotency_key?: string; wait?: number; format?: 'markdown' | 'plain'; buttons?: HubButton[][] }

/** `status` is the HTTP status; undefined when the hub could not be reached. */
export class HubRequestError extends MinionsError {
  constructor(code: ErrorCode, message: string, hint: string | undefined, readonly status?: number) { super(code, message, hint); }
}

export const HUB_DOWN_HINT = 'Check it with `telegram-hub status`.';

export class HubClient {
  private readonly url: string;
  constructor(private readonly o: { key: string; port: number; consumer?: { name: string; kind: 'durable'; edits: boolean }; fetch?: typeof fetch }) {
    this.url = `http://127.0.0.1:${o.port}/v1/`;
  }

  async request<T>(method: string, path: string, o: { json?: unknown; body?: Blob; signal?: AbortSignal; timeoutMs?: number; raw?: boolean } = {}): Promise<T> {
    let res: Response;
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 60_000);
    try {
      res = await (this.o.fetch ?? fetch)(this.url + path, {
        method, redirect: 'error', signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
        headers: { authorization: `Bearer ${this.o.key}`, ...(o.json === undefined ? {} : { 'content-type': 'application/json' }), ...(this.o.consumer ? { 'x-hub-consumer': JSON.stringify(this.o.consumer) } : {}) },
        ...(o.json !== undefined ? { body: JSON.stringify(o.json) } : o.body ? { body: o.body } : {}),
      });
      if (res.ok) return (o.raw ? Buffer.from(await res.arrayBuffer()) : await res.json()) as T;
    } catch (e) {
      if (o.signal?.aborted) throw e;
      throw new HubRequestError('NETWORK_RETRYABLE', 'The telegram-hub service cannot be reached.', HUB_DOWN_HINT);
    }
    const b = await res.json().catch(() => null) as { error?: { message?: string; hint?: string } } | null;
    const code: ErrorCode = res.status === 401 ? 'AUTH_REQUIRED' : res.status === 404 ? 'NOT_FOUND' : res.status === 409 ? 'CONFLICT' : 'PRECONDITION';
    throw new HubRequestError(code, `telegram-hub: ${b?.error?.message ?? `HTTP ${res.status}`}`, res.status === 401 ? 'Connect the project again with `minions auth telegram --hub`.' : b?.error?.hint, res.status);
  }

  send(text: string, o: HubSendOptions = {}): Promise<HubSent> { return this.request('POST', 'messages', { json: { ...o, text } }); }
  async sendFile(path: string, o: HubSendOptions & { kind: 'photo' | 'document' }): Promise<HubSent> {
    return this.request('POST', `files?options=${encodeURIComponent(JSON.stringify({ ...o, name: basename(path) }))}`, { body: await openAsBlob(path), timeoutMs: 180_000 });
  }
  poll(o: HubSendOptions & { question: string; options: string[]; multiple?: boolean }): Promise<HubSent> { return this.request('POST', 'polls', { json: o }); }
  closePoll(id: number): Promise<unknown> { return this.request('POST', `polls/${id}/close`, { json: {} }); }
  edit(id: number, o: { text: string; format?: 'markdown' | 'plain'; buttons?: HubButton[][] }): Promise<unknown> { return this.request('PATCH', `messages/${id}`, { json: o }); }
  get(id: number): Promise<HubSent> { return this.request('GET', `messages/${id}`); }
  project(): Promise<{ name: string; bot: string | null; paired: boolean }> { return this.request('GET', 'project', { timeoutMs: 5000 }); }
  setCommands(commands: { command: string; description: string }[]): Promise<unknown> { return this.request('PUT', 'commands', { json: { commands } }); }
  async events(wait: number, signal?: AbortSignal): Promise<HubEvent[]> { return (await this.request<{ events: HubEvent[] }>('GET', `events?wait=${wait}`, { signal, timeoutMs: (wait + 20) * 1000 })).events; }
  ack(ids: number[]): Promise<unknown> { return this.request('POST', 'events/ack', { json: { ids } }); }
  file(id: number): Promise<Buffer> { return this.request('GET', `files/${id}`, { raw: true, timeoutMs: 180_000 }); }
}

/** `minions telegram status` for a project on the hub: pairing is the hub's. Null when `tokenFile` holds no hub key. */
export async function hubAccess(tokenFile: string, f?: typeof fetch): Promise<TelegramAccessStatus | null> {
  const hub = parseHubCredential(await readFile(tokenFile, 'utf8').catch(() => ''));
  if (!hub) return null;
  const base = { policy: 'telegram-hub', groups: 0 };
  try {
    const p = await new HubClient({ ...hub, fetch: f }).project();
    return p.paired ? { ...base, state: 'ok', allowlisted: 1, detail: `telegram-hub${p.bot ? ` (bot @${p.bot})` : ''}, project ${p.name}; only the hub's paired owner reaches the coordinator` }
      : { ...base, state: 'unpaired', allowlisted: 0, detail: 'telegram-hub is not paired with an owner yet', hint: 'Run `telegram-hub setup`.' };
  } catch (e) {
    return { ...base, state: 'invalid', allowlisted: 0, detail: (e as Error).message, hint: (e as MinionsError).hint ?? HUB_DOWN_HINT };
  }
}

// ---------------------------------------------------------------- connecting a project (host only)

/** telegram-hub's own directory (TELEGRAM_HUB_DIR, default ~/.telegram-hub). Only the host reads it; the agents' sandbox denies it. */
export const hubDir = (env: NodeJS.ProcessEnv = process.env): string => env.TELEGRAM_HUB_DIR || join(homedir(), '.telegram-hub');

/**
 * Registers `path` with the hub of this machine (the same path returns the project it already is) and returns the
 * credential to store. Uses the hub's admin key, which stays here.
 *
 * With `team` (a coordinator's project), a project that was already at the path is refused unless its key is the one the
 * team stores (`botId`): it may be an app's, whose topic and key the team must not share. The refusal is a CONFLICT.
 */
export async function connectHubProject(o: { name: string; path: string; team?: { botId?: string }; env?: NodeJS.ProcessEnv; fetch?: typeof fetch }): Promise<{ credential: string; project: string; bot: string | null; paired: boolean }> {
  const dir = hubDir(o.env);
  const read = (f: string) => readFile(join(dir, f), 'utf8').then((t) => t.trim(), () => null);
  const admin = await read(join('keys', '_admin.key'));
  if (!admin) throw new MinionsError('PRECONDITION', `telegram-hub is not set up here (no admin key in ${dir}).`, 'Run `telegram-hub setup` first.');
  let port = HUB_DEFAULT_PORT;
  try { const p = (JSON.parse(await read('config.json') ?? '{}') as { port?: unknown }).port; if (typeof p === 'number') port = p; } catch { /* the hub reports a broken config itself */ }
  const keysBefore = await readdir(join(dir, 'keys'));
  const { name, created } = await new HubClient({ key: admin, port, fetch: o.fetch }).request<{ name: string; created?: boolean }>('POST', 'admin/projects', { json: { name: o.name, path: o.path }, timeoutMs: 10_000 });
  const keyFile = `${basename(name)}.key`;
  const key = await read(join('keys', keyFile));
  if (!key) throw new MinionsError('NOT_FOUND', `telegram-hub has no key file for the project ${name}.`, HUB_DOWN_HINT);
  const credential = port === HUB_DEFAULT_PORT ? key : `${key}:${port}`;
  const hub = parseHubCredential(credential);
  if (!hub) throw new MinionsError('INVALID_CONFIG', `The key file of ${name} does not hold a telegram-hub key.`, HUB_DOWN_HINT);
  // An answer without `created`: a project whose key was there before the request is not a new one. Its name does not tell,
  // since an app is often registered under its folder's name.
  const existed = created === undefined ? keysBefore.includes(keyFile) : !created;
  if (o.team && existed && checkTelegramCredential(credential).botId !== o.team.botId) {
    throw new MinionsError('CONFLICT', `telegram-hub already has the project "${name}" at ${o.path}, and its key is not this team's: another consumer, such as an app, may use it (minions cannot tell which). Its key was not stored.`,
      'Give the team a hub project of its own with a distinct name: `minions auth telegram --hub --hub-project <name>` in the repository.');
  }
  const p = await new HubClient({ ...hub, fetch: o.fetch }).project();
  return { credential, project: p.name, bot: p.bot, paired: p.paired };
}
