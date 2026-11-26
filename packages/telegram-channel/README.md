# @minions/telegram-channel

The Telegram channel of minions as a standalone package inside this repository: the Bot API client
(`src/bot-api.ts`), the access policy (`src/access.ts`, `src/channel/access-cli.ts`), the pure channel logic
(`src/channel/core.ts`), the stdio JSON-RPC (MCP) channel server (`src/channel/server.ts`), its launch arguments
(`src/channel/launch.ts`), the poller ownership check (`src/isolation.ts`) and the token format check (`src/token.ts`).

- Public entry: `src/index.ts`. Minions imports the package only through it.
- No dependencies, and no imports from the minions `src/` tree (a unit test enforces this); the few helpers it
  needs are copied under `src/util/`.
- Errors are `ChannelError` (code, message, hint, details), the same shape and codes as minions' `MinionsError`.
- Private for now. Minions bundles it from source into `dist/cli.js`; the plugin face (below) has its own bundle,
  `plugin/server/cli.js` (gitignored), built by `npm run build` here or at the repo root.

## Configuration

Everything the package reads from its host comes through one `ChannelConfig` object (`src/config.ts`):
`resolveConfig(partial, env)` fills the defaults below and throws `ChannelError('INVALID_CONFIG')` naming the first bad
option. `runChannelServer(config, deps)` and `new ChannelServer({ config, ... })` read no `process.env` and no fixed
path. Precedence: explicit fields > env (`TELEGRAM_CHANNEL_STATE_DIR`, `CLAUDE_CONFIG_DIR`, `HOME`) > defaults.
Minions builds its own object from its settings and paths (`src/telegram/channel-config.ts`).

