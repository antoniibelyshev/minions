// The Telegram gateway (docs/design/autonomy.md Decision 7): with coordinator sessions on and the minions channel server,
// no router model holds the chat. A deterministic process, the wrapper's child in place of the router claude, polls the
// bot, routes each owner message by the routing rules (src/runtime/router.ts), and sends due outbox items itself.
//
// - Inbound: a reply goes to the session of the message it replies to, a poll vote to the asking session, a named task
//   to its task session. A new top-level message opens a fresh thread session, which reads the sessions index first and
//   hands the message over (`coordinator handover`) when it continues an open session. An ambiguous message opens a
//   thread session too, told the candidates.
// - Outbound: each due item goes out as a reply in its session's thread (a question with options as a poll), then is
//   acked and recorded in tg_messages, so the owner's reply routes back. A failed send stops the round (retry backoff).
//   Every question with 2+ options (structured, or `1. ...` lines in its text) is a native poll.
// - The sessions index (<state>/sessions/index.md): every open session and those closed in the last day, with its topic
//   (`coordinator topic`), last activity and first owner message. Rewritten when it changes; `/sessions` in the chat
//   shows it.
// - `/budget` (Decisions 13 and 15): shows and changes the owner's USD and token caps, handled here and never routed to a coordinator, so a
//   coordinator cannot raise its own caps. Changes go to the control overlay as the owner's (journaled, live).
// - `/update` (Decision 31): the paired owner's word starts the detached updater of the host (src/host/update-launch.ts).
//   Only this path starts it: nothing an agent can write (request, file, outbox item) does.
// - Goal polls (Decision 20): an owner's vote on a runtime goal poll (`goal:<proposalId>`) is recorded in poll_votes
//   and applied by adoptGoal, with an ack in the thread; the vote is still forwarded to the session. Sent polls of
//   closed goal proposals are stopped.
// - `/observe <text>` (docs/design/multi-project.md part 5): builds the evidence bundle (src/runtime/observation.ts) and
//   stores it as an `observation` change request, acked in the thread; no model, never routed to a coordinator. A bare
//   `/observe` files a project observation (the whole project as it is now); `/observe --task <id>` alone, the task's.
// - `/dashboard [N]`: the narrow `minions status --dashboard` (src/runtime/dashboard.ts) in a fenced block; read-only.
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { MinionsConfig } from '../config/schema.js';
import { MinionsError } from '../core/errors.js';
import { atomicWrite } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { maskValues } from '../core/redact.js';
import { BotApi, MESSAGE_MAX_CHARS, UPLOAD_TIMEOUT_MS, oneLine, type BotMenuCommand } from '../../packages/telegram-channel/src/index.js';
import { parseAccess, type ChannelNotification } from '../../packages/telegram-channel/src/index.js';
import { channelBotErrors, ChannelServer, coordinatorEligible, fileLog, LAUNCH_ENV, readChannelToken, type ChannelProc, type ReadLaunch } from '../../packages/telegram-channel/src/index.js';
import { minionsChannelConfig } from '../telegram/channel-config.js';
import { HubClient, parseHubCredential, type HubCredential } from '../telegram/hub-client.js';
import { HUB_CONSUMER, HUB_OWNER, HubTransport } from '../telegram/hub-gateway.js';
import { socketFetch, topicSender, type ProjectTopic } from '../telegram/topic.js';
import type { Task } from '../backlog/types.js';
import { collectDashboard, DASHBOARD_RECENT, renderDashboard } from './dashboard.js';
import type { RuntimeDb, SessionRow } from './db.js';
import { billingOf, parseTokens, sessionSpend, shortTokens, spendCaps, type Billing } from './spend.js';
import { controlApply, controlSet, withControl } from './control.js';
import { choiceOfVote } from './goal-blocks.js';
import { adoptAck, adoptGoal, goalQuestionOf, markPollStopped, pollsToStop, proposalOfKey, recordPollVote } from './goal-intake.js';
import type { ComputeChoice } from './goals.js';
import { parseObserveCommand, recordObservation, repliedOutbox } from './observation.js';
import { ack, enqueue, fail, noteError, pending } from './outbox.js';
import { checkOutboxFile, fileRoots, type FileRoots } from './outbox-files.js';
import { runtimePaths } from './paths.js';
import { questionPoll } from './polls.js';
import { knownSecretValues } from './secrets.js';
import { recordSent, resolveRoute, sendToSession, threadKeyOf, threadReplyTarget, type RouteRule } from './router.js';
import { enqueueInbox, getSession, openSession, OWNER_INBOX_SOURCE } from './session-store.js';
import { parseSessionKey, sessionConfigDir, threadSettings } from './sessions.js';
import { closeSession } from './task-sessions.js';

export interface GatewaySender {
  /**
   * Sends a text (split into several threaded messages when long); the last message id. `key` names one attempt of one
   * item: a sender that recognises a repeat (telegram-hub, after a crash) sends it once.
   */
  send(o: { text: string; replyTo?: number | null; key?: string }): Promise<number>;
  /** Like send, but every message id of the text in order (a long text is several messages); without it only the last is recorded. */
  sendChunks?(o: { text: string; replyTo?: number | null; key?: string }): Promise<number[]>;
  sendPoll(o: { question: string; options: string[]; multiple?: boolean; replyTo?: number | null; key?: string }): Promise<{ messageId: number; pollId: string }>;
  /** Stops a poll the bot sent (no more votes); without it closed goal polls stay open in the chat. */
  stopPoll?(messageId: number): Promise<void>;
  /** Uploads a checked local file as a photo or a document; its message id. Without it an item's files are reported as not sent. */
  sendFile?(o: { path: string; photo: boolean; replyTo?: number | null }): Promise<number>;
}

