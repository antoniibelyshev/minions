// communication.channel resolution (src/telegram/channel.ts): the matrix of configured value × token ×
// runtime, the channel server check fallback, and the coordinator launch decision built on it.
import { describe, expect, it } from 'vitest';
import type { ChannelSetting, MinionsConfig } from '../../src/config/schema.js';
import type { RunResult } from '../../src/core/exec.js';
import { decideTelegram, runtimeChannelFacts } from '../../src/runtime/coordinator.js';
import { resolveChannel, type ChannelFacts } from '../../src/telegram/channel.js';
import { hostChannelServerProbe } from '../../packages/telegram-channel/src/channel/launch.js';
import { defaults } from '../helpers.js';

const available = () => hostChannelServerProbe({ claudeVersion: '2.1.308 (Claude Code)', token: 'ok', command: true });
const noBun = () => hostChannelServerProbe({ claudeVersion: '2.0.1 (Claude Code)', token: 'ok', command: true });
const TOKEN = '123456789:AAHfakefakefakefakefakefakefake_-0123';

describe('resolution matrix: channel × token stored × runtime', () => {
  const cases: [ChannelSetting, ChannelFacts['token'], ChannelFacts['runtime'], 'terminal' | 'telegram', boolean, RegExp][] = [
    ['terminal', 'ok', 'docker', 'terminal', false, /^communication.channel is terminal$/],
    ['terminal', 'missing', 'docker', 'terminal', false, /^communication.channel is terminal$/],
    ['terminal', 'ok', 'host', 'terminal', false, /^communication.channel is terminal$/],
    ['terminal', 'missing', 'host', 'terminal', false, /^communication.channel is terminal$/],
    ['auto', 'ok', 'docker', 'telegram', true, /^auto: Telegram bot token stored and the minions channel server is available$/],
    ['auto', 'missing', 'docker', 'terminal', false, /^auto: no Telegram bot token is stored.*minions auth telegram/],
    ['auto', 'ok', 'host', 'telegram', true, /^auto: Telegram bot token stored and the minions channel server is available$/],
    ['auto', 'missing', 'host', 'terminal', false, /^auto: the host runtime runs the coordinator in the terminal \(no Telegram bot token is stored\)$/],
    ['telegram', 'ok', 'docker', 'telegram', true, /minions channel server is available/],
    ['telegram', 'missing', 'docker', 'terminal', true, /not provisioned; run `minions auth telegram`/],
    ['telegram', 'ok', 'host', 'telegram', true, /minions channel server is available/],
    ['telegram', 'missing', 'host', 'terminal', true, /not provisioned; run `minions auth telegram`/],
  ];
  for (const [channel, token, runtime, effective, wants, reason] of cases) {
    it(`${channel} / token ${token} / ${runtime} -> ${effective}`, () => {
      const r = resolveChannel(channel, { token, runtime, network: 'outbound-internet', probe: available() });
      expect(r).toMatchObject({ configured: channel, effective, wantsTelegram: wants, degraded: wants && effective === 'terminal' });
      expect(r.reason).toMatch(reason);
    });
  }

  it('runtimeChannelFacts on a host project: auto without a token is terminal and does not point at Telegram setup', () => {
    const facts = runtimeChannelFacts(defaults(), { state: 'missing' }, undefined, true);
    expect(facts.runtime).toBe('host');
    const r = resolveChannel('auto', facts);
    expect(r).toMatchObject({ effective: 'terminal', wantsTelegram: false });
    expect(r.reason).toMatch(/host runtime runs the coordinator in the terminal/);
    expect(r.reason).not.toMatch(/minions auth telegram|enables Telegram|BotFather/);
    // the Docker runtime still names how to enable Telegram
    expect(resolveChannel('auto', runtimeChannelFacts(defaults(), { state: 'missing' }, undefined, false)).reason).toMatch(/`minions auth telegram` enables Telegram/);
  });

  it('auto follows the telegram fallback semantics: network none, invalid token, probe not run / failing', () => {
    const base = { token: 'ok', runtime: 'docker', network: 'outbound-internet' } as const;
    expect(resolveChannel('auto', { ...base, network: 'none', probe: available() })).toMatchObject({ effective: 'terminal', cause: 'network-none', degraded: true });
    expect(resolveChannel('auto', { ...base, token: 'invalid', tokenDetail: 'not a Telegram bot token', probe: available() }))
      .toMatchObject({ effective: 'terminal', cause: 'invalid-token', reason: expect.stringMatching(/not a Telegram bot token/) });
    expect(resolveChannel('auto', { ...base, probe: null })).toMatchObject({ effective: 'terminal', cause: 'probe-not-run' });
    const failing = resolveChannel('auto', { ...base, probe: noBun() });
    expect(failing).toMatchObject({ effective: 'terminal', cause: 'plugin-unavailable', degraded: true });
    expect(failing.reason).toMatch(/^auto: .*2\.0\.1/);
    // Host-side prediction (no probe): Telegram expected, decided at launch.
    expect(resolveChannel('auto', base)).toMatchObject({ effective: 'telegram', cause: 'unchecked' });
    expect(resolveChannel('telegram', base)).toMatchObject({ effective: 'telegram', cause: 'unchecked' });
  });
});

