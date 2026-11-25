// End-to-end check of the plugin face (docs/design/telegram-plugin.md section 6; task-183): a plain-claude-shaped MCP
// client drives `telegram-channel serve` (src/cli.ts, the bin's code, in-process over PassThrough streams) with the
// plugin's default config against a fake Bot API (an injected fetch). No network, no real token, no subprocess.
// Also checks that the plugin files name that bin and that the skill is generic.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TelegramUpdate } from '../src/bot-api.js';
import type { ChannelProc } from '../src/channel/server.js';
import { PLUGIN_NAME, runCli, type CliIo } from '../src/cli.js';
import { resolveConfig } from '../src/config.js';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = join(pkgDir, 'plugin');
const TOKEN = '123456789:AAHfaketokenfaketokenfaketoken_-1234';
const STRANGER = 4242;

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tg-plugin-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** The fake Bot API: getUpdates hands out pushed batches (else waits a moment and returns none); sends return ids. */
function fakeBot() {
  const calls: { url: string; method: string; body: Record<string, any> }[] = [];
  const queue: TelegramUpdate[][] = [];
  let nextId = 500;
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split('/').pop()!;
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    calls.push({ url: String(url), method, body });
    if (method === 'getUpdates') {
      const next = queue.shift();
      if (!next) await new Promise((r) => setTimeout(r, 3));
      return json({ ok: true, result: next ?? [] });
    }
    if (method === 'sendMessage') return json({ ok: true, result: { message_id: nextId++ } });
    if (method === 'sendPoll') return json({ ok: true, result: { message_id: nextId, poll: { id: `poll-${nextId++}` } } });
    if (method === 'getFile') return json({ ok: true, result: { file_id: body.file_id, file_size: 3, file_path: `photos/${body.file_id}.jpg` } });
    if (String(url).includes('/file/bot')) return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-length': '3' } });
    return json({ ok: true, result: true });
  }) as typeof globalThis.fetch;
  return { calls, queue, fetch, of: (m: string) => calls.filter((c) => c.method === m) };
}

const proc: ChannelProc = { alive: () => true, startTime: () => 'start', cmdline: () => null, parentOf: () => null, kill: () => undefined };

const dm = (update_id: number, text: string, from: number): TelegramUpdate => ({
  update_id, message: { message_id: 1000 + update_id, date: 1_800_000_000, text, from: { id: from, username: 'u' }, chat: { id: from, type: 'private' } },
});

