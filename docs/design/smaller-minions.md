# A smaller minions: size baseline and removal inventory

Status: **inventory, nothing removed** (task-144). Goal (owner, `.minions/goals.md` "A smaller minions"): at least 20%
fewer source lines under `src/` than the 2026-11-14 baseline, fewer CLI commands and settings keys, the same flows
tested, and every removal listed in a decision record. A removal that changes the CLI surface or a settings key is
proposed to the owner first (the [poll](#poll-for-the-owner) at the end); one that changes neither the coordinator can
file directly. Each removal task writes its own decision record; this document only measures and proposes.

**Re-baselined 2026-12-24:** the owner retired the 20% target on 2026-11-27; the current numbers and the measure that
replaces it are in [Re-baseline (2026-12-24)](#re-baseline-2026-12-24). The text below keeps the original goal as history.
The next candidates, measured 2026-12-26, are in [Inventory round 2 (2026-12)](#inventory-round-2-2026-12).

**Removed 2026-12 (owner request):** the owner digest described below is gone; every notification goes out at once
([autonomy.md](autonomy.md) Decision 24).

## Baseline (2026-11-14)

Measured on `main` at `dfd4aff3` (the last merge of 2026-11-14), from the repository root, after `npm ci` and
`npm run build`. Re-run the same commands to measure progress.

| Measure | Value | Command (below) |
|---|---|---|
| Non-test TypeScript lines under `src/` | **40,848** (153 files) | 1 |
| of which comment lines (`//`, `*`, `/**` at line start) | 7,457 (18%) | 2 |
| Top-level CLI commands | **33**: 8 primary (7 + `help`), 16 advanced, 9 internal | 3 |
| Command paths (top-level except `help`, and every subcommand, hidden ones included) | **139**, of which 116 leaves | 4 (walk script) |
| Aliases | 1 (`down` = `stop`) | 5 |
| Settings keys (leaf keys of the config schema) | **124** (28 top-level sections) | 6 (schema count) |
| Test files | **201**: 138 unit, 63 integration (`test/tiers.ts`, `test/docker/**` included) | 7 |
| Unit tests | **2,303** (2,300 passed, 3 skipped) | 8 |

```sh
# 1
find src -name '*.ts' ! -name '*.test.ts' | xargs wc -l | tail -1
find src -name '*.ts' ! -name '*.test.ts' | wc -l
# 2
find src -name '*.ts' ! -name '*.test.ts' | xargs grep -hcE '^\s*(//|\*|/\*\*)' | paste -sd+ - | bc
# 3 (needs `npm run build`)
MINIONS_STATE_DIR="$TMPDIR/state" node dist/cli.js help --all --json
# 5
grep -rn "\.alias(" src
# 7
find test -name '*.test.ts' | wc -l
# 8 (the summary line "Tests ... passed | ... skipped"; test files: "Test Files ... passed")
npm run test:unit
```

`src/` is not counted with `dist/`, `templates/`, `docker/`, `scripts/` or `docs/`. Per directory (same `find`, per
dir): `src/runtime` 21,070 (of which `runner/` 1,857, `sandbox/` 575), `src/host` 12,576, `src/config` 2,193,
`src/telegram` 1,784, `src/backlog` 1,398, `src/core` 860, `src/plugin` 816, `src/*.ts` 151. 1% of the baseline is
about 408 lines; the goal is about 8,170 lines.

4: command walk (counts every path through `minions help <path> --json`, which lists hidden subcommands too):

```sh
cat > "$TMPDIR/walk.mjs" <<'EOF'
import { execFileSync } from 'node:child_process';
const cli = process.argv[2];
const help = (p) => JSON.parse(execFileSync('node', [cli, 'help', ...p, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).data;
const tiers = help(['--all']);
const paths = [];
const walk = (p) => { paths.push(p.join(' ')); for (const c of help(p).commands ?? []) walk([...p, c.name]); };
for (const t of Object.values(tiers)) for (const n of t) walk([n]);
const leaves = paths.filter((p) => !paths.some((q) => q.startsWith(p + ' ')));
console.log(`top-level ${Object.values(tiers).flat().length} (+ help), command paths ${paths.length}, leaf commands ${leaves.length}`);
EOF
MINIONS_STATE_DIR="$TMPDIR/state" node "$TMPDIR/walk.mjs" dist/cli.js
```

6: settings keys (leaf properties of the generated `schema/config.schema.json`; a record or `$ref` value such as
`workflows`, `env` or `roles.tester` counts as one key):

```sh
node -e 'const s=require("./schema/config.schema.json");const l=[];const w=(n,p)=>{if(n&&n.properties){for(const[k,v]of Object.entries(n.properties))w(v,p?p+"."+k:k)}else l.push(p)};w(s,"");console.log(Object.keys(s.properties).length,"sections",l.length,"keys")'
```

## Re-baseline (2026-12-24)

Measured on `main` at `5c6f7768` (the merge of F-4, task-144.10) with the commands above, after `npm ci` and
`npm run build`.

| Measure | 2026-11-14 | 2026-12-24 | Change | Command |
|---|---|---|---|---|
| Non-test TypeScript lines under `src/` | 40,848 (153 files) | **41,701** (160 files) | +853 (+2.1%) | 1 |
| of which comment lines | 7,457 (18%) | 7,619 (18%) | +162 | 2 |
| Top-level CLI commands, `help` included | 33: 8 primary, 16 advanced, 9 internal | **29**: 8 primary, 12 advanced, 9 internal | -4 | 3 |
| Command paths | 139, of which 116 leaves | **139**, of which 119 leaves | 0 (+3 leaves) | 4 |
| Aliases | 1 | 0 | -1 | 5 |
| Settings keys | 124 (28 sections) | **110** (26 sections) | -14 | 6 |
| Test files under `test/` | 201: 138 unit, 63 integration | 218: 156 unit, 62 integration | +17 | 7 |
| Unit tests | 2,303 (2,300 passed, 3 skipped) | 2,495 (2,494 passed, 1 skipped) | +192 | 8 |

The line count is not like for like: task-181 moved most of `src/telegram` to `packages/telegram-channel`, which
command 1 does not count (2,811 lines under its `src/` today).

Command 7 counts `test/` only, command 8 the whole unit tier: 166 files today, the 156 above plus 10 of the 11 test files
under `packages/` (the 11th, `channel-lock-processes.test.ts`, is in the integration tier). On 2026-11-14 there were none
under `packages/`.

The host-only packages, from [host-only-runtime.md](host-only-runtime.md#removals), "Removals" (command 1 at the head
of each branch against its base; other work landed between them, so one row's end is not the next row's start):

| Package | Lines before -> after | Net | Surface |
|---|---|---|---|
| F-1 (task-144.7) | 41,432 -> 40,254 | -1,178 | `runtime` and `tools` commands, `init --runtime`, `setup --runtime` |
| F-2 (task-144.8) | 40,318 -> 40,175 | -143 | none (help texts only) |
| F-3 (task-144.9) | 40,641 -> 39,832 | -809 | 9 settings keys (113 -> 104) |
| F-4 (task-144.10) | 39,832 -> 39,831 | -1 | `auth set --no-rewrite-loopback`; outside `src/`: `docker/`, `scripts/e2e.sh` |
| Total | | **-2,131** | 2 top-level commands, 9 settings keys |

**Measure from 2026-12-24.** Three numbers are compared at each quarter boundary, with commands 1, 3 and 6:

- non-test lines under `src/`: no net growth over the quarter;
- top-level commands and settings keys: neither count rises.

Every removal is still listed in a decision record. The quarter boundaries are 1 January, 1 April, 1 July and
1 October. The first check is on **2027-04-01**, against the numbers above (41,701 lines, 29 commands, 110 keys), so the
last days of 2026 count toward the first quarter; the next are on 2027-07-01, 2027-10-01 and 2028-01-01, each against
the numbers recorded at the boundary before it.

## How the candidates were found

- **Unimported modules:** a script over every relative `import`/`export from` of `src/` and `test/`: no module under
  `src/` is imported only by tests. The only modules nothing imports are the entry points `src/cli.ts` and
  `src/config/schema-gen.ts` (the build runs it). The reversed features named in the brief are live code under their
  old names, not dead modules: `src/runtime/router.ts` is the deterministic routing the gateway calls (Decision 7),
  `src/runtime/gateway.ts` is the `telegram gateway` loop, and `src/runtime/change-requests.ts` holds the upgrade and
  publish requests (Decisions 9 and 17). The host manager code is gone from `src/host/` (only the `manager/` dir name of
  `cli-backup.ts` and a comment in `publisher-service.ts` remain).
- **Unused exports:** a script listing each `export` whose name appears in no other `src/` file: 36 symbols, most of
  them types or one-line constants that tests pin; the ones with weight are in candidate A1.
- **Settings keys never read:** `grep -rn "<key>" src` outside `src/config/schema.ts`, `setting-classes.ts` and
  `modes.ts` (where every key is declared, classified and defaulted).
- **Duplicates:** the command walk above, `docs/design/autonomy.md` Decisions 7 to 17 and "Reversed decisions", and
  grep for the helper and lock kinds (`HelperKind`, `ProcessLockKey`) and the request kinds (`CHANGE_REQUEST_KINDS`).

Line estimates below are from `wc -l` of the files or the line ranges named, rounded; "covering tests" are the test
files that exercise the flow (they shrink or move with the removal, and must stay green for what is kept).

## Inventory

Legend for the last column: **owner** = changes the CLI surface or a settings key (needs the owner's approval);
**coordinator** = neither (the coordinator can file it).

### A. Dead code and internal duplicates (no CLI or settings change)

| # | What | Why it is dead or duplicated | Est. lines | Covering tests | Approval |
|---|---|---|---|---|---|
| A1 | Exports used only by tests or nowhere: `findCycle` (backlog/ready.ts), `matchControl` (runtime/controls.ts), `senderCanControl` (telegram/access.ts), `nativeEffort`/`harnessInfo` (config/harnesses.ts), `runCommand` (config/launch.ts), `neutralizeComments` (backlog/backlogmd.ts), `imageExists`/`ensureRuntimeImage` (host/docker.ts), `readTelegramToken`/`readCodexKey` (host/credentials.ts), `isAgentRuntime`, `taskSessionKey`, `TASK_SESSION_SOURCE`, `LEASE_ROLES`, `UPGRADE_STEPS`, `SANDBOX_EXIT` and ~15 unused types | No caller in `src/` (exports script, then `grep -rn <name> src`); the test-only ones are tested for their own sake | ~100 | backlog/ready, runtime/controls, outbox-edge, telegram/access, harnesses, codex-credential, credentials | coordinator |
| A2 | `delegateToContainer` (host/delegate.ts:31-32) | `@deprecated` alias of `delegateToRuntime`, no caller | 2 | none | coordinator |
| A3 | The test-only `fakeAdapter` in `src/runtime/runner/adapter.ts` | Production never registers it (adapters.ts); it belongs in `test/` | ~80 (moves to test/) | runner, runner-adversarial, runner-recovery | coordinator |
| A4 | The `router` session scope: `ROUTER_SESSION`, the `'router'` kind (session-scope.ts:21-32), `ROUTER_CONTEXT_TOKENS` (context-reset.ts:263, 287), the `'router'` checks in runtime/commands.ts:168, 1304 | The router claude was removed by Decision 7; nothing starts a `router` session | ~15 | session-scope, context-reset, sessions | coordinator |
| A5 | Leftovers of removed features: `CREATE TABLE role_proposals` (db.ts:149-152) for new DBs, `LEGACY_SECRET_FILES = ['github-token']` cleanup (credentials.ts:182, 685, 702), `MINIONS_GIT_CREDENTIAL_HELPER` in the session env list (sessions.ts:108) | Decisions 8 and 9 removed role proposals, the GitHub token and the credential helper; old DBs keep their table without the CREATE | ~15 | db-open-upgrade, credentials, secrets-lifecycle | coordinator |
| A6 | Helper kind vs lock kind: the `supervisor`/`dispatcher` -> `supervisor_lock`/`dispatcher_lock` mapping and the matching liveness check are written four times (host/helper-orphans.ts:21-25, host/upgrade-host.ts:59-61, host/upgrade.ts:79-90, runtime/state-backup.ts:358-364) | One table in runtime/db.ts next to `ProcessLockKey` (kind, lock key, liveness, command) serves all four | ~40 | helper-orphans, upgrade-host, upgrade, state-backup, state-restore-command | coordinator |
| A7 | Two fast-forward implementations: `fastForwardHost` (host/upgrade-source.ts:78-150, `upgrade --from-container`) and `fastForwardBase` (host/pull.ts:92-117, `minions pull`) | Same job (fast-forward the base on a clean tree to the agents' base) | ~60 | upgrade-source, pull, pull-git | coordinator |

Total A: ~310 lines (0.8%).

### B. Settings keys with no effect and old-config shims

| # | What | Why | Est. lines | Covering tests | Approval |
|---|---|---|---|---|---|
| B1 | `models.router` (schema, `routerModel`/`DEFAULT_ROUTER_MODEL` in sessions.ts:39-49, the check in resolve.ts:44, control.ts:143, setting-classes) | The router model is gone (Decision 7); `routerModel` has no caller | ~12 | sessions, config, setting-classes, control | owner (key) |
| B2 | `routine.autoPromote` | Removed by task-130; accepted and ignored (schema.ts:498) | ~3 | config, setting-classes | owner (key) |
| B3 | `backlog.backend`, `backlog.ownership` | One backend; `ownership` is written by modes.ts and never read | ~10 | config, host/modes | owner (keys) |
| B4 | `intake.sources`, `intake.scope.externalAssignee` | Written by modes.ts, never read (`grep` finds no reader) | ~6 | config, host/modes | owner (keys) |
| B5 | `container.required`, `container.mountHostRepository`, `container.mountDockerSocket`, `execution.oneActiveStagePerTask` | Constants: `required` is never read, the two mounts must be `false` (resolve.ts:45-46), the stage rule is fixed (resolve.ts:249) | ~15 | config, setting-classes, host/settings | owner (keys) |
| B6 | `harnesses.junie` and the Junie choice in setup (harnesses.ts:22-25, 67-75, harness-setup.ts:16, 40, 145-150, sandbox/probe.ts:14, `MINIONS_JUNIE_VERSION`) | No adapter was ever built (adapters.ts registers Codex only); setup answers "not supported yet" | ~30 | harnesses, host/setup-harness, host/settings-harness, sandbox-probe | owner (key, setup answer) |
| B7 | Old-config shims: `stripLegacyKeys`/`LEGACY_KEYS` (resolve.ts:61-115), the legacy profiles (`--profile`, `legacyProfile` in host/commands.ts:315, 339, 370, `LEGACY_PROFILES` in modes.ts:12-17), the legacy top-level `permissionMode` (schema.ts:525-529, coordinator.ts:405-476 branches) | Configs from before Decisions 8, 10 and 11 still load; every live project has been migrated since | ~120 | config, host/modes, workflows-compat, coordinator-permission-mode(-edges) | owner (keys, `--profile` flag; an old config would stop loading) |

Total B: ~200 lines (0.5%) and 12 settings keys (124 -> 112), plus 1 hidden flag.

### C. Duplicate commands, aliases and options

| # | What | Why | Est. lines | Covering tests | Approval |
|---|---|---|---|---|---|
| C1 | `minions config` (`list`, `set`, `show`; host/commands.ts:823-840) | "Alias of `minions settings`" by its own description; only `config show --explain` has no `settings` twin (fold it into `settings --json --explain`) | ~25 | cli-surface, config, host/settings-cli | owner (top-level command) |
| C2 | Bare `minions export` (host/commands.ts:687-697) | "Same as `minions pull --no-ff-main`"; keep `export --state` (state backup) or rename it with `import --state` | ~10 | host/pull, pull-git, state-transfer | owner (command) |
| C3 | `stop` alias of `down` (host/commands.ts:586) | Two names for one command | 1 | cli-surface (asserts `stop` resolves) | owner (alias) |
| C4 | `minions status --check` (runtime/commands.ts:1522-1523) | "Same as `minions doctor`" | ~10 | doctor-exit, cli-surface | owner (option) |
| C5 | `minions upgrade --sync-only` (`upgradeSyncOnly`, host/commands.ts:562-584; `runSyncOnly`/`formatSyncOnly`, upgrade-source.ts:492-512) | Exports the agents' branches and fast-forwards the base: what `minions pull` does | ~45 | upgrade-source, upgrade-host-cli, pull | owner (option) |
| C6 | `mode show`, `channel show`, `runtime show` | Each prints one value `minions settings` already lists; `set` stays (it does more than one key) | ~30 | host/modes, host/channel, host/runtime | owner (subcommands) |
| C7 | `minions session` (`new`, `attach`, `list`), `coordinator interactive`, runtime/interactive.ts | Extra interactive coordinators in tmux; the owner already talks to several coordinator sessions through Telegram threads (Decision 6) and attaches with `minions start` | ~250 | runtime/interactive, session-scope, cli-surface | owner (top-level command) |

Total C: ~370 lines (0.9%), 2 top-level commands (33 -> 31) and about 12 command paths (139 -> ~127).

### D. One request kind for upgrade and publish

| # | What | Why | Est. lines | Covering tests | Approval |
|---|---|---|---|---|---|
| D1 | Two ways to record a runtime request: `minions upgrade --reason [--from-container]` in the runtime (host/commands.ts:488-497) and `minions settings requests publish --summary` (settings-cli.ts:276-293, `recordPublishFromRuntime`); two record functions (`recordUpgradeRequest`, `recordPublishRequest`, change-requests.ts:120-205) | Same table, same lifecycle (`proposed` -> `confirmed`/`applied`/`failed`/`expired`, `settings requests mark`); only the payload differs. Proposal: one runtime verb (`minions settings requests add upgrade\|publish ...`) and one record function with a per-kind payload check | ~100 | change-requests, publish-requests, publish-edge, host/upgrade, dev-self-update-unit | owner (CLI) |
| D2 | Two host approval paths: upgrade requests are applied by the owner on the host (`minions upgrade`, or the dev self-update script), publish requests by a Telegram tap through the publisher (host/publisher.ts:203, 420) | One path: the publisher shows every open request with the same approve/reject poll and runs the kind's action; the terminal path (`settings requests publish <id>`) becomes `settings requests apply <id>` for both | ~150 | host/publisher, host/publisher-service, dev-self-update(-unit) | owner (CLI, approval flow) |

Total D: ~250 lines (0.6%), 1 command path and 2 runtime options fewer.

### E. One agent harness: drop the process harnesses (Codex)

| # | What | Why | Est. lines | Covering tests | Approval |
|---|---|---|---|---|---|
| E1 | The process runner (`src/runtime/runner/`: run, record, repo, supervise, escapees, adapter, codex), `minions work run`, the Codex credential (`auth codex`, credentials.ts Codex parts), harness setup and checks (host/harness-setup.ts, harness-checks.ts), the `harnesses.*` and `roles.*.harness` keys, the harness branches in the dispatcher, scheduler, roles and sandbox probe | A second agent runtime next to Claude Code; every stage must work through both (agent-runtimes.md). Only worth it if the owner no longer wants Codex workers | ~2,600 | codex-adapter, codex-runner, codex-live, runner*, harness-*, host/codex-credential, host/harness-checks, host/setup-harness, host/settings-harness, plugin/process-harness-guidance, harnesses | owner (commands, keys, feature) |

Total E: ~2,600 lines (6.4%), 2 command paths, about 6 settings keys.

### F. One runtime: Docker or host

| # | What | Why | Est. lines | Covering tests | Approval |
|---|---|---|---|---|---|
| F1 | Keep only the host runtime: drop Docker (host/docker.ts, restart-required.ts, linux-host.ts, tools.ts, delegate.ts, the compose and image steps of install/upgrade/setup/doctor, `minions tools`, `coordinator sync`, the `container.*` keys) | Two runtimes double every lifecycle command (start, down, upgrade, import/export, doctor) | ~3,000 | docker/runtime, host/restart-required*, host/tools, host/linux-host, host/hardening, host/host-hardening-29*, host/upgrade | owner (commands, 12 keys; drops the hardened container) |
| F2 | Or keep only Docker: drop the host runtime (host/runtime.ts, upgrade-host.ts, runtime-cli.ts, runtime-kind.ts, `src/runtime/sandbox/`, the host branches of start/down/upgrade/import/export, `minions runtime`, the host-sandbox keys `coordinator.sandbox`/`allowedDomains`/`unsandboxedCommands`) | Same duplication, the other way round | ~2,300 | host/runtime*, upgrade-host*, sandbox-*, host/worktrees-dir, telegram/host-channel-launch | owner (commands, keys; minions itself is developed on the host runtime) |

Total F: ~2,300 to ~3,000 lines (5.6% to 7.3%).

### Stale docs (no `src/` lines; filed with the package whose feature they describe)

`docs/design/host-manager.md` (720 lines) and `host-manager-assistant.md` (249) describe the host manager removed by
Decision 9; `bootstrap.md` (1,438) and `unattended-delivery.md` (464) describe GitHub delivery, CI gates and PR scans
removed by Decision 8; `telegram-decisions.md` (240) is superseded by `telegram-channel.md`. They can go with package 1
(a short "Removed designs" pointer in `autonomy.md` keeps the history; git keeps the text). `docs/cli.md` has no entry
for a removed command today; it changes with each CLI package, not before (out of scope here).

## Gap to the goal

**The 20% target was retired by the owner on 2026-11-27** (poll on task-144); the measure is now the one in
[Re-baseline (2026-12-24)](#re-baseline-2026-12-24). Features landed faster than removals: the host-only packages alone
took out 2,131 lines, yet `src/` is 853 lines above the 2026-11-14 baseline. The one large lever left in the inventory,
package E (drop the Codex process harness, ~2,600 lines), was not approved. The analysis from 2026-11-14 follows, as
history.

Packages 1 to 4 (dead code, dead keys, duplicate commands, one request kind) save about 1,130 lines (2.8%): they remove
what is unused or twice, but they do not reach 20%. The rest has to come from features: package 5 or 6 adds 6% to 7%
each, both together about 13%, which still leaves the goal short (about 16% in all). The remaining levers, not proposed
as packages here: comment density (7,457 comment lines, 18% of `src/`; trimming long design comments that duplicate
`docs/design/` counts toward the goal but does not make the product smaller), and the coordinator's two context
mechanisms (single coordinator with context resets, `context-reset.ts` + `handoff.ts`, ~790 lines, next to headless
sessions with the supervisor, ~1,900 lines with gateway and router), which needs its own design task.

The coordinator's context mechanisms are designed in [one-coordinator-context.md](one-coordinator-context.md)
(task-152): keeping headless sessions only saves about 470 lines (1.1%), keeping the single coordinator only about
2,150 (5.1%); the owner picks in its poll.

## Poll for the owner

1. **Dead code and internal duplicates** (inventory A plus the stale design docs) - ~310 lines (0.8%), no CLI or
   settings change. **Recommended first:** no behaviour change, the coordinator can file it without a poll.
2. **Settings keys with no effect and old-config shims** (B) - ~200 lines (0.5%), 12 of 124 settings keys; configs
   from before Decisions 8 to 11 stop loading.
3. **Duplicate commands and aliases** (C: `config`, bare `export`, `stop`, `status --check`, `upgrade --sync-only`, the
   `show` subcommands, `minions session`) - ~370 lines (0.9%), 2 of 33 top-level commands, ~12 of 139 command paths.
4. **One request kind for upgrade and publish** (D) - ~250 lines (0.6%), one runtime verb and one approval path
   instead of two.
5. **Drop the Codex process harness** (E) - ~2,600 lines (6.4%), Claude Code becomes the only agent runtime.
6. **One runtime** (F: host only, ~3,000 lines, 7.3%; or Docker only, ~2,300 lines, 5.6%) - the largest single cut;
   the owner picks which runtime stays.

## Removals (package 1)

Decision record of package 1 (task-144.1): inventory A plus the stale design docs, no CLI or settings change. One
commit per item. "Lines" is the net change of non-test lines under `src/` (from `git diff --numstat` of the commit).

| Item | What was done | Files | Lines |
|---|---|---|---|
| A1 | Deleted `findCycle`, `matchControl` (and its private matcher), `senderCanControl`, `nativeEffort`, `harnessInfo`, `runCommand`, `neutralizeComments`, `imageExists`, `ensureRuntimeImage`, `isAgentRuntime`, `taskSessionKey`, `TASK_SESSION_SOURCE`, `LEASE_ROLES`, `UPGRADE_STEPS`, `SANDBOX_EXIT` and 8 unused types (`ProjectPaths`, `HostRuntimePaths`, `TelegramCredentialRef`, `CodexCredentialRef`, `BuiltinRole`, `HarnessesConfig`, `KeySource`, `ResultStatus`); the tests that only exercised them | backlog/ready.ts, backlog/backlogmd.ts, runtime/controls.ts, telegram/access.ts, config/harnesses.ts, config/launch.ts, config/schema.ts, host/docker.ts, host/credentials.ts, host/auth.ts, host/upgrade.ts, core/cli-helpers.ts, core/paths.ts, runtime/task-sessions.ts, runtime/scheduler.ts, runtime/results.ts, runtime/sandbox/rules.ts | -119 |
| A2 | Deleted the deprecated `delegateToContainer` alias | host/delegate.ts | -3 |
| A3 | Moved `fakeAdapter` to `test/runtime/fake-adapter.ts`; production still registers only Codex (runner/adapters.ts) | runtime/runner/adapter.ts, runtime/runner/adapters.ts | -38 (+40 in test/) |
| A4 | Deleted `ROUTER_SESSION`, the `router` scope kind, `ROUTER_CONTEXT_TOKENS` and the `router` checks; `MINIONS_SESSION=router` is now refused like any other non-session key, and the hint of that error no longer offers `router` | runtime/session-scope.ts, runtime/context-reset.ts, runtime/commands.ts | -9 |
| A5 | Migration 6 no longer creates `role_proposals` (it is a no-op; old databases keep their table, no DROP; db-open-upgrade covers an old DB with the table and a row); deleted the `github-token` cleanup (`LEGACY_SECRET_FILES`) and `MINIONS_GIT_CREDENTIAL_HELPER` from the session env allow list | runtime/db.ts, host/credentials.ts, runtime/sessions.ts | -10 |
| A6 | One `HELPER_LOCKS` table (kind, lock key, command) and `helperLock()` next to `ProcessLockKey` in runtime/db.ts; one liveness check, `helperAlive` in runtime/state-backup.ts, used by the host upgrade too. `HelperKind` is defined once (upgrade.ts re-exports it) | runtime/db.ts, host/helper-orphans.ts, host/upgrade-host.ts, host/upgrade.ts, runtime/state-backup.ts | 0 (34 lines replaced) |
| A7 | Kept (see below) | - | 0 |
| Docs | Deleted host-manager.md, host-manager-assistant.md, bootstrap.md, unattended-delivery.md, telegram-decisions.md (3,111 lines); "Removed designs" in autonomy.md; links in docs/ point there | docs/design/ | 0 in src/ |

Total: **-179** non-test lines under `src/`.

**Kept:**

- `readTelegramToken` and `readCodexKey` (host/credentials.ts, A1): no production caller, but 14 assertions in 6 test
  files (setup, setup-harness, telegram, codex-credential, credentials, hardening) read back the stored credential
  through them; they are test fixtures of the storage, not tested for their own sake.
- A6 liveness in db.ts: `supervisorAlive` and `dispatcherAlive` live in runtime/supervisor.ts and dispatcher.ts, which
  import db.ts, so the table in db.ts cannot hold them without an import cycle. The one liveness check is
  `helperAlive` in state-backup.ts instead. The human labels (`HELPER_LABEL`/`HELPER_WATCH` in upgrade.ts, `helperName`
  in state-backup.ts) are user-visible messages and stay as they are.
- A7 (`fastForwardHost` in host/upgrade-source.ts and `fastForwardBase` in host/pull.ts): not merged. They share the
  helpers that are actually common (`HOST_GIT`, `TRACKED_STATUS`, `untrackedInTheWay`), but the rest differs in
  behaviour, not just in form: `fastForwardHost` throws PRECONDITION/CONFLICT errors, moves a branch that is not
  checked out with `update-ref`, and checks the clean tree of whichever worktree has the branch; `fastForwardBase`
  never throws, only moves the branch checked out in `repo` (`merge --ff-only`) and returns an `ffDecision` with the
  skip reasons `minions pull` prints. One implementation would need a shared fact-gathering core plus two
  message layers, about as long as today and a change to the upgrade flow, which the brief says to skip.
- `docs/cli.md` still links to bootstrap.md and unattended-delivery.md (lines 68 and 85): out of scope here; it
  changes with the CLI packages.

**Re-measured** on the branch of task-144.1 (base `8c39b293`, whose own count is 41,139 lines in 154 files; the
40,848 above is from `dfd4aff3`): command 1 gives **40,960** non-test lines in 154 files (-179, -0.4%). Command 5
still finds one alias (`down` = `stop`), the settings key count (command 6) is still 124, and `minions help --all`
and `help --all --json` are byte-identical to the base build.

## One coordinator context, package 1: sessions always on (task-152.1)

Decision record of package 1 of option 1 in one-coordinator-context.md. "Lines" is the net change of non-test lines
under `src/` (`git diff --numstat`).

| Item | What was done | Files | Lines |
|---|---|---|---|
| Key | Removed `coordinator.sessions.enabled` from the schema (and schema/config.schema.json), its setting class, its `minions control`/settings entry and the independent mode default; `stripLegacyKeys` drops an old value on load (project, local and control layers), so an old config still loads | config/schema.ts, config/resolve.ts, config/setting-classes.ts, config/modes.ts, host/settings.ts, host/upgrade.ts | -3 |
| Branches | Kept the "on" path, deleted the "off" path: `sessionsOn` is gone and `isGatewayLaunch` takes only the Telegram decision; the supervisor has no `disabled` exit and its watch always starts; `send`, the task-session pass and `notifyHold` no longer check the key; leases of sessions never block a restart; the routine never collects wake reasons while the router runs (the wake code itself stays for package 3); the single coordinator's Stop hook always allows (its hold guard was the off path; `NO_PROGRESS_LIMIT` stays for package 4) | runtime/coordinator.ts, supervisor.ts, router.ts, routine.ts, commands.ts, task-sessions.ts, sessions.ts, hooks.ts | -35 |

Total: **-38** non-test lines under `src/`. `minions status` never reported the key, and the settings editor no
longer offers it. An old control overlay that still sets it loads; `control show` prints its effective value as
unset.

## One coordinator context, package 2: the terminal session (task-152.2)

Decision record of package 2 of option 1 in one-coordinator-context.md (inventory C7). "Lines" is the net change of
non-test lines under `src/` (`git diff --numstat`).

| Item | What was done | Files | Lines |
|---|---|---|---|
| Terminal | The wrapper's child is always one interactive claude with `MINIONS_SESSION=session:terminal` (`buildTerminalCommand`, `terminalEnv`): no Telegram tools or channel env, the Stop guard is off for the scope, and `sessionResetCheck` never makes a `session:<name>` reset due (the owner uses `/clear`; `coordinator handoff` stays). The lock stays the wrapper's (`coordinator`); `minions start` runs the same `tmux new-session -A -s coordinator ... minions coordinator run`. `--recover`/`--wake` still pass their startup prompt (the restart of the host upgrade is unchanged; package 3 removes the wake) | runtime/coordinator.ts, context-reset.ts, session-scope.ts | +40 |
| Gateway | With a bot token the gateway is still the wrapper's direct child (its channel server accepts only that parent), in its own process group, output to `logs/telegram-gateway.out` (truncated per launch, appended on respawns); window 1 of the `coordinator` tmux session follows that file (`Ctrl-b n`) and ends with the wrapper. The wrapper supervises it: an exit while claude runs is logged and the gateway respawned after 5 s, doubling up to 5 min (its exit no longer ends the wrapper, so the crash-start would not see it); never after claude exits or a forwarded signal. The wrapper forwards SIGHUP/SIGTERM to it and stops it when claude exits | runtime/coordinator.ts | +61 |
| Notices | Without Telegram the launch settings add a UserPromptSubmit hook, `minions hook prompt`: the due outbox items (`notify pending` after the digest hold-back, at most 20) are shown to the owner (`systemMessage`) and to claude, then acked via `terminal` | runtime/hooks.ts, coordinator.ts, commands.ts | +28 |
| C7 | Removed `minions session new|attach|list`, the hidden `coordinator interactive` and runtime/interactive.ts (`session` dropped from the advanced tier and MINIONS_COMMANDS); `coordinator --print-command` prints the terminal session's claude | runtime/interactive.ts, commands.ts, surface.ts, hooks.ts | -128 |

Total: **+1** non-test line under `src/` (+160, -159). Not done here: the routine still composes no digest while
the wrapper runs without Telegram (package 3), and the unscoped reset code stays (package 4).

## One coordinator context, package 3: no routine restarts (task-152.3)

Decision record of package 3 of option 1 in one-coordinator-context.md: no claude is ever restarted to wake it.
"Lines" is the net change of non-test lines under `src/` (`git diff --numstat`).

| Item | What was done | Files | Lines |
|---|---|---|---|
| Wake decision | `decideWake` keeps only the plan wake to the general session (budget, plan cap and gap, starts, leases, drain, owner and idle checks); the crash branch, `endedByCrash`, the wake gap and daily cap, the `dispatch-decision` and `digest` reasons, `collectWakeReasons`, `CRASH_START_EVENT`, `MAX_CRASH_STARTS_PER_DAY` and the `wake`/`crashStart`/`digestDue` deps are gone. A coordinator that is not running is never started by the routine; the digest stays the router's (`coordinator wait`) | runtime/routine.ts, commands.ts | -95 |
| Restart | `scheduleCrashStart`, `WAKE_PROMPT` and the wake path through `scheduleDetachedRestart`, `restartCoordinator`, `syncCoordinator` and `buildCoordinatorCommand` removed, with the hidden `coordinator restart --wake` and `coordinator run --wake`; plain `restart` (host upgrade), `--recover`, `--force` and `--detach` stay. `CoordinatorView` lost `staleLock` and `lastRestartAt` (only the crash start read them) | runtime/coordinator.ts, commands.ts | -45 |
| Keys | `routine.minWakeGapMinutes` and `routine.maxWakesPerDay` removed from the schema and the settings editor; `stripLegacyKeys` drops an old value on load | config/schema.ts, config/resolve.ts, host/settings.ts, config/setting-classes.ts | -10 (incl. the routine.enabled texts) |

Total: **-140** non-test lines under `src/` (+60/-200), 2 keys, 1 option. Left for package 4: the wake detection in
coordinator-usage (old transcripts and restart records still carry `/minions:orchestrate wake`), and the
orchestrate skill's wake step in plugin/generate.ts. docs/cli.md never listed the hidden `--wake`, so it is unchanged.

## One coordinator context, package 4: no unscoped reset (task-152.4)

Decision record of package 4 of option 1 in one-coordinator-context.md. "Lines" is the net change of non-test lines
under `src/` (`git diff --numstat`).

| Item | What was done | Files | Lines |
|---|---|---|---|
| Stop guard | No global guard: `stopHook` without MINIONS_SESSION records the transcript and usage and allows (`no coordinator session`); the guard row is no longer written or shown (`setGuard`, `guard()`, `NO_PROGRESS_LIMIT`, status `guard` and its `stop guard:` line removed; the table stays, no migration). A session's `sessionStopGuard` is unchanged | runtime/hooks.ts, session-stop.ts, db.ts, commands.ts | -16 |
| Reset check | `contextResetCheck` without a session returns the sessions' overview (never due), so the lock-scoped branch, `sessionStartEventId` and status's `gatewayLaunch` switch are gone; `work record|release` carry `contextReset` only in a session. The scoped check, handoff (also `coordinator handoff` in the terminal session), `restart --recover` and `coordinator.contextReset.*` stay. `restart --detach` records its reset request under the session's key, so the baseline counts scoped resets by trigger | runtime/context-reset.ts, commands.ts, session-scope.ts | -68 |
| Guidance | The generator no longer emits the coordinator's restart guidance (`contextResetGuidance`); coordinator.md and the orchestrate skill drop their pointers to it (a session's due notice carries its steps) | plugin/generate.ts, templates | -30 |
| Usage | coordinator-usage no longer detects the single coordinator's recovery or wake prompt (`recovered`, `overhead`, `isRecoverTurn`, `isWakeTurn`) nor ends a session by `coordinator_restart` (`restart`, `wake`): a session ends by its own reset request or `exit`. The baseline drops `resetOverhead` and `wakes`; `woken` stays as a read-only field of older states for the digest's wake tokens (package 3) | runtime/coordinator-usage.ts, spend.ts | -60 |

Total: **-174** non-test lines under `src/` (+56, -230).

## Removals (package 2)

Decision record of package 2 (task-144.2): inventory B, approved by the owner on 2026-11-16 (poll on task-144,
option 3). One commit per item. "Lines" is the net change of non-test lines under `src/` (from `git diff --numstat` of
the commit).

| Item | What was done | Removed keys | Files | Lines |
|---|---|---|---|---|
| B1 | Deleted `models.router`, `routerModel`, `DEFAULT_ROUTER_MODEL`, its `models.allowed` check, its `COORDINATOR_KEYS` entry and setting class | `models.router` | config/schema.ts, config/resolve.ts, config/setting-classes.ts, runtime/sessions.ts, runtime/control.ts | -12 |
| B2 | Deleted `routine.autoPromote` (accepted and ignored since task-130) | `routine.autoPromote` | config/schema.ts, config/resolve.ts | -1 |
| B3 | Deleted the `backlog` section (its only keys), `SUPPORTED.backlog` with its check and `listUnavailable` entry, and the mode-defaults writer | `backlog.backend`, `backlog.ownership` | config/schema.ts, config/resolve.ts, config/modes.ts, config/setting-classes.ts | -6 |
| B4 | Deleted both keys and their writers in the mode defaults and `MODE_KEYS` | `intake.sources`, `intake.scope.externalAssignee` | config/schema.ts, config/resolve.ts, config/modes.ts, config/setting-classes.ts | -1 |
| B5 | Deleted the four constants, the two mount checks and the session-override exception; the one-active-stage rule stays as code | `container.required`, `container.mountHostRepository`, `container.mountDockerSocket`, `execution.oneActiveStagePerTask` | config/schema.ts, config/resolve.ts, config/modes.ts, config/setting-classes.ts | -2 |
| B6 | Deleted `junie` from the harness registry (`HARNESS_IDS`, `PROCESS_HARNESS_IDS`, `HARNESSES`), the binary probe (`MINIONS_JUNIE_VERSION`), the session env list and the setup question, which now offers claude, codex or later | `harnesses.junie` | config/harnesses.ts, config/schema.ts, config/resolve.ts, config/roles.ts, host/harness-setup.ts, runtime/sandbox/probe.ts, runtime/sessions.ts, runtime/runner/adapter(s).ts | -10 |
| B7 | Deleted `stripLegacyKeys`/`LEGACY_KEYS` (and with them the profile -> mode, `delivery.merge` "manual", `backlog.backend` "github", `{ when: "qa" }` stage and barrier-token rewrites), the legacy profiles (`--profile` on `init`/`setup`, `LEGACY_PROFILES`, the `profile` of project.json and of project configs) and the legacy top-level `permissionMode` with its strict-mode mapping (`default`/`manual`, `strictPermissionModeArg`); `REMOVED_KEYS` replaces `LEGACY_KEYS` (below) | `permissionMode` (top level; `coordinator.permissionMode` is the live setting and stays) | config/resolve.ts, config/modes.ts, config/schema.ts, config/setting-classes.ts, host/commands.ts, host/install.ts, host/project.ts, runtime/control.ts, runtime/coordinator.ts, runtime/permission-modes.ts, runtime/sessions.ts | -114 |

Total: **-146** non-test lines under `src/`, 12 settings keys and the hidden `--profile` flag.

**Decision: removed keys are dropped on load, refused on write.** The schema parse is strict, so a removed key left in
an existing config (written by `modes.ts` before this change, or by an earlier minions) would make the project fail to
load after the upgrade. `REMOVED_KEYS` in src/config/resolve.ts is a short list of the dotted paths this package
removed (`backlog` stands for its two keys, the only ones of the section), plus the three keys that main had added to
the old shim in the meantime (`coordinator.sessions.enabled`, task-152.1; `routine.minWakeGapMinutes` and
`routine.maxWakesPerDay`, task-152.3); `dropRemovedKeys` deletes them from every layer (project, local, control overlay, the runtime config.json) before the parse, with no renaming or remapping. A
write is refused as an unknown key: `settings set` has no catalog entry for them (`Unknown setting`), and `control
set`/`control apply` refuse them as `unknown field` (`control unset` may still clear one from an old overlay). Keys
removed before this package (`LEGACY_KEYS`: the GitHub delivery keys, `dispatch.mode`, the QA stages, `profile`) are not
in the list: a config that still holds one fails to load with `unknown field` and must be edited.

**This repository's own config** (`.minions/config.json`) still used `profile` and the GitHub delivery keys, so it was
rewritten in the current shape in its own commit (`mode: independent`, the `LEGACY_KEYS` and the top-level
`permissionMode` removed). Its effective config is unchanged: `delivery.merge` stays `disabled`, and the legacy
`permissionMode: "acceptEdits"` was already ignored (auto).

**Kept:** nothing of B1-B7. Junie values elsewhere (`harnesses.default: "junie"`, `roles.<r>.harness: "junie"`) are not
keys and are not dropped: they now fail validation like any unknown harness id (setup never offered Junie).

**Re-measured** on the branch of task-144.2 merged with main `8b55c660` (main's own counts are 41,504 lines in 153 files
and 122 keys in 28 sections): command 1 gives **41,355** non-test lines in 153 files (-149, -0.4%). Command 5 still
finds one alias (`down` = `stop`). Command 6 gives **113** keys in 26 sections: the 12 removed keys, minus 3 because
`harnesses.codex` is now written inline instead of as a shared `$ref` (it was shared with `harnesses.junie`), so its 4
leaves count instead of 1; `backlog` and the top-level `permissionMode` were the 2 sections.

## Removals (package 3)

Decision record of package 3 (task-144.4): inventory C, approved by the owner on 2026-11-16 (poll on task-144,
option 3). One commit per item. "Lines" is the net change of non-test lines under `src/` (from `git diff --numstat` of
the commit). A removed command or alias fails with commander's `unknown command`, a removed option with `unknown
option`; nothing is kept hidden.

| Item | What was done | Removed command paths | Files | Lines |
|---|---|---|---|---|
| C1 | Deleted `minions config` (`list`, `set`, `show`) and `addListCommand`. `config show --explain` had no settings twin: it is now the `--explain` option of `minions settings` (the raw effective config with the source of every value; `--json` gives `config`, `provenance`, `sources`). scripts/dev/self-update.mjs reads the delivery mode and sensitive paths from `settings --explain --json` (`data.config`), scripts/e2e.sh checks `settings --explain` | `config`, `config list`, `config set`, `config show` | host/commands.ts, host/settings-cli.ts, surface.ts | -19 |
| C2 | A bare `minions export` (it was `pull --no-ff-main`) is refused (PRECONDITION) with a one-line hint naming `minions pull`; `export --state` is unchanged. Messages and the generated coordinator prompt that told the owner to fetch with `minions export` say `minions pull` (the status skill too) | none (`export` stays for `--state`) | host/commands.ts, host/runtime-cli.ts, host/upgrade-source.ts, plugin/generate.ts, runtime/scheduler.ts, runtime/git-hardening.ts | 0 |
| C3 | Deleted the `stop` alias of `down` | `stop` (alias) | host/commands.ts | 0 |
| C4 | Deleted `minions status --check` (and its `--all`/`--check` refusal); hints that named it (the harness probe, the sandbox self-test) say `minions doctor` | option `status --check` | runtime/commands.ts, host/harness-checks.ts, runtime/sandbox/selftest.ts (+ comments) | -10 |
| C5 | Deleted `minions upgrade --sync-only` (`upgradeSyncOnly`, `runSyncOnly`, `formatSyncOnly`, `SyncOnlyResult`, its entry in `refuseFleetFlags` and in the runtime's host-only flag list). scripts/dev/self-update.mjs syncs with `minions --json pull` and refuses the apply unless pull fast-forwarded the base or found it up to date (a skipped fast-forward refuses with pull's reason). `fastForwardHost` keeps its caller, `upgrade --from-container` (`syncFromContainer`); the helpers are not merged (A7 still holds) | option `upgrade --sync-only` | host/commands.ts, host/upgrade-source.ts, host/upgrade.ts | -51 |
| C6 | Deleted `mode show` (the mode is in `minions status`) and `channel show` with `runChannelShow`/`formatChannelShow` (configured vs effective channel and the reason are in `minions status`, the configured value in `minions settings`). `set` stays | `mode show`, `channel show` | host/mode-cli.ts, host/channel-cli.ts | -46 |
| C7 | `minions session new|attach|list`, `coordinator interactive` and runtime/interactive.ts were already removed by task-152.2 (above). What was left for extra sessions: the session scope accepted any `session:<name>`; it now accepts only `session:terminal` (`TERMINAL_SESSION` moved to session-scope.ts, re-exported by coordinator.ts) | none left | runtime/session-scope.ts, runtime/coordinator.ts | -1 |
| Docs | docs/cli.md, guide.md and troubleshooting.md no longer name a removed path; the two stale links in docs/cli.md (bootstrap.md, unattended-delivery.md) point to [autonomy.md#removed-designs](autonomy.md#removed-designs) | - | docs/ | 0 in src/ |

Total: **-127** non-test lines under `src/` (+62, -189), 1 top-level command, 6 command paths, 1 alias, 2 options.

**`minions start` still attaches the main coordinator:** host/commands.ts runs `minions coordinator` in the runtime
(`tmux new-session -A -s coordinator ... minions coordinator run`, buildCoordinatorCommand); the wrapper's claude is the
terminal session `session:terminal`. test/runtime/interactive.test.ts (the terminal session launch, "`minions start`
attaches with the same tmux command") and test/runtime/session-scope.test.ts cover it.

**Kept:**

- `runtime show` (C6): neither `minions settings` nor `minions status` reports a project's runtime (it is in
  project.json, not a settings key), its host paths or the host-runtime warning; only `defaults show` has the global
  default. Removing it would leave no command for the value. Package F (one runtime) decides the `runtime` command.
- `export --state` (C2): the state backup, the counterpart of `import --state`.

**Re-measured** on this branch against its base `cf9dc3a2` (main after task-144.2), both built with `npm run build`:
command 1 gives **41,228** non-test lines in 153 files (base 41,355; -127, -0.3%), command 2 gives 7,501 comment lines
(base 7,511). Command 3: **30** top-level commands plus `help` (base 31: `config` removed): 7 primary, 14 advanced, 9
internal. Command 4: **141** command paths, 119 leaves (base 147 and 124); the removed paths are `config`, `config
list`, `config set`, `config show`, `mode show` and `channel show`. Command 5 finds no alias (base: `down` = `stop`).
`minions help --all` differs from the base only in those rows, the `status` description (no `--check`), `down` (no
`|stop`) and the `export` description.

## Removals (package 4)

Decision record of package 4 (task-144.6): inventory D, approved by the owner on 2026-11-16 (poll on task-144,
option 3). One commit per item (D1 has a follow-up declaring `syncOf` for the script's unit test). "Lines" is the net
change of non-test lines under `src/` (`git diff --numstat` of the item's commits). Removed paths fail with
commander's `unknown command` or `unknown option`; no alias is kept.

| Item | What was done | Removed paths and functions | Files | Lines |
|---|---|---|---|---|
| D1 | One runtime verb, `settings requests add upgrade\|publish`, and one record function, `recordRequest` (a per-kind payload check; an option of the other kind is refused). An upgrade payload is `{ sync }` (`add upgrade --sync [branch]`), named after what the host does with it, as docs/design/host-only-runtime.md asks (H6): once Docker is gone an upgrade request still means "sync the agents' base into the owner's checkout, then upgrade", and only the transport of the sync changes. Rows recorded earlier name it `fromContainer`; `upgradePayloadOf` and the script's `syncOf` read both, so the table and its rows are unchanged (no migration). The supersede rule is the one `db.addChangeRequest` already applied to both kinds: a new request expires the older open one of its kind. `minions upgrade` in the runtime now fails with INCOMPATIBLE_RUNTIME and names the new verb. CLAUDE.md's self-update trigger, templates/plugin/coordinator.md, the generated publishing paragraph, scripts/dev/self-update.mjs (comments, log field `sync`) and scripts/e2e-host.sh use the new verb | `upgrade --reason` and the in-runtime branch of `upgrade`; the runtime flavour of `settings requests publish` (`--summary`, `--sha`, `--task`); `recordUpgradeRequest`, `recordPublishRequest`, `recordPublishFromRuntime` (now `recordFromRuntime`) | host/commands.ts, host/settings-cli.ts, runtime/change-requests.ts, runtime/db.ts (comment), plugin/generate.ts | +13 |
| D2 | One host approval path. The publisher reads every open upgrade and publish request and asks with the same poll (Approve / Not now; callback data unchanged); approving runs the kind's action: publish = the existing push, upgrade = mark `confirmed` with a detail starting "approved by the owner" (`OWNER_APPROVED`). The publisher never runs `minions upgrade`. Both executors take owner-approved rows: `minions upgrade` on the host marks them `applied` with the proposed and failed ones (`openUpgradeRequests`), and the self-update script's `pickRequest` takes them next to proposed ones (it was proposed only, so the brief's "already takes confirmed requests" needed this change); an executor re-marking a confirmed row records its own detail (`setChangeRequestStatus`). A newer prompt replaces only the asked prompt of its kind; state.json prompts saved before (no `kind`) load as publish prompts. The terminal path `settings requests apply <id>` covers both kinds (`applyFromTerminal`): publish keeps its confirmation prompt; upgrade is marked confirmed | `settings requests publish <id>` (host); `publishFromTerminal` (now `applyFromTerminal`); `formatTerminalPublish` (now `formatTerminalApply`) | host/publisher.ts, host/settings-cli.ts, host/upgrade.ts, host/publish.ts (comment), runtime/change-requests.ts, runtime/db.ts | +102 |
| Docs | docs/cli.md (`settings requests add`, `settings requests apply`, the `upgrade` and `settings requests` rows), guide.md, design/coordinator-self-update.md (the mark/confirm flow stays; owner-approved rows added), host-runtime.md and autonomy.md name the new verb and path. templates/plugin/skills/** named neither old command | - | docs/ | 0 in src/ |

Total: **+115** non-test lines under `src/` (+248, -133). The package trades two record functions, two runtime entry
points and two host approval paths for one of each, but the publisher gained the upgrade prompt and its press
(about 60 lines) and the terminal path a kind switch, so `src/` grew. Surface: 2 options removed from runtime use
(`upgrade --reason`, `requests publish --summary`), 1 command path more (`settings requests publish` became `add`
and `apply`, because it had two meanings).

**Kept:** `minions upgrade --from-container` on the host (removed with Docker by the host-only tasks); the hidden
`settings requests mark` (the executors' outcome).

**Merged with the host service's update pass (task-210, task-211).** While this package waited for approval, main
retired the dev self-update script (so the D1 and D2 changes to it above are history) and gave upgrade requests a new
executor, src/host/update-pass.ts. The merge keeps [autonomy.md](autonomy.md) Decision 25: the service applies an open
upgrade request at the first idle moment without waiting for a tap. The poll shows the same request meanwhile: Not now
cancels it, Approve marks it `confirmed`, and the pass takes owner-approved rows next to proposed ones. The pass reads
the payload through `upgradePayloadOf`, so it leaves `--sync` rows and old `fromContainer` rows open, approved or not,
for the owner's `minions upgrade --from-container` (main expired them, which would close the poll in the pass that asked
it); `upgrade --all`, which never syncs, does not mark them `applied`. The chat control "update"
(runtime/controls.ts) records through `settings requests add upgrade`.

**Re-measured** after that merge against main at `ec502304`, both built with `npm run build`: command 1 gives
**39,879** non-test lines in 152 files (base 39,758; +121), command 2 gives 7,305 comment lines (base 7,278). Command
3: **28** top-level commands plus `help` (base 28): 7 primary, 12 advanced, 9 internal. Command 4: **136** command
paths, 116 leaves (base 135 and 115): `settings requests publish` is gone, `settings requests add` and `settings
requests apply` are new. Command 5 finds no alias. `minions help --all` differs from the base only in the `upgrade`
description, which no longer says "in the runtime: record an upgrade request for the owner". Before the merge, against
`c7906aed`, `src/` grew by 115 lines (the table above).

## Removals (round 2)

Items of [Inventory round 2](#inventory-round-2-2026-12). "Lines" is the difference of command 1 before and after.

| Item | What was done | Files | Lines |
|---|---|---|---|
| R3 | Deleted the unreachable non-host branches of `minions setup`: the bot question, the non-host dry-run branch and `PAIRING_STEPS`, with the helpers and the `pairing` result field only they used (task-324.1). Command 1: 47,192 before, 47,116 after (180 files) | host/setup.ts | -76 |
| R4 | Deleted the exports without a caller in src (startBotCheck, backlogCliCheck, relayStripped, printChannelServer, SERVICE_NAME, TELEGRAM_TOKEN_CONTAINER_PATH, imageTag), what only they used, and the tests that only covered them (task-324.2). Command 1: 47,192 before, 47,132 after, against the same base as R3 | core/control-chars.ts, core/paths.ts, host/bot-guard.ts, host/doctor.ts, runtime/coordinator.ts | -60 |
| R8 | Deleted `minions channel set`, the twin of `settings set communication.channel` (owner vote 2026-12-26); `auth telegram` writes `auto` through `applySetting`, and host/channel-cli.ts keeps what other modules import (task-324.3). Command 1: 47,285 before, 47,152 after (181 files). Command 3: 28 before, **27** after (`help` included; 10 advanced) | host/channel-cli.ts, host/commands.ts, host/settings-cli.ts, surface.ts | -133 |
| R9 | Deleted `minions mode set`, the whole top-level `mode` command, with `MODE_KEYS`, which only it used (task-324.4). `init --mode` and the mode defaults stay; the keys are changed one by one with `settings set` (`sensitivePaths` and `coordinator.sessions` in the project config). Command 1: 47,152 before, 47,061 after (180 files), on top of R8. Command 3: 27 before, **26** after (`help` included; 9 advanced) | host/mode-cli.ts, config/modes.ts, host/commands.ts, surface.ts | -91 |
| R2 | Removed the Codex choices after the owner's vote of 2026-12-26 (task-324.5): the setup step, the doctor checks, `auth codex`, `work run`, `work probe`, the launch kind `run`, the Codex settings items and 7 settings keys (`harnesses.*`, `roles.engineer.harness`), which `REMOVED_KEYS` drops from an old config. New: `auth remove codex` deletes a stored OpenAI key. The runner code waits for R1. Command 1: 47,061 before, 46,212 after (180 -> 178 files), on top of R9; command 3: 26 before and after; command 6: 110 before, 103 after. All three measured on the merge base `148cac98e` and on this branch, each after a build | host/harness-setup.ts, host/harness-checks.ts, host/{credentials,commands,auth-cli,settings,setup,doctor}.ts, config/{harnesses,launch,roles,schema,models,workflows,resolve}.ts, plugin/generate.ts, runtime/{commands,scheduler,dispatch-launch}.ts | -849 |
| R1 | Deleted the process-harness runner and its sandbox code, unreachable after R2 (task-324.6): the runner and the Codex adapter, the `minions-sandbox` rules, self-test and probe (with `harnessView`, which doctor no longer read), the escapee sweep, and the run records with the hooks that read them in `work claim`, `work release`, restarts, context resets and `state-import`, and `runnerGit`, which only the runner used. Kept: supervise.ts and the process lookups in record.ts and escapees.ts, with tests of their own. Command 1: 46,212 before (`aae0ed9ed`), 43,870 after (178 -> 170 files) | runtime/runner/{run,repo,codex,adapter,adapters,record,escapees}.ts, runtime/sandbox/, runtime/{commands,scheduler,context-reset,handoff,state-backup,git-hardening}.ts, config/harnesses.ts | -2,342 |
| R5 | Deleted the Docker migration steps (`dockerMigrationHint`, `LAST_DOCKER_COMMIT`), the `docker` runtime kind in host/project.ts, the Docker volume names and their listing in `minions uninstall`; a project that is not a host project is still refused, with one sentence (task-324.7; the owner confirmed on 2026-12-26 that no Docker project is left). Command 1: 47,061 before, 47,040 after (180 files), on top of R9 | core/paths.ts, host/project.ts, host/uninstall.ts, host/doctor.ts, host/channel-cli.ts, host/install.ts, host/status-all.ts | -21 |
| R6 | Deleted the bound Telegram group with topics after the owner's vote of 2026-12-26 (task-324.8): the topic hub and its project sockets, the gateway's topic side, `/here`, the default `telegram.group`, group topics in `new project` and `setup`, and the move of such projects by `auth publisher --hub`. A project that still has a `topicId` is refused at start with the way to telegram-hub ([Decision 36](autonomy.md#decision-36-telegram-hub-is-the-only-channel-owner-vote-2026-12-26)). Command 1: 42,970 before (`274f6c4da`), 42,186 after (170 -> 168 files), on top of R18 | host/topic-hub.ts, telegram/{topic,channel-config}.ts, host/{general,publisher,publisher-cli,new-project,setup,defaults-cli,credentials,registry,commands,channel-cli,auth}.ts, runtime/{gateway,router,coordinator,commands,db,goal-intake,observation}.ts | -784 |
| R11 | Deleted the dashboard after the owner's vote of 2026-12-26 (task-324.11, [autonomy.md](autonomy.md) Decision 35): `status --dashboard` with `--recent`, `--sessions` and `--width`, `/dashboard` in the chat, the renderer, and the two readers only it used (`sessionFirstCalls`, `readBlockPrompts`). Kept: everything it read (leases, evidence, usage events, `read-block-prompt` events, transcripts) and `status --json`. Finding 0003 now measures from the transcripts. Command 1: 43,992 before (`9aa6b8bb9`), 43,514 after (171 -> 170 files) | runtime/{dashboard,commands,gateway,coordinator-usage,read-block}.ts | -478 |
| R18 | Removed the Claude key methods `api-key`, `helper` and `jbcentral` and `auth refresh` after the owner's vote of 2026-12-26 (task-324.12, [autonomy.md](autonomy.md) Decision 35): the presets, key fetch, refresh and timer, the wizard question, the doctor checks, the `apiKeyHelper` in the coordinator, session, worker and live-run settings, and the billing detection in the spend code (USD is always an estimate, USD caps are only shown). Kept: the login, the headless token, a refusal for a project that still stores a key method, and the old key file's name in the deny, mask and backup lists. `git diff --shortstat` against `5daec4990`: `src` +260 -804 (25 files), `test` +267 -487 (29 files). Command 1: 43,514 before, 42,970 after (170 files), on top of R11 | host/{auth,auth-cli,wizard,doctor,install,commands,runtime}.ts, runtime/{headless,coordinator,sessions,dispatch-launch,spend,gateway,scheduler,dispatcher}.ts | -544 |

## Inventory round 2 (2026-12)

Status: **R1, R2, R3, R4, R5, R6, R8, R9, R11 and R18 removed** (see [Removals (round 2)](#removals-round-2)), the other rows are inventory only (task-324).
Measured on `main` at `bef76356` (2026-12-26) with commands 1, 3 and 6 above, after `npm ci` (it also builds).

| Measure | Command | Now | Limit for 2027-04-01 | Gap |
|---|---|---|---|---|
| Non-test TypeScript lines under `src/` | 1 | **47,160** (180 files) | 41,701 | **+5,459** (must go) |
| Top-level CLI commands, `help` included | 3 | **28**: 8 primary, 11 advanced, 9 internal | 29 | -1 (one to spare) |
| Settings keys | 6 | **110** (26 sections) | 110 | 0 (none to spare) |

The 29 of the re-baseline included `help`; `pull` is the command that went since. Command 2 gives 8,583 comment lines (18%),
command 4 gives 142 command paths (122 leaves). `git diff --shortstat 5c6f7768 HEAD -- src`: +7,159, -1,700.

**How to read the table.** Lines are `wc -l` of whole files, plus the line ranges of the named functions in shared files. They
are an upper bound: imports, call sites and shared types are not counted, and some replacement code will be needed. Rows
do not overlap. "Tests" are the lines of the test files that cover the flow; shared ones shrink instead of going.
"Use" comes from callers, tests, docs and `docs/process/`. The runtime DB and the owner's settings were not read, so a
feature without evidence in the repository says "unknown, ask the owner". What the owner is known to use: the host runtime
on macOS, telegram-hub (Decision 33), the minions server and a Claude subscription (docs/process/reports/2026-12-24).

| # | What | `src` lines | Tests and docs touched | Evidence of use or non-use | Surface removed | Risk | Approval |
|---|---|---|---|---|---|---|---|
| R1 | Execution of process harnesses (Codex) | 1,990 | ~3,600; agent-runtimes.md, guide.md | **Unreachable:** `work run` and `work probe` throw on the host runtime, the only runtime | none (both commands keep refusing) | medium | coordinator may file, after the vote on R2 |
| R2 | Codex choices: setup step, key, settings, doctor checks | 739 | ~800; guide.md, cli.md, agent-runtimes.md | No effect: guide.md says Codex workers "cannot run" | 7 keys (`harnesses.*`, `roles.engineer.harness`); `auth codex`, `work run`, `work probe` | medium | owner vote needed |
| R3 | Non-host branches of `minions setup` | 67 | setup, setup-edge, setup-harness (854) | **Unreachable:** the CLI's `kind()` always returns `host` | none | low | coordinator may file |
| R4 | Exports without a caller in `src/` | 49 | bot-guard, fastpath-gate, host-hardening-29, host-channel-launch | Only tests use them, or nothing does | none | low | coordinator may file |
| R5 | Remains of Docker projects | 39, plus call sites | docker-refusal (104); host-only-runtime.md | Refused old projects with the migration steps; `minions uninstall` printed their Docker volumes. The owner confirmed on 2026-12-26 that no such project is left | none | low | **removed** (task-324.7) |
| R6 | The bound Telegram group with topics | 649 | topic-hub, topic-gateway, general (1,187); guide.md, cli.md, troubleshooting.md, minions-server.md | Not used on telegram-hub; was an opt-in by Decision 33. `git diff --stat` of the removal: `src` +117, -901 (net -784), `test` +185, -1,292 (net -1,107) | `/here`, `defaults unset telegram.group` | medium | **removed** (task-324.8, owner vote 2026-12-26, [Decision 36](autonomy.md#decision-36-telegram-hub-is-the-only-channel-owner-vote-2026-12-26)) |
| R7 | A bot of its own per project | 172 | bot-guard, telegram (499); guide.md, troubleshooting.md, telegram.md | Not used on telegram-hub; kept as an opt-in by Decision 33 | `auth telegram` without `--hub`, `telegram access` | medium | owner vote needed |
| R8 | `minions channel set` | 165 | channel (201); guide.md, cli.md, troubleshooting.md, telegram.md | Twin of `settings set communication.channel` | top-level `channel` | low | owner vote needed |
| R9 | `minions mode set` | 78 | modes (113); guide.md, cli.md, autonomy.md | Not a twin: `mode` is not in the settings catalog. Use: unknown, ask the owner | top-level `mode` | low | owner vote needed |
| R10 | State backup and restore | 754 | state-backup(-qa), state-restore(-command, -qa), state-transfer (1,117); troubleshooting.md, guide.md, cli.md | No caller but the commands; `upgrade` does not use it. Use: unknown, ask the owner | top-level `import` and `export`; `workspace state-export`, `state-import` | **high** | owner vote needed |
| R11 | Dashboard | 384 | dashboard, gateway (811); guide.md, cli.md | Finding 0003 measured with it. The owner voted on 2026-12-26 to remove it: the finding can measure another way | `status --dashboard`, `/dashboard` | medium | **removed** (task-324.11). `git diff --stat 9aa6b8bb9`: `src` +7, -485 (net -478), `test` +14, -371 (net -357) |
| R12 | Cost report | 339 | cost-report (172); cli.md | Used once in the repository, for the report of 2026-12-24 | `work spend --report` | low | owner vote needed |
| R13 | Process experiments | 353 | experiments, commands-control (326 without the shared one); autonomy.md Decision 29 | **Used:** finding 0002 records experiment `h1` | `--experiment` on `control set` and `apply`, `control experiments` | medium | owner vote needed |
| R14 | Long-running jobs and compute polls | 905 | jobs, goal-blocks (736); autonomy.md Decision 18 | Called by the dispatcher, scheduler and `sleep`; the prompts offer it. Runs so far: unknown, ask the owner | `dispatch.maxJobs`; `work job`, `backlog goals answer` | **high** | owner vote needed |
| R15 | Observations and tasks across projects | 720 | observation, observation-filing, file-task, fleet-pass (833); multi-project.md, guide.md, cli.md | Finding 0003 cites "the task-290 observation", so observations are probably used. `file-task`: unknown, ask the owner | `/observe`, `settings requests observe`, `file-task`, `defaults intake` | medium | owner vote needed |
| R16 | Goals drafted in chat and adopted by vote | 428 | goal-intake, goals-export, goals-intake-cli (421); autonomy.md Decision 20 | Called by the gateway, `minions start` and the intake skill. Use: unknown, ask the owner | `backlog goals propose`, `adopt`, `proposals`, `adopted` | medium | owner vote needed |
| R17 | Publishing as a pull request | 37 | publish-git, publisher (680, shared); guide.md, troubleshooting.md | Not the default (`direct`). Use: unknown, ask the owner | `publish.mode` | low | owner vote needed |
| R18 | Claude keys from the host: `api-key`, `helper`, `jbcentral` | 183 | auth (367); guide.md, cli.md | This project runs on a subscription. The others: unknown, ask the owner | three `auth set` methods, `auth refresh` | medium | **removed** (task-324.12): `src` +260 -804, `test` +267 -487 |
| R19 | Deploy key for publishing | 29 | control (1 line, the refusal), config-key-history.json; guide.md, troubleshooting.md, autonomy.md Decision 17 | Applies to every push, the default `direct` mode included; the docs advise it when the service has no ssh-agent. Use: unknown, ask the owner | `publish.deployKey` | medium | owner vote needed |

### Files and notes per row

- **R1** src/runtime/runner/{run,repo,codex,adapter,adapters}.ts (1,244), src/runtime/sandbox/*.ts (572), the escapee sweep in
  runner/escapees.ts (66) and the run ownership in runner/record.ts (108). commands.ts still calls `reapRun` and
  `recoverRuns`, but no run record can be created. Keep `harnessView` while doctor uses it, and `supervise.ts`, `procIdentity`,
  `isAlive`, `groupMembers`, `ancestorsOf` and `hasEnvEntry`: jobs, integrator, supervisor and dispatcher use them.
  Risk: it gives up the built base for Codex on a future host isolation, so ask R2 first.
- **R2** host/harness-setup.ts (233), host/harness-checks.ts (65), config/harnesses.ts (141), config/launch.ts (49),
  credentials.ts (74), roles.ts (77), schema.ts (24), `auth codex` (31), the two `work` commands (45). launch.ts
  and harnesses.ts also describe the Claude launch, so a few of their lines stay. Risk: a config that
  still has the keys must keep loading (`REMOVED_KEYS`), and a stored OpenAI key must still be deleted.
- **R3** host/setup.ts: the bot question (54), the dry-run branch (7), `PAIRING_STEPS` (6). `runtimeOfProject` in
  host/commands.ts refuses anything but `host`. Setup tests use a fake `docker` kind, so they need the host kind first.
  `--telegram-token-stdin` has no effect left either; dropping the option belongs to the vote on R7.
- **R4** `startBotCheck` (21), `backlogCliCheck` (14), `relayStripped` (6), `printChannelServer` (4),
  `SERVICE_NAME`, `TELEGRAM_TOKEN_CONTAINER_PATH` and `imageTag` (4). Found with a script over every `export`, then `grep`.
  `sumUsage` in runner/adapter.ts has no caller either; R1 counts it.
- **R5** (removed in task-324.7, see [Removals (round 2)](#removals-round-2)) `requireHostProject`,
  `dockerMigrationHint` and the runtime kind in host/project.ts (34), the volume names in core/paths.ts (5). `grep -rni docker src` finds 98 lines in 29 files, many of them comments. `volumeNames` had two
  callers: the migration steps and host/uninstall.ts, which listed the kept volumes of a Docker project with the `docker volume rm`
  command. Risk: an old Docker project gets a plain error instead of the migration steps, and its uninstall no longer names the
  volumes left on disk; accepted, because the owner confirmed on 2026-12-26 that no such project is left.
- **R6** (removed in task-324.8, see [Removals (round 2)](#removals-round-2)) host/topic-hub.ts (548), telegram/topic.ts (65), `here`, `hereGroup` and `GeneralBot` in host/general.ts (36). The other
  fleet commands in general.ts stay: the hub's topic **fleet** uses them. Risk: a project with a `topicId` must be moved first.
- **R7** the bot guard (69), token guidance and checks in credentials.ts (51), `auth telegram` (28), `telegram access` (24).
  `ownRunState` in bot-guard.ts stays. Part of packages/telegram-channel (2,874 lines, not counted) would go too. R6 and R7
  reverse part of Decision 33, one day old, so ask only if the owner wants to reopen it.
- **R8** host/channel-cli.ts without the 20 lines other modules use. `auth telegram` offers `auto` through `setChannel` and
  would write the setting directly.
- **R9** host/mode-cli.ts. The keys the mode decides could still be set one by one; `init --mode` stays.
- **R10** runtime/state-backup.ts without `stopHelperProcess`, `helperAlive` and `DB_NAME` (575), host/transfer.ts (89), the
  commands (90). Risk: no supported way is left to save or move a project's backlog, notes and runtime DB.
- **R11** (removed in task-324.11, see [Removals (round 2)](#removals-round-2)) runtime/dashboard.ts (348), gateway.ts (36). **R12** runtime/cost-report.ts. **R13** runtime/experiments.ts; without it a
  process change has no automatic rollback.
- **R14** runtime/jobs.ts (580), backlog/job-spec.ts (55), runtime/goal-blocks.ts (270; its record of a blocked goal must
  stay in some form). Risk: a run longer than a worker's limits has no other home.
- **R15** runtime/{observation,fleet,file-task}.ts (444), host/fleet-pass.ts (140), publisher.ts (74), settings-cli.ts (48),
  gateway.ts (14). `repoName` has a caller outside the group (runtime/commands.ts). The weekly review reads the fleet snapshot. The vote can
  split it: observations stay, `file-task` goes.
- **R16** runtime/goal-intake.ts (262), host/goals-export.ts (144), gateway.ts (22). The owner would edit goals.md by hand.
- **R17** `openPublishPrs` and helpers (20), the pull request end of `publishCommit` (17), in host/publish.ts. It frees 1 key.
- **R18** (removed in task-324.12, see [Removals (round 2)](#removals-round-2)) presets, key fetch and refresh in host/auth.ts; the callers in auth-cli.ts, wizard.ts, doctor.ts and headless.ts are
  not counted. Risk: a project without a subscription login could not run.
- **R19** the lines that name the key (`grep -ciE 'deployKey|deploy.?key'`): publish.ts (10, plus `shellQuote`, 1), publisher.ts (9),
  publisher-cli.ts (3), publisher-service.ts (2), settings.ts (2), schema.ts (2). About half would shrink, not go. Risk: with an SSH
  remote (this repository has one) and no ssh-agent in the service's session, pushes fail without the key.

### Checked, not candidates

- **`parseEnvelope`** (host/transfer.ts): 11 other files under `src/host` use it for every `--json` answer of a runtime.
- **GitHub intake:** already gone (Decision 8). `github` is left in remote URLs, `gh pr` (R17) and `REMOVED_KEYS`.
- **`REMOVED_KEYS`** (config/resolve.ts): this repository's own `.minions/config.json` still holds `backlog`, `container`,
  `intake.sources`, `intake.scope.externalAssignee` and `execution.oneActiveStagePerTask`. It fails to load without the list.
- **Status views:** `status` (runtime/commands.ts), the fleet table (host/status-all.ts, also `status` in the chat) and the
  dashboard (R11, removed since) show different data and share no copied renderer. The digest is gone (Decision 24).
- **Settings keys never read:** none. Every key's last name segment occurs outside the schema, the classes, the mode defaults
  and the settings catalog.

### What it adds up to

| Group | Lines | Commands | Keys |
|---|---|---|---|
| Coordinator may file: R1, R3, R4, R5 | 2,145 | 0 | 0 |
| Vote, no known use: R2, R6 to R10 | 2,557 | -4 | -7 |
| Vote, in use or unknown: R11 to R19 | 3,378 | 0 | -3 |
| **All** | **8,080** | **-4** | **-10** |
| Gap | 5,459 | | |

The rows without a surface change close about 39% of the gap. With every row of the second group the total is 4,702, still
**757 lines short**, and that needs R6 and R7 against Decision 33. So the measure of 2027-04-01 also needs features from the
third group, or smaller files elsewhere, and any new code until then adds to the gap. Suggested order: R3 and R4 now, R5
once the owner confirms that no Docker project is left, one vote on R2 (then R1), then a vote on R8 to R10, then R11 to R19.
