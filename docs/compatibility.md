# Compatibility (v0.1)

minions has one runtime, the host runtime ([guide: The runtime](guide.md#the-runtime)). The Docker
runtime, its image and its pins were removed ([design/host-only-runtime.md](design/host-only-runtime.md)).

## Tested matrix

| Component | Tested | Notes |
| - | - | - |
| Host OS | macOS 15.8 (Darwin 24.6), Apple Silicon (arm64) | Only tested host. macOS only: Linux is not supported (see [Linux](#linux)). |
| Host Node.js | 22.13+ required; tested 25.6 (dev), 22.x (CI target) | Runs the minions CLI and the runtime helpers. |
| Claude Code (host) | 2.1.292 | Installed by you. Sandbox keys checked against this version's settings schema; doctor warns on other versions. |
| Claude Code flags/fields used optionally | `--model`, `--effort <low\|medium\|high\|xhigh\|max>`, agent frontmatter `effort` | Verified in 2.1.292 (`claude --help`, agent definition schema). Sent only when `models.coordinator` / `models.effort` / `models.effortByRole` are set (`minions:engineer-deep` always carries an `effort`). The Agent tool's `model` accepts only the aliases `sonnet`, `opus`, `haiku`, `fable`; full IDs go in frontmatter. |
| Backlog.md (host) | 1.54.0 | Installed by you (`npm install -g backlog.md@1.54.0`). |
| tmux (host) | fake only in e2e | `brew install tmux`; any 3.x expected to work (`-L`, `new-session -A/-d`, `has-session`, `kill-server`). |
| Claude Code sandbox | `@anthropic-ai/sandbox-runtime` 0.0.81 (as bundled with Claude Code 2.1.311) | The per-lease read-fence probes run against its real macOS profile in an integration test; rerun it after a Claude Code upgrade. |

`npm run e2e:host` (scripts/e2e-host.sh) drives the host runtime end to end without a Claude login: init,
doctor host checks, `start --no-attach` (separate clone, 0700 dirs), the lease
flow through the shim, host-delegated status/pause/resume, a coordinator launch through a fake tmux and
fake claude (dedicated `-L` server, sandbox settings, user `GH_TOKEN` dropped), a shim path with a space,
`pull`, helper-mode Claude key (`apiKeyHelper` quoting), and `uninstall --delete-data`. It installs the real `backlog.md@1.54.0` into its temp dir.
A unit test (test/e2e-scripts.test.ts) resolves every `minions` invocation in the script against the real
command tree, so a removed command or option fails `npm run test:unit`.

## Linux

Not supported for now. The host runtime's sandbox profile targets Seatbelt (macOS), and no Linux host
review exists (bubblewrap-based sandboxing, `/tmp/tmux-<uid>` handling and the Secret Service store
would need their own task). `install.sh` stops on Linux with a "macOS only for now" message. Linux
worked only through the removed Docker runtime, as a preview with no live run recorded.

## Known gaps

- **Intel (amd64) Macs** are not tested.
- **Windows** is not supported (later, low priority).
- **Claude authorization** defaults to your existing Claude Code login on this Mac. Host-provisioned
  keys (`minions auth set api-key|helper|jbcentral`) are supported: the key file
  (`projects/<id>/secrets/anthropic-api-key`, 0600) is read by Claude Code 2.1.292 through
  `apiKeyHelper` (re-read every `CLAUDE_CODE_API_KEY_HELPER_TTL_MS` = 5 min). `npm run e2e:host`
  checks the `apiKeyHelper` quoting with a fake helper. The real JetBrains Central flow
  (`central proxy start … --return-key` + the local proxy on `127.0.0.1:19516`) is not exercised by
  the automated tests.
- **The agents run as your macOS user** ([guide: Security model](guide.md#security-model)): the Claude
  Code sandbox confines Bash writes and denies credential reads, but the Read/Edit tools rely on
  permission rules only, network outside the allowlist prompts rather than being blocked, and there
  are no CPU/memory/process limits. Engineer, tester and reviewer share one runtime: per-lease read
  fences and value masking hold only while the sandbox is on.
- **Codex workers** cannot run: their `minions-sandbox` isolation helper was built only into the
  removed Docker image ([guide: Other agents](guide.md#other-agents-openai-codex)).
- **Repository import** copies committed history of the base branch only (Git bundle). Uncommitted,
  untracked, and ignored files are never imported; tracked secret-looking files trigger a warning
  but detection is best effort.
- **Downgrade**: an older build's strict config schema rejects keys added after it (for example
  `coordinator`, task-36) and may require keys removed since (docs/design/smaller-minions.md, "Removals
  (package 2)"). Before reinstalling an older build, make the project config match its schema, otherwise
  config validation fails. A newer build drops the removed keys when it loads a config.
- **`routine.digestAt` is ignored**: the owner digest was removed in 2026-12. A config that still sets the key loads
  unchanged otherwise; every notification goes out at once.
- **Deferred features** (reported as unavailable by `minions doctor`): the notification outbox, config plan/apply
  transactions, backlog migration, upgrade plan and schema migration (drift checks, journal), budgets,
  shared backlog versioned in Git.
- **Telegram bot token exposure inside the runtime**: the token is given only to the coordinator's
  channel server, but the coordinator's tools (and workers' Bash, with the sandbox off) can read
  what runs as your user. Revoke it in BotFather (`/revoke`) if the runtime is compromised.
- **Telegram preview**: `--channels` is a research-preview flag hidden from `claude --help`; whether the
  channel registered is visible only in the coordinator's startup notice. The plugin runs `bun install`
  at each start, so it needs npm registry access.
- **One Telegram poller per bot**: the plugin's server allows a single poller per bot and state
  dir. Any other `claude` session that loads the plugin (it is loaded whenever
  `telegram@claude-plugins-official` is enabled in that session's config dir, with or without
  `--channels`) logs `telegram channel: replacing stale poller pid=…` and kills the running
  coordinator's poller. Telegram then stays down until the coordinator reconnects. Inside the
  runtime every session would see the token (the coordinator's Bash tool, and so every worker,
  inherits its environment), so minions keeps the plugin **off at user scope** and enables it only
  in the coordinator launch (task-51): `minions coordinator run` writes
  `"enabledPlugins": {"telegram@claude-plugins-official": false}` to `$CLAUDE_CONFIG_DIR/settings.json`
  on every launch and passes `enabledPlugins: {…: true}` in its own `--settings` (flag settings win
  over user scope on Claude Code 2.1.292). `minions status` and `minions doctor` (`telegram.poller`)
  report when `bot.pid` is missing, dead, or not served by the coordinator claude itself (its nearest claude ancestor must be the wrapper's child; a nested `claude -p` under the coordinator is foreign); recover with
  /mcp → reconnect `plugin:telegram:telegram` in the coordinator terminal, or
  `minions coordinator restart --recover` when no worker runs. Do not enable the plugin in a config dir that other sessions
  share with the coordinator. Start nested or ad-hoc `claude` runs with a separate
  `CLAUDE_CONFIG_DIR`. Workers never start `claude`; when a task needs a live run, the coordinator
  runs it only while no worker lease is active, with a fresh `CLAUDE_CONFIG_DIR` (task-52), through
  `minions coordinator live-run` (task-96: credentials per auth method, see the README's Claude authorization). If
  Claude Code ever stops applying the flag `enabledPlugins`, the coordinator starts without the
  plugin: `minions doctor` then warns on `telegram.plugin` (off at user scope and no live poller).
  **Rollback**: a build from before task-51 does not enable the plugin in its coordinator launch, so
  after downgrading, the plugin stays off at user scope (the setting task-51 wrote persists) and the
  coordinator runs without Telegram. Fix it inside the runtime with
  `claude plugin enable telegram@claude-plugins-official` (user scope by default; a non-session
  subcommand, it starts no poller) and restart the coordinator,
  or upgrade back to a task-51 or later build. The test suite sets
  `CLAUDE_CONFIG_DIR` to a temp dir (`test/setup/global.ts`), and `test/setup/claude-guard.ts`
  fails any test that would start `claude` with the real `~/.claude`.
- Native macOS/iOS builds (Xcode) are blocked by the sandbox unless their commands are listed in
  `coordinator.unsandboxedCommands`.

## Upgrading (`minions upgrade`)

`minions upgrade` moves a project's host runtime onto the installed minions package, through the
project's minions shim. Contract: [design/bootstrap.md](design/autonomy.md#removed-designs).

Flags: `--timeout <seconds>` (default 1800; 0 with `--now`), `--now`, `--from-container [branch]`,
`--rebuild-cli`, `--dry-run` (lists the steps, changes nothing), and the global `--json` (the result
envelope: steps, interrupted leases, coordinator, `plugin`, `helpers`, and for the source phase `sync`,
`cli`, `stopped`, `continued`). Exit code 1 when a step failed or the upgrade stopped.

Steps, in order (names as in `--json`):

1. `sync`, `cli` (source phase, before anything touches the runtime). `--from-container` (the name is
   historical) exports the agents' branches from the runtime workspace and fast-forwards a host
   branch (default: the base branch) to `minions/<base>`, only on a strict fast-forward with clean trees;
   a dirty tree or divergence refuses and changes nothing. When the project repository is a
   minions checkout whose build differs from the installed CLI, the CLI is rebuilt or reinstalled, but
   only with `--rebuild-cli` (it runs the checkout's npm scripts on the host; review it first), and the
   rest of the upgrade is handed off to the newly installed CLI (`continued: true`). Without
   `--rebuild-cli`, or for installs npm cannot replace in place (git URL, unknown), the exact command and
   the rerun command are printed and the upgrade stops before any runtime step.
2. `preflight` (read-only), `pause` (new starts, plus a drain request), `drain`. Workers commit work in
   progress (`wip:`) and return partial results; recovery re-dispatches their tasks. If workers outlast
   `--timeout`, the default aborts and resumes starts; `--now` releases them and reports them as
   interrupted. Starts you paused yourself stay paused. A partial counts as a drain partial (no failed
   attempt, no repair cycle) only when the worker hook delivered that lease the drain notice; each
   delivery is a `drain-notice` event with the subagent's `agent_id` / `agent_type`, and
   `minions status` shows the last one (`lastDrainNotice` in `--json`).
3. `files`: regenerates the runtime config and the plugin from the installed package, and reports
   whether the plugin matches it (`plugin` in `--json`; files you edited are kept with a warning).
   `minions doctor` has a `plugin` check for the same staleness. `secrets` materializes the stored
   tokens, `shim` regenerates the minions shim for the installed CLI.
4. `helpers` stops the project's detached session supervisor and dispatcher (only the live lock
   holders); then the upgrade waits up to 10 minutes for the terminal coordinator's current turn (not
   with `--now`); `resume` (starts, before the coordinator restarts so recovery can dispatch), `coordinator`
   (`minions coordinator restart --recover`, only after the drain), `helpers-check` (the helpers are
   back under a new pid). The new coordinator session reads its handoff file if one exists, runs with
   the trimmed tool set (`coordinator.disallowedTools`, `toolSearch`, `bundledSkills` to adjust) and,
   unless `coordinator.contextReset` has `enabled: false`, resets its own context routinely afterwards.

Safety: the upgrade never removes the runtime workspace or state and never re-clones the repository.
Any failure before the coordinator restart resumes starts. An interrupt (Ctrl-C) resumes the starts
this upgrade paused; a rerun finishes an interrupted upgrade.

Deferred (v0.1): the upgrade plan and the schema/config migration (config backup, drift checks of
managed files, the interrupted-operation journal). `minions doctor` lists "upgrade plan and schema
migration" as unavailable.
