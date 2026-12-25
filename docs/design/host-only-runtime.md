# Host runtime only: drop the Docker runtime (package F1)

Status: **done** (design task-144.5; removed by F-1 to F-4, see [Removals](#removals)). The owner approved package F1 of
[smaller-minions.md](smaller-minions.md#f-one-runtime-docker-or-host) on 2026-11-16 (poll on task-144, option 3): keep
only the host runtime and drop the Docker runtime. This document is the decision record and the removal plan. The
[implementation packages](#implementation-packages) remove the code, one task each.

Measured on `main` at `f09ffcfc` (2026-11-16). On that commit command 1 of
[smaller-minions.md, Baseline](smaller-minions.md#baseline-2026-11-14) gives **41,923** non-test lines under `src/`.
Related: [host-runtime.md](host-runtime.md) (how the host runtime works),
[agent-runtimes.md](agent-runtimes.md) (process harnesses), guide
[The runtime](../guide.md#the-runtime), [compatibility.md](../compatibility.md).

## Summary

- **Size: about 2,300 non-test lines under `src/` (5.6%), not ~3,000.** About 1,210 lines are in Docker-only
  modules (inventory A), and about 1,130 net are Docker branches in shared files (B). 9 settings keys go (the whole `container` section),
  on top of the 3 that package 2 already removes. 2 top-level commands go (`runtime`, `tools`) with 3 subcommands, plus
  the `init --runtime` option. Outside `src/`: `docker/` (1,894 lines, of which 1,783 are `minions-sandbox.c`),
  `scripts/e2e.sh` (236), the Docker branches of `install.sh` and of the dev self-update script, and about 2,300 lines
  of Docker-only tests.
- **Corrections to the F1 row.** `coordinator sync` is not Docker-only: `minions start` on the host runs it
  (`startHost` in host/commands.ts), so it stays. The "hardening" suites (`test/host/hardening.test.ts`,
  `host-hardening-29*.test.ts`) test the **host** runtime, so they stay. The container has no network allowlist: its
  network is open outbound or `none`. The domain allowlist belongs to the host sandbox.
- **Two consequences the owner should know** (see [Trade-offs](#trade-offs-for-the-owner)). First, process harnesses
  (Codex) run only in the Docker runtime today: the host refuses them (runner/run.ts:104,
  host/harness-checks.ts:63), and their L1 isolation is the `minions-sandbox` binary built into the image. Without
  Docker, the Codex harness cannot run unless package E removes it or a host port is built. Second, Linux works only
  through Docker today, because the host runtime's sandbox targets macOS Seatbelt. Without Docker, minions is a
  macOS product until a Linux host runtime is built.
- **Migration: refuse and give instructions, no conversion.** The new CLI has no Docker code, so it cannot read the
  volumes. The owner moves the project with the **last Docker-capable release**: drain, `pull`, `export --state`,
  `down`, `runtime set host`, `start`, `import --state`. Then the owner installs the new release. On a Docker project,
  every runtime command of the new CLI refuses with those steps. `project.json` `runtime` stays, with one allowed
  value, `"host"`.
- **Upgrade, host only:** the host step list stays as it is today (sync, cli, preflight, pause, drain, files, secrets,
  shim, workspace, helpers, resume, coordinator, helpers-check). The `image`, `recreate` and `import` steps go. The
  `recreate` settings class and the `container-recreate` appliesOn value go. `git.identity`, the only recreate key that
  is not a container key, moves to `restart`. An upgrade request **still carries the branch export**.

## Decisions

- **H1. One runtime: the host.** Everything that exists only for the Docker runtime is deleted, not kept behind a
  flag. Shared code keeps only its host branch ([inventory](#inventory), "rewrite" rows).
- **H2. `runtime` in `project.json` stays, with one allowed value.** New projects write `"runtime": "host"`. Projects
  set up before H2 that use the host runtime already have the field: the old CLI writes it whenever it is `host`
  (install.ts:308). A missing field or `"docker"` means a Docker project, which H3 refuses. `defaults.json` `runtime`
  is ignored on read, and `minions defaults` no longer shows it. Keeping the field costs one line, and an older CLI
  still reads such a project as host.
- **H3. Refuse Docker projects, do not convert them.** `loadProjectJson` stays as it is (`status --all`, `uninstall`
  and `doctor` must still be able to list such a project). One guard, `requireHostProject(project)` (~25 lines in
  host/project.ts), runs where `runtimeOf` branches today: `start`, `upgrade`, `down`, `import`, `export`, `pull`,
  `doctor`, `status`, `settings`, `auth`, `channel`, `mode`, the runtime delegation and the publisher. It throws
  `INCOMPATIBLE_RUNTIME` with the [migration steps](#migration-of-a-docker-project). `doctor` reports it as a fail, and
  `status --all` shows the row as `docker (migrate)`. `uninstall` still removes the manifest files and prints the
  `docker volume rm` names. A one-shot conversion inside the new CLI was rejected because it would need the Docker
  code this package deletes (compose, `docker cp`, the running container), only to run once per project.
- **H4. Settings classes: `live`, `restart`, `fixed`.** `recreate` goes from `SETTING_CLASSES`, and
  `container-recreate` goes from `AppliesOn` (runtime/control.ts:34). `git.identity` moves to `restart`: the host
  `settings restart` runs the same `workspace setup` step that `start` runs, through the shim (outside the sandbox),
  before it restarts the coordinator. A `control set git.identity` from the coordinator then reports
  `coordinator-restart`. The identity applies at the next owner-side restart, start or upgrade. A sandboxed
  self-restart cannot write the clone's git config. That is the same as today, where it waits for an upgrade.
  `settings --json` and `control set` stop emitting `recreate` and `container-recreate`. The coordinator prompt line
  that names `container-recreate` changes in F-4.
- **H5. Upgrade, host only.** `minions upgrade` keeps the drain (pause, drain request, `--timeout`, `--now`), the
  source phase (`--rebuild-cli` in a minions checkout, the CLI backup and hand-off), the file refresh, the token copies,
  the shim, workspace setup, the helper stop and check, resume, and `coordinator restart --recover`. These are
  `HOST_UPGRADE_STEPS` (upgrade.ts:75), which already run today. The `image`, `recreate` and `import` steps go, along
  with the restart-required check (`restart-required.ts`), which only compares image and container facts. The
  `UpgradeResult.image` field goes from `--json` (owner surface: listed in F-2).
- **H6. An upgrade request still carries a branch export.** In the runtime, `minions upgrade --from-container
  [branch] --reason` records `{fromContainer: true|branch}`. On the host the owner's upgrade then exports the agents'
  branches **from the host workspace** (this already works: commands.ts `exportRepo` with `hostRt.transferTarget()`).
  It fast-forwards the owner's base branch to `minions/<base>`, and with `--rebuild-cli` it rebuilds the CLI from that
  checkout. This is still needed without Docker. The agents' landed base exists only in the workspace clone
  (`<project>/host/workspace/repo`), not in the owner's checkout, and the dev project's self-update builds the CLI from
  the owner's checkout. Package F does not rename the flag or the payload key. Package D replaces the request verb
  anyway (smaller-minions.md D1), so renaming here would make two renames in a row. D should name the field after what
  it does (for example `sync: branch | true | null`) and read old rows' `fromContainer` as the same value. F-2 only
  rewords the option's help to "export the agents' branches from the runtime workspace". The dev script
  (`scripts/dev/self-update.mjs`) already has its host mode, so only its Docker branch goes.
- **H7. `minions runtime` and `minions tools` go.** With one runtime, `runtime show` and `runtime set` have nothing to
  show or switch, and `tools reset` deletes a Docker volume. `init --runtime` goes with them. `status --check` and
  `doctor` lose their Docker checks, not the commands.
- **H8. The host warning becomes setup text.** `HOST_RUNTIME_WARNING`, the typed `host` confirmation and the
  per-start warning exist to steer the owner away from a less safe choice. With no other choice they go. `setup` and
  the guide's [Security model](../guide.md#security-model) state once what agents can reach. The `runtime` doctor
  check (today `warn`) goes. See [Trade-offs](#trade-offs-for-the-owner) for whether a stricter default replaces it.

## Inventory

How it was verified. Every "Docker only" claim below comes from a grep over `src/`, not from reading alone:

```sh
# importers of the Docker-only modules (non-test files under src/)
for m in docker delegate tools restart-required linux-host runtime-kind runtime-cli bot-guard secrets-access; do
  echo "== $m"; grep -rnE "from '(\./|\.\./host/|\.\./\.\./host/)$m(\.js)?'" src | grep -v '\.test\.ts'; done
# runtime branches in shared files
grep -rcE "runtimeOf|new Compose|requireDocker|ensureUp|=== 'docker'" src | grep -v ':0$' | grep -v '\.test\.'
# lines per file that name Docker facts (a lower bound for the branch size)
grep -ciE "docker|compose|container|image|aptPackages|runtimeOf|ensureUp|requireDocker" <file>
```

Results that decide the rows:

- `host/docker.ts` is imported by 24 files. 10 of them import only `type Runner` or `packageRoot` (moved, see A1).
  The other 14 use `Compose`, the image functions or `composeYaml`, always inside a branch that is not `'host'`, or
  are Docker-only modules themselves.
- `host/delegate.ts`: two callers, `runtime/commands.ts` (host-side delegation of `status` and the runtime verbs) and
  `host/approvals.ts`. Both are also used by the host runtime, so delegate.ts is rewritten, not deleted.
- `host/tools.ts`: imported by `commands.ts` (`tools reset`, the apt image steps), `restart-required.ts` and
  `control-overlay.ts` (`READ_OVERLAY`, only in its Docker branch). All of them are Docker-only.
- `host/restart-required.ts`: imported by `doctor.ts`, which gives `notApplicable` on the host (doctor.ts:474), and
  `runtime/commands.ts`, where `hostStatus` returns `delegate` for the host. Only `parseErrorEnvelope` is used on the
  host path, so it moves.
- `host/linux-host.ts`: imported by `doctor.ts` (inside the Docker branch) and `install.ts` (`dockerUnavailable`
  hints). Docker-only.
- `coordinator sync` (runtime/commands.ts:1228): `startHost` runs it through the shim (commands.ts:211). It is **not**
  Docker-only and it stays. Only its description "(container only)" changes.
- `work probe` and the process runner refuse the host (runtime/commands.ts:879, 898; runner/run.ts:104). Package E
  owns them; they are not counted here (see [Trade-offs](#trade-offs-for-the-owner), point 6).

### A. Docker-only modules under `src/` (delete)

| # | What | Lines (wc) | Removable | Covering tests (delete) |
|---|---|---|---|---|
| A1 | `host/docker.ts`: `Compose`, `composeYaml`, images (`ensureImage`, `imageId`, `imageBuildLabel`, `buildFingerprint`), apt images, GPUs, `spawnRelay`, `tmpSizeMiB` | 386 | ~350 (`Runner` and `packageRoot`, ~20 lines, move to core/exec.ts and core/paths.ts) | test/docker/runtime.test.ts (144), units.test.ts "compose generation" (~150), gpus.test.ts (32) |
| A2 | `host/restart-required.ts` (`checkRestartRequired`, `hostStatus`, `formatRestartRequired`) | 245 | ~235 (`parseErrorEnvelope` moves) | restart-required.test.ts (254), restart-required-edge.test.ts (317) |
| A3 | `host/linux-host.ts` (Docker Engine facts, uid/rootless/SELinux checks, daemon hints) | 165 | 165 | linux-host.test.ts (180) |
| A4 | `host/tools.ts` (`tools reset`, `container.aptPackages` plan, overlay read in the container) | 143 | 143 | tools.test.ts (253) |
| A5 | `host/runtime-cli.ts` (`runtime show`, `runtime set`) | 159 | 159 | host/runtime.test.ts and host/modes.test.ts runtime-set cases (~60) |
| A6 | `host/runtime-kind.ts` (`RUNTIMES`, `runtimeOf`; becomes H2's literal) | 10 | ~5 | none |
| A7 | `host/secrets-access.ts`: the group mode for the container user (uid 1000), rootless detection, `/etc/passwd`/`/etc/group` parsing | 183 | ~150 (left: 0700/0600 owner-only modes, ~30 lines) | secrets-access.test.ts (320), secrets-access-qa.test.ts (216), apart from the owner-only mode cases (~40 kept) |

Total A: **~1,210** of 1,291 lines.

### B. Docker branches in shared files (rewrite to the host branch)

"Grep" is the count of lines naming Docker facts (the command above), a lower bound. "Removable" is the estimate from
reading the branches.

| # | File | What goes | Grep | Removable | Covering tests (shrink, keep the host cases) |
|---|---|---|---|---|---|
| B1 | host/commands.ts | `requireDocker`, `openProject`'s compose, `coordinatorSync` via compose, `ensureUp`, the Docker branches of `setupRuntime`, `start`, `upgrade`, `upgradeSyncOnly`, `down`, `import`, `pull`/`export`, `runningTarget`, `auth telegram`/`codex` and `secretsVisibility`; `tools` (A4); `registerRuntime` (A5) | 151 | ~250 | cli-surface, host/runtime, upgrade-host-cli, pull, state-transfer |
| B2 | host/upgrade.ts | `image`, `recreate` and `import` steps, the compose status and exec paths, `aptPackages`, fingerprint/previous image, the `UpgradeResult.image` field | 93 | ~180 | upgrade.test.ts (966): its drain, interrupt and pause-marker cases run against a fake compose. **Port them to the host target**, do not delete them (the logic is shared); drop the image and recreate assertions |
| B3 | host/doctor.ts | `docker.daemon`/`docker.compose`/`image`/`container` checks, stale token copies with no container, container exec checks, `tmpUsageChecks` (container `/tmp`), Linux Docker checks, `restart` check | 82 | ~150 | doctor-tmp.test.ts (128, delete), secrets-access.test.ts "doctor docker.uid" (delete); doctor-permission-mode, harness-checks keep |
| B4 | host/install.ts | compose.yaml in the plan, `syncContainerLimits`/`CONTAINER_LIMIT_KEYS`, `dockerUnavailable`, Docker plan lines, the runtime choice (`opts.runtime`, `defaults.runtime`), the "repository Dockerfile" note | 79 | ~80 | install, install-git, settings-container.test.ts (166, delete) |
| B5 | host/setup.ts, host/wizard.ts | the `container` step, the `container.network none` Telegram skip, CPU and memory notes | 31 + 8 | ~40 | setup, setup-edge |
| B6 | host/transfer.ts | `composeTarget` and the `compose` option of `importRepo`/`exportRepo`/`exportState`/`importState` | 27 | ~35 | state-transfer, pull, upgrade-source |
| B7 | host/delegate.ts | the compose branch | 8 | ~12 | runtime-processes |
| B8 | host/bot-guard.ts | `dockerCoordinatorPollsBot` and the Docker branches of `coordinatorPollsBot`/`ownCoordinatorRunning` | 20 | ~30 | bot-guard.test.ts (Docker cases, ~80) |
| B9 | host/uninstall.ts | Docker volume deletion and `compose down` | 20 | ~25 | uninstall cases in setup/auth tests |
| B10 | host/channel-cli.ts, host/settings-cli.ts, host/settings.ts | compose running checks, `UPGRADE_LATER`, the 9 `container.*` setting rows | 14 + 14 + 22 | ~45 | channel, settings-cli |
| B11 | host/auth-cli.ts, host/auth.ts, host/credentials.ts | container key paths and the loopback rewrite in the auth plan, container-only notes | 26 + 17 + 13 | ~30 | auth, credentials |
| B12 | host/discovery.ts | `dockerProbe`, `DockerStatus`, `dockerfile` discovery | 15 | ~30 | units.test.ts "discovery" (Docker cases) |
| B13 | host/publisher.ts, host/publisher-cli.ts, host/control-overlay.ts, host/status-all.ts, host/runtime.ts | compose exec paths; the overlay read in the container; `HOST_RUNTIME_WARNING`/`HOST_CONFIRM_WORD` (H8) | 12 + 9 + 7 + 12 | ~60 | publisher, control-overlay, status-all, hardening (typed confirmation case) |
| B14 | config/schema.ts, config/setting-classes.ts, config/resolve.ts | the `container` section (9 keys after package 2), the `recreate` class, the `network none` check | 10 + 8 + 5 | ~55 | config, setting-classes |
| B15 | runtime/commands.ts | `hostStatus`/`relayRawStatus` with `restartRequired`, "(container only)" texts, `MINIONS_RUNTIME=container` mode | 42 | ~60 | status, cli-surface |
| B16 | runtime/coordinator.ts, runtime/control.ts, telegram/channel.ts, plugin/generate.ts | the container `API_KEY_HELPER`, Docker branches of the launch and channel decision, `container-recreate`, `network-none`, `COORDINATOR_TOOLS_GUIDANCE` (`/opt/tools`) | 26 + 4 + 4 + 11 | ~50 | coordinator-*, control, channel, plugin |
| B17 | core/paths.ts, runtime/paths.ts, core/cli-helpers.ts, runtime/integrator.ts | `TOOLS_PATH`/`CONTAINER_PATH`, `composeProjectName`/`volumeNames`, the `container` runtime mode, `inMinionsContainer`. **Keep** the fail-closed approval-key rule (runtime/paths.ts:27): with `MINIONS_CONFIG` unset it must still resolve to a path that does not exist, never to an agent-writable one | 19 + 28 + 10 | ~60 | paths, approvals, cli-helpers |

Total B: **~1,190 removable**, minus ~60 added lines (H3's guard and messages, H4's identity step in `settings
restart`). Net about **-1,130**.

**Total F1: about -2,300 lines (5.6%)**, against ~3,000 in the inventory (7.3%). The difference is that
`coordinator sync`, `upgrade-source.ts` (the CLI rebuild and the branch sync, H6), `transfer.ts` and the host upgrade
stay shared, and the host branches that replace the Docker ones are not free. If package E is also approved, the Codex
runner and the `src/runtime/sandbox/` contract (~2,600 lines, E's own count) leave too. Without E, they become
unreachable code (see Trade-offs, point 6).

### C. Commands, options, settings keys

| Surface | Today | After |
|---|---|---|
| Top-level commands | `runtime` (advanced), `tools` (advanced) | deleted (2 of 33) |
| Subcommands | `runtime show`, `runtime set`, `tools reset` | deleted (3 command paths, 5 with the two parents) |
| Options | `init --runtime docker\|host`; `upgrade --from-container` (kept, help reworded, H6); `uninstall --delete-data` (kept; deletes `host/`, no volumes) | `--runtime` deleted |
| Descriptions | `work`, `hook`, `workspace`, `coordinator run/sync/restart` say "(container only)"; `start`, `down`, `doctor`, `upgrade`, `status --check`, `import` name the container | reworded |
| JSON fields | `status.restartRequired` (Docker only), `doctor` checks `docker.*`, `image`, `container`, `restart`, `runtime`; `upgrade.image`; `settings` `class: recreate`; `control` `appliesOn: container-recreate` | removed |
| Settings keys | `container.workspace`, `.cpus`, `.memoryMiB`, `.pidsLimit`, `.tmpSizeMiB`, `.publishPorts`, `.network`, `.aptPackages`, `.gpus` | deleted: **9 keys**, 1 section (28 -> 27). With package 2's `container.required`, `.mountHostRepository`, `.mountDockerSocket` that makes the 12 of the F1 row. Old configs: see F-3 |
| project.json | `imageTag`, `container{cpus,…,gpus}`, `runtime` | `imageTag` and `container` dropped on read and not written; `runtime: "host"` (H2) |
| defaults.json | `runtime` | ignored on read |

### D. Outside `src/`

| What | Lines | After |
|---|---|---|
| `docker/Dockerfile`, `docker/Dockerfile.dockerignore` | 96 + 15 | deleted |
| `docker/minions-sandbox/minions-sandbox.c` (Codex L1 isolation, Landlock + seccomp) | 1,783 | deleted. It is built only in the image, so Codex isolation goes with it (Trade-offs, 6) |
| `package.json` `files: docker`, the `e2e` script; `scripts/source-fingerprint.mjs` `FINGERPRINT_DIRS` `docker` | ~3 | removed |
| `scripts/e2e.sh` (Docker e2e) | 236 | deleted; `scripts/e2e-host.sh` stays |
| `scripts/dev/self-update.mjs` Docker branch (`docker exec`, image tag and rollback) | ~150 of 1,034 | removed; host mode kept |
| `install.sh` Docker checks (lines 18, 30-43) | ~16 of 63 | removed. Linux: refuse with "macOS only for now", see Trade-offs |
| `templates/plugin/coordinator.md` lines 3 and 15 ("Docker container", `/workspace/repo`, `/state`, `container-recreate`) | 2 lines | reworded to "the host runtime workspace" and the H4 classes. `src/plugin/generate.ts` lines 50, 157, 162, 203 (`/workspace/repo`, "container clone") too |
| `docs/cli.md` rows: `start`, `upgrade`, `down`, `init`, `doctor`, `runtime`, `import`, `tools reset`, `work`, `work probe`, `hook`, `workspace` | 19 matching lines of 94 | reworded or removed |
| `docs/guide.md` (Docker install, Security model, Running without Docker, upgrades), `docs/compatibility.md` (image pins, Linux preview), `docs/troubleshooting.md`, `docs/spec.md`, README.md line 11 | ~70 + 56 + 22 + 53 + 2 matching lines | rewritten for one runtime. "Running without Docker" becomes the runtime section |
| `CLAUDE.md` lines 13, 21, 32 (`docker/**` as meaningful, "restart the container") | 3 lines | **sensitive path**: needs the owner's approval, listed in F-4 |
| Tests: test/docker/runtime.test.ts and the suites marked "delete" in A and B | ~2,300 | deleted. `test/tiers.ts` loses `test/docker/**` |

## Migration of a Docker project

The owner runs this once per Docker project, **on the last Docker-capable release** (the commit on
`main` before F-1 landed; `LAST_DOCKER_COMMIT` in host/project.ts), from the repository checkout:

```sh
npm uninstall -g minions && npm install -g github:antoniibelyshev/minions#410c1cbc5646a4e77f8d85f72e80920e9efb6b00
minions pause --drain                 # wait until `minions status` shows no active workers
minions pull                          # agents' branches into refs/remotes/minions/*; base fast-forwarded when clean
minions export --state                # prints the archive path (backlog, notes, briefs, results, DB snapshot)
minions down
minions runtime set host --yes        # the old CLI's switch; writes "runtime": "host" (H2)
minions start --no-attach             # seeds <MINIONS_HOME>/projects/<id>/host/workspace from the committed base
minions import --state <archive>      # restores the state into the host runtime
minions resume
```

Then the owner installs the new release and runs `minions upgrade` (host). What carries over: committed base history,
delivered and landed task branches (as `minions/task-<id>` in the owner's checkout), the backlog, notes, briefs,
results and the runtime DB. What does not carry over: in-flight `agent/*` branches (hence the drain first), the Claude
login inside the container (log in again in the coordinator with the `login` method, as on any new host project), and
agent-installed toolchains in `/opt/tools` (the host uses the owner's own tools). The Docker volumes are kept. The
owner deletes them when satisfied, with `docker volume rm` on the names the new CLI's `uninstall` and refusal message
print (`minions-<id8>-workspace`, `-state`, `-claude`, `-cache`, `-tools`; `volumeNames` in core/paths.ts). These are the same steps host-runtime.md D8 planned to
fold into `runtime set`. That fold was never built, and with F1 it is not needed.

**What the new CLI does with a Docker project** (`runtime` missing or `"docker"`): `start`, `upgrade`, `down`, `import`,
`export`, `pull`, `status`, `settings`, `auth`, `channel` and `mode` refuse with `INCOMPATIBLE_RUNTIME`. The message is
"This project uses the Docker runtime, which this minions version no longer supports.", and the hint gives the steps
above, starting with the install from GitHub. `doctor` reports the same as a `runtime` fail.
`status --all` lists the project as `docker (migrate)`. `uninstall` works and prints the volume names. Nothing is
converted automatically. Projects created with the new CLI are always host.

## Trade-offs for the owner

What the hardened container gave that the host runtime does not, in plain words:

1. **A wall between the agents and your Mac.** In Docker the agents ran in a Linux VM, as a non-root user, with a
   read-only system, no capabilities and no access to your home folder, Keychain, SSH agent or Claude settings. On the
   host they run **as you**. The Claude Code sandbox (Seatbelt) fences their shell commands: it hides your home except
   the working dirs and blocks writes outside the workspace and state. But Claude's own Read/Edit/Write tools, the
   minions hooks and anything you approve at a prompt run outside it, held back only by permission deny rules. An agent
   that gets past those rules can do what you can do.
2. **`coordinator.sandbox: false` means no fence at all.** On the host it is the switch for work that needs more than
   the workspace (this project uses it to develop minions itself). In Docker the container still held when the
   sandbox was off. On the host nothing does.
3. **No CPU, memory or process limits.** The container capped them (default 4 CPUs, 6 GiB, 512 processes, a sized
   `/tmp`). A runaway test or a fork bomb on the host competes with your own work. `execution.maxActiveTasks` is the
   only cap.
4. **No offline mode.** `container.network: none` cut the network completely. The host sandbox has a domain allowlist
   instead (npm plus `coordinator.allowedDomains`). For shell commands that is stricter than Docker's default of open
   outbound internet, but an allowed domain can be abused, and nothing turns the network off fully.
5. **Linux.** Linux hosts work only through Docker today (preview, compatibility.md). The host runtime's sandbox
   profile is written for macOS, and no Linux host review exists. After F1 minions is macOS-only until a Linux host
   runtime (bubblewrap) is built.
6. **Codex workers.** Process harnesses run only in the container, isolated by `minions-sandbox` (Landlock and seccomp,
   built into the image). F1 takes that away. Either approve package E as well (Claude Code becomes the only agent
   runtime), or keep Codex as code that cannot run until a host isolation for it is designed. The recommendation is to
   approve E with F1.

What the owner does not lose: the separate agent clone (your checkout is never touched), host-signed approvals, the
0600 file store for tokens, Telegram through the minions channel server, and local integration.

**Stricter defaults afterwards.** One recommended change: keep `coordinator.sandbox` on by default (it is already),
and have `doctor` and `start` show a **warn** whenever it is off. The typed confirmation goes (H8), so this warning
becomes the one reminder that nothing fences the agents. No other default needs to change: the permission mode
default (`auto`, owner decision 2026-10-29) already assumes the host guards. Container resource limits have no host
equivalent worth building (macOS has no per-process cgroups). The coordinator decides whether to poll the owner on
points 5 and 6. They change what minions supports, not only how safe it is.

## Implementation packages

Order: F-1, then F-2, then F-3, then F-4. Each task ends with the baseline commands 1, 3, 5, 6 and 8 of
[smaller-minions.md](smaller-minions.md#baseline-2026-11-14), and a diff of `minions help --all` and
`help --all --json` against the base build (the expected diff is named per task). Each task records its rows in this
file under "Removals", the way package 1 does in smaller-minions.md.

**F-1. Refuse Docker projects and delete the Docker-only modules.** Depends on: none (it can run in parallel with
packages 2 to 4. If package 2 has not landed, leave its 3 `container` keys alone).
- Add H2 and H3: `runtime: "host"` written by `init`, `requireHostProject` at every `runtimeOf` branch with the
  migration message, `doctor` fail, `status --all` row. Make `runtimeOf` return `'host'` only for an explicit
  `"host"`. Every Docker branch it guarded becomes unreachable, and F-1 deletes those branches in the files it
  touches anyway (`commands.ts` start/down/import/export/pull, delegate.ts, bot-guard.ts, channel-cli.ts).
- Delete A1 to A6 (keep `Runner`/`packageRoot` in core), `minions runtime`, `minions tools`, `init --runtime`, and the
  `docker.*`/`image`/`container`/`restart` doctor checks with A2 and A3.
- Tests: delete test/docker/runtime, restart-required, restart-required-edge, tools, linux-host, gpus, doctor-tmp, the
  runtime-set cases, the compose-generation block of units.test.ts. Add a test for the refusal (a `project.json`
  without `runtime` refuses `start` and `upgrade` with `INCOMPATIBLE_RUNTIME`; `status --all` lists it; `uninstall`
  works).
- Estimate: about -1,400 lines. Expected `help --all` diff: `runtime` and `tools` gone, `init` without `--runtime`.

**F-2. Host-only upgrade, doctor, start, down, import/export.** Depends on: F-1.
- Delete A1 (docker.ts), which F-1 kept (see Removals: its remaining users are F-2 files).
- B2 (`upgrade.ts`: drop `image`, `recreate`, `import`, compose paths, `UpgradeResult.image`), the rest of B1,
  B3, B6, B9, B13 and B15. `restartRequired` leaves `status`. The `upgrade --from-container` help is reworded (H6).
- Tests: **port** upgrade.test.ts's drain, interrupt, pause-marker and plugin-regeneration cases to the host target
  (`HostUpgradeTarget` fakes as in upgrade-host.test.ts), then delete the compose fakes. Shrink state-transfer, pull,
  publisher and status-all to their host cases. dev-self-update(-unit) keep their host cases, and the Docker branch of
  `scripts/dev/self-update.mjs` goes here with its tests.
- Estimate: about -550 lines in `src/` (the upgrade test port is test-only). Expected `help --all` diff: descriptions
  only.

**F-3. Settings keys, classes and the secrets modes.** Depends on: F-1 (F-2 not needed). Coordinate with package 2:
it changes `stripLegacyKeys`.
- Delete the `container` section from the schema (`npm run build` regenerates `schema/config.schema.json`), the
  setting rows, `syncContainerLimits` and the `network none` checks (B4, B5, B10, B14). Read old configs tolerantly:
  a `container` object in any layer (the shared `.minions/config.json` in a repository too) is dropped with one warning
  (the existing legacy-key mechanism, or a single `delete raw.container` if package 2 removed that mechanism).
  `project.json` drops `imageTag`/`container` on read (H2).
- H4: remove `recreate` and `container-recreate`, move `git.identity` to `restart`, and run the identity step of
  `workspace setup` in the host `settings restart`.
- B11, A7 (secrets-access owner-only modes), B12, B16 and B17.
- Tests: delete settings-container, the group-mode suites of secrets-access(-qa). setting-classes must still walk the
  whole schema. Add: an old `.minions/config.json` with `container.cpus` still loads (with the warning), and
  `settings set git.identity` reports `restart`.
- Estimate: about -350 lines, 9 keys (124 or 112 -> 9 fewer, depending on package 2). Expected `help --all` diff:
  none (settings are data); command 6 gives 9 keys fewer.

**F-4. Docs, templates, `docker/`, `install.sh`, scripts.** Depends on: F-1 to F-3 (it describes their result).
- Delete `docker/`, `scripts/e2e.sh`, the `e2e` npm script, `docker` from `files` and `FINGERPRINT_DIRS`, and
  `test/docker/**` from `test/tiers.ts`. In `install.sh`, drop the Docker checks; on Linux, stop with "macOS only for
  now" and a link to compatibility.md.
- Templates: coordinator.md lines 3 and 15 and the generate.ts strings (`/workspace/repo` -> the host workspace path
  the prompt already receives).
- Docs: cli.md rows (section D), guide.md (install, Security model with the [trade-offs](#trade-offs-for-the-owner) in
  owner words, "Running without Docker" becomes "The runtime"), compatibility.md (image pins and Linux preview
  removed, host status kept), troubleshooting.md, spec.md, README.md. A "Removed designs" pointer in autonomy.md for
  the container parts of host-runtime.md and agent-runtimes.md.
- `CLAUDE.md` (lines 13, 21, 32) is a **sensitive path**: change it only with the owner's approval, as its own commit.
- Tests: plugin/template snapshot tests follow the text. No `src/` lines (about -10 in generate.ts).
- Estimate: about 2,000 lines outside `src/` (mostly `minions-sandbox.c`), about -500 doc lines.

Each package touches fewer than 25 source files and deletes more than it writes. The largest, F-1, is mostly deletion
of whole files plus one guard, which fits one engineer attempt. If F-2's test port turns out larger than expected,
split it into "F-2a upgrade.ts and its tests" and "F-2b doctor, transfer and the rest".

## Removals

### F-1 (task-144.7)

Measured on the branch against base `47f01b52`.

| Item | Status | Lines |
|---|---|---|
| H2/H3: `runtimeOf` 'host' only for an explicit `"host"`; `requireHostProject`/`loadHostProject` in host/project.ts with the migration hint; `init` writes `"runtime": "host"` and refuses to rerun on a Docker project | done | +~40 |
| Guard at start, upgrade, down, import, export, pull, status (delegation), settings, auth, channel, mode, the publisher's runtime handle; doctor `runtime` fail; `status --all` row `docker (migrate)` | done | |
| A2 restart-required.ts, A3 linux-host.ts, A4 tools.ts, A5 runtime-cli.ts, A6 runtime-kind.ts | deleted | -722 |
| `minions runtime`, `minions tools`, `init --runtime` (also `setup --runtime`, which forwarded it) | deleted | |
| doctor `docker.*`, `image`, `container`, `restart` checks, the container exec checks and `container.tmp` | deleted | |
| doctor permission-mode reporting (`probePermission`) and doctor-permission-mode.test.ts | **deleted (deviation)**: B3 keeps the test, but only the container branch read the probe's permission field; the host `claude.capabilities` check never did, so the test had no host case to keep | -81 |
| `test/docker/**` entry in test/tiers.ts | deleted (F-4 item, moved forward): test/docker/runtime.test.ts was the only file, and tiers.test.ts fails on an entry with no files | -1 |
| Unit tests that assumed `init` writes Docker (setup, setup-edge, setup-harness, settings-cli) | expectations moved to the host runtime; the setup container step and wizard notes stay (B5, F-2) | |
| Refusal tests: test/host/docker-refusal.test.ts (start, upgrade, down, import, export, pull, status, settings, auth, channel, mode through the CLI; doctor `runtime` fail; uninstall prints the volume names) and status-all.test.ts (`docker (migrate)`) | added | +~130 |
| A1 docker.ts | **not deleted (deviation)**: upgrade.ts (F-2), transfer.ts, install.ts `composeYaml`, uninstall.ts, settings-cli.ts and autostart.ts still use `Compose` and the image functions. Deleting it needs F-2's upgrade rewrite and test port. `parseErrorEnvelope` moved to core/output.ts. | 386 kept |

Baseline (smaller-minions.md), measured at the head of the branch against a build of `47f01b52`:
- Command 1: 41,432 -> 40,254 non-test lines under `src/` (154 -> 149 files).
- Command 3 (`help --all` and `help --all --json` diff against the base build): exactly `runtime` and `tools` gone from
  the command list; per-command help additionally shows `init` and `setup` without `--runtime`. No other change.
- Command 5: 0 aliases (unchanged).
- Command 6: settings keys unchanged against the base (the `container` keys go in F-3).
- Command 8: unit tier 152 files passed; 2,444 tests passed, 3 skipped (`npm run test:unit`).

### F-2 (task-144.8)

Measured on the branch against base `03b00664` (the merge base; two engineer attempts on one branch).

| Item | Status | Lines |
|---|---|---|
| B2 upgrade.ts: `image`, `recreate` and `import` steps, the compose status/exec paths, the container-down marker check (`deferred`), `aptPackages`, the fingerprint/previous image, `UpgradeResult.image` (`upgrade --json`), the `imageTag`/`compose`/`runner`/`root`/`importRepo` options; `host` is required | done | -89 net |
| upgrade.test.ts: drain, `--now`, timeout, status retries, interrupts (SIGINT/SIGTERM), pause marker and ownership, drain request and plugin regeneration cases ported to a `HostUpgradeTarget` fake; the compose fakes and the Docker-only cases (image rebuild, failed build, container not running/unknown, ownership after a recreate, no `compose down -v`) deleted. upgrade-all, upgrade-host and upgrade-source follow (`shim` in place of `recreate`) | done | -126 net (test) |
| B6 transfer.ts: `composeTarget` and the `compose` option; `target` is required. state-transfer's compose/Runner case deleted; units.test.ts's export refusal ported to a host target | done | |
| H6: `upgrade --from-container` help: "first export the agents' branches from the runtime workspace and fast-forward …" | done | |
| Descriptions: `doctor`, `start`, `upgrade`, `down` no longer name the container; `work`, `hook`, `coordinator run/sync/restart/handoff/supervise`, `work integrate` say "(runtime only)" | done | |
| B15 `status.restartRequired` | already gone with F-1 (A2); `status.channel.restartRequired` (configured channel differs from the running coordinator's) is not a Docker fact and stays. runtime/commands.ts: the remaining container texts (`workspace` description, `telegram` and `status` delegation comments, the live-run hint) | done | |
| B3 doctor: the `runtime` parameter of `hostAuthChecks`, `telegramCredentialCheck` and `telegramReadiness` (Docker default), the `network-none` readiness case, the image hints (`telegram.access`, `backlog.cli`) | done | |
| H8: `HOST_RUNTIME_WARNING` (the per-start warning on stderr and the block in `init`), `HOST_CONFIRM_WORD`, the doctor `runtime` warn check. `HOST_RUNTIME_SHORT` is reworded (no "Use Docker") and stays as the one `init` warning that states what agents can reach | done | |
| B9 uninstall: `compose down` (with `-v` for `--delete-data`), `DOCKER_UNAVAILABLE`, the `container` field of `uninstall --json` and its "Container:" line; a Docker project still gets its volume names printed (H3). `--delete-data` help names the host data | done | |
| B13 publisher (`preparePublish`'s runtime check), status-all (the "container is not running" row text), control-overlay (comment). publisher-cli has no Docker branch (only `type Runner`) | done | |
| commands.ts: the dead `apply`/`needsRestart` branches of `auth telegram`/`codex` (`appliedToRunningContainer` stays in `--json`, always false) | done | |
| `scripts/dev/self-update.mjs`: compose exec, the previous-image tag (`prevImageTag`, `tagPrevious`, `prevPin`), the image health check, the image re-tag in the rollback, `apply.previousImage`; a project whose runtime is not `host` is a start refusal. dev-self-update-unit runs against the host shim fake (image-only cases deleted: missing `-prev`, container on another image, `-prev` pin, image rebuilt without a CLI backup, `-prev` gone); dev-self-update (integration) runs against a fake shim | done | 1,050 -> 944 (script) |
| A1 docker.ts | **not deleted (deviation)**: install.ts (`composeYaml`, `resolveGpus`) and settings-cli.ts (`Compose`) are F-3 files (B4, B10); autostart.ts (in no inventory row) still uses `Compose`; the other 15 importers use only `type Runner`/`packageRoot`, which move to core when it goes. Delete it with F-3 | 386 kept |

Baseline (smaller-minions.md), measured at the head of the branch against a build of base `03b00664`:
- Command 1: 40,318 -> 40,175 non-test lines under `src/` (150 files, unchanged). The estimate (-550) assumed A1
  (386 lines) and the F-3 settings rows go here; see the A1 row.
- Command 3: `help --all --json` is unchanged (same command lists). `help --all` and per-command help differ in
  descriptions only: `start`, `upgrade`, `down`, `uninstall`, `doctor`, `work`, `hook`, `workspace`, the
  `upgrade --from-container` option (H6) and the `uninstall --delete-data` option. No command or option added or
  removed.
- Command 5: 0 aliases (unchanged). Command 6: unchanged (no schema change).
- Command 8: unit tier 153 files passed; 2,439 tests passed, 3 skipped (`npm run test:unit`).

### F-3 (task-144.9)

Measured on the branch against base `1e0ad9a0`.

| Item | Status | Lines |
|---|---|---|
| B14: the `container` section of the schema (9 keys), its mode defaults, `APT_PACKAGE`/`AptPackagesSchema`, the `network none` check of `listUnavailable` | deleted | |
| Old configs: `container` is one `REMOVED_KEYS` entry (replacing package 2's three `container.*` keys); a layer that holds it (the shared `.minions/config.json` too) loads, with one warning per process on stderr (`CONTAINER_SECTION_WARNING`) | done | |
| H2: `project.json` drops `imageTag` and `container` on read (`ProjectJsonSchema` preprocess) and never writes them; `runtime/project.json` loses `imageTag` | done | |
| H4: the `recreate` class and `container-recreate` appliesOn; `git.identity` is `restart` (`control set` reports `coordinator-restart`); `settings restart` (and the restart `settings set` offers) runs `minions workspace setup` through the shim before `coordinator restart --recover`, and stops on a failed setup. `settings --json` loses `needsUpgrade`, `takesEffect: upgrade` and `UPGRADE_LATER` | done | |
| B4 install.ts: compose.yaml in the plan, `syncContainerLimits`/`CONTAINER_LIMIT_KEYS`, the Docker plan and next-step lines, the Dockerfile note; `init --json` loses `docker` and `plan.container` | done | |
| B5 setup/wizard: the `container.network none` Telegram skip and the CPU/memory notes. The setup step id `container` and its Docker wording stay (JSON surface; F-4 rewords) | partly | |
| B10 settings rows (the `Container` group), `UPGRADE_LATER`, the compose running check of settings-cli | deleted | |
| B12 discovery: `dockerProbe`, `DockerStatus`, `composeMajor`, `dockerfile`; `runInit`/`runSetup` lose `dockerProbe` | deleted | |
| B16: `network-none` in channel resolution, `ChannelFacts.network`, the network in `launchFingerprint` (a running coordinator reports one restart-required channel change after the upgrade) | deleted | |
| A7 secrets-access.ts: group mode, rootless detection, passwd/group parsing; left: `SECRET_DIR_MODE`/`SECRET_FILE_MODE` and `prepareSecretsDir` (narrows an old 0750/0640 back) | done | 183 -> 22 |
| A1 docker.ts (F-1/F-2 deviation): deleted; `Runner` moved to core/exec.ts, `packageRoot` to core/paths.ts; autostart loses its Docker wait (a Docker project's `start` refuses with the migration steps) | deleted | -386 |
| B11 (auth plan): compose.yaml and the container recreate note left the `auth set` plan; `containerSettings` (the container `API_KEY_HELPER`), `containerEnv` and the loopback rewrite (`rewriteLoopback()`) are gone, the plan and `auth show` print `env:` (the masked `claudeAuth.env`) instead of `container env:`, and `AuthSummary.containerEnv` leaves `--json`. `auth set --no-rewrite-loopback` stays accepted and is ignored (no help change; F-4 drops it from the help); a stored `rewriteLoopback` still parses and is ignored. credentials.ts: `upClearingSecretsOnFailure` (compose up) and the `containerRunning` parameter of `clearStaleSecrets` | done | -25 |
| Rest of B16: `COORDINATOR_TOOLS_GUIDANCE` and `ENGINEER_TOOLS_GUIDANCE` (`/opt/tools`) in plugin/generate.ts; the container `API_KEY_HELPER` in runtime/coordinator.ts (the apiKeyHelper is always `cat <runtime apiKeyFile>`) | done | -5 |
| B17: `TOOLS_DIR`/`TOOLS_ENV`/`TOOLS_PATH`/`CONTAINER_PATH`/`withToolsPath` (core/paths.ts) and their use in the verify env (runtime/integrator.ts; sessions.ts keeps the toolchain variable names as a literal list); the `container` runtime mode (core/cli-helpers.ts: `MINIONS_RUNTIME=container` is now the host CLI, `requireMode('container')` is gone); `inMinionsContainer` and the filesystem-detected container branch of `approvalPublicKeyPath`/`missingApprovalKeyReason`/`runtimePaths` (runtime/paths.ts), and the container refusals of `work approve` (approvals.ts) and the publisher. **Kept**: the fail-closed approval-key rule: with `MINIONS_CONFIG` unset the key path is the literal `/opt/minions/config/approval-public-key.pem`, which never exists on the host (tested). **Kept (deviation)**: `composeProjectName`/`volumeNames`, because H3 prints a Docker project's volume names in the migration hint and in `uninstall` (docker-refusal.test.ts). Tests that ran the runtime with `MINIONS_RUNTIME=container` run it with `host` | done | -51 |
| Tests: settings-container, gpus, secrets-access-qa and pin-secrets-access deleted; secrets-access reduced to the owner-only cases; the compose, relay (`spawnRelay`), image fingerprint and Docker-wait cases deleted with docker.ts; container-removal.test.ts added (old shared config with `container.cpus` loads with one warning, project.json read, git.identity class, `settings restart` runs workspace setup) | done | |

Baseline (smaller-minions.md), measured at the head of the branch against a build of base `1e0ad9a0`:
- Command 1: 40,641 -> 39,832 non-test lines under `src/` (151 -> 150 files).
- Command 3: `help --all` and `help --all --json` identical to the base build.
- Command 6: 113 -> **104** settings keys (9 fewer), 26 -> 25 sections.
- Command 8: unit tier 157 files passed; 2,411 tests passed, 1 skipped (`npm run test:unit`).

### F-4 (task-144.10)

Measured on the branch against base `b88b8a86`.

| Item | Status | Lines |
|---|---|---|
| `docker/` (Dockerfile, .dockerignore, `minions-sandbox.c`), `scripts/e2e.sh`, the `e2e` npm script, `docker` in `files` and `FINGERPRINT_DIRS` | deleted | -2,152 with install.sh |
| `test/docker/**` in test/tiers.ts | already gone with F-1; the `MINIONS_DOCKER_TESTS` exclude in vitest.config.ts goes too (the env keep-list stays) | |
| install.sh: the Docker checks; Linux (and any non-macOS host) stops with "minions runs on macOS only for now" and a link to compatibility.md (test: cli-surface.test.ts) | done | |
| scripts/verify-git-install.sh: no `docker/Dockerfile` asset; test/e2e-scripts.test.ts guards only e2e-host.sh | done | |
| templates/plugin/coordinator.md lines 3, 15, 18 (the container, `/workspace/repo`, `/state`, `container-recreate`) and generate.ts (`/workspace/repo`, "container clone"): "the runtime workspace (your working directory)"; the plugin snapshot follows | done | |
| `auth set --no-rewrite-loopback` (accepted and ignored since F-3) removed with its help line; `--env`/`--base-url` help say "runtime" | done | src -1 net |
| Tests that read the deleted files: sandbox-rules (the C-source key contract, the Dockerfile build), sandbox-probe (the Codex image pin), install (runtime assets), host-hardening-29 (the `docker/` scan) | removed or follow the deletion | |
| Docs: cli.md rows (`start`, `status`, `settings`, `upgrade`, `down`, `init`, `doctor`, `import`, `work`, `work probe`, `backlog`, `hook`, `coordinator live-run/supervise`, `workspace`; `runtime` and `tools reset` rows gone), guide.md (install, requirements, Security model with the trade-offs in owner words, "Running without Docker" is now "The runtime", authorization, upgrades), compatibility.md (image pins and Linux preview removed), troubleshooting.md ("Docker is not running" is now "The runtime does not start"), spec.md (runtime note, 3A and the boundary scenarios restated), README.md | done | -167 net (docs and README) |
| autonomy.md "Removed designs": the container parts of host-runtime.md and agent-runtimes.md (each has a pointer at the top) | done | |
| CLAUDE.md lines 13, 21, 32 | no F-4 change left: `main` removed the whole section with the dev self-update script (task-211) before F-4 landed | |

Baseline (smaller-minions.md), measured at the head of the branch against a build of base `b88b8a86`:
- Command 1: 39,832 -> 39,831 non-test lines under `src/` (150 files, unchanged).
- Command 3: `help --all` and `help --all --json` identical to the base build. Per-command help: `auth set` loses
  `--no-rewrite-loopback`, and `--env`/`--base-url` say "runtime" instead of "container".
- Command 5: 0 aliases (unchanged). Command 6: 104 settings keys, 25 sections (unchanged).
- Command 8: unit tier 157 files passed; 2,411 tests passed, 1 skipped (`npm run test:unit`).

Final numbers, measured again after merging `main` at `c80577c0` into the branch:
- Command 1: 41,702 (`main`) -> **41,701** non-test lines under `src/` (160 files).
- Command 5: 0 aliases. Command 6: **110** settings keys, 26 sections.
- Command 8: unit tier 166 files passed; 2,494 tests passed, 1 skipped (`npm run test:unit`).
