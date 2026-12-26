// The host publisher (docs/design/autonomy.md Decision 17): one trusted process per machine that asks the owner, through
// a Telegram bot of its own, whether to apply what a coordinator requested, and then runs the request kind's action:
// a publish request is pushed (src/host/publish.ts); an upgrade request is marked `confirmed` (owner-approved) for the
// host's executors: the service's update pass (update-pass.ts, which also takes unanswered ones) and `minions upgrade`.
//
// Why an agent cannot forge an approval:
// - The bot token is host-only (PUBLISHER_CREDENTIAL in credentials.ts: Keychain / Secret Service / a 0600 file under
//   the credential store), never materialized into a project's secrets, never mounted, and under the host runtime's
//   sandbox read deny. Only this process polls the bot, so only it sees the button presses.
// - A press counts only from the owner (`telegram.owner` in `minions defaults`, a numeric user id Telegram itself puts
//   on every update) in the chat the questions go to: General of the bound group (general.ts), or the owner's private
//   chat while no group is bound. Anything else is dropped without a reply. Forwarded messages never
//   count as commands.
// - The buttons carry only a random nonce. The nonce maps to a prompt this process stored (state.json, 0600, under the
//   data root): project, base, the exact SHA, the mode and the commit count, all computed here from git when the prompt
//   was sent. The push uses that record, never the request row again, so a request edited after the prompt cannot
//   change what is pushed. A newer request supersedes the prompt (its buttons stop working).
// - Requests are only proposals: `settings requests add upgrade|publish` in the runtime records one, and anything it
//   says (the summary or reason, task ids) is shown as the coordinator's words. Commit count, base and SHA come from git.
// - Merge approvals (approval-pass.ts, Decision 27) use the same bot, owner check and nonce: the tap signs, on this host,
//   for the task and full head this process stored when it asked.
//
// Commands to the bot (owner only): /publish <project> (ask now for the agents' current base), /publish (list the
// projects), /help. While a forum group is bound the same poll also feeds the projects' topics (topic-hub.ts).
// The loop polls the projects' open requests every POLL_REQUESTS_MS between long polls.
import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { run, type RunResult } from '../core/exec.js';
import { ensureDir, readJsonIfExists, writeJson } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { hostRuntimePaths, projectPaths, publisherPaths } from '../core/paths.js';
import { OWNER_APPROVED, publishPayloadOf, quotedReason, requestSummary, UPGRADE_NEXT, type ChangeRequestView } from '../runtime/change-requests.js';
import { BotApi, OffsetFile, isForwarded, nextOffset, oneLine, retryAfterMs, type BotApiOptions, type Fetch, type InlineKeyboard, type TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { loadDefaults } from './auth.js';
import { publisherOnHub, readPublisherToken } from './credentials.js';
import { HubClient, parseHubCredential } from '../telegram/hub-client.js';
import { HUB_CHAT, HUB_SERVER_CONSUMER, HubBot, hubUpdate } from './server-hub.js';
import { HOST_GIT } from './discovery.js';
import { DOCKER_RUNTIME_REFUSED, loadEffectiveConfig, loadProjectJson, projectConfigPath, type ProjectJson } from './project.js';
import { authHint, planPublish, publishCommit, publishEnv, pushAuthFacts, remoteUrlOf, type PublishMode, type PublishPlan, type PublishResult } from './publish.js';
import { cliChangeWatcher, PUBLISHER_RESTART_EXIT_CODE, takePublisherLock, writeHeartbeat, type Heartbeat } from './publisher-service.js';
import { INTEGRATION_TRAILER_TASK } from '../runtime/integration.js';
import { loadRegistry } from './registry.js';
import { HostRuntime, prepareHostRuntime, runtimeOf } from './runtime.js';
import { parseEnvelope } from './transfer.js';
import { autostartPass } from './autostart.js';
import { sleepPass } from './sleep.js';
import { updatePass } from './update-pass.js';
import { fileTasksPass, fleetPass, type FleetCollection } from './fleet-pass.js';
import { fleetWatchPass } from './fleet-watch.js';
import { readRuntime, tickReads, type TickReads } from './tick-reads.js';
import { HUB_UPDATES, TopicHub, socketPathProblem } from './topic-hub.js';
import { GENERAL_MENU, GeneralBot, handleGeneral, here, hereGroup } from './general.js';
import { approvalPass, approvalText, realApprovalDeps, signAndQueue, waitingApprovals, type ApprovalDeps } from './approval-pass.js';

/** How often the open publish requests of every project are read (between long polls). */
export const POLL_REQUESTS_MS = 60_000;
/** How often the heartbeat's push facts are read again when no config file changed. */
const AUTH_FACTS_MS = 10 * 60_000;
/** Long-poll seconds per getUpdates call. */
export const LONG_POLL_SECS = 25;
/** A prompt nobody answered is dropped (its buttons answer "expired") after this long. */
export const PROMPT_TTL_MS = 7 * 24 * 60 * 60_000;

const NONCE = /^[0-9a-f]{24}$/;
/** pub / not: a publish question; apr / nap: a merge approval question. */
export type CallbackAction = 'pub' | 'not' | 'apr' | 'nap';
export const callbackData = (action: CallbackAction, nonce: string) => `${action}:${nonce}`;
export function parseCallback(data: unknown): { action: CallbackAction; nonce: string } | null {
  if (typeof data !== 'string') return null;
  const m = /^(pub|not|apr|nap):([0-9a-f]{24})$/.exec(data);
  return m ? { action: m[1] as CallbackAction, nonce: m[2]! } : null;
}

// ---------------------------------------------------------------- state

const PublishPromptSchema = z.object({
  /** Absent in prompts saved before upgrade requests were asked here (task-144.6). */
  kind: z.literal('publish').optional(),
  nonce: z.string().regex(NONCE),
  projectId: z.string(),
  /** The runtime request it answers (null: asked by /publish, no request). */
  requestId: z.string().nullable(),
  base: z.string(),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  mode: z.enum(['direct', 'pull-request']),
  commits: z.number().int().nonnegative(),
  tasks: z.array(z.string()),
  summary: z.string().nullable(),
  messageId: z.number().int().nullable(),
  askedAt: z.string(),
  /** asked: buttons live; publishing: a press is being handled (a crash leaves it here: never pushed twice). */
  status: z.enum(['asked', 'publishing']),
}).strict();
/** An upgrade request asked about: approving marks it `confirmed` for the host's executors. */
const UpgradePromptSchema = z.object({
  kind: z.literal('upgrade'),
  nonce: z.string().regex(NONCE),
  projectId: z.string(),
  requestId: z.string(),
  /** The request's one-line summary (`upgrade`). */
  what: z.string(),
  summary: z.string().nullable(),
  messageId: z.number().int().nullable(),
  askedAt: z.string(),
  status: z.enum(['asked', 'publishing']),
}).strict();
const PromptSchema = z.union([UpgradePromptSchema, PublishPromptSchema]);
export type PublishPrompt = z.infer<typeof PublishPromptSchema>;
export type UpgradePrompt = z.infer<typeof UpgradePromptSchema>;
export type Prompt = PublishPrompt | UpgradePrompt;
const kindOf = (p: Prompt) => p.kind ?? 'publish';

const ApprovalPromptSchema = z.object({
  nonce: z.string().regex(NONCE),
  projectId: z.string(),
  taskId: z.string(),
  head: z.string().regex(/^[0-9a-f]{40}$/),
  messageId: z.number().int().nullable(),
  askedAt: z.string(),
  /** asked: buttons live; approving: a press is being handled (a crash leaves it here: never signed twice). */
  status: z.enum(['asked', 'approving']),
}).strict();
export type ApprovalPrompt = z.infer<typeof ApprovalPromptSchema>;

const StateSchema = z.object({
  version: z.literal(1),
  prompts: z.array(PromptSchema),
  /** Open merge approval questions (absent in files written before Decision 27). */
  approvals: z.array(ApprovalPromptSchema).optional(),
  /** Requests and merge approvals already answered or refused here (`<projectId>/<requestId>`, approvalKey), so they are not asked again. */
  handled: z.array(z.string()),
  /** The chat of the open questions; absent: the owner's private chat. */
  chat: z.number().int().optional(),
}).strict();
export type PublisherState = z.infer<typeof StateSchema>;

export interface StateStore { load(): Promise<PublisherState>; save(s: PublisherState): Promise<void> }

/** state.json (0600) in the 0700 publisher dir. */
export const fileStateStore: StateStore = {
  load: async () => (await readJsonIfExists(publisherPaths().stateJson, StateSchema).catch(() => undefined)) ?? { version: 1, prompts: [], handled: [] },
  save: async (s) => { await ensureDir(publisherPaths().dir, 0o700); await writeJson(publisherPaths().stateJson, { ...s, handled: s.handled.slice(-500) }, { mode: 0o600 }); },
};

// ---------------------------------------------------------------- per-project operations

/** `project`: the project.json loaded by this pass's projects() (realOps reads it from here; a new pass reloads it). */
export interface PublisherProject { projectId: string; name: string; repoPath: string; baseBranch: string; autostart?: boolean; sleeping?: boolean; intake?: boolean; topicId?: number; project?: ProjectJson }

/** What the publisher does to a project; the real implementation reaches the runtime and git, tests fake it. */
export interface PublisherOps {
  projects(): Promise<PublisherProject[]>;
  /** Open upgrade and publish requests (proposed, confirmed, failed), or null when the runtime cannot be reached; `reads`: this tick's shared read. */
  requests(p: PublisherProject, reads?: TickReads): Promise<ChangeRequestView[] | null>;
  mark(p: PublisherProject, id: string, status: 'confirmed' | 'applied' | 'failed' | 'rejected', detail: string): Promise<void>;
  /** Exports the agents' refs and plans publishing `sha` (default: the agents' current base head). */
  prepare(p: PublisherProject, sha: string | null): Promise<{ plan: PublishPlan | null; tasks: string[]; error?: string }>;
  mode(p: PublisherProject): Promise<PublishMode>;
  publish(p: PublisherProject, plan: PublishPlan, mode: PublishMode, text: { title: string; body: string }): Promise<PublishResult>;
}

/** The parts of the Bot API the publisher uses (BotApi; faked in tests). */
export interface PublisherBot {
  sendMessage(chatId: number, text: string, o?: { keyboard?: InlineKeyboard }): Promise<number | null>;
  editMessageText(chatId: number, messageId: number, text: string, keyboard?: InlineKeyboard): Promise<void>;
  answerCallbackQuery(callbackId: string, text: string): Promise<void>;
}

const short = (sha: string) => sha.slice(0, 7);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The question: "Publish N commits (tasks …) to <base> at <short sha>?" plus the facts, the coordinator's words marked as such. */
export function promptText(p: { project: string; base: string; sha: string; commits: number; tasks: string[]; mode: PublishMode; summary: string | null; subjects: string[]; remoteUrl: string | null }): string {
  const tasks = p.tasks.length ? ` (${p.tasks.length === 1 ? 'task' : 'tasks'} ${p.tasks.slice(0, 10).join(', ')}${p.tasks.length > 10 ? ', …' : ''})` : '';
  return [
    `Publish ${plural(p.commits, 'commit')}${tasks} to ${p.base} at ${short(p.sha)}?`,
    '',
    `Project: ${displayText(p.project)}`,
    `Remote: ${displayText(p.remoteUrl ?? '(none)')}`,
    `How: ${p.mode === 'direct' ? `push to ${p.base} (fast-forward)` : 'push a branch and open a pull request, or update the publish pull request that is still open'}`,
    `Commit: ${p.sha}`,
    ...(p.summary ? ['', `Coordinator's summary: ${quotedReason(p.summary)}`] : []),
    ...(p.subjects.length ? ['', 'Newest commits:', ...p.subjects.slice(0, 10).map((s) => `- ${oneLine(s, 120)}`), ...(p.commits > 10 ? [`… and ${p.commits - 10} more`] : [])] : []),
  ].join('\n');
}

const approvalKey = (a: { projectId: string; taskId: string; head: string }) => `${a.projectId}/merge:${a.taskId}:${a.head}`;
const hostApprove = (a: { taskId: string; head: string }) => `On the host: \`minions work approve ${a.taskId} --head ${a.head}\`, then \`minions work publish ${a.taskId}\`.`;

const keyboard = (nonce: string, approve = 'Publish'): InlineKeyboard => [[{ text: approve, callback_data: callbackData('pub', nonce) }, { text: 'Not now', callback_data: callbackData('not', nonce) }]];

/** The question for an upgrade request: approving it lets the host apply it; the coordinator's reason is quoted. */
export function upgradePromptText(p: { project: string; requestId: string; what: string; next: string; reason: string | null }): string {
  return [
    `Upgrade ${displayText(p.project)}? (${displayText(p.what)})`,
    '',
    `Request: ${displayText(p.requestId)}`,
    `Approve: the request is marked confirmed. ${p.next}`,
    'Not now: cancels it, if it has not started yet.',
    '',
    `Coordinator's reason: ${quotedReason(p.reason)}`,
  ].join('\n');
}

export const HELP_TEXT = [
  'minions publisher. I ask before anything of yours is pushed, and push only what you approve.',
  '/publish <project> - ask now about the agents\' current base branch of that project',
  '/publish - list the projects',
  'Publish and upgrade requests from the coordinators and merges that need your approval arrive here by themselves.',
].join('\n');

/** The project a command names (its name, or 8 or more characters of its id), or the answer when there is not exactly one. */
export function findProject<P extends { projectId: string; name: string }>(projects: P[], arg: string, command: string): P | string {
  const want = arg.toLowerCase();
  const matches = projects.filter((p) => p.name.toLowerCase() === want || (want.length >= 8 && p.projectId.startsWith(want)));
  if (matches.length === 1) return matches[0]!;
  return matches.length ? `"${oneLine(arg, 60)}" matches more than one project; use the project id.` : `No project named "${oneLine(arg, 60)}". Send ${command} for the list.`;
}

export interface PublisherCoreOptions {
  bot: PublisherBot;
  ownerId: number;
  /** Where questions go and presses count: the bound group (its General topic), or HUB_CHAT on telegram-hub; default the owner's private chat. */
  chat?: number;
  ops: PublisherOps;
  /** Merge approvals: signing and the runtime (tests fake them). */
  approvals?: ApprovalDeps;
  state?: StateStore;
  now?: () => Date;
  log?: (line: string) => void;
  nonce?: () => string;
}

/** Everything the publisher decides, independent of the transport loop (tests drive it with fake ops and bot). */
export class PublisherCore {
  private readonly state: StateStore;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly nonce: () => string;
  private readonly approvals: ApprovalDeps;
  private readonly chat: number;
  /** Per-project problems of the last pass (heartbeat). */
  readonly lastErrors = new Map<string, string | null>();

  constructor(private readonly o: PublisherCoreOptions) {
    this.state = o.state ?? fileStateStore;
    this.chat = o.chat ?? o.ownerId;
    this.now = o.now ?? (() => new Date());
    this.log = o.log ?? (() => undefined);
    this.nonce = o.nonce ?? (() => randomBytes(12).toString('hex'));
    this.approvals = o.approvals ?? realApprovalDeps();
  }

  private say(text: string, kb?: InlineKeyboard) { return this.o.bot.sendMessage(this.chat, text, kb ? { keyboard: kb } : {}); }
  /** A plain message to the owner (the update pass's report). */
  async notify(text: string): Promise<void> { await this.say(text); }
  private async edit(messageId: number | null, text: string): Promise<void> {
    if (messageId === null) { await this.say(text); return; }
    await this.o.bot.editMessageText(this.chat, messageId, text).catch(async () => { await this.say(text); });
  }

  /**
   * After the chat changed (`/here`, or the group was unbound): the open questions are dropped, and the next pass asks the
   * coordinators' requests and merges again here. A press that a crash interrupted stays, so it is never repeated.
   */
  async moveQuestions(): Promise<void> {
    const st = await this.state.load();
    const from = st.chat ?? this.o.ownerId;
    if (from === this.chat) return;
    const asked = [...st.prompts, ...st.approvals ?? []].filter((p) => p.status === 'asked');
    st.prompts = st.prompts.filter((p) => p.status !== 'asked').map((p) => ({ ...p, messageId: null })); // a message id of the other chat
    st.approvals = (st.approvals ?? []).filter((a) => a.status !== 'asked').map((a) => ({ ...a, messageId: null }));
    await this.state.save({ ...st, chat: this.chat });
    for (const p of asked) if (p.messageId !== null) await this.o.bot.editMessageText(from, p.messageId, 'This question moved to the chat where minions asks now.').catch(() => undefined);
  }

  /** One pass over the projects: ask about new requests, retire prompts whose request closed. */
  async scan(): Promise<void> {
    for (const project of await this.o.ops.projects()) await this.scanOne(project);
  }

  /** The publish pass for one project (the host service's first per-project pass). Never throws for the project's own problems. */
  async scanOne(project: PublisherProject, reads?: TickReads): Promise<void> {
    const st = await this.state.load();
    const cutoff = this.now().getTime() - PROMPT_TTL_MS;
    st.prompts = st.prompts.filter((p) => Date.parse(p.askedAt) >= cutoff);
    try {
      this.lastErrors.set(project.projectId, null);
      await this.scanProject(st, project, reads);
    } catch (e) {
      const msg = redact((e as Error).message ?? String(e)).slice(0, 300);
      this.lastErrors.set(project.projectId, msg);
      this.log(`publisher: ${project.name}: ${msg}`);
    }
    await this.state.save(st);
  }

  private async scanProject(st: PublisherState, project: PublisherProject, reads?: TickReads): Promise<void> {
    const open = await this.o.ops.requests(project, reads);
    if (open === null) return; // runtime down: nothing to read, prompts stay
    const openIds = new Set(open.filter((r) => r.status === 'proposed' || (r.kind === 'publish' && r.status === 'confirmed')).map((r) => r.id));
    // A prompt whose request is no longer open (superseded, rejected elsewhere; an upgrade taken or applied on the host) loses its buttons.
    for (const p of st.prompts.filter((x) => x.projectId === project.projectId && x.requestId && x.status === 'asked' && !openIds.has(x.requestId))) {
      st.prompts = st.prompts.filter((x) => x !== p);
      await this.edit(p.messageId, p.kind === 'upgrade'
        ? `${project.name}: upgrade request ${p.requestId} was superseded, taken or closed on the host.`
        : `${project.name}: publish request ${p.requestId} was superseded or closed; nothing was pushed for ${short(p.sha)}.`);
    }
    for (const r of open.filter((x) => x.kind === 'upgrade' && x.status === 'proposed')) {
      if (st.handled.includes(`${project.projectId}/${r.id}`) || st.prompts.some((p) => p.projectId === project.projectId && p.requestId === r.id)) continue;
      await this.askUpgrade(st, project, r);
    }
    for (const r of open.filter((x) => x.kind === 'publish' && x.status === 'proposed')) {
      const key = `${project.projectId}/${r.id}`;
      if (st.handled.includes(key) || st.prompts.some((p) => p.projectId === project.projectId && p.requestId === r.id)) continue;
      const payload = publishPayloadOf(r.payload);
      const refuse = async (detail: string, tell: boolean) => {
        st.handled.push(key);
        await this.o.ops.mark(project, r.id, 'rejected', detail);
        if (tell) await this.say(`${project.name}: not asking about publish request ${r.id}: ${detail}`);
        this.log(`publisher: ${project.name}: ${r.id} rejected: ${detail}`);
      };
      if (!payload) { await refuse('malformed request (base and a full commit SHA are required)', false); continue; }
      if (payload.base !== project.baseBranch) { await refuse(`the request names ${payload.base}, but the project's base branch is ${project.baseBranch}`, false); continue; }
      const prepared = await this.o.ops.prepare(project, payload.sha);
      if (!prepared.plan) { this.lastErrors.set(project.projectId, prepared.error ?? 'could not export the agents\' branches'); continue; } // retried next pass
      const plan = prepared.plan;
      if (plan.refusal) {
        if (plan.refusal.code === 'fetch-failed') { this.lastErrors.set(project.projectId, plan.refusal.message); continue; } // transient
        // A scan finding is reported to the owner: the coordinator alone cannot fix what it may not see as a secret.
        await refuse(plan.refusal.message, plan.refusal.code === 'scan' || plan.refusal.code === 'diverged');
        continue;
      }
      await this.ask(st, project, plan, { requestId: r.id, tasks: payload.tasks, summary: r.reason });
    }
  }

  /** Sends a prompt just added to `st`. If that fails, `before` is restored, so the next pass asks again (as in scanApprovals). */
  private async sendPrompt(st: PublisherState, prompt: Prompt, before: Prompt[], text: string, kb: InlineKeyboard): Promise<void> {
    // Saved before sending: a press can never arrive for a prompt this process does not know.
    await this.state.save(st);
    try { prompt.messageId = await this.say(text, kb); }
    catch (e) { st.prompts = before; await this.state.save(st); throw e; }
  }

  private async ask(st: PublisherState, project: PublisherProject, plan: PublishPlan, o: { requestId: string | null; tasks: string[]; summary: string | null }): Promise<void> {
    const mode = await this.o.ops.mode(project);
    const nonce = this.nonce();
    const text = promptText({ project: project.name, base: plan.base, sha: plan.sha, commits: plan.commits, tasks: o.tasks, mode, summary: o.summary, subjects: plan.subjects, remoteUrl: plan.remoteUrl });
    const prompt: PublishPrompt = { kind: 'publish', nonce, projectId: project.projectId, requestId: o.requestId, base: plan.base, sha: plan.sha, mode, commits: plan.commits, tasks: o.tasks,
      summary: o.summary, messageId: null, askedAt: this.now().toISOString(), status: 'asked' };
    // A newer prompt replaces the asked one of its kind.
    const before = st.prompts;
    st.prompts = st.prompts.filter((p) => !(p.projectId === project.projectId && p.status === 'asked' && kindOf(p) === 'publish'));
    st.prompts.push(prompt);
    await this.sendPrompt(st, prompt, before, text, keyboard(nonce));
    this.log(`publisher: ${project.name}: asked about ${plan.sha} (${o.requestId ?? '/publish'})`);
  }

  private async askUpgrade(st: PublisherState, project: PublisherProject, r: ChangeRequestView): Promise<void> {
    const what = requestSummary(r.payload);
    const prompt: UpgradePrompt = { kind: 'upgrade', nonce: this.nonce(), projectId: project.projectId, requestId: r.id, what, summary: r.reason, messageId: null, askedAt: this.now().toISOString(), status: 'asked' };
    const before = st.prompts;
    st.prompts = st.prompts.filter((p) => !(p.projectId === project.projectId && p.status === 'asked' && p.kind === 'upgrade'));
    st.prompts.push(prompt);
    await this.sendPrompt(st, prompt, before, upgradePromptText({ project: project.name, requestId: r.id, what, next: UPGRADE_NEXT, reason: r.reason }), keyboard(prompt.nonce, 'Approve'));
    this.log(`publisher: ${project.name}: asked about upgrade request ${r.id}`);
  }

  /** One update from the bot: an owner press or an owner command; everything else is dropped silently. */
  async handleUpdate(u: TelegramUpdate): Promise<void> {
    const cb = u.callback_query;
    if (cb) {
      if (cb.from?.id !== this.o.ownerId || cb.from.is_bot || cb.message?.chat?.id !== this.chat || typeof cb.id !== 'string') return;
      const parsed = parseCallback(cb.data);
      if (!parsed) return;
      if (parsed.action === 'apr' || parsed.action === 'nap') await this.pressApproval(cb.id, parsed.action, parsed.nonce);
      else await this.press(cb.id, parsed.action, parsed.nonce);
      return;
    }
    const m = u.message;
    if (!m || m.from?.id !== this.o.ownerId || m.from.is_bot || m.chat?.id !== this.o.ownerId || m.chat.type !== 'private' || isForwarded(m)) return;
    const text = (m.text ?? '').trim();
    const cmd = /^\/([a-z_]+)(?:@\w+)?(?:\s+(.*))?$/i.exec(text);
    if (cmd && cmd[1]!.toLowerCase() === 'publish') { await this.publishCommand((cmd[2] ?? '').trim()); return; }
    await this.say(HELP_TEXT);
  }

  private async press(callbackId: string, action: 'pub' | 'not', nonce: string): Promise<void> {
    const st = await this.state.load();
    const prompt = st.prompts.find((p) => p.nonce === nonce);
    if (!prompt) { await this.o.bot.answerCallbackQuery(callbackId, 'This question expired or was superseded; nothing was pushed.'); return; }
    if (prompt.status !== 'asked') { await this.o.bot.answerCallbackQuery(callbackId, 'Already being handled.'); return; }
    const project = (await this.o.ops.projects()).find((p) => p.projectId === prompt.projectId);
    const name = project?.name ?? prompt.projectId;
    const key = prompt.requestId ? `${prompt.projectId}/${prompt.requestId}` : null;
    const done = async (text: string) => {
      const s = await this.state.load();
      s.prompts = s.prompts.filter((p) => p.nonce !== nonce);
      if (key && !s.handled.includes(key)) s.handled.push(key);
      await this.state.save(s);
      await this.edit(prompt.messageId, text);
    };
    if (prompt.kind === 'upgrade') { await this.pressUpgrade(callbackId, action, prompt, project, name, done); return; }
    if (action === 'not') {
      await this.o.bot.answerCallbackQuery(callbackId, 'Not published.');
      if (project && prompt.requestId) await this.o.ops.mark(project, prompt.requestId, 'rejected', 'the owner chose "Not now" in Telegram').catch(() => undefined);
      await done(`${name}: not published (${short(prompt.sha)} to ${prompt.base}). The coordinator can ask again later.`);
      return;
    }
    if (!project) { await this.o.bot.answerCallbackQuery(callbackId, 'That project is no longer registered.'); await done(`${name}: not published (the project is no longer registered).`); return; }
    prompt.status = 'publishing';
    await this.state.save(st);
    await this.o.bot.answerCallbackQuery(callbackId, `Publishing ${short(prompt.sha)}…`);
    await this.edit(prompt.messageId, `${name}: publishing ${plural(prompt.commits, 'commit')} to ${prompt.base} at ${short(prompt.sha)}…`);
    let confirmed = false;
    const fail = async (status: 'failed' | 'rejected', why: string) => {
      // A confirmed request can only end applied or failed.
      if (prompt.requestId) await this.o.ops.mark(project, prompt.requestId, confirmed ? 'failed' : status, why).catch(() => undefined);
      await done(`${name}: NOT published (${short(prompt.sha)} to ${prompt.base}): ${why}`);
    };
    try {
      if (prompt.requestId) {
        const open = await this.o.ops.requests(project);
        const r = open?.find((x) => x.id === prompt.requestId);
        if (!r || (r.status !== 'proposed' && r.status !== 'confirmed')) { await fail('rejected', 'the request was superseded or closed before the press'); return; }
        await this.o.ops.mark(project, prompt.requestId, 'confirmed', `approved by the owner in Telegram for ${prompt.sha}`);
        confirmed = true;
      }
      // Re-checked with the SHA the owner saw: origin may have moved, or the range changed meaning since the prompt.
      const prepared = await this.o.ops.prepare(project, prompt.sha);
      if (!prepared.plan) { await fail('failed', prepared.error ?? 'could not export the agents\' branches'); return; }
      if (prepared.plan.refusal) { await fail(prepared.plan.refusal.code === 'up-to-date' ? 'rejected' : 'failed', prepared.plan.refusal.message); return; }
      if (prepared.plan.sha !== prompt.sha || prepared.plan.base !== prompt.base) { await fail('failed', 'the checked commit differs from the approved one'); return; }
      const title = `${prompt.summary ? oneLine(prompt.summary, 100) : `Publish ${plural(prepared.plan.commits, 'commit')} to ${prompt.base}`}`;
      const body = [prompt.summary ?? '', prompt.tasks.length ? `Tasks: ${prompt.tasks.join(', ')}` : '', '', ...prepared.plan.subjects.map((s) => `- ${s}`), '', `Approved by the owner in Telegram; published by minions at ${prompt.sha}.`].join('\n').trim();
      const res = await this.o.ops.publish(project, prepared.plan, prompt.mode, { title, body });
      const detail = res.mode === 'direct' ? `pushed ${prompt.sha} to origin/${prompt.base}` : `pushed ${res.ref.replace(/^refs\/heads\//, '')}; pull request ${res.prUrl ?? '(no URL reported)'}${res.note ? `; ${res.note}` : ''}`;
      if (prompt.requestId) await this.o.ops.mark(project, prompt.requestId, 'applied', detail).catch(() => undefined);
      const checkout = res.checkout ? (res.checkout.applied ? ` Your checkout was fast-forwarded to it.` : ` Your checkout was not moved: ${res.checkout.reason}.`) : '';
      await done(`${name}: published. ${detail}.${checkout}`);
      this.log(`publisher: ${name}: ${detail}`);
    } catch (e) {
      const msg = redact(e instanceof MinionsError ? `${e.message}${e.hint ? ` (${e.hint})` : ''}` : String((e as Error)?.message ?? e)).slice(0, 600);
      await fail('failed', msg);
    }
  }

  /** An upgrade prompt's press: approve marks the request `confirmed` for the host; "Not now" rejects it. Nothing runs here. */
  private async pressUpgrade(callbackId: string, action: 'pub' | 'not', prompt: UpgradePrompt, project: PublisherProject | undefined, name: string, done: (text: string) => Promise<void>): Promise<void> {
    if (!project) { await this.o.bot.answerCallbackQuery(callbackId, 'That project is no longer registered.'); await done(`${name}: upgrade not approved (the project is no longer registered).`); return; }
    await this.o.bot.answerCallbackQuery(callbackId, action === 'not' ? 'Cancelling…' : 'Approving…');
    try {
      const r = (await this.o.ops.requests(project))?.find((x) => x.id === prompt.requestId);
      if (!r || r.status !== 'proposed') { await done(`${name}: upgrade request ${prompt.requestId} was superseded, taken or closed before the press; nothing changed.`); return; }
      if (action === 'not') {
        await this.o.ops.mark(project, prompt.requestId, 'rejected', 'the owner chose "Not now" in Telegram');
        await done(`${name}: upgrade request ${prompt.requestId} not approved. The coordinator can ask again later.`);
        return;
      }
      await this.o.ops.mark(project, prompt.requestId, 'confirmed', `${OWNER_APPROVED} in Telegram; the host applies it`);
      await done(`${name}: upgrade request ${prompt.requestId} approved. ${UPGRADE_NEXT}`);
      this.log(`publisher: ${name}: upgrade request ${prompt.requestId} approved`);
    } catch (e) {
      const msg = redact(e instanceof MinionsError ? e.message : String((e as Error)?.message ?? e)).slice(0, 600);
      await done(`${name}: upgrade request ${prompt.requestId} NOT ${action === 'not' ? 'cancelled' : 'approved'}: ${msg}`);
    }
  }

  /** Drops an approval question; `answered` remembers its (task, head), so it is not asked again. */
  private async closeApproval(a: ApprovalPrompt, text: string, answered: boolean): Promise<void> {
    const st = await this.state.load();
    st.approvals = (st.approvals ?? []).filter((x) => x.nonce !== a.nonce);
    if (answered && !st.handled.includes(approvalKey(a))) st.handled.push(approvalKey(a));
    await this.state.save(st);
    await this.edit(a.messageId, text);
  }

  /** The merge approval pass for one project: asks once per (task, head) that waits, retires questions that no longer apply. */
  async scanApprovals(project: PublisherProject, reads?: TickReads): Promise<void> {
    const mine = async () => ((await this.state.load()).approvals ?? []).filter((a) => a.projectId === project.projectId);
    const cutoff = this.now().getTime() - PROMPT_TTL_MS;
    for (const a of await mine()) {
      const what = `${project.name}: ${a.taskId} at ${short(a.head)}`;
      // Presses and passes run one after the other in this process, so an `approving` seen here was left by a crash.
      if (a.status === 'approving') await this.closeApproval(a, `${what}: the approval was interrupted; it may not be recorded. If the task still waits, approve it yourself. ${hostApprove(a)}`, true);
      else if (Date.parse(a.askedAt) < cutoff) await this.closeApproval(a, `${what}: this question expired; nothing was approved. ${hostApprove(a)}`, true);
    }
    const waiting = await waitingApprovals(this.approvals, project, reads);
    if (waiting === null) return; // runtime down: nothing to read, questions stay
    // Landed, approved on the host, or a new head: the old buttons stop working.
    for (const a of await mine()) {
      if (!waiting.some((w) => w.taskId === a.taskId && w.head === a.head)) await this.closeApproval(a, `${project.name}: ${a.taskId} no longer waits for an approval at ${short(a.head)}.`, false);
    }
    for (const w of waiting) {
      const st = await this.state.load();
      const a: ApprovalPrompt = { nonce: this.nonce(), projectId: project.projectId, taskId: w.taskId, head: w.head, messageId: null, askedAt: this.now().toISOString(), status: 'asked' };
      if (st.handled.includes(approvalKey(a)) || st.approvals?.some((x) => approvalKey(x) === approvalKey(a))) continue;
      // Saved before sending, as in ask(); a question that could not be sent is asked again on the next pass.
      const others = st.approvals ?? [];
      st.approvals = [...others, a];
      await this.state.save(st);
      try {
        a.messageId = await this.say(approvalText(project, w), [[{ text: 'Approve merge', callback_data: callbackData('apr', a.nonce) }, { text: 'Not now', callback_data: callbackData('nap', a.nonce) }]]);
      } catch (e) { await this.state.save({ ...st, approvals: others }); throw e; }
      await this.state.save(st);
      this.log(`publisher: ${project.name}: asked to approve merging ${w.taskId} at ${w.head}`);
    }
  }

  private async pressApproval(callbackId: string, action: 'apr' | 'nap', nonce: string): Promise<void> {
    const st = await this.state.load();
    const a = st.approvals?.find((x) => x.nonce === nonce);
    if (!a || (a.status === 'asked' && Date.parse(a.askedAt) < this.now().getTime() - PROMPT_TTL_MS)) {
      await this.o.bot.answerCallbackQuery(callbackId, 'This question expired or was superseded; nothing was approved.');
      return;
    }
    if (a.status !== 'asked') { await this.o.bot.answerCallbackQuery(callbackId, 'Already being handled.'); return; }
    const project = (await this.o.ops.projects()).find((p) => p.projectId === a.projectId);
    const what = `${project?.name ?? a.projectId}: ${a.taskId} at ${short(a.head)}`;
    if (action === 'nap') {
      await this.closeApproval(a, `${what}: not approved; the task keeps waiting. To approve it later: ${hostApprove(a)}`, true);
      await this.o.bot.answerCallbackQuery(callbackId, 'Not approved.');
      return;
    }
    if (!project) {
      await this.closeApproval(a, `${what}: not approved (the project is no longer registered).`, true);
      await this.o.bot.answerCallbackQuery(callbackId, 'That project is no longer registered.');
      return;
    }
    a.status = 'approving';
    await this.state.save(st);
    let text: string;
    try {
      await this.o.bot.answerCallbackQuery(callbackId, `Approving ${a.taskId}…`).catch(() => undefined);
      await this.edit(a.messageId, `${what}: approving…`);
      const queueError = await signAndQueue(this.approvals, project, a);
      text = queueError === null ? `${what}: approved, integration queued.`
        : `${what}: approved, but the integration was NOT queued: ${queueError}\nOn the host: \`minions work publish ${a.taskId}\`.`;
    } catch (e) {
      text = `${what}: NOT approved: ${redact((e as Error)?.message ?? String(e)).slice(0, 600)}\n${hostApprove(a)}`;
    }
    this.log(`publisher: ${text.replace(/\n/g, ' ')}`);
    await this.closeApproval(a, text, true);
  }

  /** `/publish [project]`: the list, or a question about the project's current base. */
  async publishCommand(arg: string): Promise<void> {
    const projects = await this.o.ops.projects();
    if (!arg) {
      await this.say(projects.length ? ['Projects:', ...projects.map((p) => `- ${p.name} (${p.baseBranch})`), '', 'Send /publish <project>.'].join('\n') : 'No minions projects are registered on this host.');
      return;
    }
    const project = findProject(projects, arg, '/publish');
    if (typeof project === 'string') { await this.say(project); return; }
    const st = await this.state.load();
    const open = st.prompts.find((p): p is PublishPrompt => p.projectId === project.projectId && p.status === 'asked' && p.kind !== 'upgrade');
    if (open) {
      // Ask again in a new message (the old one may be far up); the old buttons stop working.
      const nonce = this.nonce();
      const text = promptText({ project: project.name, base: open.base, sha: open.sha, commits: open.commits, tasks: open.tasks, mode: open.mode, summary: open.summary, subjects: [], remoteUrl: null });
      if (open.messageId !== null) await this.edit(open.messageId, `${project.name}: asked again below.`);
      open.nonce = nonce;
      await this.sendPrompt(st, open, st.prompts.filter((p) => p !== open), text, keyboard(nonce));
      await this.state.save(st);
      return;
    }
    const prepared = await this.o.ops.prepare(project, null);
    if (!prepared.plan) { await this.say(`${project.name}: cannot check what to publish: ${prepared.error ?? 'the runtime is not reachable'}.`); return; }
    if (prepared.plan.refusal) { await this.say(`${project.name}: nothing to publish: ${prepared.plan.refusal.message}.`); return; }
    await this.ask(st, project, prepared.plan, { requestId: null, tasks: prepared.tasks, summary: null });
    await this.state.save(st);
  }
}

// ---------------------------------------------------------------- the real operations

const lastJson = <T>(r: RunResult) => { try { return parseEnvelope<T>(r.stdout, 'settings requests'); } catch { return null; } };

/** `input` goes to the command's stdin (texts and bundles never travel as arguments). */
export interface RuntimeHandle { exec(args: string[], input?: string): Promise<RunResult> }

/** The project's host runtime when it has been prepared; null otherwise. */
export async function runtimeHandle(project: ProjectJson, opts: { timeoutMs?: number } = {}): Promise<RuntimeHandle | null> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  if (runtimeOf(project) === 'host') {
    const host = new HostRuntime(project);
    if (!(await host.prepared().catch(() => false))) return null;
    return { exec: (args, input) => host.exec(args, { allowFailure: true, timeoutMs, input }) };
  }
  return null; // a project set up for Docker is never reached (host-only-runtime.md H3)
}

