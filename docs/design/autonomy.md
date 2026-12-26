# Autonomy: automatic flow, coordinator-owned control, Telegram threads and polls

Status: **owner direction (2026-10-31); phases 1 to 5 built on branch `autonomy`, not yet run live.** This document supersedes the parts of
earlier designs it names under [Reversed decisions](#reversed-decisions).

Owner direction (2026-10-31, after a minions-on-minions run was too slow and too expensive):

1. **Automatic flow.** Tasks move between dev, review and merge without the coordinator on a normal day. The
   coordinator is needed only for exceptions.
2. **The coordinator has full control.** It sets up projects, uses the owner's secrets, defines worker profiles (roles) and
   flows (workflows), assigns a flow per task with a default for the rest, and changes any of it live: "remove the
   tester from the flow" takes effect on the next stage, without a restart and without the owner.
3. **Telegram: threads and polls.** Replies carry their context to the coordinator, the coordinator answers in the
   thread, and it can ask a multiple-choice question as a native poll and get the answer back.
4. **Context management by thread.** Each Telegram thread gets its own coordinator session; a new thread gets a new
   session.

The owner trusts the coordinator with this ("I believe in it, and think it should turn out to be safe"). Safety
therefore comes from an audit trail, undo and notices, not from owner confirmation of each change.

## Phases

| Phase | What | State |
| - | - | - |
| 1 | Autopilot dispatcher: deterministic stage loop with headless workers | built, verified live; the only dispatch path (Decision 10) |
| 2 | Control layer, flows with `ci` / `merge` ends, live workflow edits mid-flight | built |
| 3 | Owner secrets granted per role, and the coordinator's plain `env` | built (`verification.secrets` for the integrator: not yet) |
| 4 | Telegram: reply context end to end, threaded replies, native polls | built |
| 5 | Thread sessions: one coordinator session per Telegram thread | built |
| 6 | New projects: `minions setup` in an empty directory creates the repository; the coordinator does the rest | built |
| 7 | Telegram-approved publishing: the coordinator proposes, a host publisher with its own bot pushes after the owner's tap (Decision 17) | built, not yet run live |
| 8 | Long-running jobs (work kind `job`), a `blocked` planning outcome with the owner's compute poll, idle-with-open-goals metrics (Decision 18) | jobs part 1 built (18.1: spec, detached run, limit, exclusive, reattach, collect, `work job`); blocked planning and the compute poll built (18.2; an answer creates the job task and queues its job, overnight with the window start as not-before); idle metrics built (18.3) |

## Decision 1. The autopilot dispatcher

A deterministic node process, `minions work dispatch` (hidden; `minions work autopilot status` shows it), runs the
stage loop the coordinator runs by hand today:

```
loop:
  report = scheduler.next()                     # same checks as `work next`
  for each runnable stage within limits:
    claim it (claimWithBrief)                   # same checks as `work claim`
    spawn a headless worker for the lease
  on worker exit:
    record (recordSubmitted)                    # same checks as `work record --submitted`
    decision = recordDecision(...)              # src/runtime/advance.ts
    decision != null -> hand it to the coordinator (inbox / outbox `decision` item), do not retry blindly
```

- **Everything goes through the existing functions.** Claim, brief, record, the stage machine, QA insertion, repair
  cycles, CI gates, publication and local integration stay in `Scheduler`; the dispatcher only replaces the
  coordinator's turns between them. `recordDecision` (src/runtime/advance.ts) says exactly when a human-level judgement
  is needed; those are the coordinator's exceptions.
- **One correction.** An `invalid` result with `correctionAllowed` gets one automatic correction run (the same lease,
  a resumed worker with the errors) before it becomes an exception, as the coordinator does today.
- **Headless workers.** A stage runs as `claude -p --plugin-dir <fresh plugin> --agent minions:<role>` in the lease
  worktree, in a fresh `CLAUDE_CONFIG_DIR` with the task-96 headless credential (src/runtime/headless.ts), no
  channel (`--strict-mcp-config`), stream-json output for usage, and `--max-turns` from the role. The prompt is the
  lease marker plus `worktree:` line, exactly what the coordinator sends today.
- **Live roles.** The plugin is generated from the *current* effective config for each spawn (into the run dir), so
  a role, prompt, model or tool change takes effect on the next stage. No coordinator restart.
- **Guards without `agent_id`.** A headless worker is its own main thread, so hook inputs have no `agent_id`. The
  dispatcher sets `MINIONS_WORKER_LEASE=<leaseId>` and `MINIONS_WORKER_ROLE=<role>` in the worker env; hooks treat
  either `agent_id` or `MINIONS_WORKER_LEASE` as "a worker" (pre-bash, pre-file, drain, Telegram). The pre-filter
  shell snippets test the variable as well, so a headless worker never takes the fast "coordinator" path.
- **Process model.** Each worker is supervised by the same code as process harnesses and sessions
  (runner/supervise.ts: own process group, wall-clock timeout, SIGINT/TERM/KILL). A run record per lease
  (`<state>/run/dispatch/<leaseId>.json`) lets a restarted dispatcher reap orphans and recover leases.
- **Lock and start.** Meta row `dispatcher_lock` (same liveness rules as the supervisor lock). The coordinator
  wrapper always starts it (and restarts it when the lock is stale; Decision 10).
- **Capacity.** `execution.maxActiveTasks`, `execution.maxByRole`, the budget, pause and drain are honoured because
  they are checked by `next` and `claim`.
- **Exceptions.** A decision is stored as an outbox `decision` item (session = the task's session when sessions are
  on, else the coordinator) and as a `dispatch-decision` event, so the coordinator's next turn sees it in
  `minions status`. The dispatcher never starts work on a task that has an unhandled decision; the coordinator
  clears it by acting (`backlog update`, ...) or with `minions work autopilot resume <taskId>`.

## Decision 2. Flows (workflows) as coordinator-owned config

Workflows exist (roles-and-workflows.md D5): named stage lists, per-task `--workflow`, a `default`. What changes:

- **The coordinator edits them itself, live** (Decision 3): `minions control set workflows.docs '["engineer","reviewer"]'`
  or `minions control set workflows.default '["engineer","reviewer"]'`. The scheduler already re-reads workflows per
  command; with the dispatcher's fresh plugin per spawn nothing else needs a restart.
- **Explicit end stages.** A flow may end with `ci` and/or `merge`:
  - `ci`: the stage before it may complete only with green required checks (today `verification.ciAuthority`), and
    the delivery waits for CI.
  - `merge`: the flow lands the work (local integration or PR auto-merge per `delivery.*`). A flow without `merge`
    stops at `delivered` (the owner or the coordinator merges).
  These are pseudo-stages: they run no worker, they select the existing delivery behaviour per task. A flow without
  either keeps today's behaviour (delivery from `delivery.*`).
- **Invariants stay, but are config.** The "gate after the last committing stage" and "QA tester inserted for risky
  changes" rules are on by default and can be turned off by the coordinator (`verification.reviewerRequired`,
  `verification.qaInsertion`), because the owner asked for full control.

## Decision 3. The control layer

A new config layer, **control**, owned by the coordinator:

```
mode defaults < project < local (host) < control (coordinator) < session
```

- **Storage:** `<state>/control/overlay.json` (a partial config, deep-merged; `unset` removes a key from it) plus a journal
  `<state>/control/journal.jsonl` (one line per change: revision, time, actor, reason, key, before, after).
- **Commands (runtime and host):**
  - `minions control show [--json]`: the overlay, its revision, and the effective value of every changed key.
  - `minions control set <key> <json-value> --reason <text>`: any config key (dot path; arrays and objects as JSON).
  - `minions control unset <key> --reason <text>`.
  - `minions control apply --file <f> --reason <text>`: a partial config, merged at once (roles plus workflows in one
    change).
  - `minions control log [--limit n]` and `minions control undo [<revision>]`.
- **Validation:** the merged config is validated by the same schema (`validateConfig`) before the write; an invalid
  change is refused with the field named. Writes are atomic and serialized by a lock file.
- **Effect:** the runtime merges the overlay on every config load (each CLI command is its own process), so `live`
  settings apply on the next command. The dispatcher re-reads it each pass and builds a scheduler on that config.
  The host does not bake the overlay into `runtime/config.json` (an `unset` or `undo` would then not revert), so
  coordinator-launch settings set here apply only where the runtime renders them.
  Restart-class settings (coordinator prompt, launch args, container mounts) are applied by the host the next time it
  resolves the config; `control set` says so in its response (`appliesOn: "next-command" | "next-stage" |
  "coordinator-restart" | "container-recreate"`) from setting-classes.ts.
- **No owner confirmation.** Every change is applied at once and journaled; a change to a `host-owned` key (policy,
  capabilities, delivery, sandbox, permissions) queues an outbox `notice` so the owner sees it in the digest. Undo is
  one command.
- **Roles (worker profiles)** are config like any other key: `minions control set roles.researcher '{...}'` with an
  inline `promptText`. The `config roles propose/apply` flow stays for the host but is no longer needed.

## Decision 4. Owner secrets and the coordinator's env (revised 2026-10-31, owner)

The first build let the coordinator store secrets itself. The owner wants secrets to be theirs only, with plain
variables the agents may change kept apart:

- **Secrets are set only on the host** (`minions secrets set <NAME> [--role <r>]...`, value from a hidden prompt or
  `--stdin`; `grant` / `revoke` / `remove`). The value goes into `<project>/secrets/env/<NAME>` (the host-provisioned
  secrets dir, mounted read-only into the container); a value-free manifest `<project>/runtime/secrets.json` holds the
  grants. The coordinator lists names and grants (`minions secrets list`) and asks the owner for what it needs.
- **A grant names worker roles**, not tasks: the dispatcher puts a secret into the env of each worker of a granted role
  and of no one else. A granted secret without a value refuses the launch.
- **Who can read a value.** Host runtime: the sandbox denies the secrets dir to every agent's Bash and the permission
  rules deny it to the file tools; only the unsandboxed dispatcher reads it. Docker: the file tools are denied, but the
  coordinator and workers share one uid, so a Bash read is not blocked (as for the other mounted tokens). In both, the
  worker that receives a secret can read it: that is what it is for. A broker (a git credential helper, an auth proxy)
  would keep a credential out of the worker's env; not built.
- **A grant trusts the role.** The coordinator owns role prompts (Decision 3), so it can change what a granted role does
  with the secret. Grant to roles whose use of it you accept.
- **`env`** (config, live, coordinator-owned through `control`): plain variables of the dispatcher's claude workers,
  visible in config and the journal. Names that minions sets or that change what programs run (`NODE_OPTIONS`,
  `GIT_*`, `LD_*`, `PATH`, proxies, ...) are refused, because the workers' unsandboxed hooks inherit the env. Owner
  secrets win over `env`; minions' own variables win over both. Process-harness workers get neither yet.

## Decision 5. Telegram threads and polls

Built on the minions channel server (src/telegram/channel, task-67), which the host runtime already uses.

- **Reply context.** Inbound notifications carry `reply_to_message_id`, `reply_to_text` and `quote` (built). The
  router forwards them to the session (`coordinator send --reply-to-text`), and sessions see them in the inbox
  message header.
- **Threaded replies.** The coordinator's `reply` defaults `reply_to` to the message it is answering (the last
  inbound message of the thread) when none is given.