export interface GatewayDeps {
  db: RuntimeDb;
  state: string;
  config: () => Promise<MinionsConfig>;
  /** The backlog's task ids (a mention of an unknown id is no session); null when unreadable. */
  knownTasks: () => Promise<string[] | null>;
  sender: GatewaySender;
  /** Where an item's files may live (default: from the runtime paths); every file is checked again at send time. */
  fileRoots?: FileRoots;
  log: (line: string) => void;
  now?: () => Date;
  /** The config below the control overlay (`/budget` writes the overlay); without it `/budget` changes are refused. */
  controlBase?: () => Promise<MinionsConfig>;
  /** Whether a Telegram user id is the paired owner (access.json allowFrom); without it `/budget` changes are refused. */
  isOwner?: (userId: string | undefined) => Promise<boolean>;
  billing?: Billing;
  /** `/update`: starts the host's updater, or says what a running one does; the one-line reply. Omitted: unavailable. */
  startUpdate?: () => Promise<string>;
  /** Applies the owner's answer to a compute poll (`compute:<goal>:<fingerprint>`, Decision 18.2) before it is forwarded. */
  computeAnswer?: (key: string, choice: ComputeChoice) => Promise<void>;
  /** One backlog task with its notes (`/observe`'s bundle); null when unknown or unreadable. */
  task?: (id: string) => Promise<Task | null>;
  /** The backlog's tasks (`/dashboard`, and a bare `/observe`'s project bundle: tasks needing attention, the queue); null when unreadable. */
  tasks?: () => Promise<Task[] | null>;
  /** Every known secret value (secrets.ts knownSecretValues): outbound text is masked by value. Omitted: no value masking. */
  secretValues?: () => Promise<readonly string[]>;
}

const num = (v: string | undefined): number | null => {
  const n = Number(v);
  return v !== undefined && Number.isSafeInteger(n) && n > 0 ? n : null;
};

export type InboundResult = { key: string; rule: RouteRule | 'ambiguous-thread' } | { command: 'sessions' | 'budget' | 'observe' | 'dashboard' | 'update' };

