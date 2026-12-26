// The fleet commands in the server's telegram-hub topic, called General (docs/design/minions-server.md S6): `new project`,
// `status`, `sleep`, `wake`, `update`, `publish` and `help`. No model reads it: any other text gets the command list.
// Only the owner's own messages come here (the hub's pairing).
// Nothing here changes a project's configuration.
import { redact } from '../core/output.js';
import type { BotMenuCommand, TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { findProject, realOps, type BackgroundQueue, type PublisherCore } from './publisher.js';
import { newProject } from './new-project.js';
import { realSleepDeps, sleepFromGeneral, wakeFromGeneral } from './sleep.js';
import { collectStatusAll, humanStatusAll, realStatusAllOps } from './status-all.js';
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
  'Commands in this topic, with or without the /:',
  'new project <name> - create a repository in the projects directory and start its team in a new topic',
  'new project <name> <path> - the same for a repository you already have',
  'status [project] - what every project, or one, is doing',
  'sleep <project> - let its workers and jobs finish, start nothing new, then stop the team',
  'wake <project> - start the team again',
  'update - update minions and every running project, once no worker runs',
  'publish [project] - ask now about publishing that project; without a name, the list',
  'help - this list',
  'Questions about publishing, upgrades and merges arrive here. To talk to a project, write in its topic.',
].join('\n');

const UPDATE = /^\/?update(?:@\w+)?$/i;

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

/** One message of the owner in the server's topic. A message without text is not a command. */
export async function handleGeneral(u: TelegramUpdate, o: { core: PublisherCore; queue: BackgroundQueue }): Promise<void> {
  const text = u.message?.text?.trim();
  if (!text) return;
  const create = /^\/?new(?:@\w+)?\s+project(?:\s+(.*))?$/is.exec(text);
  if (create) return o.core.notify(await newProject(create[1] ?? '', { deps: realSleepDeps(), queue: o.queue, tell: (t) => o.core.notify(t) }));
  const [, word, arg = ''] = /^\/?(status|sleep|wake|publish)(?:@\w+)?(?:\s+(.*))?$/is.exec(text) ?? [];
  const name = word?.toLowerCase();
  if (name === 'publish') return o.core.publishCommand(arg.trim());
  if (name === 'sleep' || name === 'wake') return o.core.notify(await sleepOrWake(name, arg.trim(), o));
  if (UPDATE.test(text)) {
    return o.core.notify(await updateFromGeneral(await realOps().projects()).catch((e: unknown) => `The update was not recorded: ${redact((e as Error)?.message ?? String(e)).slice(0, 300)}`));
  }
  await o.core.notify(redact(name ? await status(arg.trim()) : GENERAL_HELP));
}
