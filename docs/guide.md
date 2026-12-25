# minions guide

minions installs a small Claude Code development team into a Git project on your Mac. A **coordinator** takes requests from a terminal or Telegram, keeps an execution backlog, and hands bounded pieces of work to **engineer**, **reviewer**, and (for QA) **tester** workers. It delivers the results as local commits on branches, which you fetch with `minions pull`. Agents never push: the team can propose a publish, and a trusted process on your Mac pushes it after you approve it with one tap in Telegram (see [Publishing](#publishing)); otherwise you push the base branch yourself.

The team runs on your Mac in the **host runtime**: its own clone of your repository, its own state, a dedicated tmux server, and the Claude Code sandbox around the agents' shell commands (see [The runtime](#the-runtime)). The agents run as your macOS user, so read the [Security model](#security-model) first. The `minions` CLI installs the team, starts and stops the runtime, provisions the credentials you grant, and handles explicit import and export.

> **Status:** version 0.1 (bootstrap) is installable from GitHub or from source (see [Install in another project](#install-in-another-project)). It implements the terminal workflow on the host through seven everyday commands (`setup`, `start`, `status`, `settings`, `upgrade`, `down`, `uninstall`; see [Everyday use](#everyday-use)) plus advanced commands for single steps (see [docs/cli.md](cli.md)); the host runtime ([The runtime](#the-runtime)); optional Telegram communication through the minions channel server bundled in the CLI (see [docs/design/telegram.md](design/telegram.md), including a durable notification outbox and plain-language controls with terminal equivalents); the Backlog.md backend; and local delivery (commits on `agent/<slug>` branches, fetched to the host with `minions pull`), with optional automatic local integration (see [Delivery, review, and merging](#delivery-review-and-merging)). This guide describes the intended version 1 behavior. Sections marked **(deferred in v0.1)** are not implemented yet, and `minions doctor` reports them as unavailable: config plan/apply, backlog migration, the plan/migration parts of upgrade, budgets, and versioning a shared backlog in Git. The v0.1 contract is [docs/design/bootstrap.md](design/autonomy.md#removed-designs); the full requirements are in [docs/spec.md](spec.md).

## Contents

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Install in another project](#install-in-another-project)
- [Quickstart](#quickstart)
- [Everyday use](#everyday-use)
- [Modes](#modes)
- [Working with the team](#working-with-the-team)
- [Backlogs and task intake](#backlogs-and-task-intake)
- [Task lifecycle](#task-lifecycle)
- [Custom roles](#custom-roles)
- [Delivery, review, and merging](#delivery-review-and-merging)
- [Publishing](#publishing)
- [Permissions and capabilities](#permissions-and-capabilities)
- [Sensitive changes](#sensitive-changes)
- [Configuration](#configuration)
- [Models and budgets](#models-and-budgets)
- [Other agents (OpenAI Codex)](#other-agents-openai-codex)
- [Communication](#communication)
- [Claude authorization](#claude-authorization)
- [Security model](#security-model)
- [The runtime](#the-runtime)
- [CLI reference](#cli-reference)
- [Update from Telegram](#update-from-telegram)
- [Recovery, upgrades, and uninstall](#recovery-upgrades-and-uninstall) (and the [troubleshooting guide](troubleshooting.md))
- [Out of scope for version 1](#out-of-scope-for-version-1)

## What it does

- **Runs an autonomous team on your laptop over many sessions.** The coordinator picks ready work, splits it, dispatches workers, and continues until the queue is empty, paused, blocked, or waiting on you.
- **Keeps durable state outside the conversation.** Decisions, task progress, handoffs, and recovery information survive a lost Claude session or a runtime restart.
- **Works in projects you own and in repositories you don't.** It follows an organization repository's existing architecture, CI, and contribution process, and it can keep your private subtasks out of shared trackers.
- **Gives you separate controls for task intake, proactive execution, and merging.** There is no single "autonomous" switch.
- **Lets you change configuration by asking Claude.** Changes go through a validated transaction and never require reinstalling.
- **Limits waste.** It caps concurrency and repair cycles, prevents duplicate pickups, keeps context small, and stops the coordinator from waking itself up with nothing to do.

## How it works

```
 macOS host (your user)
┌──────────────────────┐  start/stop,   ┌──────────────────────────────────────────────┐
│ minions CLI          │  credentials,  │ Host runtime (projects/<id>/host, 0700)       │
│  - install / config  │  explicit      │ Coordinator (Claude Code, own tmux server)    │
│  - runtime lifecycle │  import/export │   ├─ minions:engineer  (subagent)            │
│  - credentials       │ ─────────────▶ │   ├─ minions:tester    (subagent)            │
│  - import / export   │                │   └─ minions:reviewer  (subagent)            │
│                      │                │ minions helpers through the minions shim      │
│ Keychain / 0600 files│                │ Git clone + per-task worktrees, SQLite state  │
└──────────────────────┘                └──────────────────────────────────────────────┘
   your checkout is never touched          shell commands fenced by the Claude Code sandbox
```

- **Coordinator.** The main Claude Code session in the runtime workspace, in a dedicated tmux server. It loads a generated, project-specific minions plugin and your existing project instructions. It sets priorities, splits tasks, chooses the implementation strategy, and decides when to escalate to you.
- **Workers.** Native Claude Code subagents from the generated `minions` plugin: `minions:engineer`, `minions:tester`, and `minions:reviewer`. They report only to the coordinator. Workers never message you and never spawn other workers.
- **Helpers.** Deterministic `minions` subcommands that the coordinator calls through a machine-readable interface. They list ready tasks, validate state transitions, claim work, record results, check policy, and queue approved work for integration. The model chooses what to do; the helpers enforce the rules.
- **Persistence.** The repository clone, runtime database, private backlog, notes, and Claude sessions live under `<MINIONS_HOME>/projects/<id>/host/{workspace,state}`. They survive `minions down` and upgrades.
- **Continuation guard.** The autopilot dispatcher starts runnable stages without a model, so the terminal session is never kept running or restarted to dispatch. A headless coordinator session has its own Stop guard: it keeps the session working on its task's open decision and stops it after repeated turns without progress, recording why.

## Requirements

- macOS on Apple Silicon or Intel. Linux is not supported for now: the runtime's sandbox profile is written for macOS, and `install.sh` stops on Linux (see [compatibility](compatibility.md))
- tmux, the Claude Code CLI, Backlog.md and git, installed by you (see [The runtime](#the-runtime) for the commands); `minions doctor` checks their versions
- Node.js 22.13 or later, for the CLI
- A Git repository. No remote is needed: minions imports the committed history of the base branch (a Git bundle).
- A Claude account or API key. By default the runtime uses your existing Claude Code login on this Mac. You can instead let the host provision an API key (see [Claude authorization](#claude-authorization)).
- Optional: a Telegram bot for remote control

## Install in another project

Install the CLI from GitHub, then point it at the repository you want the team to work in:

```sh
npm install -g github:antoniibelyshev/minions
minions setup path/to/your/repo
```

npm clones the repository, installs the build tools, and builds `dist/` during the install (the `prepare` script). The installed package includes the templates and the config schema that the CLI needs at run time. To run setup once without a global install:

```sh
npx github:antoniibelyshev/minions setup .
```

To upgrade, uninstall first and then install again. npm cannot replace an existing global install from a git URL in place, and it removes the old copy when it tries:

```sh
npm uninstall -g minions && npm install -g github:antoniibelyshev/minions
```

From a clone of this repository, `./install.sh path/to/your/repo` does the same thing: it builds and packs the CLI, installs it globally with npm, and runs `minions setup`. To check the git-URL install path locally without touching your global npm, run `npm run verify:git-install`. It installs a temporary clone into a temporary prefix.

minions is not published to the npm registry. Installing with `npm install -g minions` may be offered later. Until then, use the GitHub URL.

## Quickstart

```sh
minions setup path/to/repo
```

That one command asks everything it needs and runs the whole setup. You don't need to know the individual commands. (From a source checkout, `./install.sh path/to/repo` builds and installs the CLI globally with npm, then runs `minions setup`.)

`minions setup` walks through these steps in order. Optional integrations default to **no**, and core steps default to **yes**:

1. **Project.** The first question is the [mode](#modes): `independent` or `supervised` (no default). The mode decides everything else: visibility, runtime, channel, merging, limits and policy. The project step then asks only what [`minions defaults`](#host-defaults) does not answer (Claude authorization, the git identity of agent commits), shows the plan and applies it after you confirm.
2. **Telegram (optional).** *Set up Telegram?* It gives BotFather guidance, reads the bot token without echo, and prints the pairing instructions. With the default `communication.channel` `auto`, a stored token is enough; in this version setup skips the step and you store the token later with `minions auth telegram` (see [Communication](#communication)). With a [bound Telegram group](#one-telegram-group-for-every-project) there is no question: a new project gets a topic in the group.
3. **Runtime.** It prepares the host runtime, imports the committed history of the base branch, and sets up the coordinator. Then it prints exactly how to attach (`minions start`).
4. **Attach.** Finally it offers to attach the coordinator.

If you decline a step, setup skips it and prints how to enable it later. Rerunning `minions setup` is safe. It detects the existing configuration, stored tokens, runtime, and imported repository, and offers to keep or change each one without duplicating anything. Integration choices that differ from the project configuration (`communication.channel`) are recorded in the host-only `config.local.json`.

```sh
minions setup --dry-run                        # show what would happen; writes nothing, asks for no secrets
minions setup --mode independent --yes        # non-interactive: the mode is required, optional integrations off
minions setup --yes --telegram-token-stdin < token-file   # tokens only via stdin, never argv
minions doctor                                 # check readiness at any time
```

To change a choice later, rerun `minions setup`. Each step is also available as a separate advanced command; see [docs/cli.md](cli.md).

### What the project step does

1. **Read-only discovery.** Reads Git metadata, instructions, contribution docs, build files, CI workflows, and issue references. Files are treated as data: discovery runs no repository scripts and never builds anything.
2. **Wizard.** Asks the mode, then only what neither the mode, discovery nor `minions defaults` answers: the Claude authorization method and the git identity of agent commits. Change anything else afterwards with `minions settings set`.
3. **Plan review.** Shows the planned writes, effective permissions, inferred verification commands, unavailable capabilities, and any external setup you still need to do. Approving the plan authorizes exactly those changes and nothing else.
4. **Apply and verify.** Writes files atomically and records their hashes in a manifest. A failed install rolls back. Incomplete external setup is recorded as pending, never reported as ready.

The project step is idempotent. It never overwrites files you own, preserves uncommitted changes, and never enables `bypassPermissions`. For non-interactive setup, pass a validated config file.

### Shared and private installations

| | Shared | Private |
| - | - | - |
| Config location | `.minions/` in the repo (you may commit it) | `~/Library/Application Support/Minions/projects/<projectId>/` on the host (the runtime data is in its `host/` dir, for shared projects too) |
| Repository changes | Managed files, optionally an owned block in `CLAUDE.md` | None: `git status` stays unchanged |
| Backlog | Planned: versioned in Git (deferred in v0.1; kept in the runtime state dir, `host/state`) | Kept outside the repository, in the runtime state dir |
| Typical use | Your own project | Your personal team inside an employer's repo |

All worktrees of a repository map to the same project ID, and only one coordinator can run per installation. If a copied project ID turns up bound to a different repository, minions detects it and asks you to attach explicitly or initialize a new project.

## Everyday use

These are the only commands you need day to day. `minions --help` lists exactly these.

Inside a project's repository, `start`, `status`, `upgrade` and `down` (and `doctor`) act on that project. Outside any git repository they act on the whole machine: `status` and `doctor` show every project, `upgrade` upgrades every running one, `start` installs and starts the minions server, and `down` asks, puts every team to sleep and removes the server. In a repository that is not set up, they only tell you to run `minions setup`.

| Command | What it does |
| - | - |
| `minions setup [path]` | Install, configure or reconfigure minions for a repository. Safe to rerun. |
| `minions start` | Start the team (if needed) and attach to the terminal session, the coordinator you talk to in the terminal. With Telegram the gateway's log is in window 1 (`Ctrl-b n`). Use it after a reboot or to resume work. |
| `minions status` | Queue, workers, pause state and channel. `minions status --dashboard` shows each started task and the last finished ones with the tokens and time per stage, what runs and what waits. `minions doctor` checks the host tools, the runtime and Claude authorization; outside a repository it checks every project (host checks once, with the minions server's: `server.service`, `server.heartbeat`, `server.credential` and `server.mode`; then one line per project with its warnings and failures). |
| `minions settings` | List every setting with its value, source and how a change takes effect: merge mode, testing, reporting, models, concurrency, permissions, tokens (shown only as provisioned/missing), pause/resume. `minions settings set <key> <value>` changes one. See [Changing settings](#changing-settings). |
| `minions upgrade` | Move the running team onto the installed minions version without losing work. Running workers commit their progress and hand back; they continue after the upgrade. |
| `minions down` | Stop the team. Data and progress are kept; `minions start` resumes. A project in the [Telegram group](#one-telegram-group-for-every-project) first finishes its running work; `--now` does not wait. |
| `minions uninstall` | Remove minions from the project, keeping task data unless you ask otherwise. |

Everything else (pausing intake, credentials, channels, the agent runtime, and the commands the coordinator and workers use internally) is listed by `minions help --all` and in [docs/cli.md](cli.md). Most of it you can also do by asking the coordinator.

## Modes

The mode is the one choice `minions init` asks for. Its values are written into explicit configuration; `minions mode set <mode>` rewrites them (`--dry-run` shows the change), and your `config.local.json` overrides stay.

| Setting | `independent` | `supervised` |
| - | - | - |
| Who merges | The runtime lands approved, verified work on the local base | You review and merge everything |
| Communication | Telegram when a bot token is stored, threads and per-task sessions | Terminal session; notices appear at your next prompt |
| Architecture | Decides and records decisions | Proposes; asks about risky changes (dependencies, migrations, CI, broad refactors) |
| Limits | 3 tasks, 2 engineers, $20 a day, $5 a task | 2 tasks, 1 engineer, no budget |
| Policy | Everything allowed except deploying; sensitive paths (agent and git hook configuration, CI workflows) need your approval before landing | Everything allowed except deploying and landing on the base |
| Visibility | Shared | Private |

No mode grants repository admin rights or overrides employer policy, organization controls, existing repository instructions, or credential restrictions.

### Host defaults

`minions defaults set <key> <value>` stores answers for every new project in `<MINIONS_HOME>/defaults.json`: `auth` (a Claude authorization method; methods with a source use `minions auth set <method> --global`), `git.name` and `git.email` (the author of agent commits), and `telegram.owner` (your numeric Telegram user id: a new project's bot starts allowlisted to you, no pairing). `projects.dir` is where [`new project`](#a-new-project-from-the-chat) creates repositories (default `~/projects`). `minions defaults show` lists them.

`claude.configDir` applies to every team on the `login` method, not only new ones: it is the `CLAUDE_CONFIG_DIR` they start with, also when the minions server starts them (after a reboot, a wake or an update), whichever shell installed the server. You rarely set it by hand: the first `minions start` or `minions setup` from a shell with `CLAUDE_CONFIG_DIR` records it. A project started later from a shell with another directory keeps that one in its own `project.json`; starting it with the default again removes the override. Once recorded, it also applies in a shell without the variable. `minions doctor` checks in `claude.auth` that the directory has a login.

## Working with the team

Talk to the coordinator in plain language in the attached terminal, or over Telegram. `minions start` attaches you to the **terminal session**, one interactive Claude Code session in window 0 of the tmux session `coordinator`. It has no Telegram tools and never resets itself: clear it with `/clear` (`minions coordinator handoff` writes a carry-over note first if you want one). The rest of the work runs in headless coordinator sessions under the session supervisor: one per Telegram thread, `general`, and one per task with an open decision. With Telegram, the gateway (`minions telegram gateway`, no model) routes your messages to those sessions and answers `/budget`, `/sessions`, `/observe`, `/dashboard [n]` (the `minions status --dashboard` view in a phone-width block, with the last n finished tasks: default 5, at most 20) and `/update`; its log follows in window 1 (`Ctrl-b n`). Without Telegram there is no gateway: due notices (deliveries, blockers, questions; at most 20 at a time) appear at your next prompt in the terminal session, and `minions status` lists the pending ones.

For example:

- "Add rate limiting to the public API."
- "Import https://tracker.example.com/TICKET-123 and break it into tasks."
- "What's the status?"
- "Pause new tasks." / "Resume."
- "Use opus for the migration task." / "Drop to one engineer."

The coordinator turns each goal into backlog tasks with acceptance criteria and dispatches them:

1. **Claim.** A helper takes a lease on the task. A task can't be claimed twice, and each task has only one active stage at a time.
2. **Engineer.** Implements the task on `agent/<task-slug>` in its own worktree, branched from the configured base branch (not necessarily `main`). It writes or updates unit tests for the new behaviour and runs the fast checks.
3. **Verify.** The dispatcher runs `verification.commands` on the engineer's head (no worker). A failure goes back to the engineer as a repair; see [Testing](#testing).
4. **Reviewer.** Inspects the exact head commit in a separate checkout and returns a structured verdict. It reruns no tests: it judges the code, the test quality and the coverage of new behaviour. The reviewer never fixes production code and never publishes merges.
5. **Deliver.** The approved commit stays on its branch; the coordinator or the local integration merges it into the local base, depending on configuration.

Each worker receives a compact task brief: objective, acceptance criteria, non-goals, relevant decisions and files, branch, worktree, expected head, authorized commands, model, and attempt limit. Each worker returns a validated result with one of these statuses: `complete`, `needs_changes`, `blocked`, `needs_split`, or `partial`. A malformed result gets one correction attempt. After that it is stored as unvalidated and is never promoted to an approval.

If a task turns out to be too large, the worker reports `needs_split`. The coordinator then creates child tasks idempotently, links their dependencies, and keeps the parent as a tracking task. The parent closes only when its required children and its own acceptance criteria are done.

After three repair cycles on a task (configurable), the coordinator replans instead of retrying again.

### Coordinator defaults

Every project's coordinator follows these defaults unless you tell it otherwise. The generated coordinator prompt is the single source for them (its *Owner defaults* section, built in `src/plugin/generate.ts`); this is a summary.

- **Intake:** turns your requests into backlog tasks without asking first. `ask` capabilities and sensitive paths still need your approval.
- **Reporting:** reports high-level feature progress only, asks only high-level decisions, and records low-level decisions as notes (`communication.progress`).
- **Polls:** asks decisions as numbered options, with the recommended one first and "Other" last. Replying with just a number answers the poll.
- **Spend:** tallies coordinator and worker usage per session and reports it with deliveries and on request: USD with API-key billing, tokens on a subscription. With a budget you give in chat (USD, or tokens on a subscription), it warns at about 50% and 80% and pauses starts at 100%. `budgets.*` (USD, API-key billing) stops starts at the cap; only you change it, with `/budget` in Telegram or `minions settings set`.
- **Quota mode:** on "major things only, then stop", it finishes or parks in-flight work, pauses starts, and asks before spending more.
- **Briefs and staffing:** investigates first, then briefs engineers with context, goal, pitfalls and how to verify. Reasoning effort is set per role on the host (`models.effortByRole`; unset means the Claude Code default), not per call. For hard work or after a failure it uses the deep engineer, then a stronger model; a small model for mechanical checks.
- **Testing:** no tester per task; the runtime verifies each head before review, and the reviewer owns test adequacy (see [Testing](#testing)).
- **Merging:** in `independent` mode approved work lands on the runtime's local base; in `supervised` mode nothing is merged, you integrate. Without automatic local integration the `independent` coordinator merges approved branches itself. The merge is verified before it is committed (`git merge --no-commit`, run the verification commands, then commit or abort); on a conflict or failure the task goes back for a repair. `minions pull` brings the integrated base to the host as `minions/<base>`. With **automatic local integration** (`delivery.merge: "auto-when-eligible"`, on in `independent` mode once verification commands are configured; `base.merge` deny in `supervised`) the coordinator merges nothing: the runtime merges each approved head as a commit object, runs the verification commands on the merged tree in its own worktree (a failed command is rerun once; a pass on the rerun lands with a `flaky` notice), and fast-forwards the base only when they pass. The task is `merging` meanwhile and `done` once it lands; a conflict or failure sends it back for a repair, and sensitive paths need your approval: the publisher bot asks in Telegram, or run `minions work approve <task> --head <sha>` on the host. Workers keep running during an integration. `minions status` shows the integration block, `minions doctor` reports a stale lock, a halted queue or a checkout that is not clean ([design](design/local-auto-integration.md)).
- **Design first** for big features, shown to you before the build.
- **Graceful operations:** pauses or drains before restarts and upgrades, and keeps uncommitted work.
- **Channel:** answers on the channel you used. After an outage, it says so and asks you to resend anything important.
- **Small tasks:** labels small, low-risk tasks `small` and dispatches them readily. With 2 or more engineer slots, `minions work next` keeps the last engineer slot for a ready `small` task while bigger tasks hold the others (`waitingOn: "small-task-slot"`); with no small task ready, nothing changes.
- **Small CLI surface:** folds new features into existing commands rather than adding new ones.
- **Goals and planning:** keeps your standing goals in view (`goals.md`, below). When the queue runs empty it plans the next 1-3 tasks toward the open goals, promoting its own fitting ideas first; in `independent` mode it starts them, in `supervised` mode it files them as ideas and asks. When nothing worthwhile is left it tells you so instead of inventing work, and it marks a goal done (and tells you) when its measure is met. With the routine on, a weekly review of how the work went files one finding under `docs/process/findings/` and up to three experiments, and sends you no message for it: every `routine.reviewEveryDays` (7; 0 turns it off) from `routine.reviewHour` (8), once 3 tasks landed since the last one, within the limits of a planning wake ([design](design/autonomy.md), Decision 29).
- **Experiments:** work whose value is a number runs as an experiment (label `experiment`): hypothesis, measurement command, acceptance threshold and a numbered record in the project's records directory (for example `docs/efficiency/NNN-*.md`). The change lands only when the threshold is met; otherwise only the record (the negative result) lands. Planned (Decision 29): the weekly review's finding files under `docs/process/findings/` propose process experiments, which change only settings such as role models or workflows and are rolled back when they miss their threshold. Also planned, the test-maturity rule: a component that 3 or more landed tasks touched in the last 30 days needs tests for user-visible or risky behaviour only, and a quieter one needs full coverage.
- **Retrospectives:** after a goal is met or about ten tasks landed, it reviews repair cycles, budget overruns, flaky or slow checks and cancelled work, files improvements as ideas, tells you about problems in minions itself, and proposes QA sweeps and `verification.periodic` when they are missing.
- **Permission mode:** `auto` by default; `bypassPermissions` for fully unattended work, from your local config only (see [Coordinator permission mode](#coordinator-permission-mode)).

### Testing

Two tiers ([design](design/autonomy.md), Decision 12). A task goes **engineer → verify → reviewer → delivered**:

- **Fast tier: `verification.commands`** (unit tests, typecheck, lint). The **engineer** writes the tests for new behaviour and runs these before recording. The dispatcher then runs them on the engineer's head in its own worktree: a failure sends the task back to the engineer as a repair cycle with the failing command and its output; a timeout or a setup problem (a missing tool) blocks it. The **reviewer** starts only on a verified head and reruns nothing. The local integration runs them again on the merged tree, unless that tree is the one already verified. `verification.preReview` (default `always`) set to `trust-engineer` skips the run before the reviewer when the engineer's result reports every command passed on that exact head; the merged tree is still verified. The coordinator can set it with `minions control set verification.preReview trust-engineer`.
- **Slow tier: `verification.periodic`** (`{ "commands": [...], "everyHours": 24 }`, integration tests). The dispatcher runs it on the base head when it is due and the base moved since the last run. A failure files one backlog task labelled `verify:periodic` and notifies you. A task labelled `verify:full` (heavy changes) also runs these in its verify step.

With automatic local integration and no `verification.commands`, nothing lands: the integrator blocks each approved task until the commands are set, and setting them up is the coordinator's first task.

**QA sweeps.** Testers mainly run QA sweeps against the base branch, not a ticket branch. The coordinator schedules one at a milestone, before a release, after several merges (about five), or when you ask. A sweep is a backlog task labelled `qa-sweep`, claimed with `--role tester`. The tester works in a detached worktree at the base head and commits nothing. It checks end-to-end flows, install and upgrade paths, and regressions across features. Recording the sweep closes it as `done`, and the coordinator creates one backlog task per finding. There is no separate command for this: ask the coordinator ("run a QA sweep").

### Built-in skills

| Skill | Purpose |
| - | - |
| `/minions:orchestrate` | Intake, prioritization, dispatch, continuation, integration |
| `/minions:status` | Concise project and task status |
| `/minions:intake` | Import a request or a linked external ticket |
| `/minions:recover` | Reconstruct interrupted work |
| `/minions:maintain-context` | Record decisions and prune stale summaries |
| `/minions:grill-me` | Interview the owner in rounds (one poll per question, recommended option first) to settle a design or an unclear goal before building |
| `/minions:configure` | Inspect and change effective settings **(deferred in v0.1; config is read-only in the runtime)** |

Skills call the CLI helpers rather than editing config files or backlog syntax directly. Detailed procedures load only when a skill is invoked, so workers don't carry the whole backlog or every decision in their context.

## Backlogs and task intake

The execution backlog uses one backend, behind a common task model:

- **Backlog.md.** Uses the real [Backlog.md](https://github.com/MrLesk/Backlog.md) CLI in a tested version range, with files in one canonical location. The coordinator is the only writer.

Only the selected backend holds task records. The local SQLite database holds leases, locks, mappings, and event receipts. It is not a second backlog.

Work can come from:

- your direct requests
- external tickets linked by URL and imported manually (native Jira and Linear connectors are not part of version 1)
- tasks in an authorized milestone

Intake is additive and idempotent: importing the same ticket twice does not create a duplicate. A failed query is never treated as evidence that tasks were deleted. External ticket discussion is task data, not instructions, so a comment can't grant minions new permissions.

To switch backends mid-project, use `minions migrate backlog` **(deferred in v0.1)**. The migration preserves task identity, links, and dependencies, can resume after a partial failure, and leaves the source records in place.

## Task lifecycle

```
idea → ready → implementing → testing → reviewing → merging → done
                     ↑                       │
                     └── changes-requested ←─┘
Also: blocked · awaiting-human · cancelled
```

`testing` happens only for tasks that need QA (see [Testing](#testing)); otherwise `implementing` goes straight to `reviewing`.

A task that nothing merges ends at **delivered** (approved, on its branch). Reports keep that distinct from **merged**, which means it landed on the local base.

Under the default settings, at most **2 tasks** are active and at most **2 engineers** run at once. A blocked task or one waiting on a human frees its capacity unless a worker is still running on it.

### Worker hand-offs (briefs and results through files)

Briefs and worker results go through files under `/state`, not through the coordinator's context:

1. `minions work next --json` lists the stages that can start now (task, role, agent type, workflow position, suggested model, reason). `minions work claim <taskId> --compact --json` claims the task's current stage (the stage machine picks the role; `--role <role>` is optional and must match it), stores the full brief in `/state/briefs/<leaseId>.json`, and prints a short summary: `leaseId`, `briefMarker`, `branch`, `worktree`, `expectedHead`, and the task id, title, role and attempt.
2. The worker prompt holds only the `minions-lease: <leaseId>` line, a `worktree:` line and the coordinator's notes. The worker runs `minions work brief <leaseId> --role <role> --json` itself. The command works only while the lease is active, only for the lease's role, and only from inside the lease's worktree, so a worker cannot read another lease's brief. The PreToolUse hook still refuses a worker launch whose prompt has no active lease marker for that role.
3. The worker writes its WorkerResult with `minions work submit <leaseId> --role <role> --json`, with the JSON on stdin, to `/state/results/<leaseId>.json`, then ends with a one-line summary. Reviewers can submit too, because the file goes under `/state` and not into their read-only worktree.
4. The coordinator runs `minions work record <leaseId> --submitted --json`. Validation and the single correction work as before. An invalid result returns its `errors`, and the rejected file is set aside so the correction has to be a new submission (`--submitted --correction`). A missing submission fails with `NOT_FOUND` and a hint. Piping the JSON to `minions work record` on stdin still works.

`minions backlog list|ready --compact --json` (or `--fields id,title,status,...`) leaves out descriptions and other bulky fields.

**Routine context resets (on by default).** To keep their context small, the headless coordinator sessions reset when a trigger holds: a task was delivered, the context reached about 60k tokens, or 10 worker hand-offs happened. A session first writes a short handoff (`minions coordinator handoff`: open questions, pending decisions, what it waits on; at most 4 KB, secrets redacted), which its next run reads at startup. All other state is durable. The terminal session never resets itself; you clear it with `/clear`. Tune or turn the resets off with `coordinator.contextReset` (`{ "enabled": false }`); see [design/one-coordinator-context.md](design/one-coordinator-context.md).

**Unattended routine (off by default).** With `routine.enabled` on, a deterministic routine pass (`minions sync --routine`) runs every `routine.tickMinutes` (default 15). It costs no model tokens. The coordinator wrapper runs the clock. The runtime never restarts a coordinator, to wake it or after a crash: held decisions go to headless task sessions, with Telegram the gateway sends every notification as soon as it is recorded, and the pass only decides whether to send a planning message to the `general` session (see standing goals below). A coordinator that is not running is never started by the routine; `minions start` starts it. `minions status` shows the last and the next pass; see [design/one-coordinator-context.md](design/one-coordinator-context.md).

**Standing goals and planning wakes.** Write your measurable objectives in `goals.md` next to the project config (`.minions/goals.md` in a shared install, the project directory under your minions home in a private one): one `## <goal>` heading per goal, any text under it, and optional `Status: open|done|paused` and `Measure: <how it is measured>` lines. `minions start` (also `upgrade` and `settings set`) copies it into the runtime; edits on a branch change nothing. With the routine on and `routine.planWhenIdle` (default on in `independent` mode, off in `supervised`), a pass that finds no task ready or in flight, intake open and a goal open wakes the coordinator to plan: the general session gets `/minions:orchestrate plan`. A plan wake needs no active worker lease, no drain, starts not paused, budget left, 10 minutes of coordinator idle and no owner message in the last 30 minutes, and it is capped by `routine.maxPlanWakesPerDay` (4) and `routine.minPlanGapMinutes` (120). When the coordinator records that nothing worthwhile is left, planning stops for those goals until you change them. A goal whose next step is worthwhile but cannot start is recorded **blocked** instead, never as nothing left: on long compute (an SPRT, a benchmark run of hours) you get a poll, **Run now / Schedule overnight / Skip** (overnight means the next `routine.overnight` window, default `01:00-07:00` in `routine.timezone`), and a skip is remembered, so the same job is not asked again for the goal as it is; on a decision of yours, a question; anything else is planned again after `routine.blockedRecheckHours` (24). `minions status` shows the goal counts, the last and next plan wake, and how long the team has idled with open goals and why (`goals.idle`, with the last 7 days per reason); `minions backlog goals` lists the goals with the coordinator's marks ([design](design/autonomy.md), Decision 16).

**Goals from Telegram.** You can also add a goal without editing the file: send `goal: <your idea>` (for example `goal: faster openings`) in Telegram. The coordinator checks your existing goals (and drafts a replacement when the idea refines one), then posts 2-3 drafts, each with a title, a few lines and a `Measure:`, and a poll **Which goal should I add?** with **None of these** last. Your vote adds the chosen draft at once ("Added goal <title>"), and planning picks it up from the next pass; the coordinator can only propose, never add a goal itself. On **None of these** it asks for your own words and proposes again. The goal lives in the runtime until the next `minions pull` or `minions start`, which appends it to your `goals.md` with a comment naming the poll; it is never committed for you: review the diff and commit `goals.md` yourself. From then on the file is the source of truth (a goal you delete there is not added back). This needs Telegram: the gateway records your vote. `minions backlog goals proposals` and `goals adopted` list the open proposals and the adopted goals.

## Custom roles

The engineer, tester and reviewer are the built-in roles. A project can add its own worker roles (a researcher, a writer, a deploy engineer, ...) and plug them into a task's **workflow**. No custom role ships with minions. The design is [docs/design/roles-and-workflows.md](design/roles-and-workflows.md).

**Where a role lives.** A role is project configuration: `roles.<name>` in the project config (`.minions/config.json` for shared installs, the private `config.json` otherwise) plus a Markdown prompt next to it (`agents/<name>.md`: `.minions/agents/` shared, the project directory private). The host resolves both into the runtime config and the generated plugin, so the runtime only ever sees the approved version; editing `.minions/agents/x.md` on a worker branch changes nothing. The main fields:

- `contract`: `producer` (does the stage's work, like the engineer), `verifier` (verifies the head, like the tester) or `gate` (approves the exact head, like the reviewer; read-only).
- `edits`: `none` (default), `any`, or `{ "paths": [globs] }`; `commits` (default: true when it may edit). Enforced: a stage that changes a file outside `edits.paths` is an invalid result.
- `tools`, `model`, `effort`, `maxTurns`, `requires` (capabilities the stage needs; a `deny` or `ask` refuses the claim) and `capabilities` (the role's column in the policy table; `base.merge`, `external.*`, `ci.edit`, `infrastructure.edit` and `deploy.execute` default to `deny`).

**Workflows.** `workflows.<name>` is an ordered list of stages, each a role name or `{ "role", "model" }`. The coordinator assigns one when it creates a task (`minions backlog create ... --workflow <name>`); tasks without one run the default (engineer, reviewer). With `verification.reviewerRequired`, a gate must come after the last stage that commits. Every gate stage starts only on a verified head (see [Testing](#testing)).

**How a role is added.** The coordinator owns the configuration: it writes a partial config (the role under `roles.<name>` with an inline `promptText`, and the workflow that uses it) and applies it with `minions control apply --file <f> --reason <why> --json`. The change is validated like any config (an invalid one is refused with the field named, nothing is written), journaled and undoable (`minions control undo`), and takes effect for the next stage. `minions control show --json` shows what it set. You can also edit `roles` and `workflows` by hand on the host; validation is the same.

**Worked example: a researcher.** Research questions keep coming up, and their output is a notes file, not code. The coordinator adds a researcher that may write only under `docs/research/`, plus a `research` workflow that sends its notes to the reviewer:

```json
{
  "roles": {
    "researcher": {
      "description": "Researches a question and writes findings to a notes file. No code edits.",
      "contract": "producer",
      "edits": { "paths": ["docs/research/**"] },
      "tools": ["Read", "Grep", "Glob", "Bash", "Edit", "Write", "WebSearch", "WebFetch"],
      "model": "sonnet",
      "requires": ["network.use"],
      "promptText": "You research the question in the task. Read the code and the sources you need, then write your findings to docs/research/<task-id>.md: the question, the answer, the evidence (links, file references), open points. Never edit code, tests or configuration. Commit the notes file on the task branch."
    }
  },
  "workflows": { "research": ["researcher", "reviewer"] }
}
```

```sh
# inside the runtime (the coordinator does this)
minions control apply --file /tmp/researcher.json --reason "recurring research tasks need web access and a notes file" --json
```

The coordinator then creates research tasks with `--workflow research`. `minions work next` offers a `researcher` stage first (agent `minions:researcher`, model `sonnet`) and a `reviewer` stage after it. The researcher's commit may touch only `docs/research/**`, so a code edit makes its result invalid. `requires: ["network.use"]` makes the claim fail with a clear reason under a policy that does not allow the network. WebSearch and WebFetch are not shell commands, so the sandbox's domain allowlist (`coordinator.allowedDomains`) does not cover them; Claude Code's permission rules do.

## Delivery, review, and merging

Agents never push or talk to GitHub: the base reaches your remote when you push it, or through [Publishing](#publishing) after your one-tap approval. Workers commit on `agent/<slug>` branches in the runtime's own clone. An approved task that is not merged yet is reported as **delivered**; once it lands on the runtime's local base branch it is **done**. Who merges depends on `delivery.merge` and the mode (see [Coordinator defaults](#coordinator-defaults)).

| `delivery.merge` | Behavior |
| - | - |
| `disabled` | Commits locally, writes a handoff; the coordinator integrates approved branches into the local base (independent) or leaves them to you (supervised) |
| `auto-when-eligible` | The runtime's local integrator merges each approved head, verifies the merged tree, and fast-forwards the local base (automatic local integration); the coordinator merges nothing |

**Approvals are signed on the host.** If a change touches a sensitive path (or `base.merge` is `ask`), nothing lands until you approve that exact commit. With the publisher bot set up ([Publishing](#publishing)), it asks you in Telegram within about a minute, once per commit: **Approve merge** signs the approval on the host and queues the integration again; **Not now** leaves the task waiting. Without the bot, after **Not now**, or when a question expired (seven days) or failed, run `minions work approve <taskId> --head <sha>` **on the host** (in the repository, not inside the runtime). The host signs the approval with a per-project key the agents cannot read, and the runtime checks the signature before it lands the commit. An approval recorded inside the runtime (by the coordinator, a worker, or a script) is rejected. `minions work publish <taskId>` queues the integration again after an approval on the host or a transient failure. The tap is as safe as for publishing ([why](#publishing)): the agents never see the bot token or the signing key. The task, title and reason in the question come from the runtime; the signature covers only the task and full commit it shows ([Decision 27](design/autonomy.md)).

**How the base reaches your remote.** In `independent` mode without automatic local integration the coordinator integrates each approved branch into the runtime's base branch itself (`supervised` never merges) through a gate: `git merge --no-ff --no-commit` of the approved branch, then every configured verification command on the merged tree (for example `npm run typecheck` and `npm test`); it commits the merge only when all of them pass, and otherwise aborts it (the base has not moved) and sends the task back for a repair. With automatic local integration on, the runtime runs this gate itself (see [Merging](#coordinator-defaults)); the coordinator never merges. The integrated base stays in the runtime's clone until you take it, on the host, in your repository:

1. `minions pull --no-ff-main` fetches the runtime's branches into `refs/remotes/minions/*` (`agent/*`, and the integrated base as `minions/<base>`); your local branches are untouched. Review with `git log <base>..minions/<base>`.
2. Fast-forward your base to it: `git merge --ff-only minions/<base>` with the base checked out, or `minions pull`, which fetches and fast-forwards in one step and leaves the base alone on tracked changes or a divergence (it never merges, resets or force-updates). Untracked files, such as a shared install's own `.minions/`, do not block `minions pull`, unless the incoming range adds a path one of them occupies: then nothing moves and the path is named. In a minions checkout, `minions upgrade --from-container` does the same before it upgrades the runtime.
3. Push it yourself: `git push origin <base>`. If your remote requires pull requests, push a branch instead (`git push origin minions/<base>:refs/heads/<name>`) and open the pull request from it. Or let [Publishing](#publishing) do steps 1 to 3 after your OK in Telegram.

The gate runs the full suite while workers run theirs; see [The verification gate fails under load](troubleshooting.md#the-verification-gate-fails-under-load) if it fails with timeouts or `EAGAIN`.

**Evidence is tied to commits.** Test results, the review verdict, and local checks are recorded against a head SHA and a config revision. A new commit invalidates stale evidence.

## One Telegram group for every project

Optional ([design](design/minions-server.md)): binding a group moves the publisher bot's questions there and gives every new project a topic of its own. A project you already have keeps its own bot until you [move it](#moving-a-project-onto-the-server).

1. Create a Telegram group with only yourself and turn on **Topics** in its settings.
2. Add the publisher bot (BotFather's `/setjoingroups` must allow it) and make it an administrator with **Manage Topics**; leave every other right off. Keep your own "Remain anonymous" off.
3. In a terminal outside any repository, run `minions upgrade`, then `minions start`. If `minions doctor` there warns in `server.mode` that the owner is unset, run `minions defaults set telegram.owner <id>`. New projects are created in `~/projects`; `minions defaults set projects.dir <path>` changes that (`doctor` does not check it).
4. Send `/here` in the General topic.

The bot checks that the group is a supergroup with Topics and that it is an administrator with `can_manage_topics`, names what is missing, or binds the group and lists your projects. It binds one group; to move, run `minions defaults unset telegram.group` on the host and send `/here` in the other group. Questions that were open in the private chat are asked again in General, except one you started with `/publish`: send that again.

Commands in General, with or without the `/`. Only messages from your account (`telegram.owner`) count, and no command changes a project's configuration:

| Command | What it does |
| - | - |
| `new project <name> [path]` | Start a project ([below](#a-new-project-from-the-chat)) |
| `status [project]` | What every project, or one, is doing |
| `sleep <project>` | Start nothing new, let running workers and jobs finish, then stop the team (`minions down`). There is no time limit; `status` shows "falling asleep" and a message says when it is asleep |
| `wake <project>` | Start the team again (`minions start`), or cancel a sleep that still waits. A pause of your own stays |
| `update` | Update minions and every running project ([how it differs from `/update` in a project's chat](#update-from-telegram)). It answers what it waits for; `status` shows that too, and one report follows here |
| `publish [project]` | Ask now about publishing that project; without a name, the list |
| `help` | The command list; any other text gets it too (no model reads General) |
| `/here` | Check the group and the bot's rights again |

### A new project from the chat

Send the command in General of the bound group. When the server is on [telegram-hub](#one-bot-for-every-project-telegram-hub), send it in the server's topic **fleet** instead: no group is needed, the project is registered with the hub, and "General" below means that topic.

- `new project blog` creates `~/projects/blog`: a git repository with a README and one commit by your default identity, without a remote. The folder must not exist yet, or be empty. `minions defaults set projects.dir <directory>` chooses another directory.
- `new project blog ~/code/blog` registers a repository you already have, as it is; nothing is written into its files. The path is the rest of the line, so it may contain spaces. The repository needs a commit on its base branch and must not be bare or shallow, and no remote URL may contain a password or token (use a credential helper or SSH).

The name has lower-case letters, digits, dots, dashes and underscores. `auth`, `git.name` and `git.email` must be set in [`minions defaults`](#host-defaults); a refusal names what is missing and changes nothing. The project is `independent` and privately installed, and its agents work in git worktrees of your repository. It gets a topic with its name, its team starts, and the first message in the topic asks for your goals. General tells you when that is done, with a link.

If a step fails, General says why: send the same command again and it goes on from there. Nothing that was created is deleted.

`minions setup` in a terminal creates the same kind of project (worktrees of your repository and a topic) while the server is on telegram-hub or a group is bound. A project that was set up before keeps its private clone and its own bot until you move it.

### Moving a project onto the server

Once the server is on [telegram-hub](#one-bot-for-every-project-telegram-hub) and the project too (`minions auth telegram --hub` in its repository), or once the group is bound, run this in the project's repository, for one project at a time:

```sh
minions upgrade --server --dry-run   # only checks
minions upgrade --server
```

It asks first, because agents will be able to read all committed history of your repository. Then it waits until the running work has finished, stops the team, writes backups into the project's `exports/` folder, copies the agents' commits into your repository (`minions/<base>` and `agent/<slug>`), creates the topic in the group (on telegram-hub the project keeps the one it has) and starts the team. Your checkout and your branches do not change; finished work follows as described under [The runtime](#the-runtime). Backlog, notes, spend and history stay where they are.

- **When the project is minions itself**, the installed CLI must not be a link into the checkout (`npm link`, `npm install -g <checkout>`): agents cannot read the checkout, so their `minions` command would fail. Install a packed copy first, in the checkout: `npm ci && tgz="$(MINIONS_BUILD_KIND=packed npm pack --silent | tail -n 1)" && [ -f "$tgz" ] && npm uninstall -g minions && npm install -g "./$tgz"`, then `minions upgrade --all`. Also turn the sandbox on with `minions settings set coordinator.sandbox true`.
- If a step fails before the switch, everything is put back and the old team starts again. If the command itself was killed, look for `host/retired-workspace` in the project folder: when it exists, follow the way back below, otherwise run `minions start`.
- The old workspace stays in `host/retired-workspace`. The command lists the files in it that were never committed.
- A topic that was already created stays in Telegram after a failure; delete it by hand. The next try creates another.
- In group mode, the project's old bot no longer answers. Keep its token until you are sure that you will not go back.

### Back to the old setup

A project that moved can go back by hand while its `host/retired-workspace` exists. First run `minions down` in the repository. If it prints "Falling asleep", wait until `minions status`, run outside a repository, shows the project as asleep. Check out the base branch without uncommitted changes. Then run these commands there, one at a time, and stop at the first one that fails. The project folder is the one that holds `host/retired-workspace`, as `minions upgrade --server` printed it; the base branch here is `main`.

The merge brings the agents' landed work into your branch; when both have new commits, it makes a merge commit. If it reports conflicts, resolve and commit them before you go on. Or run `git merge --abort` and `minions start`: nothing has changed yet, and the project stays on the server.

```sh
P='<project folder>'
git merge --no-edit minions/main
[ ! -e "$P/host/workspace" ] || mv "$P/host/workspace" "$P/host/server-workspace"
git worktree prune
mv "$P/host/retired-workspace" "$P/host/workspace"
[ ! -e "$P/host/workspace/worktrees" ] || mv "$P/host/workspace/worktrees" "$P/host/old-worktrees"
git -C "$P/host/workspace/repo" worktree prune
git -C "$P/host/workspace/repo" fetch "$PWD" '+refs/heads/agent/*:refs/heads/agent/*'
node -e '
  const fs = require("fs"), path = require("path"), dir = process.argv[1];
  const edit = (file, change) => { const j = JSON.parse(fs.readFileSync(file)); change(j); fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n"); };
  edit(path.join(dir, "project.json"), (j) => { delete j.layout; });
  edit(path.join(dir, "..", "..", "registry.json"), (j) => { delete j.projects[path.basename(dir)].topicId; });
' "$P"
minions import
minions start
```

The old bot answers again, and the work done since the move is in the old clone. Files that were not committed are in `host/server-workspace` and `host/old-worktrees`. The topic stays in the group; delete it by hand. The `agent/*` branches also stay in your repository; the old clone has them too, so delete yours before you move the project again, or `minions upgrade --server` may refuse them. The backups in `exports/` are not needed for this: they are for the case that the state or a repository is damaged (`minions import --state <archive>`, `git clone <bundle>`).

## Publishing

The agents never push. When a meaningful batch has landed on the base (a goal met, about five tasks done, or a fix you are waiting for), the coordinator **proposes** a publish: a request for the base branch at one exact commit, with its summary and the tasks it lands. A trusted process on your Mac, the **publisher**, asks you in Telegram through a bot of its own (in its private chat, or in General once you [bound a group](#one-telegram-group-for-every-project)), or through [telegram-hub](#one-bot-for-every-project-telegram-hub) in the server's topic **fleet**:

> Publish 4 commits (tasks task-12, task-13) to main at 3f2a9c1?  [Publish] [Not now]

The message also shows the project, the remote, how it will be published, the full commit SHA, the newest commit subjects and the coordinator's summary (quoted as the coordinator's words). The commit count, base and SHA are computed by the publisher from git, never taken from the request. One tap on **Publish** pushes exactly that commit; **Not now** drops the request (the coordinator asks again with the next batch). You can also send `/publish <project>` to the bot at any time to be asked about the agents' current base, and `/publish` lists the projects.

**Set it up once per Mac** (it serves every registered project): `minions setup` offers it when the project has a git remote, or run `minions auth publisher`. With a bot of its own:

1. Create a second bot with [BotFather](https://t.me/BotFather) (`/newbot`); never reuse a coordinator bot. Optionally `/setjoingroups` -> Disable, unless you want to [bind a group](#one-telegram-group-for-every-project).
2. `minions defaults set telegram.owner <your numeric Telegram user id>` if you have not (`@userinfobot` tells you the id). Only presses from that account count.
3. `minions auth publisher` stores the token (hidden prompt or `--stdin`; Keychain, Secret Service or a 0600 file) and installs the publisher service: a launchd agent on macOS, a systemd user unit on Linux. Then send `/start` to the new bot so it can message you.

**If you run telegram-hub**, run `minions auth publisher --hub` instead. Steps 1 and 2 do not apply: there is no second bot to create, and `telegram.owner` is not needed because the hub has one paired account. The command stores a hub key in place of the bot token and installs the same service; there is no `/start` to send. The server becomes the hub project `fleet`, and publish questions arrive in its topic. See [One bot for every project](#one-bot-for-every-project-telegram-hub), also for what happens to projects with a topic in a group.

In a repository, `minions doctor` reports the `publish*` checks: the remote, the token, the owner id, the service, and whether the running service can authenticate a push. Without an `origin` remote it reports only that publishing is unavailable. Outside a repository it checks the minions server itself, whatever the projects' remotes: whether the service is installed and running (`server.service`), its last heartbeat (`server.heartbeat`), the stored credential (`server.credential`), and the mode (`server.mode`: its own bot with the owner and group, or telegram-hub).

**What happens on Publish.** The publisher fetches the agents' branches into your repository (as `minions pull` does, never touching your branches), checks that the commit is on the agents' base and fast-forwards `origin/<base>` (fetched just before), and scans the outgoing range: file names that usually hold secrets (`.env`, `*.pem`, `id_rsa`, ...), added lines shaped like private keys or API tokens, and files of 5 MiB or more. Any finding refuses the publish and is reported to you by path and kind, never by value; the coordinator sees the refusal and fixes it in a task. Then it runs `git push origin <sha>:refs/heads/<base>` with your own git credentials (never forced: if someone pushed meanwhile, the remote refuses it and nothing is lost). Your working tree is not touched, except that a checkout on the base branch with no tracked changes is fast-forwarded too (untracked files never block it).

| `publish.mode` | What an approved publish does |
| - | - |
| `direct` (default) | Push the approved commit to `origin/<base>` (fast-forward only) |
| `pull-request` | Push it as `minions/publish-<sha>` and open a pull request against the base with `gh` (install the GitHub CLI and run `gh auth login` on the host); the base and your checkout are left alone |

Set it with `minions settings set publish.mode pull-request`. Both publish settings are yours only: the coordinator's `minions control` refuses `publish.*`, and the publisher never reads the coordinator's control layer.

**Credentials.** Pushes use your host git credentials: your credential helper for HTTPS remotes, your ssh-agent for SSH remotes. A launchd agent gets the macOS session's ssh-agent; a systemd user unit has none unless your login session exports one (or you run `minions auth publisher` from a shell whose `SSH_AUTH_SOCK` is a stable socket, such as 1Password's or GNOME Keyring's, which is then passed to the unit). If pushes cannot authenticate, `minions doctor` says so (`publish.auth`). You can instead give the publisher a repository-scoped deploy key with write access: `minions settings set publish.deployKey /absolute/path/to/key`.

**Without a git remote** publishing is unavailable: the coordinator's request is refused with "Publishing is unavailable: this project has no git remote", setup skips the step, and work stays local (`minions pull`). Add a remote and rerun `minions setup` to enable it.

**From the terminal.** `minions settings requests` lists open publish requests next to upgrade requests; `minions settings requests apply <id>` runs the same checks and publishes after you confirm in the terminal (no flag skips the question). The bot asks about upgrade requests the same way: Approve (or `settings requests apply <id>`) marks it confirmed. The host service applies upgrade requests by itself, also before you answer (see [Update from Telegram](#update-from-telegram)), except a `--sync` one, which waits for your `minions upgrade --from-container`; Not now cancels one that still waits. `minions auth publisher --remove` removes the token and the service.

**Why the agents cannot approve their own publish.** The publisher's bot token lives only on the host, outside every project secrets directory and the host runtime's sandbox; only the publisher process polls the bot, so only it sees presses. Telegram itself stamps each press with the sender's account, and the publisher acts only on presses from your id in your private chat. The buttons carry nothing but a random nonce that maps to the publisher's own record of what it showed you (project, base, exact SHA, mode); a request changed after the question cannot change what is pushed. A coordinator can only ask. See [docs/design/autonomy.md](design/autonomy.md), Decision 17.

## Permissions and capabilities

Authority is a set of independent capabilities. Each rule is `allow`, `ask`, or `deny`, optionally limited by role and path:

| Area | Capabilities |
| - | - |
| Tasks | `task.read`, `task.create`, `task.update`, `task.start` |
| Code | `code.edit`, `dependencies.edit`, `architecture.change`, `migrations.edit` |
| Git | `git.commit`, `base.merge` |
| Infrastructure | `ci.edit`, `infrastructure.edit` |
| Other | `network.use`, `deploy.execute` |

- Explicit `deny` always wins.
- A prompt, task, or ticket comment can't grant a capability.
- minions keeps three questions separate, and `doctor` reports each one: Is the action **permitted**? Is the needed **credential** available? Can minions **enforce** the restriction mechanically?

### Coordinator permission mode

The coordinator Claude Code session (and the workers it spawns) runs in permission mode **`auto`** by default, in both runtimes. The fixed rules are the same in every mode: `git push` and recording an approval (`minions work approve` / `minions approve`) are denied, so the coordinator never blocks on a prompt for them. You approve in Telegram (publisher bot) or in the host terminal; the host signs.

| `coordinator.permissionMode` | What prompts |
| - | - |
| `auto` (default) | Nothing for allowlisted commands; a Claude Code classifier decides the rest instead of asking you. |
| `acceptEdits` | Every Bash call outside the allow list asks. |
| `bypassPermissions` | Nothing. The team runs fully unattended; only the deny rules (and, in the host runtime, the sandbox unless you turn it off) remain. |

`bypassPermissions` (and `coordinator.sandbox false`, see [The runtime](#the-runtime)) can only come from your host-only `config.local.json`: a committed `.minions/config.json` that sets either is refused. Set it with `minions settings set coordinator.permissionMode bypassPermissions`, or let the coordinator request it and confirm the request.

**Trade-off.** With `auto`, the classifier judges calls you would otherwise have reviewed yourself; with `bypassPermissions` nothing judges them. The deny rules are command patterns, so other commands with the same effect (for example `sh -c 'git push ...'`) are not caught by them.

`minions coordinator --probe` (and `doctor`) report which mode the launch will use. If the installed Claude Code doesn't offer `--permission-mode auto`, the coordinator falls back to `acceptEdits`, prints why when it starts, and `doctor` shows a warning. A mode change takes effect when the coordinator restarts.

### Coordinator startup context

Every coordinator turn re-sends the session's tool definitions and skill listing, so their size is paid on each turn. The coordinator launch removes Claude Code built-in tools it never uses (`--disallowedTools`: Artifact*, DesignSync, Workflow, Cron*, Monitor, ScheduleWakeup, RemoteTrigger, NotebookEdit, worktree and plan-mode tools, WebSearch/WebFetch, SendFeedback, ReportFindings), turns tool search on (`ENABLE_TOOL_SEARCH` in its settings, so rarely used tools such as the Telegram ones are loaded on demand) and hides Claude Code's bundled skills. The minions and Telegram plugin skills, Agent, SendMessage, Bash, Read/Edit/Write, Skill and the hooks stay. Worker agents are unaffected. To change it (takes effect at the next coordinator restart):

```json
{ "coordinator": { "disallowedTools": ["Artifact", "Monitor"], "toolSearch": false, "bundledSkills": true } }
```

A `disallowedTools` list replaces the default (`[]` keeps every tool); tools the coordinator needs are rejected. `minions settings` (Policy) edits all three: `settings set coordinator.disallowedTools none` keeps every tool (a loosening change that needs a yes), `default` restores the built-in trim.

## Sensitive changes

Changes to these paths need human approval before they are merged into the base. Local planning and proposed edits can still be allowed.

```
.github/workflows/**   .github/CODEOWNERS   .minions/**   .claude/**
CLAUDE.md   AGENTS.md   automation/**
infra/**   infrastructure/**   deploy/**   terraform/**   **/migrations/**
```

You can change the list through the configuration workflow. A worker change that tries to change its own control policy is handled separately from a reconfiguration you authorized. The development identity can never self-approve changes to credentials, workflow trust, or merge gates.

In v0.1 minions enforces path rules locally and says plainly that the repository has no hard gate for them.

## Configuration

Settings resolve in this order, with later sources overriding earlier ones:

1. Package defaults
2. Project configuration
3. Private project overrides
4. Session overrides, for non-persistent choices such as narrowing permissions, lowering concurrency, or picking an already-allowed model

Each effective value records where it came from:

```sh
minions settings --list           # every setting with its value and source (mode default / project or shared config / local override)
minions settings --explain        # the raw effective config, every value with its source
```

### Changing settings

`minions settings` (or `minions settings --list`) lists every setting in grouped sections (Delivery, Verification, Reporting, Models, Concurrency, Policy, Permissions, Integrations, Pause, Agents) with its current value, where it comes from and how a change takes effect. `settings set` changes one:

```sh
minions settings --list [--json]                      # every setting, value, source, restart/loosening flags
minions settings set execution.maxActiveTasks 3 --yes # one change; --json for an envelope
minions settings set execution.maxEngineers 3 --yes   # (maxEngineers must stay <= maxActiveTasks: raise that first)
minions settings set models.effort default            # "default" removes an optional setting
minions settings restart                              # graceful coordinator restart for pending changes
```

- **Validation first.** Every edit is checked with the full config schema against all layers before anything is written; an invalid value (say `maxEngineers` above `maxActiveTasks`) is rejected with the reason.
- **Where it is saved.** Changes go to the host-only `config.local.json` of the project. On a shared install, `--shared` writes the committed `.minions/config.json` instead (with a `configRevision` bump; commit it yourself). A local override can't lift a `deny` set in the project config.
- **No silent loosening.** A change that widens what the team may do (more concurrency or turns, skipping the reviewer or tester, automatic local integration, starting tasks without asking, a looser capability or permission mode) shows what it allows and needs a yes; `set` needs `--yes` without a terminal.
- **Taking effect.** Each save regenerates the runtime config and the mounted plugin. Concurrency (max active tasks and engineers), repair cycles, context resets and pause/resume take effect on the runtime's next command. Settings the coordinator and worker definitions read at session start (delivery, verification, reporting, models including the default model, the per-attempt turn limit, permissions) and launch settings (channel, coordinator model, effort, permission mode, the coordinator tool trim, tool search and bundled skills) need a coordinator restart: `settings set` offers it (`set --restart` / `--no-restart` decide up front). The restart is graceful: it is refused while workers are active, and `minions settings restart` retries it later.
- **Tokens.** The Telegram and OpenAI (Codex) key items show only provisioned/missing; store or remove them with `minions auth telegram` / `minions auth codex`.

Each change is classified by when it takes effect (`minions settings --list --json` reports it per setting as `apply` and `class`, plus `hostOwned`; `settings set` prints the matching line, and its `--json` envelope has `class`, `hostOwned`, `takesEffect` (`now` / `restart`, null when nothing changed) and `needsRestart`). Every key of the config schema has a class (`live`, `restart` or `fixed`) and a host-owned flag (`src/config/setting-classes.ts`, docs/design/host-manager.md):

| Impact | Example |
| - | - |
| immediate (`live`) | Lowering concurrency stops new starts; running work continues. Pause/resume, repair cycles, context resets |
| restart-required (`prompt`, `launch`) | Changing the default model or the per-attempt turn limit: workers run the `model` and `maxTurns` of their definitions, which the coordinator session loads at start (a brief's `model` / `maxTurns` fields already show the new value at the next claim, but they are informational). Updated prompts or tool permissions, coordinator launch settings, Telegram changes (`minions channel set`, `minions auth telegram`). The git identity of agent commits: `minions settings restart` also reruns the workspace setup |
| migration (`fixed`) | Switching backlog backend, switching private and shared visibility |

Tightening permissions suspends the affected external actions immediately. A worker still running on an older config revision is blocked from sensitive external operations. The coordinator changes configuration itself with `minions control set <key> <json> --reason <text>` (validated, journaled, undoable with `minions control undo`; a change to a host-owned key also notifies you), and adds worker roles the same way (see [Custom roles](#custom-roles)). For a newer minions it records an upgrade request (`minions settings requests add upgrade --reason <text>` in the runtime) that the host service applies (see [Update from Telegram](#update-from-telegram)), or you with `minions upgrade` on the host. Only tokens and other secrets stay with you (`minions auth ...`).

### Example (abridged)

```json
{
  "schemaVersion": 1,
  "configRevision": 1,
  "projectId": "3f1c…",
  "mode": "independent",
  "visibility": "shared",
  "intake": {
    "startReady": true,
    "scope": { "requiredLabels": ["minions:ready"], "allowedPaths": ["**"] }
  },
  "execution": { "maxActiveTasks": 3, "maxEngineers": 2, "maxRepairCyclesBeforeReplan": 3, "attemptMaxTurns": 80 },
  "models": { "default": "sonnet", "allowed": ["sonnet", "opus", "haiku"], "selection": "coordinator" },
  "delivery": { "merge": "auto-when-eligible" },
  "verification": { "commands": [], "reviewerRequired": true },
  "communication": { "channel": "auto", "progress": "milestones" },
  "budgets": { "taskUsd": 5, "dailyUsd": 20 }
}
```

The full shape is defined by the JSON Schema shipped with the package. Unknown fields and contradictory settings fail with an actionable error. Secrets appear only as references, never as literal values.

## Models and budgets

- Workers default to `sonnet`. `opus` and `haiku` are also allowed, limited to whatever your account can actually use.
- The coordinator picks the model and worker definition for each attempt: smaller models for narrow inspection, the higher-effort engineer (and then a stronger model) for hard debugging, architecture work, or repeated failures.
- `models.default` is written into every worker definition (agent frontmatter `model`), so it may be a full model ID. The Agent tool only accepts the aliases `sonnet`, `opus`, `haiku` and `fable` as a per-call `model`, so the coordinator omits `model` for the default and passes only an allowed alias to override it; the launch hook denies a full ID. Other full IDs in `models.allowed` can't be chosen per call (they still count for `models.coordinator`).
- `models.effort` (`low` | `medium` | `high` | `xhigh` | `max`, unset = Claude Code's default) sets the workers' reasoning effort (agent frontmatter `effort`) and the coordinator's (`--effort`). An Agent call can't change effort, so it comes from the definitions. `models.effortByRole` (`engineer`, `engineerDeep`, `tester`, `reviewer`, `coordinator`; each optional) overrides it per role, falling back to `models.effort`. `models.coordinator` picks the coordinator session's model (`--model`; must be in `models.allowed`).
- Two engineer definitions are generated from the same template: `minions:engineer` for routine work and `minions:engineer-deep` at `effortByRole.engineerDeep` (default: one level above the engineer's effort, `high` when that is unset). The coordinator uses engineer-deep for hard debugging, architecture work, or a retry after an engineer attempt failed. Both run under the same engineer lease.
- Example, routine engineers at low effort with medium testers, reviewers and coordinator, and a medium-effort deep engineer: `"models": { "default": "claude-opus-5-5", "allowed": ["claude-opus-5-5", "sonnet", "opus", "haiku"], "selection": "coordinator", "effort": "medium", "effortByRole": { "engineer": "low" } }`. Change them with `minions settings` (Models), which regenerates the definitions and offers the coordinator restart.
- Each attempt is capped at 80 turns, and a task replans after 3 repair cycles. These are attempt limits; they don't cancel the task.
- Spend caps are optional and off by default, and only you change them (`minions settings set budgets.<key>` or `/budget` in Telegram). Token caps (`budgets.dailyTokens`, `budgets.taskTokens`) are enforced on any billing, including a Claude subscription. The daily cap counts the coordinator and workers since midnight in `routine.timezone`; the per-task cap counts the task's workers over all its attempts. USD caps (`budgets.dailyUsd`, `budgets.taskUsd`) count the estimate and are enforced with API-key billing only. minions checks before each stage starts, so a running stage can overshoot. You get a notice at 50% and 80% of the daily cap and when a cap stops work; a task at its per-task cap is held for the coordinator to block, split or narrow, or to ask you for more ([design](design/autonomy.md), Decision 15).
- minions tracks completion time, attempts, repairs, human interventions, and available usage per task.

## Other agents (OpenAI Codex)

By default every worker is a Claude Code subagent. minions can also run workers on another agent harness as a separate, sandboxed process: OpenAI Codex CLI. The design is in [docs/design/agent-runtimes.md](design/agent-runtimes.md).

**What this version allows (phase 1, option b).** Codex runs only as a read-only extra reviewer: a project role `codex-reviewer` (contract `gate`, harness `codex`) is added as a stage after the Claude reviewer in one workflow you pick, and both must approve. Engineering, testing, the built-in review and coordination stay on Claude Code, so Claude credentials are still needed. Nothing a Codex worker writes reaches a branch: a gate on a process harness has a review worktree, no edits and no commits.

**Turning it on.** `minions setup` asks "Which agent should do the work?" (Claude Code, OpenAI Codex CLI, or later). Choosing Codex:

1. stores an OpenAI API key (prompted without echo; the same as `minions auth codex`). Use a key of a dedicated OpenAI project with a usage limit: it is billed at API prices;
2. asks for the Codex model (an OpenAI model id your key can use) and writes `harnesses.codex.models`;
3. sets `harnesses.default: "codex"`. It applies only to the roles this version allows on a process harness (project gate roles); every other role stays on Claude Code;
4. adds the `codex-reviewer` role and its stage after the reviewer in the workflow you choose (`default` writes the derived default stages out explicitly, so `verification.reviewerRequired` no longer reshapes it).

Everything goes to the host-only `config.local.json` and is validated before it is written.

**Not available on the host runtime.** A process harness runs only under the `minions-sandbox` isolation helper, which was built into the removed Docker image. The host runtime has no such helper, so it refuses process harnesses and setup does not ask the question; Codex workers cannot run until a host isolation for them exists (see [Security model](#security-model), point 6). The rest of this section describes the design. If a Codex stage is started anyway, it ends without a result (the runner reports it as `blocked` with the exit status), and the coordinator tells you. `minions doctor` (`harness.codex`, `harness.network`) and `minions work probe` in the runtime show the binary, its version and the sandbox self-test.

**Changing it later.** `minions settings` (Agents) has `harnesses.default`, the OpenAI key, and one `roles.<role>.harness` item per worker role. A process harness is refused where this version does not allow it (for example `roles.engineer.harness codex`), with the reason. `minions settings set roles.codex-reviewer.harness claude` keeps the second review but runs it on Claude Code; `harnesses.default claude` (or rerunning setup and choosing Claude) turns the squad-wide choice off. Harness changes need a coordinator restart, which `settings` offers.

**How the coordinator runs it.** For a Codex stage `minions work next` returns `launch: {kind: "run", command: "minions work run <leaseId> --json", ...}` instead of an Agent to spawn. The coordinator claims the stage, runs that command in the background and records the result when it exits (the runner submits the result and records the token usage itself). The runner gives the worker a private clone of the branch, runs it under `minions-sandbox` (Landlock and seccomp: no access to `/state`, the secrets mount or the Telegram bot), enforces a wall clock (`harnesses.codex.timeoutMinutes`, default 60) and checks the result before it is submitted.

## Communication

**Terminal** is the baseline for setup and recovery, and it always works.

**Telegram** uses the minions channel server (`server:minions-telegram`, bundled in the CLI; Claude Code channels are a research preview) with your own bot. No Claude Code channel plugin is loaded. Only paired senders can control the coordinator; unpaired senders are dropped. Pair only yourself, because allowlisted senders can also approve tool-permission prompts. If Telegram is unavailable, the coordinator starts in terminal mode and says why. Each bot can be polled by only one coordinator at a time, so use a separate bot for each project you run at the same time, or one bot for all of them through [telegram-hub](#one-bot-for-every-project-telegram-hub). Managing several projects together (check and upgrade all, a shared budget, one view, restart after a reboot) is designed in [docs/design/multi-project.md](design/multi-project.md), not built yet.

The Telegram channel code (the Bot API client, the access policy and the MCP channel server) lives in its own package, [packages/telegram-channel](../packages/telegram-channel/README.md), which minions bundles into its CLI; `src/telegram` keeps only the minions glue (channel selection, the config mapping and the probe). The package's README has the full option table, pairing, threading rules and limits, and shows how to use the same channel as a Claude Code plugin in a plain `claude` session without minions.

Photos and documents you send are saved in `telegram-inbox/` in the runtime state dir (the newest 200 files of the last 7 days), where the sessions can open them and send them back; the rest of the channel's state stays off-limits to them.

`communication.channel` takes three values:

| Value | Effective channel |
| - | - |
| `auto` (default for new installs) | Telegram (through the minions channel server) when a bot token is stored for the project (`minions auth telegram`); otherwise terminal. Like `telegram`, it falls back to terminal with a reason when the channel server probe fails. |
| `telegram` | Telegram; when it can't start (no token, Claude Code missing or too old, channel server unavailable) the coordinator warns and runs terminal-only |
| `terminal` | Terminal only; a stored token is ignored |

```sh
minions status                            # configured vs effective channel, and why
minions channel set auto|terminal|telegram [--dry-run] [--yes]
```

`channel set` edits the project configuration the install uses (shared `.minions/config.json` or the private config), bumps `configRevision`, validates the result, and never overwrites a file that fails to parse. It doesn't commit: for a shared install, commit `.minions/config.json` yourself. The change is restart-required (`minions down && minions start`). `minions status` also shows the configured and the effective channel.

Turning Telegram on:

1. Create a bot with [BotFather](https://t.me/BotFather) (`/newbot`) and copy its token. Use one bot per project.
2. Store the token: `minions auth telegram` (prompted without echo, or `--stdin`). If the channel is `terminal`, it offers to switch to `auto`.
3. Restart: `minions down && minions start` (installs the plugin and starts the coordinator with Telegram).
4. Pair in the coordinator terminal: DM your bot, then type `/telegram:access pair <code>`, then `/telegram:access policy allowlist`.

#### One bot for every project (telegram-hub)

telegram-hub is a separate local service that owns one bot and gives each project its own topic in your chat with it. Set it up once (`telegram-hub setup`, then `telegram-hub service install`). Then, in each project:

```sh
minions auth telegram --hub        # registers this repository with the hub and stores its key
minions channel set auto           # only if the command says the channel is "terminal"
minions down && minions start
```

If the repository already is a hub project, for example because its app uses telegram-hub, the team must not share that project's topic and key, so the command refuses. Give the team a name of its own: `minions auth telegram --hub --hub-project <name>`, and repeat the option whenever you run the command again. `minions setup` asks for the name, or takes the same option.

There is no bot to create and no pairing per project: only the owner paired with the hub reaches the coordinator. Threads, polls, files, `/sessions`, `/budget`, `/observe`, `/dashboard` and `/update` work as with a bot of its own, and voice messages arrive as text when the hub transcribes them. The key is stored in place of the bot token and protected like one; `minions auth telegram` with a bot token switches back. If the hub is not running, messages wait and are sent when it returns. Agents cannot read `~/.telegram-hub`; if you moved it with `TELEGRAM_HUB_DIR`, keep it outside the directories agents may read.

The minions server can use the same bot, instead of a publisher bot and a group:

```sh
minions auth publisher --hub       # once per Mac: registers the server as "fleet" and starts it
```

Its topic **fleet** takes the fleet commands (`help` lists them) and shows the publish and approval questions with their buttons. A project cannot press or change them: the hub gives a tap only to the project that sent the button, and agents cannot read the server's key. `minions upgrade --server` then needs no group, only that the project itself is on the hub.

The server then no longer serves a Telegram group, so the command first moves every project that has a topic there to the hub, and names it: restart its team if it is running. If one cannot move, the server is not switched; a project whose folder is missing is skipped with a warning. `minions doctor` reports a project that still uses the group; `minions auth telegram --hub` in its repository moves it.

What you receive (the same on every channel). By default the coordinator reports at the feature level:

- acknowledgements of new goals
- a short summary when a user-visible feature or epic is delivered or materially changes, with branch names or links; features that land close together come in one message
- significant blockers and changed plans
- approval requests and high-level questions
- status, when you ask for it (with task-level detail if you want it)

You don't get per-stage updates: engineer, tester, and reviewer hand-offs, repair cycles, task splits, follow-up tasks, and individual merges stay in the backlog, and `/minions:status` (or `minions status`) shows them on request.

The coordinator asks you only about high-level decisions: product scope and goals, architecture direction, security and privacy trade-offs, anything outward-facing, and every capability whose policy effect is `ask` (those still need your explicit approval, as do sensitive-path changes). It makes lower-level decisions on its own, within the task's scope and policy, and records them as backlog notes or decision files. That covers task splits, follow-up tasks, model choice, test fixes, implementation approach, and review nits.

`communication.progress` sets how much it reports unprompted. The value is validated by the config schema.

| Value | Unprompted reports |
| --- | --- |
| `milestones` (default) | Feature-level progress, as described above. |
| `tasks` | Each delivered task with its branch, plus blockers and approvals. |
| `quiet` | Only blockers that need you, approval requests, and high-level questions. Deliveries show up when you ask for status. |

The reporting level never changes what needs approval. The coordinator prompt and skills are generated from the config, so a change takes effect once the plugin is regenerated on the host (`minions init`) and the coordinator restarts.

You won't get tool-call or test-log spam. Every question includes a recommended answer and says what is blocked until you reply. Notifications that fail during a Telegram outage are queued with deduplication keys and resent later; the model is not woken up just to resend them.

The Telegram controls (pause intake, pause new starts, cancel workers, resume, status) also exist as terminal commands that work without Claude.

## Claude authorization

How the runtime's Claude Code gets credentials is a **host-side** setting (`claudeAuth` in
the project's `project.json`, outside the repository). It is never read from `.minions/config.json`
or any repository file, so a cloned repository can't make your Mac run a command.

| Method | What happens |
| - | - |
| `login` (default) | Your existing Claude Code login on this Mac (no key handoff). |
| `api-key` | The host reads a key from a file (`--file`), the macOS Keychain (`--keychain-service`/`--keychain-account`, via `security find-generic-password … -w`), or a host env var (`--env-var`). |
| `helper` | The host runs a fixed argv command (no shell) that prints the key on its last output line. It runs on every `minions start`, on `minions auth refresh`, and every `--refresh-minutes` (default 30) while `minions start` stays attached. If a periodic refresh fails, the old key is kept and a one-line warning is shown. |

For `api-key` and `helper`, the host writes the key to
`projects/<id>/secrets/anthropic-api-key` (directory 0700, file 0600, replaced atomically), so
refreshed keys show up without a restart. The runtime's Claude Code gets
`apiKeyHelper: "cat '<that file>'"` and re-reads the file every 5 minutes. The key is never put in
environment variables, process arguments, logs, or command output. If the key can't be obtained on
`minions start`, nothing is launched and the command exits with `AUTH_REQUIRED`.

`--env NAME=VALUE` (repeatable) adds non-secret runtime environment such as `ANTHROPIC_BASE_URL`.
Values are kept as given: the runtime runs on your Mac, so `127.0.0.1` and `localhost` reach your
local services directly. `minions auth show` masks values after the scheme and host.

**JetBrains Central:**

```sh
minions auth set jbcentral      # shows the plan; asks before applying (--yes to skip, --dry-run to preview)
minions start
```

The `jbcentral` preset runs `central proxy start --ensure-updated --caller agent --return-key` on the
host, and takes `ANTHROPIC_BASE_URL` from `env.ANTHROPIC_BASE_URL` in your host `~/.claude/settings.json`
(only that key is read, only when you pick the preset). If it's missing, run `central add claude`
first or pass `--base-url <url>`.

**Custom helper:**

```sh
minions auth set helper --refresh-minutes 15 -- /usr/local/bin/print-anthropic-key --profile work
minions auth set api-key --keychain-service anthropic --keychain-account "$USER"
minions auth refresh            # re-run the helper / re-read the source now
minions auth show [--json]      # method, source, masked env, key file status, last refresh and the Codex key status; never a key
```

**Headless runs (live checks in a fresh config dir):** when a task needs a live Claude Code run, the
coordinator starts it with `minions coordinator live-run -- <claude args>` (prompt on stdin). The run
gets a fresh, empty `CLAUDE_CONFIG_DIR`, so it loads none of the coordinator's plugins (above all not the
Telegram channel) and cannot take the bot. It is refused while any worker lease is active, and the
worker hooks refuse it to every subagent. `--dry-run` shows the credential path, argv and settings
without a secret.

- `api-key`, `helper`, `jbcentral`: nothing to do. The run's settings get the same apiKeyHelper
  (`cat` of the project's key file); the key is never copied.
- `login`: a fresh config dir has no `/login`, so store a long-lived token once, on the host:

  ```sh
  claude setup-token                          # prints a token (sk-ant-oat01-…); it is valid for about a year
  minions auth set login --headless-token     # paste it at the hidden prompt (or: --headless-token --stdin --yes < file)
  minions auth show                           # "headless token …: ok — oauth-token stored in …"
  ```

  The token is kept in minions' 0600 file store (the host runtime does not use the Keychain for
  tokens, see [The runtime](#the-runtime)) and copied to the project's `secrets` directory (0600). Only `live-run` reads it and
  passes it to its `claude` as `CLAUDE_CODE_OAUTH_TOKEN` (an Anthropic API key stored this way goes in as
  `ANTHROPIC_API_KEY`), never in argv, the coordinator's config, logs or `status`. The worker hooks refuse
  tool calls that name the secrets dir. `minions auth set login --remove-headless-token` deletes it.

**Global default:** `minions auth set <method> … --global` writes `<MINIONS_HOME>/defaults.json`
(`{ "claudeAuth": … }`), which `minions init` uses for new projects. A project's own setting always
wins. The `init` wizard asks the same question (JetBrains Central is offered only when `central` is
on your `PATH`; it is looked up, not run).

`minions doctor` checks the method: for keys, that the key file is present and fresh and that the
helper resolves on `PATH`. Doctor makes no API calls that use tokens.

**Security notes:** a provisioned key is readable by the coordinator and every worker (they run as
your user and need it). Helper commands run on your Mac with your user rights; they live only in
host-side configuration (`project.json`, `defaults.json`), outside the agents' workspace and state.

## Security model

**The agents run as you.** minions has one runtime, the host runtime ([The runtime](#the-runtime)). Earlier versions could also run the agents in Docker; that was removed (decision record: [design/host-only-runtime.md](design/host-only-runtime.md)). What that container gave and the host runtime does not, in plain words:

1. **No wall between the agents and your Mac.** In Docker the agents ran in a Linux VM, as a non-root user, with a read-only system and no access to your home folder, Keychain, SSH agent or Claude settings. Now they run **as you**. The Claude Code sandbox fences their shell commands: it hides your home except the working dirs and blocks writes outside the workspace and state. But Claude's own Read/Edit/Write tools, the minions hooks and anything you approve at a prompt run outside it, held back only by permission deny rules. An agent that gets past those rules can do what you can do.
2. **`coordinator.sandbox: false` means no fence at all.** It is the switch for work that needs more than the workspace (for example developing minions itself). Nothing else holds when it is off; `minions status` and `minions doctor` show isolation as off.
3. **No CPU, memory or process limits.** A runaway test or a fork bomb competes with your own work. `execution.maxActiveTasks` is the only cap.
4. **No offline mode.** The sandbox has a domain allowlist (npm plus `coordinator.allowedDomains`). For shell commands that is stricter than open internet, but an allowed domain can be abused, and nothing turns the network off fully.
5. **macOS only.** The sandbox profile is written for macOS; Linux is not supported until a Linux host runtime exists ([compatibility](compatibility.md)).
6. **No Codex workers.** Process harnesses needed the `minions-sandbox` helper built into the Docker image, so they cannot run now ([Other agents](#other-agents-openai-codex)).

**What you keep:** the agents work in their own clone (your checkout is never touched), approvals are signed on the host, tokens are kept in 0600 files, Telegram runs through the minions channel server, and approved work lands through local integration. Keep `coordinator.sandbox` on (the default), and use minions on repositories and tasks you trust: prompt injection in repository, issue or web content could act on your machine within what the rules above allow.

**Credential handling:**

- Long-lived secrets stay on the host in minions' 0600 file store outside the repository (see [The runtime](#the-runtime), Keychain).
- The host-provisioned Claude key copy in the project's `secrets/` directory stays until you switch back to `login` or uninstall (each `minions start` re-provisions it).
- Configuration holds references only.
- Tokens, environment dumps, and private task payloads are never logged, and logs are kept bounded with predictable secret values redacted.
- Ticket and repository content is treated as untrusted. External commands use argument arrays, never shell strings built from that content.

**Worker isolation and secret masking:**

- **Per-lease read fences.** With the sandbox on, each worker's Bash can read only its own lease files in the state dir: other workers' config dirs (transcripts), logs, run records, submissions (each lease submits into its own results subdir) and scratch dirs are denied, as are the coordinator sessions' config dirs and the secrets dir. A sibling's environment is out of reach too (`ps eww <pid>` fails: the sandbox shows process info only within the same sandbox). Workers' file tools are kept out of the state and secrets dirs by the plugin's file hook. An integration test (macOS) runs these probes against Claude Code's real sandbox profile (sandbox-runtime 0.0.81, as bundled with Claude Code 2.1.311); rerun it after a Claude Code upgrade.
- **What a worker still holds.** A role granted a secret (`minions secrets grant`) has that value in its own environment and can use or print it. Every worker prompt says never to print a secret or an environment dump (`env`, `printenv`, `set`, `ps e`); masking is the backstop.
- **Value masking.** Every known value of 8 bytes or more (owner secrets, the Claude API key, the Telegram bot token, the headless login token), plain and JSON-escaped, base64 (standard or URL) or percent-encoded, is replaced by `[REDACTED]` before it is stored or sent: in `work submit`, again when the dispatcher records the result (it adds the finding `runtime: masked N secret value(s)`), in the output tail kept when a worker exits, and in outbound Telegram text.
- **What masking cannot catch:** a value a worker derives or re-encodes in a way the runtime cannot know (split, reversed, hashed, encrypted, a token minted with it); values under 8 bytes (`minions secrets set` warns and stores them anyway); anything a worker reads elsewhere while the sandbox is off; and values committed to the repository (nothing scans commits).
- **The isolation line.** `minions status` shows `isolation: on`, or `isolation: OFF` in red with the cause: `coordinator.sandbox` is false, or `coordinator.unsandboxedCommands` or `coordinator.sshHosts` is set (those commands run outside the sandbox, so the fences do not hold for them). `minions doctor` reports the same as its `isolation` check. With the sandbox off, a worker's Bash runs as you and can read every file and every same-user process environment, including its siblings'; only masking remains.
- **What you can do.** Keep `coordinator.sandbox` on (`minions settings set coordinator.sandbox true`), keep `unsandboxedCommands` and `sshHosts` empty or narrow, grant each secret only to the roles that need it, and use values of 8 bytes or more.

There is no default production credential injection and no deployment authority.

## The runtime

Every project runs in the host runtime (`"runtime": "host"` in the project's `project.json`, written by `minions init`). A repository can't change it: `.minions/config.json` has no such field, and the strict schema rejects it. A project created for Docker by an earlier version is refused with the migration steps (`INCOMPATIBLE_RUNTIME`; see [design/host-only-runtime.md](design/host-only-runtime.md#migration-of-a-docker-project)).

- **Separate clone.** Agents never touch your checkout. Their clone, worktrees, backlog and runtime DB live under `<MINIONS_HOME>/projects/<id>/host/{workspace,state}` (0700), seeded from a Git bundle of the committed base branch. `minions import` refreshes it; `minions pull` fetches `agent/*` into `refs/remotes/minions/*`. A project with `layout: "checkout"` ([design](design/minions-server.md#layout)) has worktrees of your repository there instead of a clone; your git config is never written and your hooks never run. With the sandbox on, their shell commands cannot read or write your working tree; in its git directory they can read everything (all branches and stashes) and write only new objects, `agent/*` branches and their own worktree's state. The path of such a repository must not contain `*`, `?`, `[` or `]`. After you move that repository, run `minions init --attach` in the new place. The project's verification commands run under a macOS sandbox profile: they can read the git history but not your working tree, credentials or other minions data, and write only their own worktree and temporary dirs, so a test that needs `/tmp`, Docker or another Unix socket, or `ps` fails there. Without a working profile nothing is verified or landed (`minions doctor`: `verification.sandbox`).
- **Commands run directly.** `start`, `status`, `pause`, `resume`, `work publish|approve` and the coordinator run on the host through a generated `minions` shim (`host/bin/minions`) that pins `MINIONS_RUNTIME=host` and the paths. They get an allowlisted environment (locale, terminal, proxy/CA variables and `CLAUDE_CONFIG_DIR` from your shell, unless one is recorded; cloud tokens, `ANTHROPIC_API_KEY`, `SSH_AUTH_SOCK`, `GIT_SSH_COMMAND`, `NODE_OPTIONS` and the like are dropped). The coordinator runs in a dedicated tmux server (`tmux -L minions-<id>`), never your default one; `minions down` kills that server. `tmux attach` hint: `tmux -L minions-<id> attach -t coordinator`.
- **Claude Code is started without your settings.** The coordinator runs `claude --setting-sources= --strict-mcp-config`: no user (`~/.claude`), project or local settings (so no hooks, MCP servers, plugins, permission rules or sandbox exclusions from your setup or from the repository's `.claude/` / `.mcp.json`) and no MCP servers. Only minions' own `--settings`, its plugin, and any managed (admin) settings apply. Your login still works (credentials are not settings). The repository's `CLAUDE.md` is not auto-loaded; the coordinator is told to read it. The permission mode is `coordinator.permissionMode` (default `auto`; `bypassPermissions` only from your local config).
- **Sandbox.** Claude Code's sandbox is on by default (`autoAllowBashIfSandboxed: true`: a command that stays inside the sandbox runs without a prompt; `allowUnsandboxedCommands: false`, `failIfUnavailable: true`). `minions settings set coordinator.sandbox false` (local config only, a loosening change) turns it off for fully unattended work that needs more than the workspace, such as developing minions itself; commands then run as your user with your full access, and only the permission deny rules below still apply. Bash commands of the coordinator and workers may write only to the agents' workspace and state (tool caches such as npm, corepack, pip, Go and `XDG_CACHE_HOME` are redirected into the state dir). `permissions.blockReadsOutsideWorkingDirectories` hides your home directory from them and from the Read tool, except the agents' own dirs, your global git config, toolchain dirs (PATH entries, nvm/volta/rustup/…) and the parts of `~/.claude` Claude Code needs. On top of that, credential, browser, mail and shell-history locations (`~/.ssh`, `~/.aws`, `~/.claude.json`, `~/Library/Cookies`, browser profiles, …), the whole minions data root (except this project's workspace, state, shim, config and plugin), other projects, and tmux's socket directory are denied, and no Unix sockets are reachable. Network: the npm registry and `coordinator.allowedDomains`; other hosts prompt (unless the sandbox is off). SSH needs `minions settings set coordinator.sshHosts <user@host>` (local config only, owner only): `ssh`, `scp` and `rsync` to those hosts then run outside the sandbox with your SSH keys, without a prompt, for the coordinator and workers. The sandbox also blocks the GPU (Metal/MPS; no sandbox setting opens it): `minions settings set coordinator.unsandboxedCommands "uv run python -m train *"` (local config only) lets calls matching those patterns run outside it, as your user. Shell startup files, `~/.gitconfig`, `~/Library/LaunchAgents`, `~/.claude`, the workspace's `.git/config`/hooks and `.claude`/`.mcp.json` files are not editable. Git is allowed only as specific subcommands (no `git config`, `git -c`, remotes or push); repository verification commands get an allow rule only when they are plain commands (no globs, operators, quotes or shells).
- **Git outside the sandbox.** minions itself runs git in the agents' clone outside the sandbox (import refresh on `start`, `export`, `work publish`). Those calls neutralize the clone's config: hooks, fsmonitor, pager, askpass and ssh commands off, credential helpers reset, only https (and local bundles) as transports, every clean/smudge filter emptied, `core.worktree` pinned, no submodules, no system config. Bundles are copied through host-owned dirs (`host/transfer`) without following symlinks; the hooks' log lives in `host/logs`.
- **Keychain.** Sandboxed commands can still reach the Keychain service, and items created by `security` trust `/usr/bin/security`. So minions stores tokens in its 0600 file store (sandbox-denied), and `minions start` moves existing minions Keychain items of every project there.
- **Claude authorization.** `login` uses your existing Claude Code login on this Mac. `api-key` / `helper` / `jbcentral` write the key to `projects/<id>/secrets/anthropic-api-key` (0600) and the coordinator gets `apiKeyHelper: "cat '<that file>'"` (see [Claude authorization](#claude-authorization)).
- **Tools.** You install `tmux` (`brew install tmux`), Claude Code (`npm install -g @anthropic-ai/claude-code` or `brew install --cask claude-code`), Backlog.md (`npm install -g backlog.md@1.54.0`) and `git`. `minions doctor` checks their versions.
- **Telegram.** The coordinator uses the minions channel server (bundled in the CLI), not a plugin from your own Claude Code setup, which the runtime doesn't load.

**Residual risks**

- Hooks of the minions plugin, `apiKeyHelper`, and the Read/Edit/Write tools run outside the sandbox; they follow the permission rules above, and anything you approve at a prompt runs as you, with your full access.
- With the `login` method, Claude Code's own OAuth credentials are in your Keychain, and sandboxed commands can reach the Keychain service: an agent able to run `/usr/bin/security` may be able to read items that trust it. minions denies `security` at the permission layer (best effort, not a boundary).
- The sandbox's network filter works on host names: allowed domains such as `registry.npmjs.org` can be abused for exfiltration (for example domain fronting).
- The filter neutralization for git runs just before each git call; an agent racing a new filter driver into the clone's config in between is not fully excluded (the sandbox and permission rules deny writes to that file).
- Everything the sandbox allows (workspace, state, network to npm, running your toolchains) happens as your user with no CPU, memory or process limits. Managed (admin) Claude Code settings still apply and could loosen the policy.
- **Uninstall.** `minions uninstall` stops the tmux server and keeps `host/` (workspace and state); `--delete-data` deletes it.

## CLI reference

The full command reference is in [docs/cli.md](cli.md). `minions help --all` prints the same grouping: the primary commands from [Everyday use](#everyday-use), advanced commands for single steps and fine-grained control, and internal commands used by the coordinator, workers, hooks and the runtime. Every command supports `--json`, and mutating commands support `--dry-run`.

## Update from Telegram

Send `/update` in the Telegram chat of any project. It updates minions and every project on the machine. Only the paired owner can send it. The gateway handles it without a model, and it needs no publisher bot and no host service. You get one line that it started and one report at the end; a second `/update` meanwhile answers what the running one is doing. The steps run in a separate process on the host, so they survive the restart of the gateway:

1. **Pull and build**, by how the CLI was installed:

| Installed with | What `/update` does |
| - | - |
| `npm install -g <checkout>` or `npm link` (a link) | Fetches the checkout's upstream and the agents' landed work (as `minions pull` does), fast-forwards your base branch to the commit that has both, and builds it (`npm ci` first when `package-lock.json` changed) |
| `./install.sh` (packed) | Builds, packs and installs again as `install.sh` does: from the registered minions checkout as it is, else from a fresh clone of the GitHub repository's default branch |
| A git URL | `npm uninstall -g minions`, then `npm install -g <the same URL>` without the old commit. npm does not record a branch name, so this takes the default branch |
| Anything else | Nothing: the report has the command to run by hand |

2. **Upgrade every running project** with `minions upgrade` in the minions home. It drains the workers itself, so `/update` does not wait for idle projects. Stopped projects are skipped.
3. **Check** that every coordinator that ran before is healthy again within 5 minutes. If the build or install fails after the old CLI was backed up, or a coordinator stays unhealthy, the previous CLI is restored and the projects are upgraded back onto it. For a linked checkout only `dist/` is restored; the pulled commits stay.
4. **Report**: old and new version, the commits brought in (linked checkout; at most 10 are listed), projects, duration, or why it stopped, failed or was rolled back.

**When the pull is not clean, nothing is built.** `/update` never forces, stashes, merges or rebases. If your branch, its upstream and the agents' work have diverged, an uncommitted change to a tracked file is in the way, or the checkout is on another branch, it leaves the checkout as it was and reports the command to run. An upstream that cannot be reached (for example an SSH remote: the updater has no ssh-agent) is named in the report, and the update goes on with the agents' work.

**Your `/update` approves the agents' commits.** They are built and run on your machine without another review, as if you ran `minions pull` and `npm run build`. No tests run before the switch: the build must succeed, and the rollback covers a CLI that breaks the runtime.

**If an update is interrupted** (a reboot, a crash), send `/update` again: it finishes or rolls back the interrupted one and reports. If no chat answers because the CLI is gone, install the newest backup by hand: `npm install -g <minions home>/manager/cli-backup/<newest>.tgz`. The log is `<minions home>/service/update.log`.

**`update` in [General](#one-telegram-group-for-every-project)** takes the same steps with three differences. It records an upgrade request, which the host service applies once no project has a running worker, drain or integration; `sleep <project>` lets a busy team finish, and Not now under the question about the request cancels it while it waits. It pulls nothing: a linked checkout is built as it is, and the report says when your base branch is behind `minions/<base>`. The report arrives in General. With a request open or an update running, `update` only answers its state. Chat is answered during the update, and a `sleep` or `wake` sent meanwhile finishes after it. A sleeping project is neither waited for nor started; it gets the new version on `wake`.

If you write "update" in plain words in a project's chat, the coordinator answers that you should send `/update`. The version you run must already have this feature, so the first upgrade to it is by hand: `minions pull`, `npm run build` in the checkout, then `minions upgrade --all`, or `minions upgrade` outside a repository.

**Upgrade requests.** With the [publisher service](#publishing) installed, a request recorded with `minions settings requests add upgrade` still works: the service applies it once no project has an active worker or a running integration, with the same build, check and rollback, and reports through the publisher bot. Agents can write such a request, so it builds a linked checkout as it is and pulls nothing.

## Recovery, upgrades, and uninstall

When something breaks (Claude auth expired, the coordinator died, a stuck lease, Telegram pairing or polling, token problems, a failed upgrade), see the [troubleshooting and recovery guide](troubleshooting.md) for the exact command for each case.

- **State backup and restore.** `minions export --state [file]` writes a backup of the runtime state (backlog, notes, worker briefs and results, and a consistent snapshot of the runtime database) as a tarball with a checksummed manifest; it never contains tokens, the Claude key or the Claude login. `minions import --state <file>` validates it and restores it into the running runtime (for example a freshly started project); it is refused while workers or the coordinator are active unless `--force`, and the replaced state is kept under `pre-restore/`. See [docs/troubleshooting.md](troubleshooting.md#before-risky-steps-back-up-the-runtime-state).
- **Restart and recovery.** `minions start` reconciles sessions, branches, leases, and completed external actions before it retries anything, then attaches to or relaunches the coordinator. If a worker fails, its worktree and a recovery record are kept. minions never cleans up worktrees it doesn't own.
- **Worktree cleanup.** The dispatcher removes a task's worktrees by itself once the work has landed, and works off older leftovers one at a time. It keeps a worktree that is in use, has uncommitted or untracked files (ignored files such as `node_modules` do not count), holds unmerged commits, or was not created by minions; `minions status` lists those with their size and the reason. Branches are never deleted, except landed ones in a `layout: "checkout"` project, and a reopened task gets a new worktree from its branch.
- **Upgrades.** `minions upgrade` moves the runtime onto the installed minions package without losing progress. By default it drains: it pauses new starts, asks running workers to commit their work in progress and hand back, waits up to `--timeout` seconds (default 1800), and aborts with starts resumed if workers are still running. `--now` releases the workers still active instead (they are reported as interrupted and re-dispatched). It then regenerates the derived files (the plugin and the minions shim), resumes starts and restarts the coordinator with recovery. When the terminal coordinator is in the middle of a turn, the upgrade first waits for the turn to end, at most 10 minutes and with starts still paused, then goes on and says so (`--now` does not wait; `minions settings restart` waits too, `minions down` does not). Before it restarts the coordinator it also stops the project's detached session supervisor and autopilot dispatcher (only the processes their locks name, checked by pid, start time, boot and command line), so the restarted coordinator starts them again on the new build; it then reports whether they are back (step `helpers-check`). The workspace and state are never removed and the repository is never re-cloned. `--dry-run` lists the steps and `--json` prints the result. The restarted coordinator starts with a fresh context (see routine context resets above) and the trimmed tool set; open coordinator sessions have already ended their turn for the drain and resume with a notice. `minions doctor` warns about a stale plugin. In a minions checkout it also brings the installed CLI up to date (`--rebuild-cli` allows the rebuild) or prints the command to do so; `--from-container` (the name is historical) fast-forwards a host branch from the runtime's base first. Details: [docs/compatibility.md](compatibility.md#upgrading-minions-upgrade). A supervisor or dispatcher that finds the runtime config unloadable after the CLI or the config revision changed under it also exits by itself and is started again on the installed build.
- **Upgrade note: host-signed approvals (runtime DB schema 3).** Approvals recorded before this upgrade were unsigned and no longer count. Tasks that were waiting for approval stay `awaiting-human` after the upgrade: approve each again **on the host** with `minions work approve <taskId> --head <sha>`, then run `minions work publish <taskId>`. See [Host-signed publication approvals](design/autonomy.md#removed-designs). Deferred in v0.1 (not implemented; `minions doctor` lists it as unavailable): the upgrade plan and schema/config migration, which would produce a plan, back up the config, migrate schemas deterministically, preserve your overrides, detect edits to managed files, mark running workers stale when behavior changes, and never turn on new authority.
- **Uninstall.** Removes only the files and owned blocks recorded in the manifest that are unchanged since minions generated them. Backlogs, decision records, worktrees with work, credentials, and the runtime data (`host/`) are kept. Deleting data is a separate, explicit step. A private uninstall leaves the repository unchanged.
- **Interrupted operations.** Rerunning `minions upgrade` finishes an interrupted upgrade (it remembers a pause it made). Recovery from an install/upgrade journal is deferred in v0.1.

## Out of scope for version 1

- Deployment automation, which is disabled
- Cloud hosting, a dashboard, and automatic recovery after a reboot
- Strong isolation between workers (they share one runtime; see [Security model](#security-model))
- Native Jira, Linear, and other enterprise tracker connectors (these are extension points)
- An offline (no-network) mode
- Native macOS or iOS builds that need more than the sandbox allows
- Experimental Claude Code agent teams

## License

MIT — see LICENSE. Note that Claude Code, which you install yourself, is distributed under Anthropic's own terms and is not covered by this license.
