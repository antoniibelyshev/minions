// `minions setup`: one guided command for the whole host-side setup (decision record:
// docs/design/bootstrap.md, "Guided setup").
//
// Order: init (mode first; Claude auth and git identity only when defaults.json does not answer them) -> Telegram (token + pairing guidance) -> host service (installed with or without a git remote; publishing through its bot, docs/design/autonomy.md Decision 17) -> agents (which harness does
// the work; src/host/harness-setup.ts) -> runtime start
// (container, or the host runtime), repository import, coordinator launch -> attach/pair instructions.
//
// - Reuses runInit (wizard, plan, apply), the credential provisioning of `auth telegram`, and (through
//   SetupRuntime) the start/import code of `minions start`.
// - Integration choices that differ from the project configuration (communication.channel, harnesses) go
//   into the host-only config.local.json, never into shared repo files. The mode decides local integration.
// - Secrets are read only through the non-echoing terminal prompt or from stdin (never argv), and never
//   appear in the result, the notes, or any prompt text.
import { basename } from 'node:path';
import { BotApi } from '../../packages/telegram-channel/src/index.js';
import { botLabel } from '../telegram/hub-client.js';
import { rm } from 'node:fs/promises';
import type { MinionsConfig, Mode } from '../config/schema.js';
import { MinionsError } from '../core/errors.js';
import { exists, readJsonIfExists, writeJson } from '../core/fsutil.js';
import { hostRuntimePaths, projectPaths } from '../core/paths.js';
import {
  backendLabel, provisionCodexKey, loadCredentialRefs, loadPublisherCredentialRef, provisionTelegramToken, publisherOnHub, readPublisherToken, telegramBotGuidance, type CredentialsJson, type Fetch,
} from './credentials.js';
import { run, type Runner } from '../core/exec.js';
import { HOST_GIT } from './discovery.js';
import { harnessStep } from './harness-setup.js';
import { loadDefaults } from './auth.js';
import { runDefaultsSet } from './defaults-cli.js';
import { enablePublishing, publisherBotGuidance, type EnablePublishingResult } from './publisher-cli.js';
import { installPublisherService, serviceHost, type ServiceResult } from './publisher-service.js';
import { formatPlan, runInit, type InitResult } from './install.js';
import { loadEffectiveConfig, loadProjectJson } from './project.js';
import { createTopic } from './new-project.js';
import { remoteUrlProblem } from './discovery.js';
import { findByCommonDir, gitCommonDir, loadRegistry, repoRoot, setAutostart, topicIdOf } from './registry.js';
import type { RuntimeKind } from './runtime.js';
import type { ImportResult } from './transfer.js';
import type { WizardIO } from './wizard.js';

/**
 * Runtime-side operations (container, or the host runtime), implemented by the CLI with the code of
 * `minions start` (fakes in tests).
 */
export interface SetupRuntime {
  /** Which runtime the project uses (default docker). */
  kind?(projectId: string): Promise<RuntimeKind>;
  containerRunning(projectId: string): Promise<boolean>;
  /** Builds the image if needed, materializes secrets, starts the container (idempotent compose up). */
  start(projectId: string): Promise<void>;
  repoPresent(projectId: string): Promise<boolean>;
  importRepo(projectId: string): Promise<ImportResult>;
  /** Installs the Telegram plugin when selected and starts the coordinator session detached. */
  launchCoordinator(projectId: string): Promise<{ action?: string; reason?: string } | null>;
  /** Human command that attaches a terminal to the coordinator. */
  attachCommand(projectId: string): string;
}

export interface SetupOptions {
  path: string;
  mode?: Mode;
  visibility?: 'shared' | 'private';
  /**
   * --config <file>: validated project configuration (same semantics as `minions init --config`). The
   * init wizard and the questions the file covers (keep/change, communication channel)
   * are skipped; token questions are still asked when interactive.
   */
  configFile?: string;
  /** --attach / --new-identity: forwarded to runInit (same semantics as `minions init`). */
  attach?: boolean;
  newIdentity?: boolean;
  /** --yes: non-interactive defaults (optional integrations off unless a token arrives on stdin). */
  yes: boolean;
  dryRun?: boolean;
  /** Prompts (required unless --yes or --dry-run). */
  io?: WizardIO;
  /** Tokens read from stdin by the CLI (never from argv). */
  tokens?: { telegram?: string };
  /** --hub-project: the team's name on telegram-hub (new-project.ts connectTeam). */
  hubProject?: string;
  runtime: SetupRuntime;
  runner?: Runner;
  fetch?: Fetch;
  /** Publishing (Decision 17): stores the publisher token and installs the service; keeps an installed one current. Faked in tests. */
  publisher?: SetupPublisher;
}

