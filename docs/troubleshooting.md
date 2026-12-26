# Troubleshooting and recovery

Common failures and the exact commands that fix them. Run every command on the host, in your
project checkout, unless a step says otherwise. Two commands are always the first step:

```sh
minions status            # queue, workers (leases), pause/drain state, channel
minions doctor            # host health checks; --json for details
```

Everything below works from the terminal without Claude. See [cli.md](cli.md) for every command.

## Before risky steps: back up the runtime state

The backlog, notes, worker briefs and results, and the runtime database (leases, events, approvals,
publications, outbox, pause controls) live in the project's runtime state dir
(`<project>/host/state`). Back them up before an upgrade or any manual repair:

```sh
minions export --state                       # writes <project>/exports/state-<time>.tar.gz
minions export --state ~/backups/proj.tar.gz # or an explicit file (never overwritten)
minions export --state --dry-run             # what is included and excluded
```

The archive is a tarball with a `manifest.json` (format version, creation time, minions version, DB
schema version, every file's size and sha256) and a consistent snapshot of the runtime database
(`VACUUM INTO`, safe while the runtime is running). It never contains secrets: tokens, the Claude key
and the Claude login are not in the state dir, and as a safeguard symlinks, hard-linked files,
secret-like names (`.env`, `*.pem`, ...) and files that contain a mounted token are skipped and
listed in the manifest. `import/`, `exports/`, `logs/`, caches and the workspace (clone and
worktrees) are not included.

Restore into a running runtime (for example a fresh project after `minions start --no-attach`):

```sh
minions import --state ~/backups/proj.tar.gz --dry-run   # validate the archive only
minions import --state ~/backups/proj.tar.gz
```

The archive is validated on the host and again in the runtime (manifest, checksums, allowed paths,
regular files only, DB integrity and schema) before anything changes. The restore is refused
(`CONFLICT`) while a worker lease is active, a live coordinator holds the project lock, or the session
supervisor (`minions coordinator supervise`) or autopilot dispatcher (`minions work dispatch`) runs: let the
workers finish or cancel them (`minions work cancel --all`), then rerun; or pass `--force`. A forced
restore stops a running supervisor and dispatcher (SIGTERM, only the process its lock names, checked by pid
and start time) right before it swaps the database in; the coordinator starts them again on the restored
state. One that does not exit in time keeps its lock row in the restored DB and exits by itself once it
notices the database file was replaced. Before a forced restore run `minions pause --starts`: a still-running
coordinator could otherwise claim new leases before the restart.

Leases the backup has marked active are released by the restore (no worker holds them in this
runtime), and their tasks go back to the queue; worktrees and branches are kept. After `--force`,
workers that were still running lose their lease (their submit is refused), and the running
coordinator keeps the project lock (its lock row is carried into the restored DB, so no second
coordinator can start). Then run `minions settings restart`: it restarts the coordinator with the
recovery prompt (`/minions:recover`), which re-dispatches the released tasks. The replaced state is
moved to `<state>/pre-restore/<time>/` inside the runtime; the newest three copies are kept, older ones
are removed. The archive copies in the runtime import and export dirs are removed after use.
Open upgrade requests in the backup were made for the runtime that wrote it: from a backup of the
removed Docker runtime they are marked `rejected` as obsolete; from an older backup that does not record its runtime they are marked
`expired`. Check with `minions settings requests --all`.

## The runtime does not start

Symptoms: `minions start` fails, or `minions doctor` fails a host tool or runtime check.

```sh
minions doctor            # names the missing tool (tmux, claude, backlog, git) or the failing runtime check
minions start             # restarts the runtime's tmux server and attaches
```

Your work is not lost: the clone, worktrees, backlog and runtime database live under
`<project>/host/{workspace,state}` and survive `minions down` and restarts. Never run
`minions uninstall --delete-data` to "fix" a start: it deletes them. A project created for the removed
Docker runtime is refused with `INCOMPATIBLE_RUNTIME` and the migration steps
([design/host-only-runtime.md](design/host-only-runtime.md#migration-of-a-docker-project)).

## A team does not stay up

The host service keeps the coordinator of every awake project on the minions server (it has a Telegram topic or
`layout: "checkout"`) running. When the coordinator is gone, the service runs `minions start --no-attach` after 1, 5 and
15 minutes. After the third failure it sends one message in General ("shop does not stay up: ...") with the last error,
and stops trying. Fix the cause (`minions doctor` in that repository), then run `minions start` there; a reboot or an
update of minions also makes the service try again. `minions down` marks a project asleep, so it is never started for you.
A project without Telegram is not started for you either (the log says so once): run `minions start` in a terminal there.
A team that stays "falling asleep" still has a worker, a job or an integration running: `minions status` in its repository
lists them, and `minions down --now` there stops the team without waiting.
When the service's PATH has no `tmux`, it cannot tell whether a team runs: `status` in General and one message per team
say that the running check could not run, and nothing is started. The service gets the PATH of the shell that ran
`minions setup`: run it again from a shell where `tmux`, `claude`, `git` and `node` are on PATH. From a shell without
one of them, `minions setup` keeps the existing service file and warns.
Other projects are started once after a reboot. The log is `<MINIONS_HOME>/publisher/publisher.log` on macOS.

## Claude authorization expired

Symptoms: the coordinator or workers report authentication errors, `minions start` exits with
`AUTH_REQUIRED`, `minions doctor` fails its Claude auth check.

- `login` method (default): the runtime uses your Claude Code login on this Mac. Log in again on the
  host (`claude`, then `/login`), then restart the coordinator.

  ```sh
  minions settings restart  # or: minions down && minions start
  ```

- `api-key` / `helper` / `jbcentral`: re-read the key source on the host.

  ```sh
  minions auth show         # method, source, key file status and the last refresh (never the key)
  minions auth refresh      # re-run the helper / re-read the source now
  ```

  For `jbcentral`, make sure the Central proxy works on the host (`central proxy start --ensure-updated`)
  and rerun `minions auth refresh`. To switch methods: `minions auth set <login|api-key|helper|jbcentral>`,
  then `minions down && minions start`.

## The coordinator died or is unresponsive

Symptoms: `minions status` shows no coordinator, Telegram stops answering, the tmux session is gone.

```sh
minions status                  # are workers still active? is a drain or pause set?
minions start                   # relaunches (or attaches to) the coordinator; recovery runs first
minions settings restart        # graceful restart of a running but stuck coordinator (refused while workers are active)
```

On start the coordinator reconciles leases, branches and completed external actions before it retries
anything, and reads its handoff (`minions coordinator handoff --read` inside the runtime). The last exit
reason is recorded in `<state>/coordinator-exit.json`; restarts done for context resets log to
`<state>/logs/context-reset.log`. If `minions start` says another coordinator holds the project lock,
attach to it with `minions start` instead of launching a second one.

## The coordinator waits at a Claude Code startup prompt

Symptoms: `minions status` shows `coordinator: NOT READY`, `minions doctor` fails `coordinator.ready`, you got one
message with an attach command, or `minions upgrade` fails its `coordinator` step. Telegram may still answer, because
its messages go to other sessions.

Claude Code asks before it starts a session (trust this folder, an added directory, bypass permissions mode, login)
and preselects "No, exit". Before the launch, minions marks the folders it created itself (workspace, clone, state) as
trusted, and passes on `skipDangerousModePermissionPrompt` when you set it in your Claude Code user settings, for a
project in bypass permissions mode. Every other prompt, also trust in your own repository, is your decision. Attach with the command shown
(`tmux -L minions-<id> attach -t coordinator`, or `minions start`), read each prompt and answer it; there can be
several in a row. The status clears when the session starts. After a failed upgrade, answer the prompts first.

Login and trusted folders are kept per `CLAUDE_CONFIG_DIR`. A restart or upgrade keeps the directory the running
coordinator was started with. To change it, run `minions down`, then `minions start` with the new one; the start and
`minions status` then warn that Claude Code may ask again. `minions start` records the directory, so the minions server
starts the team with it too ([Host defaults](guide.md#host-defaults)); `minions doctor` shows it in `claude.auth`.

### Check the detection by hand

This uses only throwaway state: its own `MINIONS_HOME`, config directory and project, and so its own tmux socket. Run
it in a new terminal, and do not log in or enter a token in it.

```sh
T="$(mktemp -d)"; echo "$T"
export MINIONS_HOME="$T/minions" CLAUDE_CONFIG_DIR="$T/claude" MINIONS_CREDENTIAL_STORE=file
mkdir -p "$T/project" "$T/claude" && cd "$T/project"
git init -q -b main && git config user.name test && git config user.email test@example.com
git commit -q --allow-empty -m init
minions init --private --mode independent --yes
minions start                   # Claude Code stops at its first prompt; do not answer, detach with Ctrl-b d
sleep 90
minions status                  # coordinator: NOT READY ... tmux -L minions-<id> attach -t coordinator
minions doctor                  # [FAIL] coordinator.ready
minions upgrade                 # [FAIL] coordinator: restarted, but ...
minions down                    # stops only this project's tmux server and helpers
cd / && rm -rf "$T" && exit     # the exported variables end with this terminal
```

The new config directory has no login, so the first prompt is Claude Code's own setup, which is enough for this check.
The throwaway project has no bot, so its alert stays queued and is not sent.

## Orphaned supervisor or dispatcher after a state restore

Symptoms (host runtime): `minions doctor` warns `helpers.orphans: N orphaned helper process(es)`; `ps`
shows more than one `minions coordinator supervise` or `minions work dispatch` for the project, some of
them days old; sessions or autopilot workers act on state that no longer matches `minions status`.

A state restore (`minions import --state`) moves the live database to `<state>/pre-restore/<time>/` and
swaps the backup in. A supervisor or dispatcher that was running keeps the old database file open and
still sees itself as the lock holder there. Current versions refuse the restore while either runs (or stop
them with `--force`), and both exit by themselves once they notice the database file was replaced. Older
versions, or a helper started between the stop and the swap, can leave such a pair running. Doctor lists
each process whose working directory is this project's state dir but which does not hold its lock in the
current database, with the command to stop it; it never stops anything itself.

They are stopped automatically: `minions start` (host runtime) stops both kinds, and a supervisor or dispatcher
stops orphans of its own kind right after it takes its lock (its log says `stopped orphaned ...`). A process
counts as an orphan only when it is still the same non-holder (pid, start time, working directory) after five
seconds, so a helper that is just starting is left alone. It gets SIGTERM; one that does not exit within 20 s is
reported with its `kill` command. To stop them by hand:

```sh
minions doctor                               # helpers.orphans: the pids and the exact kill command
ps -o pid,lstart,command -p <pid>,<pid>      # confirm they are the old `coordinator supervise` / `work dispatch`
kill <pid> <pid>                             # SIGTERM: they stop their sessions and workers first
```

The lock holders keep running; the coordinator starts a helper again by itself when its lock is missing or stale.
After an upgrade you do not need to do this: `minions upgrade` stops the lock holders itself (host runtime), and a
helper whose config stops loading after the CLI or the config revision changed exits by itself (its log says
`exiting so the coordinator wrapper starts the installed build`).

## A lease is stuck

Symptoms: `minions status` shows a worker on a task for far longer than its turn limit, the task never
moves, or a restart is refused because "worker leases are active".

```sh
minions status                        # the active leases and their tasks
minions work cancel <taskId>          # release that task's active worker leases (no result)
minions work cancel --all --reason "stuck after a restart"
minions resume --starts               # if starts were left paused (status shows paused or draining)
```

Cancelling keeps worktrees and branches; a late submit from the cancelled worker is refused, and the
task is marked `blocked` ("owner cancelled" note) so the coordinator does not re-dispatch it. Set it
back to `ready` (`minions backlog update` or Backlog.md) to have it picked up again. If an upgrade drain is waiting on the lease,
`minions upgrade --now` releases the remaining workers instead (reported as interrupted).

## Nothing starts: usage limit

Symptoms: `minions status` shows `usage limit, resumes at HH:MM (<time zone>)`, and you got one message about it.

The Claude plan's limit stopped a worker or a coordinator session. You don't need to do anything: the stopped stages and
decisions run again at that time, also after a restart. If you raised the limit in the meantime (more usage, another
plan), continue at once:

```sh
minions resume --starts
```

To see the whole sequence without a real limit, run this in a checkout of the minions repository (after `npm ci`):

```sh
npm run demo:usage-limit
```

It runs the dispatcher and the session supervisor against a fake `claude` in a temp dir with a simulated clock, and prints
each step: a worker and a decision session hit the limit, both helpers restart, the clock passes the reset, and both tasks
finish. It never reads or starts live sessions.

## Telegram: pairing, no replies, or "another process is polling this bot"

```sh
minions status                # configured vs effective channel, and why Telegram is off
minions telegram status       # pairing policy, whether the running coordinator has Telegram, the poller check
minions doctor                # telegram, telegram.credential, telegram.bot, telegram.plugin, telegram.poller checks (manager.* for the host manager bot)
```

- **Pairing.** DM your bot; it answers with a code. In the coordinator terminal (`minions start`), type
  `/telegram:access pair <code>`, then `/telegram:access policy allowlist`. Pair only yourself.
- **Telegram is off ("terminal only").** Store the bot token with `minions auth telegram` and make sure
  the channel is `auto` or `telegram` (`minions channel set auto`), then `minions down && minions start`.
- **With telegram-hub** (`minions auth telegram --hub`). Pairing and polling are the hub's: check it with
  `telegram-hub status`. "The telegram-hub service cannot be reached": start it (`telegram-hub service install`).
  "Connect the project again": its key is no longer valid, run `minions auth telegram --hub` and restart.
- **"another process is polling this bot" (409 Conflict) or the poller check fails.** Each bot can be
  polled by one coordinator only. Use one bot per project (or telegram-hub for all of them), stop the other project's coordinator, or run
  this project in terminal mode (`minions channel set terminal`). If the poller is not the coordinator's
  own (for example after someone started an extra `claude` with the coordinator's config dir), restart it:
  `minions settings restart` (or `minions down && minions start`). Never start an interactive `claude`
  with the coordinator's `CLAUDE_CONFIG_DIR`: it takes over the bot.

## Token problems (Telegram)

Symptoms: `minions doctor` reports the Telegram credential missing or invalid, the bot does not start.

```sh
minions auth telegram                   # store a new bot token (BotFather /token or /revoke)
minions down && minions start           # restart the coordinator with the new token
```

Tokens are stored only on the host (a 0600 file) and copied into the runtime's secrets dir at start and
on `minions upgrade`; they never enter the state dir or a state backup.

## Publishing: no question in Telegram, or a refused or failed publish

The publisher ([guide](guide.md#publishing)) is one service per Mac. Start with:

```sh
minions doctor                  # the publish, publish.service, publish.auth and publish.last checks
minions settings requests --all # the coordinator's publish requests and the publisher's outcome per request
```

- **No question arrives.** `publish` names what is missing: no git remote (publishing is unavailable; add `origin` and rerun `minions setup`), no publisher token (`minions auth publisher`), or no owner id (`minions defaults set telegram.owner <id>`; until then the publisher accepts no one). Send `/start` to the publisher bot once from your account: a bot cannot message you before that. `publish.service` not running: rerun `minions auth publisher` (it reinstalls and restarts the service). Its log is `<MINIONS_HOME>/publisher/publisher.log` on macOS and `journalctl --user -u minions-publisher` on Linux. The runtime must be running for its requests to be read (`minions start --no-attach`).
- **`/here` gets no answer.** Another group is bound (`minions defaults show`; `minions defaults unset telegram.group` releases it), you sent it outside General, or your messages are anonymous (turn off "Remain anonymous" in your administrator rights). The publisher log names each dropped update once a group is bound.
- **"another process polls the publisher bot" (409).** Only one process may poll a bot: another minions home, another Mac, or a coordinator wrongly given this token. `minions auth publisher` refuses a coordinator bot, and `minions auth telegram` refuses the publisher bot, but a bot reused elsewhere cannot be detected. Stop the other poller or create a new bot.
- **"not asking ... the outgoing range has N finding(s)".** The scan found a secret-like file, a secret-shaped added line or a file of 5 MiB or more in the commits to publish. Nothing was pushed and the request is `rejected`. The finding names the path and the kind, never the value. The fix belongs in a task (remove the file from history before it is ever published, or keep large assets out of the repository); if you are sure it is a false positive, publish by hand: `git merge --ff-only minions/<base>`, then `git push origin <base>`.
- **"origin/<base> moved ... not a fast-forward".** Someone pushed to the remote since the agents last integrated. Merge the remote into your base: `git merge --ff-only minions/<base>` (your base to the agents'), `git pull --no-rebase origin <base>` (merge the remote's commits on top); the team continues from your base. Then send `/publish <project>` or let the coordinator propose again. The publisher never merges, rebases or forces.
- **"its agents still work in a private clone".** The project was set up before the minions server, and publishing works only for projects on it. [Move it](guide.md#moving-a-project-onto-the-server); the message names the last minions version that can do that.
- **The push failed: authentication.** `publish.auth` shows what the service sees. SSH remotes need an ssh-agent with your key in the service's session (launchd agents on macOS get the session's agent; a systemd user unit usually has none), or a repo-scoped deploy key with write access: `minions settings set publish.deployKey /absolute/path`. HTTPS remotes need a credential helper that answers without a prompt. The request is `failed`; the coordinator reports it and can propose again once it is fixed.
- **Pull-request mode: "nothing was pushed: `gh pr list` failed".** minions first looks for its open pull request and pushes nothing when it cannot. Install the GitHub CLI and run `gh auth login` on the host, then publish again.
- **Pull-request mode: "`gh pr create` failed".** Check `gh auth status` on the host. The branch `minions/publish-<sha>` is already pushed, so you can also open the pull request by hand.
- **The question disappeared or a button says "expired".** A newer request superseded it (the coordinator proposed a later commit), or it was older than seven days. Nothing was pushed; answer the newer question, or send `/publish <project>`.

## A failed or interrupted upgrade

```sh
minions upgrade --dry-run       # the steps it would take
minions upgrade                 # a rerun finishes an interrupted upgrade (it remembers the pause it made)
minions upgrade --now           # do not wait for workers: release them (re-dispatched afterwards)
minions resume --starts         # if starts stayed paused after an aborted upgrade
minions resume --drain          # clear a drain request left behind
```

The upgrade never removes the runtime workspace or state and never re-clones the repository. A failure
before the coordinator restart resumes starts. If the CLI itself must be rebuilt, the upgrade prints the
exact command (or rerun with `--rebuild-cli` in a minions checkout you reviewed). `minions upgrade`
regenerates the plugin and the shims, and stops the detached
session supervisor and dispatcher before the coordinator restart, so they come back on the new build; there is no
need to kill them by hand. Its `helpers` step names a helper that did not exit, with the exact `ps` and `kill`
commands; `helpers-check` says whether they are back (else the coordinator's watch starts them within a minute;
check with `minions status`). If the state
is damaged after an upgrade, restore the backup you took before it (`minions import --state <file>`),
then `minions settings restart`.

## Landings wait: the sandbox profile cannot be applied

Only in a project with `layout: "checkout"`. Its verification commands run under `/usr/bin/sandbox-exec`; when that
fails, the task's verify step ends as blocked, landings wait, and `minions doctor` shows `verification.sandbox` as
failed with the reason. Run `doctor` from a normal terminal (a sandboxed one cannot apply a second profile). A
repository with a separate git directory (`git init --separate-git-dir`) is refused. Queued landings continue by
themselves within a minute once the check passes; a blocked task has to be set back.

## The verification gate fails under load

The coordinator verifies each merge on the merged tree (`git merge --no-ff
--no-commit`, then the verification commands) while engineers and testers run their own suites on the
same machine. Two kinds of failure come from that load, not from the change:

- **Timeouts.** A test that passes alone fails on its time limit. Raise the test runner's default
  timeout moderately and make tests that assert wall-clock bounds deterministic (inject the clock or
  the budget, wait on events instead of fixed sleeps). Do not add blanket retries: they hide real
  failures.
- **Thread and process pressure.** Several suites at once can exhaust threads or file descriptors on
  your Mac: `failed to create new OS thread ... errno=11`, `spawn ... EAGAIN`, `cannot fork()`, a test
  runner `EPIPE`. The runtime has no process limit of its own. Bound the suite's own concurrency so
  that the gate and two worker suites fit together, or lower `execution.maxActiveTasks`.

This repository's own `vitest.config.ts` does both: a 20 s default test timeout, at most 2 test
workers (`MINIONS_TEST_MAX_WORKERS` overrides it), and fewer threads per spawned process
(`--v8-pool-size=1` in `NODE_OPTIONS`, `UV_THREADPOOL_SIZE=2`, and `BUN_JSC_useConcurrentJIT=0` for the
Bun-built `backlog` CLI). With 4 workers one full `npm test` peaked near 120 threads that way, down from
about 190 with vitest's per-core default, so three suites fit next to the coordinator and its workers.
`npm test` runs two tiers: `npm run test:unit` (no subprocesses; any spawn fails the run) and
`npm run test:integration` (the files listed in `test/tiers.ts`, which run git, the CLI, `backlog`, and
other children). Workers follow one testing rule: engineers run the typecheck and the unit tier (targeted
files while iterating), reviewers run no tests, task testers run targeted checks, and only the local
integration gate (and QA sweeps) run the integration tier or the full suite. Nobody reruns tests on the
base branch for a baseline. `minions work record` refuses a `complete` engineer result that reports a
failing check, a skipped verification command, or no passing test run.

The integration tier is kept small (task-137): on 2026-11-14 it was 61 files (the publisher's push tests against a bare remote, test/host/publish-git.test.ts, joined it), 736 tests and 147 s of summed
test time, down from 162 files, 3246 tests and 736 s on 2026-10-30. What stays there runs real processes
end to end: the built CLI and its git-URL install, the real Backlog.md CLI,
host setup, upgrade and the host runtime's processes, the coordinator lock and permission mode, the
worker runner and the local integration gate over real git, the sandbox and harness runners, coordinator
sessions and the supervisor, the hook shell entry points, and the Telegram channel launch. `test/tiers.test.ts` caps the list at 65 entries: write a new test as a unit test on
the in-memory git fakes (`test/host/fs-git.ts`, `test/runtime/fake-git.ts`) unless it needs a real process.

The unit tier runs in worker threads, without the fsync of atomic writes (`test/setup/no-flush.ts`); a file that calls
`process.umask()` or `process.chdir()` goes into `PROCESS_STATE_TESTS` in `test/tiers.ts`, which runs on forks.
`test/tiers.test.ts` caps the unit tier at 35,000 lines of test files. Measurements and past prunes, the latest
on 2026-12-25 (task-308, task-309): [docs/qa/2026-12-unit-tier.md](qa/2026-12-unit-tier.md#later-prunes-2026-12-25-task-308-and-task-309).

**In the sandbox.** Both tiers pass in a worker's sandbox and under the gate's profile. `/tmp` is closed in both, so tests
write only below `os.tmpdir()`; a test of Unix sockets uses `withHome(true)`, because a longer path does not fit. Skipped there:
the topic hub's socket tests (a worker cannot open sockets; the gate runs them), and in both the coordinator's startup prompts
in tmux and the tests that apply a Seatbelt profile themselves (profiles do not nest). After a change to the sandbox rules, the
gate's profile or the coordinator's start, run these from a normal terminal on a Mac: `npx vitest run --project integration
test/runtime/lease-isolation.test.ts test/runtime/gate-sandbox.test.ts test/runtime/coordinator-ready-tmux.test.ts`.

A test file that reports 11-15 min and "Test timed out in 20000ms" on a Mac usually means the machine slept during the
run: compare the time with `pmset -g log | grep 'Entering Sleep'`. The suite blocks idle sleep while it runs
(`test/setup/keep-awake.ts`), but not a closed lid, or a run that starts in a short background wake (`DarkWake` in the log).

**When a new test is worth adding.** Add one when it would catch a failure no existing test catches: a new behaviour,
a fixed bug, or a refusal of a security gate. Otherwise extend the existing test of that behaviour. In a table keep one
case per rule or branch, and loop over the cases inside one test (name the input in the assertion message). Do not
assert prompt or message prose unless code or a safety rule depends on it. Inject the clock instead of waiting; a unit
test that takes over 0.5 s on an idle machine needs a reason. Over the size budget, merge or delete tests first.

## Still stuck

- `minions doctor --json` and `minions status --json` give the full picture for a bug report
  (they never print tokens).
- The hook log is `<project>/host/logs/hooks.log`.
- The attach command is printed by `minions start --no-attach` (`tmux -L minions-<id> attach -t coordinator`).
