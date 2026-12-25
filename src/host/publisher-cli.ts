// `minions auth publisher` and the publishing step of `minions setup` (docs/design/autonomy.md Decision 17): store the
// host-wide publisher bot token and install (or restart) the publisher service; doctor's publishing checks.
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import type { Command } from 'commander';
import { botLabel, connectHubProject, hubDir, parseHubCredential } from '../telegram/hub-client.js';
import { ensureDir } from '../core/fsutil.js';
import { publisherPaths } from '../core/paths.js';
import { HUB_SERVER_PROJECT } from './server-hub.js';
import { action, globalOpts, requireMode } from '../core/cli-helpers.js';
import { MinionsError } from '../core/errors.js';
import { emit, redact } from '../core/output.js';
import { loadDefaults } from './auth.js';
import { BOTFATHER_URL, backendLabel, loadPublisherCredentialRef, provisionPublisherToken, readPublisherToken, removePublisherToken, type Fetch, type PublisherProvisionResult } from './credentials.js';
import type { Runner } from '../core/exec.js';
import { createTopic } from './new-project.js';
import type { ProjectJson } from './project.js';
import { pushAuthFacts, remoteUrlOf } from './publish.js';
import { publishSettings } from './publisher.js';
import { loadRegistry } from './registry.js';
import {
  installPublisherService, readHeartbeat, removePublisherService, serviceHost, serviceState, type ServiceHost, type ServiceResult,
} from './publisher-service.js';

/** Publisher bot creation steps. Contains no secret. */
export function publisherBotGuidance(): string[] {
  return [
    'Publishing: the team proposes, you approve each push with one tap in Telegram, and a host process does the push',
    '  with your git credentials. It uses a bot of its own, separate from every coordinator bot.',
    `Create a new bot: open ${BOTFATHER_URL}, send /newbot, and copy the token. Then /setjoingroups -> Disable.`,
    'Never reuse a coordinator bot: a coordinator token is readable by its agents, the publisher token never is.',
    'The token stays on this host (Keychain, Secret Service or a 0600 file); only the publisher process reads it.',
    'Afterwards send /start to the new bot from your own Telegram account, so it can message you.',
  ];
}

export interface EnablePublishingDeps {
  runner?: Runner;
  fetch?: Fetch;
  /** The service host (tests inject fakes). */
  host?: ServiceHost;
}

export interface EnablePublishingResult { token: PublisherProvisionResult; service: ServiceResult; owner: string | null; warnings: string[] }

/**
 * Gives every project with a topic in the group a telegram-hub key of its own instead: on the hub the server serves no
 * group. Before the switch, so a failure leaves each project served: by its topic, or by the hub without the server.
 * A project whose folder is missing (deleted, volume not mounted) does not block the switch: it keeps its topic.
 */
async function moveTopicsToHub(): Promise<{ moved: string[]; missing: string[] }> {
  const moved: string[] = [];
  const missing: string[] = [];
  for (const [id, e] of Object.entries((await loadRegistry()).projects)) {
    if (e.topicId === undefined) continue;
    if (!existsSync(e.repoPath)) { missing.push(e.repoPath); continue; }
    await createTopic(null, id, basename(e.repoPath)).catch((err: MinionsError) => {
      throw new MinionsError('PRECONDITION', `The minions server was not switched to telegram-hub: ${e.repoPath} has a topic in the Telegram group and could not move to the hub: ${err.message}`,
        `${err.hint ? `${err.hint} ` : ''}${moved.length ? `Already moved, restart their teams with \`minions down && minions start\`: ${moved.join(', ')}. ` : ''}Then run \`minions auth publisher --hub\` again. If you no longer use that project, run \`minions uninstall\` in it first.`);
    });
    moved.push(e.repoPath);
  }
  return { moved, missing };
}