/** Project config for publishing: mode and deploy key from the host's project and local config (never the overlay). */
export async function publishSettings(project: ProjectJson): Promise<{ mode: PublishMode; deployKey: string | null }> {
  const cfg = (await loadEffectiveConfig(project)).config;
  return { mode: cfg.publish?.mode ?? 'direct', deployKey: cfg.publish?.deployKey ?? null };
}

/** Plans publishing `sha` (null: the head of minions/<base>). */
export async function preparePublish(project: ProjectJson, sha: string | null): Promise<{ plan: PublishPlan | null; tasks: string[]; error?: string }> {
  const h = await runtimeHandle(project);
  if (!h) return { plan: null, tasks: [], error: runtimeOf(project) === 'host' ? 'the host runtime has not been started' : DOCKER_RUNTIME_REFUSED };
  await prepareHostRuntime(project);
  const target = sha ?? await headOfRef(project.repoPath, `refs/remotes/minions/${project.baseBranch}`);
  if (!target) return { plan: null, tasks: [], error: `the agents have no ${project.baseBranch} branch yet` };
  const { deployKey } = await publishSettings(project);
  const plan = await planPublish({ repo: project.repoPath, base: project.baseBranch, sha: target, deployKey });
  // The delivered/landed tasks whose head is in the outgoing range (for a /publish prompt without a request).
  const tasks: string[] = [];
  if (!plan.refusal) {
    // Landed branches are deleted: the integrator's merge commits name their tasks.
    const log = await run('git', [...HOST_GIT, 'log', '--first-parent', `--format=%(trailers:key=${INTEGRATION_TRAILER_TASK},valueonly)`, target, ...(plan.from ? [`^${plan.from}`] : [])], { cwd: project.repoPath, allowFailure: true, timeoutMs: 60_000 });
    tasks.push(...new Set(log.stdout.split('\n').filter((t) => /^task-\d+(\.\d+)*$/.test(t))));
  }
  return { plan, tasks: tasks.slice(0, 50) };
}