| Option | Default | Description |
|---|---|---|
| `token` | `{ file: "<stateDir>/bot-token" }` | Where the server reads the bot token at start: `{ file: <absolute path> }` or `{ env: <variable name> }` (read once, then deleted from the env it was given); never the token itself. |
| `stateDir` | `$TELEGRAM_CHANNEL_STATE_DIR`, else `<$CLAUDE_CONFIG_DIR or ~/.claude>/channels/telegram-channel` | Directory of `access.json`, the offset, the message map and `channel.lock`. |
| `logFile` | `<stateDir>/channel.log` | Redacted append-only log (stdout belongs to JSON-RPC). |
| `access.policy` | `pairing` | DM policy (`pairing` \| `allowlist` \| `disabled`) while `access.json` is absent; once written, the file's value wins. |
| `serverName` | `telegram` | MCP server name: `serverInfo.name` and the `<channel source=...>` tag; minions passes `minions-telegram`. |
| `toolPrefix` | `mcp__<serverName>__` (`toolPrefix()`) | Prefix of the server's tools as Claude Code names them, for a host's hook matcher and allow list. |
| `refFooter` | `true` | Append `ref: #<ref>` to replies; off also stops `reply_to_ref` in owner replies (threading by `reply_to` only). |
| `messageSplit` | `true` | Split an outbound text longer than 4,000 characters (`ref` footer included) into several messages, at a paragraph break, else a line break, else a hard cut; later chunks reply to the previous one and the footer goes on the last. Off: one message, cut hard at Telegram's 4,096. |
| `formatting` | `html` | `html`: render outbound text as Telegram HTML: `**bold**`/`__bold__`, `~~strike~~`, `` `code` ``, fenced blocks, `# heading` (bold) and `- ` / `* ` bullets (`•`); everything else escaped, single `*`/`_` and links left as typed; the `ref` footer stays plain; resent once as plain text when Telegram rejects the markup. `plain`: sent as typed. Polls are always plain. |
| `botCommands` | `/help`, `/status`, `/start` | The server's own commands listed in an owner's `/help` (and a host's bot menu). |
| `extraCommands` | `[]` | Commands the host handles itself, listed before `botCommands` (minions: the gateway's). |
| `pollerPolicy` | `lock` | `lock`: one poller per state dir via `channel.lock`, taken when the `eligible` hook allows (default: first live session wins); `none`: no lock file and no eligibility check. |
| `pollSeconds` | `25` | Long-poll seconds per `getUpdates` (0-50). |
| `inbox` | `{ dir: "<stateDir>/inbox", maxBytes: 20 MB }` | Where owner photos (largest size) and documents are downloaded (dir 0700, files 0600 named `<message_id>-<sanitised name>`; the newest 200 files of the last 7 days are kept) and the size cap (at most 20 MB, the Bot API getFile limit). The notification says `(photo saved: <absolute path>)`. |
| `hints` | `telegram-channel token set` / `access pair` wording | `{ token, auth, conflict, pair }`: what the error messages tell the owner to run; `pair` is sent with a pairing code (`{code}` stands for it). |
| `groups` | absent | Reserved for groups and forum topics (task-179): accepted and ignored with a log line. |

Design: `docs/design/telegram-channel.md`, "Package layout"; `docs/design/telegram-plugin.md`, "Configuration surface".

## Claude Code plugin (plain `claude`, no minions)

`plugin/` is a Claude Code plugin: a plain `claude` session that loads it gets Telegram owner messages as channel
notifications (with reply metadata), the `reply`, `poll` and `close_poll` tools, pairing and `ref: #` threading.
Verified against **Claude Code 2.1.311** (`claude --help`, and the flag parser in that binary).

```
plugin/
  .claude-plugin/plugin.json          the manifest (name telegram-channel)
  .mcp.json                           the channel server: node ${CLAUDE_PLUGIN_ROOT}/server/cli.js serve (no token, no env)
  skills/telegram-channel/SKILL.md    how the model talks with the owner: threading, refs, polls, bare numbers, pairing
  server/cli.js                       the bundled `telegram-channel` bin (build output, gitignored)
```

### Set up

1. Build once: `npm run build` (in this directory or at the repo root). Node 22 or newer.
2. Store the bot token (from @BotFather), read from stdin into `<stateDir>/bot-token` (0600):
   `node plugin/server/cli.js token set` and paste the token, then Ctrl-D. The token never goes into a config file,
   an argument or the plugin's `.mcp.json`.
3. Start Claude Code with the plugin and the development-channels flag (print the exact line with
   `node plugin/server/cli.js print-launch`):

   ```sh
   claude --plugin-dir <repo>/packages/telegram-channel/plugin \
          --dangerously-load-development-channels plugin:telegram-channel@inline
   ```

   **This is a development channel.** Channels are a research preview and this one is not on Anthropic's approved
   list, so the flag is needed **at every start**, and Claude Code shows **"WARNING: Loading development channels"**
   every time: confirm it ("I am using this for local development"). There is no way around the dialog, and none is
   attempted. On claude.ai Team/Enterprise the org must also allow channels (`channelsEnabled` in managed settings).
4. DM your bot. It answers with a pairing code; approve it **in a terminal** (never over Telegram, and never by asking
   the model): `node plugin/server/cli.js access pair <code>`, then lock it down with
   `node plugin/server/cli.js access policy allowlist`. `access list` and `access remove <id>` manage the list. Every
   change asks for a typed confirmation.

`plugin:telegram-channel@inline` is the tagged spec for a `--plugin-dir` plugin: Claude Code 2.1.311 accepts
`plugin:<name>@<marketplace>` and names a `--plugin-dir` plugin's source `<name>@inline`. If that form is refused on your
version, use the fallback `node plugin/server/cli.js print-launch --mcp-config`: it prints
`claude --mcp-config '<inline JSON naming this server>' --strict-mcp-config --dangerously-load-development-channels server:telegram`
(the `server:` form minions runs every day; the skill is not loaded then, the server's short instructions still are).

### Commands

`telegram-channel serve | access pair <code> | access policy <p> | access remove <id> | access list | token set |
print-launch [--mcp-config]`, each with an optional `--config <file>`.

### Config file and state

The bin builds its `ChannelConfig` from a JSON file plus the env: `--config <file>`, else `$TELEGRAM_CHANNEL_CONFIG`,
else `<stateDir>/config.json` when it exists. The file holds any options of the table above (absolute paths), for
example `{ "token": { "env": "MY_BOT_TOKEN" }, "access": { "policy": "allowlist" } }`. Precedence, lowest first:
defaults < file < env (`TELEGRAM_CHANNEL_STATE_DIR`).

The default state dir is `<$CLAUDE_CONFIG_DIR or ~/.claude>/channels/telegram-channel` (access.json, the bot token,
offset, message map, `channel.lock`, `channel.log`). Claude Code 2.1.311 also has a per-plugin data dir
(`${CLAUDE_PLUGIN_DATA}`), but it is not the default: the `access` and `token` commands run in a terminal outside
Claude Code, where that path is unknown, so the server and the commands share the fixed default instead.

One poller per bot: the first live session that starts the server holds `channel.lock` and polls; a second session with
the plugin answers "channel not active in this session" until the first exits and the second reconnects (`/mcp`).

