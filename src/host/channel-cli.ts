// communication.channel of a registered project, resolved on the host.
import type { MinionsConfig } from '../config/schema.js';
import { resolveChannel, type ChannelResolution, type ChannelFacts } from '../telegram/channel.js';
import { loadCredentialRefs, type CredentialsJson } from './credentials.js';
import type { ProjectJson } from './project.js';
import { topicIdOf } from './registry.js';
import { runtimeOf } from './runtime.js';

/**
 * Host runtime with Telegram (task-6): the coordinator loads the minions channel server through the development channel
 * flag, which Claude Code confirms at every start, and pairing is a host terminal command.
 */
export const HOST_CHANNEL_NOTE = 'Telegram in the host runtime uses the minions channel server: Claude Code asks to confirm "Loading development channels" at every coordinator start (attach and choose "I am using this for local development"). Pair with `minions telegram access pair <code>` in a terminal on the host, then `minions telegram access policy allowlist`.';

/** Whether the project can use Telegram: it has a topic, or a stored bot token reference (no secret store access, no network). */
export async function telegramTokenStored(projectId: string): Promise<boolean> {
  return await topicIdOf(projectId) !== undefined || !!(await loadCredentialRefs(projectId).catch((): CredentialsJson => ({ version: 1 }))).telegram;
}

/** Host-side channel facts: stored token reference and runtime. The plugin probe is left to the launch. */
export async function hostChannelFacts(project: ProjectJson, opts: { token?: ChannelFacts['token']; probe?: ChannelFacts['probe'] } = {}): Promise<ChannelFacts> {
  const token = opts.token ?? ((await telegramTokenStored(project.projectId)) ? 'ok' : 'missing');
  return { token, runtime: runtimeOf(project), ...(opts.probe !== undefined ? { probe: opts.probe } : {}) };
}

/** communication.channel of a registered project, resolved on the host (prediction: the launch runs the plugin probe). */
export async function hostChannel(project: ProjectJson, config: Pick<MinionsConfig, 'communication'>, opts: Parameters<typeof hostChannelFacts>[1] = {}): Promise<ChannelResolution> {
  return resolveChannel(config.communication.channel, await hostChannelFacts(project, opts));
}