async function headOfRef(repo: string, ref: string): Promise<string | null> {
  const r = await run('git', [...HOST_GIT, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repo, allowFailure: true, timeoutMs: 30_000 });
  return r.code === 0 ? r.stdout.trim() : null;
}

export function realOps(): PublisherOps {
  const load = async (p: PublisherProject) => p.project ?? loadProjectJson(p.projectId);
  return {
    async projects() {
      const out: PublisherProject[] = [];
      for (const [id, entry] of Object.entries((await loadRegistry()).projects)) {
        const pj = await loadProjectJson(id).catch(() => null);
        if (pj) out.push({ projectId: id, name: basename(pj.repoPath), repoPath: pj.repoPath, baseBranch: pj.baseBranch, ...(entry.autostart ? { autostart: true } : {}), ...(entry.sleeping ? { sleeping: true } : {}), ...(entry.intake ? { intake: true } : {}), ...(entry.topicId ? { topicId: entry.topicId } : {}), project: pj });
      }
      return out;
    },
    async requests(p, reads) {
      const h = await runtimeHandle(await load(p));
      if (!h) return null;
      const d = lastJson<{ requests?: ChangeRequestView[] }>(await readRuntime(reads, p, 'requests', h.exec));
      if (!d) throw new MinionsError('INTERNAL', 'settings requests: unexpected output from the runtime');
      return (Array.isArray(d.requests) ? d.requests : []).filter((r) => r && (r.kind === 'publish' || r.kind === 'upgrade') && typeof r.id === 'string');
    },
    async mark(p, id, status, detail) {
      const h = await runtimeHandle(await load(p));
      if (!h) throw new MinionsError('PRECONDITION', 'the runtime is not reachable');
      const r = await h.exec(['minions', 'settings', 'requests', 'mark', id, '--status', status, '--detail', detail.slice(0, 900), '--json']);
      if (r.code !== 0) throw new MinionsError('INTERNAL', `settings requests mark ${id} failed: ${redact((r.stderr || r.stdout).trim()).slice(-300)}`);
    },
    prepare: async (p, sha) => preparePublish(await load(p), sha),
    mode: async (p) => (await publishSettings(await load(p))).mode,
    async publish(p, plan, mode, text) {
      const project = await load(p);
      const { deployKey } = await publishSettings(project);
      return publishCommit({ repo: project.repoPath, base: plan.base, sha: plan.sha, plan, mode, deployKey, agentsDir: hostRuntimePaths(project.projectId).workspace, ...text });
    },
  };
}

