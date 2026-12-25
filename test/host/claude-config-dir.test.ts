// The Claude config dir of the login method (task-314): recorded by `minions start` / `setup`, used by every start of the
// team whichever environment runs it (the host service has no CLAUDE_CONFIG_DIR), and checked by `minions doctor`.
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunOptions, RunResult } from '../../src/core/exec.js';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
vi.mock('../../src/plugin/generate.js', async () => (await import('./setup-fakes.js')).pluginMock());
import { loadDefaults } from '../../src/host/auth.js';
import { recordClaudeDir } from '../../src/host/auth-cli.js';
import { startEnv } from '../../src/host/autostart.js';
import { runDefaultsSet } from '../../src/host/defaults-cli.js';
import { claudeLoginChecks, type Check } from '../../src/host/doctor.js';
import { runInit } from '../../src/host/install.js';
import { loadProjectJson, type ProjectJson } from '../../src/host/project.js';
import { installPublisherService, serviceEnvironment, serviceHost } from '../../src/host/publisher-service.js';
import { hostRuntimeEnv } from '../../src/host/runtime.js';
import { homeEachTest, initFromTemplate } from './fixtures.js';

const home = homeEachTest();
const PERSONAL = '/Users/me/.claude-personal';
const WORK = '/Users/me/.claude-work';
const shell = (dir: string) => ({ HOME: '/Users/me', PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: dir });
/** What launchd gives the service that `shell(PERSONAL)` installed. */
const service = { HOME: '/Users/me', ...serviceEnvironment({ env: shell(PERSONAL), nodeDir: '/n' }) };
/** The runtime's dir when the service runs `minions start`, and when it runs `minions upgrade` (its own environment). */
const fromService = (p: ProjectJson) => [hostRuntimeEnv(p, startEnv(p, service)).CLAUDE_CONFIG_DIR, hostRuntimeEnv(p, service).CLAUDE_CONFIG_DIR];

let repo: string;
let project: ProjectJson;
const reload = () => loadProjectJson(project.projectId);
beforeEach(async () => {
  const p = await initFromTemplate(home.root);
  repo = p.repo;
  project = await loadProjectJson(p.projectId);
});

describe('recording and using the Claude config dir', () => {
  it('without a record a service start has no dir (~/.claude); the first start records the host-wide default it then uses', async () => {
    expect(fromService(project)).toEqual([undefined, undefined]);
    expect((await recordClaudeDir(project, shell(PERSONAL))).recorded).toBe(`${PERSONAL} (host-wide default)`);
    expect((await loadDefaults()).claude).toEqual({ configDir: PERSONAL });
    expect((await reload()).claudeConfigDir).toBeUndefined();
    expect(fromService(await reload())).toEqual([PERSONAL, PERSONAL]);
    expect(hostRuntimeEnv(project, shell('/other')).CLAUDE_CONFIG_DIR).toBe(PERSONAL);
    // The start that the service runs records nothing new, and neither does a shell without the variable.
    expect((await recordClaudeDir(project, startEnv(project, service))).recorded).toBeNull();
    expect((await recordClaudeDir(project, { HOME: '/Users/me' })).recorded).toBeNull();
  });

  it('another dir becomes the project\'s override: it survives a repeated init and a service start, and goes with the default', async () => {
    await recordClaudeDir(project, shell(PERSONAL));
    expect((await recordClaudeDir(project, shell(WORK))).project.claudeConfigDir).toBe(WORK);
    await runInit({ mode: 'independent', path: repo, yes: true, visibility: 'private' });
    const own = await reload();
    expect(own.claudeConfigDir).toBe(WORK);
    expect(fromService(own)).toEqual([WORK, WORK]);
    expect((await recordClaudeDir(own, startEnv(own, service))).recorded).toBeNull();
    expect((await loadDefaults()).claude).toEqual({ configDir: PERSONAL });
    await recordClaudeDir(own, shell(PERSONAL));
    expect((await reload()).claudeConfigDir).toBeUndefined();
  });

  it('the key methods neither record nor use it; a relative dir is ignored', async () => {
    const key: ProjectJson = { ...project, claudeAuth: { method: 'api-key', source: { type: 'env', name: 'K' } } };
    expect((await recordClaudeDir(key, shell(PERSONAL))).recorded).toBeNull();
    expect((await recordClaudeDir(project, shell('rel'))).recorded).toBeNull();
    expect((await loadDefaults()).claude).toBeUndefined();
    await runDefaultsSet('claude.configDir', PERSONAL);
    expect(fromService(key)).toEqual([undefined, undefined]);
  });

  it('`minions defaults` shows, sets and unsets it', async () => {
    expect((await runDefaultsSet('claude.configDir', PERSONAL)).claude).toEqual({ configDir: PERSONAL });
    await expect(runDefaultsSet('claude.configDir', 'rel')).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect((await runDefaultsSet('claude.configDir', undefined)).claude).toEqual({ configDir: null });
  });

  it('the service file does not depend on the dir of the installing shell, so another shell never restarts the service', async () => {
    const calls: string[] = [];
    const host = (dir: string) => serviceHost({ platform: 'darwin', home: join(home.root, 'user'), env: { ...shell(dir), MINIONS_HOME: home.home }, uid: 501, user: 'me',
      program: ['/usr/bin/env', 'node', '/cli.js'], nodeDir: '/n', runner: async (cmd, args) => { calls.push(`${cmd} ${args[0]}`); return { code: 0, stdout: '', stderr: '' }; } });
    await installPublisherService(host(PERSONAL));
    calls.length = 0;
    await recordClaudeDir(project, shell(WORK));
    expect((await installPublisherService(host(WORK))).action).toBe('unchanged');
    expect(calls).toEqual(['launchctl print']);
  });
});