/** Routes one owner message (a channel notification) to its session's inbox. */
export async function routeInbound(d: GatewayDeps, n: ChannelNotification): Promise<InboundResult> {
  const now = d.now?.() ?? new Date();
  const text = n.content;
  if (/^\/sessions(?:@\w+)?\s*$/i.test(text.trim())) {
    await d.sender.send({ text: formatSessionsIndex(sessionsIndex(d.db, now)), replyTo: num(n.meta.message_id) });
    return { command: 'sessions' };
  }
  // A poll vote's text is an option the coordinator wrote: never a command.
  const budget = n.meta.poll_id ? null : parseBudgetCommand(text);
  if (budget) {
    await d.sender.send({ text: await budgetReply(d, budget, n.meta.user_id, now), replyTo: num(n.meta.message_id) });
    return { command: 'budget' };
  }
  const observe = n.meta.poll_id ? null : parseObserveCommand(text);
  if (observe) {
    await d.sender.send({ text: await observeReply(d, observe, n, now), replyTo: num(n.meta.message_id) });
    return { command: 'observe' };
  }
  const dashboard = n.meta.poll_id ? null : parseDashboardCommand(text);
  if (dashboard) {
    await d.sender.send({ text: await dashboardReply(d, dashboard.recent, now), replyTo: num(n.meta.message_id) });
    return { command: 'dashboard' };
  }
  const update = n.meta.poll_id ? null : /^\/update(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (update) {
    await d.sender.send({ text: await updateReply(d, update[1] ?? '', n.meta.user_id), replyTo: num(n.meta.message_id) });
    return { command: 'update' };
  }
  const cfg = await d.config();
  // A poll vote: its message id is the poll's, which belongs to the asking session; it starts no thread.
  const vote = !!n.meta.poll_id;
  const messageId = vote ? null : num(n.meta.message_id);
  const replyTo = num(n.meta.reply_to_message_id);
  const route = resolveRoute(d.db, { text, messageId, replyToMessageId: replyTo, threads: threadSettings(cfg).enabled }, { knownTasks: await d.knownTasks().catch(() => null), now });
  let key = route.target;
  let body = route.text;
  let rule: RouteRule | 'ambiguous-thread' = route.rule;
  if (!key) {
    key = messageId ? threadKeyOf(d.db, messageId) : 'general';
    rule = 'ambiguous-thread';
    const list = route.candidates.filter((c) => c.key !== 'general').map((c) => `${c.key} (${c.why})`).join('; ');
    body = `(minions: ${route.why}.${list ? ` It may continue: ${list}. If so, hand it over: \`minions coordinator handover <key> --json\`.` : ''})\n${body}`;
  }
  // A goal poll's vote: recorded (owner only) and applied here; never a free-text reply.
  if (vote && replyTo) await applyGoalVote(d, n, replyTo, now);
  const answers = route.question ?? (vote && replyTo ? questionOf(d.db, replyTo) : null);
  // A compute poll's answer is applied here, without a model turn; the session still gets the vote for its context.
  const choice = answers?.startsWith('compute:') && d.computeAnswer ? choiceOfVote(text, vote ? n.meta.option_ids ?? '' : undefined) : null;
  if (choice) {
    try { await d.computeAnswer!(answers!, choice); } catch (e) { d.log(`minions gateway: applying ${choice} to ${answers} failed: ${(e as Error).message}`); }
  }
  const reply = n.meta.reply_to_text ? { text: n.meta.reply_to_text, quote: n.meta.quote === 'partial' ? 'partial' as const : 'full' as const } : null;
  sendToSession(d.db, cfg, { key, text: body, state: d.state, messageId, reply, answers, meta: { via: 'gateway' }, now });
  return { key, rule };
}

/** `/update`: the paired owner only, no arguments. Never throws: a retried message must not start it again. */
async function updateReply(d: GatewayDeps, args: string, userId: string | undefined): Promise<string> {
  if (!d.isOwner || !(await d.isOwner(userId).catch(() => false))) return 'Only the paired owner updates minions.';
  if (args.trim()) return 'Nothing started. /update takes no arguments: it updates minions and every project on this machine.';
  if (!d.startUpdate) return 'Updating is unavailable here. Run `minions upgrade` outside a repository on the host.';
  try { return await d.startUpdate(); } catch (e) { return `The update did not start: ${shortReason(e)}`; }
}

/**
 * An owner's vote on a goal poll (Decision 20): only a sender passing isOwner gets a poll_votes row, and adoptGoal
 * applies only that row; the outcome is acked in the proposal's thread. Never fails the routing.
 */
async function applyGoalVote(d: GatewayDeps, n: ChannelNotification, pollMessage: number, now: Date): Promise<void> {
  const key = goalQuestionOf(d.db, pollMessage);
  const proposalId = proposalOfKey(key);
  if (!proposalId) return;
  const userId = n.meta.user_id;
  if (!userId || !d.isOwner || !(await d.isOwner(userId).catch(() => false))) {
    d.log(`minions gateway: a vote on ${key} from a non-owner (${userId ?? 'unknown'}) was ignored`);
    return;
  }
  try {
    const optionIds = (n.meta.option_ids ?? '').split(',').filter((x) => /^\d+$/.test(x)).map(Number);
    const voteId = recordPollVote(d.db, { pollId: n.meta.poll_id ?? '', messageId: pollMessage, userId, optionIds, at: now.toISOString() });
    const r = await adoptGoal({ db: d.db, state: d.state, now }, voteId, proposalId);
    d.log(`minions gateway: vote ${voteId} on ${key}: ${r.outcome}${r.goal ? ` (${r.goal.id})` : ''}`);
    const text = adoptAck(r);
    if (text && r.outcome !== 'unchanged') enqueue(d.db, { key: `goal-ack:${proposalId}:${voteId}`, kind: 'goal-ack', text, session: r.session }, () => now);
  } catch (e) { d.log(`minions gateway: applying the vote on ${key} failed: ${(e as Error).message}`); }
}

/** Shown only for a --task value that is not a task id. */
export const OBSERVE_USAGE = 'Usage: /observe [--task task-N] [what you saw] (--task takes a task id such as task-12; a bare /observe files the whole project).';

/** `/observe`: builds the evidence bundle (bare: the whole project), stores an observation request and returns the ack. */
async function observeReply(d: GatewayDeps, c: { text: string; task: string | null; badTask?: true }, n: ChannelNotification, now: Date): Promise<string> {
  if (c.badTask) return OBSERVE_USAGE;
  const replied = repliedOutbox(d.db, num(n.meta.reply_to_message_id));
  const reply = n.meta.reply_to_text ? { text: n.meta.reply_to_text, kind: replied?.kind ?? null } : null;
  const { request: r, project, taskId } = await recordObservation({
    db: d.db, state: d.state, config: await d.config(), now, text: c.text, task: c.task, replied, reply, tasks: d.tasks, getTask: d.task,
  });
  d.log(`minions gateway: ${project ? 'project ' : ''}observation ${r.id}${taskId ? ` on ${taskId}` : ''} queued`);
  if (project) return `Project observation queued as ${r.id}; the host files it into the intake project.`;
  return `Observation queued as ${r.id}${taskId ? ` (${taskId})` : ''}; the host files it into the intake project.`;
}

/** The open question a sent message (a poll) carried, if any. */
function questionOf(db: RuntimeDb, messageId: number): string | null {
  return db.get<{ outbox_key: string }>("SELECT t.outbox_key FROM tg_messages t JOIN outbox o ON o.dedup_key = t.outbox_key WHERE t.message_id = ? AND t.chat_id IS ? AND o.kind = 'question' AND o.answered_at IS NULL", messageId, db.telegramChat())?.outbox_key ?? null;
}

/** The message ids of one sent text, in order (several when the sender split it). */
async function sendText(sender: GatewaySender, o: { text: string; replyTo: number | null; key?: string }): Promise<number[]> {
  return sender.sendChunks ? sender.sendChunks(o) : [await sender.send(o)];
}

/** A failure reason of one line, short (the path and the token never in it: the caller names the file). */
const shortReason = (e: unknown) => oneLine(redact(String((e as Error)?.message ?? e)).replace(/^Cannot send "[^"]*": /, '').replace(/\.$/, ''), 120);

/**
 * Sends an item's files after its text (already acked), each as a reply to `replyTo`: checked again first (it may have
 * changed since the enqueue), a photo or a document. Never throws: a file that is not sent is a line
 * `(file not sent: <name>: <reason>)` in one follow-up message, kept in the item's last_error and logged, so a retry
 * can never send the text twice.
 */
async function sendFiles(d: GatewayDeps, key: string, files: string[], replyTo: number, now: Date): Promise<void> {
  const roots = d.fileRoots ?? fileRoots(runtimePaths());
  const lost: string[] = [];
  for (const file of files) {
    try {
      if (!d.sender.sendFile) throw new Error('this channel cannot send files');
      const f = await checkOutboxFile(file, roots);
      const id = await d.sender.sendFile({ path: f.path, photo: f.photo, replyTo });
      recordSent(d.db, { messageId: id, keys: [key], now });
    } catch (e) {
      lost.push(`(file not sent: ${basename(file)}: ${shortReason(e)})`);
    }
  }
  if (!lost.length) return;
  const text = lost.join('\n');
  try { noteError(d.db, key, text); } catch { /* the item is delivered; the log keeps the error */ }
  d.log(`minions gateway: ${key}: ${lost.join(' ')}`);
  try {
    for (const id of await sendText(d.sender, { text, replyTo })) recordSent(d.db, { messageId: id, keys: [key], now });
  } catch (e) {
    d.log(`minions gateway: reporting the files of ${key} not sent failed: ${shortReason(e)}`);
  }
}

/** The sender with every text, poll question and option masked by value (core/redact.ts maskValues) before it goes out. */
function maskingSender(s: GatewaySender, values: readonly string[]): GatewaySender {
  const m = (t: string) => maskValues(t, values).text;
  return {
    send: (o) => s.send({ ...o, text: m(o.text) }),
    ...(s.sendChunks ? { sendChunks: (o: { text: string; replyTo?: number | null; key?: string }) => s.sendChunks!({ ...o, text: m(o.text) }) } : {}),
    sendPoll: (o) => s.sendPoll({ ...o, question: m(o.question), options: o.options.map(m) }),
    ...(s.stopPoll ? { stopPoll: (id: number) => s.stopPoll!(id) } : {}),
    ...(s.sendFile ? { sendFile: (o: { path: string; photo: boolean; replyTo?: number | null }) => s.sendFile!(o) } : {}),
  };
}

/** Sends every due outbox item; a failed send stops the round. */
export async function deliverDue(deps: GatewayDeps): Promise<{ sent: string[]; failed: string | null }> {
  const values = deps.secretValues ? await deps.secretValues().catch(() => [] as string[]) : [];
  const d: GatewayDeps = values.length ? { ...deps, sender: maskingSender(deps.sender, values) } : deps;
  const now = d.now?.() ?? new Date();
  const clock = () => now;
  if (d.sender.stopPoll) {
    for (const p of (() => { try { return pollsToStop(d.db, d.state); } catch { return []; } })()) {
      await d.sender.stopPoll(p.messageId).catch((e: unknown) => d.log(`minions gateway: stopping the poll of ${p.key} failed: ${(e as Error).message}`));
      markPollStopped(d.db, p.key, now.toISOString());
    }
  }
  const sent: string[] = [];
  for (const item of pending(d.db, {}, clock)) {
    const replyTo = threadReplyTarget(d.db, item.session);
    const key = `${item.key}#${item.attempts}`;
    try {
      const poll = item.kind === 'question' || item.options?.length ? questionPoll(item) : null;
      const ids = poll
        ? [(await d.sender.sendPoll({ ...poll, replyTo, key })).messageId]
        : await sendText(d.sender, { text: item.text, replyTo, key });
      ack(d.db, item.key, 'telegram', clock);
      for (const id of ids) recordSent(d.db, { messageId: id, keys: [item.key], now });
      sent.push(item.key);
      if (item.files?.length) await sendFiles(d, item.key, item.files, ids.at(-1)!, now);
    } catch (e) {
      const msg = (e as Error).message;
      fail(d.db, item.key, msg, clock);
      d.log(`minions gateway: sending ${item.key} failed: ${msg}`);
      return { sent, failed: item.key };
    }
  }
  return { sent, failed: null };
}

