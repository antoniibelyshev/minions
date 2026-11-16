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

Design: `docs/design/telegram-channel.md`, "Package layout".
