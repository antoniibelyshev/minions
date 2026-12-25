// `new project <name> [path]` in General (docs/design/minions-server.md S4): a repository, new or the owner's, becomes a
// project in the checkout layout with a topic of its own, and its team starts. `minions setup` shares createTopic().
//
// - check() reads only, so a refusal leaves no file behind.
// - <MINIONS_HOME>/service/new/<name>.json exists from the first write until the end. It tells a creation that failed
//   halfway from a folder or project of the owner's, so the same command goes on; every step skips what is done.
// - Nothing is ever deleted except that record.
import { mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type { BotApi } from '../../packages/telegram-channel/src/index.js';
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { ensureDir, readJsonIfExists, writeJson } from '../core/fsutil.js';
import { redact } from '../core/output.js';
import { hostRoot, projectPaths } from '../core/paths.js';
import { repoState } from '../runtime/team-base.js';
import { expandHome, loadDefaults, projectsDir } from './auth.js';
import { connectHubProject } from '../telegram/hub-client.js';
import { loadCredentialRefs, provisionTelegramToken, publisherOnHub } from './credentials.js';
import { discover, remoteUrlProblem } from './discovery.js';
import { runInit } from './install.js';
import type { BackgroundQueue } from './publisher.js';
import { gitCommonDir, loadRegistry, repoRoot, setAutostart, setTopic, topicIdOf } from './registry.js';
import { bootstrapRepo } from './repo-bootstrap.js';
import { isInside, realPathOf } from './runtime.js';
import type { SleepDeps } from './sleep.js';
import { parseEnvelope } from './transfer.js';

export const GOALS_QUESTION = 'What should this project achieve? Send one or more goals, for example `goal: ...`.';
const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const RecordSchema = z.object({ version: z.literal(1), path: z.string() }).strict();
const recordFile = (name: string) => join(hostRoot(), 'service', 'new', `${name}.json`);
const refuse = (message: string, hint?: string) => new MinionsError('PRECONDITION', message, hint);
const words = (e: unknown) => displayText(redact([(e as Error)?.message ?? String(e), (e as MinionsError)?.hint].filter(Boolean).join(' ')).slice(0, 600));

/** Whether the project talks through telegram-hub. */
export const projectOnHub = async (projectId: string): Promise<boolean> => !!(await loadCredentialRefs(projectId)).telegram?.botId.startsWith('hub:');

/**
 * Registers the team with telegram-hub: by its repository, or under `hubProject`, a name the owner chose. The hub knows a
 * project by its path, so a chosen name goes with the team's own directory: the repository's path may be an app's.
 */
export async function connectTeam(o: { projectId: string; repoPath: string; name: string; hubProject?: string }): ReturnType<typeof connectHubProject> {
  const team = { botId: (await loadCredentialRefs(o.projectId)).telegram?.botId };
  return connectHubProject(o.hubProject === undefined ? { name: o.name, path: o.repoPath, team } : { name: o.hubProject, path: projectPaths(o.projectId).dir, team });
}

/** The project's topic, created unless it has one, and where it is: in the bound group, or on telegram-hub (`api` null). */
export async function createTopic(api: Pick<BotApi, 'callRetry'> | null, projectId: string, name: string, hubProject?: string): Promise<string> {
  if (!api) {
    // A topic left from the group is given up with the new key (provisionTelegramToken).
    if (!(await projectOnHub(projectId)) || await topicIdOf(projectId) !== undefined) {
      const repoPath = (await loadRegistry()).projects[projectId]!.repoPath;
      const h = await connectTeam({ projectId, repoPath, name, hubProject });
      await provisionTelegramToken({ projectId, repoPath, token: h.credential });
      return `the topic ${h.project} in your chat with the hub's bot`;
    }
    return 'a topic of its own in your chat with the hub\'s bot'; // whose name on the hub may not be `name`
  }
  const group = (await loadDefaults()).telegram?.group;
  if (!group) throw refuse('No Telegram group is bound.', 'Send /here in the group\'s General topic.');
  let topicId = await topicIdOf(projectId);
  if (topicId === undefined) {
    const r = await api.callRetry('createForumTopic', { chat_id: Number(group), name: name.slice(0, 128) }) as { message_thread_id?: unknown } | null;
    if (typeof r?.message_thread_id !== 'number') throw refuse('Telegram gave no topic id.');
    await setTopic(projectId, topicId = r.message_thread_id);
  }
  return `https://t.me/c/${group.replace(/^-(100)?/, '')}/${topicId}`;
}

/** Everything that can refuse the command, without a write. `path`: where the repository is or will be. */
async function check(name: string, given?: string): Promise<{ path: string; resume: boolean }> {
  if (!NAME.test(name)) throw refuse('A name has 1 to 63 lower-case letters, digits, dots, dashes and underscores, and starts with a letter or digit.');
  const d = await loadDefaults();
  const missing = [...(d.claudeAuth ? [] : ['auth login']), ...(d.git?.name ? [] : ['git.name <name>']), ...(d.git?.email ? [] : ['git.email <email>'])];
  if (missing.length) throw refuse(`Something is not set. On the host, run ${missing.map((m) => `\`minions defaults set ${m}\``).join(' and ')}.`);
  if (!d.telegram?.group && !(await publisherOnHub())) throw refuse('No Telegram group is bound.', 'Send /here in the group\'s General topic.');

  const asked = given === undefined ? join(projectsDir(d), name) : expandHome(given);
  if (!isAbsolute(asked)) throw refuse('The path must start with / or ~/.');
  const path = given === undefined ? realPathOf(asked) : await realpath(asked).catch(() => { throw refuse(`There is no folder at ${asked}.`); });
  const home = realPathOf(hostRoot());
  if (isInside(path, home) || isInside(home, path)) throw refuse(`${path} and the minions home (${home}) must not contain each other.`);

  const resume = (await readJsonIfExists(recordFile(name), RecordSchema))?.path === path;
  let commonDir: string | undefined;
  if (given !== undefined) {
    const bad = await repoState(path, (await discover(path)).git.baseBranch);
    if (bad?.state === 'missing') throw refuse(`${path} is not a git repository.`, `\`new project ${name}\` creates a new one.`);
    if (bad) throw refuse(`${bad.message}.`, bad.state === 'no-branch' ? 'It needs that branch with at least one commit.' : bad.hint);
    const root = await repoRoot(path);
    if (root !== path) throw refuse(`${path} is a folder inside the repository ${root}.`, 'Send the path of the repository itself.');
    const remote = await remoteUrlProblem(path);
    if (remote) throw refuse(`${remote.message}.`, remote.hint);
    commonDir = await gitCommonDir(path);
  }
  for (const e of Object.values((await loadRegistry()).projects)) {
    const same = e.repoPath === path || e.gitCommonDir === commonDir;
    if (same ? !resume : basename(e.repoPath).toLowerCase() === name) throw refuse(`${basename(e.repoPath)} is already registered (${e.repoPath}).`);
  }
  if (given === undefined && !resume) {
    const files = (await readdir(path).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw refuse(`${path} cannot be used: ${e.code}.`); })).filter((f) => f !== '.DS_Store');
    if (files.includes('.git')) throw refuse(`${path} is already a git repository.`, `To register it, send \`new project ${name} ${path}\`.`);
    if (files.length) throw refuse(`${path} exists and is not empty.`);
  }
  return { path, resume };
}