// ---------------------------------------------------------------- /budget

export type BudgetCommand =
  | { kind: 'show' }
  | { kind: 'set'; key: 'dailyUsd' | 'taskUsd'; usd: number | null }
  | { kind: 'set-tokens'; key: 'dailyTokens' | 'taskTokens'; tokens: number }
  | { kind: 'off'; which: 'day' | 'task' }
  | { kind: 'usage'; why: string };

/** The gateway's own commands (never routed to a coordinator). */
export const GATEWAY_COMMANDS: BotMenuCommand[] = [
  { command: 'sessions', description: 'open threads and their spend' },
  { command: 'budget', description: 'spend vs caps; /budget day|task <amount|off> (on a subscription the amount needs a token unit: k/M/B or "tokens")' },
  { command: 'observe', description: 'file what you saw with the evidence (bare: the whole project) into the intake project' },
  { command: 'dashboard', description: 'tasks in flight and the last finished ones, tokens and time per stage; /dashboard <n> finished tasks' },
  { command: 'update', description: 'update minions: pull, build and upgrade every project on this machine' },
];

export const BUDGET_USAGE = 'Usage: /budget (show), /budget day <usd|tokens|off>, /budget task <usd|tokens|off> (tokens: 20M, 500k or 4000000 tokens; off clears both caps). On a subscription the amount needs a token unit (k/M/B or "tokens"); USD caps are enforced with API-key billing only.';

/**
 * `/budget [day|task <amount|off>]`; null when the message is not a /budget command. An amount with a k/M/B suffix or
 * the word "tokens" is a token cap (`budgets.dailyTokens` / `taskTokens`); a plain or $ amount is USD (refused by
 * budgetReply on a subscription, where USD caps are not enforced); off clears both.
 */
