import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { coordinatorSettings, runCoordinator } from '../../src/runtime/coordinator.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { bypassAccepted, ownFolders, prepareStartup, trustFolders } from '../../src/runtime/startup-prompts.js';
import { defaults } from '../helpers.js';

// Runs before each attempt to take the lock, so a test can act as another process between the two reads.
const hook = vi.hoisted(() => ({ beforeLock: undefined as (() => void) | undefined }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, mkdir: ((path: string, ...rest: []) => { if (path.endsWith('.lock')) hook.beforeLock?.(); return fs.mkdir(path, ...rest); }) as typeof fs.mkdir };
});

let root: string, paths: { workspace: string; state: string; repo: string }, env: NodeJS.ProcessEnv, file: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'minions-startup-')));
  paths = { workspace: join(root, 'ws'), state: join(root, 'state'), repo: join(root, 'ws', 'repo') };
  for (const d of [join(paths.repo, '.git'), paths.state, join(root, 'claude')]) mkdirSync(d, { recursive: true });
  env = { CLAUDE_CONFIG_DIR: join(root, 'claude'), HOME: join(root, 'home') };
  file = join(root, 'claude', '.claude.json');
});
afterEach(() => { hook.beforeLock = undefined; vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); });

const trusted = (f = file) => Object.entries((JSON.parse(readFileSync(f, 'utf8')) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }).projects)
  .filter(([, p]) => p.hasTrustDialogAccepted).map(([k]) => k).sort();
const bypassCfg = (): MinionsConfig => ({ ...defaults(), coordinator: { permissionMode: 'bypassPermissions' } });

