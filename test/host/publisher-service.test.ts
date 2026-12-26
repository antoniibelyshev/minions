// The host publisher's service and token (docs/design/autonomy.md Decision 17): the launchd / systemd unit (fake
// launchctl and systemctl), its record, the per-home lock, and the host-wide token that must never be a coordinator's bot.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RunOptions, RunResult } from '../../src/core/exec.js';
import { projectPaths, publisherPaths, registryPath } from '../../src/core/paths.js';
import {
  loadPublisherCredentialRef, provisionPublisherToken, provisionTelegramToken, readPublisherToken, removePublisherToken,
} from '../../src/host/credentials.js';
import {
  installPublisherService, launchdPlist, publisherProgram, removePublisherService, serviceEnvironment, serviceHost, serviceState, stableAgentSocket,
  systemdUnit, takePublisherLock, writeHeartbeat, type ServiceHost,
} from '../../src/host/publisher-service.js';
import type { ProjectJson } from '../../src/host/project.js';
import { connectTeam } from '../../src/host/new-project.js';
import { publishingChecks, registerAuthPublisher, serverChecks } from '../../src/host/publisher-cli.js';
import { pushAuthFacts, isSshUrl } from '../../src/host/publish.js';
import { saveDefaults } from '../../src/host/auth.js';
import { runRegistered } from '../run-cli.js';
import { homeEachTest } from './fixtures.js';

const PUB_TOKEN = `1234567:${'A'.repeat(35)}`;
const COORD_TOKEN = `7654321:${'B'.repeat(35)}`;

const home = homeEachTest();

function fakeHost(platform: NodeJS.Platform, answers: (cmd: string, args: string[]) => Partial<RunResult> = () => ({})) {
  const calls: string[] = [];
  const runner = async (cmd: string, args: string[], _o?: RunOptions): Promise<RunResult> => {
    calls.push(`${cmd} ${args.join(' ')}`);
    return { code: 0, stdout: '', stderr: '', ...answers(cmd, args) };
  };
  const host: ServiceHost = serviceHost({ platform, home: join(home.root, 'user'), env: { PATH: '/usr/bin:/bin', MINIONS_HOME: home.home }, uid: 501, user: 'me', runner,
    program: ['/usr/bin/env', 'node', '/opt/minions/dist/cli.js', 'settings', 'requests', 'serve'], nodeDir: '/opt/node/bin' });
  return { host, calls };
}

