// The ChannelConfig minions builds (task-182): today's token file, state dir, log file, server name and hints, so the
// channel server and the gateway behave as before the config object.
import { describe, expect, it } from 'vitest';
import { MINIONS_TELEGRAM_TOOL_PREFIX, pairingText, SERVER_COMMANDS, TOKEN_FILE_ENV } from '../../packages/telegram-channel/src/index.js';
import { MINIONS_TELEGRAM_HOOK_MATCHER } from '../../src/runtime/coordinator.js';
import { minionsChannelConfig } from '../../src/telegram/channel-config.js';

describe('minionsChannelConfig', () => {
  it('passes the launch token file, the runtime paths and the minions server name; the hook matcher uses the same prefix', () => {
    const c = minionsChannelConfig({ env: { [TOKEN_FILE_ENV]: '/secrets/telegram-bot-token' }, stateDir: '/state/tg', logFile: '/state/logs/telegram-channel.log' });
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

  it('keeps the error for a launch without the token file variable', () => {
    expect(() => minionsChannelConfig({ env: {}, stateDir: '/s', logFile: '/s/l' })).toThrow(/MINIONS_TELEGRAM_TOKEN_FILE is not set/);
  });
});