export function parseBudgetCommand(text: string): BudgetCommand | null {
  const m = /^\/budget(?:@\w+)?(?:\s+(.*))?$/is.exec(text.trim());
  if (!m) return null;
  const args = (m[1] ?? '').trim().split(/\s+/).filter(Boolean);
  if (!args.length) return { kind: 'show' };
  const which = args[0]!.toLowerCase();
  const cap = which === 'day' || which === 'daily' ? 'day' : which === 'task' ? 'task' : null;
  if (!cap) return { kind: 'usage', why: `unknown cap "${args[0]!.slice(0, 20)}"` };
  const amount = args.slice(1).join(' ').toLowerCase();
  if (args.length < 2 || args.length > 3) return { kind: 'usage', why: `give one amount for the ${which} cap` };
  if (args.length === 2 && (amount === 'off' || amount === 'none')) return { kind: 'off', which: cap };
  if (/\btokens?$|^\d+(?:[.,]\d+)?\s*(k|m|b)$/.test(amount)) {
    let tokens: number;
    try { tokens = parseTokens(amount); } catch { tokens = 0; }
    if (!(tokens > 0)) return { kind: 'usage', why: `"${args.slice(1).join(' ').slice(0, 30)}" is not a positive token amount` };
    return { kind: 'set-tokens', key: cap === 'day' ? 'dailyTokens' : 'taskTokens', tokens };
  }
  const v = args[1]!.toLowerCase();
  const usd = Number(v.replace(/^\$/, ''));
  if (args.length !== 2 || !/^\$?\d+(\.\d+)?$/.test(v) || !(usd > 0)) return { kind: 'usage', why: `"${args.slice(1).join(' ').slice(0, 30)}" is not a positive USD or token amount` };
  return { kind: 'set', key: cap === 'day' ? 'dailyUsd' : 'taskUsd', usd: Math.round(usd * 100) / 100 };
}

const capText = (usd: number | null) => (usd === null ? 'off' : `$${usd}`);
const tokCapText = (n: number | null) => (n === null ? 'off' : `${shortTokens(n)} tokens`);

/** Runs a /budget command and returns the reply. Changes need the paired owner and the control base. */
export async function budgetReply(d: GatewayDeps, c: BudgetCommand, userId: string | undefined, now: Date): Promise<string> {
  if (c.kind === 'usage') return `${c.why}. ${BUDGET_USAGE}`;
  if (c.kind === 'set' && c.usd !== null && (d.billing ?? billingOf()) !== 'api-key') {
    // A small number was meant in millions; a large one (4000000) as plain tokens.
    const meant = c.usd < 10_000 ? `${c.usd}M` : `${c.usd} tokens`;
    return `Nothing changed. Did you mean /budget ${c.key === 'dailyUsd' ? 'day' : 'task'} ${meant}${c.usd < 10_000 ? ' (tokens)' : ''}? USD caps are not enforced on a subscription. ${BUDGET_USAGE}`;
  }
  if (!d.controlBase) return 'Budget caps are unavailable here (no runtime config).';
  const base = await d.controlBase();
  if (c.kind === 'set' || c.kind === 'set-tokens' || c.kind === 'off') {
    if (!d.isOwner || !(await d.isOwner(userId))) return 'Only the paired owner changes the budget.';
    const which = c.kind === 'off' ? c.which : c.key.startsWith('daily') ? 'day' : 'task';
    const label = which === 'day' ? 'Daily' : 'Per-task';
    const deps = { state: d.state, base, actor: 'owner (telegram)', owner: true, now: () => now };
    let r: Awaited<ReturnType<typeof controlSet>>;
    let what: string;
    if (c.kind === 'off') {
      what = 'off';
      const keys = which === 'day' ? { dailyUsd: null, dailyTokens: null } : { taskUsd: null, taskTokens: null };
      r = await controlApply(deps, { budgets: keys }, `owner: /budget ${which} off (Telegram)`);
      d.db.addEvent('budget-cap', null, { keys: Object.keys(keys).map((k) => `budgets.${k}`), off: true, revision: r.revision, via: 'telegram' }, now.toISOString());
    } else {
      const value = c.kind === 'set' ? c.usd : c.tokens;
      what = c.kind === 'set' ? capText(c.usd) : tokCapText(c.tokens);
      r = await controlSet(deps, `budgets.${c.key}`, value, `owner: /budget ${which} ${what} (Telegram)`);
      d.db.addEvent('budget-cap', null, { key: `budgets.${c.key}`, ...(c.kind === 'set' ? { usd: c.usd } : { tokens: c.tokens }), revision: r.revision, via: 'telegram' }, now.toISOString());
    }
    const head = `${label} ${c.kind === 'off' ? 'caps' : c.kind === 'set' ? 'cap' : 'token cap'} ${r.keys.length ? 'set to' : 'already'} ${what}${r.keys.length ? ` (control revision ${r.revision}; applies to the next claim)` : ''}.`;
    return `${head}\n${budgetSummary(d, withControl(base, d.state), now)}`;
  }
  return budgetSummary(d, withControl(base, d.state), now);
}

function budgetSummary(d: GatewayDeps, cfg: MinionsConfig, now: Date): string {
  const c = spendCaps({ db: d.db, config: cfg, billing: d.billing ?? billingOf(), now });
  const tokenCaps = c.day.capTokens !== null || c.task.capTokens !== null;
  const dayCaps = tokenCaps ? `daily caps ${tokCapText(c.day.capTokens)}, ${capText(c.day.capUsd)}` : `daily cap ${capText(c.day.capUsd)}`;
  const day = `Today (${c.timezone}): ~$${c.day.usedUsd.toFixed(2)} est. (${kTok(c.day.tokens)} tok) of ${dayCaps}${c.day.exhausted ? ': reached, new starts refused' : ''}.`;
  const task = `Per-task ${tokenCaps ? `caps: ${tokCapText(c.task.capTokens)}, ` : 'cap: '}${capText(c.task.capUsd)}${c.task.atCap.length ? ` (reached: ${c.task.atCap.join(', ')})` : ''}.`;
  const note = c.enforced ? null
    : tokenCaps ? 'Token caps are enforced; USD caps are not on a Claude subscription (no USD figure; the estimate is the API-rate equivalent).'
      : 'Not enforced: this runtime uses a Claude subscription (no USD figure; the estimate is the API-rate equivalent). Set token caps instead, e.g. /budget day 20M.';
  return [day, task, ...(note ? [note] : [])].join('\n');
}