export interface SetupPublisher {
  enable(token: string, verify: boolean): Promise<EnablePublishingResult>;
  ensureService(): Promise<ServiceResult>;
}

const realPublisher = (o: Pick<SetupOptions, 'runner' | 'fetch'>): SetupPublisher => ({
  enable: (token, verify) => enablePublishing(token, { verify, runner: o.runner, fetch: o.fetch }),
  ensureService: () => installPublisherService(serviceHost()),
});

/** `publish` is the host service step (docs/design/multi-project.md "The host service") and `container` the host runtime step; the ids are kept for --json readers. */
export type StepId = 'init' | 'telegram' | 'publish' | 'harness' | 'container' | 'import' | 'coordinator';
/** How a step is named in the summary (the id stays in --json). */
export const STEP_LABELS: Partial<Record<StepId, string>> = { publish: 'host service', container: 'host runtime' };
export type StepStatus = 'done' | 'kept' | 'changed' | 'skipped' | 'failed' | 'deferred' | 'planned';
export interface SetupStep { id: StepId; status: StepStatus; detail: string; later?: string; lines?: string[] }

export interface SetupResult {
  dryRun: boolean;
  projectId: string;
  /** A project was already registered for this repository (rerun). */
  rerun: boolean;
  init: InitResult;
  steps: SetupStep[];
  /** Keys written to config.local.json by this run (empty when nothing changed). */
  localConfig: { path: string; changed: string[] };
  /** The container is running and the coordinator was launched. */
  ready: boolean;
  attach: string | null;
  /** `cd <repo> && minions start`: the attach command that works from any directory. */
  attachStart?: string;
  pairing: string[];
  nextSteps: string[];
}

async function choose<T extends string>(io: WizardIO, q: string, def: T, opts: readonly T[]): Promise<T> {
  for (let i = 0; i < 3; i++) {
    const a = (await io.ask(`${q} (${opts.join('/')})`, def)).trim().toLowerCase();
    const hit = opts.find((o) => o === a || o[0] === a);
    if (hit) return hit;
    io.info(`  choose one of: ${opts.join(', ')}`);
  }
  return def;
}

async function yesNo(io: WizardIO, q: string, def: boolean): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    const a = (await io.ask(`${q} (y/n)`, def ? 'y' : 'n')).trim();
    if (/^y(es)?$/i.test(a)) return true;
    if (/^no?$/i.test(a)) return false;
    io.info('  answer y or n');
  }
  return def;
}

const errMsg = (e: unknown, fallback: string) => (e instanceof MinionsError ? e.message : fallback);
/** The error message followed by its fix hint, so a failed answer says how to fix it. */
const errFix = (e: unknown, fallback: string) => (e instanceof MinionsError && e.hint ? `${e.message} ${e.hint}` : errMsg(e, fallback));
/** A wrong answer the user can correct at the prompt (bad format, rejected by Telegram, publisher's bot). */
const retryable = (e: unknown) => e instanceof MinionsError && ['INVALID_CONFIG', 'AUTH_REQUIRED', 'CONFLICT'].includes(e.code);
const TOKEN_TRIES = 3;

export const PAIRING_STEPS = [
  'Telegram pairing happens in the coordinator terminal (setup cannot approve it):',
  '  1. Attach to the coordinator and DM your bot on Telegram; it replies with a pairing code.',
  '  2. On the host run: minions telegram access pair <code>',
  '  3. Then lock access to the allowlist: minions telegram access policy allowlist (pair only yourself).',
];

/** POSIX shell quoting: plain paths stay as they are, anything else is single-quoted. */
export function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Commands printed by setup that work from any directory: `minions setup <repo>` takes the path; the
 * other commands resolve the project from the working directory, so they get a `cd <repo> &&` prefix.
 */
export function setupCommands(repoPath: string) {
  const q = shellQuote(repoPath);
  const setup = `\`minions setup ${q}\``;
  const inRepo = (c: string) => `\`cd ${q} && ${c}\``;
  return {
    setup, inRepo,
    later: {
      telegram: `Run ${setup} again (or ${inRepo('minions auth telegram')}) to connect a Telegram bot.`,
      container: `Run ${setup} again or ${inRepo('minions start')} to start the host runtime and attach the coordinator.`,
    },
  };
}

