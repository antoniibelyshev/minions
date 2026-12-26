// The coordinator launch: its tool list and settings, and the permission mode (task-70: Claude Code 2.1.292 lists `manual`
// instead of `default` for --permission-mode; the choices are parsed from both --help formats).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { validateConfig } from '../../src/config/resolve.js';
import { COORDINATOR_DISALLOWED_TOOLS, COORDINATOR_REQUIRED_TOOLS, isRequiredCoordinatorTool } from '../../src/config/coordinator-tools.js';
import type { RunResult } from '../../src/core/exec.js';
import {
  buildClaudeCommand, coordinatorDisallowedTools, coordinatorSettings, decidePermissionMode, permissionModesNeeded, probeRuntime, type Runner,
} from '../../src/runtime/coordinator.js';
import { parsePermissionModes } from '../../src/runtime/permission-modes.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { defaults, writeProjectFacts } from '../helpers.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const savedEnv = { ...process.env };
beforeEach(() => { process.env.MINIONS_RUNTIME = 'host'; });
afterEach(() => { for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]; Object.assign(process.env, savedEnv); });

function paths() {
  const root = mkdtempSync(join(tmpdir(), 'minions-tools-'));
  dirs.push(root);
  mkdirSync(join(root, 'plugin'), { recursive: true });
  writeFileSync(join(root, 'plugin', 'coordinator.md'), 'coordinator prompt\n');
  process.env.MINIONS_CONFIG = join(root, 'runtime', 'config.json');
  writeProjectFacts(process.env.MINIONS_CONFIG);
  return runtimePaths({ ...process.env, MINIONS_PLUGIN_DIR: join(root, 'plugin'), MINIONS_STATE_DIR: join(root, 'state'), MINIONS_WORKSPACE: join(root, 'ws'), MINIONS_SECRETS_DIR: join(root, 'secrets') });
}
const withCoord = (coordinator: NonNullable<MinionsConfig['coordinator']>): MinionsConfig => ({ ...defaults(), coordinator });
const valueOf = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

describe('coordinator startup trim: tools', () => {
  it('the default list removes the unused built-ins and none of the tools the coordinator needs', () => {
    expect(COORDINATOR_DISALLOWED_TOOLS).toEqual(expect.arrayContaining(['Artifact', 'DesignSync', 'Workflow', 'CronCreate', 'Monitor', 'ScheduleWakeup', 'NotebookEdit', 'EnterWorktree', 'EnterPlanMode', 'WebSearch', 'WebFetch', 'SendFeedback']));
    for (const t of COORDINATOR_DISALLOWED_TOOLS) expect(isRequiredCoordinatorTool(t)).toBe(false);
    for (const t of ['Agent', 'SendMessage', 'Bash', 'Read', 'Edit', 'Write', 'Skill', 'AskUserQuestion', 'TaskStop', 'PushNotification', 'ListAgents']) {
      expect(COORDINATOR_REQUIRED_TOOLS).toContain(t);
    }
    expect(isRequiredCoordinatorTool('mcp__plugin_telegram_telegram__reply')).toBe(true);
    expect(isRequiredCoordinatorTool('Bash(git push *)')).toBe(true);
  });

  it('passes the default list as one --disallowedTools value before --settings', async () => {
    const { args } = await buildClaudeCommand(defaults(), paths(), { telegram: true, channelServer: { command: 'minions', launchId: 'l', tokenFile: '/t', stateDir: '/s' }, startupPrompt: 'go' });
    expect(valueOf(args, '--disallowedTools')!.split(',')).toEqual([...COORDINATOR_DISALLOWED_TOOLS]);
    expect(args.indexOf('--disallowedTools')).toBeLessThan(args.indexOf('--settings'));
    expect(args.slice(args.indexOf('--'))).toEqual(['--', 'go']); // the prompt after every option
    const plain = (await buildClaudeCommand(defaults(), paths(), { telegram: true, channelServer: { command: 'minions', launchId: 'l', tokenFile: '/t', stateDir: '/s' } })).args;
    expect([plain.includes('--'), plain.at(-2)]).toEqual([false, '--settings']);
  });

  it('coordinator.disallowedTools replaces the list; [] keeps every tool', async () => {
    const p = paths();
    expect(coordinatorDisallowedTools(withCoord({ disallowedTools: ['Artifact'] }))).toEqual(['Artifact']);
    expect(valueOf((await buildClaudeCommand(validateConfig(withCoord({ disallowedTools: ['Artifact', 'Monitor'] })), p)).args, '--disallowedTools')).toBe('Artifact,Monitor');
    expect((await buildClaudeCommand(validateConfig(withCoord({ disallowedTools: [] })), p)).args).not.toContain('--disallowedTools');
  });

  it('the schema rejects disallowing a tool the coordinator needs', () => {
    for (const t of ['Agent', 'Task', 'Bash', 'Skill', 'SendMessage', 'mcp__plugin_telegram_telegram__reply', 'Read(/etc/**)']) {
      expect(() => validateConfig(withCoord({ disallowedTools: [t] }))).toThrow(/coordinator\.disallowedTools/);
    }
    expect(validateConfig(withCoord({ disallowedTools: ['Monitor'], toolSearch: false, bundledSkills: true })).coordinator)
      .toEqual({ disallowedTools: ['Monitor'], toolSearch: false, bundledSkills: true });
  });

  it('worker agents are untouched: their tools allowlists name no disallowed tool', () => {
    const dir = join(__dirname, '..', '..', 'templates', 'plugin', 'agents');
    for (const f of readdirSync(dir)) {
      const line = readFileSync(join(dir, f), 'utf8').split('\n').find((l) => l.startsWith('tools:'));
      expect(line, f).toBeDefined();
      for (const t of line!.slice('tools:'.length).split(',').map((s) => s.trim())) expect(COORDINATOR_DISALLOWED_TOOLS as readonly string[]).not.toContain(t);
    }
  });
});

