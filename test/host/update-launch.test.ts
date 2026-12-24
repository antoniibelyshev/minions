// Starting the owner's `/update` (src/host/update-launch.ts): the detached process, its environment, one at a time, and
// a CLI an interrupted update left broken. No process is started.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { launchUpdate, updaterEnv, type LaunchDeps } from '../../src/host/update-launch.js';
import { takeUpdateLock, updateFile } from '../../src/host/update-pass.js';
import { withHome } from './fixtures.js';

let env: ReturnType<typeof withHome>;
beforeEach(() => { env = withHome(); });
afterEach(() => env.cleanup());

const ID = 'aaaaaaaa-1111-4111-8111-111111111111';
function launcher(o: { broken?: boolean } = {}) {
  const spawned: { cmd: string; args: string[]; opts: Parameters<NonNullable<LaunchDeps['spawn']>>[2] }[] = [];
  const ran: string[][] = [];
  let unref = 0;
  const deps: LaunchDeps = {
    env: { PATH: '/usr/bin', HOME: '/h', MINIONS_HOME: env.home }, cli: () => '/cli/dist/cli.js',
    runner: async (cmd, args) => { ran.push([cmd, ...args]); return { code: o.broken && args[0] === '/cli/dist/cli.js' ? 1 : 0, stdout: '', stderr: '' }; },
    spawn: (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { pid: 5, unref: () => { unref++; }, on: () => undefined }; },
  };
  return { deps, spawned, ran, unref: () => unref };
}
const interrupted = (backup: string | null) => {
  mkdirSync(dirname(updateFile()), { recursive: true });
  writeFileSync(updateFile(), JSON.stringify({ version: 1, gitSpec: null, current: {
    projectId: ID, requestId: null, startedAt: '2026-12-24T10:00:00.000Z', phase: 'refresh', watch: [], from: 'a', to: 'b', notes: [], backup, link: null, why: '', upgraded: '', outcome: null, text: '', told: false, attempts: 0,
  } }));
};

describe('launchUpdate', () => {
  it('starts the updater detached, in its own session, outside the project', async () => {
    const l = launcher();
    expect(await launchUpdate(ID, l.deps)).toMatch(/^Update started/);
    expect(l.spawned).toMatchObject([{ cmd: process.execPath, args: ['/cli/dist/cli.js', 'settings', 'requests', 'run-update', ID], opts: { detached: true, cwd: env.home } }]);
    expect(l.spawned[0]!.opts.stdio[0]).toBe('ignore');
    expect(l.unref()).toBe(1);
  });

  it('answers with the state of a running update and starts nothing', async () => {
    interrupted(null);
    const release = takeUpdateLock()!;
    const l = launcher();
    expect(await launchUpdate(ID, l.deps)).toBe('An update is already running: getting and building the new version (started 2026-12-24 10:00 UTC). Its report follows in the chat that asked.');
    expect(l.spawned).toEqual([]);
    release();
  });

  it('a CLI an interrupted update broke: the updater runs from the kept one; without a kept one it says so', async () => {
    const backup = join(env.root, 'backup.tgz');
    writeFileSync(backup, '');
    interrupted(backup);
    const l = launcher({ broken: true });
    expect(await launchUpdate(ID, l.deps)).toMatch(/^Continuing the update that was interrupted while getting and building/);
    const dir = join(env.home, 'service', 'recovery');
    expect(l.ran.at(-1)).toEqual(['tar', '-xzf', backup, '-C', dir]);
    expect(l.spawned[0]!.args[0]).toBe(join(dir, 'package', 'dist', 'cli.js'));
    interrupted(null);
    await expect(launchUpdate(ID, launcher({ broken: true }).deps)).rejects.toThrow(/reinstall it by hand/);
  });
});

it('updaterEnv: a host CLI environment without the runtime variables, agent caches, shims and temp dir', () => {
  const project = join(env.home, 'projects', ID, 'host');
  const e = updaterEnv({
    HOME: '/h', LC_ALL: 'C', CLAUDE_CONFIG_DIR: '/h/.claude', MINIONS_HOME: env.home, MINIONS_RUNTIME: 'host', MINIONS_STATE_DIR: join(project, 'state'), npm_config_cache: join(project, 'state', 'cache', 'npm'),
    TMPDIR: join(project, 'state', 'cache', 'tmp'), TELEGRAM_STATE_DIR: '/x', PATH: `${join(project, 'bin')}:relative:/opt/homebrew/bin:/usr/bin`,
  }, '/node/bin');
  expect(e).toEqual({ HOME: '/h', LC_ALL: 'C', CLAUDE_CONFIG_DIR: '/h/.claude', MINIONS_HOME: env.home, PATH: '/node/bin:/opt/homebrew/bin:/usr/bin' });
  expect(updaterEnv({ TMPDIR: '/var/tmp', PATH: '/node/bin:/usr/bin' }, '/node/bin')).toEqual({ TMPDIR: '/var/tmp', PATH: '/node/bin:/usr/bin' });
});