/** Stores the token (refusing a coordinator bot) and installs or restarts the publisher service. With a hub key, the projects' topics move first. */
export async function enablePublishing(token: string, o: { verify?: boolean } & EnablePublishingDeps = {}): Promise<EnablePublishingResult> {
  const { moved, missing } = parseHubCredential(token) ? await moveTopicsToHub() : { moved: [], missing: [] };
  const r = await provisionPublisherToken({ token, verify: o.verify, runner: o.runner, fetch: o.fetch });
  const service = await installPublisherService(o.host ?? serviceHost(), { restart: true });
  const owner = (await loadDefaults().catch(() => ({} as Awaited<ReturnType<typeof loadDefaults>>))).telegram?.owner ?? null;
  const warnings = [...r.warnings, ...service.warnings,
    ...moved.map((p) => `${p} moved from its topic in the Telegram group to telegram-hub: if its team is running, run \`minions down && minions start\` there, or it stays silent`),
    ...missing.map((p) => `${p} does not exist, so that project was not moved to telegram-hub: if the folder comes back, run \`minions auth telegram --hub\` in it, or the project stays silent`)];
  if (!owner && !r.botId.startsWith('hub:')) warnings.push('no Telegram owner id is set, so the publisher accepts no one yet: `minions defaults set telegram.owner <your numeric Telegram user id>` (ask @userinfobot)');
  return { token: r, service, owner, warnings };
}

export function formatEnable(r: EnablePublishingResult): string {
  if (r.token.botId.startsWith('hub:')) return [
    `The minions server uses telegram-hub; its key is in ${backendLabel(r.token.backend)}.`,
    `Server: ${r.service.action}${r.service.path ? ` (${r.service.path})` : ''}.`,
    ...r.warnings.map((w) => `warning: ${w}`),
    `Its topic is "${HUB_SERVER_PROJECT}", in your chat with the hub's bot. Send help in it for the commands (from outside it: /${HUB_SERVER_PROJECT} help); publish questions arrive there too.`,
  ].join('\n');
  return [
    `Stored the publisher bot token for bot ${r.token.botId} in ${backendLabel(r.token.backend)}.`,
    r.token.verification ? `Verification: ${r.token.verification.status} - ${r.token.verification.detail}` : 'Not checked with Telegram (pass --verify to call getMe).',
    `Publisher service: ${r.service.action}${r.service.path ? ` (${r.service.path})` : ''}.`,
    ...r.warnings.map((w) => `warning: ${w}`),
    'Next: send /start to the publisher bot from your Telegram account. Publish requests then arrive there by themselves; /publish <project> asks at any time.',
  ].join('\n');
}

export interface AuthPublisherIO {
  readSecret: (prompt: string) => Promise<string>;
  readStdin: () => Promise<string>;
  say: (json: boolean, line: string) => void;
}

/** `minions auth publisher [--stdin] [--verify] [--remove]` (host-wide; any directory). */
export function registerAuthPublisher(auth: Command, io: AuthPublisherIO): Command {
  return auth.command('publisher')
    .description('Store the host-wide publisher bot token (Telegram-approved publishing; prompted without echo) and install the publisher service')
    .option('--stdin', 'read the token from piped stdin instead of the terminal prompt')
    .option('--verify', 'check the token with the Telegram Bot API (getMe) before storing it')
    .option('--hub', 'use the telegram-hub service of this machine instead of a bot of its own')
    .option('--remove', 'delete the stored token and remove the publisher service')
    .option('--dry-run', 'show the guidance and what would be installed')
    .action(action(async (o: { stdin?: boolean; verify?: boolean; hub?: boolean; remove?: boolean }, cmd: Command) => {
      requireMode('host');
      const { json, dryRun } = globalOpts(cmd);
      if (o.remove) {
        if (dryRun) { emit({ dryRun: true }, { json, human: () => 'Would remove the publisher bot token and the publisher service.' }); return; }
        const service = await removePublisherService(serviceHost());
        const ref = await loadPublisherCredentialRef().catch(() => null);
        const token = await removePublisherToken();
        const removed = !token.removed ? 'No publisher bot token was stored.'
          : ref?.botId.startsWith('hub:') ? `Removed the publisher's key for ${botLabel(ref.botId)} (${token.backend}). The hub project "${HUB_SERVER_PROJECT}" and its key stay registered in telegram-hub.`
            : `Removed the publisher bot token (${token.backend}).`;
        emit({ token, service }, { json, human: () => `${removed} Publisher service: ${service.action}.` });
        return;
      }
      if (o.hub) {
        if (o.stdin || o.verify) throw new MinionsError('PRECONDITION', '--hub takes the key from telegram-hub: it does not go with --stdin or --verify.');
        if (dryRun) { emit({ dryRun: true, hub: hubDir() }, { json, human: () => `Would register the minions server as "${HUB_SERVER_PROJECT}" with telegram-hub (${hubDir()}), store its key in place of a bot token, move the projects that have a topic in a Telegram group to the hub, and install the service.` }); return; }
        const path = publisherPaths().dir;
        await ensureDir(path, 0o700);
        const h = await connectHubProject({ name: HUB_SERVER_PROJECT, path });
        const r = await enablePublishing(h.credential);
        if (!h.paired) r.warnings.push('telegram-hub is not paired with your Telegram account yet: run `telegram-hub setup`');
        emit(r, { json, human: formatEnable });
        return;
      }
      const guidance = publisherBotGuidance();
      if (dryRun) { emit({ dryRun: true, guidance }, { json, human: () => guidance.join('\n') }); return; }
      io.say(json, guidance.join('\n'));
      const token = o.stdin ? await io.readStdin()
        : process.stdin.isTTY ? await io.readSecret('Publisher bot token (input hidden): ')
          : (() => { throw new MinionsError('PRECONDITION', 'No terminal to prompt for the token.', 'Run in a terminal, or pipe it: `minions auth publisher --stdin < token-file`.'); })();
      const r = await enablePublishing(token, { verify: !!o.verify });
      emit(r, { json, human: formatEnable });
    }));
}

