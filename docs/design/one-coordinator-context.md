# One coordinator context mechanism: design

Status: **decided: option 1, headless sessions only** (the owner's [poll](#poll-for-the-owner) on task-152; recorded as
[autonomy.md](autonomy.md) Decision 22). **All five [packages](#implementation-packages-option-1) are done**
(task-152.1 to task-152.5; decision records of packages 1 to 4 in [smaller-minions.md](smaller-minions.md)). The
facts and tables below describe the code before the change. Goal: "A smaller
minions" ([smaller-minions.md](smaller-minions.md), "Gap to the goal"). Read against `main` at `17ed552f`. Related:
[coordinator-sessions.md](coordinator-sessions.md), [autonomy.md](autonomy.md) Decisions 1, 6, 7, 10 and 18.2.

**Removed 2026-12 (owner request):** the owner digest described below is gone; every notification goes out at once
([autonomy.md](autonomy.md) Decision 24).

## Facts from the code

- **Which launch runs is one predicate.** The wrapper (`coordinatorWrapper`, src/runtime/coordinator.ts) starts
  `minions telegram gateway` as its child when `isGatewayLaunch` holds: `coordinator.sessions.enabled` is true *and*
  Telegram is enabled through the minions channel server. In every other case the child is the **single interactive
  coordinator** (`claude` with the channel server under `--channels` when Telegram is on). Sessions on without
  Telegram logs "coordinator sessions need Telegram" and runs the single coordinator, while the supervisor watch
  still starts (it only checks `sessions.enabled`), so a third, mixed state exists today.
- **Defaults.** `independent` mode writes `coordinator.sessions: { enabled: true, threads: true }`
  (src/config/modes.ts); `supervised` mode leaves it unset (single coordinator, terminal channel by default). Decision 6
  says storing a Telegram token turns sessions on; no code does that now: only the mode does.
- **`minions start` attaches to tmux session `coordinator`** (`startHost`, src/host/commands.ts; Docker:
  `exec app minions coordinator`). With the gateway launch the owner sees the gateway's log and has no claude to type
  to; the conversation is Telegram only. With the single coordinator the owner types to it.
- **`handoff.ts` (332 lines) is not part of either mechanism.** It is the worker brief/result hand-off
  (`work claim|brief|submit|record`), used by the autopilot dispatcher. It stays in every option. The coordinator's
  handoff note lives in context-reset.ts.
- **context-reset.ts serves both mechanisms.** Headless sessions reset with the same `contextResetCheck` scoped by
  `MINIONS_SESSION` (their own leases and events, `session-handoff` events, `coordinator-handoff.<key>.json`);
  `sessionsResetOverview` is the status view with the gateway. Only the unscoped path is single-coordinator only:
  its reset is `coordinator restart --recover --detach` (`RESET_RESTART_COMMAND`, the guidance in
  src/plugin/generate.ts). Since Decision 10 the coordinator holds no worker leases, so the measured problem of
  coordinator-sessions.md (a reset blocked for 4 hours by running workers) no longer exists in either mechanism.
- **The routine** (src/runtime/routine.ts): sessions off, it wakes the single coordinator by restarting it
  (`scheduleDetachedRestart`, `/minions:orchestrate wake`) for held decisions, the digest and planning, within
  `routine.minWakeGapMinutes` / `maxWakesPerDay`, and restarts it after a crash (`scheduleCrashStart`, at most 2 a
  day). Sessions on: holds go to task sessions, planning to the `general` session (`planSession`), the digest is sent
  by the gateway; nothing restarts a claude.
- **The Stop hook** (src/runtime/hooks.ts `stopHook`) records the transcript and usage for both; it keeps the single
  coordinator running for holds unless sessions are on; a session uses `sessionStopGuard` (session-stop.ts).
- **`/budget` exists only in the gateway** (src/runtime/gateway.ts): with the single coordinator the owner cannot
  change caps from the chat. The goal and compute poll votes are applied by the gateway as well (Decision 18.2); the
  single coordinator gets them as text and runs `backlog goals answer`.
- **What `minions status` and the host read.** `status.contextReset` is `contextResetCheck` or, with the gateway,
  `sessionsResetOverview`. The launch record `coordinatorLaunch` (fingerprint for `restart-required`) is written by
  the wrapper for either child, so it does not depend on the choice. Locks: the coordinator lock (wrapper, both),
  `dispatcher_lock` and `routine_lock` (both), `supervisor_lock` (sessions only; in `HELPER_LOCKS`, stopped by the
  host upgrade with `coordinator stop-helpers`). The dispatcher, integrator, integration-status and state-backup import
  `supervisorAlive` / `systemLockView` from supervisor.ts for lock liveness, not for sessions.

## The two mechanisms as built

| | (a) Single coordinator with context resets | (b) Headless sessions under the supervisor |
| - | - | - |
| Entry points | `coordinator run` (wrapper child = interactive claude), `coordinator restart --recover\|--wake`, `coordinator handoff [--read\|--check]`, routine wake and crash start, `minions session new` (extra ones) | `coordinator supervise` (hidden), `telegram gateway` (hidden), `coordinator send\|handover\|topic\|sessions`, `stop-helpers` |
| State | coordinator lock, `coordinator-handoff.json`, meta `coordinator_transcript`, `coordinator_restart`, routine wake events, the global Stop guard fingerprint | `sessions` and `session_inbox` rows, `tg_messages`, `<state>/run/sessions/<key>/` (config, run.json), `sessions/index.md`, `supervisor_lock`, per-key handoff, transcript and stop-guard meta |
| Owner-visible | one conversation in the terminal (and Telegram with `--channels`); replies and polls through the channel server; held decisions and the digest after a routine wake | Telegram only: one session per thread, a task session per held task decision, `/sessions`, `/budget`; terminal attach shows the gateway log |
| Settings | `coordinator.contextReset.*` (4, sessions use them too), `routine.minWakeGapMinutes`, `routine.maxWakesPerDay` | `coordinator.sessions.{enabled, max, threads, threadIdleMinutes}` |
| Lines (non-test, only this mechanism) | ~550: unscoped half of context-reset.ts ~120, restart/wake/crash start in coordinator.ts ~130, routine wake path ~130, global Stop guard ~50, generate.ts reset guidance ~40, commands ~80 | ~2,300: supervisor.ts 716, gateway.ts 395, router.ts 235, router-prompt.ts 35, sessions.ts 307, task-sessions.ts 131, session-scope.ts 57, session-store.ts 67, session-stop.ts 53, scoped half of context-reset.ts ~80, commands ~150, usage roles ~40 |
| Tests | context-reset, routine, commands-routine, routine-hooks, coordinator-usage, interactive | supervisor, gateway, router, sessions, task-sessions, thread-sessions, session-scope (≈1,700 lines) |

The brief's ~2,660 counted handoff.ts in (a); without it, (a) alone is about 550 lines, because most of
context-reset.ts is shared with (b).

## Options

### Option 1. Headless sessions only (recommended; decided and built)

Sessions are always on; the supervisor always runs; no claude is ever restarted to reset or wake.

- **The terminal becomes a session.** The wrapper's tmux session `coordinator` runs one interactive claude scoped as
  `session:terminal` (the launch of src/runtime/interactive.ts, today `minions session new`): no Stop guard, no
  automatic reset (the owner uses `/clear`; `coordinator handoff` stays available to it), no Telegram. With Telegram
  the gateway runs in a second window of the same tmux session (its log stays visible with `Ctrl-b n`); without
  Telegram there is no gateway, and due outbox items are shown in the terminal session by a UserPromptSubmit hook
  (`notify` due list, about 30 new lines). `minions start` runs the same attach command as today.
- **Owner-visible changes:** with Telegram (the independent default) none, except that `minions start` now has
  someone to talk to. Without Telegram (supervised default, terminal-only): held decisions are handled by headless task
  sessions instead of a woken terminal coordinator, the digest and notices appear at the next terminal prompt, and the
  terminal conversation no longer resets itself.
- **Removed:** `scheduleCrashStart`, the wake path of `scheduleDetachedRestart` and `restart --wake`; the routine's
  wake reasons and wake caps (`collectWakeReasons`, the wake branch of `decideWake`, `endedByCrash`); the global Stop
  guard; the unscoped branch of `contextResetCheck` and its restart guidance; the `sessionsOn`/`isGatewayLaunch`
  branches (10 sites); the single-session wake/recover detection in coordinator-usage. `restart` stays (host upgrade).
  Keys: `coordinator.sessions.enabled`, `routine.minWakeGapMinutes`, `routine.maxWakesPerDay` (3 of 124; an old
  config's value is dropped on load). `coordinator.contextReset.*` stays: the sessions use it.
- **Size:** ~550 removed, ~80 added: **~470 net non-test lines (1.1%)**, 3 keys, 1 option (`restart --wake`).
- **Risks:** supervised-mode projects get model spend from headless task sessions without the owner present (the
  setting class of `sessions.enabled` says "loosens"); about 250 MB per resident session (cap `sessions.max`); the
  terminal session's context grows until the owner clears it; one more process in terminal-only setups.
- **Must stay green:** supervisor, gateway, router, sessions, task-sessions, thread-sessions, session-scope,
  context-reset (scoped cases), routine (plan to `general`, digest), routine-hooks, interactive, coordinator-usage,
  the host start and upgrade tests (`helpers-check`, stop-helpers).

### Option 2. Single coordinator with resets only

The supervisor, gateway and router go; the wrapper child is always the interactive claude.

- **Replacements:** Telegram threads: the one coordinator receives every message with its reply context (the channel
  server already forwards `reply_to_message_id`, `reply_to_text`, `quote`) and answers in the thread with `reply_to`;
  polls keep working through the channel server's `poll` tool. Task sessions: held decisions go back to the routine
  wake of the single coordinator (the sessions-off path that exists today). `/budget` moves into the channel server
  (~40 lines) so a coordinator still cannot raise its own caps; poll votes for goals are applied by the coordinator
  from the text.
- **Owner-visible changes:** one context for every thread and task decision (owner direction 4 and Decision 6 are
  reversed); no `/sessions`; held decisions wait for a routine wake (gap and daily cap) instead of opening at once,
  and one at a time; the coordinator restarts itself to reset.
- **Removed:** the nine files of (b) except the lock helpers (`supervisorAlive`, `systemLockView`, ~60 lines, move to
  state-backup.ts) and the session env allow list the dispatcher imports (~30, moves to dispatch-launch.ts); the
  scoped half of context-reset.ts; `coordinator send|handover|topic|sessions|supervise`, `telegram gateway`; the
  supervisor in `HELPER_LOCKS`; `interactive.ts` and `minions session` (inventory C7). Keys:
  `coordinator.sessions.{enabled, max, threads, threadIdleMinutes}` (4).
- **Size:** ~2,300 removed, ~150 added: **~2,150 net non-test lines (5.1%)**, 4 keys, 6 command paths.
- **Risks:** the owner's explicit direction (thread-scoped context) is lost; a long design chat and task exceptions
  share one context again; held decisions are slower; the upgrade and state-restore paths that stop the supervisor
  change; Docker live tests of the gateway go.
- **Must stay green:** context-reset, routine, commands-routine, routine-hooks, coordinator-usage, the telegram
  channel tests (with `/budget` moved), host upgrade, state-backup.

### Option 3. A smaller union: one interactive coordinator for chat, task sessions for exceptions

Keep the supervisor and task sessions; drop the gateway, router, thread and `general` sessions. The interactive
coordinator holds Telegram again (one chat context), held task decisions open `task:<id>` sessions.

- **Owner-visible changes:** threads collapse into one conversation; task exceptions stay isolated; `/budget` moves
  to the channel server.
- **Removed:** gateway.ts, router.ts, router-prompt.ts, thread and general parts of sessions.ts and supervisor.ts,
  `handover|topic|sessions|send`, `telegram gateway`; keys `coordinator.sessions.{threads, threadIdleMinutes}`.
- **Size:** **~800 net (1.9%)**, 2 keys, 5 command paths. Both reset mechanisms stay, so it does not meet "one
  mechanism".

## Recommendation

**Option 1.** It is the only option that keeps the behaviour the owner uses today: the independent default with
Telegram already runs headless sessions, and owner direction 4 asked for context by thread. It removes the mechanism
no default path needs (restart-based resets, wakes and crash starts of a claude, the global Stop guard) and the
on/off branching between the two. It saves less than option 2 (1.1% against 5.1%); option 2 is the bigger cut but
changes used behaviour, so it is a poll option, not the recommendation. Option 1 also makes inventory C7 cheaper:
`minions session` goes, its launch becomes the one terminal session.

## Open questions (my answer first)

1. *Should the terminal session reset itself?* No. It is the owner's conversation; resets restart a claude, which is
   exactly what option 1 removes. The owner clears it; `coordinator handoff` stays for a manual carry-over.
2. *In supervised mode, may task sessions act on held decisions without the owner?* Yes, within the same policy as
   today's woken coordinator: approvals, sensitive paths and merges still need the owner's host-signed approval.
3. *With Telegram, does `minions start` open the terminal session or the gateway log?* The terminal session (window
   0); the gateway log is window 1.
4. *Without Telegram, how do notices reach the owner?* At the next terminal prompt (hook) and in `minions status`;
   no new channel.
5. *Does the mixed state (sessions on, no Telegram) need a migration?* No: it becomes the terminal-only case of
   option 1.

## Poll for the owner

1. **Headless sessions only** (option 1, recommended): ~470 lines (1.1%), 3 keys; no change with Telegram; the
   terminal attach becomes a session you can talk to.
2. **Single coordinator only** (option 2): ~2,150 lines (5.1%), 4 keys, 6 command paths; every thread and task
   decision shares one context again.
3. **Single chat coordinator plus task sessions** (option 3): ~800 lines (1.9%); threads collapse, both reset
   mechanisms stay.
4. **Keep both** (no change).

## Implementation packages (option 1)

Each is one task within the cap (at most 3-4 removals or about 400 changed lines), with its decision record in
smaller-minions.md. Order: 1, then 2 to 4 in any order, then 5. **All done:** 1 = task-152.1 (-38 non-test lines),
2 = task-152.2 (+1), 3 = task-152.3 (-140), 4 = task-152.4 (-174), 5 = task-152.5 (docs only); about -350 net
non-test lines under `src/` against the ~470 estimated.

1. **Sessions always on** (done, task-152.1). Drop `coordinator.sessions.enabled` (schema, setting-classes, host/settings.ts, modes.ts;
   an old value is dropped on load) and the `sessionsOn` branches in coordinator.ts, routine.ts, hooks.ts, router.ts
   and status; the supervisor watch always starts. ~150 lines changed. Tests: supervisor, router, routine, config.
2. **The terminal session** (done, task-152.2). The wrapper's child without Telegram is the interactive `session:terminal` launch;
   with Telegram the gateway moves to window 1 next to it; the due-notices hook; `minions session new|attach|list`
   removed (C7). ~250 changed. Tests: interactive, coordinator launch, host start, hooks.
3. **No routine restarts** (done, task-152.3). Remove the wake reasons, the wake branch of `decideWake`, `endedByCrash`,
   `scheduleCrashStart`, `restart --wake` and `routine.minWakeGapMinutes`/`maxWakesPerDay`. ~250 changed. Tests:
   routine, commands-routine, routine-hooks.
4. **No unscoped reset** (done, task-152.4). Remove the global Stop guard, the unscoped branch of `contextResetCheck`, its restart
   guidance in generate.ts and the single-session wake/recover detection in coordinator-usage. ~200 changed. Tests:
   context-reset, routine-hooks, coordinator-usage, plugin generation.
5. **Docs** (done, task-152.5). autonomy.md decision record, coordinator-sessions.md status, docs/cli.md and the guide. No `src/`.

If the poll picks option 2 instead: (1) move `/budget` and the lock helpers out, (2) remove gateway, router and
router-prompt with `telegram gateway`, (3) remove supervisor, session-store and task-sessions with
`coordinator supervise|send` and the held-decision routing back to the routine wake, (4) remove sessions.ts,
session-scope, session-stop, the scoped resets, `handover|topic|sessions`, the keys and C7; (5) docs.
