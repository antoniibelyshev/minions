// The ChannelConfig minions builds (task-182): today's token file, state dir, log file, server name and hints, so the
// channel server and the gateway behave as before the config object.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MINIONS_TELEGRAM_TOOL_PREFIX, pairingText, SERVER_COMMANDS, TOKEN_FILE_ENV } from '../../packages/telegram-channel/src/index.js';
import { MINIONS_TELEGRAM_HOOK_MATCHER } from '../../src/runtime/coordinator.js';
import { checkOutboxFile, fileRoots } from '../../src/runtime/outbox-files.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { minionsChannelConfig } from '../../src/telegram/channel-config.js';

describe('minionsChannelConfig', () => {
  it('passes the launch token file, the runtime paths and the minions server name; the hook matcher uses the same prefix', () => {
    const c = minionsChannelConfig({ env: { [TOKEN_FILE_ENV]: '/secrets/telegram-bot-token' }, stateDir: '/state/tg', state: '/state', logFile: '/state/logs/telegram-channel.log' });
    expect(c).toMatchObject({
      token: { file: '/secrets/telegram-bot-token' }, stateDir: '/state/tg', logFile: '/state/logs/telegram-channel.log', access: { policy: 'pairing' },
      serverName: 'minions-telegram', toolPrefix: MINIONS_TELEGRAM_TOOL_PREFIX, refFooter: true, messageSplit: true, formatting: 'html', pollerPolicy: 'lock', pollSeconds: 25,
      botCommands: SERVER_COMMANDS, extraCommands: [],
    });
    expect(MINIONS_TELEGRAM_HOOK_MATCHER).toBe(`${c.toolPrefix}.*`);
    expect(c.hints.token).toContain('minions auth telegram');
    // The pairing reply minions owners get is unchanged by the plugin's hints.pair (task-183).
    expect(pairingText('abc123', false, c.hints.pair)).toBe('Pairing required: approve it on the host: `minions telegram access pair abc123` in the project directory (never over Telegram).');
  });

  it.each(['host', 'container'])('%s runtime: the inbox is under the state dir, sendable from the outbox, and the channel state stays denied', async (runtime) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'minions-inbox-')));
    try {
      const state = join(root, 'host', 'state');
      const paths = runtimePaths({ MINIONS_STATE_DIR: state, MINIONS_WORKSPACE: join(root, 'host', 'workspace'), MINIONS_SECRETS_DIR: join(root, 'secrets'),
        ...(runtime === 'host' ? { MINIONS_RUNTIME: 'host', MINIONS_PROJECT_DIR: root } : { CLAUDE_CONFIG_DIR: join(root, 'claude') }) });
      const { inbox } = minionsChannelConfig({ env: { [TOKEN_FILE_ENV]: paths.telegramTokenFile }, stateDir: paths.telegramStateDir, state: paths.state, logFile: join(paths.logs, 'l') });
      expect(inbox.dir).toBe(join(state, 'telegram-inbox'));
      for (const d of [inbox.dir, paths.telegramStateDir]) mkdirSync(d, { recursive: true });
      const photo = join(inbox.dir, '1-photo.jpg');
      const access = join(paths.telegramStateDir, 'access.json');
      for (const f of [photo, access]) writeFileSync(f, 'x');
      const roots = fileRoots(paths, {}, join(root, 'tmp'));
      expect(roots.allowed).toContain(state);
      expect(roots.denied).toContain(paths.telegramStateDir);
      expect((await checkOutboxFile(photo, roots)).path).toBe(photo);
      // Denied even when an allowed root covers it.
      await expect(checkOutboxFile(access, { ...roots, allowed: [root] })).rejects.toThrow(/credentials or Claude config dir/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps the error for a launch without the token file variable', () => {
    expect(() => minionsChannelConfig({ env: {}, stateDir: '/s', state: '/s', logFile: '/s/l' })).toThrow(/MINIONS_TELEGRAM_TOKEN_FILE is not set/);
  });
});
