// The gateway's Telegram side when the project has a topic in the owner's group (docs/design/minions-server.md S2): the
// minions server owns the bot, and the gateway speaks the Bot API to the server's socket for this project, without a token.
import { request } from 'node:http';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { ChannelGroups, Fetch, TelegramAccessStatus } from '../../packages/telegram-channel/src/index.js';
import { MinionsError } from '../core/errors.js';
import { loadDefaults } from '../host/auth.js';
import { topicIdOf } from '../host/registry.js';
import { NOT_OWN_REPLY, socketFile } from '../host/topic-hub.js';
import type { GatewaySender } from '../runtime/gateway.js';

export interface ProjectTopic extends ChannelGroups {
  socket: string;
  /** The topic's id in the registry now: the server replaces it when it recreates a deleted topic. */
  currentThread: () => Promise<number | undefined>;
}

/** The project's topic, or null when it has a bot of its own. */
export async function projectTopic(projectId: string): Promise<ProjectTopic | null> {
  const threadId = await topicIdOf(projectId);
  if (threadId === undefined) return null;
  const { owner, group } = (await loadDefaults()).telegram ?? {};
  if (!owner || !group) throw new MinionsError('PRECONDITION', `The project has a Telegram topic, but \`minions defaults\` has no telegram.${owner ? 'group' : 'owner'}.`);
  return { socket: socketFile(projectId), chatId: Number(group), threadId, ownerId: Number(owner), currentThread: () => topicIdOf(projectId) };
}

/** `minions telegram status` for a project with a topic: there is no pairing. Null for a project with its own bot. */
export async function topicAccess(projectId: string): Promise<TelegramAccessStatus | null> {
  const base = { policy: 'topic', groups: 1 };
  try {
    const t = await projectTopic(projectId);
    return t && { ...base, state: 'ok', allowlisted: 1, detail: `topic ${t.threadId} of the owner's group, through the minions server; only telegram.owner reaches the coordinator` };
  } catch (e) { return { ...base, state: 'invalid', allowlisted: 0, detail: (e as Error).message }; }
}

/**
 * For a request's 'socket' event; use it on every request to the hub. `req.end(body)` queues an empty write behind the
 * body, which can go out only after the hub has read everything, answered and closed. Node's client has then dropped its
 * own error handler, so the failed write would be an uncaught `write EPIPE`. The answer is in by then; an error during
 * the request still reaches the request's own handler. Once per socket: the agent uses sockets again.
 */
export const ignoreLateError = (socket: Socket): void => { socket.off('error', ignore).on('error', ignore); };
const ignore = () => undefined;

/** A fetch whose requests go to the Unix socket `socketPath`, whatever host the URL names. */
export const socketFetch = (socketPath: string): Fetch => async (url, init) => {
  const r = new Request(url, init);
  const body = Buffer.from(await r.arrayBuffer());
  return new Promise<Response>((resolve, reject) => {
    request({ socketPath, path: new URL(r.url).pathname, method: r.method, headers: Object.fromEntries(r.headers), signal: r.signal },
      (res) => resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode })))
      .on('socket', ignoreLateError).on('error', reject).end(body);
  });
};

/** The server knows only the project's latest messages: a reply to one it has forgotten is sent without the reply. */
export function topicSender(s: Required<GatewaySender>): GatewaySender {
  const plain = <O extends { replyTo?: number | null }, R>(send: (o: O) => Promise<R>) => (o: O) => send(o).catch((e: Error) => {
    if (!o.replyTo || !e.message.includes(NOT_OWN_REPLY)) throw e;
    return send({ ...o, replyTo: null });
  });
  return { send: plain((o) => s.send(o)), sendChunks: plain((o) => s.sendChunks(o)), sendPoll: plain((o) => s.sendPoll(o)), sendFile: plain((o) => s.sendFile(o)), stopPoll: (id) => s.stopPoll(id) };
}