describe('trusted folders', () => {
  it('marks workspace, state and clone; keeps everything else and the file mode; a second run changes nothing', async () => {
    writeFileSync(file, JSON.stringify({ userID: 'u', projects: { '/other': { hasTrustDialogAccepted: false }, [paths.state]: { history: [1] } } }));
    chmodSync(file, 0o600);
    expect(await trustFolders(ownFolders(paths), env)).toBe(true);
    expect(trusted()).toEqual([paths.state, paths.workspace, paths.repo].sort());
    const j = JSON.parse(readFileSync(file, 'utf8')) as { userID: string; projects: Record<string, unknown> };
    expect(j.userID).toBe('u');
    expect(j.projects['/other']).toEqual({ hasTrustDialogAccepted: false });
    expect(j.projects[paths.state]).toEqual({ history: [1], hasTrustDialogAccepted: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(`${file}.lock`)).toBe(false);
    expect(await trustFolders(ownFolders(paths), env)).toBe(false);
  });

  it("never marks a worktree of the owner's repository", () => {
    rmSync(join(paths.repo, '.git'), { recursive: true });
    writeFileSync(join(paths.repo, '.git'), 'gitdir: /owner/.git/worktrees/repo\n');
    expect(ownFolders(paths)).toEqual([paths.workspace, paths.state]);
  });

  it('uses ~/.claude.json without CLAUDE_CONFIG_DIR, and creates no file', async () => {
    const home = { HOME: join(root, 'home') };
    mkdirSync(home.HOME);
    expect(await trustFolders([paths.state], home)).toBe(false);
    expect(existsSync(join(home.HOME, '.claude.json'))).toBe(false);
    writeFileSync(join(home.HOME, '.claude.json'), '{}');
    expect(await trustFolders([paths.state], home)).toBe(true);
    expect(trusted(join(home.HOME, '.claude.json'))).toEqual([paths.state]);
  });

  it('leaves a file it cannot read, or whose lock stays taken, and only logs it', async () => {
    for (const text of ['{ torn', '[]', '{"projects":[]}']) {
      const lines: string[] = [];
      writeFileSync(file, text);
      expect(await prepareStartup(paths, env, (l) => lines.push(l))).toEqual({ bypassAccepted: false });
      expect(readFileSync(file, 'utf8')).toBe(text);
      expect(lines.join()).toMatch(/Claude Code may ask/);
    }
    writeFileSync(file, '{}');
    mkdirSync(`${file}.lock`);
    await expect(trustFolders([paths.state], env)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(file, 'utf8')).toBe('{}');
    expect(existsSync(`${file}.lock`)).toBe(true); // another process holds it
  });

  it('writes nothing when another launch trusted the folders before it got the lock', async () => {
    writeFileSync(file, '{}');
    const theirs = JSON.stringify({ projects: { [paths.state]: { hasTrustDialogAccepted: true } } }); // not our formatting
    hook.beforeLock = () => writeFileSync(file, theirs);
    expect(await trustFolders([paths.state], env)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(theirs);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  const staleLock = () => {
    mkdirSync(`${file}.lock`, { recursive: true });
    const old = new Date(Date.now() - 31_000);
    utimesSync(`${file}.lock`, old, old);
  };

  it('breaks a lock its holder left behind', async () => {
    writeFileSync(file, '{}');
    staleLock();
    expect(await trustFolders([paths.state], env)).toBe(true);
    expect(trusted()).toEqual([paths.state]);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it('gives up on a lock that comes back after it was broken', async () => {
    writeFileSync(file, '{}');
    vi.stubGlobal('setTimeout', (f: () => void) => setImmediate(f)); // no real waiting
    let absent = 0;
    hook.beforeLock = () => { if (!existsSync(`${file}.lock`)) absent++; staleLock(); };
    await expect(trustFolders([paths.state], env)).rejects.toThrow(/EEXIST/);
    expect(absent).toBe(2); // before the first attempt, and after the one removal
    expect(readFileSync(file, 'utf8')).toBe('{}');
  });
});

describe('bypass permissions warning', () => {
  it("is passed on only in bypass mode, and only with the owner's own acceptance", async () => {
    expect(await bypassAccepted(env)).toBe(false);
    const settings = join(root, 'claude', 'settings.json');
    writeFileSync(settings, '{"skipDangerousModePermissionPrompt":"yes"}');
    expect(await bypassAccepted(env)).toBe(false);
    writeFileSync(settings, '{"skipDangerousModePermissionPrompt":true}');
    expect(await bypassAccepted(env)).toBe(true);
    const key = 'skipDangerousModePermissionPrompt';
    expect(coordinatorSettings(bypassCfg(), { bypassAccepted: true })).toHaveProperty(key, true);
    expect(coordinatorSettings(bypassCfg())).not.toHaveProperty(key);
    expect(coordinatorSettings(defaults(), { bypassAccepted: true })).not.toHaveProperty(key);
  });

  it('the wrapper prepares before it spawns claude and hands the answer to it', async () => {
    mkdirSync(join(root, 'plugin'));
    writeFileSync(join(root, 'plugin', 'coordinator.md'), 'prompt\n');
    const rp = runtimePaths({ MINIONS_PLUGIN_DIR: join(root, 'plugin'), MINIONS_STATE_DIR: paths.state, MINIONS_WORKSPACE: paths.workspace, MINIONS_SECRETS_DIR: join(root, 'secrets') });
    const order: string[] = [];
    let args: string[] = [];
    const spawn = ((_c: string, a: string[]) => {
      order.push('spawn'); args = a;
      return { on: (e: string, f: (...x: unknown[]) => void) => { if (e === 'exit') setImmediate(() => f(0, null)); }, kill: () => true };
    }) as never;
    const cfg = bypassCfg();
    cfg.communication.channel = 'terminal';
    await runCoordinator(cfg, { paths: rp, spawn, env, log: () => {}, permissionModes: async () => ['bypassPermissions'],
      prepareStartup: async (_p, e) => { order.push('prepare'); expect(e.CLAUDE_CONFIG_DIR).toBe(env.CLAUDE_CONFIG_DIR); return { bypassAccepted: true }; } });
    expect(order).toEqual(['prepare', 'spawn']);
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toHaveProperty('skipDangerousModePermissionPrompt', true);
  });
});