// ---------------------------------------------------------------- doctor

export interface PublishCheck { name: string; status: 'ok' | 'warn' | 'unavailable'; detail: string; hint?: string }

/** The server writes a heartbeat about once a minute; a pass over many projects, or a rejected token, can take minutes. */
const HEARTBEAT_STALE_MINUTES = 10;
const LOG_HINT = 'Check the service log: <MINIONS_HOME>/publisher/publisher.log (macOS) or `journalctl --user -u minions-publisher` (Linux).';

/** Doctor's host-wide checks of the minions server, independent of any project. Never 'fail': the server is optional. */
export async function serverChecks(host: ServiceHost = serviceHost(), now = Date.now()): Promise<PublishCheck[]> {
  const svc = await serviceState(host);
  const absent = svc.active === null; // never installed: optional, so not a warning
  const out: PublishCheck[] = [{ name: 'server.service', status: svc.active === 'running' ? 'ok' : absent ? 'unavailable' : 'warn', detail: svc.detail,
    ...(svc.active === 'running' ? {} : { hint: 'Run `minions start` outside a repository to install and start the minions server.' }) }];

  const hb = await readHeartbeat();
  if (!hb) out.push({ name: 'server.heartbeat', status: absent ? 'unavailable' : 'warn', detail: 'none: the server has not reported yet', ...(absent ? {} : { hint: LOG_HINT }) });
  else {
    const minutes = Math.floor((now - Date.parse(hb.at)) / 60_000);
    const ok = hb.state === 'running' && minutes <= HEARTBEAT_STALE_MINUTES;
    out.push({ name: 'server.heartbeat', status: ok ? 'ok' : 'warn', detail: `last ${hb.at} (${minutes} min ago): ${hb.state}${hb.detail ? `, ${hb.detail}` : ''}`, ...(ok ? {} : { hint: LOG_HINT }) });
  }

  const ref = await loadPublisherCredentialRef().catch(() => null);
  let problem = 'none stored';
  const token = await readPublisherToken(host.runner).catch((e: unknown) => { problem = redact((e as Error).message).split('\n')[0]!; return null; });
  if (ref && !token && problem === 'none stored') problem = `recorded for ${botLabel(ref.botId)}, but missing from ${backendLabel(ref.backend)}`;
  const onHub = !!ref?.botId.startsWith('hub:');
  out.push(token && ref ? { name: 'server.credential', status: 'ok', detail: `${botLabel(ref.botId)}, in ${backendLabel(ref.backend)}` }
    : { name: 'server.credential', status: absent && !ref ? 'unavailable' : 'warn', detail: problem,
      hint: onHub ? 'Run `minions auth publisher --hub`.' : 'Run `minions auth publisher` (a bot of its own) or `minions auth publisher --hub` (telegram-hub).' });

  if (onHub) out.push({ name: 'server.mode', status: 'ok', detail: `telegram-hub (topic "${HUB_SERVER_PROJECT}")` });
  else if (!ref) out.push({ name: 'server.mode', status: 'unavailable', detail: 'not chosen: no credential' });
  else {
    const { owner, group } = (await loadDefaults().catch(() => ({} as Awaited<ReturnType<typeof loadDefaults>>))).telegram ?? {};
    out.push({ name: 'server.mode', status: owner ? 'ok' : 'warn', detail: `own bot; owner ${owner ?? '(unset)'}; group ${group ?? '(none bound: private chat)'}`,
      ...(owner ? {} : { hint: 'Set your numeric Telegram user id: `minions defaults set telegram.owner <id>`; until then the server accepts no one.' }) });
  }
  return out;
}