// ---------------------------------------------------------------- /dashboard

const DASHBOARD_WIDTH = 40;
const DASHBOARD_RECENT_MAX = 20;
export const DASHBOARD_USAGE = `Usage: /dashboard [n] (n: finished tasks shown, default ${DASHBOARD_RECENT}, at most ${DASHBOARD_RECENT_MAX}).`;

/** `/dashboard [N]`; null when the message is not a /dashboard command, `recent` null when N is not a whole number. */
export function parseDashboardCommand(text: string): { recent: number | null } | null {
  const m = /^\/dashboard(?:@\w+)?(?:\s+(.*))?$/is.exec(text.trim());
  if (!m) return null;
  if (!m[1]) return { recent: DASHBOARD_RECENT };
  return { recent: /^\d+$/.test(m[1]) ? Math.min(Number(m[1]), DASHBOARD_RECENT_MAX) : null };
}

/**
 * The narrow dashboard as one fenced block. Finished tasks are dropped, oldest first, until it fits one message; tasks
 * in flight never are, so if those alone are too long the sender splits the block into several messages.
 */
async function dashboardReply(d: GatewayDeps, recent: number | null, now: Date): Promise<string> {
  if (recent === null) return DASHBOARD_USAGE;
  const backlog = await d.tasks?.();
  if (!backlog) return 'The dashboard is unavailable: the backlog cannot be read.';
  const values = d.secretValues ? await d.secretValues().catch(() => [] as string[]) : [];
  const mask = (t: string) => maskValues(t, values).text;
  // Titles are masked before the renderer cuts them: a cut secret value would no longer match.
  const tasks = backlog.map((t) => ({ id: t.id, title: mask(t.title), status: t.status }));
  let found: number | null = null;
  for (let keep = recent; ; keep--) {
    // Collected again for each size, so the totals always match the tasks shown.
    const model = collectDashboard({ db: d.db, tasks, now, recent: keep });
    found ??= model.recent.length;
    const dropped = found - model.recent.length;
    const body = mask(renderDashboard(model, { width: DASHBOARD_WIDTH, now })).replace(/`/g, "'");
    const text = ['```', body, ...(dropped ? [`(cut: ${dropped} recent tasks not shown)`] : []), '```'].join('\n');
    // Measured with & < > escaped, as the sender's HTML carries them.
    if (keep === 0 || text.replace(/[&<>]/g, '&amp;').length <= MESSAGE_MAX_CHARS) return text;
  }
}

// ---------------------------------------------------------------- sessions index

export interface SessionIndexEntry {
  key: string; kind: SessionRow['kind']; status: SessionRow['status']; taskId: string | null;
  topic: string | null; openedAt: string; lastActivity: string; firstMessage: string | null;
  /** The session's own measured tokens, and its task's workers for a task session (USD only with API billing). */
  spend: { tokens: number; usd?: number; workerTokens: number; workerUsd?: number };
}

const TOPIC_META = 'session_topic:';
export const MAX_TOPIC = 200;
/** How long a closed session stays in the index (a reply reopens it). */
export const INDEX_CLOSED_HOURS = 24;

export function sessionsIndex(db: RuntimeDb, now: Date = new Date(), billing: Billing = billingOf()): SessionIndexEntry[] {
  const spent = sessionSpend(db, billing);
  const since = new Date(now.getTime() - INDEX_CLOSED_HOURS * 3600_000).toISOString();
  const rows = db.all<SessionRow>("SELECT * FROM sessions WHERE status = 'open' OR closed_at >= ? ORDER BY status = 'open' DESC, opened_at DESC", since);
  return rows.map((r) => {
    const last = db.get<{ at: string | null }>('SELECT MAX(at) AS at FROM (SELECT MAX(created_at) AS at FROM session_inbox WHERE session_key = ? UNION ALL SELECT MAX(created_at) FROM outbox WHERE session = ?)', r.key, r.key)?.at;
    const first = db.get<{ text: string }>('SELECT text FROM session_inbox WHERE session_key = ? AND source = ? ORDER BY id LIMIT 1', r.key, OWNER_INBOX_SOURCE)?.text ?? null;
    return {
      key: r.key, kind: r.kind, status: r.status, taskId: parseSessionKey(r.key).taskId,
      topic: db.getMeta(`${TOPIC_META}${r.key}`) ?? null, openedAt: r.opened_at, lastActivity: [last, r.last_wake_at, r.opened_at].filter(Boolean).sort().at(-1)!,
      firstMessage: first ? first.replace(/\s+/g, ' ').trim().slice(0, 160) : null,
      spend: spendOf(spent.get(r.key)),
    };
  });
}

const spendOf = (s: ReturnType<typeof sessionSpend> extends Map<string, infer V> ? V | undefined : never): SessionIndexEntry['spend'] => ({
  tokens: s?.own.tokens ?? 0, ...(s?.own.estimatedUsd !== undefined ? { usd: s.own.estimatedUsd } : {}),
  workerTokens: s?.workers.tokens ?? 0, ...(s?.workers.estimatedUsd !== undefined ? { workerUsd: s.workers.estimatedUsd } : {}),
});

const kTok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const cost = (tokens: number, usd?: number) => `${kTok(tokens)} tok${usd !== undefined ? ` ~$${usd.toFixed(2)}` : ''}`;

export function formatSessionsIndex(entries: readonly SessionIndexEntry[]): string {
  if (!entries.length) return 'No coordinator sessions.';
  const line = (e: SessionIndexEntry) => `- ${e.key} [${e.status}] ${e.topic ?? (e.firstMessage ? `"${e.firstMessage}"` : '(no topic yet)')} · ${cost(e.spend.tokens, e.spend.usd)}`
    + `${e.spend.workerTokens ? ` + workers ${cost(e.spend.workerTokens, e.spend.workerUsd)}` : ''} · last ${e.lastActivity.slice(0, 16).replace('T', ' ')}`;
  const tokens = entries.reduce((a, e) => a + e.spend.tokens + e.spend.workerTokens, 0);
  const usd = entries.every((e) => e.spend.usd !== undefined) ? entries.reduce((a, e) => a + (e.spend.usd ?? 0) + (e.spend.workerUsd ?? 0), 0) : undefined;
  return ['# Coordinator sessions', '', ...entries.map(line), '', `Total: ${cost(tokens, usd)} (estimate; the Console usage page is authoritative)`].join('\n');
}

/** Rewrites <state>/sessions/index.md when it changed; returns its path. */
export async function writeSessionsIndex(db: RuntimeDb, state: string, now: Date = new Date()): Promise<string> {
  const dir = join(state, 'sessions');
  const file = join(dir, 'index.md');
  const text = formatSessionsIndex(sessionsIndex(db, now)) + '\n';
  const cur = await readFile(file, 'utf8').catch(() => null);
  if (cur !== text) { await mkdir(dir, { recursive: true }); await atomicWrite(file, text); }
  return file;
}

/** `coordinator topic`: the one line the index shows for a session. */
export function setSessionTopic(db: RuntimeDb, key: string, topic: string): string {
  const k = parseSessionKey(key).key;
  const t = topic.replace(/\s+/g, ' ').trim().slice(0, MAX_TOPIC);
  if (!t) throw new MinionsError('PRECONDITION', 'The topic is empty.');
  if (!getSession(db, k)) throw new MinionsError('NOT_FOUND', `No session ${k}.`);
  db.setMeta(`${TOPIC_META}${k}`, t);
  return t;
}

/**
 * `coordinator handover <to>`: a thread session found that its messages continue another session. Its owner messages go
 * to `to` (reopened when closed), the thread's Telegram messages and pending items move to `to`, and `from` closes.
 */
export function handoverSession(db: RuntimeDb, cfg: Pick<MinionsConfig, 'coordinator' | 'execution' | 'models'>, o: { from: string; to: string; state: string; now?: Date }): { from: string; to: string; messages: number } {
  const from = parseSessionKey(o.from);
  const to = parseSessionKey(o.to);
  if (from.kind !== 'thread') throw new MinionsError('PRECONDITION', `Only a thread session hands over (this is ${from.key}).`);
  if (from.key === to.key) throw new MinionsError('PRECONDITION', 'A session cannot hand over to itself.');
  if (!getSession(db, to.key)) throw new MinionsError('NOT_FOUND', `No session ${to.key}.`, 'Pick a key from `minions coordinator sessions --json`.');
  const now = o.now ?? new Date();
  return db.transaction(() => {
    const texts = db.all<{ text: string }>('SELECT text FROM session_inbox WHERE session_key = ? AND source = ? ORDER BY id', from.key, OWNER_INBOX_SOURCE).map((r) => r.text);
    if (getSession(db, to.key)!.status !== 'open') openSession(db, to.key, { configDir: sessionConfigDir({ state: o.state }, to.key), model: cfg.models.coordinator ?? null, now });
    if (texts.length) enqueueInbox(db, to.key, OWNER_INBOX_SOURCE, `(the owner wrote this as a new Telegram thread; ${from.key} found it continues this session)\n${texts.join('\n\n')}`, { meta: { handoverFrom: from.key }, now });
    db.exec('UPDATE tg_messages SET session = ? WHERE session = ?', to.key, from.key);
    db.exec('UPDATE outbox SET session = ? WHERE session = ? AND delivered_at IS NULL', to.key, from.key);
    closeSession(db, from.key, `handed over to ${to.key}`, now);
    db.addEvent('session-handover', to.taskId, { from: from.key, to: to.key, messages: texts.length }, now.toISOString());
    return { from: from.key, to: to.key, messages: texts.length };
  });
}

// ---------------------------------------------------------------- process

export interface RunGatewayOptions extends Omit<GatewayDeps, 'sender' | 'log'> {
  env: NodeJS.ProcessEnv;
  /** The channel's own state dir (access.json, offset, lock, message map). */
  telegramStateDir: string;
  logFile: string;
  proc: ChannelProc;
  readLaunch: ReadLaunch;
  signal: AbortSignal;
  /** The project's topic (src/telegram/topic.ts): the server's socket in place of a bot token. */
  topic?: ProjectTopic | null;
  /** Seconds between outbound rounds (default 3). */
  tickSeconds?: number;
  /** Also printed to the wrapper's pane (the tmux window shows the gateway). */
  echo?: (line: string) => void;
}

/**
 * `minions telegram gateway`: the wrapper's child in place of the router claude. Token from the file, the launch checks
 * (it must be the wrapper's direct child), then the poll loop and the outbound rounds until the signal aborts. With a
 * telegram-hub key in the token's place the hub is read instead of a bot (src/telegram/hub-gateway.ts); with a topic the
 * minions server's socket answers as the bot, and no token is read.
 */
export async function runGateway(o: RunGatewayOptions): Promise<void> {
  const { topic } = o;
  const groups = topic ? { chatId: topic.chatId, threadId: topic.threadId, ownerId: topic.ownerId } : undefined;
  const config = minionsChannelConfig({ groups, env: o.env, stateDir: o.telegramStateDir, state: o.state, logFile: o.logFile, extraCommands: GATEWAY_COMMANDS });
  const file = fileLog(config.logFile);
  const log = (l: string) => { file(l); o.echo?.(redact(l)); };
  const hub = !topic && 'file' in config.token ? parseHubCredential(await readFile(config.token.file, 'utf8').catch(() => '')) : null;
  // With the hub, the channel server only checks the launch and holds the lock: it never polls, and there is no token.
  const { token, botId } = topic ? { token: '', botId: 'topic' } : hub ? { token: '', botId: 'hub' } : await readChannelToken(config.token, o.env, config.hints);
  // The server sends for every project in turn, at most 20 messages a minute: a send may wait.
  const api = new BotApi({ token, errors: channelBotErrors(config.hints), ...(topic ? { fetch: socketFetch(topic.socket), threadId: topic.threadId ?? undefined, timeoutMs: UPLOAD_TIMEOUT_MS } : {}) });
  const server = new ChannelServer({
    config, api, botId, proc: o.proc, log, currentThread: topic?.currentThread,
    eligible: coordinatorEligible({
      launchId: o.env[LAUNCH_ENV], readLaunch: o.readLaunch, proc: o.proc,
      owner: (self, launch) => { const p = o.proc.parentOf(self); return p === null ? 'unknown' : p === launch ? 'coordinator' : 'other'; },
    }),
  });
  const st = await server.activate();
  if (!st.active) throw new MinionsError('PRECONDITION', `The Telegram gateway is not active: ${st.reason}.`);
  o.db.setTelegramChat(topic?.chatId ?? null);
  if (hub) return runHubGateway(o, server, hub, config.inbox.dir, log);
  if (!topic) await api.setMyCommands([...config.extraCommands, ...config.botCommands]).catch((e: unknown) => log(`minions gateway: setting the command menu failed: ${(e as Error).message}`));
  const accessFile = join(o.telegramStateDir, 'access.json');
  const isOwner = o.isOwner ?? (async (userId: string | undefined) => {
    if (!userId) return false;
    if (topic) return userId === String(topic.ownerId);
    const raw = await readFile(accessFile, 'utf8').then((t) => JSON.parse(t) as unknown, () => null);
    return parseAccess(raw).allowFrom.includes(userId);
  });
  const deps: GatewayDeps = { ...o, sender: topic ? topicSender(server) : server, log, isOwner, secretValues: () => knownSecretValues(runtimePaths()) };
  let inbound = Promise.resolve();
  server.onNotification((n) => {
    inbound = inbound.then(() => routeInbound(deps, n)).then(
      (r) => log('command' in r ? `minions gateway: /${r.command}` : `minions gateway: message ${n.meta.message_id ?? '?'} -> ${r.key} (${r.rule})`),
      (e: unknown) => log(`minions gateway: routing message ${n.meta.message_id ?? '?'} failed: ${(e as Error).message}`));
  });
  log('minions gateway: polling Telegram; owner messages go to coordinator sessions');
  const polling = server.run(o.signal).catch((e: unknown) => log(`minions gateway: poll loop ended: ${(e as Error).message}`));
  try {
    await outboundRounds(o, deps, server, () => inbound, log);
  } finally {
    await polling;
    await inbound;
    await server.close();
  }
}

/** Sends what is due and keeps the sessions index, every tick, until the signal aborts or the channel stops. */
async function outboundRounds(o: RunGatewayOptions, deps: GatewayDeps, server: ChannelServer, inbound: () => Promise<void>, log: (l: string) => void): Promise<void> {
  while (!o.signal.aborted && server.status.active) {
    await inbound();
    const r = await deliverDue(deps).catch((e: unknown) => { log(`minions gateway: outbound round failed: ${(e as Error).message}`); return null; });
    if (r?.sent.length) log(`minions gateway: sent ${r.sent.join(', ')}`);
    await writeSessionsIndex(o.db, o.state).catch(() => undefined);
    await new Promise<void>((res) => { const t = setTimeout(res, (o.tickSeconds ?? 3) * 1000); o.signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true }); });
  }
  if (!server.status.active) log(`minions gateway: stopped: ${server.status.reason}`);
}

/** The gateway on telegram-hub: `server` holds the launch's lock (`minions status` reads it) and does nothing else. */
async function runHubGateway(o: RunGatewayOptions, server: ChannelServer, hub: HubCredential, inboxDir: string, log: (l: string) => void): Promise<void> {
  const client = new HubClient({ ...hub, consumer: HUB_CONSUMER });
  const transport = new HubTransport({ hub: client, db: o.db, inboxDir, signal: o.signal, log });
  // The hub passes on only what its paired owner wrote.
  const deps: GatewayDeps = { ...o, sender: transport, log, isOwner: async (id) => id === HUB_OWNER, secretValues: () => knownSecretValues(runtimePaths()) };
  let commandsSet = false;
  const setCommands = () => client.setCommands(GATEWAY_COMMANDS).then(() => { commandsSet = true; }, (e: unknown) => log(`minions gateway: setting the command menu failed: ${(e as Error).message}`));
  await setCommands();
  log('minions gateway: reading telegram-hub; owner messages go to coordinator sessions');
  const reading = transport.run(async (n) => {
    if (!commandsSet) await setCommands(); // the hub was down at the start
    const r = await routeInbound(deps, n);
    log('command' in r ? `minions gateway: /${r.command}` : `minions gateway: message ${n.meta.message_id ?? '?'} -> ${r.key} (${r.rule})`);
  }).catch((e: unknown) => log(`minions gateway: reading telegram-hub ended: ${(e as Error).message}`));
  try {
    await outboundRounds(o, deps, server, async () => undefined, log);
  } finally {
    await reading;
    await server.close();
  }
}