// ---------------------------------------------------------------- the host service's per-project passes

/** What a pass gets besides the project: the publisher when publishing is on (token and owner id set), else null. */
export interface PassContext {
  publisher: PublisherCore | null; log: (line: string) => void;
  /** Every project of this tick (set by runProjectPasses). */
  projects?: PublisherProject[];
  /** The runtime reads the passes of this tick share (set by runProjectPasses). */
  reads?: TickReads;
  /** Where slow work goes; absent: it runs inside the pass. */
  queue?: BackgroundQueue;
}

/** The server's slow work (docs/design/minions-server.md S1): one job at a time, next to the poll loop, so chat is answered meanwhile. */
export interface BackgroundQueue { add(job: () => Promise<void>): void; busy(): boolean }
export function backgroundQueue(log: (line: string) => void): BackgroundQueue {
  let tail = Promise.resolve();
  let open = 0;
  return {
    busy: () => open > 0,
    add(job) {
      open++;
      tail = tail.then(job).catch((e: unknown) => log(`host service: background work failed: ${redact((e as Error)?.message ?? String(e)).slice(0, 300)}`)).finally(() => { open--; });
    },
  };
}

/** One per-project step of the host service's minute pass (docs/design/multi-project.md "The host service"). */
export interface ProjectPass { name: string; run(project: PublisherProject, ctx: PassContext): Promise<void> }