/** Registered project id for the repository containing `path`, or null. */
async function registeredProject(path: string): Promise<string | null> {
  try {
    const found = findByCommonDir(await loadRegistry(), await gitCommonDir(await repoRoot(path)));
    return found?.[0] ?? null;
  } catch { return null; }
}

/**
 * Why the import would refuse this repository (importRepo), or null. A repository the runtime already holds needs no
 * import, so a rerun on it goes on.
 */
async function shallowReason(path: string, priorId: string | null, runner: Runner = run): Promise<string | null> {
  if (priorId && await exists(hostRuntimePaths(priorId).repo)) return null;
  const r = await runner('git', [...HOST_GIT, 'rev-parse', '--is-shallow-repository'], { cwd: path, allowFailure: true, timeoutMs: 60_000 });
  return r.code === 0 && r.stdout.trim() === 'true' ? `${path}: this clone is shallow; run \`git fetch --unshallow\` and retry.` : null;
}

export async function runSetup(opts: SetupOptions): Promise<SetupResult> {
  const interactive = !opts.yes && !opts.dryRun && !!opts.io;
  if (!opts.yes && !opts.dryRun && !opts.io) {
    throw new MinionsError('PRECONDITION', 'setup needs a terminal for its questions.', 'Pass --yes to accept the defaults (optional integrations off), or --dry-run.');
  }
  // A piped token that is empty is an error, not "no integration": fail before anything is written.
  // The message never includes the input.
  if (opts.tokens?.telegram !== undefined && opts.tokens.telegram.trim() === '') {
    throw new MinionsError('PRECONDITION', '--telegram-token-stdin: no Telegram token was read from stdin (empty input); nothing was changed.',
      'Pipe the token as the first line of stdin, or omit --telegram-token-stdin.');
  }
  const io = opts.io;
  const say = (l: string) => io?.info(l);
  const steps: SetupStep[] = [];
  const step = (s: SetupStep) => { steps.push(s); return s; };

  // ---------------------------------------------------------------- 1. project (init wizard)
  const root = await repoRoot(opts.path).catch(() => null); // null: init creates the repository or refuses the path
  const remote = root && await remoteUrlProblem(root);
  if (remote) throw new MinionsError('PRECONDITION', `Not set up: ${remote.message}.`, remote.hint);
  const priorId = await registeredProject(opts.path);
  const shallow = await shallowReason(opts.path, priorId, opts.runner);
  if (shallow && !opts.dryRun) throw new MinionsError('PRECONDITION', shallow, 'Setup imports the full history of the base branch; nothing was written.');
  let reconfigure = false;
  if (priorId && interactive && !opts.configFile) {
    say(`minions is already set up for this repository (project ${priorId}).`);
    reconfigure = (await choose(io!, 'Project configuration: keep it or change it?', 'keep', ['keep', 'change'] as const)) === 'change';
  }
  if (interactive) say('\n== Project ==');
  // With a bound group, or a server on telegram-hub, a new project is one of the minions server's (new-project.ts): checkout layout and a topic.
  const onHub = await publisherOnHub();
  if (opts.hubProject !== undefined && !onHub) {
    throw new MinionsError('PRECONDITION', '--hub-project: the minions server is not on telegram-hub, so setup does not register the project there.', 'Omit it, and connect the project afterwards with `minions auth telegram --hub --hub-project <name>`.');
  }
  const group = onHub || !!(await loadDefaults()).telegram?.group;
  const init = await runInit({
    path: opts.path, mode: opts.mode, visibility: opts.visibility, yes: !interactive, dryRun: opts.dryRun,
    configFile: opts.configFile, attach: opts.attach, newIdentity: opts.newIdentity,
    io: interactive ? io : undefined, skipIntegrations: true, reconfigure, ...(group ? { layout: 'checkout' as const } : {}),
    runner: opts.runner, fetch: opts.fetch,
  });
  const projectId = init.plan.projectId;
  const written = init.applied ? init.applied.written.length + init.applied.removed.length : 0;
  step({ id: 'init', status: opts.dryRun ? 'planned' : priorId ? (reconfigure || opts.configFile ? 'changed' : 'kept') : 'done',
    detail: opts.dryRun ? `would install project ${projectId} (${init.plan.visibility}, ${init.plan.mode})`
      : `project ${projectId} (${init.plan.visibility}, ${init.plan.mode}); ${written} file(s) written, ${init.applied?.unchanged ?? 0} unchanged` });

  const cmds = setupCommands(init.plan.repoPath);
  const LATER = cmds.later;
  const refs = await loadCredentialRefs(projectId).catch((): CredentialsJson => ({ version: 1 }));
  const localPath = projectPaths(projectId).configLocalJson;

  if (opts.dryRun) {
    const conflicts = init.plan.writes.filter((w) => w.action === 'conflict').map((w) => w.path);
    const stops = [...(shallow ? [shallow] : []),
      ...(conflicts.length ? [`files not owned by minions are in the way: ${conflicts.join(', ')}. Move or delete them.`] : [])];
    return dryRunResult(init, steps, refs, priorId !== null, localPath, group && !priorId, stops);
  }
  const unused = (name: string) => `; the token piped with --${name}-token-stdin was not used (nothing was stored)`;

  const project = await loadProjectJson(projectId);
  let config: MinionsConfig = (await loadEffectiveConfig(project)).config;
  const localRaw = await readJsonIfExists<Record<string, unknown>>(localPath);
  const hadLocal = localRaw !== undefined;
  const localBefore = localRaw ?? {};
  const local: Record<string, unknown> = structuredClone(localBefore);
  const changed: string[] = [];
  const setLocal = (dotted: string, value: unknown) => {
    const keys = dotted.split('.');
    let cur = local;
    for (const k of keys.slice(0, -1)) { if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {}; cur = cur[k] as Record<string, unknown>; }
    cur[keys.at(-1)!] = value;
    if (!changed.includes(dotted)) changed.push(dotted);
  };

  // ---------------------------------------------------------------- 3. Telegram
  if (interactive) say('\n== Telegram ==');
  let channel = config.communication.channel;
  const tg = refs.telegram;
  const hostRuntime = (await opts.runtime.kind?.(projectId)) === 'host';
  // auto already means Telegram once a bot token is stored: storing one keeps auto.
  const telegramChannel = channel === 'auto' ? 'auto' : 'telegram';
  const onServer = !!project.layout && group;
  const had = onHub ? !!tg?.botId.startsWith('hub:') : await topicIdOf(projectId) !== undefined;
  if (onServer && (had || !opts.configFile || channel !== 'terminal')) { // a config file that selects the terminal is followed
    try {
      const cred = await readPublisherToken();
      if (!cred) throw new MinionsError('PRECONDITION', 'The bot of the group has no stored token.', 'Run `minions auth publisher`.');
      const errors = { auth: { message: 'Telegram rejected the token of the group\'s bot.', hint: 'Store it again with `minions auth publisher`.' }, conflict: { message: 'Another process polls the bot.', hint: 'Try again.' } };
      const folder = basename(project.repoPath);
      const api = onHub ? null : new BotApi({ token: cred.token, fetch: opts.fetch, errors });
      // The hub project at the repository's path may be an app's: the owner is asked for the team's own name.
      const topic = async (): Promise<string> => {
        for (let hubProject = opts.hubProject, i = 1; ; i++) {
          try { return await createTopic(api, projectId, folder, hubProject); } catch (e) {
            if (!onHub || !interactive || !(e instanceof MinionsError && e.code === 'CONFLICT') || i >= TOKEN_TRIES) throw e;
            say(`  ${e.message}`);
            hubProject = (await io!.ask('Name of the team\'s own telegram-hub project', `${folder}-minions`)).trim();
          }
        }
      };
      const link = await topic();
      if (!had) channel = telegramChannel;
      step({ id: 'telegram', status: had ? 'kept' : 'done', detail: `the project's topic: ${link}${opts.tokens?.telegram ? unused('telegram') : ''}` });
    } catch (e) {
      step({ id: 'telegram', status: 'failed', detail: `no Telegram topic: ${errFix(e, 'could not create it')}`, later: `Run ${cmds.setup} again.` });
    }
  } else if (hostRuntime) {
    step({ id: 'telegram', status: 'skipped', detail: `setup asks for no bot token; without a stored one the coordinator runs in the terminal${opts.tokens?.telegram ? unused('telegram') : ''}`,
      later: `Set up Telegram with ${cmds.inRepo('minions auth telegram')} (a bot of its own) or ${cmds.inRepo('minions auth telegram --hub')} (this machine's telegram-hub).` });
  } else {
    if (interactive) say('  Optional: talk to the coordinator from your phone through a Telegram bot of your own; without it you use the terminal.');
    type TgAction = 'keep' | 'change' | 'disable' | 'setup' | 'reuse' | 'skip';
    let action: TgAction;
    if (opts.tokens?.telegram) action = tg ? 'change' : 'setup';
    else if (channel !== 'terminal' && tg) {
      action = interactive ? await choose(io!, `Telegram is set up (bot ${tg.botId}${channel === 'auto' ? ', communication.channel auto' : ''}). Keep it, change the bot token, or disable Telegram?`, 'keep', ['keep', 'change', 'disable'] as const) : 'keep';
    } else if (!interactive) action = 'skip';
    else if (channel === 'telegram') {
      action = await yesNo(io!, 'Telegram is selected but no bot token is stored. Set up Telegram now?', false) ? 'setup' : 'skip';
    } else if (opts.configFile) action = 'skip'; // the config file selects the channel (terminal)
    else if (await yesNo(io!, 'Set up Telegram (talk to the coordinator through your own bot)?', false)) {
      action = tg && await yesNo(io!, `A bot token is already stored (${botLabel(tg.botId)}). Use it?`, true) ? 'reuse' : 'setup';
    } else action = 'skip';

    if (action === 'setup' || action === 'change') {
      for (const l of telegramBotGuidance()) say(`  ${l}`);
      try {
        const readToken = () => opts.tokens?.telegram ?? (io?.secret ? io.secret('Telegram bot token (input hidden): ')
          : (() => { throw new MinionsError('PRECONDITION', 'no terminal for a non-echoing prompt; pipe it with --telegram-token-stdin'); })());
        let token = await readToken();
        const verify = interactive ? await yesNo(io!, 'Check the token with Telegram now (Bot API getMe; sends it to api.telegram.org)?', false) : false;
        // A wrong token typed at the prompt is retried (the message says how to fix it); a piped one is not.
        const provision = async (): Promise<Awaited<ReturnType<typeof provisionTelegramToken>>> => {
          for (let i = 1; ; i++) {
            try {
              return await provisionTelegramToken({ projectId, token, repoPath: project.repoPath, verify, runner: opts.runner, fetch: opts.fetch });
            } catch (e) {
              if (opts.tokens?.telegram !== undefined || !interactive || !retryable(e) || i >= TOKEN_TRIES) throw e;
              say(`  ${errFix(e, 'could not store the token')} Try again (${TOKEN_TRIES - i} attempt(s) left).`);
              token = await readToken();
            }
          }
        };
        const r = await provision();
        channel = telegramChannel;
        step({ id: 'telegram', status: action === 'change' ? 'changed' : 'done',
          detail: `${botLabel(r.botId)} stored in ${backendLabel(r.backend)}; communication.channel ${channel}`,
          ...(r.warnings.length ? { lines: r.warnings.map((w) => `warning: ${w}`) } : {}) });
      } catch (e) {
        step({ id: 'telegram', status: 'failed', detail: `${errFix(e, 'could not store the token')}; nothing was stored, the coordinator stays terminal-only`, later: LATER.telegram });
      }
    } else if (action === 'reuse') {
      channel = telegramChannel;
      step({ id: 'telegram', status: 'changed', detail: `using the stored ${botLabel(tg!.botId)}; communication.channel ${channel}` });
    } else if (action === 'disable') {
      channel = 'terminal';
      step({ id: 'telegram', status: 'changed', detail: `communication.channel terminal; the bot token is kept (remove it with ${cmds.inRepo('minions auth telegram --remove')})`, later: LATER.telegram });
    } else if (action === 'keep') {
      step({ id: 'telegram', status: 'kept', detail: `${botLabel(tg!.botId)}; communication.channel ${channel}` });
    } else {
      step({ id: 'telegram', status: 'skipped', detail: channel === 'telegram' ? 'no bot token stored; the coordinator runs terminal-only' : 'terminal only', later: LATER.telegram });
    }
  }
  if (channel !== config.communication.channel) setLocal('communication.channel', channel);

  // ---------------------------------------------------------------- 4. host service and publishing (multi-project.md, autonomy.md Decision 17)
  if (interactive) say('\n== Host service and publishing ==');
  const owner = async () => (await loadDefaults().catch(() => ({} as Awaited<ReturnType<typeof loadDefaults>>))).telegram?.owner;
  const ownerBefore = await owner();
  step(await publishStep({ interactive, io, remoteUrl: project.remoteUrl, publisher: opts.publisher ?? realPublisher(opts), inRepo: cmds.inRepo }));

  // ---------------------------------------------------------------- 5b. agents (harnesses; agent-runtimes D8)
  if (interactive && !hostRuntime && !opts.configFile) say('\n== Agents ==');
  const h = await harnessStep({
    io: interactive && !opts.configFile ? io! : null, config, project, local, setLocal, hostRuntime,
    codexKeyStored: !!refs.codex, inRepo: cmds.inRepo, setupCmd: cmds.setup,
    storeCodexKey: async (token) => backendLabel((await provisionCodexKey({ projectId, token, repoPath: project.repoPath, runner: opts.runner })).backend),
  });
  step({ id: 'harness', ...h });

  // ---------------------------------------------------------------- record choices, regenerate derived files
  // The owner id stored by the publishing step is part of the project files too: regenerate now, so a rerun has nothing to apply.
  if (changed.length || await owner() !== ownerBefore) {
    if (changed.length) {
      await writeJson(localPath, local);
      try {
        config = (await loadEffectiveConfig(project)).config;
      } catch (e) {
        if (hadLocal) await writeJson(localPath, localBefore); else await rm(localPath, { force: true });
        throw e;
      }
    }
    // Same code path as a rerun of init: regenerates the plugin and runtime config with the new layer.
    await runInit({ path: opts.path, yes: true, skipIntegrations: true, runner: opts.runner, fetch: opts.fetch });
  }

  // ---------------------------------------------------------------- 6. container, import, coordinator
  if (interactive) {
    say(hostRuntime ? '\n== Host runtime ==' : '\n== Container ==');
    say(hostRuntime
      ? '  The agents run on this Mac as your user, in their own clone of the repository; the coordinator is the Claude session you talk to.'
      : '  The agents run in a Docker container on a copy of the repository\'s committed history; the coordinator is the Claude session you talk to.');
  }
  let ready = false;
  const start = !interactive || await yesNo(io!, hostRuntime
    ? 'Prepare the host runtime, clone the repository into its workspace, and set up the coordinator now?'
    : 'Build and start the container, import the repository, and launch the coordinator now?', true);
  if (!start) {
    step({ id: 'container', status: 'skipped', detail: 'host runtime not started', later: LATER.container });
  } else {
    try {
      const wasRunning = await opts.runtime.containerRunning(projectId);
      say(hostRuntime ? '  Preparing the host runtime (agents run as your macOS user)…' : '  Starting the container (the first run builds the runtime image; this can take a few minutes)…');
      await opts.runtime.start(projectId);
      step({ id: 'container', status: wasRunning ? 'kept' : 'done', detail: wasRunning ? 'already running; reused' : 'started' });

      if (await opts.runtime.repoPresent(projectId)) {
        const again = interactive && await yesNo(io!, `The repository is already imported. Import ${project.baseBranch} again (committed history only)?`, false);
        if (again) step(importStep(await opts.runtime.importRepo(projectId), 'changed'));
        else step({ id: 'import', status: 'kept', detail: `repository already imported; run ${cmds.inRepo('minions import')} to refresh it` });
      } else {
        say(`  Importing committed history of ${project.baseBranch} into the ${hostRuntime ? 'host runtime workspace' : 'container'}…`);
        step(importStep(await opts.runtime.importRepo(projectId), 'done'));
      }

      const c = await opts.runtime.launchCoordinator(projectId);
      step(c ? { id: 'coordinator', status: c.action === 'started' ? 'done' : 'kept', detail: `coordinator ${c.action ?? 'running'}${c.reason ? ` (${c.reason})` : ''}` }
        : { id: 'coordinator', status: 'failed', detail: 'coordinator sync failed (see the warning above)', later: `Run ${cmds.inRepo('minions start')} to launch and attach it.` });
      ready = !!c;
      if (c && onServer && (onHub ? !!(await loadCredentialRefs(projectId)).telegram : await topicIdOf(projectId) !== undefined)) await setAutostart(projectId, true); // the server keeps it running
    } catch (e) {
      const at: StepId = !steps.some((s) => s.id === 'container') ? 'container' : !steps.some((s) => s.id === 'import') ? 'import' : 'coordinator';
      step({ id: at, status: 'failed', detail: errFix(e, 'host runtime step failed'), later: LATER.container });
    }
  }

  const telegramOn = !hostRuntime && (config.communication.channel === 'telegram' || (config.communication.channel === 'auto' && !!(await loadCredentialRefs(projectId).catch((): CredentialsJson => ({ version: 1 }))).telegram));
  const login = (project.claudeAuth?.method ?? 'login') === 'login';
  const attach = start ? opts.runtime.attachCommand(projectId) : null;
  return {
    dryRun: false, projectId, rerun: priorId !== null, init, steps, localConfig: { path: localPath, changed }, ready,
    attach, attachStart: `cd ${shellQuote(init.plan.repoPath)} && minions start`, pairing: telegramOn ? PAIRING_STEPS : [],
    nextSteps: [
      ready ? `Attach to the coordinator: ${cmds.inRepo('minions start')} (or the command below); detach with Ctrl-b d, it keeps running.`
        : `Run ${cmds.inRepo('minions start')} to start the host runtime and attach the coordinator.`,
      ...(!login ? [] : hostRuntime ? ['The host runtime uses your existing Claude Code login on this Mac.']
        : ['First time only: log in to Claude inside the coordinator session with /login (your host login is not reused).']),
      ...(telegramOn ? PAIRING_STEPS : []),
      `Run ${cmds.inRepo('minions doctor')} to check readiness at any time; rerun ${cmds.setup} to keep or change any of these choices.`,
    ],
  };
}

