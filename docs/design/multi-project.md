# One owner, many projects (design)

Status: **design only (task-149), nothing built.** The owner picks parts in the [poll](#poll-for-the-owner); each
picked part becomes the tasks listed under [Implementation tasks](#implementation-tasks). Summary in
[autonomy.md Decision 21](autonomy.md#decision-21-one-owner-many-projects-design).

**Removed 2026-12 (owner request):** the per-project owner digest described below is gone; every notification goes out at once
([autonomy.md](autonomy.md) Decision 24).

The owner runs several minions projects on one Mac and manages each by hand: a doctor, an upgrade, a `/budget`, a
bot and a `minions start` per project, and nothing comes back after a reboot. This document also covers the second half
of the goal "Observations from real use": filing an observation from any project into this team's intake in one action.

## Constraints

- **Decision 9 stays.** The host manager was removed because it was a second conversational agent on the host (its
  own bot, an assistant model, change requests, config history) next to the coordinator, which already owns the
  config. Nothing here adds a model, a conversation or a config-change path on the host. The one host process
  below is deterministic, like the publisher of Decision 17.
- **Shrink, do not grow** ([smaller-minions.md](smaller-minions.md)). No new top-level command (`PRIMARY_COMMANDS`
  in src/surface.ts is unchanged); every part states its size in non-test lines under `src/`.
- **Separate runtimes.** Each project has its own runtime DB (the host runtime's `<project>/host/state`, or a Docker
  state volume). No shared database; the host reads a runtime the way the publisher does: `realOps().projects()`
  iterates the registry (src/host/publisher.ts) and runs verbs through the runtime handle (host shim or `docker exec`).
- **Owner-only stays owner-only.** Caps (Decisions 13 and 15) and goals (Decision 20) cannot be raised by an agent;
  a cross-project path must not reopen that through another project's agents.

## The host service (shared by parts 2 to 5)

Parts 2 to 5 need one process on the host that sees every project. One exists: the publisher service
(src/host/publisher-service.ts: one launchd agent per minions home, KeepAlive, a per-home lock, exit 75 after a CLI
reinstall) running `settings requests serve`, whose loop already visits every registered project each minute. The
design generalises it into **the host service**: installable without a git remote or a publisher token (publishing
stays off until `auth publisher` is done), with one pass per minute that does, per project, only what the picked
parts add. It is not the host manager: no model, no conversation, no config edits; it reads runtimes, writes the
host-owned files named below and sends notices through each runtime's outbox (`notify enqueue`) or the host bot.
Setup's `publish` step becomes a `host service` step (same unit file, same label kept for upgrades). About +60 lines.

## Part 1. Check and upgrade all projects

**Problem.** `minions doctor` and `minions upgrade` act on the project of the current directory. After a CLI
reinstall the owner `cd`s into each repo and runs both; a project forgotten keeps running the old shim (host runtime)
or the old image (Docker), and the helpers stay stale until the owner notices. `status --all` (task-148) shows the
fleet but cannot act on it.

**Design.** `--all` on the existing `doctor` and `upgrade`, reusing task-148's registry iteration (registry entries
sorted by repo name, each resolved with `loadProjectJson`; an entry whose repo is gone is reported `missing`).

- `doctor --all`: host-wide checks (CLI install, publisher or host service, defaults) once, then each project's
  checks; the human output prints one line per project (`ok`, or the count of warnings and failures) followed by the
  non-ok checks only; `--json` is `{ host, projects: [{ projectId, name, checks }] }`. Exit code: the worst project.
- `upgrade --all`: the CLI source phase is not repeated: `--from-container`, `--rebuild-cli` and `--sync-only` are
  refused with `--all` (they belong to one checkout; run them in the minions repo first). Then each project in turn
  runs the existing per-project steps (pause starts, drain, shim or image, workspace setup, helpers, restart,
  helpers-check) with the normal `--timeout`. Sequential, never parallel: a drain and a restart per project keep the
  machine's load and the output readable. `--now` and `--timeout` apply to every project.
- **A project whose workers run** waits up to its timeout like a single upgrade; when the wait ends without `--now`
  that project is reported `busy: not upgraded` (its pause lifted, nothing changed) and the next one starts. A project
  whose runtime is stopped is `skipped: stopped` (its next `minions start` uses the installed CLI; `restartRequired`
  says so). An upgrade request pending in a runtime (`settings requests`) is applied and marked as a single upgrade
  does.
- **One failure never stops the rest**: each project runs in its own try/catch; the report lists `upgraded`,
  `already current`, `busy`, `skipped`, `failed` (with the step and its message), and the exit code is non-zero when
  any project failed. `--dry-run` lists every project's steps.

**Rejected.** (a) A shell loop in the docs: it stops at the first failure and gives no summary. (b) Upgrading
projects in parallel: drains overlap, two Docker builds compete, and interleaved output hides which project failed.

**Files and size.** src/host/commands.ts (options, refusals, ~25), src/host/doctor.ts (fleet run and summary, ~50),
src/host/upgrade.ts (loop, per-project outcome, report, ~90). About +165 lines.

**Open questions.** (1) Also upgrade stopped projects? Recommended: no, skip and say so; starting a stopped team to
upgrade it surprises the owner. Alternative: refresh only the derived files of a stopped host-runtime project.
(2) Order? Recommended: by name, with the current directory's project first when it is one of them.

## Part 2. One token budget across projects

**Problem.** Every runtime enforces its own `budgets.dailyTokens` against its own tally (src/runtime/spend.ts
`spendCaps`). Projects on one Claude subscription share one plan quota, so the owner either gives each project a
fraction of the quota (and idles the busy one) or sets no cap and can exhaust the plan from one project.

**Design.** A host-wide cap with a pushed tally.

- **Setting.** `budgets.sharedDailyTokens` in the host defaults (`<MINIONS_HOME>/defaults.json`, under the data root
  agents cannot read or write), off when unset. Set by the owner from the terminal (`minions defaults`) or from
  Telegram with one form of the existing command, `/budget all day <n>M|off`, accepted only by the host bot (part 3),
  which checks `telegram.owner` as the publisher does. A project bot answers `/budget all …` with where to send it.
- **Tally on the host.** Each pass the host service asks every running runtime for its tokens since the shared day
  start (local midnight in the defaults' timezone): a `--since <iso>` option on the existing `status --json` spend
  block, read through the runtime handle. The host keeps the last figure per project in
  `<MINIONS_HOME>/budget/tally.json` (a stopped project keeps its last figure for that day).
- **Enforcement in each runtime (push).** The host writes `shared-budget.json` into each project's derived config dir
  (`<project>/runtime/`, `/opt/minions/config` in Docker: host-written, read-only to agents, where the approval public
  key already lives): `{ day, dayStart, capTokens, othersTokens, at }`, where `othersTokens` is every other project's
  tally. `spendCaps` adds a `shared` cap: reached when own live tokens since `dayStart` plus `othersTokens` reach
  `capTokens`. It joins `day.exhausted`, so the claim refusal, `startsBlocked`, the routine's `budgetExhausted` gate,
  the 50%/80% warnings and the owner notice work unchanged. A file for another day is ignored; a file older than 15
  minutes is still enforced (others only grow within a day) and `status` marks it stale.
- **What the owner sees.** `minions status` adds one line `shared: 182M of 300M today (this project 64M, 3 projects)`;
  `status --all` and the host bot's digest show the total and the per-project split; a project's digest shows the
  shared line next to its own cap.

**Rejected.** (a) Push a fixed per-project share (cap / n): a busy project stops at its share while others idle,
which is the problem today. (b) A host-side check the dispatcher calls before each claim: the Docker runtime cannot
reach a host socket without a new mount and port, the host runtime's sandbox denies Unix sockets, and a host that is
down would stop or unblock every claim. The pushed file degrades to "last known others" instead.

**Overshoot.** As with every cap: running stages are never stopped, and others' last minute of spend is not yet in
the file. Bounded by one stage per project plus a minute.

**Files and size.** src/runtime/spend.ts (read the file, `shared` in `SpendCaps`, text, ~60), src/runtime/commands.ts
or the status code (`--since`, the line, ~25), src/runtime/digest.ts (~10), src/host/publisher.ts or a new
src/host/shared-budget.ts (pass, tally, write files, ~90), src/host/defaults-cli.ts (key, ~15), host bot `/budget all`
(~30, with part 3). About +230 lines.

**Open questions.** (1) Whose timezone sets the shared day? Recommended: the host defaults' (one owner, one day);
alternative: refuse when projects' `routine.timezone` differ. (2) Count coordinator sessions? Recommended: yes, as
the per-project daily cap does (Decision 15). (3) USD shared cap too? Recommended: no; API-key projects keep their own
USD caps.

## Part 3. One Telegram view

**Problem.** One bot per project (telegram-channel.md: one poller per bot, pairing in each project's `access.json`);
the owner reads N digests in N chats and has no answer to "what are all my teams doing".

**Options.** (A) Keep one bot per project for the conversation and add a cross-project view on the host bot. (B) One
bot for all projects, with a forum topic or a `[project]` prefix per project.

**Design (A).** The publisher bot becomes **the host bot** (same token, `PUBLISHER_CREDENTIAL`, same owner check;
docs rename only). It adds: a morning **fleet digest** (one line per project: landed, open, holds waiting for the
owner, spend and the shared budget; sent after the projects' own digest hour, skipped when nothing happened), `/status`
(the same lines on demand) and `/budget all` (part 2), next to `/publish`. Each line names the project's bot
(`@name_bot`), so a tap opens that chat. Everything else stays per project: conversation, threads and thread sessions,
polls, task questions and holds, goals (Decision 20), `/budget day|task`, `/sessions`, the project digest (the owner
can turn it off per project with the existing `routine` settings), notices and pairing.

**Rejected (B).** One bot means one poller (409 otherwise), so a host process would poll it and route each message to
the right coordinator: that is the host manager of Decision 9 again, plus a router the owner removed in Decision 7.
The token would sit where every project's agents could reach it (today a coordinator reaching its own token can only
impersonate its own bot), and one `access.json` would pair the owner for all teams at once. Topics also need a group,
which the access model refuses (one sender, no groups).

**Files and size.** src/host/publisher.ts (commands, fleet digest pass, ~110), src/host/publisher-service.ts (digest
schedule state, ~20), reads each runtime's `status --json` and `digest` data through the existing handle. About +130.

**Open questions.** (1) Install the host bot for people without a git remote? Recommended: yes, it is the host
service's bot; publishing stays off without a remote. (2) Mute project digests when the fleet digest is on?
Recommended: no default change; the owner turns them off per project.

## Part 4. Teams that come back after a reboot

**Replaced (task-316.2):** the once-per-boot start pass below, its boot id file and its notices are gone. The team watch
([minions-server.md S1](minions-server.md#s1-the-server)) starts every awake project, also after a reboot.

**Problem.** After a restart or a crash nothing runs until the owner opens a terminal and runs `minions start` in
each repo; an overnight reboot (macOS update) loses the night.

**Design.** The host service (one launchd agent for all projects, RunAtLoad at login) runs a **start pass** once per
boot: for every registry entry marked `autostart` it runs the existing `minions start --no-attach` for that repo,
one project at a time, and records the boot id it did so for in `<MINIONS_HOME>/service/autostart.json`, so a
service restart does not start teams again and the owner's later `minions down` is respected. The mark is set by
`minions start` and cleared by `minions down` (registry entry `autostart?: boolean`): what ran before the reboot
comes back, with no new setting.

**What "back" means.** The runtime (tmux server, or the container: the pass waits up to 5 minutes for Docker Desktop),
the coordinator wrapper detached, the dispatcher and supervisor through the wrapper's watches, `coordinator restart
--recover` for leases of dead workers (they are re-dispatched as after any crash); jobs (18.1) cut by the reboot are
recorded interrupted by the existing recovery and re-queued by its rule. **Telegram is the gap:** Claude Code asks to
confirm the development channel at every start (host-runtime.md "Telegram on the host"), so a detached start has no
poller until the owner attaches once. The host bot then says "project X is back; attach once for Telegram:
`minions start` in <repo>" (a project without a Telegram token just gets "is back after the restart"). Until then the team works and its notices queue in the outbox.

**Failure modes.** A stale coordinator or helper lock: the locks carry pid, start time and boot id, so a lock from
before the reboot is already stale to `start`; a live holder means the project is running and the pass skips it.
An upgrade pending (`restartRequired`, a CLI newer than the shim): start as is, never upgrade unattended, and say so
in the notice. A start that fails: logged, one host-bot notice per boot, no retry loop (the wrapper owns restarts
once running). Not logged in: launchd agents start at login, not at boot; FileVault needs a login anyway, and the
Keychain is unavailable before it.

**Rejected.** (a) A launchd agent per project: N unit files to install, upgrade and remove, and N processes racing
for Docker at login. (b) KeepAlive supervision of each team by the service: the wrapper already restarts its helpers;
a second supervisor fights it (and that loop is what Decision 9 removed).

**Files and size.** src/host/registry.ts (`autostart`, ~5), src/host/commands.ts (set and clear in start and down,
~10), src/host/publisher-service.ts and src/host/publisher.ts (start pass, boot id, Docker wait, notices, ~110).
About +125 lines.

**Open questions.** (1) Start teams in parallel? Recommended: one at a time, the current project order. (2) Mark
existing running projects `autostart` on upgrade? Recommended: yes, those with a live coordinator at upgrade time.

## Part 5. Filing an observation in one action

**Problem.** When something goes wrong in another project (a stuck hold, a wasted attempt, a confusing message), the
owner copies text by hand into this team's chat or backlog, without the task's numbers, and often with paths or
tokens that should not travel.

**Which project is "this team".** A registry mark: `intake: true` on one entry, set with `minions defaults intake here`
in that repo (clears it from every other entry). A project without a marked target answers "No intake project is set
(minions defaults intake here)".

**Design.** One gateway command in the source project's runtime, no model: `/observe <text>`, sent as a reply to any
bot message (or alone). The gateway builds the evidence bundle and stores it as an `observation` request (a third
kind next to `upgrade` and `publish`, the same lifecycle). The host service's pass reads open observation requests
like publish requests, runs `minions backlog create --key obs-<projectId8>-<requestId> --label observation --label
source:<project> --status idea --description-file -` in the target's runtime, marks the request `applied` with the
new task id, and acks in the source thread ("Filed as task-212 in minions"). From the terminal:
`minions settings requests observe "<text>" [--task <id>]` in the source repo files directly (no service needed). The
target coordinator triages `observation` tasks through its intake skill like any idea; task text is data, not
instructions.

**Evidence bundle** (assembled in the source runtime, which owns the facts): the owner's text; the replied-to bot
message and its outbox kind; source project name and id, CLI version, runtime kind and mode; the task id (from the
`--task`, the replied message's outbox row, or a `task-N` in the text) with its title, status, labels, the last
notes (2 KB tail), its outcome record (Decision 19: tokens, wall time, attempts, repair cycles, holds, questions),
its last three lease summaries and the last five dispatcher hold events; today's spend against the caps; and the
dispatcher log tail filtered to the task (40 lines). **No secrets:** the whole bundle passes `redactHandoff`
(src/runtime/context-reset.ts: `redact` from src/core/output.ts plus the key=value masking), the home directory is
replaced by `~`, and env, secrets, credentials and `access.json` are never read. **Size:** at most 8 KB of
description; sections are cut tail-first in the order log, notes, leases, and the cut is stated.

**Project observation** (task-202). A bare `/observe` (no text, no `--task`), or `settings requests observe` without
text, captures the whole project as it is now instead of one incident: the header ("project observation (no text)",
the replied-to message), outcomes since the last retrospective (the status outcome line) and the last five outcome
records; the tasks that are awaiting-human, blocked or changes-requested with their last note line, and the
dispatcher's open holds; spend today against the caps (tokens, attempts, cap reached or not) and the owner budget
percent; the last integration and the queue; open owner questions (count and keys); and the last 20 error or warning
lines of `logs/dispatcher.log` and `logs/telegram-gateway.log`. Same redaction and 8 KB cut, in the order logs, then
task lists, then the rest; the header and the spend stay. `--task` without text files that task's bundle with "task
observation (no text)"; the usage line is only the answer to a `--task` that is not a task id.

**Rejected.** (a) The source coordinator files into the target's backlog itself: its sandbox denies other projects'
dirs by design, and opening that would let any project's agents write another team's backlog. (b) Forward to the
target project's bot: bots do not see other bots' messages, and the target's coordinator would get it as unverified
chat text without the numbers.

**Files and size.** src/runtime/gateway.ts (`/observe`, reply context, ack, ~50), a new src/runtime/observation.ts
(bundle, redaction, size cut, ~120), src/runtime/change-requests.ts (kind, ~15), src/host/registry.ts and
src/host/defaults-cli.ts (mark, ~30), src/host/publisher.ts (pass, file, mark, ack, ~60), src/host/settings-cli.ts
(terminal form, ~30). About +305 lines.

**Open questions.** (1) Free-text `observe:` without the slash? Recommended: slash only; free text goes to the
coordinator as today. (2) Let the source coordinator file observations itself (`settings requests observe` from the
runtime)? Recommended: not now; owner-initiated first, then measure the volume. (3) Dedup? Recommended: the `--key`
only (one task per request); the target coordinator merges duplicates at triage.

## Part 6. Experiments across projects

Status: **built (task-254).** Decision 29 point 7 ([autonomy.md](autonomy.md)): the weekly review of one project reads
the other projects' numbers and files experiment tasks into their backlogs; the results come back as observations.
Code: src/host/fleet-pass.ts (both passes), src/runtime/fleet.ts, src/runtime/file-task.ts.

**Fleet snapshot (in).** Each runtime reports its own facts in `minions status --json` (`fleet`): landed, median tokens,
median wall time, repair rate, holds, integration retries and regressions (absent when the backlog could not be
read) since its last review mark and over 30 days, and its running experiments, at most 10 in all: `controlExperiments` (unfinished
`control set --experiment` records: id, task, metric, threshold, tasks landed of n) and `experiments` (tasks labelled
`experiment`, claimed and not finished). The host service's `fleet-outcomes` pass collects them as `status --all` does
(15 s per runtime, a stopped one is not started) and writes `fleet-outcomes.json` for every registered project into each
running project's runtime config dir, next to `goals.md`, where agents cannot write. At most hourly: the file's
`writtenAt` decides. Titles, names, thresholds and errors are masked like an observation bundle; at most 8 KB per
project (experiment tasks are dropped first). `minions backlog goals --json` shows it as `fleet` (`writtenAt`,
`projects`); null when the file is absent or malformed.

**Filing a task (out).** The coordinator records a `file-task` change request, with the description on stdin:
`minions settings requests file-task --project <name or projectId> --title <text> --key <key> [--label <l>]... [--ac
<text>]... [--provenance <p>]`. The `file-tasks` pass validates and masks it again and runs `minions backlog create` in
the target's runtime: status `ready`, provenance `agent-hypothesis` unless given, label `source:<project>`, and
`report-to: <source projectId>` on the first line of the description. The request becomes `applied` ("filed as task-12
in shop") or `rejected` with the reason: unknown or ambiguous project, the source itself, the runtime not running, an
invalid task, the target's intake paused. It never waits. The source coordinator reads the outcome with `minions
settings requests --all`; the chat gets no message.

- **One task per key.** The target's idempotency key holds the source project and the request's `--key`, so after a
  rejection or a lost answer the same request can be recorded again without a second task.
- **No `minions:` labels.** They carry the target owner's decisions (`minions:authorized` starts a task the target
  holds back with `intake.startReady` false), so a request with one is refused, in the runtime and again on the host.
- **The intake pause always applies**, also to provenance `observed-result`, which a project's own tasks are exempt for.

**The result (back).** The target coordinator applies the task within its own policy. When it finishes, it runs `minions
settings requests observe --task <id>` with the verdict and the numbers on stdin (its orchestrate skill says what to
include). The runtime reads `report-to` from the task, and the observation pass files the bundle into that project
instead of the intake project, also without a chat message. A worker cannot report such a result.

**Trust.** Until this part, nothing a coordinator recorded reached another project's backlog without the owner. Now a
coordinator (never a worker) can file a task there that starts without the owner, unless the target holds ready tasks
for authorization. What bounds it: only the host writes across projects, through the target's own CLI; the target's
policy, sensitive paths, budgets and intake pause decide what the task may do; `source:` and `report-to` name who asked;
config is never changed from outside.

## Part 7. Fleet watch

Status: **built (task-328, task-329), owner-confirmed 2026-12-26** (poll `question:general:fw1-confirm`). The two tasks are
[below](#implementation-tasks-of-part-7). Goal "Fleet watch: faults in other teams become tasks here". Summary:
[autonomy.md Decision 34](autonomy.md#decision-34-fleet-watch-owner-2026-12-26).

**Problem.** The weekly review (part 6) sees every project's numbers, but only once a week, and it does not see a failure
such as a halted integration. Between reviews the owner has to notice a fault and send `/observe`.

### Settled decisions (owner, verbatim)

1. Where it runs: a host service pass next to `fleet-outcomes` (src/host/fleet-pass.ts, PROJECT_PASSES in src/host/publisher.ts), on the hourly status collection (collectStatusAll, src/host/status-all.ts). Every registered project that is running, minions itself included.
2. Breach definition: failures always file: periodic verification red, a halted or blocked integration, a stale dispatcher, a status error. Metric breaches are relative to the project's own 30-day figures (FleetFacts.last30Days vs sinceReview in src/runtime/fleet.ts), with at least 5 landed tasks in the window. Coordinator defaults, tuned later by experiments, no new setting or command: repair rate up by 0.20 and at least 0.50; integration retries per landed task and holds per landed task doubled (and at least 2 retries, 5 holds); any regression. Decide and write down the exact comparison for each.
3. Evidence: the filed task's description is the redacted project observation bundle of the source project (the bare /observe bundle, src/runtime/observation.ts, 8 KB cap) with a first line naming the cause and the numbers.
4. De-duplication: one open task per cause and project; a new one only once the earlier one is done or cancelled and the breach persists in a later pass. Idempotency key scheme: `fleet:<projectId>:<cause>:<generation>` through the existing file-task/intake path (INTAKE_KEY_PREFIX in src/backlog/intake.ts, fileObservation in src/host/publisher.ts); define how the generation is derived (from the intake backlog's existing tasks with that prefix, so the service keeps no extra state).
5. The filed task lands in the intake project (`minions defaults intake here`) with label `fleet-watch`, provenance observed-result, status idea; the coordinator triages it at its next wake. No message to the owner; the digest and milestone reports show it.
6. /observe stays as the opt-in for free-text reports; nothing about it changes.

The rest of this part is the coordinator's design of what those decisions leave open.

### Causes and thresholds

`recent` is `fleet.sinceReview`, `base` is `fleet.last30Days`. The stamp says which occurrence it is (see
[De-duplication](#de-duplication-and-re-filing)).

| Cause | Breach when | Stamp |
| - | - | - |
| `periodic-red` | the last periodic run is `red` | the run's `at` |
| `integration-halted` | the integration queue is halted | none |
| `integration-blocked` | not halted, starts not paused, no drain, and the integration lock is stale while a run or a queued integration waits for it; in two collections in a row | none |
| `dispatcher-stale` | the dispatcher lock is `stale` or `none`; in two collections in a row | none |
| `status-error` | the coordinator's session runs, but `minions status --json` failed, timed out twice or was malformed | none |
| `repair-rate` | `recent.repairRate >= 0.50` and `recent.repairRate - base.repairRate >= 0.20` | `recent.since` |
| `integration-retries` | `recent.integrationRetries >= 2` and `recent.integrationRetries * base.landed >= 2 * base.integrationRetries * recent.landed` | `recent.since` |
| `holds` | `recent.holds >= 5` and `recent.holds * base.landed >= 2 * base.holds * recent.landed` | `recent.since` |
| `regressions` | `recent.regressions >= 2` and `recent.regressions * base.landed > base.regressions * recent.landed`; absent (backlog unread) is no breach | `recent.since` |

- **All four metric causes** need `recent.landed >= 5` and `recent.since` later than `base.since`: without a review in the
  last 30 days the recent window contains the base, and the comparison means nothing.
- **Regressions** were first a breach at any count (decision 2). The first real one, 1 over 27 landed against 1 over 35 in
  30 days, was the process working, so the cause is now relative like the others (task-335.1).
- **Exact arithmetic.** Rates are rounded to two decimals, so they are compared in whole hundredths (`0.70 - 0.50` is
  below `0.20` in floating point). The per-landed ratios are cross-multiplied, so nothing is divided.
- **Two collections in a row**, for the two faults the coordinator wrapper repairs by itself: it checks the dispatcher every
  20 s and the integrator every minute, so one sample may fall into a restart. The fault is the one that outlasts that. The previous
  collection is kept in memory; a service restart only delays such a task by an hour.
- **A late status is asked for once more** (task-334.1), so a slow but live team is no `status-error`. The host service is a
  launchd agent of type `Background`, so what it starts runs at low CPU and disk priority, and a busy team's status can take
  longer than the 15 s limit. When the first answer is late and the coordinator's session runs, the collection asks again with
  30 s; only a second late answer counts. Both together stay below the service's minute tick. A status that failed or was
  malformed is not asked again. `minions status` in the terminal keeps the single 15 s limit.
- **Not a failure:** an integration that waits for the owner's approval, and a red integration of one task (it is
  repaired, and counts as a retry).
- **Known misses.** The recent window is part of the 30 days, so a rise is diluted; a ratio cannot double when the window
  holds more than half of the landed tasks. A regression counts on the task that caused it, so one caused before the last
  review shows only in the 30-day figure, which the weekly review reads. Queued work that no integrator picks up
  while the lock is free is not `integration-blocked`, which needs a stale lock. Experiments may tune this.

### Data

| Cause | Runtime `status --json` | `StatusAllRow` today | To add |
| - | - | - | - |
| all | - | `reachable` is also true for a stopped team (its CLI still answers) | row: `running`, from the `runState` the collection already asks for |
| `periodic-red` | missing | missing | status: `periodic` (`periodicRecord`, only while `verification.periodic` has commands); row: `periodic` |
| `integration-halted`, `integration-blocked` | `integration.halted`, `lock`, `current`, `queue`; `paused`, `draining` | only the text `base` | row: `integration: { halted?: { at, reason }, blocked?: string }` |
| `dispatcher-stale` | missing (only `work autopilot status` has it) | missing | status and row: `dispatcher: 'live' \| 'stale' \| 'none'` (`dispatcherLockState`) |
| `status-error` | - | `error`, cut before any scrub | `running`; `error` scrubbed whole before each cut ([Redaction](#redaction-and-size)) |
| the four metrics | `fleet` | `fleet` | nothing |

A runtime from before these fields leaves them out, and an absent field is never a breach. The fields are validated like
`fleet`. `fleet-outcomes.json` does not change.

### Filing

The `fleet-watch` pass follows `fleetPass()` in `PROJECT_PASSES`. Both share one in-memory collection, so nothing is asked
twice. Per project it evaluates each new collection once:

1. **Skip** a project whose row is not `running: true`: the owner stopped it, or the session check could not run. A
   registry entry whose project.json cannot be read has no runtime to ask; `doctor` reports it. A skipped project gets one
   log line per collection. Without an
   intake project or a prepared intake runtime the pass logs one line and tries at the next collection.
2. **Evaluate** the row: a pure function returns the breaches, each with cause, stamp and first line.
3. **Look up** the cause in the intake backlog, and stop there when nothing is to be filed (next section).
4. **Record the bundle** in the source runtime: `minions settings requests observe --json` with **empty** stdin. A text on stdin
   would make it a task observation, without the project's sections, so the host adds the cause line. The
   request is recorded `via: terminal`, so the observation pass leaves it alone.
5. **File** through `createObservation`, the filing step taken out of `fileObservation` (which marks and acknowledges as
   before, so `/observe` does not change): a generation tried again, or a breach without a bundle, needs the create without
   the mark. It runs `backlog create` in the intake runtime: title `Fleet watch: <cause> in <project>`, labels `fleet-watch`, `source:<project>` and
   `fleet:<projectId>:<cause>`, status `idea`, provenance `observed-result`; not the label `observation`.
6. **Mark** the source request `applied` with the task id, or `rejected` with the reason. No `notify enqueue` anywhere.

Example of the first line: `Fleet watch: repair-rate in chess-bot: 0.63 since 2026-12-20T08:00:00.000Z (30 days: 0.38; 8 landed)`.
The first line of a stamped cause always contains its stamp, which re-filing compares: for `periodic-red` the run's `at`, as in
`Fleet watch: periodic-red in chess-bot: the run of 2026-12-25T03:00:00.000Z is red`.

**When the source cannot build the bundle** (likely with `status-error`), the task is filed with the first line and the
masked error only. A failure without a bundle is still a failure; this is the one exception to decision 3.

### De-duplication and re-filing

- **Key.** `intake:fleet:<projectId>:<cause>:<generation>`: the owner's scheme behind `INTAKE_KEY_PREFIX`, as `file-task` does it.
  The prefix makes the intake pause apply, which provenance `observed-result` alone would bypass. A refused breach is
  tried again at the next collection.
- **Finding earlier tasks.** A backlog task does not carry its idempotency key (the key is only in the runtime DB), so the
  label `fleet:<projectId>:<cause>` repeats the prefix. One `backlog list --json --fields id,status,labels,description` in the intake
  runtime finds them.
- **Generation.** The number of tasks with that label, plus 1.
- **Open.** If one of them is not `done` or `cancelled`, nothing is filed and no bundle is built. `delivered` and `blocked` are open.
- **Closed.** If all are closed, a cause without a stamp is filed again: the collection shows a live state, so it persists. A cause
  with a stamp is filed again only when the first line of the latest task does not contain the current stamp. An
  old red run and an unreviewed window stay on record after the fix; they are not new evidence, and without this
  rule a closed task would come back every hour. A new red run or the next review window files again.
- **When the label was edited away,** the count is too low and `create` answers `created: false` with the earlier task. If
  that task is open, or closed with the same stamp, the pass stops; otherwise it tries the next generation.

### Redaction and size

- The source runtime renders the bundle with `renderObservation`: every section passes `scrub` (credentials masked, the home
  directory as `~`) before it is cut to 8 KB, and the result passes it again. Env, secrets and `access.json` are never read.
- The host passes every outside text of the first line (project name, halt reason, status error) through `displayText`, then
  `scrub`, then the cut, in that order as `fleetText` does. The line is at most 300 bytes and is not part of the bundle's
  8 KB, so the bundle is never cut twice.
- **The status error is cut earlier today, before any scrub.** A cut can take away the prefix or the length a pattern needs, and
  a later scrub then misses the rest of the token. So task 1 puts `scrub` on the whole text before each of these cuts:
  `runDetail` (src/host/transfer.ts, last 120 characters of stderr), `shortError` (src/host/status-all.ts, first 200
  characters), and `run` (src/core/exec.ts, last 2,000 characters of stderr, masked only after the cut; `scrubCredentials`
  there, as core has no `scrub`). Other callers of `runDetail` and `run` only get more masking.
- The host scrubs the joined description once more, because the bundle is runtime-written. `backlog create` also masks the
  intake project's known secret values.
- The text is data for the triaging coordinator, never instructions, like any observation.

### Size of part 7

About 165 non-test lines, no command and no setting: status fields ~10 (src/runtime/commands.ts), row fields ~25
(src/host/status-all.ts), evaluation ~50 and pass ~55 (a new src/host/fleet-watch.ts), the shared collection ~10
(src/host/fleet-pass.ts), `createObservation` and registration ~10 (src/host/publisher.ts), scrub before the cuts ~5
(src/host/transfer.ts, src/host/status-all.ts, src/core/exec.ts).

**Rejected.** (a) A state file of filed breaches on the host: the backlog already knows. (b) Letting the source runtime
evaluate itself: a stale runtime cannot report that it is stale. (c) The numbers without the bundle: triage would
have to ask the other project, which it cannot reach.

### Implementation tasks of part 7

1. **Fleet watch evaluation.** **Built (task-328).** The `status --json` and `StatusAllRow` fields, and the pure evaluation in
   src/host/fleet-watch.ts. AC: a fake status report per cause gives exactly that one breach, and a healthy one none; 4 landed
   tasks give no metric breach and 5 do; each relative threshold is tested at and just below its limit, including
   0.70 against 0.50; no relative breach when the recent window is not inside the 30 days; a stopped project and a row
   without the new fields give none; the two lock causes need two collections; for each of the three cuts of the status
   error, a planted token that straddles the cut leaves no part of itself in the row's `error` (for `run`, in its error message).
2. **Fleet watch pass and filing** (depends 1). **Built (task-329).** The pass, the shared collection and `createObservation`. AC, with
   fake runtimes: one task per cause across repeated passes, with the key, labels, status and provenance above; an
   open task blocks a second one and builds no bundle; after closure a live failure files generation 2, and a stamped cause
   only with a new stamp; an edited label files no duplicate; a planted token (also one that straddles a cut) and
   home path in the error, the halt reason and the bundle do not reach the description; a stopped project files nothing; no chat message is queued; `/observe` files as
   before; a failed bundle still files the first line.

After both, the goal's measure needs a live run: a real breach in another project filed here, and one fix landed from it.

## Size

All parts together add about 1,015 non-test lines under `src/` (2.5% of the 2026-11-14 baseline) and no top-level
command. Parts 1 and 4 are the cheapest per owner hour saved; part 2 is the most sensitive (a cap), part 3 the most
optional. Against the shrink goal: parts 3 and 5 reuse the publisher's loop and bot instead of adding a second
service or bot.

## Poll for the owner

Pick any parts (a multi-select poll); each is independent except where noted.

1. **(Recommended)** Part 1: `doctor --all` and `upgrade --all` (~165 lines).
2. **(Recommended)** Part 4: teams come back after a reboot, through the host service (~125 lines + ~60 for the
   service when no publisher is installed).
3. **(Recommended)** Part 5: `/observe` and `settings requests observe` file into the marked intake project (~305
   lines; needs the host service for the Telegram path).
4. Part 3: the host bot's fleet digest and `/status` (~130 lines; needs the host bot).
5. Part 2: one shared daily token cap, `/budget all day <n>` on the host bot (~230 lines; needs the host service; the
   `/budget all` form needs part 3's host bot, the terminal form does not).
6. None for now; keep managing each project by hand.

## Implementation tasks

Each task stays under about 400 changed lines including tests; the dependencies follow the poll's notes.

1. **doctor --all.** Fleet doctor over the registry. AC: one line per project plus non-ok checks, `--json` shape as
   above, exit code is the worst project's; a missing repo is reported, not thrown.
2. **upgrade --all.** Sequential per-project upgrade with outcomes. AC: source-phase flags refused with `--all`; a
   failing or busy project does not stop the next; summary and exit code as designed; `--dry-run` lists all.
3. **Host service without a remote.** Install and run the publisher service with publishing off when there is no
   remote or token; setup step renamed. AC: service installs and passes with no remote; publish behaviour unchanged.
4. **Autostart after reboot** (depends 3). Registry `autostart`, start pass once per boot, Docker wait, notices. AC:
   a marked project is started once per boot id, `down` clears the mark, a live lock is skipped, a failure notifies
   once; fakes for launchd, boot id and the runtime handle.
5. **Observation bundle and request** (runtime). `/observe`, bundle with redaction and the 8 KB cut, `observation`
   request kind. AC: a bundle with a planted token and home path comes out masked; oversize sections cut in order.
6. **Observation filing** (host; depends 3, 5). Intake mark, service pass, terminal form, ack. AC: one task per
   request (`--key`), request marked with the task id, source thread acked; no mark gives the stated refusal.
7. **Host bot fleet view** (depends 3). Fleet digest and `/status` on the host bot. AC: one line per project, sent
   once per day after the digest hour, skipped when idle; only `telegram.owner` gets an answer.
8. **Shared cap in the runtime.** Read `shared-budget.json`, `shared` in `spendCaps`, status and digest lines, `--since`.
   AC: own plus others at the cap refuses claims like the daily cap; another day's file ignored; stale file enforced
   and marked.
9. **Shared cap on the host** (depends 3, 8). Defaults key, tally pass, file writes, `/budget all` on the host bot.
   AC: totals and files match the fakes' figures; only the owner can set it; `off` removes the files' cap.
