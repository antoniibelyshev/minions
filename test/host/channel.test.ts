// The `minions auth telegram` follow-up (terminal -> auto, written like `minions settings set`) and the channel in
// `minions status`. Temp MINIONS_HOME, file credential store.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/plugin/generate.js', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join: j } = await import('node:path');
  return {
    generatePlugin: async (_cfg: unknown, outDir: string) => {
      await mkdir(j(outDir, '.claude-plugin'), { recursive: true });
      await writeFile(j(outDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'minions' }) + '\n');
      await writeFile(j(outDir, 'coordinator.md'), 'coordinator\n');
      return [];
    },
  };
});

const { projectPaths } = await import('../../src/core/paths.js');
const { loadProjectJson, loadEffectiveConfig, projectConfigPath } = await import('../../src/host/project.js');
const { offerAutoChannel } = await import('../../src/host/settings-cli.js');
const { runtimeChannelStatus } = await import('../../src/runtime/commands.js');
const { runtimePaths } = await import('../../src/runtime/paths.js');
const { initFromTemplate, withHome } = await import('./fixtures.js');

const TOKEN = '123456789:AAHfakefakefakefakefakefakefake_-0123';

let env: ReturnType<typeof withHome>;
let prevStore: string | undefined;
beforeEach(() => { env = withHome(); prevStore = process.env.MINIONS_CREDENTIAL_STORE; process.env.MINIONS_CREDENTIAL_STORE = 'file'; });
afterEach(() => {
  if (prevStore === undefined) delete process.env.MINIONS_CREDENTIAL_STORE; else process.env.MINIONS_CREDENTIAL_STORE = prevStore;
  env.cleanup();
});

async function install() {
  const { projectId } = await initFromTemplate(env.root, { visibility: 'private' });
  const project = await loadProjectJson(projectId);
  return { project, file: projectConfigPath(project) };
}

describe('auth telegram: offer to switch from terminal to auto', () => {
  it('interactive: yes writes communication.channel like `settings set`; declining or no terminal prints a hint', async () => {
    const { project, file } = await install();
    const shared = readFileSync(file, 'utf8');
    const local = projectPaths(project.projectId).configLocalJson;
    const channel = async () => (await loadEffectiveConfig(project)).config.communication.channel;
    const mustNotAsk = async () => { throw new Error('must not ask'); };
    writeFileSync(local, JSON.stringify({ communication: { channel: 'terminal' } }));

    const nonInteractive = await offerAutoChannel(project, { interactive: false, confirm: mustNotAsk });
    expect(nonInteractive).toMatchObject({ configured: 'terminal', offered: false, switched: false, hint: expect.stringMatching(/minions settings set communication\.channel auto/) });

    const declined = await offerAutoChannel(project, { interactive: true, confirm: async () => false });
    expect(declined).toMatchObject({ offered: true, switched: false, hint: expect.stringMatching(/minions settings set communication\.channel auto/) });
    expect(await channel()).toBe('terminal');

    const asked: string[] = [];
    const yes = await offerAutoChannel(project, { interactive: true, confirm: async (q) => { asked.push(q); return true; } });
    expect(asked).toEqual([expect.stringMatching(/Switch to "auto".*\(Y\/n\)/)]);
    expect(yes).toMatchObject({ offered: true, switched: true, hint: null, result: { key: 'communication.channel', from: 'terminal', to: 'auto', layer: 'local', file: local, written: true, restart: { action: 'offered' } } });
    expect(await channel()).toBe('auto');
    expect(readFileSync(file, 'utf8')).toBe(shared);
    const runtimeCfg = JSON.parse(readFileSync(join(projectPaths(project.projectId).runtimeDir, 'config.json'), 'utf8'));
    expect(runtimeCfg).toMatchObject({ communication: { channel: 'auto' } });

    // Already auto (or telegram): nothing to offer.
    expect(await offerAutoChannel(project, { interactive: true, confirm: mustNotAsk })).toMatchObject({ configured: 'auto', offered: false, switched: false, hint: null });
  });

  it('a config file that does not parse is never overwritten', async () => {
    const { project } = await install();
    const local = projectPaths(project.projectId).configLocalJson;
    writeFileSync(local, '{ broken');
    await expect(offerAutoChannel(project, { interactive: true, confirm: async () => true })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect(readFileSync(local, 'utf8')).toBe('{ broken');
  });
});

describe('minions status: channel inside the runtime', () => {
  it('predicted from the mounted token without a launch record; the launch decision once the coordinator ran', async () => {
    const root = join(env.root, 'rt');
    for (const d of ['state', 'secrets', 'ws']) mkdirSync(join(root, d), { recursive: true });
    const paths = runtimePaths({ MINIONS_WORKSPACE: join(root, 'ws'), MINIONS_STATE_DIR: join(root, 'state'), MINIONS_SECRETS_DIR: join(root, 'secrets') });
    const { defaults } = await import('../helpers.js');
    const cfg = defaults();
    expect(await runtimeChannelStatus(cfg, paths)).toMatchObject({ configured: 'auto', effective: 'terminal', source: 'predicted', reason: expect.stringMatching(/no Telegram bot token/) });
    writeFileSync(paths.telegramTokenFile, TOKEN + '\n');
    expect(await runtimeChannelStatus(cfg, paths)).toMatchObject({ effective: 'telegram', source: 'predicted' });
    writeFileSync(paths.coordinatorLaunch, JSON.stringify({ version: 1, pid: 1, startedAt: 'x', fingerprint: 'f', channel: 'terminal', telegram: { enabled: false, reason: 'communication.channel is terminal' } }));
    expect(await runtimeChannelStatus(cfg, paths)).toEqual({ configured: 'auto', effective: 'terminal', reason: 'communication.channel is terminal', source: 'launch', restartRequired: true });
  });
});