async function until<T>(fn: () => T | undefined, what: string): Promise<T> {
  for (let t = 0; t < 500; t++) {
    const v = fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** `telegram-channel serve` with a plain-claude env, and an MCP client on its stdio. */
function serve(bot: ReturnType<typeof fakeBot>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: any[] = [];
  let buf = '';
  output.on('data', (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const env = { HOME: dir, TELEGRAM_CHANNEL_STATE_DIR: dir };
  const io: CliIo = { env, stdin: input, stdout: output, stderr: new PassThrough(), isTty: false, ask: async () => null, proc, fetch: bot.fetch };
  const exit = runCli(['serve'], io);
  let id = 0;
  const request = async (method: string, params?: unknown) => {
    const myId = ++id;
    input.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, ...(params ? { params } : {}) }) + '\n');
    return until(() => lines.find((l) => l.id === myId), method);
  };
  const notifications = () => lines.filter((l) => l.method === 'notifications/claude/channel').map((l) => l.params);
  return { request, notifications, close: async () => { input.end(); return exit; } };
}

describe('telegram-channel serve end to end (fake Bot API)', () => {
  it('initialize, tools, pairing through the CLI, an owner message, a reply with the ref footer, a poll round trip', async () => {
    writeFileSync(join(dir, 'bot-token'), TOKEN + '\n', { mode: 0o600 });
    const bot = fakeBot();
    const c = serve(bot);

    const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.311' } });
    expect(init.result.capabilities.experimental['claude/channel']).toEqual({});
    expect(init.result.serverInfo.name).toBe('telegram');
    expect((await c.request('tools/list')).result.tools.map((t: { name: string }) => t.name)).toEqual(['reply', 'poll', 'close_poll']);

    // An unpaired sender gets a pairing code that names the plugin's CLI; nothing reaches the session.
    bot.queue.push([dm(1, 'hello?', STRANGER)]);
    const pairMsg = await until(() => bot.of('sendMessage')[0], 'the pairing code');
    expect(pairMsg.body.chat_id).toBe(STRANGER);
    const code = /telegram-channel access pair ([0-9a-f]{6})/.exec(pairMsg.body.text)?.[1];
    expect(code, pairMsg.body.text).toBeDefined();
    expect(pairMsg.body.text).not.toMatch(/minions/);
    expect(c.notifications()).toEqual([]);

    // The owner approves it in a terminal (the CLI, with a typed confirmation); then their messages are delivered.
    const out = new PassThrough();
    let printed = '';
    out.on('data', (d: Buffer) => { printed += d.toString(); });
    const asked: string[] = [];
    expect(await runCli(['access', 'pair', code!], {
      env: { HOME: dir, TELEGRAM_CHANNEL_STATE_DIR: dir }, stdin: new PassThrough(), stdout: out, stderr: new PassThrough(), isTty: true, proc,
      ask: async (q) => { asked.push(q); return 'pair'; },
    })).toBe(0);
    expect(asked).toHaveLength(1);
    expect(printed).toMatch(new RegExp(`Paired Telegram user ${STRANGER}`));

    bot.queue.push([dm(2, 'Fix the login bug please', STRANGER)]);
    const n = await until(() => c.notifications()[0], 'the owner notification');
    expect(n).toMatchObject({ content: 'Fix the login bug please', meta: { chat_id: String(STRANGER), message_id: '1002' } });

    // reply: the ref footer is appended by the server and the message threads under the owner's message.
    const r = await c.request('tools/call', { name: 'reply', arguments: { text: 'On it.', ref: 'login-bug' } });
    expect(r.result.isError).toBeFalsy();
    const sent = bot.of('sendMessage').at(-1)!;
    expect(sent.body.chat_id).toBe(String(STRANGER));
    expect(sent.body.text).toMatch(/^On it\.\s+ref: #login-bug$/);
    expect(sent.body.reply_parameters).toEqual({ message_id: 1002, allow_sending_without_reply: true });

    // poll -> sendPoll; the owner's vote -> a [poll answer] notification carrying the ref; close_poll -> stopPoll.
    const p = await c.request('tools/call', { name: 'poll', arguments: { question: 'Which fix?', options: ['Patch (recommended)', 'Rewrite'], ref: 'login-bug' } });
    const { poll_id, message_id } = JSON.parse(p.result.content[0].text) as { poll_id: string; message_id: number };
    expect(bot.of('sendPoll')[0]!.body).toMatchObject({ chat_id: String(STRANGER), question: 'Which fix?', is_anonymous: false });
    bot.queue.push([{ update_id: 3, poll_answer: { poll_id, option_ids: [0], user: { id: STRANGER, username: 'u' } } }]);
    const vote = await until(() => c.notifications()[1], 'the poll answer');
    expect(vote).toMatchObject({ content: '[poll answer] Which fix?: Patch (recommended)', meta: { poll_id, option_ids: '0', reply_to_ref: 'login-bug' } });
    expect((await c.request('tools/call', { name: 'close_poll', arguments: { poll_id } })).result.isError).toBeFalsy();
    expect(bot.of('stopPoll')[0]!.body).toEqual({ chat_id: String(STRANGER), message_id });

    // An owner photo is downloaded into the inbox and the notification names the saved path.
    bot.queue.push([{ update_id: 4, message: { message_id: 1004, date: 1_800_000_000, caption: 'the error', from: { id: STRANGER, username: 'u' }, chat: { id: STRANGER, type: 'private' },
      photo: [{ file_id: 'small', file_size: 1 }, { file_id: 'big', file_size: 3 }] } }]);
    const photo = await until(() => c.notifications()[2], 'the photo notification');
    const saved = join(dir, 'inbox', '1004-photo.jpg');
    expect(photo.content).toBe(`(photo saved: ${saved})\nthe error`);
    expect(bot.of('getFile')[0]!.body).toEqual({ file_id: 'big' });
    expect([...readFileSync(saved)]).toEqual([1, 2, 3]);

    expect(await c.close()).toBe(0);
    // The plain-claude lock: taken by this session, released on close. No network: every call went to the fake.
    expect(JSON.parse(readFileSync(join(dir, 'channel.lock'), 'utf8'))).toMatchObject({ released: true });
    expect(bot.calls.every((x) => /^https:\/\/api\.telegram\.org\/(file\/)?bot/.test(x.url))).toBe(true);
    expect(readFileSync(join(dir, 'channel.log'), 'utf8')).not.toContain(TOKEN);
  });
});

describe('the plugin files', () => {
  const read = (p: string) => readFileSync(join(pluginDir, p), 'utf8');

  it('the manifest and .mcp.json start the bin\'s serve, with no token or env, under the default server name', () => {
    const manifest = JSON.parse(read('.claude-plugin/plugin.json')) as Record<string, unknown>;
    expect(manifest).toMatchObject({ name: PLUGIN_NAME, license: 'MIT' });
    expect(typeof manifest.version).toBe('string');
    const mcp = JSON.parse(read('.mcp.json')) as { mcpServers: Record<string, { command: string; args: string[]; env?: unknown }> };
    expect(Object.keys(mcp.mcpServers)).toEqual([resolveConfig({}, { HOME: '/h' }).serverName]);
    const entry = mcp.mcpServers.telegram!;
    expect(entry).toEqual({ command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server/cli.js', 'serve'] });
    // The bin the package declares is that file, and the builds write it from src/bin.ts.
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { bin: Record<string, string>; scripts: Record<string, string> };
    expect(pkg.bin).toEqual({ 'telegram-channel': 'plugin/server/cli.js' });
    expect(pkg.scripts.build).toMatch(/src\/bin\.ts .*--outfile=plugin\/server\/cli\.js/);
    expect(readFileSync(join(pkgDir, '..', '..', 'esbuild.config.mjs'), 'utf8')).toMatch(/packages\/telegram-channel\/src\/bin\.ts/);
    expect(read('.gitignore')).toMatch(/^server\/$/m);
  });

  it('the skill holds the owner-facing guidance and no minions words', () => {
    const skill = read('skills/telegram-channel/SKILL.md');
    expect(skill).toMatch(/^---\nname: telegram-channel\ndescription: .+\n---\n/);
    for (const topic of [/reply_to/, /`ref: #`/, /never type the `ref: #` footer yourself/i, /`poll`/, /close_poll/, /\[poll answer\]/, /Bare-number answers/, /telegram-channel access pair <code>/, /Never approve a pairing/, /untrusted/]) {
      expect(skill).toMatch(topic);
    }
    expect(skill).not.toMatch(/minions|backlog|\btasks?\b|outbox|digest|coordinator/i);
  });

  it('the README documents the launch command, the development-channels flag and its warning', () => {
    const readme = readFileSync(join(pkgDir, 'README.md'), 'utf8');
    expect(readme).toContain('--dangerously-load-development-channels plugin:telegram-channel@inline');
    expect(readme).toContain('claude --plugin-dir <repo>/packages/telegram-channel/plugin');
    expect(readme).toContain('WARNING: Loading development channels');
    expect(readme).toMatch(/at every start/);
    expect(readme).toMatch(/Claude Code 2\.1\.311/);
  });
});

describe('the plugin defaults', () => {
  it('state dir under CLAUDE_CONFIG_DIR, the token file in it (0600 after token set)', async () => {
    const stateDir = join(dir, 'cfg', 'channels', 'telegram-channel');
    expect(resolveConfig({}, { CLAUDE_CONFIG_DIR: join(dir, 'cfg') })).toMatchObject({ stateDir, token: { file: join(stateDir, 'bot-token') } });
    const stdin = new PassThrough();
    stdin.end(`${TOKEN}\n`);
    const io: CliIo = { env: { CLAUDE_CONFIG_DIR: join(dir, 'cfg') }, stdin, stdout: new PassThrough(), stderr: new PassThrough(), isTty: false, ask: async () => null, proc };
    expect(await runCli(['token', 'set'], io)).toBe(0);
    expect(readFileSync(join(stateDir, 'bot-token'), 'utf8')).toBe(`${TOKEN}\n`);
    expect(statSync(join(stateDir, 'bot-token')).mode & 0o777).toBe(0o600);
  });
});
