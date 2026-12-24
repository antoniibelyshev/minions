// The ChannelConfig minions passes to the Telegram channel package (docs/design/telegram-plugin.md section 3, "Minions
// passes"; task-182). Built from minions' own launch env and paths, never from the package's env or config file, so
// the channel server and the gateway behave exactly as before the config object: the token file named by
// MINIONS_TELEGRAM_TOKEN_FILE, the runtime's state dir and log file, server name minions-telegram (its tool prefix,
// hook matcher and launch spec derive from the same constant), the ref footer on, the lock with coordinator wins.
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';
import {
  CHANNEL_SERVER_NAME, resolveConfig, TOKEN_FILE_ENV, type BotMenuCommand, type ChannelConfig, type ChannelGroups, type ChannelHints,
} from '../../packages/telegram-channel/src/index.js';

/** The minions wording of the channel's error hints. */
export const MINIONS_CHANNEL_HINTS: ChannelHints = {
  token: 'Run `minions auth telegram` on the host.',
  auth: 'Store the token again with `minions auth telegram` on the host.',
  conflict: 'Stop the other poller or remove the webhook.',
  pair: 'approve it on the host: `minions telegram access pair {code}` in the project directory (never over Telegram).',
};

/**
 * Where owner photos and documents land: under the runtime state dir, which sessions may read and send files from
 * (fileRoots), never in the channel's own state dir (access.json, the lock), which is denied to them.
 */
export const telegramInboxDir = (state: string) => join(state, 'telegram-inbox');

/** `stateDir` is the channel's own state dir, `state` the runtime's; with `groups` (the project's topic) no token is needed or read. */
export function minionsChannelConfig(o: { env: NodeJS.ProcessEnv; stateDir: string; state: string; logFile: string; extraCommands?: BotMenuCommand[]; groups?: ChannelGroups }): ChannelConfig {
  const file = o.env[TOKEN_FILE_ENV];
  if (!file && !o.groups) throw new MinionsError('PRECONDITION', `${TOKEN_FILE_ENV} is not set: the channel server reads the bot token only from that file.`, 'The coordinator launch sets it; run `minions auth telegram` on the host to store a token.');
  return resolveConfig({
    ...(o.groups ? { groups: o.groups } : { token: { file: file! } }), stateDir: o.stateDir, inbox: { dir: telegramInboxDir(o.state) }, logFile: o.logFile, access: { policy: 'pairing' }, serverName: CHANNEL_SERVER_NAME,
    refFooter: true, messageSplit: true, formatting: 'html', pollerPolicy: 'lock', pollSeconds: 25, hints: MINIONS_CHANNEL_HINTS, ...(o.extraCommands ? { extraCommands: o.extraCommands } : {}),
  }, {});
}