/**
 * The host service (the publisher service, multi-project.md "The host service"): installed or kept current on every
 * run, with or without a git remote or a publisher token (publishing stays off until `minions auth publisher`). With a
 * remote and no publisher bot stored, publishing is offered (interactive): the owner's Telegram id when defaults do
 * not have it, then the token of a separate bot.
 */
async function publishStep(o: { interactive: boolean; io?: WizardIO; remoteUrl: string | null; publisher: SetupPublisher; inRepo: (c: string) => string }): Promise<SetupStep> {
  const later = `Run ${o.inRepo('minions auth publisher')} to publish approved work after your OK in Telegram.`;
  const ref = await loadPublisherCredentialRef().catch(() => null);
  const ensure = async (what: string, status?: StepStatus, stepLater = later): Promise<SetupStep> => {
    try {
      const s = await o.publisher.ensureService();
      return { id: 'publish', status: status ?? (s.action === 'unchanged' ? 'kept' : 'done'), detail: `service ${s.action}; ${what}`, later: stepLater, ...(s.warnings.length ? { lines: s.warnings.map((w) => `warning: ${w}`) } : {}) };
    } catch (e) {
      return { id: 'publish', status: 'failed', detail: `the host service could not be installed: ${errMsg(e, 'service install failed')}; ${what}`, later: `Rerun ${o.inRepo('minions setup')}, or run \`minions settings requests serve\` under a supervisor of your own.` };
    }
  };
  if (!o.remoteUrl) return ensure(`no git remote (origin): publishing is unavailable; approved work stays local (fetch it with ${o.inRepo('minions pull')})`, undefined, 'Add a remote (`git remote add origin <url>`) and rerun setup.');
  if (ref) return ensure(`publisher bot ${ref.botId}; approved publishes go to ${o.remoteUrl}`, 'kept');
  if (!o.interactive) return ensure(`publishing not set up: approved work is not pushed to ${o.remoteUrl}`);
  const io = o.io!;
  io.info('  Optional: approved work is pushed to your git remote only after you tap OK in Telegram (a separate publisher bot asks).');
  if (!await yesNo(io, `Publish approved work to ${o.remoteUrl} after your OK in Telegram (a separate publisher bot asks you; nothing is pushed without a tap)?`, true)) {
    return ensure(`publishing not set up; push by hand with ${o.inRepo('minions pull && git push')}`);
  }
  try {
    const defaults = await loadDefaults();
    if (!defaults.telegram?.owner) {
      const id = (await io.ask('Your numeric Telegram user id (only presses from this account count; @userinfobot tells you)', '')).trim();
      await runDefaultsSet('telegram.owner', id);
    }
    for (const l of publisherBotGuidance()) io.info(`  ${l}`);
    const token = io.secret ? await io.secret('Publisher bot token (input hidden): ') : (() => { throw new MinionsError('PRECONDITION', 'no terminal for a non-echoing prompt'); })();
    const verify = await yesNo(io, 'Check the token with Telegram now (Bot API getMe; sends it to api.telegram.org)?', false);
    const r = await o.publisher.enable(token, verify);
    return { id: 'publish', status: 'done', detail: `publisher bot ${r.token.botId} stored in ${backendLabel(r.token.backend)}; service ${r.service.action}; send /start to the bot from your Telegram account`,
      ...(r.warnings.length ? { lines: r.warnings.map((w) => `warning: ${w}`) } : {}) };
  } catch (e) {
    return { id: 'publish', status: 'failed', detail: `${errFix(e, 'could not set up publishing')}; nothing is pushed`, later };
  }
}

