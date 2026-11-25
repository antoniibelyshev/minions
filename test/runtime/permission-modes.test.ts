// task-70: Claude Code 2.1.292 lists `manual` instead of `default` for --permission-mode; the choices are
// parsed from both --help formats. The legacy strict mode that needed them is gone (smaller-minions B7).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunResult } from '../../src/core/exec.js';
import { buildClaudeCommand, decidePermissionMode, permissionModesNeeded, probeRuntime, type Runner } from '../../src/runtime/coordinator.js';
import { parsePermissionModes } from '../../src/runtime/permission-modes.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { defaults } from '../helpers.js';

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

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const savedEnv = { ...process.env };
beforeEach(() => { process.env.MINIONS_RUNTIME = 'container'; });
afterEach(() => { for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]; Object.assign(process.env, savedEnv); });

function pluginPaths() {
  const root = mkdtempSync(join(tmpdir(), 'minions-perm70-'));
  dirs.push(root);
  mkdirSync(join(root, 'plugin'), { recursive: true });
  writeFileSync(join(root, 'plugin', 'coordinator.md'), 'coordinator prompt\n');
  return runtimePaths({ MINIONS_PLUGIN_DIR: join(root, 'plugin'), MINIONS_STATE_DIR: join(root, 'state'), MINIONS_WORKSPACE: join(root, 'ws'), MINIONS_SECRETS_DIR: join(root, 'secrets') });
}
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
    process.env.MINIONS_RUNTIME = 'host';
    const paths = pluginPaths();
    expect(modeOf((await buildClaudeCommand(defaults(), paths, { permissionModes: parsePermissionModes(HELP_MANUAL) })).args)).toBe('auto');
    expect(modeOf((await buildClaudeCommand({ ...defaults(), coordinator: { permissionMode: 'bypassPermissions' } }, paths)).args)).toBe('bypassPermissions');
    expect((await probeRuntime(defaults(), { runner: stubRunner(HELP_MANUAL) })).permission).toMatchObject({ mode: 'auto', fallback: false });
    expect((await probeRuntime(defaults(), { runner: stubRunner(HELP_NEITHER) })).permission).toMatchObject({ mode: 'auto', fallback: false });
  });
});