/** Requests: asks about new publish and upgrade requests. Off (nothing to do) until `minions auth publisher` is done. */
export const publishPass: ProjectPass = {
  name: 'publish',
  run: async (project, ctx) => { if (ctx.publisher) await ctx.publisher.scanOne(project, ctx.reads); },
};

/** Team watch: keeps the projects marked by `minions start` running (src/host/autostart.ts). */
export const startPass: ProjectPass = autostartPass();

// Observations (docs/design/multi-project.md part 5): the host files a project's `observation` requests into the intake
// project's backlog. It writes there only through that runtime's CLI (`backlog create`, the bundle on stdin); the --key
// makes one task per request. Requests recorded by the terminal form (payload.via "terminal") are filed by that command
// only. A result of a task another project filed (payload.reportTo, part 6) goes to that project instead of the intake one,
// without a message in the chat.

export const NO_INTAKE = 'No intake project is set (minions defaults intake here)';
export const NO_REPORT_TARGET = 'report-to names no registered project';
/** Where an observation goes: the project its task reports to, else the intake project; else why there is none. */
export function observationTarget(projects: PublisherProject[], r: ChangeRequestView): { target?: PublisherProject; refusal: string } {
  const to = r.payload?.reportTo;
  return to === undefined ? { target: projects.find((p) => p.intake), refusal: NO_INTAKE } : { target: projects.find((p) => p.projectId === to), refusal: NO_REPORT_TARGET };
}
export interface ObservationDeps { projects(): Promise<PublisherProject[]>; handle(p: PublisherProject): Promise<Pick<RuntimeHandle, 'exec'> | null> }
type Exec = Pick<RuntimeHandle, 'exec'>;

