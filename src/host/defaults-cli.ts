// `minions defaults show|set|unset` (host only): <MINIONS_HOME>/defaults.json, the answers `minions init` takes instead
// of asking. Claude authorization reuses `minions auth set --global` (buildAuth); the runtime default is only shown.
import { basename } from 'node:path';
import { Argument, type Command } from 'commander';
import { action, globalOpts, requireMode } from '../core/cli-helpers.js';
import { MinionsError } from '../core/errors.js';
import { emit } from '../core/output.js';
import { defaultsPath, hostRoot } from '../core/paths.js';
import { AUTH_SET_METHODS, buildAuth } from './auth-cli.js';
import { DefaultsSchema, expandHome, loadDefaults, projectsDir, saveDefaults, summarize, type Defaults } from './auth.js';
import { intakeOf, loadRegistry, projectForPath, setIntake } from './registry.js';
import { isInside, realPathOf } from './runtime.js';

export const DEFAULT_KEYS = ['auth', 'git.name', 'git.email', 'telegram.owner', 'claude.configDir', 'projects.dir'] as const;
/** `telegram.group` is only removed here: the owner's `/here` in the group sets it, after its checks (general.ts). */
const UNSET_KEYS = [...DEFAULT_KEYS, 'telegram.group'] as const;
export type DefaultKey = (typeof DEFAULT_KEYS)[number];

export interface DefaultsView { path: string; auth: string | null; runtime: string | null; git: { name: string | null; email: string | null }; telegram: { owner: string | null; group: string | null }; claude: { configDir: string | null }; projects: { dir: string }; intake: string | null }

/** The intake project as `<name> (<repo path>)`, or null. */
const intakeName = async () => { const e = intakeOf(await loadRegistry().catch(() => ({ version: 1 as const, projects: {} })))?.[1]; return e ? `${basename(e.repoPath)} (${e.repoPath})` : null; };

const view = (d: Defaults, intake: string | null = null): DefaultsView => ({
  path: defaultsPath(),
  auth: d.claudeAuth ? `${d.claudeAuth.method}${d.claudeAuth.preset ? ` (preset ${d.claudeAuth.preset})` : ''}: ${summarize(d.claudeAuth).source}` : null,
  runtime: d.runtime ?? null,
  git: { name: d.git?.name ?? null, email: d.git?.email ?? null },
  telegram: { owner: d.telegram?.owner ?? null, group: d.telegram?.group ?? null },
  claude: { configDir: d.claude?.configDir ?? null },
  projects: { dir: projectsDir(d) },
  intake,
});

/** Sets (value) or removes (undefined) one default; validated before anything is written. */
export async function runDefaultsSet(key: string, value: string | undefined, deps: { home?: string } = {}): Promise<DefaultsView> {
  const keys: readonly string[] = value === undefined ? UNSET_KEYS : DEFAULT_KEYS;
  if (!keys.includes(key)) throw new MinionsError('INVALID_CONFIG', `Unknown default "${key}".`, `Use one of: ${keys.join(', ')}.`);
  const d = structuredClone(await loadDefaults());
  const k = key as DefaultKey;
  if (k === 'auth') {
    if (value === undefined) delete d.claudeAuth;
    else {
      try { d.claudeAuth = await buildAuth(value, [], {}, { home: deps.home }); } catch (e) {
        throw new MinionsError('INVALID_CONFIG', `auth ${value}: ${(e as Error).message}`, `Methods with a source or a command need their flags: \`minions auth set <method> --global ...\` (${AUTH_SET_METHODS.join(', ')}).`);
      }
    }
  } else {
    const [section, field] = k.split('.') as ['git' | 'telegram' | 'claude' | 'projects', string];
    const sec: Record<string, string> = { ...(d[section] ?? {}) };
    if (value === undefined) delete sec[field]; else sec[field] = k === 'projects.dir' || k === 'claude.configDir' ? expandHome(value.trim()) : value.trim();
    if (Object.keys(sec).length) (d as Record<string, unknown>)[section] = sec; else delete d[section];
  }
  const parsed = DefaultsSchema.safeParse(d);
  if (!parsed.success) throw new MinionsError('INVALID_CONFIG', `${key}: ${parsed.error.issues[0]?.message ?? 'invalid value'}.`);
  if (value !== undefined && k === 'projects.dir' && isInside(realPathOf(parsed.data.projects!.dir!), realPathOf(hostRoot()))) throw new MinionsError('INVALID_CONFIG', 'projects.dir: must not be inside the minions home.');
  await saveDefaults(parsed.data);
  return view(parsed.data, await intakeName());
}

export function formatDefaults(v: DefaultsView): string {
  const show = (x: string | null) => x ?? '(unset)';
  return [
    `Defaults for new projects (${v.path}):`,
    `  auth            ${show(v.auth)}`,
    `  runtime         ${show(v.runtime)}`,
    `  git.name        ${show(v.git.name)}`,
    `  git.email       ${show(v.git.email)}`,
    `  telegram.owner  ${show(v.telegram.owner)}`,
    `  telegram.group  ${show(v.telegram.group)}  (\`/here\` in the group; not needed on telegram-hub)`,
    `  claude.configDir  ${show(v.claude.configDir)}  (login method: every team without its own; recorded by \`minions start\`)`,
    `  projects.dir    ${v.projects.dir}  (\`new project\` in the server's telegram-hub topic, or in the group's General)`,
    `  intake          ${show(v.intake)}  (\`minions defaults intake here\`)`,
  ].join('\n');
}

export function registerDefaults(program: Command): Command {
  const df = program.command('defaults').description('Host-wide answers for `minions init`: Claude auth, git identity of agent commits, Telegram owner');
  const show = action(async (_o: unknown, cmd: Command) => {
    requireMode('host');
    emit(view(await loadDefaults(), await intakeName()), { json: globalOpts(cmd).json, human: formatDefaults });
  });
  df.action(show);
  df.command('show').description('Show the defaults new projects take and the intake project').action(show);
  df.command('intake').description('Mark the project of the current repository as the intake project: observations from every project are filed into its backlog')
    .addArgument(new Argument('<where>', 'here').choices(['here']))
    .action(action(async (_w: string, _o: unknown, cmd: Command) => {
      requireMode('host');
      await setIntake((await projectForPath(process.cwd())).projectId);
      emit(view(await loadDefaults(), await intakeName()), { json: globalOpts(cmd).json, human: formatDefaults });
    }));
  df.command('set').description('Set a default: auth <method>, git.name <name>, git.email <email>, telegram.owner <Telegram user id>, claude.configDir <directory>, projects.dir <directory>')
    .addArgument(new Argument('<key>', DEFAULT_KEYS.join(' | ')).choices([...DEFAULT_KEYS]))
    .argument('<value>')
    .action(action(async (key: string, value: string, _o: unknown, cmd: Command) => {
      requireMode('host');
      emit(await runDefaultsSet(key, value), { json: globalOpts(cmd).json, human: formatDefaults });
    }));
  df.command('unset').description('Remove a default')
    .addArgument(new Argument('<key>', UNSET_KEYS.join(' | ')).choices([...UNSET_KEYS]))
    .action(action(async (key: string, _o: unknown, cmd: Command) => {
      requireMode('host');
      emit(await runDefaultsSet(key, undefined), { json: globalOpts(cmd).json, human: formatDefaults });
    }));
  return df;
}