type Tools = { api: Pick<BotApi, 'callRetry'> | null; deps: Pick<SleepDeps, 'start' | 'handle'> };
/** The steps after the check, in the design's order; returns the topic's link. */
async function create(name: string, path: string, isNew: boolean, o: Tools): Promise<string> {
  await ensureDir(join(hostRoot(), 'service'), 0o700);
  await writeJson(recordFile(name), { version: 1, path }, { mode: 0o600 });
  if (isNew) {
    const { git } = await loadDefaults();
    await mkdir(path, { recursive: true });
    await bootstrapRepo(path, { readme: { title: name, author: { name: git!.name!, email: git!.email! } } });
  }
  const { projectId } = (await runInit({ path, mode: 'independent', visibility: 'private', layout: 'checkout', yes: true, skipIntegrations: true })).plan;
  const link = await createTopic(o.api, projectId, name);
  await setAutostart(projectId, true);
  const r = await o.deps.start({ projectId, name, repoPath: path });
  if (!r.ok) throw refuse(r.asleep ? 'It was put to sleep before it started.' : `The team did not start: ${r.detail}`);
  const h = await o.deps.handle(projectId);
  if (!h) throw refuse('Its runtime is not prepared.');
  parseEnvelope(await h.exec(['minions', 'notify', 'enqueue', '--key', 'new-project:goals', '--kind', 'question', '--json'], GOALS_QUESTION), 'notify enqueue');
  await rm(recordFile(name), { force: true });
  return link;
}

/** `new project <name> [path]`: the answer. The work runs in the queue and its result is told. */
export async function newProject(args: string, o: Tools & { queue: BackgroundQueue; tell: (text: string) => Promise<void> }): Promise<string> {
  const [, name, given] = /^(\S+)(?:[^\S\n]+(\S.*))?$/.exec(args) ?? [];
  if (!name) return 'Send new project <name>, or new project <name> <path of an existing repository>.';
  const refused = (e: unknown) => `Not created: ${words(e)}`;
  let first: Awaited<ReturnType<typeof check>>;
  try { first = await check(name, given); } catch (e) { return refused(e); }
  o.queue.add(async () => {
    let path: string;
    try { ({ path } = await check(name, given)); } catch (e) { return o.tell(refused(e)); } // an earlier command may have ended meanwhile
    const folder = basename(path);
    await o.tell(await create(name, path, given === undefined, o).then(
      (link) => `${name} is ready: ${link}${folder === name ? '' : `\nCommands in General know it by its folder: ${displayText(folder)}.`}`,
      (e: unknown) => `${name} is not finished: ${words(e)}\nSend the same command again to go on from there.`));
  });
  return `${first.resume ? 'Going on with' : 'Creating'} ${name} in ${displayText(first.path)}. I tell you when its team runs.`;
}