- **Native polls** (reverses telegram-decisions.md D2 "buttons over polls" at the owner's request): a `poll` tool
  `{question, options[2..10], multiple?, reply_to?}` sends a non-anonymous `sendPoll` and returns `poll_id` and
  `message_id`. The server polls `poll_answer` updates; an answer from the owner becomes a channel notification
  `"[poll answer] <question>: <option text(s)>"` with meta `poll_id`, `option_ids`, `reply_to_message_id` = the
  poll message. `close_poll {poll_id}` stops it. Polls are stored in the channel message map so the answer reaches
  the session that asked (Decision 6).

## Decision 6. Thread sessions

- A **thread** is a reply chain: its id is the message id of its root. A message that replies to a message of a
  known thread joins that thread; a top-level message (no reply) starts a **new thread**.
- Each thread gets its own session `thread:<rootId>`; a new thread gets a new
  session. Task sessions stay (`task:<id>`); a thread that creates or discusses a task keeps talking to the owner,
  and the task's decisions are posted as replies into the thread that created the task.
- Thread sessions close after `coordinator.sessions.threadIdleMinutes` (default 240) without traffic; a later reply
  into the thread reopens it with its handoff note.
- **Always on** (Decision 22; first "on by default with Telegram", owner, 2026-10-31): the `coordinator.sessions.enabled`
  key is gone. Terminal-only projects run the supervisor's task and `general` sessions too, next to the terminal
  session.

## Decision 7. The gateway: no router model (owner, 2026-10-31)

A resident router model collects every message and gets messy. With Telegram, the wrapper
runs `minions telegram gateway` instead of a router claude (the router claude, its prompt and skill are gone):

- **Inbound, deterministic first:** a reply goes to the session of the message it replies to (tg_messages), a poll
  vote to the asking session (and answers its question), a named task to its task session.
- **A new top-level message gets a fresh thread session.** Its first step is the sessions index: when the message
  continues an open session, `minions coordinator handover <key>` moves the message, the thread's Telegram messages and
  its pending items there and closes the new session; otherwise it sets its topic (`coordinator topic`) and answers.
  An ambiguous message (a reply to a message of several sessions, several tasks named) is handled the same way, with
  the candidates named.
- **The sessions index** `<state>/sessions/index.md` (and `minions coordinator sessions`, `/sessions` in the chat):
  every open session and those closed in the last day, with topic, last activity and first owner message.
- **Outbound without a model:** the gateway sends each due outbox item as a reply in its session's thread, a question
  with options as a poll, and the due digest; it acks and records each in tg_messages. A failed send stops the round
  (the item's retry backoff applies).
- Window 1 of the tmux session shows the gateway's log; window 0 is the terminal session (Decision 22). Without
  Telegram there is no gateway.
- **One Telegram setup for both runtimes** (owner, 2026-10-31): Docker uses the minions channel server too (`minions`
  on PATH in the container, the token from the mounted file); the official plugin, its install, probe and user-scope
  handling are gone. Pairing is `minions telegram access pair <code>` on the host in both runtimes.

## Decision 8. Local only (owner, 2026-10-31)

minions supports only local development: talking to a remote and to GitHub is a separate concern it does not handle.
Approved work lands on the local base branch through the local integrator (`delivery.merge: auto-when-eligible`) or
the coordinator's own merge; the owner exports branches with `minions export` and pushes them. Removed: branch and
pull-request delivery, PR auto-merge, CI awareness and the CI gate, GitHub intake, the pre-claim base sync from origin,
the GitHub token, credential helper and gh wrapper, the guided GitHub setup, the capabilities `git.push`, `pr.create`,
`pr.review` and `pr.merge`, and the upgrade's origin mode. Host-signed approvals stay for the local integration (scope
`merge` only). Configs that still carry the removed keys load: the keys are dropped, and an `auto-when-eligible` that
came with branch or pull-request delivery becomes `disabled`.

## Decision 9. Removed the host manager, change requests and the setup assistant (owner, 2026-10-31)

The coordinator talks to the owner through the minions Telegram channel and owns the configuration through the control
layer, so the host manager bot (with its assistant, service and tokens), config change requests, the config history,
role proposals (`minions config roles`), the setup assistant (`minions setup assist`) and the interactive settings menu
are gone. Merge approvals are signed in the host terminal (`minions work approve`; since Decision 27 also from Telegram). One request kind stays: `upgrade`
(`settings requests add upgrade` in the runtime since task-144.6, `settings requests` and the hidden `settings requests mark`), which the
self-update script reads and marks. `settings set` and `settings restart` are host-only; a `coordinator-restart` key
applies at the coordinator's next context reset. Old databases keep their `change_requests` and `role_proposals`
tables; rows of the removed kinds are never listed. A manager service installed earlier (launchd agent or systemd
user unit running `minions manager run`) and the stored manager tokens are left in place: remove them by hand.

## Decision 10. The autopilot is the only dispatch path (owner, 2026-10-31)

After the live check of phase 1, the dispatcher runs every stage, always; the wrapper always starts it. The coordinator
plans, files and updates tasks, tunes the config (`minions control`) and handles held decisions
(`minions work autopilot status|resume`); it never claims, spawns, records or releases a worker, and the pre-agent
hook denies every `minions:*` Agent call. Removed: `dispatch.mode` (an old config's value is dropped), `work advance`,
the coordinator's dispatch flow in its prompt and skills, the Stop guard's push to dispatch runnable work (only holds
keep the coordinator or a task session going), the context-reset barrier (`coordinator.contextReset.barrierTokens`,
dropped as well), task sessions opened or nudged for runnable stages (a task session is opened for a hold or an owner
message about its task), and the routine's runnable, unvalidated, split and awaiting-human wake reasons (each of those
is a hold now). `work claim|record|release` stay as primitives; the recover skill uses the last two for leases left
from before this decision. Process-harness roles run through the dispatcher's `minions work run`, as before.

## Decision 11. Two modes (owner, 2026-10-31)

The owner runs `minions init`, picks a mode and works; nothing else is set up per project. The three init profiles
differed in details nobody tuned, and the only real question was who merges: the agents or the owner. So there are two
modes, `independent` and `supervised`, and the mode is a required choice (no default, never from `defaults.json`):
`--mode` or the first wizard question, and a non-interactive init without it fails.

- **independent**: the team runs the project. Docker, Telegram with thread sessions, the routine with a 09:00 digest,
  local integration, `architecture: decide`, budgets ($20 a day, $5 a task). Policy allows everything except deploying;
  a short list of truly dangerous paths (agent and minions configuration, `CLAUDE.md`/`AGENTS.md`, git hooks, CI
  workflows) still needs the owner's signed approval before landing.
- **supervised**: the owner reviews and merges all code, so `base.merge` is the only extra deny and the agents may
  experiment; the prompt asks them to raise hard-to-review changes (dependencies, migrations, CI, broad refactors) and
  anything unclear with the owner. Host runtime, terminal, one coordinator, `architecture: propose`, no budget.

The mode is chosen at `init --mode`; the keys it decides can be changed one by one with `minions settings set`,
except `sensitivePaths` and `coordinator.sessions` (edit them in the project config) and the visibility, which is fixed
at install. (`minions mode set` was removed: [smaller-minions.md](smaller-minions.md#removals-round-2), R9.)
Answers that are the same for every project (Claude auth, the git identity of agent commits, the owner's
Telegram id, which pre-allowlists a new bot) live in `minions defaults`, so init asks none of them. The mode only
chooses the runtime of a new project; an installed project keeps its runtime. `external.*` capabilities existed only
for the removed GitHub intake (Decision 8) and are dropped from old configs, like `profile`, which becomes `mode`
(project-owner: independent; personal-work and supervised: supervised). Setup no longer asks about local integration
and init no longer asks about visibility, intake, the channel, verification or container resources: the mode and
discovery decide, and `minions settings set` changes them.

## Decision 12. Verify before review; two test tiers (owner, 2026-10-31)

Owner: unit tests are cheap and fast, catch edge cases and general functionality, and run before merges; integration
tests run on the base once in a while (and rarely on a branch with heavy changes) and should fail rarely and
meaningfully. Tasks need no tester: the engineer writes the tests, the code is verified, and the reviewer does not rerun
them.

- **Default flow: engineer → reviewer.** Risk-based testing is gone (`verification.testerRequired`, `qaLabels`, the
  reviewer's `needsQa`, the QA insertion and `{ "when": "qa" }` stages; old configs load with them dropped). The tester
  role stays for QA sweeps and explicit flows: removing it would cost more (statuses, sweeps, legacy `testing` tasks)
  than it saves.
- **Verify step.** A gate stage starts only on a head whose `verification.commands` (the fast tier) passed. The
  dispatcher runs them deterministically in its own worktree with the integrator's runner (setup caching, allowlisted
  env, per-command timeout, logs), one run at a time, before it claims the gate. Red: a counted repair cycle with the
  failing command and output tail as the engineer's finding. Timeout, exit 127 or a setup failure: blocked with a setup
  hint, as in the integrator. Green: `verify` evidence with the head's tree. Checked at the gate rather than at the
  producer's record, so a restart, a legacy task or a re-review can never skip it.
- **`verification.preReview`** (`always` by default; `trust-engineer` for experiment H2, Decision 29). `trust-engineer`
  skips the step when the engineer's latest result is for that head and reports every command passed. The skip is a
  `verify-skipped` event (reason `trusted-engineer`) and `skipped` evidence, never `pass`, so the integrator still
  verifies the merged tree.
- **The integrator does not repeat it** when the merged tree is the verified tree (the base did not move); otherwise it
  verifies the merged tree as before.
- **Slow tier: `verification.periodic`** (`commands`, `everyHours`, default 24), run by the dispatcher (it has the
  clock and the verify slot) on the base head when due and the base moved since the last run. A failure files one
  `verify:periodic` task and a notice; none while one is still open. A task labelled `verify:full` runs the periodic
  commands in its verify step too, for heavy changes; the coordinator uses it sparingly.
- **No unverified landings.** With `delivery.merge` "auto-when-eligible" and no `verification.commands`, integration
  stays on and the integrator refuses every landing (the task is blocked with the hint), instead of approvals quietly
  ending `delivered`. The coordinator's first task in such a project is to set up the fast checks, and the slow ones
  as `verification.periodic`.

## Decision 13. Budget from Telegram, extra terminal sessions, `minions pull` (owner, 2026-10-31)

- **`/budget` is the gateway's, never a coordinator's.** A coordinator that reads the command could raise its own cap,
  so the gateway answers it without a model and only the paired owner (access.json) may change a cap. The change goes
  to the control overlay as the owner's: journaled with undo, and live because the dispatcher re-reads the config every
  pass, which a write to the host-owned project config would not be without a host round trip. The control layer
  refuses `budgets.*` from the coordinator (set, apply, or an undo that would touch them), so the overlay being
  coordinator-writable does not reopen the hole. `budgets.*` stop being prompt text: they refuse claims against the
  USD estimate, with API-key billing only (a subscription has no USD figure; they are shown, not enforced; Decision 15
  adds token caps enforced on any billing; the key methods are gone since Decision 35, so USD caps are never enforced). The per-task cap counts the task's workers; the daily cap counts everything
  since the UTC day start (local midnight in routine.timezone since Decision 15). A cap that stops
  work queues one owner notice per cap value (per UTC day for the daily cap), since a silent wait looks like a hang.
  The verify step still runs for stages a cap holds back: it spends no tokens, and the stage is ready when the owner
  raises the cap. A claim-time check cannot stop a stage already running, so one stage can overshoot the cap.
- **Extra terminal sessions run outside the wrapper** (removed by Decision 22: `minions session` is gone, the wrapper's
  own child is the one terminal session). The wrapper owns the coordinator lock, the launch record,
  Telegram and the helpers; a second interactive coordinator needs none of them and must not take them over. It is its
  own tmux session on the runtime's server, not a window of `coordinator`: windows of one tmux session share the
  current window across attached clients, so two terminals would switch each other. `session:<name>` is a scope with
  no DB row, so it claims nothing and leaves notifications and topics to the primary coordinator.
- **`minions pull` replaces `minions export`** (removed by server build 21, Decision 26: the agents work in the owner's
  repository; it was kept as `pull --no-ff-main`). Task refs come from the runtime (latest
  lease branch, backlog status delivered or done) because a branch slug does not encode the task id reliably. The base
  only moves by `merge --ff-only` in a checkout that has it checked out and no tracked changes; everything else is
  reported, since moving a branch the user is not on, or a dirty tree, is the user's call. Untracked files (a shared
  install's own `.minions/`) do not block, as they do not block git, unless the incoming range adds a path one of them
  occupies: then nothing moves and the path is named.

## Decision 14. Tools in the container (owner, 2026-10-31)

Agents add the toolchains a project needs (Rust, Go, Python via uv) without the owner. Docker runtime only: the host
runtime already uses the owner's machine.

- **The container is the boundary, so an agent-installed tool adds no power.** It runs as the same unprivileged user,
  under the same caps, network and mounts as everything the agents already run. Installing it needs no root and no
  new escape hatch.
- **A persistent tools volume at `/opt/tools`**, per project like the other volumes, kept across restarts and upgrades
  so a toolchain is installed once. The image presets the toolchain homes under it and puts its bin dirs on PATH
  **after** the system dirs, so a tool there never shadows `git` or `minions`. Workers inherit these variables, the
  `env` map cannot override them, and the verify step and the integrator pass them on (their HOME stays fresh), so a
  check that needs the tool finds it.
- **Persistence is the risk** (a broken or tampered toolchain outlives the task that installed it): the owner wipes it
  with `minions tools reset`, and the next start mounts the image's empty layout.
- **System packages go through `container.aptPackages`**, coordinator-editable through `control`: a derived image (one
  apt layer as root on the base) whose tag hashes the list, so a change rebuilds and recreates. `minions upgrade`
  applies it after draining the workers, and so does `minions start` of a stopped container; `minions start` never
  recreates a running container for it (that would cut off its workers) and says the rebuild is pending, as
  `minions status` does. The overlay lives in the state volume, so the host reads that one key from it and validates it
  as package names before it reaches a build. Apt maintainer scripts run as root only at build time, never in the
  running container.
- **No Dockerfile escape hatch for now.** Package names cover what toolchains need without letting config run
  arbitrary build steps as root.

## Decision 15. Token caps, enforced on any billing (owner, 2026-11-13)

On a Claude subscription the USD caps of Decision 13 are shown, not enforced, so an unattended team had no real stop.

- **`budgets.dailyTokens` and `budgets.taskTokens`**, optional whole token counts next to the USD caps, off when
  unset or null. No mode sets them (a mode decides only the USD caps).
  The owner sets them with `minions settings set budgets.<key> <n|off>` or `/budget day|task <n>M|<n>k|<n> tokens`
  (`/budget ... off` clears both caps of that kind); the coordinator never can (Decision 13's owner-only keys).
- **Token caps are enforced whatever the billing**: tokens are what minions records for every agent, and the plan
  quota they stand for is not visible. USD caps were enforced with API-key billing only; since Decision 35 there
  is none, so they are only shown.
- **What counts.** The daily caps count everything recorded (coordinator sessions and workers): the coordinator's own
  turns spend the same quota. The per-task caps count the task's workers over all its attempts, as before: the
  coordinator's share is not attributable to one task.
- **The day starts at local midnight in `routine.timezone`** (the digest's zone, default Europe/Berlin), for the USD
  daily cap too: one cap day, matching the owner's day. This replaces Decision 13's UTC day.
- **Same enforcement points as the USD caps**: the claim (and `work run`) refuses a stage, `work next` lists a capped
  task's stages as `waitingOn: budget` and reports a reached daily cap as `startsBlocked`, and the routine's
  `budgetExhausted` gate counts a reached daily cap (only the digest wakes the coordinator then). Running workers are
  never stopped, so one stage can overshoot.
- **A task at its per-task cap is held for the coordinator** (dispatcher hold `budget-cap`, once per cap value, with
  the owner notice): it decides whether to block, split or narrow the task, or to ask the owner for a higher cap,
  rather than the task sitting silently. Resuming the hold does not lift the cap; the hold clears itself once no cap
  stops the task. Verification still runs for it.
- **Warnings**: besides the notice at the cap, the dispatcher queues one owner `status` notice at 50% and at 80% of an
  enforced daily cap (per threshold, cap value and day). No per-task warnings: the hold at the cap is the decision point.
- `minions status` shows the token caps next to the USD display and says `enforced`.

## Decision 16. Standing goals, planning wakes, experiments and retrospectives (owner request, 2026-11-13)

The team was reactive: with the backlog empty the routine found "nothing needs a model" and the project sat idle until
the owner wrote. The owner wants it to pursue standing, measurable objectives on its own, measure what it changes, and
learn from how the work went.

- **Goals file.** `goals.md` next to the project config, where role prompt files live: `.minions/goals.md` in a shared
  install, `<project dir>/goals.md` in a private one. One `## <title>` heading per goal (its id is the title's slug),
  free text, and optional `Status: open|done|paused` and `Measure: <how it is measured>` (or `Metric:`, `Target:`)
  lines; text before the first heading is an introduction. Parsing is tolerant: synonyms (`on hold`, `met`, ...) are
  understood, an unknown status reads as open, nothing is an error; at most 50 goals and 64 KB are read.
- **The runtime sees only the owner's copy.** The host copies the file into the runtime config dir (`runtime/goals.md`,
  `/opt/minions/config/goals.md`, read-only) whenever it regenerates the derived files: `minions start`, `upgrade`,
  `settings set`. A worker branch that edits `.minions/goals.md` changes nothing (the same rule as role prompts); a
  removed file removes the copy. The copy always follows the owner's file, also when it is not what the manifest
  recorded (it is then backed up to `<project dir>/backups/` and the command says so; task-333). The same holds for
  `runtime/config.json` and `runtime/project.json`: their sources are the project config, `config.local.json` and the
  project record, and an old copy would keep old permissions in force. Only plugin files keep a hand edit.
- **The coordinator's marks** live in `<state>/goals.json`, written by `minions backlog goals set <id> <status>` and
  `minions backlog goals record idle|retro` (folded into `backlog`; workers are refused). A mark applies while the goal's
  own status line is what it was when the mark was made, so an owner edit of that line wins. The coordinator tells the
  owner when it marks a goal done, so the file catches up.
- **The plan reason.** The routine pass adds a `plan` wake reason when the routine is on, `routine.planWhenIdle`
  holds, the coordinator runs, no decision is held (holds come first), no task is `ready` or in flight (`ready`, a
  stage status, `awaiting-ci`, `merging`; `idea`, `blocked` and `awaiting-human` do not count), intake is open, a goal
  is open, and planning has not recorded that nothing worthwhile is left for the goals as they are (the record holds a
  hash of the file and the effective statuses, so a goal edit or mark lifts it). Every wake gate still applies (budget,
  paused starts, drain, leases, owner active, idle, wake gap, daily cap, so a plan wake counts as a wake), plus its own
  `routine.maxPlanWakesPerDay` (default 4) and `routine.minPlanGapMinutes` (default 120). A due digest takes the plan
  along only within those limits.
- **How it wakes.** Sessions off: the usual restart with the constant `/minions:orchestrate wake` prompt; the woken
  session reads `plan` among `sync --routine --last` reasons, so the restart path, its refusals and the wake turn
  accounting stay as they are. Sessions on (the router runs the gateway, which a restart would not help): the runtime
  opens the `general` session and queues `/minions:orchestrate plan` (`PLAN_PROMPT`) to it, unless it already has
  messages waiting. Both are recorded as `routine-wake` and `routine-plan-wake` events.
- **Defaults by mode.** `planWhenIdle` is derived from the mode when unset (independent on, supervised off), so an
  installed independent project with the routine on plans after the upgrade with no config change; it is host-owned
  (model spend without the owner), the caps are not. `minions settings` lists the three keys.
- **The plan procedure** (orchestrate skill, step 4): read the goals and recent outcomes (done task notes, experiment
  records, decisions); mark goals whose measure is met; run a due retrospective; file the next 1-3 tasks toward open
  goals, promoting fitting `idea` tasks before inventing new ones (label `goal:<id>`, key `plan:<goal>:<slug>`,
  provenance `agent-hypothesis`): `ready` in independent mode with direct starts, otherwise `idea` plus one question for
  the digest; or record `idle` with the reason and say so in the digest. One pass, never filler work.
- **Experiments** (prompt level, no new role): a task labelled `experiment` states a hypothesis, the measurement
  (command, environment, base against branch, runs), the acceptance threshold and a numbered record file in a records
  directory the coordinator chooses once per project and records as a decision (the chess bot already keeps
  `docs/efficiency/NNN-*.md`). The engineer implements behind a toggle or on the branch, measures (a baseline on the
  base is part of such a task), writes the record and, when the threshold is missed, reverts the change so only the
  record lands; the reviewer checks that the verdict follows from the numbers. Goals with a `Measure:` are pursued this
  way.
- **Retrospective.** Due after 10 tasks reached `done` since the last one, or a goal marked done since
  (`retro.due` in `backlog goals`): a cheap count the coordinator reads in its plan pass. It looks at repair cycles,
  per-task budget overruns, flaky or slow checks and cancelled work, files project improvements as `idea` tasks, puts
  minions' own problems in the digest for the owner, schedules a QA sweep when none ran, and sets
  `verification.periodic` through `control` when a slow tier exists without it.
- **Left out:** a per-goal progress metric the runtime parses (measures stay text the coordinator reads), the
  coordinator editing the goals file, a separate planner role or session key, and a time-based retrospective.

## Decision 17. Telegram-approved publishing (owner, 2026-11-14)

Decision 8 made minions local only: approved work lands on the local base and the owner pushes it by hand
(`minions pull && git push`). The owner pushed every batch the same way, so the team now **proposes** a publish and
the owner approves it with one tap in Telegram. The agents still never push and never hold a push credential: a
trusted host process does the push, out of every agent's reach.

- **The coordinator proposes, never pushes.** `minions settings requests add publish --summary <text> [--task <id>]...
  [--sha <sha>]` in the runtime records a `publish` change request, a second kind next to `upgrade` (Decision 9): the
  base branch, one exact full SHA (default: the base head; a given SHA must be on the base), the summary (stored as
  the request's reason) and the task ids. A newer request expires the open one, as for upgrades. It is refused without
  a git remote (`remoteUrl` in the runtime's project.json): "Publishing is unavailable: this project has no git
  remote". The coordinator prompt (Delivery) says when: after a meaningful batch (a goal met, about five tasks `done`
  since the last request, or a fix the owner waits for), one open request at a time, never while draining, and not
  again right after "Not now"; supervised mode never proposes (the owner integrates and publishes). The batch size is
  prompt text, not a setting.
- **A trusted host process publishes.** The publisher: one process per machine (per minions home) serving every
  registered project (src/host/registry.ts), as a launchd user agent on macOS or a systemd user unit on Linux running
  the hidden `minions settings requests serve` (src/host/publisher-service.ts, adapted from the removed host manager's
  service: restarted on exit, exit 75 after a CLI reinstall, a per-home lock, a 0600 heartbeat). It reads each
  project's open requests the way the host reads upgrade requests (`settings requests --json` through the host
  runtime's shim or `docker exec`) every minute between long polls, and reports with `settings requests mark`:
  `confirmed` at the press, then `applied` (the detail says where it went) or `failed`; `rejected` for a refusal or
  "Not now".
- **Its own bot; the approval cannot be forged.** The publisher bot is separate from every coordinator bot: its token
  is host-wide (`PUBLISHER_CREDENTIAL`: Keychain, Secret Service, or `<MINIONS_HOME>/credentials/publisher/` 0600;
  the file store whenever a project uses the host runtime, and moved there when one starts to), referenced from
  `<MINIONS_HOME>/publisher/credential.json`, never from a project's credentials, secrets directory, env or mounts.
  `minions auth publisher` refuses a coordinator's bot and `minions auth telegram` refuses the publisher's. The
  message is "Publish N commits (tasks …) to <base> at <short sha>?" with [Publish] [Not now], then the project,
  remote, mode, full SHA, the newest subjects and the coordinator's summary quoted as its words. Commit count, base
  and SHA come from git on the host, never from the request. A press counts only from `telegram.owner` (`minions
  defaults`) in the owner's private chat; anything else gets no reply at all. The buttons carry only a random nonce
  that maps to the publisher's own record (`<MINIONS_HOME>/publisher/state.json`, 0600): project, request, base, the
  exact SHA, the mode shown. The push uses that record, never the request row again, and checks everything once more
  at the press. `/publish <project>` asks about the agents' current base without a request; `/publish` lists the
  projects. A prompt expires after seven days; a superseded request retires its prompt.
- **The push.** The agents' refs are exported into the owner's checkout exactly as `minions pull` does (exportRepo:
  refs/remotes/minions/*, never a local branch). The SHA must be on the agents' base and a fast-forward of
  `origin/<base>` fetched just before (a remote without the branch: the push creates it). The outgoing range is
  scanned: tracked-file names that usually hold secrets (the state backup's list), added lines shaped like private
  keys and API tokens, and files of 5 MiB or more. A finding refuses the publish and is reported to the owner and in
  the request by path and kind, never by value. Then `git push origin <sha>:refs/heads/<base>`: never forced, so a
  push that raced someone else's is refused by the remote. git runs with the host hardening (hooks and fsmonitor
  off: the commits are agent-authored) and no prompts. The owner's working tree is untouched except that a checkout
  on the base with no tracked changes is fast-forwarded (src/host/pull.ts rules; untracked files never block).
- **Pull-request mode.** `publish.mode: direct | pull-request` (default direct). pull-request pushes
  `minions/publish-<sha12>` and runs `gh pr create --base <base>` in the owner's checkout with the owner's `gh`
  login; the base and the checkout are left alone. An open publish pull request for the same base whose head is an
  ancestor of the approved commit is updated instead (plain push to its branch, new title and body), so one stays
  open. Others that are still open are never closed or changed, only named to the owner. If `gh pr list` fails,
  nothing is pushed. `publish.*` (with `publish.deployKey`) is owner-only: `control`
  refuses it (Decision 13's list), and the host reads it from the project and local config, never from the overlay.
  The mode shown in the question is the mode used, even if the setting changes before the press.
- **Credentials.** The owner's own by default: the credential helper for HTTPS, the ssh-agent for SSH. A launchd agent
  gets the session's ssh-agent; a systemd user unit gets none unless the session provides one, so the install passes
  the installing shell's `SSH_AUTH_SOCK` when it is a stable socket (not a per-boot launchd or /tmp one). The service
  records whether it has an agent in its heartbeat, and doctor's `publish.auth` reports what the service sees, with
  the fix. Optional repo-scoped deploy key: `publish.deployKey <absolute path>` (`GIT_SSH_COMMAND` with `-i` and
  `IdentitiesOnly`); creating it and adding it to the repository is the owner's.
- **Setup and surface.** `minions setup` gains a `publish` step (with a remote: keep an installed publisher's service
  current, or offer it: the owner's Telegram id when defaults lack it, the token, the service; without a remote:
  skipped as unavailable). No new top-level command: requests already live under `settings requests` (the same
  lifecycle and the same host-to-runtime path as upgrade requests), so `settings requests add publish` records one in
  the runtime and, on the host, `settings requests apply <id>` publishes it after a terminal confirmation (task-144.6
  merged both kinds into these two verbs and the publisher's one poll) (the same checks; no flag skips the
  question); the token is `auth publisher`, next to the other host-held tokens; the service process is the hidden
  `settings requests serve`. Doctor adds `publish`, `publish.service`, `publish.auth` and `publish.last`, never a
  failure.
- **Why an agent can neither approve nor push.** (1) The token is readable only on the host: never mounted, never in a
  project's secrets or env, under the host runtime's sandbox read deny (the whole data root), and kept out of the
  Keychain while the host runtime is in use. Only the publisher polls the bot, so only it sees presses; a second
  poller gets 409 and is reported. (2) Telegram stamps the sender's account on every update; only the owner's id in
  the owner's private chat counts, and that id lives in `defaults.json` under the denied data root. (3) What is pushed
  is the publisher's own record behind the nonce, computed from git when it asked, re-checked at the press, and bound
  to the SHA and mode shown; the agent-writable request row can only ask, and changing it changes nothing already
  shown. (4) The push credential is the owner's, used only by the unsandboxed publisher with hooks off; the agents'
  sandbox has no Unix sockets (no ssh-agent), no read of `~/.ssh`, and no write outside its workspace and state. (5)
  The publisher's state is under the data root and its unit file in the user's LaunchAgents or systemd directory, both
  outside anything an agent can write, so an agent can neither plant a prompt nor change what the service runs.
- **Left out / limits.** The scan is pattern-based, not a full secret scanner; a false positive is published by hand.
  The publisher neither merges remote changes nor rebases: a diverged remote is the owner's to integrate. A request is
  read only while its runtime runs. Uninstalling the last project leaves the service (`minions auth publisher
  --remove`). One bot per machine: a second machine needs its own bot. A publish of agent changes to `.minions/`
  config or other sensitive paths is approved like any other range (those paths still need the signed merge approval
  before they land on the base, Decision 11), and the checkout fast-forward then brings them into the owner's tree.

## Decision 18. Long-running jobs, blocked planning, idle metrics (owner, Telegram thread 542, 2026-11-14)

Status: **design only.** Implementation tasks are filed separately and depend on this one.

What happened: on the chess bot, a plan pass found all five open goals "nothing worthwhile left" because the remaining
work was long compute (SPRTs, gauntlets: hours each). A worker cannot run that (`dispatch.workerTimeoutMinutes`, and it
would spend tokens while waiting), the Decision 16 skill had no word for "worthwhile but needs hours of machine
time", so it recorded `idle`. The team then sat with open goals and nobody was told. Three parts fix it: a way to run
the compute (jobs), a planning outcome that says so (blocked), and a measure of how long the team idles with open
goals and why (idle intervals).

### 18.1 Jobs: a work kind `job`

A job is a task whose single stage is a command the runtime runs, not a model. No tokens are spent while it runs.

**Data model.**

- **The spec lives on the task** in the minions meta block of the task file (next to `workflow`, src/backlog/taskfile.ts),
  so it is reviewable and travels with the backlog: `job: { command, ref, wallMinutes, exclusive, resultFile?, restartable? }`.
  - `command`: one shell line (run as `sh -c`, as verification commands are), at most 4 KB, no NUL.
  - `ref`: what it runs on: `base` (the base head when it starts) or `task:<id>` (that task's approved head, for an
    experiment's branch; the job task depends on it). Resolved to a full SHA at start and recorded.
  - `wallMinutes`: the wall-time limit, 5 to 2880 (48 h); required, no default (hours are an explicit choice).
  - `exclusive`: needs an idle machine (benchmarks, SPRTs where load skews the numbers). Default false.
  - `resultFile`: a path relative to the job's cwd the command may write (JSON or text, at most 64 KB) as the job's
    result; read by collect. The env also carries `MINIONS_JOB_RESULT` with the absolute path.
  - The log path is not part of what the coordinator chooses: it is always `<state>/run/jobs/<jobId>/output.log`
    (shown in the spec as `log` once started), so a spec can never make the runtime write outside the state dir.
  - `restartable` (default true): may a `lost` job run again from the start.
- **Task shape.** `kind: 'job'` next to `task` and `qa-sweep` on `NextStage` / `ClaimBrief` (src/runtime/scheduler.ts).
  A task with a `job` spec gets the stage list `["job"]` regardless of `workflows.default`; `job` is a reserved
  pseudo-role (like `ci` / `merge`), not a config role. Label `job` is added on create for listings. Created with
  `minions backlog create ... --job '<json>'` (validated by a zod schema in src/config/schema.ts style), so
  idempotency keys, dependencies, `goal:<id>` labels and provenance work as for any task.
- **Run state** in the runtime DB, new table `jobs` (SCHEMA_VERSION 13 -> 14, inline in src/runtime/db.ts; there is no
  migrations directory): `id` (`job-<rand>`), `task_id`, `spec_json` (the spec as started), `sha`, `state`, `pid`,
  `proc_start`, `boot_id`, `not_before` (schedule), `started_at`, `ended_at`, `exit_code`, `signal`, `stop_reason`
  (`timeout | cancel | lost`), `log_tail` (last 4 KB), `result` (at most 64 KB), `attempt`. One active job per task.

**State machine** (per `jobs` row; the task status follows in brackets):

```
queued [ready] --dispatcher pass: due (not_before), deps done, slot free--> starting [implementing]
queued --exclusive: no worker, verify or integration running--> starting
starting --shim spawned, pid recorded--> running
running --exit.json written--> collecting --recorded--> succeeded [done] | failed [blocked]
running --past wallMinutes--> stopping --group gone--> collecting (stop_reason timeout) -> failed [blocked]
running --`work job cancel`--> stopping -> collecting (stop_reason cancel) -> cancelled [blocked, or cancelled with --close]
running --process gone, no exit.json (container restart, reboot)--> lost -> queued once (attempt 2) | failed [blocked]
```

- **Start.** The dispatcher pass (src/runtime/dispatcher.ts) treats a runnable `job` stage like the verify step: no
  claim of a worker lease, no model. It creates a detached worktree at `sha` under `<state>/run/jobs/<jobId>/tree`
  (the verify step's prepare path, src/runtime/integrator.ts `prepareIntegrationWorktree`), then spawns the
  **job shim** `minions work job exec <jobId>` (hidden) with `setsid`/`detached`, stdio to the log file. The shim
  is the job's session leader: it runs the command in its own process group, enforces `wallMinutes` (SIGTERM to the
  group, 15 s grace, SIGKILL; runner/supervise.ts timing), polls a cancel mark, and on exit writes
  `<state>/run/jobs/<jobId>/exit.json` atomically (`code`, `signal`, `stopReason`, `endedAt`). It touches nothing else.
- **Waiting costs nothing.** The dispatcher only checks the shim's pid identity (pid + start time + boot id,
  src/runtime/runner/record.ts `procIdentity`) and `exit.json` each pass. It also enforces the limit as a backstop
  (wallMinutes + 5 min: identity-checked SIGKILL of the group, `stop_reason timeout`).
- **Collect** (deterministic, in the dispatcher): reads `exit.json`, the last 4 KB of the log and the result file,
  writes the `jobs` row, adds one backlog note to the task (`job <jobId> on <sha12>: exit <code> after <h:mm>;
  result: …; log tail: …`, secrets masked like the process runner's output), stores `job` evidence, moves the task
  (`done` on exit 0, `blocked` otherwise), removes the job worktree (the log stays until the task is closed + 7 days),
  and **wakes the coordinator once**: a `job-finished` wake reason (src/runtime/routine.ts `collectWakeReasons`), or
  `/minions:orchestrate plan` to the general session with sessions on. The wake counts against the normal wake limits;
  a finished job also lifts its goal's `blocked` record (18.2), so the plan wake that follows reads the result.
- **Exclusive jobs.** Start only when the dispatcher runs no worker, no verification, and the integrator holds no
  lock. From the moment an exclusive job is due (queued and `not_before` passed), `Scheduler.next` reports
  `startsBlocked: { code: 'EXCLUSIVE_JOB', message: 'waiting for an idle machine for job <id> (task <t>)' }`, so running
  workers finish and nothing new starts; while it runs the same block holds, verification and the periodic run wait
  too. At most one exclusive job at a time; non-exclusive jobs run beside workers within `dispatch.maxJobs`
  (default 1, counted separately from `execution.maxActiveTasks`).
- **Pause, drain, budget.** `pause --starts` and a drain stop new job starts; running jobs keep running (they spend
  no tokens, so budget caps do not stop them). A drain (src/runtime/drain.ts) does not wait for jobs on the host
  runtime, where they survive; in Docker, where an upgrade recreates the container, the host upgrade treats a running
  job like an active lease and reports it (`draining: job <id>, ends by <time>`); the owner can `work job cancel` it.

**Restart and recovery.**

- The shim is detached from the dispatcher and the supervisor, so restarting either (self-update, crash, the
  orphan stop of src/host/helper-orphans.ts, which must match only `work dispatch` / `coordinator supervise` and never
  `work job exec`) leaves the job running. A new dispatcher's `recover()` reads `running` rows: identity alive ->
  adopt and keep watching; `exit.json` present -> collect; neither -> `lost`.
- `lost` (container restart, host reboot, OOM kill of the shim) is re-queued once (`attempt` 2, a note says why) when
  the spec allows (`restartable`, default true; an SPRT just reruns), otherwise `failed` with a blocker notice.
- Every write is atomic (row update in one transaction; `exit.json` via atomicWrite), so a crash between collect
  steps repeats the step: the note is keyed by job id, the status update is version-checked.

**Surface** (folded into `work`; no new top-level command, src/surface.ts unchanged):

- `minions work job start <taskId> [--now|--overnight]`: queue the task's job (coordinator, or runtime on a poll
  answer); refused for workers (hooks.ts `COORDINATOR_ONLY_WORK_VERBS` gains `job` for every verb but `status`/`log`).
- `minions work job status [<jobId|taskId>]`: state, sha, elapsed / limit, eta, exclusive, last log line.
- `minions work job log <jobId|taskId> [--tail N]`: the log (masked), for the coordinator and the owner.
- `minions work job cancel <jobId|taskId> [--close]`: the cancel mark plus SIGTERM to the group.
- hidden `minions work job exec <jobId>`: the shim.
- `minions status` gains `jobs` (running, queued, scheduled for tonight); `work autopilot status` lists them.

**Security.** A job command is written by the coordinator (a model) and runs unattended for hours, so it gets
**worker-level trust, never more**:

- Same boundary as a worker: in Docker the container; on the host runtime the shim runs the command under the same
  sandbox a worker gets (the minions-sandbox wrapper / host runtime sandbox rules of src/runtime/sandbox/rules.ts:
  writes only to the job dir and the state's job dir, no `~/.ssh`, no Unix sockets, the worker network rules).
- **cwd**: the job's own detached worktree at the recorded SHA, never the owner's checkout, the integrator's tree or
  a lease worktree. Artefacts other than the log and the result file are discarded with the worktree.
- **env**: the verification allowlist (src/runtime/integrator.ts `verifyEnv`: PATH, LANG, TZ, CI=1, tool paths) plus
  the coordinator's plain `env` (Decision 4) plus `MINIONS_JOB_ID`, `MINIONS_JOB_RESULT`. No owner secrets by default;
  a job gets them only through an explicit grant to the reserved `job` role (Decision 4 grants), shown in the poll.
- **Who may start one.** A new capability `job.start` (src/config/capabilities.ts): `allow` in independent mode,
  `ask` in supervised. Exclusive jobs and jobs over `jobs.askAboveMinutes` (default 120) always go through the
  owner's poll (18.2) unless the owner already answered "run now" or "overnight" for that spec.
- The log and result are task data: the collect note quotes them, the coordinator reads them as data (worker rule).

### 18.2 Planning: a `blocked` outcome

A plan pass now ends each open goal in one of four outcomes: **planned** (tasks filed), **met** (marked done),
**blocked** (worthwhile next step exists but cannot start: reason `compute | owner | other`), or **exhausted** (nothing
worthwhile left). Only exhausted means "nothing to do".

**Data model** (`<state>/goals.json`, src/runtime/goals.ts `GoalsState`):

```ts
blocked: Record<goalId, {
  reason: 'compute' | 'owner' | 'other'; detail: string; at: string;
  /** Goal identity when recorded: the record lapses when the goal's text or status changes. */
  goalHash: string;
  /** compute: the drafted job (18.1 spec plus title and acceptance) and its fingerprint (sha of command+ref kind). */
  job?: { spec: JobSpec; title: string; fingerprint: string };
  /** compute: the poll's outbox key and the owner's choice once answered. */
  poll?: { key: string; askedAt: string; choice?: 'run-now' | 'overnight' | 'skip'; answeredAt?: string };
  /** The job task created from the choice, which lifts the record when it ends. */
  taskId?: string;
}>;
/** Declined compute: never asked again for this goal and fingerprint while the goal is unchanged. */
skips: { goalId: string; fingerprint: string; goalHash: string; at: string }[];
```

- `exhausted` keeps its hash, but `goalsView` (and `humanGoals`, `backlog goals`, status, digest) only call goals
  exhausted that have no applying `blocked` record: **a blocked goal is never reported exhausted**.
  `backlog goals record idle` records exhausted for the open goals that are not blocked, and its output names the
  blocked ones.
- **CLI** (folded into `backlog goals`; workers refused as today): `minions backlog goals record blocked <goalId>
  --reason compute|owner|other --detail <text> [--job '<json spec>' --job-title <text>]`. For `compute` a job spec
  is required. `minions backlog goals answer <goalId> run-now|overnight|skip` applies a choice (the coordinator uses
  it when an answer reaches it as text; the gateway applies poll votes itself, below).
- **The planReason** (src/runtime/routine.ts `planReason`): open goals minus exhausted minus blocked. When none is
  left, no plan wake (`why`: "all open goals are blocked (compute 2, owner 1) or exhausted"). A blocked record lapses
  (the goal becomes plannable again) when the goal's text or status changes, when its job task ends (`done`,
  `blocked`, `cancelled`), when the owner answers an `owner` question for it (answered outbox item), or after
  `routine.blockedRecheckHours` (default 24) for `other`.

**Blocked on compute: the poll.**

- Recording `blocked compute` makes the runtime (not the model) enqueue one `question` outbox item, key
  `compute:<goalId>:<fingerprint>`, text "Goal <title>: the next step is <job title>, about <wallMinutes/60> h of
  machine time<, exclusive>. Run it?" with options **Run now / Schedule overnight / Skip**, held per the owner's holds
  (questions: digest by default). Not enqueued again while the same key exists, and **never when a `skips` entry
  matches** (goal id, fingerprint, unchanged goal hash): then the record is `blocked compute (skipped by owner)` and
  the pass treats the goal as exhausted for that job only (the skill must find another step or record the goal
  exhausted with that reason).
- The **digest** (src/runtime/digest.ts `composeDigest`) gains a section "Blocked on compute" between blockers and
  questions: one line per blocked goal with the job, its size and the state (asked / scheduled for <time> / running,
  eta / skipped), plus a line for `owner` / `other` blocks under "Waiting for you".
- **Applying the answer** without a model turn: the gateway (src/runtime/gateway.ts, where a poll vote is matched
  to its question via `questionOf`) recognises the `compute:` prefix and calls the same function as
  `backlog goals answer`, then forwards the vote to the session as today (for its context). With the single
  coordinator (no gateway) the vote arrives as `[poll answer] …`, and the coordinator prompt says to run
  `backlog goals answer`.
  - **run-now**: create the job task from the draft (key `compute:<goalId>:<fingerprint>`, labels `job`,
    `goal:<id>`, provenance `user-decision`, status `ready` even in supervised mode, since the owner just decided)
    and `work job start --now`.
  - **overnight**: the same task, queued with `not_before` = the next overnight window start.
  - **skip**: append to `skips`, keep the record as skipped; the goal is not re-asked for that job.

**How schedule-overnight works.**

- New setting `routine.overnight: "HH:MM-HH:MM"` in `routine.timezone` (default `"01:00-07:00"`; owner-only like the
  other routine keys). `not_before` is the next window start (tonight, or now when inside a window).
- From `not_before` the job is due: an exclusive job blocks new starts (18.1) so the machine drains, then starts;
  a non-exclusive one starts at the next pass. A job that has not started by window end (the machine never drained,
  a long worker ran) moves to the next night; after 3 missed nights it is held for the coordinator with a notice.
  A started job is not stopped at window end: `wallMinutes` is the only limit (the poll shows it).
- The morning digest reports the result (the collect note), and the plan wake after collect continues the goal.

**Planning rules and skill text to change** (exact places):

- `templates/plugin/skills/orchestrate/SKILL.md`, section "4. Plan":
  - step 4: add "A worthwhile next step that needs more machine time than a worker has
    (`dispatch.workerTimeoutMinutes`), e.g. an SPRT or a gauntlet, is a job: record the goal blocked on compute with
    the job spec (below), never as nothing worthwhile."
  - replace step 5 ("**Nothing worthwhile left** (the goals are met as far as you can measure, every next step needs
    the owner, or what remains costs more than it brings): …") with two steps: **5. Blocked** (the next step needs
    long compute: `minions backlog goals record blocked <id> --reason compute --job '<spec>' --job-title <t> --json`,
    the runtime asks the owner; it needs an owner decision or input: `--reason owner` plus one `question` item;
    anything else outside your reach: `--reason other`) and **6. Nothing worthwhile left** keeping only "the goals are
    met as far as you can measure, or what remains costs more than it brings" (the clause "every next step needs the
    owner" moves to Blocked/owner), with "Never record a goal exhausted when its next step is known but blocked".
    Old step 6 becomes 7.
  - section "Experiments", last bullet ("A measurement too long for a worker (`dispatch.workerTimeoutMinutes`) is
    split, or run on the owner's hosts where the policy allows it."): replace with "split it: the engineer task
    implements behind the toggle and writes the job spec in its record; a `job` task (`ref: task:<id>`, exclusive
    for timing-sensitive measurements) runs it; a small follow-up engineer task writes the verdict into the record
    from the job's result."
  - section "Retrospective": add a bullet reading `idle` in `minions backlog goals --json` (18.3).
- `src/plugin/generate.ts` `goalsGuidance`, the **Planning** bullet: "…, and record when nothing worthwhile is left
  instead of inventing filler work." becomes "…; a goal whose next step needs long compute or the owner is recorded
  blocked (the owner is asked), and only a goal with nothing worthwhile left is recorded exhausted." Plus a new
  **Jobs** bullet (`work job status|log|cancel`, `job-finished` wakes).
- `templates/plugin/agents/engineer.md` Experiments bullet: "a measurement that does not fit your turn and time
  limits: do not shorten it; write the job spec (command, wallMinutes, exclusive, resultFile) in the record and say so
  in findings."
- `src/backlog/commands.ts` `goals record` description ("Record `idle` (planning found nothing worthwhile left…)") and
  human output; `src/runtime/goals.ts` header comment and `humanGoals`.

### 18.3 Metrics: idle intervals with open goals

- **What is recorded.** An interval during which the team is **idle with open goals**: at least one open goal, no
  task queued or in a stage (`QUEUED_STATUSES`), no lease, no verification, and no job running or queued. Reason, in
  this precedence: `paused` (starts or intake paused, a drain, or a budget cap stopping starts) > `blocked-compute`
  > `blocked-owner` > `blocked-other` > `exhausted` > `pending` (none of the above: a plan wake is due or held back
  by its limits). Reasons `blocked-*` and `exhausted` apply when every open goal is covered by such a record; mixed
  goals take the highest-precedence reason and keep the per-goal split in `detail`.
- **Where.** The dispatcher pass already runs every `dispatch.tickSeconds` with no model, so it evaluates the condition
  (cheap: goals copy, goals.json, the scheduler report it already has) and writes only on change: new table
  `idle_intervals(id, started_at, ended_at, reason, detail_json, open_goals)` in the same schema bump as `jobs`. A
  reason change closes the interval and opens a new one; a dispatcher restart closes an open interval at the last
  recorded pass (`meta idle_last_seen`) and starts fresh, so downtime is not counted as idle. Rows older than 90 days are
  pruned.
- **Shown in status.** `minions status` (src/runtime/commands.ts status `goals`): "idle with 5 open goals for 3h12m
  (blocked-compute: elo-gain, nps)", and `idle7d` totals per reason. JSON: `goals.idle { current, last7d: {reason:
  minutes} }`.
- **Shown in the retrospective.** `backlog goals --json` gains `idle: { since: <last retro at>, minutes: { reason:
  n } , intervals: <last 10> }`; the Retrospective section of the skill says: idle time with open goals is a
  finding; blocked-compute dominating -> propose overnight runs or a bigger machine to the owner; exhausted with goals
  still open -> ask the owner whether the goals are current (a `question`); pending -> the plan wake limits may be
  too tight (a digest note for the owner, minions' own problem). The digest's spend section gets one line "idle with
  open goals since the last digest: <h> (<top reason>)".

### Files the implementation touches

- Runtime: `src/runtime/dispatcher.ts` (job start/watch/collect, exclusive gate, idle evaluation),
  `src/runtime/dispatch-state.ts`, new `src/runtime/jobs.ts` (spec schema, state machine, shim), `src/runtime/db.ts`
  (schema 14: `jobs`, `idle_intervals`), `src/runtime/scheduler.ts` (`kind: 'job'`, `EXCLUSIVE_JOB` start block,
  stage list for job tasks), `src/runtime/routine.ts` (`planReason`, `job-finished` wake reason), `src/runtime/goals.ts`
  (`blocked`, `skips`, view, idle summary), `src/runtime/digest.ts`, `src/runtime/gateway.ts` (compute poll answers),
  `src/runtime/commands.ts` (`work job …`, status), `src/runtime/hooks.ts` (worker refusal of `work job`),
  `src/runtime/drain.ts`, `src/runtime/sandbox/rules.ts` (job profile), `src/host/helper-orphans.ts` (never match
  the shim), `src/host/upgrade-host.ts` (Docker: wait for running jobs).
- Backlog and config: `src/backlog/taskfile.ts` and `src/backlog/types.ts` (`job` meta), `src/backlog/commands.ts`
  (`create --job`, `goals record blocked`, `goals answer`), `src/config/schema.ts` (`dispatch.maxJobs`,
  `jobs.askAboveMinutes`, `routine.overnight`, `routine.blockedRecheckHours`), `src/config/capabilities.ts`
  (`job.start`), `src/config/setting-classes.ts` (owner-only keys), `schema/` (regenerated).
- Prompts: `templates/plugin/skills/orchestrate/SKILL.md`, `templates/plugin/agents/engineer.md`,
  `src/plugin/generate.ts` (`goalsGuidance`).
- Docs: `docs/guide.md` (standing goals paragraph, a Jobs paragraph), `docs/cli.md` (`work job`, `backlog goals`), this
  document's phase table.
- **Sensitive paths: none.** Nothing under `.claude/**`, `.minions/**`, `CLAUDE.md`, `AGENTS.md`, `.github/**` or a
  `migrations/` directory needs to change: the plugin and skills are generated from `templates/` into the run dir,
  the schema change is inline in `src/runtime/db.ts`, and a project's `.minions/goals.md` keeps its format (blocked
  and skip records are runtime state in `goals.json`, not in the owner's file). If an implementer finds a reason to
  touch one (for example documenting `routine.overnight` in this repo's `.minions/config.json`), that change needs
  the owner's approval before delivery.

### Test plan (unit tier unless noted; fakes, no sleeps)

- Jobs: spec validation (limits, `ref`, unknown keys refused); the state machine with a fake launcher and fake
  process facts (`test/runtime/fake-process-facts.ts`): start, collect on exit 0 / non-zero, timeout by the shim
  and by the backstop, cancel, `lost` -> one re-queue -> failed; `recover()` adopting a live shim after a
  dispatcher restart and collecting one that ended while it was down; collect idempotent when repeated.
- Exclusive: no start while a worker, verify or integration runs; `startsBlocked EXCLUSIVE_JOB` from due time; no
  worker start while it runs; only one at a time.
- Shim: a real short `sh -c` in the scratch dir (integration tier): exit.json contents, group kill on timeout, log
  written, no write outside its dirs on the host sandbox (sandbox tests).
- Security: env is the allowlist (no owner secrets without a grant), cwd is the job worktree; workers refused for
  `work job start|cancel|exec` (pre-bash hook tests); orphan stop ignores the shim.
- Planning: `record blocked` per reason; blocked goals never counted exhausted (`goalsView`, `humanGoals`,
  `planReason`); lapse rules (goal edit, job task ends, owner answer, recheck hours); compute poll enqueued once with
  the three options; skip remembered (same fingerprint and goal hash: no new poll; changed goal: asked again);
  `answer run-now|overnight` creates one task idempotently; gateway applies a vote to a `compute:` question.
- Overnight: `not_before` computation across time zones and DST (zoned-time), window already open, missed nights
  counter and the hold after three.
- Metrics: interval open/close on transitions, reason precedence, restart closes at last seen, pruning; status and
  `backlog goals --json` summaries; digest line.
- Prompts: `test/plugin` snapshot assertions that the skill has the Blocked step and no longer lists "every next step
  needs the owner" under nothing worthwhile.

### Left out / open

- Jobs on remote hosts (`coordinator.sshHosts`): local machine only for now.
- Resuming a job from a checkpoint after `lost`: it reruns from the start.
- A job never changes code or lands anything; a job whose result should change code feeds a follow-up engineer task.
- Priority between several queued exclusive jobs: oldest first.

## Decision 19. Task outcome records (owner goal "Observations from real use", 2026-11-15)

Every task that reaches a terminal backlog status gets one outcome record, so `minions status`, the retrospective and
the digest can say how work went (src/runtime/outcomes.ts, following the idle-interval pattern of 18.3).

- **Table.** `task_outcomes` (schema 15): `task_id` PK, `outcome` (`landed` for done or delivered, `cancelled`,
  `blocked`), `recorded_at`, `started_at`, `ended_at`, `wall_ms`, `tokens`, `attempts`, `repair_cycles`, `holds`,
  `questions`, `integration_retries`, `model` (the engineer's, from its usage figures) and a small `data_json` (the
  backlog status, the lease count, the holds by kind). One row per task, written the first time a dispatcher pass sees the task terminal;
  later passes never rewrite it (a blocked task that later lands stays recorded as blocked).
- **Facts.** Tokens: the latest usage figure per lease (as the spend tally counts it), summed over the task's leases.
  Wall time: first lease start (else the first event) to the last activity on the task (lease end, event, integration
  end), at most the recording time. Attempts: the highest engineer attempt. Holds: `dispatch-decision` events; questions:
  outbox rows of kind `question` with the task id; integration retries: integration rows minus one.
- **Cheap pass.** The dispatcher gets the backlog's terminal tasks (deps.terminalTasks) and one query picks those without
  a row that have at least one lease or event; a task done before the runtime saw it (an imported backlog) is skipped.
- **Read side.** Aggregates are computed on read over rows recorded since a time: count by outcome, median and max of
  tokens and wall time, repair cycles and repair rate (share of tasks with one), conflict repairs (count, median and max
  tokens; [merge stage](local-auto-integration.md#merge-stage)), holds, questions and the intervention rate (share with
  a hold or a question). `minions status --json` has `outcomes { recent: <last 10>, sinceRetro }` and
  one human line; `backlog goals --json` has `retro.outcomes` since `retro.last.at`; the digest gets a "Task outcomes"
  line over the window since the previous digest when at least one task landed.
- **Hold kinds** (task-279). `holdKinds`, on each record and on the aggregate, splits `holds` by the hold's kind:
  `needs-split`, `partial`, `invalid`, `replan`, `blocked`, `no-result`, `awaiting-human`, `budget-cap` and `other` (every
  other kind); a kind without holds is left out. The human line names the top kind. Stored with the record, so records
  from before have an empty map, and the kinds can add up to less than `holds`.
- **Conflict counts** (task-264.3), also computed on read, so older tasks have them. `retryCauses` splits
  `integrationRetries`: `conflict`, and `approvalRequeue` (the same head queued again after the owner's merge approval);
  the rest are red, refused or transient runs. `reviewerConflicts` counts request-changes results with a finding that
  reports a merge conflict with the base; these never become a retry. The rule reads the text and is narrow, because a
  wrong hit is worse than a miss: a conflict marker, or one sentence that says the branch conflicts with `main` or the
  base, or that merging it conflicts; not when the sentence says there is none or it was resolved. `preReviewConflicts`
  counts the conflicts found by the [check before the review](local-auto-integration.md#merge-stage) (`conflict-check` evidence). The experiment metrics (Decision 29) are
  `integration_retries` and `conflicts` (`retryCauses.conflict` plus `reviewerConflicts`), both per landed task.
- **Host view.** `minions status --all` on the host (src/host/status-all.ts) asks each registered project's runtime for
  its `minions status --json`, one after another (never opening another project's DB, never starting a runtime), and
  shows the `sinceRetro` line, tokens today and total, queue and workers per project plus totals; unreachable is a row.
- **Left out.** Manual fixes by the owner and bugs found after landing (separate tasks).

## Decision 20. Goals from the owner's raw ideas (owner goal `goal-intake`, 2026-11-15)

Status: **design only.** Implementation tasks are filed separately and depend on this one.

The owner sends a raw idea ("goal: faster openings") and the coordinator turns it into a well-formed goal that the
runtime plans from, with no file editing. Decision 16 lets only the owner write goals (`goals.md`, copied in by the host
at every start); this keeps that rule: the coordinator drafts, only the owner's vote adds.

- **Flow.** (1) A message starting `goal:` (or one the session reads as a new standing objective) reaches a thread
  session (Decision 6). (2) The coordinator reads `minions backlog goals --json`; if the idea fits an existing goal it
  says so and drafts a replacement of that goal instead (`--replaces <id>`). (3) It drafts 2 or 3 formulations: a title
  (at most 60 characters), 2-4 lines of text, a `Measure:` line, and runs `minions backlog goals propose --draft
  '<json>' --draft '<json>' [--replaces <id>] --session <key> --json`. (4) The **runtime** (not the model) validates the
  drafts, stores the proposal, and enqueues two outbox items into the thread: a `status` message with the full drafts,
  numbered, and one `question` (key `goal:<proposalId>`) "Which goal should I add?" whose options are the numbered
  titles plus a fixed last option **None of these**. (5) The owner's vote returns through the gateway, which adopts the
  chosen draft (below), acks in the thread ("Added goal <title>; planning picks it up from the next pass"), and still
  forwards `[poll answer] …` to the session for its context.
- **Storage (recommended: option 1 below).** `<state>/goals-adopted.json`, a list of adopted records: `{ id (slug of
  the title), title, text, measure, replaces?, proposalId, vote: { pollId, messageId, userId, optionId, at },
  adoptedAt, exportedAt? }`. Proposals live in `goals.json` (`proposals: Record<proposalId, { drafts, replaces?,
  session, questionKey, at, closed? }>`, at most 5 open, older ones closed and their polls stopped with `close_poll`).
  `goalsView` (and so `backlog goals`, `humanGoals`, `planReason`, status, digest) merges the adopted goals that the
  file does not yet contain (by id) after the file's goals, status open, tagged `source: adopted`; a `replaces` record
  hides the replaced goal. The exhausted and blocked hashes include adopted goals, so an adoption lifts `exhausted`
  and makes a plan wake possible at the next pass.
- **Reaching the owner's goals.md.** The host appends every adopted record without `exportedAt` to the owner's goals
  source (`goalsSourcePath`: `.minions/goals.md` in a shared install, `<project dir>/goals.md` in a private one) at
  `minions pull` and `minions start` (before `refreshDerived` copies the file in): a `## <title>` block with the text,
  `Status: open`, `Measure: …` and `<!-- added from Telegram <date>, poll <pollId> -->`; a `replaces` record rewrites
  that goal's block in place. Never committed: the owner sees it in `git status` and commits it (the command prints
  "goals.md: 1 goal added from Telegram, commit it"). Then it marks the record `exportedAt` (through the runtime, as
  `settings requests mark` does), so a goal the owner later deletes from the file is never added back. The file is
  the source of truth from then on; until then the view's merge keeps the goal alive across restarts.
- **Owner-only guarantee.** The adopted record is written only by `adoptGoal(voteRef)`, which requires a **vote row**:
  new table `poll_votes(id, poll_id, message_id, user_id, option_ids, at)`, inserted only by the gateway when the
  channel delivers a `poll_answer` whose sender passes `isOwner` (access.json `allowFrom`). The check: the row exists;
  its `message_id` is a `tg_messages` row whose `outbox_key` is the proposal's `goal:<proposalId>` question, sent by
  the runtime; the proposal is open; the option index is a draft (not None of these). The draft adopted is the one
  stored at `propose` time, never text from the vote or the session. `minions backlog goals adopt <voteRef>` exists only
  to re-apply a vote whose apply failed (idempotent per vote and proposal); it takes no title or text. What the
  coordinator and workers cannot do with minions commands: add or change a goal without an owner vote row, adopt a
  draft other than the one voted, reuse a vote for another proposal, or vote (a poll answer is the owner's Telegram
  account). Workers are refused `goals propose|adopt` like every `backlog goals` write. **Limit:** the coordinator
  shares the runtime's uid and can write the DB with raw tools (Known limits); the host export is the backstop: it
  lists each goal it appends with its poll id, and the owner sees the diff. Option 2 closes this gap fully.
- **Without Telegram.** Sessions are always on (Decision 22); without a bot there is no gateway, so no poll is posted
  and no vote row exists: goals come from `goals.md` only.
- **Failure modes.**
  - **None of these:** the proposal closes; the runtime acks "Tell me in your own words what you want" and the
    session's next `propose` (with the owner's wording as one draft) starts a new poll. A free-text reply instead of
    a vote adopts nothing: the coordinator answers with a new `propose`.
  - **Duplicates:** `propose` refuses a draft whose id equals a goal in the file or an adopted one unless `--replaces`
    names it; two drafts of one proposal with the same id are refused. Semantic overlap is the prompt's job (step 2).
    A second vote on the same poll (the owner changes the answer) replaces the adopted record while it is not exported;
    after export it is a new proposal.
  - **Owner edits later:** after export the file wins (the record is hidden by id or `exportedAt`); an edit before
    export (the owner writes the same `## title` by hand) also wins by id. Marks (`goals set`) apply to adopted goals
    as to file goals, with `fileStatus` = open. The owner can change a goal from Telegram the same way (`goal: change
    <goal> …` -> `propose --replaces`).
  - **Adopted while a plan wake runs:** the running pass does not see it (it read the view at its start); the
    adoption changes the goals hash, so the next routine pass may plan again within `minPlanGapMinutes` and the daily
    cap. Writes to `goals.json` and `goals-adopted.json` are atomic (`writeGoalsState` pattern) and adopt takes the
    same lock as `goals record`, so a concurrent `record idle` cannot cover a goal it never saw (its hash differs).
  - **Proposal expired** (7 days, or superseded): a late vote is ignored with an ack "That poll is closed".
- **CLI** (folded into `backlog goals`, no new command): `goals propose --draft <json>... [--replaces <id>] --session
  <key>`, `goals adopt <voteRef>`, `goals proposals [--json]` (open proposals, for the session's handoff note).
  `backlog goals --json` gains `source` per goal and `proposals`.
- **Prompts** (the follow-up task changes them; not this one): `src/runtime/router-prompt.ts` thread and general
  session text: "A raw goal idea (`goal: …`): check the existing goals, draft 2-3 formulations (title, 2-4 lines,
  Measure), run `backlog goals propose`; never write goals.md, never enqueue the goal poll yourself; on None of these
  ask for the owner's words and propose again." `templates/plugin/skills/intake/SKILL.md`: a `goal:` message is not a
  task; `src/plugin/generate.ts` `goalsGuidance`: goals come from the file or an owner vote.
- **Test plan** (unit tier, fakes): propose validation (2-3 drafts, lengths, duplicate ids, `--replaces` unknown id,
  sessions off refused, workers refused); outbox items and options (None of these last); gateway: an owner vote adopts,
  a non-owner vote, a vote on another question and a None vote adopt nothing; `adopt` without a vote row, with a row for
  another proposal, and twice (idempotent); `goalsView` merge, `replaces` hiding, file-by-id wins; the exhausted hash
  lifts on adoption; host export appends once, rewrites a replaced block, never re-adds after the owner deletes it,
  keeps the owner's other text byte for byte; prompt snapshot assertions for the new text.

**Poll for the owner** (where the chosen goal lives):

1. **(Recommended)** State file `goals-adopted.json`, merged into the goals view at once, appended to the owner's
   goals.md by the host at `pull`/`start` for the owner to commit. Works with one bot and no remote; the residual risk
   is a coordinator forging state with raw writes, visible in the owner's diff.
2. Host publisher bot (Decision 17) asks the goal poll and, on the owner's tap, appends to goals.md and refreshes the
   runtime copy. Unforgeable, but needs the publisher installed (a git remote), and the poll comes from a second bot,
   outside the thread.
3. A task branch edits `.minions/goals.md` and lands with the host-signed approval of a sensitive path. Reuses
   existing gates, but goals arrive only after review and merge, and private installs (no goals.md in git) are left out.

**Implementation tasks:**

1. Runtime: proposals, `poll_votes`, `goals propose|adopt|proposals`, gateway apply, `goalsView` merge and hashes,
   with the unit tests above.
2. Host: export adopted goals into the owner's goals source at `pull`/`start`, mark `exportedAt`, with tests.
3. Prompts and docs: router-prompt thread/general text, intake skill, `goalsGuidance`, `docs/guide.md` and
   `docs/cli.md`.

## Decision 21. One owner, many projects (design)

Status: **design only (task-149), awaiting the owner's poll.** [multi-project.md](multi-project.md) designs five parts
the owner picks from: `doctor --all` and `upgrade --all` on the existing commands; one shared daily token cap pushed
by the host into each runtime's derived config dir and enforced by `spendCaps`; a cross-project view on the publisher
bot (renamed the host bot) while conversation stays one bot per project; teams that come back after a reboot through
the publisher's launchd service (an `autostart` registry mark, one start pass per boot); and `/observe` filing an
observation with a redacted evidence bundle into the project marked as the intake. No top-level command, no model on
the host (Decision 9 stands); about 1,000 non-test lines in all, nine cap-sized tasks.

## Decision 22. One coordinator context mechanism: headless sessions only (owner, task-152)

Status: **decided and built** (owner's poll on task-152: option 1; packages task-152.1 to task-152.5). Design and
options: [one-coordinator-context.md](one-coordinator-context.md); per-package records in
[smaller-minions.md](smaller-minions.md). Goal "A smaller minions".

- **One mechanism.** Of the two coordinator context mechanisms (the single interactive coordinator that restarted
  itself to reset and was restarted by routine wakes and crash starts, and the headless sessions under the supervisor
  with the gateway, Decisions 6 and 7), only the headless sessions stay. They are always on; the supervisor always
  runs.
- **The terminal session.** `minions start` attaches to window 0 of the tmux session `coordinator`: one interactive
  claude scoped `session:terminal`, without Telegram tools, Stop guard or automatic reset (the owner uses `/clear`;
  `coordinator handoff` stays). With Telegram the gateway is the wrapper's child and window 1 follows its log; without
  Telegram a UserPromptSubmit hook (`minions hook prompt`) shows the due notices at the next prompt.
- **No claude is restarted to reset or wake.** Gone: the routine's wake and crash start (`restart --wake`, `run
  --wake`), the global Stop guard, the unscoped context reset and its restart guidance, `minions session
  new|attach|list` (inventory C7). Plain `coordinator restart` (host upgrade, `--recover`) stays; the routine only
  sends planning messages to the `general` session.
- **Keys removed:** `coordinator.sessions.enabled`, `routine.minWakeGapMinutes`, `routine.maxWakesPerDay`; an old
  config's value is dropped on load. `coordinator.contextReset.*` stays: the headless sessions use it.
- **Trade-off accepted:** supervised (terminal-only) projects now spend model tokens in headless task sessions without
  the owner present, and the terminal session's context grows until the owner clears it.

## Decision 23. Security gaps on the host runtime (design)

Status: **built (packages 1-3: task-204, task-205, task-206); the owner chose option 1 (sandbox-backed isolation plus
value masking) on 2026-11-28.** [security-gaps.md](security-gaps.md) maps, from the
code, which process holds which secret and when, and designs the fix for the two "Known limits" below on the macOS
host runtime: keep granted secrets in the worker's own env and rely on the sandbox's same-sandbox process rule against
siblings (a broker and per-worker macOS users are weighed and not recommended first), add per-lease sandbox read
fences for sibling config dirs, logs, submissions and scratch, and mask known secret values (and their encodings) at
submit, at record, in the worker tail and in outbound Telegram text. The measure holds only with the sandbox on; this
project runs with `coordinator.sandbox false`, so `status` and `doctor` show isolation as off. Three packages of
at most about 400 lines (a fourth for the broker option, not chosen).

## Decision 24. No owner digest: every notification goes out at once (owner request, 2026-12-23)

Status: **built (task-208).**

- **Reason.** The owner: "the current digests are not useful; if we need some digests in the future, we'll add them".
  It also serves the goal "A smaller minions". Nothing is kept behind a flag.
- **Removed:** src/runtime/digest.ts, the outbox kind `digest`, `notify digest`, `notify enqueue --hold` and the
  per-kind default holds, the routine's hold-back step, the digest block of `minions status`, `routine.digestAt`
  (dropped when a config loads) and the numbered `Q<n> <answer>` route. Where an earlier decision mentions the digest,
  that part is history.
- **Now:** every item is due as soon as it is recorded and the gateway sends it on its next round, oldest first. A
  question with options is a native poll (src/runtime/polls.ts), the compute poll of Decision 18.2 included; a vote, a
  reply or a bare number (one open question) answers it.
- **Upgrade without a migration.** `next_attempt_at` counts only after a failed send, so an item that an earlier
  version held back is due at once.

## Decision 25. "update" from Telegram: the host service applies upgrade requests (owner request, 2026-12-23)

Status: **built (task-210); amended by [Decision 31](#decision-31-update-in-a-projects-chat-owner-request-2026-12-24):** the
owner's trigger is `/update`, which may build the agents' landed commits. This decision still holds for upgrade requests.
Code: src/host/update-pass.ts; for the owner: [guide](../guide.md#update-from-telegram).

- **No model on the host** (Decision 9 stands). The coordinator only records the existing `upgrade` request; the host
  service applies it with fixed commands. A request is a claim: it carries no command, path or branch that is used, and
  the service never applies `--sync` requests (`--from-container` before task-144.6), because they would build the
  agents' commits unreviewed. They stay open, approved or not, for the owner's `minions upgrade --from-container`; the
  `upgrade --all` the service runs syncs nothing, so it does not mark them `applied` either. *Task-235 removed `--sync`
  and `--from-container`: an old request that carries the payload is expired when the requests are listed.*
- **The publisher's poll does not gate the update** (task-144.6). The publisher asks about an open upgrade request with
  the same Approve / Not now poll as a publish request, but "update" already is the owner's word: the service applies
  the request at the first idle moment, answered or not. While it waits, Not now cancels it. Approve marks it
  `confirmed`, and the pass takes owner-approved requests too.
- **Progress in a host-owned file** (`<MINIONS_HOME>/service/update.json`), not in the request row: agents can write
  the row, and the progress names the tarball a rollback installs.
- **The running service drives the whole pass**, with the new CLI as child processes, and restarts itself afterwards
  (exit 75). A new CLI that cannot start is so still rolled back. A service stopped in the middle continues from the
  recorded phase; one stopped during the install rolls back.
- **No test gate before the switch** (the owner wants a quick loop): the build must succeed, and the rollback covers a
  broken runtime.
- **Packed installs build from source**, as `install.sh` does: no release tarball is published.
- **A linked checkout is rolled back in `dist/` only.** Its link and the owner's sources (also `templates/`) stay.

## Decision 26. The minions server (owner, 2026-12-23, design)

Status: **design only (task-209), nothing built.** The owner settled seven points in polls;
[minions-server.md](minions-server.md) records them verbatim and designs within them. Goal: "One minions server for all
my projects".

- **One host service, no model.** The publisher service becomes the server: it keeps every awake team running, creates
  projects, routes chat and still publishes. It runs a fixed command table, so Decision 9 stands.
- **One bot, one forum group** (removed, Decision 36). General takes the fleet commands and publish taps, and each project has a topic. Only
  the server polls. A project reaches Telegram through its own Unix socket, limited to its topic, and never holds the
  token (Decision 17). Only `telegram.owner` is heard. This replaces one bot per project and the open design in
  [telegram-threads.md](telegram-threads.md).
- **Agents work from the owner's repository.** Their worktrees live under the minions home. Work lands on the local ref
  `minions/main` first; the owner's `main` follows by strict fast-forward when that is safe. A hand-made commit on `main`
  is the next task's base. If the owner rewrites `main` below work it already had, landings halt; `--adopt-base` moves
  `minions/main` to the accepted `main`, so the removed commits do not return. `minions pull` and
  `upgrade --from-container` go.
- **The only write to an owner checkout** is that fast-forward of a clean, checked-out `main`. Owner hooks never run for
  agents, the working tree is denied to them, and verification commands get the Seatbelt profile that host-runtime.md
  D11 designed but nobody built. Agents can read all committed history, which the owner confirms at migration.
- **`sleep` and `wake`** park and resume a team, with no locking. The fleet forms of `status`, `doctor`, `upgrade`, `start`
  and `down` are the same commands outside a repo; there is no new top-level command.
- **`update` in General** records the same `upgrade` request that task-210's update pass applies (refresh the CLI from its
  install source, upgrade every awake project, roll back if unhealthy). There is no second mechanism. Sleeping projects
  do not block it and move to the new CLI on wake.
- **Order.** 34 tasks of at most about 400 changed lines: mailmind and chess-bot migrate first, minions last, and the old
  path works until then. About +1,615 and -1,485 non-test lines under `src/`, net about +130.
- **Effect on Decision 21.** Its built parts are reused, its shared budget stays unbuilt, and its host-bot view is
  replaced by the topics.

## Decision 27. Merge approvals from Telegram (owner request, 2026-12-23)

Status: **built (task-212).** Code: src/host/approval-pass.ts and `PublisherCore` in src/host/publisher.ts.

- **What.** The host service asks in the publisher bot about each integration that waits for a merge approval, once per
  (task, head): [Approve merge] [Not now]. The tap signs the approval on the host, records it with `work approve
  --signature` and runs `work publish`. A question whose head no longer waits loses its buttons. If the same head waits
  again without an answer, it is asked again.
- **Why.** The owner does not want to open a terminal for each sensitive-path change. The publisher bot already gives an
  approval that agents cannot forge (Decision 17): same token, owner check, nonce and state file.
- **What stays host-only.** The signing key and the signing; the token format, its lifetime and the runtime's
  verification are unchanged. The runtime's report is a claim: the token covers the task and full head in the host's own
  record, and the title and reason are only shown.
- **A crash during a press** is never retried: the next pass tells the owner that the approval may not be recorded.
- **`minions work approve` on the host stays** as the fallback: no publisher bot, or a declined, expired or failed
  question.

## Decision 28. Worktrees of finished tasks are removed automatically (owner request, 2026-12-23)

Status: **built (task-121).** Code: src/runtime/worktree-cleanup.ts, run by the dispatcher.

- **What.** After each pass the dispatcher starts one background step that checks at most one directory of `worktrees/`
  or `review/`: first those whose task status changed (a landing), then never-checked leftovers, then kept ones last
  checked 6 hours ago. No step runs during a drain or while an exclusive job waits for or uses the machine.
- **Removed only when** a lease names it and git has it registered as minions created it, no lease, job or run uses it,
  its task is done, delivered, cancelled or blocked, nothing is uncommitted or untracked, and its HEAD is in the base
  branch or in a head recorded as landed (a landed integration; `merge` evidence of an old squash-merged pull request).
  `git worktree remove` runs without `--force`. Branches stay, so a reopened task gets a new worktree.
- **Kept** worktrees are in the meta row `worktree_cleanup` with size and reason, shown by `minions status`. Each
  removal is a `worktree-removed` event and a dispatcher log line.
- **Left out.** Removing only `node_modules` from kept worktrees.

## Decision 29. Metrics-driven process experiments (owner, 2026-12-23)

Status: **point 1 and the finding procedure of point 2 (task-252), the reliability guard of point 4 (task-255), the
test-maturity rule of point 5 (task-256, src/runtime/maturity.ts), the experiment framework of point 6 (task-253,
src/runtime/experiments.ts) and point 7 (task-254, [multi-project.md](multi-project.md) part 6) are built, the rest is
design (task-251).** Goal: `metrics-driven-process-experiments`, which replaces "Observations from real use". The owner confirmed the nine points below after 13 questions. They build on the outcome
records of Decision 19: measure how the team works, change one thing at a time, keep what the numbers support.

1. **Weekly review in the coordinator.** One coordinator pass a week, no engineer.
   - `routine.reviewEveryDays` (default 7, 0 = off). The routine pass adds a `review` wake reason that many calendar
     days after the last review, from `routine.reviewHour` (default 8) in `routine.timezone` (the first review: from
     that hour on any day), only when 3 or more tasks landed since. The count is this project's until the fleet
     snapshot (point 7) adds the device's.
   - Built without a fixed weekday (the design said Monday 08:00): the cadence counts from the last review, so a review
     that a busy team delays moves the following ones with it.
   - The gates are those of a plan wake, and the review ends with the plan step: it replaces a plan message in the same
     pass and counts for the plan cap and gap (events `routine-wake`, `routine-plan-wake`, `routine-review-wake`).
     Intake must be open, since the review files tasks.
   - The runtime queues `/minions:orchestrate review` to the general session, as `PLAN_PROMPT` in
     src/runtime/routine.ts does for planning.
   - `minions backlog goals record review` writes the mark that ends the review (`review` in
     `<state>/goals.json`); the next one counts from it. `backlog goals --json` has `review` with the outcomes since.
2. **One finding file per week**, `docs/process/findings/NNNN-YYYY-MM-DD.md`, with a section per project on this device.
   - Each section has the numbers (landed, median tokens, median wall time, repair rate, holds, integration retries,
     regressions), what changed since last week, what is worth measuring next, and 1-3 hypotheses with a threshold.
   - The review files a `small` docs task with the content, and that task lands the file. Template:
     [findings/README.md](../process/findings/README.md).
3. **Owner contact: nothing weekly.** The owner gets one Telegram message when an experiment lands a process change
   (with the numbers before and after) or when a finding needs a decision. Findings are readable on request.
4. **Reliability guard (PROVISIONAL).** Cost and time may fall only while reliability does not. Three measures:
   - the share of landed tasks without a repair cycle (from the outcome records);
   - failures of the periodic tier (`verify:periodic` tasks);
   - bugs found after landing: the fix task carries `regression-of: <taskId>`, and the regression is counted on the
     outcome record of the task that caused it.
   - Built (task-255): `backlog create|update --regression-of <taskId>` writes `regressionOf` in the task's meta block.
     `regressions` and `regressionRate` are counted from the backlog on each read and not stored, because the outcome
     rows are written once (Decision 19) and a fix can be filed weeks later. `periodicFailures` counts the
     `verify:periodic` tasks created in the window.

   PROVISIONAL: the owner wants to revisit the regression link after four reviews. It is one meta field and one derived
   count, with no table, so it is easy to remove.
5. **Test-maturity rule.** How much testing a component needs follows its churn: the landed tasks that touched it in the
   last 30 days. A component is a top-level `src/<dir>` or a `packages/<name>`.
   - **Active** (3 or more tasks): tests for user-visible or risky behaviour only, and the reviewer asks for no more.
   - **Stable** (fewer): full coverage is expected. When a component turns stable, the review files a tests task.
   - The engineer and reviewer briefs show the rule. The owner's lists of component names in the project config,
     `testing.maturity.active` and `testing.maturity.stable`, win over churn.
   - Built (task-256): `minions backlog maturity` reads the merges of `agent/*` branches on the base. Files directly in
     `src/` are the component `src root`. A component that did not exist when the window started is active whatever its
     count. The window and the threshold are `testing.maturity.windowDays` and `testing.maturity.activeTasks`.
6. **Experiments change config-level knobs only:** role models, effort, verification commands, workflows,
   and `verification.preReview` (task-275, for H2).
   - Applied with `minions control` and time-boxed to about 10 landed tasks. A missed threshold is rolled back
     automatically with `control undo`, and the result is kept as an experiment record (Decision 16) either way.
   - `control undo` restores the whole overlay from before a revision (see Known limits), so the framework must not
     revert unrelated later changes.
   - Built (task-253): `control set|unset|apply --experiment`. The rollback restores only the experiment's own keys
     instead of the snapshot, and no other change may touch those keys while it runs. The allow list decides the keys:
     `roles.*.model`, `roles.*.effort` and `workflows.*` are allowed although `roles` and `workflows` are host-owned. The
     baseline is stored at the start, and a result without data for its metric counts as missed.
   - Never policy, capabilities, sensitive paths or budgets. Code changes to minions itself are normal tasks, not
     experiments.
7. **Cross-project.** Experiments also reach the other projects registered on this host (chess-bot, email-helper, ...).
   - **Out:** a new change-request kind, the reverse of `observation` (src/runtime/change-requests.ts,
     `fileObservation` in src/host/publisher.ts). The host service files the experiment task into the target project's
     backlog.
   - **There:** the target coordinator applies it within its own policy, without polling the owner. The result comes
     back here as an observation.
   - **Who:** only a project that landed 5 or more tasks since the last review.
   - **In:** the host service writes a redacted snapshot of the fleet's outcomes into this runtime's config dir (where
     `goals.md` is copied) and refreshes it on each service pass. The review reads the other projects' numbers there.
8. **First hypotheses.**
   - **H1:** the reviewer on `sonnet` for `small` / `risk:low` tasks: fewer tokens, same approval rate.
   - **H2:** skip the pre-review verify run when the engineer reported the fast tier green: shorter wall time. The
     merged tree is verified anyway.
   - **H3:** split earlier, at 2 repair cycles or 3M tokens. Starts after the first finding.
9. **Rejected alternatives.**
   - A `job` script instead of the coordinator: it cannot form hypotheses.
   - Findings kept only in the state dir: not reviewable, not versioned.
   - A weekly owner message: the owner asked for none.
   - This project changing other projects' config directly: it breaks per-project policy.

**Implementation tasks**

1. Review wake and procedure (points 1 to 3)
2. Process-experiment framework (points 3 and 6)
3. Cross-project snapshot and filing (point 7)
4. Regression link (point 4)
5. Test maturity (point 5)
6. H1: reviewer on `sonnet` for small, low-risk tasks (point 8)
7. H2: skip the pre-review verify run on a green engineer report (point 8)

## Decision 30. A usage limit pauses work and resumes by itself (owner request, 2026-12-24)

Status: **built (task-260, src/runtime/usage-limit.ts).** On 2026-12-23 the Claude plan's limit ended two workers and the
two sessions that were to decide about them. The limit reset 6 minutes later, but nothing tried again overnight.

- **Recognised by the whole final message.** The CLI ends a limited turn with one line, "You've hit your 5-hour limit ·
  resets 6pm (Europe/Oslo)", as an error result or a normal message. Only a turn whose final message is exactly that line
  counts; text that quotes it does not. The dispatcher reads it from the worker's output log, also for a worker that ended
  while no dispatcher ran. The session supervisor reads it from the session's stream.
- **One pause for the whole runtime** (meta `usage_limit`): the limit belongs to the account. While it is in force no
  stage is claimed, no session starts and no message is delivered. It ends when its time passes, so a restart changes
  nothing. `minions resume` ends it early.
- **Resume time:** the stated reset plus one minute. When it cannot be read, or has just passed (a late notice), the wait is
  15, 30, then 60 minutes at most. A worker log found late (no dispatcher ran) is read against the time it was last
  written: when that wait is already over, the stage runs again at once, without a pause or a message.
- **What is retried:** a stopped worker's lease is released without a hold, and the next claim keeps the attempt number. It
  is no repair cycle. It still counts as a claim for an owner budget set in attempts. A session's unanswered messages go
  back to its inbox, and its exit is no crash. Claude may answer several messages in one turn; they count as
  answered once the session has been silent for 10 seconds after a turn. A limit before that can deliver them twice.
- **Shown** as `usage limit, resumes at HH:MM (zone)` in `minions status`: the zone the notice names; for a wait without a
  stated reset, the episode's zone, else `routine.timezone`. The owner gets one message per pause; a retry that hits
  the limit again at once without a new reset time sends none. Each stop is an event `usage-limit`.
- **A limit on one model pauses everything**, also roles on other models: simpler, and the work waits at most until that
  reset.
- **Not covered:** the interactive terminal session, and roles on a process harness (Codex has its own limits).

## Decision 31. `/update` in a project's chat (owner request, 2026-12-24)

Status: **built (task-269).** Amends Decision 25. Code: src/host/update-launch.ts (the start), src/host/update-pass.ts (the
steps), src/runtime/gateway.ts; for the owner: [guide](../guide.md#update-from-telegram).

- **Why.** Decision 25 needs the publisher bot and its service. Without them "update" only left a request pending.
- **The gateway starts it.** `/update` from the paired owner starts a detached host process (`settings requests
  run-update`), which survives the upgrade that stops the gateway. No request row, file or outbox item starts it, because
  agents can write those. A poll vote is never a command. As with every host command, an agent that runs outside the
  sandbox (`coordinator.sandbox false`) acts as the owner's user and is not stopped by this.
- **The agents' landed commits are built without a separate review** (this reverses that point of Decision 25 for
  `/update` only): the owner's own `/update` is the approval, the same as `minions pull` and `npm run build` by hand.
- **One fast-forward.** For a linked checkout the updater fetches the upstream, exports the agents' refs, and moves the
  base branch once, to the commit that contains both. When there is none, nothing has moved yet and nothing is built.
- **No idle wait.** `upgrade --all` drains each project. The wait of Decision 25 stays for requests.
- **One implementation.** Backup, build, upgrade, health check, rollback and report are Decision 25's. `runOwnerUpdate()`
  takes a project and the project list, so the minions server can call it.
- **One at a time.** `<MINIONS_HOME>/service/update.lock` is held as an exclusive SQLite transaction by `/update` and by the
  service's pass. The system ends it with its process, so a dead updater or a reused pid never blocks the next one.
- **Recovery.** The next `/update` (or the service) continues from the phase in `service/update.json`. When the installed CLI
  does not start, the updater runs from the kept previous CLI. Agents' file tools are denied `service/`, because
  `update.json` names the tarball a rollback installs.
- **A host environment.** The updater gets an allowlist of the gateway's variables: no runtime variables, and no tool cache,
  temp dir or PATH entry inside the minions home, which agents can write in part. It has no ssh-agent.
- **Plain "update"** gets a one-line answer to send `/update`: the coordinator is a model and must not start it. Upgrade
  requests stay for the publisher's poll and the server's General topic (task-226).

## Reversed decisions

- Decision 11 (the routine with a 09:00 digest) and every other mention of the owner digest: removed by Decision 24.
- telegram-decisions.md D2 (tap buttons instead of native polls): native polls are built at the owner's request.
- roles-and-workflows.md D2 (roles only via owner-applied proposals) and host-manager.md Decision 4 (container
  requests need owner confirmation): the control layer applies coordinator changes directly.
- coordinator-sessions.md (thread sessions deferred, TG 264): built as phase 5.
- coordinator-sessions.md phase 10 / unattended-delivery.md item 7 (dispatcher waits for a spike): built as phase 1.
- bootstrap.md (GitHub delivery, "origin/<base> as the single source of truth", CI-gated auto-merge, GitHub in the
  container) and unattended-delivery.md (PR and CI sync, GitHub intake in the routine pass): removed by Decision 8.
- Risk-based testing (per-task tester on QA labels, sensitive paths or a reviewer's `needsQa`; README Testing):
  replaced by Decision 12.
- Decision 6 ("terminal-only projects keep the single coordinator") and Decision 13 (extra terminal sessions with
  `minions session`): replaced by Decision 22, headless sessions only.
- coordinator-sessions.md phase 7 (task sessions dispatch their stages) and the reset barrier, and unattended-delivery.md
  item 6 (`work advance`) and the routine's runnable wakes: removed by Decision 10.
- spec.md and bootstrap.md (three init profiles, the full init wizard, setup's opt-in local integration question):
  replaced by Decision 11.
- Decision 8 (local only: the owner exports and pushes every batch by hand): partly reversed by Decision 17. A host
  process pushes the base (or opens a pull request) after the owner's one-tap Telegram approval. The agents still never
  push or hold a push credential, and the rest of Decision 8 stands (no CI awareness or CI gate, no GitHub intake, no
  `git.push` / `pr.*` capabilities, no pre-claim sync from origin).

## Removed designs

Design documents of removed features were deleted (task-144.1); git keeps their text, and the decisions above say
what replaced them:

- `host-manager.md` and `host-manager-assistant.md`: the host manager and its setup assistant, removed by Decision 9.
- `bootstrap.md`: GitHub delivery, CI gates and the original bootstrap plan, removed by Decision 8 (its init profiles
  were replaced by Decision 11).
- `unattended-delivery.md`: PR and CI sync, GitHub intake and `work advance`, removed by Decisions 8 and 10 (the
  routine pass it designed is still built, see src/runtime/routine.ts; its digest was removed by Decision 24).
- `telegram-decisions.md`: the patched-fork Telegram plan, superseded by [telegram-channel.md](telegram-channel.md)
  (its D2 "buttons over polls" was reversed by Decision 5).

Container parts of documents that stay (the Docker runtime was removed by package F1,
[host-only-runtime.md](host-only-runtime.md), owner approval 2026-11-16; the documents keep the rest of their text):

- [host-runtime.md](host-runtime.md): everything that compares the host runtime with Docker or switches between them
  (`minions runtime set`, the Docker-to-host migration D8, the container Telegram and self-update paths). The host
  runtime it designs is the only runtime now.
- [agent-runtimes.md](agent-runtimes.md): the container side of process harnesses went with F-4, the rest of them (the
  Codex choices and the process runner) with task-324.5 and task-324.6. The document covers Claude Code only.

## Known limits (review of the build, 2026-10-31)

- **Secrets across workers: closed with the sandbox on** ([security-gaps.md](security-gaps.md), Decision 23). Per-lease
  read fences deny a worker's Bash every sibling's config dir, log, submission and scratch, and the secrets dir; a
  sibling's `ps eww` fails (measured by the macOS integration test against sandbox-runtime 0.0.81). Still open with
  `coordinator.sandbox false` (this project) or for commands under `unsandboxedCommands`/`sshHosts`: those run as the
  owner's user and read every same-uid env and file. `minions status` and `doctor` show `isolation` off then.
- **Secret values in results: closed** (masking does not depend on the sandbox; [security-gaps.md](security-gaps.md)
  part C). Known values of 8+ bytes and their JSON, base64 and percent forms are masked at submit, at record, in the
  worker tail and in outbound Telegram text. Not caught: derived or re-encoded values, values under 8 bytes, values
  committed to the repo; a granted worker can still print its own secret (the prompt forbids it).
- **Process-harness roles** do not receive owner secrets or `env` yet; a launch of a role with a grant is refused.
- **`control undo`** restores the overlay snapshot from before a revision: later changes are reverted too, and the
  response lists every key it changes.
- **`ci` marker**: landing already waits for CI where minions knows CI (PR required checks; the local integration
  gate's verification commands), so the marker documents the flow and selects nothing extra yet.

## Decision 32. Startup prompts the owner already answered (owner request, 2026-12-25)

Status: **built (src/runtime/startup-prompts.ts).** Every restart and upgrade left the terminal coordinator at a prompt:
Claude Code asks about each `--add-dir` folder it does not trust, for that session only, and about bypass permissions
mode, because the launch loads no user settings (`--setting-sources=`).

- **Folders minions created are trusted.** Before claude starts, the wrapper sets `hasTrustDialogAccepted` for the
  workspace, the state dir and the agents' clone in the `.claude.json` of the config dir in use, under Claude Code's lock.
- **The owner's repository is not.** In the checkout layout the working directory is a worktree of it, and trust would
  cover the whole repository. Claude Code asks once there, and that answer lasts.
- **The bypass warning** is skipped only when the project is in `bypassPermissions` and the owner accepted it for good in
  their own user settings (`skipDangerousModePermissionPrompt: true`). minions never sets that itself.
- **A failure changes nothing:** without a readable `.claude.json`, or when its lock stays taken, Claude Code asks as before.
  A lock older than 30 s was left by a killed process and is removed once.

## Decision 33. The minions server on telegram-hub (owner request, 2026-12-25)

Status: **built (src/host/server-hub.ts).** Amends Decision 17, which gave the publisher a bot of its own. The owner already
runs telegram-hub, with one bot for every project, and wants no second bot and no group.

- **What still protects a push.** Decision 17's separate bot kept its token from the agents. On the hub three things do that:
  the server has its own key, in the same host-only store; the sandbox denies `~/.telegram-hub` and that store; and the hub
  delivers a tap only to the project that sent the button. The nonce, the stored commit and the second check before the
  push are unchanged.
- **Who the owner is.** The hub accepts one paired Telegram account, so `telegram.owner` is not needed.
- **What is weaker.** An agent outside the sandbox (`coordinator.sandbox false`) could read the server's key and reword a
  question, though not press its button. Such an agent already acts as the owner's user (Decision 31).
- **Opt-in.** A bot of its own works as before. The bound group is removed ([Decision 36](#decision-36-telegram-hub-is-the-only-channel-owner-vote-2026-12-26)).
- **Projects with a topic in the group** moved along with `minions auth publisher --hub` (task-283) until Decision 36.

## Decision 34. Fleet watch (owner, 2026-12-26)

Status: **built (task-328, task-329), owner-confirmed.** [multi-project.md Part 7](multi-project.md#part-7-fleet-watch) has the owner's
decisions verbatim, the thresholds and the tasks. Extends Decision 29 point 7 from a weekly look to an hourly watch.

- **What.** A host service pass checks every running project, minions included, on the hourly status collection.
- **Breaches.** Failures always file; the repair rate, integration retries, holds and regressions file against the
  project's own 30-day figures, from 5 landed tasks on. The thresholds are defaults in code, tuned by experiments.
- **Result.** One open `fleet-watch` idea per cause and project in the intake project, with the redacted observation bundle.
  No message to the owner. `/observe` stays for free-text reports.
- **No new state, setting or command.** The intake backlog's own tasks decide whether a cause is filed again.

## Decision 35. Smaller minions, round 2 (owner votes, 2026-12-26)

Status: **being built, one task per row** of [Inventory round 2](smaller-minions.md#inventory-round-2-2026-12); the
measured result of each removal is under [Removals (round 2)](smaller-minions.md#removals-round-2).

- **R11, dashboard: remove (built, task-324.11).** The owner's vote: remove it, finding 0003 can measure another way. Gone:
  `minions status --dashboard` with its options, and `/dashboard` in the chat (now an ordinary message to the coordinator).
- **Kept:** the data it read, and `status --json` unchanged. Finding 0003 reads the session transcripts directly.
- **Trade-off accepted:** no command shows the tokens and time per stage of each task; the leases, evidence and usage
  events in the runtime DB still hold them.
- **R18, the Claude key methods: removed (task-324.12).** The owner voted to remove `api-key`, `helper`, `jbcentral` and
  `auth refresh`: every project runs on the subscription login. The login and its headless token stay as they were.
- **A project that still stores a key method is refused** by `minions start` and reported by `minions doctor`; both name
  `minions auth set login`, which replaces the setting and deletes the old key file. A `defaults.json` with one is ignored.
- **USD is only an estimate at API prices, never a bill.** The billing detection is gone: every tally has tokens and the
  estimate, a USD budget is refused, and USD caps are shown, not enforced. Token caps (Decision 15) are the real stop.

## Decision 36. telegram-hub is the only channel (owner vote, 2026-12-26)

Status: **built (task-324.8).** Amends Decision 33: the bound Telegram group with a topic per project is no longer an
opt-in. The owner voted to remove it together with a project's own bot ("the hub is the only channel"). A bot of its own per
project is a separate removal (smaller-minions R7) and works until then; so does the publisher's own bot.

- **Removed for the owner:** `/here`, the default `telegram.group` (`defaults unset telegram.group`, its line in `defaults show`
  and `telegram.group` in its `--json`), topics made in a group by `new project` and `setup`, and the move of such projects by
  `auth publisher --hub`. No key of the project configuration changed, so `REMOVED_KEYS` has no new entry.
- **The fleet commands need the hub.** With a publisher bot of its own the server answers `/publish` and `/help` in the private
  chat, as it did without a group; questions open in a group are asked again there.
- **Old projects.** A project whose registry entry still has a `topicId` is refused by `minions start`, which names
  `minions auth telegram --hub`; storing the hub key clears the field. Nothing else reads it. Nothing is moved automatically.
- **Old files load.** `telegram.group` in `defaults.json` is ignored, and the `chat_id` column of `tg_messages` stays, unused.
- **Unchanged:** the hub key in the token's place, the fleet commands and publish taps on the hub, the gateway's lock, and
  packages/telegram-channel with its own `groups` option.