describe('coordinator startup trim: settings', () => {
  const opts = { auth: 'login' as const, host: null };
  it('turns tool search on and bundled skills off by default; hooks and permissions are unchanged', () => {
    const s = coordinatorSettings(defaults(), { ...opts, telegram: true });
    expect(s.env).toEqual({ ENABLE_TOOL_SEARCH: 'true' });
    expect(s.disableBundledSkills).toBe(true);
    expect(s.hooks).toBeDefined();
    expect((s.permissions as { disableBypassPermissionsMode: string }).disableBypassPermissionsMode).toBe('disable');
  });

  it('coordinator.toolSearch false and bundledSkills true opt out', () => {
    const s = coordinatorSettings(withCoord({ toolSearch: false, bundledSkills: true }), opts);
    expect(s).not.toHaveProperty('env');
    expect(s).not.toHaveProperty('disableBundledSkills');
  });
});

// `claude --help` excerpts: 2.1.292 (manual, no default) and an older format (default, no manual).
const helpWith = (choices: string) => `Usage: claude [options] [command] [prompt]

Options:
  --append-system-prompt <prompt>       Append a system prompt to the default system prompt
  --permission-mode <mode>              Permission mode to use for the session
                                        (choices: ${choices})
  --plugin-dir <path>                   Load plugins from a directory
  --settings <file-or-json>             Path to a settings JSON file or a JSON string
  --setting-sources <sources>           Comma-separated list of setting sources
  --strict-mcp-config                   Only use MCP servers from --mcp-config
  --add-dir <directories...>            Additional directories to allow tool access to
`;
const HELP_MANUAL = helpWith('"acceptEdits", "auto",\n                                        "bypassPermissions", "manual",\n                                        "dontAsk", "plan"');
const HELP_DEFAULT = helpWith('"acceptEdits", "bypassPermissions", "default",\n                                        "dontAsk", "plan"');
const HELP_BOTH = helpWith('"acceptEdits", "auto", "default", "manual", "plan"');
const HELP_NEITHER = helpWith('"acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan"');

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
const stubRunner = (help: string): Runner => async (cmd, args) => {
  if (cmd === 'claude' && args[0] === '--version') return ok('2.1.292 (Claude Code)\n');
  if (cmd === 'claude' && args[0] === '--help') return ok(help);
  if (cmd === 'tmux') return ok('tmux 3.4\n');
  return { code: 127, stdout: '', stderr: `unexpected ${cmd}` };
};
const modeOf = (args: string[]) => args[args.indexOf('--permission-mode') + 1];

describe('parsePermissionModes: both --help formats', () => {
  it('parses each format', () => {
    expect(parsePermissionModes(HELP_MANUAL)).toEqual(['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan']);
    expect(parsePermissionModes(HELP_DEFAULT)).toEqual(['acceptEdits', 'bypassPermissions', 'default', 'dontAsk', 'plan']);
    expect(parsePermissionModes('no such flag')).toBeNull();
  });
});

describe('coordinator: configured mode on the host runtime', () => {
  it('the host runtime uses the configured mode like the container (no forced strict mode)', () => {
    const host = (help: string) => decidePermissionMode(defaults(), { modes: parsePermissionModes(help) });
    expect(host(HELP_MANUAL)).toMatchObject({ configured: 'auto', mode: 'auto', fallback: false });
    expect(host(HELP_BOTH)).toMatchObject({ configured: 'auto', mode: 'auto', fallback: false });
    expect(decidePermissionMode({ ...defaults(), coordinator: { permissionMode: 'bypassPermissions' } }, { modes: parsePermissionModes(HELP_MANUAL) }))
      .toMatchObject({ configured: 'bypassPermissions', mode: 'bypassPermissions', fallback: false });
  });

  it('asks Claude Code for its choices only for auto', () => {
    expect(permissionModesNeeded(defaults())).toBe(true);
    expect(permissionModesNeeded({ ...defaults(), coordinator: { permissionMode: 'acceptEdits' } })).toBe(false);
    expect(permissionModesNeeded({ ...defaults(), coordinator: { permissionMode: 'bypassPermissions' } })).toBe(false);
  });

  it('buildClaudeCommand and probeRuntime on the host runtime', async () => {
    const p = paths();
    expect(modeOf((await buildClaudeCommand(defaults(), p, { permissionModes: parsePermissionModes(HELP_MANUAL) })).args)).toBe('auto');
    expect(modeOf((await buildClaudeCommand({ ...defaults(), coordinator: { permissionMode: 'bypassPermissions' } }, p)).args)).toBe('bypassPermissions');
    expect((await probeRuntime(defaults(), { runner: stubRunner(HELP_MANUAL) })).permission).toMatchObject({ mode: 'auto', fallback: false });
    expect((await probeRuntime(defaults(), { runner: stubRunner(HELP_NEITHER) })).permission).toMatchObject({ mode: 'auto', fallback: false });
  });
});