function importStep(r: ImportResult, status: StepStatus): SetupStep {
  return { id: 'import', status, detail: `${r.baseBranch} @ ${r.commit.slice(0, 12)}`, ...(r.warnings.length ? { lines: r.warnings.map((w) => `warning: ${w}`) } : {}) };
}

function dryRunResult(init: InitResult, steps: SetupStep[], refs: CredentialsJson, rerun: boolean, localPath: string, topic: boolean, stops: string[]): SetupResult {
  if (stops.length) { // the real run ends here, before anything is written: no later step is planned
    return {
      dryRun: true, projectId: init.plan.projectId, rerun, init, steps: [{ id: 'init', status: 'planned', detail: 'setup would stop here; nothing would be written', lines: stops }],
      localConfig: { path: localPath, changed: [] }, ready: false, attach: null, pairing: [],
      nextSteps: [`Setup would stop: ${stops.join(' ')}`, 'Fix this first, then rerun with --dry-run to check again.'],
    };
  }
  const would = (id: StepId, detail: string) => steps.push({ id, status: 'planned', detail });
  // The host runtime (as the real run, runSetup): no Telegram step, no Codex question, no container; the coordinator runs in the terminal.
  if (init.plan.runtime === 'host') {
    if (topic) would('telegram', 'would create the project\'s Telegram topic');
    else steps.push({ id: 'telegram', status: 'skipped', detail: 'setup asks for no bot token; without a stored one the coordinator runs in the terminal' });
    would('publish', 'would install or keep the host service current (also without a git remote; publishing stays off until a publisher bot is stored), and with a git remote offer Telegram-approved publishing');
    would('harness', 'would keep every worker on Claude Code (the host runtime has no process harnesses)');
    would('container', 'would prepare the host runtime (agents run as your macOS user)');
    would('import', 'would clone committed history of the base branch into the host runtime workspace unless already there');
    would('coordinator', 'would set up the coordinator; it starts in the terminal when you attach with `minions start`');
  } else {
    would('telegram', refs.telegram ? `${botLabel(refs.telegram.botId)} stored: would offer keep/change/disable` : 'would ask "Set up Telegram?" (default no); bot token entered without echo');
    would('publish', 'would install or keep the host service current (also without a git remote; publishing stays off until a publisher bot is stored), and with a git remote offer Telegram-approved publishing');
    would('harness', 'would ask "Which agent should do the work?" (default Claude Code; OpenAI Codex: OpenAI API key without echo, model, and in this version the read-only codex-reviewer stage after the Claude reviewer)');
    would('container', 'would build the image if needed and start the container (idempotent)');
    would('import', 'would import committed history of the base branch unless already imported');
    would('coordinator', 'would launch the coordinator detached and print how to attach and pair');
  }
  return {
    dryRun: true, projectId: init.plan.projectId, rerun, init, steps, localConfig: { path: localPath, changed: [] }, ready: false,
    attach: null, pairing: [], nextSteps: ['Rerun without --dry-run to apply.'],
  };
}

export function formatSetup(r: SetupResult): string {
  const L: string[] = [];
  if (r.dryRun) L.push(formatPlan(r.init.plan), '');
  L.push(`${r.dryRun ? 'Setup plan' : 'Setup summary'} for project ${r.projectId}${r.rerun ? ' (rerun: existing installation detected)' : ''}:`);
  for (const s of r.steps) {
    L.push(`  ${(STEP_LABELS[s.id] ?? s.id).padEnd(12)} ${s.status.padEnd(8)} ${s.detail}`);
    for (const l of s.lines ?? []) L.push(`               ${l}`);
    if (s.later && (s.status === 'skipped' || s.status === 'failed')) L.push(`               later: ${s.later}`);
  }
  if (r.localConfig.changed.length) L.push('', `Recorded in ${r.localConfig.path}: ${r.localConfig.changed.join(', ')}`);
  if (r.attach) L.push('', `Attach: ${r.attachStart ?? 'minions start'}   (or: ${r.attach})`);
  L.push('', 'Next steps:', ...r.nextSteps.map((s) => `  ${s}`));
  return L.join('\n');
}