describe('publisher service unit', () => {
  it('runs the hidden `settings requests serve` with PATH and the minions home; pins only a stable agent socket', () => {
    expect(publisherProgram({ script: '/x/cli.js', execArgv: [] })).toEqual(['/usr/bin/env', 'node', '/x/cli.js', 'settings', 'requests', 'serve']);
    expect(stableAgentSocket('/private/tmp/com.apple.launchd.abc/Listeners')).toBeNull();
    expect(stableAgentSocket('/tmp/ssh-XYZ/agent.123')).toBeNull();
    expect(stableAgentSocket('/Users/me/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock')).toMatch(/agent\.sock$/);
    const env = serviceEnvironment({ env: { PATH: '/usr/bin', MINIONS_HOME: '/h', SSH_AUTH_SOCK: '/run/user/1000/keyring/ssh', SECRET: 'x' }, nodeDir: '/opt/node/bin' });
    expect(env).toEqual({ PATH: '/opt/node/bin:/usr/bin', MINIONS_HOME: '/h', SSH_AUTH_SOCK: '/run/user/1000/keyring/ssh' });
    const plist = launchdPlist({ label: 'dev.minions.publisher', program: ['/usr/bin/env', 'node', 'a&b'], env: { PATH: '/bin' }, log: '/l', home: '/h' });
    expect(plist).toContain('<string>a&amp;b</string>');
    expect(plist).toContain('<key>KeepAlive</key><true/>');
    expect(() => launchdPlist({ label: 'x', program: ['bad\nline'], env: {}, log: '/l', home: '/h' })).toThrow(/control character/);
    expect(systemdUnit({ program: ['/usr/bin/env', 'node', '/p/100%/cli.js'], env: { PATH: '/bin' } })).toContain('ExecStart="/usr/bin/env" "node" "/p/100%%/cli.js"');
  });

  it('launchd: installs, records, keeps an unchanged unit running, and removes it', async () => {
    const { host, calls } = fakeHost('darwin', (cmd, args) => (cmd === 'launchctl' && args[0] === 'print' ? { code: 113 } : {}));
    const r = await installPublisherService(host, { now: new Date('2026-11-14T00:00:00Z') });
    expect(r).toMatchObject({ action: 'installed', kind: 'launchd' });
    expect(r.path).toMatch(/Library\/LaunchAgents\/dev\.minions\.publisher-[0-9a-f]{8}\.plist$/);
    expect(readFileSync(r.path!, 'utf8')).toContain('<string>serve</string>');
    expect(calls.some((c) => c.startsWith('launchctl bootstrap gui/501 '))).toBe(true);
    expect(statSync(publisherPaths().serviceJson).mode & 0o777).toBe(0o600);
    const again = await installPublisherService(host);
    expect(again.action).toBe('unchanged');
    const gone = await removePublisherService(host);
    expect(gone).toMatchObject({ action: 'removed', kind: 'launchd' });
    expect(existsSync(r.path!)).toBe(false);
    expect(existsSync(publisherPaths().serviceJson)).toBe(false);
  });

  it('a PATH without tmux, claude, git or node: a first install warns, a working service file is kept (also at another path)', async () => {
    const dir = (name: string, tools: string[]) => {
      mkdirSync(join(home.root, name), { recursive: true });
      for (const t of tools) writeFileSync(join(home.root, name, t), '', { mode: 0o755 });
      return join(home.root, name);
    };
    const { host, calls } = fakeHost('linux');
    const on = (PATH: string, xdg = 'x'): ServiceHost => ({ ...host, nodeDir: dir('node', ['node']), env: { ...host.env, PATH, SSH_AUTH_SOCK: '/agent', XDG_CONFIG_HOME: join(home.root, xdg) } });
    const [good, bad] = [dir('good', ['tmux', 'claude', 'git']), dir('bad', ['git'])];
    const lacks = expect.stringMatching(/tmux, claude not found on the PATH of this shell \(.*bad\)/);
    expect(await installPublisherService(on(bad))).toMatchObject({ action: 'installed', warnings: [lacks] });
    const { path } = await installPublisherService(on(good));
    const file = readFileSync(path!, 'utf8');
    calls.length = 0;
    for (const xdg of ['x', 'y']) expect(await installPublisherService(on(bad, xdg))).toMatchObject({ action: 'unchanged', path, warnings: [lacks] });
    expect(calls.filter((c) => /restart|disable|reload/.test(c))).toEqual([]);
    await installPublisherService(on(bad), { restart: true }); // a new token: restarted on the file it had
    expect(calls.filter((c) => c.includes(' restart '))).toHaveLength(1);
    expect(readFileSync(path!, 'utf8')).toBe(file);
  });

  it('systemd: enables and restarts the user unit, and warns about linger and a missing ssh-agent', async () => {
    const { host, calls } = fakeHost('linux', (cmd) => (cmd === 'loginctl' ? { stdout: 'no\n' } : {}));
    const r = await installPublisherService(host);
    expect(r).toMatchObject({ action: 'installed', kind: 'systemd' });
    expect(calls.filter((c) => c.startsWith('systemctl'))).toEqual([
      'systemctl --user daemon-reload', expect.stringMatching(/^systemctl --user enable minions-publisher-[0-9a-f]{8}\.service$/), expect.stringMatching(/^systemctl --user restart /),
    ]);
    expect(r.warnings.join('\n')).toMatch(/enable-linger/);
    expect(r.warnings.join('\n')).toMatch(/no SSH agent socket/);
    const st = await serviceState({ ...host, runner: async () => ({ code: 0, stdout: 'ActiveState=active\nSubState=running\nMainPID=42\n', stderr: '' }) });
    expect(st).toMatchObject({ installed: true, active: 'running' });
  });

  it('one publisher per home: a live holder keeps the lock, a dead one loses it', () => {
    mkdirSync(publisherPaths().dir, { recursive: true });
    writeFileSync(publisherPaths().lock, JSON.stringify({ pid: 999999 }));
    expect(takePublisherLock({ alive: () => true })).toBeNull();
    const release = takePublisherLock({ alive: () => false });
    expect(release).not.toBeNull();
    expect(JSON.parse(readFileSync(publisherPaths().lock, 'utf8')).pid).toBe(process.pid);
    release!();
    expect(existsSync(publisherPaths().lock)).toBe(false);
  });
});