/**
 * Doctor's publishing checks for one project: the remote, the bot token, the owner id, the service, and whether the
 * running publisher can authenticate a push (from its heartbeat: what the service process itself sees). Never 'fail':
 * publishing is optional and local work goes on without it.
 */
export async function publishingChecks(project: ProjectJson, deps: { host?: ServiceHost; runner?: Runner } = {}): Promise<PublishCheck[]> {
  const out: PublishCheck[] = [];
  const remote = await remoteUrlOf(project.repoPath, deps.runner).catch(() => null);
  if (!remote) {
    out.push({ name: 'publish', status: 'unavailable', detail: 'no git remote "origin" in your checkout: publishing is unavailable; work stays local (`minions pull`)', hint: 'Add one with `git remote add origin <url>`, then rerun `minions setup`.' });
    return out;
  }
  const settings = await publishSettings(project).catch(() => ({ mode: 'direct' as const, deployKey: null }));
  const ref = await loadPublisherCredentialRef().catch(() => null);
  const owner = (await loadDefaults().catch(() => ({} as Awaited<ReturnType<typeof loadDefaults>>))).telegram?.owner ?? null;
  if (!ref) {
    out.push({ name: 'publish', status: 'warn', detail: `not set up: approved work is not pushed to ${remote} (publish.mode ${settings.mode})`, hint: 'Run `minions auth publisher` (a separate bot from BotFather), or keep publishing by hand: `minions pull && git push`.' });
    return out;
  }
  const onHub = ref.botId.startsWith('hub:'); // the hub is paired with the owner
  const authCommand = `minions auth publisher${onHub ? ' --hub' : ''}`; // without --hub it asks for a bot token
  out.push({ name: 'publish', status: owner || onHub ? 'ok' : 'warn', detail: `publisher ${botLabel(ref.botId)} (${backendLabel(ref.backend)}); owner ${owner ?? '(unset)'}; publish.mode ${settings.mode}; remote ${remote}`,
    ...(owner || onHub ? {} : { hint: 'Set your numeric Telegram user id: `minions defaults set telegram.owner <id>`; until then the publisher accepts no one.' }) });
  const host = deps.host ?? serviceHost({ runner: deps.runner });
  const svc = await serviceState(host);
  out.push({ name: 'publish.service', status: svc.active === 'running' ? 'ok' : 'warn', detail: svc.detail, ...(svc.active === 'running' ? {} : { hint: `Run \`${authCommand}\` again to (re)install and start it.` }) });
  const hb = await readHeartbeat();
  if (!hb) {
    out.push({ name: 'publish.auth', status: 'warn', detail: 'the publisher has not reported yet (no heartbeat)', hint: LOG_HINT });
    return out;
  }
  if (hb.state !== 'running') out.push({ name: 'publish.process', status: 'warn', detail: `publisher ${hb.state}: ${hb.detail} (at ${hb.at})` });
  const facts = hb.projects[project.projectId]?.auth ?? pushAuthFacts(remote, { SSH_AUTH_SOCK: hb.sshAuthSock ? 'set' : undefined }, settings.deployKey);
  out.push({ name: 'publish.auth', status: facts.ok ? 'ok' : 'warn', detail: `as the publisher service sees it: ${facts.detail}`,
    ...(facts.ok ? {} : { hint: `Under launchd/systemd the service may not see your ssh-agent: load your key into the session agent, rerun \`${authCommand}\` from a shell whose SSH_AUTH_SOCK is a stable socket, or set a repo-scoped deploy key: \`minions settings set publish.deployKey <absolute path>\`.` }) });
  const last = hb.projects[project.projectId]?.lastError;
  if (last) out.push({ name: 'publish.last', status: 'warn', detail: `last problem: ${last}` });
  return out;
}
