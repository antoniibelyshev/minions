# @minions/telegram-channel

The Telegram channel of minions as a standalone package inside this repository: the Bot API client
(`src/bot-api.ts`), the access policy (`src/access.ts`, `src/channel/access-cli.ts`), the pure channel logic
(`src/channel/core.ts`), the stdio JSON-RPC (MCP) channel server (`src/channel/server.ts`), its launch arguments
(`src/channel/launch.ts`), the poller ownership check (`src/isolation.ts`) and the token format check (`src/token.ts`).

- Public entry: `src/index.ts`. Minions imports the package only through it.
- No dependencies, and no imports from the minions `src/` tree (a unit test enforces this); the few helpers it
  needs are copied under `src/util/`.
- Errors are `ChannelError` (code, message, hint, details), the same shape and codes as minions' `MinionsError`.
- Private for now, with no separate build: minions bundles it from source into `dist/cli.js`.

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
| `botCommands` | `/help`, `/status`, `/start` | The server's own commands listed in an owner's `/help` (and a host's bot menu). |
| `extraCommands` | `[]` | Commands the host handles itself, listed before `botCommands` (minions: the gateway's). |
| `pollerPolicy` | `lock` | `lock`: one poller per state dir via `channel.lock`, taken when the `eligible` hook allows (default: first live session wins); `none`: no lock file and no eligibility check. |
| `pollSeconds` | `25` | Long-poll seconds per `getUpdates` (0-50). |
| `inbox` | `{ dir: "<stateDir>/inbox", maxBytes: 20 MB }` | Where owner photos (largest size) and documents are downloaded (dir 0700, files 0600 named `<message_id>-<sanitised name>`; the newest 200 files of the last 7 days are kept) and the size cap (at most 20 MB, the Bot API getFile limit). The notification says `(photo saved: <absolute path>)`. |
| `hints` | `telegram-channel token set` wording | `{ token, auth, conflict }`: what the error messages tell the owner to run. |
| `groups` | absent | Reserved for groups and forum topics (task-179): accepted and ignored with a log line. |

Design: `docs/design/telegram-channel.md`, "Package layout"; `docs/design/telegram-plugin.md`, "Configuration surface".