const inRuntime = async <T>(h: Exec, args: string[], what: string, input?: string): Promise<T> => parseEnvelope<T>(await h.exec([...args, '--json'], input), what);
export const markIn = (h: Exec, id: string, status: 'applied' | 'rejected', detail: string) =>
  inRuntime(h, ['minions', 'settings', 'requests', 'mark', id, '--status', status, '--detail', detail.slice(0, 900)], `settings requests mark ${id}`);
/** One message in the source project's chat (dedup key per request: said once). */
const ackIn = (h: Exec, id: string, text: string) => inRuntime(h, ['minions', 'notify', 'enqueue', '--key', `observation:${id}`, '--kind', 'status'], 'notify enqueue', text);

/** Open observation requests the service files (proposed, not recorded by the terminal form). */
export async function openObservations(p: PublisherProject, h: Exec, reads?: TickReads): Promise<ChangeRequestView[]> {
  const d = parseEnvelope<{ requests?: ChangeRequestView[] }>(await readRuntime(reads, p, 'requests', h.exec), 'settings requests');
  return (Array.isArray(d.requests) ? d.requests : []).filter((r) => r?.kind === 'observation' && r.status === 'proposed' && r.payload?.via !== 'terminal');
}

export interface FiledTask { id: string; status?: string; description?: string }
/** `backlog create` of one observation in the target runtime, as an idea; `created: false`: the key's earlier task. */
export async function createObservation(ih: Exec, o: { key: string; title: string; labels: string[]; provenance?: string }, description: string): Promise<{ created: boolean; task: FiledTask }> {
  const r = await inRuntime<{ created?: boolean; task?: Partial<FiledTask> }>(ih, ['minions', 'backlog', 'create', '--key', o.key, '--title', o.title,
    ...o.labels.flatMap((l) => ['--label', l]), '--status', 'idea', ...(o.provenance ? ['--provenance', o.provenance] : []), '--description-file', '-'], 'backlog create', description);
  if (typeof r.task?.id !== 'string') throw new MinionsError('INTERNAL', 'backlog create: no task id in the answer');
  return { created: r.created !== false, task: r.task as FiledTask };
}

/** Files one request into the intake project (idempotent by the key), marks it applied and acks in the source thread. */
export async function fileObservation(source: PublisherProject, sh: Exec, intake: PublisherProject, ih: Exec, r: ChangeRequestView): Promise<string> {
  const bundle = typeof r.payload.bundle === 'string' && r.payload.bundle ? r.payload.bundle : `Observation: ${r.reason ?? '(no text)'}`;
  const label = displayText(source.name).replace(/[,\s]+/g, '-');
  const { task: { id: taskId } } = await createObservation(ih, { key: `obs-${source.projectId.slice(0, 8)}-${r.id}`,
    title: `Observation from ${label}: ${oneLine(displayText(r.reason ?? 'no text'), 80)}`, labels: ['observation', `source:${label}`] }, bundle);
  await markIn(sh, r.id, 'applied', `filed as ${taskId} in ${intake.name}`);
  if (r.payload.reportTo === undefined) await ackIn(sh, r.id, `Filed as ${taskId} in ${intake.name}`).catch(() => undefined);
  return taskId;
}

export const realObservationDeps = (): ObservationDeps => ({
  projects: () => realOps().projects(),
  handle: async (p) => runtimeHandle(await loadProjectJson(p.projectId)),
});

/** The observation pass: every open observation request of the project, filed into the intake project or refused. */
export function observationPass(deps: Partial<ObservationDeps> = {}): ProjectPass {
  const d = (): ObservationDeps => ({ ...realObservationDeps(), ...deps });
  return {
    name: 'observations',
    async run(project, ctx) {
      const o = d();
      const sh = await o.handle(project);
      if (!sh) return; // runtime down: read next pass
      const open = await openObservations(project, sh, ctx.reads);
      if (!open.length) return;
      const projects = await o.projects();
      for (const r of open) {
        try {
          const { target, refusal } = observationTarget(projects, r);
          if (!target) { await markIn(sh, r.id, 'rejected', refusal); if (r.payload.reportTo === undefined) await ackIn(sh, r.id, refusal).catch(() => undefined); continue; }
          const th = target.projectId === project.projectId ? sh : await o.handle(target);
          if (!th) { ctx.log(`host service: ${project.name}: observation ${r.id} waits: the ${target.intake ? 'intake ' : ''}project ${target.name} is not running`); continue; }
          ctx.log(`host service: ${project.name}: observation ${r.id} filed as ${await fileObservation(project, sh, target, th, r)} in ${target.name}`);
        } catch (e) {
          ctx.log(`host service: ${project.name}: observation ${r.id} not filed: ${redact((e as Error)?.message ?? String(e)).slice(0, 300)}`);
        }
      }
    },
  };
}

/** The hourly status collection, shared by the two fleet passes. */
const fleetCollection: FleetCollection = {};

/** The extension point: the passes the host service runs for every registered project, in this order, each minute. */
export const PROJECT_PASSES: readonly ProjectPass[] = [publishPass, sleepPass(), startPass, observationPass(), fileTasksPass(), fleetPass({}, fleetCollection), fleetWatchPass(fleetCollection), approvalPass(), updatePass()];

/** Runs every pass for every project, in order; a pass that throws is logged and never stops the others. */
export async function runProjectPasses(projects: PublisherProject[], passes: readonly ProjectPass[], ctx: PassContext): Promise<void> {
  const reads = tickReads();
  for (const project of projects) {
    for (const pass of passes) {
      try { await pass.run(project, { ...ctx, projects, reads }); } catch (e) {
        ctx.log(`host service: ${project.name}: ${pass.name} pass failed: ${redact((e as Error)?.message ?? String(e)).slice(0, 300)}`);
      }
    }
  }
}

// ---------------------------------------------------------------- the loop

export interface RunPublisherOptions {
  fetch?: Fetch;
  log?: (line: string) => void;
  signal?: AbortSignal;
  ops?: PublisherOps;
  /** Exit (PUBLISHER_RESTART_EXIT_CODE) when the installed CLI changes. */
  cliChanged?: () => boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The per-project passes (default PROJECT_PASSES). */
  passes?: readonly ProjectPass[];
}

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