describe('coordinator launch decision uses the same resolution', () => {
  const cfg = (channel: ChannelSetting, over: Partial<MinionsConfig['container']> = {}) => {
    const c = defaults();
    c.communication.channel = channel;
    Object.assign(c.container, over);
    return c;
  };
  const tok = { state: 'ok' as const, token: TOKEN, botId: '123456789' };

  it('mode default: independent auto, supervised terminal', () => {
    expect(defaults().communication.channel).toBe('auto');
    expect(defaults('supervised').communication.channel).toBe('terminal');
  });

  it('auto: enabled with a mounted token and an available plugin in docker; terminal otherwise', () => {
    expect(decideTelegram(cfg('auto'), tok, available(), false)).toMatchObject({ enabled: true, reason: expect.stringMatching(/auto: bot token stored/) });
    expect(decideTelegram(cfg('auto'), { state: 'missing' }, null, false)).toMatchObject({ enabled: false, reason: expect.stringMatching(/^auto: no Telegram bot token/) });
    expect(decideTelegram(cfg('auto'), tok, noBun(), false)).toMatchObject({ enabled: false, reason: expect.stringMatching(/2\.0\.1/) });
    expect(decideTelegram(cfg('auto', { network: 'none' }), tok, available(), false)).toMatchObject({ enabled: false, reason: expect.stringMatching(/network is none/) });
  });

  it('explicit telegram and terminal keep their semantics', () => {
    expect(decideTelegram(cfg('telegram'), tok, available(), false)).toMatchObject({ enabled: true });
    expect(decideTelegram(cfg('terminal'), tok, available(), false)).toEqual({ enabled: false, reason: 'communication.channel is terminal' });
  });
});

describe('host runtime: the minions channel server decides, with a precise fallback reason', () => {
  const cfg = (channel: ChannelSetting) => { const c = defaults(); c.communication.channel = channel; return c; };
  const tok = { state: 'ok' as const, token: TOKEN, botId: '123456789' };
  const probe = (claudeVersion: string | null, command = true) => hostChannelServerProbe({ claudeVersion, token: 'ok', command });

  it('enables the minions server (not the plugin) when Claude Code is new enough and the shim exists', () => {
    const d = decideTelegram(cfg('auto'), tok, probe('2.1.308 (Claude Code)'), true);
    expect(d).toMatchObject({ enabled: true, server: 'minions', reason: expect.stringMatching(/minions channel server server:minions-telegram/) });
    // container.network does not apply on the host.
    const none = cfg('telegram'); none.container.network = 'none';
    expect(decideTelegram(none, tok, probe('2.1.308'), true)).toMatchObject({ enabled: true, server: 'minions' });
    // Docker uses the same server.
    expect(decideTelegram(cfg('telegram'), tok, available(), false).server).toBe('minions');
  });

  it('falls back to terminal naming the cause: old Claude Code, no version, missing shim, missing token', () => {
    expect(decideTelegram(cfg('telegram'), tok, probe('2.1.200 (Claude Code)'), true))
      .toEqual({ enabled: false, reason: expect.stringMatching(/Claude Code 2\.1\.200 predates the development channel flag --dangerously-load-development-channels .*needs 2\.1\.292/) });
    expect(decideTelegram(cfg('telegram'), tok, probe(null), true).reason).toMatch(/could not read the Claude Code version/);
    expect(decideTelegram(cfg('auto'), tok, probe('2.1.308', false), true).reason).toMatch(/^auto: .*host runtime shim .* is missing/);
    expect(decideTelegram(cfg('telegram'), { state: 'missing' }, undefined, true)).toEqual({ enabled: false, reason: expect.stringMatching(/not provisioned/) });
    expect(decideTelegram(cfg('telegram'), tok, null, true).reason).toMatch(/channel server check did not run/);
  });
});