describe('doctor: claude.auth and claude.auth.server', () => {
  /** `loggedIn`: the config dirs with a login ('' is the default ~/.claude); `shellDir`: the CLAUDE_CONFIG_DIR of the doctor's shell. */
  async function doctor(loggedIn: string[], o: { running?: boolean; shellDir?: string } = {}): Promise<Record<string, Check>> {
    const runner = async (cmd: string, _args: string[], opts?: RunOptions): Promise<RunResult> => ({
      code: cmd !== 'claude' || loggedIn.includes(opts?.env?.CLAUDE_CONFIG_DIR ?? '') ? 0 : 1, stdout: cmd === 'launchctl' ? '\tstate = running\n' : '', stderr: '' });
    const server = serviceHost({ platform: 'darwin', home: join(home.root, 'user'), env: { PATH: '/bin', MINIONS_HOME: home.home, ...(o.shellDir ? { CLAUDE_CONFIG_DIR: o.shellDir } : {}) },
      uid: 501, user: 'me', program: ['/usr/bin/env', 'node', '/cli.js'], nodeDir: '/n', runner });
    if (o.running) await installPublisherService(server);
    const out: Record<string, Check> = {};
    await claudeLoginChecks(await reload(), runner, (name, status, detail, hint) => { out[name] = { name, status, detail, ...(hint ? { hint } : {}) }; }, server);
    return out;
  }

  it('a recorded dir: ok with a login, a failure with the fix without one, also when ~/.claude has one', async () => {
    await recordClaudeDir(project, shell(PERSONAL));
    const good = await doctor([PERSONAL], { running: true });
    expect(good['claude.auth']).toMatchObject({ status: 'ok', detail: `Claude Code is logged in with ${PERSONAL} (host-wide default)` });
    expect(good['claude.auth.server']).toMatchObject({ status: 'ok', detail: `the running minions server starts this team with ${PERSONAL} (host-wide default)` });
    const bad = (await doctor(['']))['claude.auth']!;
    expect(bad.status).toBe('fail');
    expect(bad.hint).toContain(`CLAUDE_CONFIG_DIR='${PERSONAL}' claude`);
    await recordClaudeDir(project, shell(WORK));
    expect((await doctor([PERSONAL]))['claude.auth']).toMatchObject({ status: 'fail', detail: expect.stringContaining(`${WORK} (recorded for this project)`) });
  });

  it('no recorded dir: the login of this shell\'s dir does not count, and the server would not use it', async () => {
    const r = await doctor([PERSONAL], { running: true, shellDir: PERSONAL });
    expect(r['claude.auth']).toMatchObject({ status: 'warn', detail: expect.stringContaining('not logged in with the default ~/.claude') });
    expect(r['claude.auth.server']).toMatchObject({ status: 'warn', detail: expect.stringContaining(`not with this shell's CLAUDE_CONFIG_DIR ${PERSONAL}`), hint: expect.stringContaining('minions start') });
    const plain = await doctor(['']);
    expect(plain['claude.auth']!.status).toBe('ok');
  });

  it('a server that is not running says so', async () => {
    expect((await doctor(['']))['claude.auth.server']).toMatchObject({ status: 'unavailable', detail: expect.stringContaining('not running') });
  });
});