/**
 * `minions settings requests serve`: the host service's process (the publisher service). Every POLL_REQUESTS_MS it runs
 * the per-project passes for every registered project. Publishing is off while no token or no owner id is set (one log
 * line, then a re-check each pass). Starts run in a background queue next to the loop. Exits when another publisher holds the lock (the supervisor retries), and with
 * PUBLISHER_RESTART_EXIT_CODE after a CLI reinstall, once that queue is empty. Returns the exit code.
 */
export async function runPublisher(o: RunPublisherOptions = {}): Promise<number> {
  const log = o.log ?? ((l: string) => process.stdout.write(`${new Date().toISOString()} ${l}\n`));
  const sleep = o.sleep ?? pause;
  await ensureDir(publisherPaths().dir, 0o700);
  const release = takePublisherLock();
  if (!release) { log('publisher: another publisher process holds the lock; exiting'); return 1; }
  const queue = backgroundQueue(log);
  const changed = o.cliChanged ?? cliChangeWatcher();
  const cliChanged = () => !queue.busy() && changed(); // an exit would cut a start short
  const startedAt = new Date().toISOString();
  const beat = async (state: Heartbeat['state'], detail: string, botId: string | null, projects: Heartbeat['projects'] = {}) =>
    writeHeartbeat({ version: 1, pid: process.pid, startedAt, at: new Date().toISOString(), state, detail, botId, sshAuthSock: !!process.env.SSH_AUTH_SOCK, projects }).catch(() => undefined);
  const ops = o.ops ?? realOps();
  const passes = o.passes ?? PROJECT_PASSES;
  let offLogged: string | null = null;
  try {
    for (;;) {
      if (o.signal?.aborted) return 0;
      if (cliChanged()) { log('publisher: the installed CLI changed; exiting for a restart on the new version'); return PUBLISHER_RESTART_EXIT_CODE; }
      let credError: string | null = null;
      const cred = await readPublisherToken().catch((e: unknown) => { credError = redact((e as Error).message); return null; });
      const { owner, group } = (await loadDefaults().catch(() => ({} as Awaited<ReturnType<typeof loadDefaults>>))).telegram ?? {};
      const onHub = !!cred && !!parseHubCredential(cred.token); // paired there: no owner id needed
      if (!cred || (!owner && !onHub)) {
        const why = credError ?? (!cred ? 'no publisher bot token (`minions auth publisher`)' : 'no owner id (`minions defaults set telegram.owner <id>`)');
        // One line per start (and per change of reason), never one per minute.
        if (offLogged !== why) { log(`host service: publishing is off: ${why}`); offLogged = why; }
        try { await runProjectPasses(await ops.projects(), passes, { publisher: null, log, queue }); } catch (e) { log(`host service: ${redact((e as Error)?.message ?? String(e))}`); }
        await beat('waiting', why, cred?.botId ?? null);
        await sleep(POLL_REQUESTS_MS, o.signal);
        continue;
      }
      offLogged = null;
      const ended = new AbortController();
      const code = await serve({ ended: ended.signal, token: cred.token, botId: cred.botId, ownerId: owner ? Number(owner) : -1, group: group ? Number(group) : null, log, sleep, signal: o.signal, fetch: o.fetch, ops, passes, queue, cliChanged, beat }).finally(() => ended.abort());
      if (code !== null) return code;
    }
  } finally { release(); }
}

async function serve(o: {
  /** Aborts when this call has returned. */
  ended: AbortSignal;
  token: string; botId: string; ownerId: number; group: number | null; log: (l: string) => void; sleep: (ms: number, s?: AbortSignal) => Promise<void>; signal?: AbortSignal; fetch?: Fetch;
  ops: PublisherOps; passes: readonly ProjectPass[]; queue: BackgroundQueue; cliChanged: () => boolean; beat: (state: Heartbeat['state'], detail: string, botId: string | null, projects?: Heartbeat['projects']) => Promise<void>;
}): Promise<number | null> {
  if (parseHubCredential(o.token)) return serveOnHub(o);
  const problem = o.group === null ? null : socketPathProblem();
  if (problem) { o.log(`publisher: not started: ${problem}`); await o.beat('error', problem, o.botId); return 1; }
  const bot: BotApiOptions = {
    token: o.token, fetch: o.fetch, sleep: o.sleep,
    errors: {
      auth: { message: 'The publisher bot token was rejected by Telegram (revoked or mistyped).', hint: 'Store it again with `minions auth publisher`.' },
      conflict: { message: 'Another process polls the publisher bot (Telegram getUpdates 409 Conflict), or a webhook is set.', hint: 'Stop the other publisher (another minions home on this or another machine), or remove the webhook.' },
    },
  };
  const api = new BotApi(bot);
  const hub = o.group === null ? null : new TopicHub({ group: o.group, ownerId: o.ownerId, log: o.log, token: o.token, fetch: o.fetch,
    sleep: o.sleep,
    tell: (chat, topic, text) => api.call('sendMessage', { chat_id: chat, message_thread_id: topic, text }) });
  for (const s of [o.ended, o.signal]) s?.addEventListener('abort', () => hub?.stop(), { once: true });
  try { return await poll(o, api, hub, hub ? new GeneralBot(bot, hub) : api); } finally { await hub?.close(); }
}

/** What differs between serving on the publisher's own bot and on telegram-hub. */
interface Transport {
  core: PublisherCore;
  /** The heartbeat's detail while it runs. */
  detail(): string;
  /** False: the stored credential or group changed, so it is served again from the start. */
  current(): Promise<boolean>;
  /** Before the project passes. */
  listen?(): Promise<void>;
  /** One long poll, and the handling of what it brought. */
  receive(): Promise<void>;
  /** Added to a rejected credential's heartbeat. */
  authHint?: string;
  /** A conflict waits this long and is no failure; unset: it backs off like any other error. */
  conflictWaitMs?: number;
  maxBackoffMs: number;
  /** An error after the stop signal is not logged. */
  quietStop?: boolean;
}

/** The loop body of both transports: the passes every POLL_REQUESTS_MS, then a long poll; errors back off. */
async function serveLoop(o: Parameters<typeof serve>[0], t: Transport): Promise<number | null> {
  const facts = authFacts(t.core);
  let nextScan = 0;
  let failures = 0;
  for (;;) {
    if (o.signal?.aborted) return 0;
    if (o.cliChanged()) { o.log('publisher: the installed CLI changed; exiting for a restart on the new version'); return PUBLISHER_RESTART_EXIT_CODE; }
    if (!(await t.current())) return null;
    try {
      await t.listen?.();
      // Also while Telegram or the hub is down: the teams are started and watched from here.
      if (Date.now() >= nextScan) {
        const projects = await o.ops.projects();
        await runProjectPasses(projects, o.passes, { publisher: t.core, log: o.log, queue: o.queue });
        nextScan = Date.now() + POLL_REQUESTS_MS;
        await o.beat('running', t.detail(), o.botId, await facts(projects));
      }
      await t.receive();
      failures = 0;
    } catch (e) {
      if (t.quietStop && o.signal?.aborted) return 0;
      const err = e as MinionsError;
      o.log(`publisher: ${redact(err.message ?? String(e))}`);
      if (err.code === 'AUTH_REQUIRED') { await o.beat('error', `${err.message}${t.authHint ?? ''}`, o.botId); await o.sleep(300_000, o.signal); return null; }
      if (err.code === 'CONFLICT') {
        await o.beat('conflict', err.message, o.botId);
        if (t.conflictWaitMs) { await o.sleep(t.conflictWaitMs, o.signal); continue; }
      }
      failures++;
      await o.sleep(Math.min(retryAfterMs(e) ?? 5000 * failures, t.maxBackoffMs), o.signal);
    }
  }
}

