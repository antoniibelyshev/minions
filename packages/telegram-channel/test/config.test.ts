// resolveConfig (task-182): defaults, the env layer, explicit fields and invalid values. Pure: no files, no network.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SERVER_COMMANDS } from '../src/channel/core.js';
import { DEFAULT_HINTS, resolveConfig, toolPrefix } from '../src/config.js';
import { ChannelError } from '../src/util/errors.js';

describe('resolveConfig', () => {
  it('fills every option with its documented default', () => {
    const c = resolveConfig({}, { CLAUDE_CONFIG_DIR: '/home/u/.claude-x' });
    const state = '/home/u/.claude-x/channels/telegram-channel';
    expect(c).toEqual({
      token: { file: join(state, 'bot-token') }, stateDir: state, logFile: join(state, 'channel.log'), access: { policy: 'pairing' },
      serverName: 'telegram', toolPrefix: 'mcp__telegram__', refFooter: true, messageSplit: true, formatting: 'html', botCommands: SERVER_COMMANDS, extraCommands: [],
      pollerPolicy: 'lock', pollSeconds: 25, hints: DEFAULT_HINTS, inbox: { dir: join(state, 'inbox'), maxBytes: 20 * 1024 * 1024 },
    });
    expect(c.groups).toBeUndefined();
  });

  it('state dir: explicit field > TELEGRAM_CHANNEL_STATE_DIR > CLAUDE_CONFIG_DIR > HOME/.claude; derived paths follow it', () => {
    expect(resolveConfig({ stateDir: '/s' }, { TELEGRAM_CHANNEL_STATE_DIR: '/e' })).toMatchObject({ stateDir: '/s', token: { file: '/s/bot-token' }, logFile: '/s/channel.log' });
    expect(resolveConfig({}, { TELEGRAM_CHANNEL_STATE_DIR: '/e', CLAUDE_CONFIG_DIR: '/c' }).stateDir).toBe('/e');
    expect(resolveConfig({}, { HOME: '/h' }).stateDir).toBe('/h/.claude/channels/telegram-channel');
    expect(resolveConfig({}, {}).stateDir).toBe(join(homedir(), '.claude', 'channels', 'telegram-channel'));
  });

  it('takes an env token source and derives the tool prefix from the server name unless given', () => {
    const c = resolveConfig({ stateDir: '/s', token: { env: 'MY_BOT_TOKEN' }, serverName: 'minions-telegram', hints: { auth: 'run x' } }, {});
    expect(c.token).toEqual({ env: 'MY_BOT_TOKEN' });
    expect(c.toolPrefix).toBe('mcp__minions-telegram__');
    expect(c.toolPrefix).toBe(toolPrefix('minions-telegram'));
    expect(c.hints).toEqual({ ...DEFAULT_HINTS, auth: 'run x' });
    expect(resolveConfig({ stateDir: '/s', toolPrefix: 'mcp__plugin_tg_telegram__' }).toolPrefix).toBe('mcp__plugin_tg_telegram__');
  });

  it('turns off the ref footer and the lock, and takes a group with or without a topic', () => {
    const groups = { chatId: -100, threadId: 7, ownerId: 42 };
    expect(resolveConfig({ stateDir: '/s', refFooter: false, pollerPolicy: 'none', groups })).toMatchObject({ refFooter: false, pollerPolicy: 'none', groups });
    expect(resolveConfig({ stateDir: '/s', groups: { ...groups, threadId: null } }).groups?.threadId).toBeNull();
  });

  it('rejects a bad value with INVALID_CONFIG naming the option', () => {
    for (const [bad, msg] of [
      [{ pollerPolicy: 'newest-wins' }, /pollerPolicy: must be one of lock, none/],
      [{ access: { policy: 'open' } }, /access\.policy: must be one of pairing, allowlist, disabled/],
      [{ token: { file: '/t', env: 'X' } }, /option token: must be/],
      [{ token: '123456789:AAH-the-token-itself' }, /option token: must be/],
      [{ token: { env: 'not a name' } }, /token\.env/],
      [{ token: { file: 'relative/token' } }, /token\.file: must be an absolute path/],
      [{ stateDir: 'relative' }, /stateDir: must be an absolute path/],
      [{ serverName: 'has space' }, /serverName/],
      [{ refFooter: 'yes' }, /refFooter: must be true or false/],
      [{ messageSplit: 'no' }, /messageSplit: must be true or false/],
      [{ formatting: 'markdown' }, /formatting: must be one of html, plain/],
      [{ pollSeconds: 90 }, /pollSeconds/],
      [{ botCommands: [{ command: 'Help!', description: 'x' }] }, /botCommands\[0\]\.command/],
      [{ hints: { token: '' } }, /hints\.token/],
      [{ inbox: { maxBytes: 21 * 1024 * 1024 } }, /inbox\.maxBytes/],
      [{ groups: true }, /groups: must be/],
      [{ groups: { chatId: '-100', threadId: 7, ownerId: 42 } }, /groups\.chatId/],
      [{ groups: { chatId: -100, threadId: 1, ownerId: 42 } }, /groups\.threadId/],
      [{ groups: { chatId: -100, threadId: 7 } }, /groups\.ownerId/],
      [{ inbox: { dir: 'inbox' } }, /inbox\.dir: must be an absolute path/],
    ] as const) {
      let err: unknown;
      try { resolveConfig({ stateDir: '/s', ...(bad as object) }, {}); } catch (e) { err = e; }
      expect(err, String(msg)).toBeInstanceOf(ChannelError);
      expect(err).toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringMatching(msg) });
      expect((err as Error).message).not.toContain('AAH-the-token-itself');
    }
  });
});