describe('publisher token', () => {
  /** A registered project whose coordinator bot is COORD_TOKEN's. */
  function coordinatorProject(): string {
    const id = '22222222-2222-4222-8222-222222222222';
    mkdirSync(join(registryPath(), '..'), { recursive: true });
    writeFileSync(registryPath(), JSON.stringify({ version: 1, projects: { [id]: { gitCommonDir: '/r/.git', repoPath: '/r', visibility: 'private' } } }));
    mkdirSync(projectPaths(id).dir, { recursive: true });
    writeFileSync(projectPaths(id).credentialsJson, JSON.stringify({ version: 1, telegram: { backend: 'file', ref: 'file:/x', botId: '7654321', updatedAt: 'now' } }));
    return id;
  }

  it('is stored host-wide in a 0600 file under the credential store, never a coordinator bot', async () => {
    const id = coordinatorProject();
    await expect(provisionPublisherToken({ token: COORD_TOKEN })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/coordinator bot of project\(s\) 2222/) });
    const r = await provisionPublisherToken({ token: PUB_TOKEN });
    expect(r).toMatchObject({ backend: 'file', botId: '1234567' });
    const file = r.ref.replace(/^file:/, '');
    expect(file).toBe(join(home.home, 'credentials', 'publisher', 'publisher-bot-token'));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await readPublisherToken()).toEqual({ token: PUB_TOKEN, botId: '1234567' });
    // Nothing of it in the project's references or secrets directory.
    expect(readFileSync(projectPaths(id).credentialsJson, 'utf8')).not.toContain('1234567');
    expect(existsSync(join(projectPaths(id).secretsDir, 'publisher-bot-token'))).toBe(false);
    // And a coordinator can never take the publisher's bot.
    await expect(provisionTelegramToken({ projectId: id, token: PUB_TOKEN, repoPath: '/r' })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/host publisher's bot/) });
    expect(await removePublisherToken()).toEqual({ removed: true, backend: 'file' });
    expect(await loadPublisherCredentialRef()).toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it.each([
    ['a bot of its own', PUB_TOKEN, /^Removed the publisher bot token \(file\)\. Publisher service: absent\.\n$/],
    ['telegram-hub', `thub_${'k'.repeat(32)}`, /^Removed the publisher's key for telegram-hub \(hub:[0-9a-f]{8}\) \(file\)\. The hub project "fleet" and its key stay registered in telegram-hub\. Publisher service: absent\.\n$/],
  ])('--remove says what it removed with %s, without the secret', async (_name, token, text) => {
    await provisionPublisherToken({ token });
    const unused = async () => { throw new Error('--remove asks for no secret'); };
    const { out } = await runRegistered((p) => registerAuthPublisher(p, { readSecret: unused, readStdin: unused, say: () => undefined }), ['publisher', '--remove']);
    expect(out).toMatch(text);
    expect(out).not.toContain(token);
    expect(await loadPublisherCredentialRef()).toBeNull();
  });

  it('without a remote or a token: installs, visits every project each minute with publishing off, and says so once', async () => {
    // A registered project with no git remote, no publisher token: the unit is installed all the same.
    const { host, calls } = fakeHost('darwin', (cmd, args) => (args[0] === 'print' ? { code: 113 } : {}));
    expect(await installPublisherService(host)).toMatchObject({ action: 'installed', kind: 'launchd', started: true });
    expect(calls.some((c) => c.startsWith('launchctl bootstrap gui/501 '))).toBe(true);
    const { runPublisher } = await import('../../src/host/publisher.js');
    const { readHeartbeat } = await import('../../src/host/publisher-service.js');
    const p = { projectId: '44444444-4444-4444-8444-444444444444', name: 'local-only', repoPath: '/r/local-only', baseBranch: 'main' };
    const unused = async () => { throw new Error('publishing is off: not called'); };
    const ops = { projects: async () => [p, { ...p, projectId: '55555555-5555-4555-8555-555555555555', name: 'second' }], requests: unused, mark: unused, prepare: unused, mode: unused, publish: unused };
    const visits: string[] = [];
    const logs: string[] = [];
    const sleeps: number[] = [];
    const ac = new AbortController();
    const code = await runPublisher({
      signal: ac.signal, log: (l) => logs.push(l), cliChanged: () => false, ops,
      passes: [{ name: 'boom', run: async () => { throw new Error('boom'); } }, { name: 'seen', run: async (x, ctx) => { visits.push(`${x.name}:${ctx.publisher === null}`); } }],
      sleep: async (ms) => { sleeps.push(ms); if (sleeps.length === 3) ac.abort(); },
    });
    expect(code).toBe(0);
    expect(sleeps).toEqual([60_000, 60_000, 60_000]); // each minute, never a retry loop
    expect(visits).toEqual(['local-only:true', 'second:true', 'local-only:true', 'second:true', 'local-only:true', 'second:true']);
    expect(logs.filter((l) => /publishing is off/.test(l))).toEqual(['host service: publishing is off: no publisher bot token (`minions auth publisher`)']);
    expect(logs.filter((l) => !/publishing is off/.test(l)).every((l) => /boom pass failed: boom/.test(l))).toBe(true);
    expect(await readHeartbeat()).toMatchObject({ state: 'waiting', detail: expect.stringMatching(/no publisher bot token/), botId: null });
    expect(existsSync(publisherPaths().lock)).toBe(false); // gone when it stops
    expect(await runPublisher({ log: () => undefined, cliChanged: () => true })).toBe(75);
  });

  it.each([['a bot of its own', PUB_TOKEN, '`minions auth publisher`'], ['telegram-hub', `thub_${'k'.repeat(32)}`, '`minions auth publisher --hub`']])('doctor hints the command of %s', async (_name, token, command) => {
    await provisionPublisherToken({ token });
    await writeHeartbeat({ version: 1, pid: 1, startedAt: 'now', at: 'now', state: 'running', detail: '', botId: null, sshAuthSock: false, projects: {} });
    const { host } = fakeHost('darwin', (cmd) => (cmd === 'git' ? { stdout: 'git@example.com:me/app.git\n' } : {}));
    const project = { projectId: '66666666-6666-4666-8666-666666666666', repoPath: '/r/app' } as ProjectJson;
    const checks = await publishingChecks(project, { host, runner: host.runner });
    for (const name of ['publish.service', 'publish.auth']) expect(checks.find((c) => c.name === name)?.hint).toContain(command);
  });

  describe('doctor: the host-wide minions server', () => {
    const NOW = Date.parse('2026-12-25T12:00:00Z');
    const beat = (at: string) => writeHeartbeat({ version: 1, pid: 1, startedAt: at, at, state: 'running', detail: '', botId: null, sshAuthSock: false, projects: {} });
    const running = () => fakeHost('darwin', (_cmd, args) => (args[0] === 'print' ? { stdout: '\tstate = running\n\tpid = 42\n' } : {})).host;
    const statuses = async (host: ServiceHost) => Object.fromEntries((await serverChecks(host, NOW)).map((c) => [c.name.replace('server.', ''), c.status]));

    it('not installed: nothing warns, and the service manager is not asked', async () => {
      const { host, calls } = fakeHost('darwin');
      const checks = await serverChecks(host, NOW);
      expect(checks.map((c) => [c.name, c.status])).toEqual(['service', 'heartbeat', 'credential', 'mode'].map((n) => [`server.${n}`, 'unavailable']));
      expect(checks[0]).toMatchObject({ detail: 'not installed', hint: expect.stringContaining('minions start') });
      expect(calls).toEqual([]);
    });

    it('installed: warns without a heartbeat, with an old one, without an owner, and when stopped or the token is gone', async () => {
      const host = running();
      await provisionPublisherToken({ token: PUB_TOKEN });
      await installPublisherService(host);
      expect(await statuses(host)).toEqual({ service: 'ok', heartbeat: 'warn', credential: 'ok', mode: 'warn' });
      await beat('2026-12-25T11:00:00Z');
      expect((await serverChecks(host, NOW))[1]).toMatchObject({ status: 'warn', detail: expect.stringContaining('60 min ago') });
      const ref = readFileSync(publisherPaths().credentialJson, 'utf8');
      await removePublisherToken();
      writeFileSync(publisherPaths().credentialJson, ref);
      const stopped = fakeHost('darwin', () => ({ code: 113 })).host;
      expect(await statuses(stopped)).toMatchObject({ service: 'warn', credential: 'warn' });
    });

    it.each([
      ['a bot of its own', PUB_TOKEN, { owner: '77' }, 'own bot; owner 77'],
      ['telegram-hub', `thub_${'k'.repeat(32)}`, undefined, 'telegram-hub (topic "fleet")'],
    ])('healthy with %s; the token is not printed', async (_name, token, telegram, mode) => {
      const host = running();
      await provisionPublisherToken({ token });
      await saveDefaults({ telegram });
      await installPublisherService(host);
      await beat('2026-12-25T11:59:00Z');
      expect(await statuses(host)).toEqual({ service: 'ok', heartbeat: 'ok', credential: 'ok', mode: 'ok' });
      const checks = await serverChecks(host, NOW);
      expect(checks[3]!.detail).toBe(mode);
      expect(JSON.stringify(checks)).not.toContain(token);
    });
  });

  it('push credentials as the service sees them', () => {
    expect(isSshUrl('git@github.com:o/r.git')).toBe(true);
    expect(isSshUrl('ssh://git@host/r.git')).toBe(true);
    expect(isSshUrl('https://github.com/o/r.git')).toBe(false);
    expect(pushAuthFacts('git@github.com:o/r.git', {})).toMatchObject({ ok: false, detail: expect.stringMatching(/SSH_AUTH_SOCK is not set/) });
    expect(pushAuthFacts('git@github.com:o/r.git', {}, '/keys/deploy')).toMatchObject({ ok: true });
    expect(pushAuthFacts('https://github.com/o/r.git', {})).toMatchObject({ ok: true });
    expect(pushAuthFacts(null, {})).toMatchObject({ ok: false, detail: expect.stringMatching(/publishing is unavailable/) });
  });
});

it('a name chosen for the hub (--hub-project) registers the team by its own directory, not by the repository an app may own', async () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const hub = join(home.root, 'hub');
  mkdirSync(join(hub, 'keys'), { recursive: true });
  writeFileSync(join(hub, 'keys', '_admin.key'), 'admin\n');
  vi.stubEnv('TELEGRAM_HUB_DIR', hub);
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit = {}) => {
    if (init.body) writeFileSync(join(hub, 'keys', 'c.key'), `thub_${'c'.repeat(32)}\n`); // registered now
    return Response.json({ name: 'c', bot: 'hub_bot', paired: true });
  }));
  try {
    const h = await connectTeam({ projectId: A, repoPath: '/repos/a', name: 'a', hubProject: 'c' });
    expect([h.credential, vi.mocked(fetch).mock.calls[0]![1]!.body]).toEqual([`thub_${'c'.repeat(32)}`, JSON.stringify({ name: 'c', path: projectPaths(A).dir })]);
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});
