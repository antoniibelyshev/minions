// The General topic of the owner's group (docs/design/minions-server.md S2, S6): `/here` binds the group once, and
// `new project`, `status`, `sleep`, `wake`, `update`, `publish` and `help` are the fleet commands. No model reads General: any other text gets the command list.
// Only the owner's own messages come here (the hub's gate; hereGroup() applies the same one while no group is bound).
// Nothing here changes a project's configuration.
import { basename } from 'node:path';
import { displayText } from '../core/control-chars.js';
import { redact } from '../core/output.js';
import { BotApi, isForwarded, type BotApiOptions, type BotMenuCommand, type TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { loadDefaults, saveDefaults } from './auth.js';
import { findProject, realOps, type BackgroundQueue, type PublisherCore } from './publisher.js';
import { newProject } from './new-project.js';
import { loadRegistry } from './registry.js';
import { realSleepDeps, sleepFromGeneral, wakeFromGeneral } from './sleep.js';
import { collectStatusAll, humanStatusAll, realStatusAllOps } from './status-all.js';
import type { GroupMessage, TopicHub } from './topic-hub.js';
import { updateFromGeneral, updateState } from './update-pass.js';

export const GENERAL_MENU: BotMenuCommand[] = [
  { command: 'status', description: 'Every project, or one: /status <project>' },
  { command: 'sleep', description: 'Stop a team once its work has finished: /sleep <project>' },
  { command: 'wake', description: 'Start a team again: /wake <project>' },
  { command: 'update', description: 'Update minions and every running project' },
  { command: 'publish', description: 'Publish a project now: /publish <project>' },
  { command: 'help', description: 'The commands' },
];
export const GENERAL_HELP = [
  'Commands in General, with or without the /:',
  'new project <name> - create a repository in the projects directory and start its team in a new topic',
  'new project <name> <path> - the same for a repository you already have',
  'status [project] - what every project, or one, is doing',
  'sleep <project> - let its workers and jobs finish, start nothing new, then stop the team',
  'wake <project> - start the team again',
  'update - update minions and every running project, once no worker runs',
  'publish [project] - ask now about publishing that project; without a name, the list',
  'help - this list',
  '/here - check this group and the bot\'s rights',
  'Questions about publishing, upgrades and merges arrive here. To talk to a project, write in its topic.',
].join('\n');

/** The same list on telegram-hub: there is no group to check. */
const HUB_HELP = GENERAL_HELP.replace('Commands in General,', 'Commands in this topic,').replace(/^\/here.*\n/m, '');

const HERE = /^\/here(?:@\w+)?$/i;
const UPDATE = /^\/?update(?:@\w+)?$/i;

/** The bot in General: its sends and edits take their turn in the hub's queue, which also waits out a 429. */
export class GeneralBot extends BotApi {
  constructor(o: BotApiOptions, private readonly hub: TopicHub) { super(o); }
  override callRetry(method: string, body: Record<string, unknown>): Promise<unknown> { return this.hub.inGeneral(() => this.call(method, body)); }
}

/** The group in whose General the owner sent `/here`; null for every other update. */
export function hereGroup(u: TelegramUpdate, ownerId: number): number | null {
  const m: GroupMessage | undefined = u.message;
  if (!m?.chat || !['group', 'supergroup'].includes(m.chat.type ?? '') || m.from?.id !== ownerId || m.from.is_bot || m.sender_chat || isForwarded(m)) return null;
  if (m.is_topic_message && m.message_thread_id !== 1) return null;
  return HERE.test((m.text ?? '').trim()) ? m.chat.id : null;
}

/** `/here`: checks the group (a supergroup with Topics) and the bot (administrator, `can_manage_topics`), and binds the group when none is. */
export async function here(api: Pick<BotApi, 'call'>, botId: string, group: number): Promise<string> {
  const chat = await api.call('getChat', { chat_id: group }) as { type?: string; is_forum?: boolean; title?: string };
  const me = await api.call('getChatMember', { chat_id: group, user_id: Number(botId) }) as { status?: string; can_manage_topics?: boolean };
  const missing = [
    ...(chat.type === 'supergroup' && chat.is_forum === true ? [] : ['- Turn on Topics in the group\'s settings.']),
    ...(me.status !== 'administrator' ? ['- Make the bot an administrator with the right Manage Topics; every other right can stay off.']
      : me.can_manage_topics !== true ? ['- Give the bot the administrator right Manage Topics (can_manage_topics).'] : []),
  ];
  const d = await loadDefaults();
  const bound = d.telegram?.group;
  if (bound && bound !== String(group)) return 'Another group is bound. Run `minions defaults unset telegram.group` on the host first.';
  if (missing.length) return [bound ? 'This group is bound, but something is missing:' : 'Not bound yet. Something is missing:', ...missing, 'Then send /here again.'].join('\n');
  if (!bound) await saveDefaults({ ...d, telegram: { ...d.telegram, group: String(group) } });
  const members = await api.call('getChatMemberCount', { chat_id: group }).catch(() => null);
  const names = Object.values((await loadRegistry()).projects).map((e) => `- ${displayText(basename(e.repoPath))}`);
  return [
    `${bound ? 'Already bound to this group' : 'Bound to this group'}: ${displayText(chat.title ?? String(group))}. The bot is an administrator with Manage Topics.`,
    ...(typeof members === 'number' && members > 2 ? [`Warning: the group has ${members} members. Only you are heard, but everyone in it can read everything.`] : []),
    ...(names.length ? ['Projects:', ...names] : ['No projects are registered.']),
    'Send help for the commands.',
  ].join('\n');
}

async function status(arg: string): Promise<string> {
  const ops = realStatusAllOps();
  if (!arg) return [humanStatusAll(await collectStatusAll(ops)), await updateState(await realOps().projects())].filter(Boolean).join('\n');
  const project = findProject(await ops.projects(), arg, 'status');
  if (typeof project === 'string') return project;
  return humanStatusAll(await collectStatusAll({ ...ops, projects: async () => [project] })).split('\n')[0]!; // without the total
}

async function sleepOrWake(name: string, arg: string, o: { core: PublisherCore; queue: BackgroundQueue }): Promise<string> {
  if (!arg) return `Name the project: ${name} <project>.`;
  const project = findProject(await realStatusAllOps().projects(), arg, 'status');
  if (typeof project === 'string') return project;
  const d = realSleepDeps();
  return name === 'sleep' ? sleepFromGeneral(project, d) : wakeFromGeneral(project, d, o.queue, (text) => o.core.notify(text));
}

/** One message of the owner in General of the bound group, or in the server's topic on telegram-hub (`api` null). An edit or a message without text is not a command. */
export async function handleGeneral(u: TelegramUpdate, o: { core: PublisherCore; queue: BackgroundQueue; api: Pick<BotApi, 'callRetry'> | null; here?: () => Promise<string> }): Promise<void> {
  const text = u.message?.text?.trim();
  if (!text) return;
  const create = /^\/?new(?:@\w+)?\s+project(?:\s+(.*))?$/is.exec(text);
  if (create) return o.core.notify(await newProject(create[1] ?? '', { api: o.api, deps: realSleepDeps(), queue: o.queue, tell: (t) => o.core.notify(t) }));
  const [, word, arg = ''] = /^\/?(status|sleep|wake|publish)(?:@\w+)?(?:\s+(.*))?$/is.exec(text) ?? [];
  const name = word?.toLowerCase();
  if (name === 'publish') return o.core.publishCommand(arg.trim());
  if (name === 'sleep' || name === 'wake') return o.core.notify(await sleepOrWake(name, arg.trim(), o));
  if (UPDATE.test(text)) {
    return o.core.notify(await updateFromGeneral(await realOps().projects()).catch((e: unknown) => `The update was not recorded: ${redact((e as Error)?.message ?? String(e)).slice(0, 300)}`));
  }
  await o.core.notify(redact(name ? await status(arg.trim()) : o.here && HERE.test(text) ? await o.here() : o.api ? GENERAL_HELP : HUB_HELP));
}
