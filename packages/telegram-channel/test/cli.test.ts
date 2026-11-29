// The `telegram-channel` bin (src/cli.ts, task-183): config file + env, token set, print-launch, access, usage.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { launchCommand, loadCliConfig, PLUGIN_CHANNEL_SPEC, runCli, type CliIo } from '../src/cli.js';

const TOKEN = '123456789:AAHfaketokenfaketokenfaketoken_-1234';
let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tg-cli-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function cli(argv: string[], o: { env?: Record<string, string | undefined>; stdin?: string; isTty?: boolean; answer?: string } = {}) {
  let out = '';
  let err = '';
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on('data', (d: Buffer) => { out += d.toString(); });
  stderr.on('data', (d: Buffer) => { err += d.toString(); });
  const stdin = new PassThrough();
  stdin.end(o.stdin ?? '');
  const io: CliIo = {
    env: o.env ?? { HOME: dir, TELEGRAM_CHANNEL_STATE_DIR: dir }, stdin, stdout, stderr, isTty: o.isTty ?? false, ask: async () => o.answer ?? null,
    proc: { alive: () => true, startTime: () => null, cmdline: () => null, parentOf: () => null, kill: () => undefined }, cliPath: '/opt/tc/plugin/server/cli.js',
  };
  return runCli(argv, io).then((code) => ({ code, out, err }));
}

describe('loadCliConfig', () => {
  it('reads --config, else $TELEGRAM_CHANNEL_CONFIG, else <stateDir>/config.json; the env state dir beats the file', async () => {
    const file = join(dir, 'c.json');
    writeFileSync(file, JSON.stringify({ stateDir: '/from-file', refFooter: false, access: { policy: 'allowlist' } }));
    expect(await loadCliConfig(file, { HOME: dir })).toMatchObject({ stateDir: '/from-file', refFooter: false, access: { policy: 'allowlist' } });
    expect(await loadCliConfig(undefined, { HOME: dir, TELEGRAM_CHANNEL_CONFIG: file })).toMatchObject({ stateDir: '/from-file' });
    expect(await loadCliConfig(file, { HOME: dir, TELEGRAM_CHANNEL_STATE_DIR: '/from-env' })).toMatchObject({ stateDir: '/from-env', refFooter: false });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ serverName: 'tg' }));
    expect(await loadCliConfig(undefined, { HOME: dir, TELEGRAM_CHANNEL_STATE_DIR: dir })).toMatchObject({ serverName: 'tg', stateDir: dir });
  });

  it('defaults without a file; a named missing file, bad JSON or a bad option is INVALID_CONFIG', async () => {
    expect(await loadCliConfig(undefined, { HOME: dir })).toMatchObject({ stateDir: join(dir, '.claude', 'channels', 'telegram-channel'), serverName: 'telegram' });
    await expect(loadCliConfig(join(dir, 'nope.json'), { HOME: dir })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    writeFileSync(join(dir, 'bad.json'), '{');
    await expect(loadCliConfig(join(dir, 'bad.json'), { HOME: dir })).rejects.toThrow(/not valid JSON/);
    writeFileSync(join(dir, 'arr.json'), '[]');
    await expect(loadCliConfig(join(dir, 'arr.json'), { HOME: dir })).rejects.toThrow(/JSON object/);
    writeFileSync(join(dir, 'opt.json'), JSON.stringify({ pollerPolicy: 'newest-wins' }));
    await expect(loadCliConfig(join(dir, 'opt.json'), { HOME: dir })).rejects.toThrow(/pollerPolicy/);
  });
});

describe('runCli', () => {
  it('token set writes the token file from stdin and never prints the token; a bad token writes nothing', async () => {
    const ok = await cli(['token', 'set'], { stdin: `bot${TOKEN}\n` });
    expect(ok.code).toBe(0);
    expect(readFileSync(join(dir, 'bot-token'), 'utf8')).toBe(`${TOKEN}\n`);
    expect(ok.out + ok.err).not.toContain(TOKEN);
    const bad = await cli(['token', 'set'], { stdin: 'not-a-token', env: { HOME: dir, TELEGRAM_CHANNEL_STATE_DIR: join(dir, 'other') } });
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/nothing was written/);
    writeFileSync(join(dir, 'env.json'), JSON.stringify({ token: { env: 'MY_TOKEN' } }));
    expect((await cli(['token', 'set', '--config', join(dir, 'env.json')], { stdin: TOKEN })).err).toMatch(/MY_TOKEN/);
  });

  it('print-launch: the plugin dir with the plugin spec, or the inline --mcp-config server: fallback', async () => {
    const plugin = await cli(['print-launch']);
    expect(plugin.out.trim()).toBe(`claude --plugin-dir /opt/tc/plugin --dangerously-load-development-channels ${PLUGIN_CHANNEL_SPEC}`);
    const fallback = launchCommand({ cliPath: '/opt/tc/plugin/server/cli.js', nodePath: '/usr/bin/node', serverName: 'telegram', mcpConfig: true });
    expect(fallback).toEqual(['claude', '--mcp-config', JSON.stringify({ mcpServers: { telegram: { command: '/usr/bin/node', args: ['/opt/tc/plugin/server/cli.js', 'serve'] } } }),
      '--strict-mcp-config', '--dangerously-load-development-channels', 'server:telegram']);
    expect((await cli(['print-launch', '--mcp-config'])).out).toMatch(/^claude --mcp-config '\{"mcpServers":\{"telegram":.*' --strict-mcp-config --dangerously-load-development-channels server:telegram\n$/);
  });

  it('access needs a terminal and a typed confirmation; list works from one', async () => {
    expect((await cli(['access', 'list'])).err).toMatch(/interactive terminal/);
    const list = await cli(['access', 'list'], { isTty: true });
    expect(list.code).toBe(0);
    expect(list.out).toMatch(/DM policy: pairing/);
    expect((await cli(['access', 'policy', 'allowlist'], { isTty: true, answer: 'no' })).err).toMatch(/Not confirmed/);
    expect((await cli(['access', 'policy', 'allowlist'], { isTty: true, answer: 'yes' })).code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8')).dmPolicy).toBe('allowlist');
  });

  it('usage: no command exits 2 with the usage on stderr; --help exits 0; an unknown command exits 2', async () => {
    const none = await cli([]);
    expect(none.code).toBe(2);
    expect(none.err).toMatch(/Usage: telegram-channel/);
    expect((await cli(['--help'])).code).toBe(0);
    const unknown = await cli(['frobnicate']);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toMatch(/Unknown command: frobnicate/);
    expect((await cli(['access', 'pair'])).code).toBe(2);
  });
});