async function poll(o: Parameters<typeof serve>[0], api: BotApi, hub: TopicHub | null, bot: BotApi): Promise<number | null> {
  const core = new PublisherCore({ bot, ownerId: o.ownerId, chat: o.group ?? undefined, ops: o.ops, log: o.log });
  const offsetFile = new OffsetFile(publisherPaths().offsetJson, o.botId);
  let offset = await offsetFile.load().catch(() => undefined);
  await api.setMyCommands(hub ? GENERAL_MENU : [{ command: 'publish', description: 'Publish a project now: /publish <project>' }, { command: 'help', description: 'What this bot does' }]).catch(() => undefined);
  await core.moveQuestions();
  o.log(`publisher: serving bot ${o.botId} for owner ${o.ownerId}`);
  return serveLoop(o, {
    core,
    detail: () => `bot ${o.botId}${hub?.warning ? `; ${hub.warning}` : ''}`,
    // `/here`, `defaults unset telegram.group` or a migrated group: served again from the start.
    current: async () => (await loadDefaults().then((d) => (d.telegram?.group ? Number(d.telegram.group) : null), () => o.group)) === o.group,
    listen: async () => { await hub?.listen(); },
    conflictWaitMs: 60_000,
    maxBackoffMs: 120_000,
    receive: async () => {
      const updates = await api.getUpdates({ offset, timeoutSecs: LONG_POLL_SECS, allowed: hub ? HUB_UPDATES : ['message', 'callback_query'], signal: o.signal });
      // The projects' updates are on disk before the offset moves; when that fails, Telegram sends them again.
      const split = hub ? await hub.accept(updates) : { publisher: updates, general: [] };
      const next = nextOffset(offset, updates);
      if (next !== offset) { offset = next; await offsetFile.save(offset!); } // saved before handling: a crash never replays a press
      const failed = (u: TelegramUpdate) => (e: unknown) => o.log(`publisher: update ${u.update_id}: ${redact((e as Error).message)}`);
      for (const u of split.general) await handleGeneral(u, { core, queue: o.queue, api: bot, here: () => here(api, o.botId, u.message!.chat!.id) }).catch(failed(u));
      for (const u of split.publisher) {
        const group = hub ? null : hereGroup(u, o.ownerId);
        await (group === null ? core.handleUpdate(u) : here(api, o.botId, group).then((text) => api.sendMessage(group, text))).catch(failed(u));
      }
    },
  });
}

/** The same loop on telegram-hub: the hub owns the bot and the topics, so nothing is routed here (server-hub.ts). */
async function serveOnHub(o: Parameters<typeof serve>[0]): Promise<number | null> {
  const hub = new HubClient({ ...parseHubCredential(o.token)!, consumer: HUB_SERVER_CONSUMER, fetch: o.fetch as typeof fetch | undefined });
  const bot = new HubBot(hub);
  const core = new PublisherCore({ bot, ownerId: o.ownerId, chat: HUB_CHAT, ops: o.ops, log: o.log });
  await core.moveQuestions();
  let menu = false;
  o.log('publisher: serving on telegram-hub');
  return serveLoop(o, {
    core,
    detail: () => 'telegram-hub',
    current: publisherOnHub, // false: another credential was stored
    authHint: ' Run `minions auth publisher --hub` again.',
    maxBackoffMs: 60_000,
    quietStop: true,
    receive: async () => {
      if (!menu) { await hub.setCommands(GENERAL_MENU); menu = true; }
      for (const e of await hub.events(LONG_POLL_SECS, o.signal)) {
        await hub.ack([e.id]); // before handling: a crash never replays a tap
        const u = hubUpdate(e, o.ownerId);
        if (!u) continue;
        await (u.callback_query ? bot.tap(() => core.handleUpdate(u)) : handleGeneral(u, { core, queue: o.queue, api: null }))
          .catch((err: unknown) => o.log(`publisher: hub event ${e.id}: ${redact((err as Error).message)}`));
      }
    },
  });
}

/**
 * Per project: how a push would authenticate in this process, and the last problem (the heartbeat for doctor). The first
 * is read again when the project's config or git config changed, and every AUTH_FACTS_MS.
 */
function authFacts(core: PublisherCore): (projects: PublisherProject[]) => Promise<Heartbeat['projects']> {
  const cache = new Map<string, { auth: ReturnType<typeof pushAuthFacts>; seen: string; until: number }>();
  return async (projects) => {
    const out: Heartbeat['projects'] = {};
    for (const p of projects) {
      const project = p.project ?? await loadProjectJson(p.projectId).catch(() => null);
      if (!project) continue;
      const files = [projectConfigPath(project), projectPaths(p.projectId).configLocalJson, join(project.gitCommonDir, 'config')];
      const seen = (await Promise.all(files.map((f) => stat(f).then((s) => s.mtimeMs, () => 0)))).join();
      let facts = cache.get(p.projectId);
      if (!facts || facts.seen !== seen || Date.now() >= facts.until) {
        const deployKey = await publishSettings(project).then((s) => s.deployKey, () => null);
        facts = { auth: pushAuthFacts(await remoteUrlOf(project.repoPath).catch(() => null), publishEnv({}), deployKey), seen, until: Date.now() + AUTH_FACTS_MS };
        cache.set(p.projectId, facts);
      }
      out[p.projectId] = { auth: facts.auth, lastError: core.lastErrors.get(p.projectId) ?? null };
    }
    return out;
  };
}

// ---------------------------------------------------------------- the owner's terminal

export interface TerminalPublish { kind: 'publish'; request: ChangeRequestView; plan: PublishPlan; mode: PublishMode; result: PublishResult | null; checkout: string | null }
/** An upgrade request approved in the terminal (marked confirmed; null on a dry run). */
export interface TerminalUpgrade { kind: 'upgrade'; request: ChangeRequestView; approved: boolean }
export type TerminalApply = TerminalPublish | TerminalUpgrade;

/**
 * `minions settings requests apply <id>` on the host, the terminal twin of the publisher's poll: the kind's action
 * after the same checks. Publish: confirmed in the owner's terminal (no flag skips the question; `confirm` returns
 * null without a terminal), then pushed. Upgrade: marked confirmed (owner-approved) for the service's update pass or
 * `minions upgrade` on the host.
 */
export async function applyFromTerminal(project: ProjectJson, requestId: string, o: { confirm: (q: string) => Promise<boolean | null>; dryRun?: boolean; ops?: PublisherOps }): Promise<TerminalApply> {
  const ops = o.ops ?? realOps();
  const p: PublisherProject = { projectId: project.projectId, name: basename(project.repoPath), repoPath: project.repoPath, baseBranch: project.baseBranch, project };
  const open = await ops.requests(p);
  if (open === null) throw new MinionsError('PRECONDITION', 'The runtime is not reachable, so its requests cannot be read.', 'Run `minions start --no-attach` first.');
  const request = open.find((r) => r.id === requestId);
  if (!request) throw new MinionsError('NOT_FOUND', `No open request ${displayText(requestId)}.`, 'List them with `minions settings requests`.');
  if (request.kind === 'upgrade') {
    if (request.status !== 'proposed') throw new MinionsError('PRECONDITION', `Upgrade request ${requestId} is ${request.status}, not waiting for an approval.`, 'Run `minions upgrade` to apply it.');
    if (o.dryRun) return { kind: 'upgrade', request, approved: false };
    await ops.mark(p, requestId, 'confirmed', `${OWNER_APPROVED} in the host terminal; the host applies it`);
    return { kind: 'upgrade', request, approved: true };
  }
  const payload = publishPayloadOf(request.payload);
  if (!payload || payload.base !== project.baseBranch) throw new MinionsError('PRECONDITION', `Publish request ${requestId} is malformed or names another base branch.`);
  const prepared = await ops.prepare(p, payload.sha);
  if (!prepared.plan) throw new MinionsError('PRECONDITION', `cannot check what to publish: ${prepared.error ?? 'export failed'}`);
  const plan = prepared.plan;
  const mode = await ops.mode(p);
  if (plan.refusal) throw new MinionsError('PRECONDITION', `not published: ${plan.refusal.message}`, plan.refusal.code === 'fetch-failed' ? authHint(plan.remoteUrl) : undefined, { hits: plan.hits });
  if (o.dryRun) return { kind: 'publish', request, plan, mode, result: null, checkout: null };
  const q = `${promptText({ project: p.name, base: plan.base, sha: plan.sha, commits: plan.commits, tasks: payload.tasks, mode, summary: request.reason, subjects: plan.subjects, remoteUrl: plan.remoteUrl })}\n(y/N)`;
  const ok = await o.confirm(q);
  if (ok === null) throw new MinionsError('PRECONDITION', 'Publishing needs a confirmation in a terminal.', 'Run it in a terminal, or approve it in Telegram (the publisher bot).');
  if (!ok) throw new MinionsError('PRECONDITION', 'Not confirmed; nothing was pushed.');
  await ops.mark(p, requestId, 'confirmed', `approved by the owner in the host terminal for ${plan.sha}`);
  try {
    const result = await ops.publish(p, plan, mode, { title: request.reason ? oneLine(request.reason, 100) : `Publish ${plural(plan.commits, 'commit')} to ${plan.base}`, body: request.reason ?? '' });
    const detail = result.mode === 'direct' ? `pushed ${plan.sha} to origin/${plan.base}` : `pushed ${result.ref.replace(/^refs\/heads\//, '')}; pull request ${result.prUrl ?? '(no URL reported)'}${result.note ? `; ${result.note}` : ''}`;
    await ops.mark(p, requestId, 'applied', detail).catch(() => undefined);
    return { kind: 'publish', request, plan, mode, result, checkout: result.checkout ? (result.checkout.applied ? 'fast-forwarded' : result.checkout.reason) : null };
  } catch (e) {
    await ops.mark(p, requestId, 'failed', redact((e as Error).message).slice(0, 600)).catch(() => undefined);
    throw e;
  }
}

