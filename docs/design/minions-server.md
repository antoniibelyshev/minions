# The minions server: one host service for all projects

Status: **being built**; an entry under Implementation tasks says "Built in" when it has landed.
The owner settled S1 to S7 on 2026-12-23 (Telegram thread 1000000000018); this document designs within them. The build tasks are under
[Implementation tasks](#implementation-tasks). Summary: [autonomy.md Decision 26](autonomy.md#decision-26-the-minions-server-owner-2026-12-23-design).

Goal (owner, 2026-12-23): "One minions server for all my projects". Measures:

- a new project started from the chat has a working team in under 5 minutes with no terminal;
- the owner switches projects and gets any status from one chat;
- a hand-made commit on main is the next task's base without a manual pull;
- the owner's checkout sees minions' commits with at most one command.

Read against `main` at `b38e4f11`. Statements marked **(probe)** were not checked against a live Claude Code or Bot
API. Task 1 recorded what could be checked without them: [sandbox](#sandbox-probes-task-1),
[Telegram](#telegram-probes-task-1), [first start](#first-start-probe-task-1); some live runs are still open. **task-210** (the host service applies "update" requests,
`src/host/update-pass.ts`) has landed. **task-211** (retires `scripts/dev/self-update.mjs` and its `CLAUDE.md`
instruction) is still open and taken as landed.

Contents: [Settled decisions](#settled-decisions-the-owners-words) · [Overview](#overview) ·
[S1](#s1-the-server) · [S2](#s2-one-bot-a-topic-per-project) · [S3](#s3-agents-work-from-the-owners-checkout) ·
[S4](#s4-new-project-from-chat) · [S5](#s5-no-locking-sleep-and-wake) · [S6](#s6-commands) · [S7](#s7-migration) ·
[Security and git safety](#security-and-git-safety) · [Size](#size) · [Implementation tasks](#implementation-tasks) ·
[Points for the coordinator](#points-for-the-coordinator)

## Settled decisions (the owner's words)

Copied verbatim from the task. Not open for discussion here.

- **S1. One host service, no model.** The existing publisher service (launchd agent, `src/host/publisher-service.ts`, `settings requests serve`) becomes the minions server: it owns the project registry (`src/host/registry.ts`), starts and watches every project's team (coordinator wrapper, dispatcher, supervisor) at login, creates projects and routes chat. Each project keeps its own coordinator, runtime DB and backlog. The server runs no model and holds no conversation (autonomy.md Decision 9 stays).
- **S2. One bot, a forum group with a topic per project.** One Telegram bot for everything: the publisher bot becomes it, the per-project bots go. The owner talks in a Telegram forum group (supergroup with Topics): one topic per project (minions, mailmind, chess-bot, ...) routed to that project's coordinator through its channel server, plus the General topic for fleet commands (new project, status, sleep/wake, publish taps). Design how the one bot's updates are split by `message_thread_id` between the per-project channel servers (`packages/telegram-channel`, `src/telegram/*`), who polls (one poller: the server; the project channel servers receive their updates from it), pairing/allowlist (one owner id, `minions defaults telegram.owner`), and how a project's topic is created (by the server, needs the bot as admin with "manage topics"; name the exact rights and the setup step).
- **S3. Agents work from the owner's checkout.** The private clone (`<MINIONS_HOME>/projects/<id>/host/workspace/repo`, seeded from a bundle) goes. Agent worktrees are git worktrees of the owner's own repository (registry `repoPath`, `gitCommonDir`), placed under the minions home, never inside the owner's repo. The base is the owner's local `main`. The integrator fast-forwards the owner's `main` when the owner's checkout is clean for that branch (no tracked changes, or main not checked out), otherwise it lands on `minions/main` (a local ref) and the owner is told how to fast-forward. Hand-made commits on main are automatically the next task's base. `minions pull` and `upgrade --from-container` are removed. Cover: hooks of the owner's repo are never run by agents (`core.hooksPath` to an empty dir for agent and integrator git), the sandbox deny rules (`docs/design/host-runtime.md` D11, `permissions.blockReadsOutsideWorkingDirectories`) now must allow the owner's repo `.git` for refs/objects while still denying the owner's working tree, and the dirty/diverged/main-checked-out/missing-repo cases.
- **S4. New project from chat.** In General: `new project <name> [path]`. An existing repo path is registered as is; a name alone creates `<projects dir>/<name>` with `git init`, a README and an initial commit (no GitHub remote unless asked later). The default projects dir is the owner's existing projects directory (path pending from the owner; design it as a `minions defaults` key, e.g. `projects.dir`, defaulting to `~/projects`, so it is one setting). Claude auth, git identity and the owner's Telegram id come from `minions defaults`; mode `independent`; the team starts and the project's new topic opens with a question about the goals (`goals.md` empty).
- **S5. No locking, plus sleep/wake.** minions never touches the owner's working tree or checked-out branch; a task starts from main at claim time and integration merges main into the branch when main moved (as repairs do now). `sleep <project>` parks a team (finishes running work, starts nothing, stops the coordinator), `wake <project>` resumes it; both from General and as `minions down` / `minions start` in the repo.
- **S6. Fold the fleet commands, no new top-level command.** `minions status`, `doctor` and `upgrade` outside a repo act on the whole fleet (`--all` flags removed); inside a repo on that project. `minions start`/`down` become the server install/remove (outside a repo) and wake/sleep (inside one). `PRIMARY_COMMANDS` in `src/surface.ts` must not grow.
- **S7. Migration: all three, mailmind and chess-bot first.** The three registered projects move onto the server within this goal; their bots and private clones retire; backlog, notes, spend and runtime DB are kept. Order the tasks so mailmind and chess-bot migrate first as the proof, minions itself last; the old per-project path keeps working until a project is migrated. Spell out the owner's steps (create the forum group, add the bot, one command per project) and what is removed afterwards.

**One tension between S3 and S5.** S3 fast-forwards the owner's `main` when its checkout is clean; S5 says the owner's
working tree and checked-out branch are never touched. When `main` is checked out and clean, a fast-forward does
update files in that tree. This design follows the more specific S3 and reads S5 as "never touches the owner's
*work*": the clean, strict fast-forward of `main` is the only write minions ever makes to an owner checkout. It never
switches branches, stashes, resets, merges with a commit, or overwrites a changed or untracked file. The strict
reading (never move a checked-out `main`, always use `minions/main`) is one condition in `moveMain()`; see
[point 1](#points-for-the-coordinator).

## Overview

```
Telegram forum group ── one bot ──┐
  General: fleet commands, taps   │ getUpdates (only here)
  one topic per project           ▼
                     minions server (launchd, no model)
                     registry · team watch · topic hub · publisher
                       │ one Unix socket per project (a Bot API limited to its topic)
        ┌──────────────┼──────────────┐
        ▼              ▼              ▼
     minions        mailmind       chess-bot      each: wrapper, gateway, dispatcher, supervisor,
        │              │              │           own runtime DB, backlog, budget
        ▼              ▼              ▼
     worktrees under the minions home ── shared .git ── the owner's own repository
```

Nothing inside a team changes shape: the gateway still routes a project's messages to its sessions, the dispatcher
still claims, the integrator still lands. The server replaces what sits around the teams: N bots, N clones, N manual
starts.

**Two per-project switches** keep the old path working until migration, both host-written in `project.json`:
`layout: "checkout"` (absent: the private clone) and the registry's `topicId` (absent: the project's own bot). The
migration sets both; new projects start with both.
**Built (task 33):** `layout` is always `checkout` on the host and selects nothing. The bound group is
removed (autonomy.md Decision 35): a leftover `topicId` only makes `minions start` refuse the project.

**What happens to [multi-project.md](multi-project.md).** Parts 1, 4 and 5 are reused (`runFleetDoctor`,
`runFleetUpgrade`, the start pass, `/observe`). Part 2 (shared budget) stays out of scope. Part 3 option A (host bot
next to project bots) is retired: S2 chooses its rejected option B. Its three objections are answered here: the server
splits updates by topic id, which needs no routing model; projects never hold the token; and the only access rule is
one owner id.

## S1. The server

**Problem today.** The host service runs an autostart pass once per boot and the publish pass. If a team's wrapper
dies later, nothing restarts it, and creating or parking a project needs a terminal in its repo.

**Design.** Keep the process, launchd label, lock, heartbeat and exit-75 restart of `publisher-service.ts`.

- **Desired state in the registry.** `autostart` becomes the desired state: true is awake, false is asleep. `start`,
  `wake`, `down` and `sleep` only change it and run the action. A new optional `sleeping: true` marks a park in
  progress, so a server restart resumes it.
- **Watch pass** (generalises `autostart.ts`). Every minute, for each awake project whose repository is usable:
  coordinator live means nothing to do; otherwise run the existing `minions start --no-attach`, one project at a time.
  Retries wait 1, 5, then 15 minutes. After the third failure the server posts one notice in General and stops until
  `wake`, a reboot or a CLI change. The wrapper still owns its own helpers (gateway, dispatcher, supervisor); the
  server watches only the wrapper, so two supervisors never fight over one process.
- **Slow work never blocks chat.** Starts, stops, project creation and task-210's update pass run in one serial
  background queue next to the poll loop, so a start never meets a half-replaced CLI. A command is acknowledged at once
  and its result is posted when it ends. A park that waits for running work does not hold the queue: the minute pass
  checks it, and only its final stop is queued.
- **Registry writes** gain a lock file around load-modify-save, because the server and a terminal command can now
  write at the same time.
- **Publishing** keeps its own rules: off without a remote. The token is now needed for chat as well.
- **Decision 9 holds.** The server runs a fixed command table, never a model, and has no command that changes a
  project's configuration.

**Rejected.** (a) *One launchd agent per project*: N units to install, upgrade and remove, and nobody owns the bot.
(b) *Run dispatchers and supervisors inside the server*: one crash or upgrade would stop every team, and each runtime
owns its DB schema version.

**Files and size.** `src/host/autostart.ts` (+45, -30: retries replace the "attach once" notice),
`src/host/registry.ts` (+30), `src/host/publisher.ts` (+45: queue, wiring), `src/host/publisher-service.ts` (+5).
**Net about +95.**

**Open points.**

1. Rename the launchd label? *Recommended: no.* The old label is invisible to the owner, and a rename needs an unload
   and reload migration.
2. Restart a team whose wrapper lives but whose dispatcher died? *Recommended: no.* That is the wrapper's job;
   `status` shows it.

## S2. One bot, a topic per project

**Removed (task-324.8, [autonomy.md Decision 35](autonomy.md#decision-35-telegram-hub-is-the-only-channel-owner-vote-2026-12-26)).**
The bound group, its topics, `/here` and the project sockets are gone; telegram-hub does this job
([The server on telegram-hub](#the-server-on-telegram-hub)). The rest of S2 and tasks 7 to 10 are kept as history.

**Problem today.** Each project needs its own BotFather bot, token, pairing and chat. The publisher is one more bot.

### Who polls, and how updates are split

**The server is the only `getUpdates` caller.** It exposes to each project a **Unix socket that speaks the Bot API,
limited to that project's topic**. The gateway's `BotApi` already takes an injected `fetch`, so the gateway keeps its
long poll, offset file and send code; only the transport changes.

- **Socket.** `<MINIONS_HOME>/service/<first 8 of project id>.sock`, mode 0600 in the 0700 directory that
  task-210 already uses. The socket itself identifies the project. It is not under the project
  directory because that path exceeds macOS's 104-byte socket limit; the server refuses to start with a clear message if a custom `MINIONS_HOME` makes even this one too long.
- **Inbound.** The hub applies the gate below, then routes in this order:

  | Update | Goes to |
  | - | - |
  | `message`, `edited_message` with `is_topic_message` and a `message_thread_id` in the registry | that project's queue |
  | the same without a topic (General) | the General command table |
  | `poll_answer` (Telegram sends no chat or topic with it) | the project that sent that `poll_id`, from a map the hub records on `sendPoll` |
  | `callback_query` | the publisher; only its prompts have buttons |
  | `my_chat_member`, `migrate_to_chat_id` | the server: warn in the log and heartbeat, or store the new chat id |
  | anything else, or an unknown topic | dropped, with a log line |

- **Delivery.** The hub writes an update to `<MINIONS_HOME>/service/queue/<project id>.json` before it advances
  Telegram's offset. The project confirms by polling with a higher offset, as with Telegram itself. A crash of either
  side repeats an update at most; the gateway's saved offset drops the repeat. The queue keeps 500 updates per
  project; beyond that the oldest is dropped and the topic is told.
- **Outbound.** The socket accepts only `getMe`, `getUpdates`, `sendMessage`, `sendPoll`, `stopPoll`, `sendPhoto`,
  `sendDocument`, `sendChatAction`, `getFile` and file downloads. The hub overwrites `chat_id` and
  `message_thread_id` with the project's own, so a project cannot post in another topic or in General. `stopPoll` works
  only for a poll in that project's map, and `getFile` only for a file id the hub delivered to it. `setMyCommands`
  belongs to the server.
- **Pacing.** Telegram documents a limit of about 20 bot messages a minute in one group, which all projects now
  share. The hub sends through one queue, honours `retry_after`, and takes projects in turn so that one noisy team
  cannot starve the others.

#### Telegram probes (task 1)

2026-12-23. No disposable bot token was available, so **every row is unverified**: no Bot API call was made. Sources: the
[reference](https://core.telegram.org/bots/api) (Bot API 10.5) and the open-source
[Bot API server](https://github.com/tdlib/telegram-bot-api) at `5df614c9` ("source"). Live setup: a disposable bot as
administrator with only Manage Topics, a new group with Topics on, and `getUpdates` with `allowed_updates`
`["message","poll_answer","my_chat_member"]`.

| Fact | What the documents and source say | Live call | If it is wrong: fallback, tasks |
| - | - | - | - |
| Thread id in a topic | `message_thread_id` and `is_topic_message: true` (reference) | `createForumTopic`, write in the topic, read the update | route on `message_thread_id` alone when it is in the registry; 7, 9 |
| Thread id in General | both fields absent; a send with `message_thread_id: 1` fails with 400 "message thread not found" (source) | write in General; `sendMessage` without the field, then with `1` | treat id 1 as General too; 7, 10 |
| Implicit reply to the topic root | not stated. Expected: `reply_to_message.message_id` equals `message_thread_id` and carries `forum_topic_created` | write in the topic without replying, then reply to the topic's first message | drop any `reply_to_message` that has `forum_topic_created`; 9 |
| `poll_answer` | `poll_id`, `user` or `voter_chat`, `option_ids`; no chat or topic; only for non-anonymous polls the bot sent (reference) | `sendPoll` with `is_anonymous: false` in the topic, vote, retract | if a vote never arrives, use inline buttons; 7, 8, 9 |
| Send to a deleted topic | 400; the default text is "message thread not found", a server text such as `TOPIC_DELETED` may replace it (source) | delete the topic in the app, then `sendMessage` with its id | match both texts without case; if the send succeeds in General instead, compare the returned `message_thread_id`; 8, 10 |
| `can_manage_topics` alone is enough | `createForumTopic` needs exactly that right (reference); administrators receive all messages ([privacy mode](https://core.telegram.org/bots/features#privacy-mode)) | `getChatMember` for the bot, `createForumTopic`, `sendMessage`, `sendPoll`, `stopPoll`; the owner writes without a mention | name the missing right in the `/here` check and the owner's steps; 10, 16 |

### Topics on the project side

The package's reserved `groups` option becomes `groups: { chatId, threadId, ownerId }`. With it set, `gate()` accepts
only that chat, topic and sender, and skips `access.json` and pairing. Three Telegram details matter:

- A message in a topic that is not an explicit reply can carry `reply_to_message` pointing at the topic's root
  message. When that id equals `message_thread_id` it is not a reply.
- General has no `message_thread_id`, and sends to it must omit the field.
- Only `is_topic_message` proves a forum topic; ordinary group replies can also carry a thread id.

Inside a topic, routing stays as built: a reply continues its session, a new message opens a session. The
topics-per-conversation design in [telegram-threads.md](telegram-threads.md) is superseded, because the topic level is
now the project.

**Message id reuse.** A new group counts its messages from 1, while `tg_messages` and `thread:<message id>` keys hold
ids from the old bot chat. Without care, a reply in the topic could reach an unrelated old session. `tg_messages` gets
a `chat_id` column (null: the old chat) used in every lookup. Topic-mode thread keys are the message id plus 2 * 10^12
(telegram-hub's ids already start at 10^12), which fits the existing key pattern and cannot meet an old id.

### Access and pairing

- One owner id, `telegram.owner`, and one group id, `telegram.group`, both in `minions defaults`.
- An update counts only when `chat.id` is the group, `from.id` is the owner, the sender is not a bot, there is no
  `sender_chat` (an anonymous admin or a linked channel) and the message is not forwarded. Everything else is dropped
  without an answer. Votes count only from the owner's id.
- **Binding the group.** The owner sends `/here` in General. The server binds only when no group is bound, the
  sender is `telegram.owner`, and `getChat` and `getChatMember` show a supergroup with topics and the bot as admin
  with the right below. No pairing code is needed: Telegram stamps the sender id, and the id was set in a terminal.
  Moving to another group needs `minions defaults unset telegram.group` first.
- Other members are not heard, but they can read everything. The server warns in General when the group has more than
  two members.
- `/budget`, goal votes and `/observe` stay with each project's gateway, whose owner check becomes the configured id.

### Rights and topic creation

The bot is a group **administrator with exactly one right: Manage Topics (`can_manage_topics`)**. As an administrator
it also receives every message, so BotFather's privacy mode does not matter. All other rights stay off. The owner's
own "Remain anonymous" must be off, or their messages carry `sender_chat` and are dropped.

The server calls `createForumTopic` with the project name (at most 128 characters) and stores the returned
`message_thread_id` as the registry's `topicId`. A send that fails because the topic was deleted recreates it once and
retries. Topics are never deleted by minions.

### Publish taps

`PublisherCore` sends its prompts to General and accepts a press only from the owner's id in the bound group. The nonce
record and every other rule of [Decision 17](autonomy.md#decision-17-telegram-approved-publishing-owner-2026-11-14)
stay. Until a group is bound it keeps using the private chat.

**Rejected.**

- *Give each project the token for sending, and let the server only poll.* It is less code, but it breaks Decision 17's
  rule that the token is never in a project's secrets: any team could post a fake publish prompt or take over polling.
- *Spool files instead of a socket.* Sends need answers (message and poll ids), so it becomes a request protocol
  over files that agents would have to write. The sandbox already denies Unix sockets, and the hub's own queue files
  are [denied to agents](#sandbox).
- *Rewrite group updates to look like private chats.* No package change, but message links, logs and `chat_id`
  would lie.

**Files and size.** New `src/host/topic-hub.ts` (+270: gate, routing, queues, poll map, socket, pacing), new
`src/host/general.ts` (+110: command table and answers), `src/host/publisher.ts` (+35), `src/host/defaults-cli.ts` and
`auth.ts` (+15), `src/runtime/gateway.ts`, `router.ts`, `db.ts`, `src/telegram/channel-config.ts` (+60). **About +490.** In the
package, outside `src/`: about +60. The per-project bot code stays: [tasks 28 to 32](#implementation-tasks) were cancelled.

**Open points.**

1. A message in the topic of a sleeping project? *Recommended:* keep it queued and answer once "asleep; send
   `wake <project>` in General". It is delivered on wake.
2. General when the owner writes free text? *Recommended:* answer with the command list. No model reads it.
3. Keep the package's own poller, lock and pairing? *Recommended: yes*, for the standalone plugin. Minions stops using
   them after the last migration.

### The server on telegram-hub

Built (autonomy.md Decision 33). `minions auth publisher --hub` stores a telegram-hub key in the publisher's slot. The server
is then the hub project `fleet`, and the hub does what this section describes: it polls the one bot, and splits topics.

- `src/host/server-hub.ts` turns the publisher's messages, edits and buttons into hub calls, and hub events into the updates
  `PublisherCore` and `handleGeneral` already read. Neither has a second version.
- A project on the hub has its own hub key.
- `new project` and `minions setup` register the project with the hub.
- An event is acknowledged before it is handled, so a crash can lose a tap but never repeat one. The owner taps again.

## S3. Agents work from the owner's checkout

**Problem today.** Agents work in a private clone. The owner needs `minions pull` to see their commits, and hand-made
commits reach the agents only through `minions import`.

### Layout

`<project>/host/workspace/repo` stays as a **path** but is no longer a clone. It becomes a detached git worktree of
the owner's repository. `worktrees/`, `review/`, `integration/` and `verify/` keep their places and become worktrees of
the same repository.

This is the smallest change: git commands run in `workspace/repo` already act on the shared refs and objects, the
coordinator keeps a readable copy of the code as its working directory, and stored worktree paths stay valid. What
changes is code that treats `repo/.git` as a directory (`worktree.ts`, `host/runtime.ts`, `coordinator.ts`,
`runtime/commands.ts`): it must ask git for the common directory.

- **Refresh.** The dispatcher moves the detached `repo` worktree to the team base when that moves and the worktree is
  clean. Nobody commits there; the coordinator no longer merges by hand.
- **Identity.** `workspace import` writes `user.name` and `user.email` into the clone's config today. That must not
  happen in the owner's config, so the shim passes identity and safety settings through `GIT_CONFIG_COUNT`,
  `GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n`, which override repository config.
- **Branches.** `agent/<slug>` branches now appear in the owner's `git branch`. After a landing the dispatcher removes
  the task's worktree and deletes its branch; the merge commit keeps the history.

### Team base and landing

Two refs matter: the owner's `refs/heads/main`, and **`refs/remotes/minions/main`**, shown by git as `minions/main`.
The second always points at the last commit the integrator landed. It is a local ref in the namespace `minions pull`
and the publisher already use; it does not clutter `git branch`, and nobody can check it out and commit on it by
accident.

The runtime DB also keeps the **shared point**: the newest commit known to be in both refs. It tells a commit that
`main` has not received yet from one that the owner removed. Without it, a reset `main` looks the same as a `main` that is
merely behind. The integrator advances it whenever a check finds a newer common commit (`minions/main` in row 3, `main` in
row 4) and after the merge of row 5 (the `main` that was merged). Only an adoption moves it to unrelated history.

One function, `teamBase()`, reads both refs, and every claim, verification and integration uses its answer. It only
reads. The rows are checked **in this order**, and the first match wins:

| # | Relation | Team base | Action |
| - | - | - | - |
| 1 | `minions/main` does not exist | `main` | the integrator creates it, see below |
| 2 | `main` was rewritten: it no longer contains the shared point | none | halt claims and landings; see [adoption](#when-main-was-rewritten) |
| 3 | `main` contains `minions/main` (hand-made commits, or equal) | `main` | none; the owner's commits are the next base |
| 4 | `minions/main` is ahead of `main` (`main` could not be moved) | `minions/main` | fast-forward `main` as soon as it is safe |
| 5 | both have commits the other lacks (the owner committed while landings waited) | a verified merge of the two | the integrator builds that merge with `integrationCandidate`, runs the verification commands and moves `minions/main` to it; then row 4 applies |
| 6 | the merge of row 5 conflicts or fails verification | none | hold new claims and landings, and ask the owner to run `git merge minions/main` |

Row 2 must come before rows 4 and 5. A `main` that was reset below a landing also matches row 4, which would
fast-forward it straight back; an amended or rebased `main` also matches row 5, which would merge the old commits back in.

**A missing `minions/main`** is the normal state of a new project (S4) and of a repository that never ran `minions pull`.
The integrator is the only writer of the ref. On its first check after `start` it creates the ref at `main`, with an
`update-ref` that succeeds only if the ref is still absent, and sets the shared point to the same commit. Until then
claims simply start from `main`. Two variants:

- the DB records a last landed commit, so somebody deleted the ref: it is recreated at that commit, and the rows apply;
- the ref exists but the DB has no shared point, a leftover of an earlier installation: it is not trusted. The integrator
  sets it to `main` and records the old SHA. (The migration writes the shared point itself.)

**Landing order.** `B` is the team base the candidate `C` was built on, and `L` is the value of `minions/main` that the
same `teamBase()` call read. `L` is not always `B`: after a hand-made commit `B` is `main`, and `minions/main` is still
behind it.

1. Check that `C` contains both `B` and `L`. By rows 3 and 4 it always should; otherwise nothing lands.
2. Read `main` again. If it moved since `teamBase()`, the task goes back to the queue, as `base-moved` does today, and is
   merged and verified on the new base.
3. Compare-and-swap `minions/main` from **`L`** to `C`. The work is now landed and safe, and the task is `done`. If `B` was
   `main`, the shared point becomes `B`: the value read in `teamBase()`, never a later one.
4. Try to fast-forward `main` with `moveMain()`. On success the shared point becomes `C`.

The swap guards `minions/main` only; it cannot see a commit on `main`. An owner commit made during verification is caught
by step 2. One made between steps 2 and 3 stays on `main`, untouched, and the next check finds row 5, or row 2 if it was
an amend. Step 4 can fail or wait without affecting the task; the integrator watch retries it every minute, so
`main` usually catches up by itself after the owner commits or stashes. After a crash, recovery looks for `C` in
`minions/main`, not in `main`, and finishes step 3's records from the integration row before anything calls `teamBase()`.

#### When main was rewritten

Rewriting commits that never reached `minions/main` (amending a fresh hand-made commit, say) is not a halt: the shared
point is still in `main`. If the shared point is gone, the notice names the removed commits and
`minions work integrate --adopt-base`. Today that command updates only a DB record, which would leave the removed commits in
`minions/main`. For a checkout project it stores the exact `main` SHA it accepts, and the integrator, which runs outside
the sandbox, does the rest:

1. record the old `minions/main`, the old shared point and the accepted `main` in one event. A repeat after a crash
   continues from that record;
2. compare-and-swap `minions/main` from its old value to the accepted `main`, and set the shared point to it. If `main` no
   longer contains the accepted SHA, nothing moves and the halt stays;
3. **replay landed work that was still waiting**, that is, whatever the old `minions/main` had beyond the old shared point.
   The owner never had it in `main`, so they did not remove it. Only that difference is applied to the new `main`, as one
   commit naming its tasks, which is verified and landed like any candidate. If it conflicts or fails, `minions/main`
   stays at the accepted `main`, and one notice lists the tasks and the old SHA so that the coordinator files them again;
4. clear the halt. The old commits stay reachable through the ref's reflog and the recorded SHA until the owner's git
   expires them (30 days by default).

**Open branches.** A task branch that started from a removed commit would also bring it back when merged. So before
merging, the integrator checks that the base the branch last took in (`base_sha`) is still in the team base. If not, it
replays the difference between that base and the branch head onto the team base in the same way. The result is a new head,
which goes through verification and review again; a conflict goes to the repair cycle. This also covers an
amended hand-made commit that caused no halt. If the branch has merged a newer `main` since (a repair), the replay starts
from the merge of that `main` and the removed commits, so that only the task's own changes are applied.

**Limit for open branches.** If that merge conflicts, an engineer resolved it by hand in the branch, and the replay starts
from the newer `main` alone. Whatever the branch still has from the removed commit then counts as the task's change; the
repair finding asks to drop it, and the review of the new head is what catches a leftover. A removed hand-made commit that
was never recorded as a base, but was merged into the branch by hand, is not detected.

**The replay** is `merge-tree` with the old base as the merge base. The `--merge-base` option needs git 2.40, and Apple's git
is 2.39, so both sides are first written as throwaway commits whose only parent is the old base.

**Limit.** The integrator looks once a minute. If the owner fast-forwards `main` by hand and resets it again between two
looks, it sees a `main` that is merely behind and fast-forwards it again.

#### When main moves

`main` is moved only when all of these hold; otherwise it waits:

1. the move is a strict fast-forward;
2. no worktree has `main` checked out (then `git update-ref` with the old value), **or** the one that has it has no
   staged or unstaged change to a tracked file;
3. no rebase, merge, cherry-pick, revert or bisect is in progress in any owner worktree. During a rebase of `main`,
   `HEAD` is detached and `main` looks free, but git rewrites it at the end, so `rebase-merge/head-name` and
   `rebase-apply/head-name` are read as well;
4. no untracked or ignored file sits where the range adds one (`untrackedInTheWay`, kept from `pull.ts`; git would
   silently overwrite an ignored one);
5. the range touches no path with a `filter` attribute (Git LFS) and no submodule. Minions runs git with filters
   off, which would write pointer files into the owner's tree;
6. the range does not touch a hooks directory inside the repository that the owner's `core.hooksPath` names, such as
   `.husky`: agent-written hooks must not become active on the owner's Mac without the owner's own command.

**The notice.** One message per waiting period in the project's topic, never one per landing: "3 tasks landed on
minions/main. Your main has uncommitted changes, so I left it alone. When ready: `git merge --ff-only minions/main`."

**Publishing** plans from `minions/main` in the owner's repository; the bundle export before it goes. After a direct
push, `publishCommit` (`src/host/publish.ts`) calls `fastForwardBase` from `pull.ts` to move the owner's checkout. For a
checkout project it calls the landing's step 4, `moveMain()`, instead: the same six conditions, one implementation. The
old call went with `minions pull` (task 21).

### Sandbox

Worker Bash today may write the workspace and state only. A commit in a linked worktree also writes to the shared git
directory. The new rules, with `G` the owner's git common directory:

| Path | Worker Bash | Why |
| - | - | - |
| the owner's working tree | no read, no write | S3 |
| `G`, except the rows below | read only | git needs config, refs and objects |
| `G/objects`, except `pack` and `info` | write | new loose objects |
| `G/objects/pack`, `G/objects/info` | no write | existing packed history cannot be deleted or altered |
| `G/refs/heads/agent`, `G/logs/refs/heads/agent` | write | the task branch |
| `G/worktrees/<own name>` | write, except `commondir`, `gitdir`, `config.worktree` | index and HEAD of its own worktree |
| `G/config`, `G/hooks`, `G/info`, `G/HEAD`, `G/index`, `G/packed-refs`, `G/refs/heads/<base>`, `G/refs/remotes` | no write | explicit denies |

- The own-worktree row is added per lease by `withLeaseFences`. Worktrees and branches are created and deleted only by
  the unsandboxed dispatcher.
- The explicit denies are needed even though other paths are denied by default: Claude Code may itself open the
  shared git directory for a session in a linked worktree, and its documentation says that it does
  ([probe results](#sandbox-probes-task-1)). A write deny wins over an allow.
- **File tools.** `blockReadsOutsideWorkingDirectories` stays on and the owner's repository is never an added
  directory. `Read` and `Edit` denies on the owner's repository path make it explicit. That these denies leave the
  re-opened git directory readable for Bash holds for `Read`; the `Edit` deny breaks commits
  ([probe results](#sandbox-probes-task-1)).
- **The server's own files.** `<MINIONS_HOME>/service/` holds the chat queues, the sockets and `update.json`, which names
  the package a rollback installs. Bash cannot reach it, because the data root is in `denyRead` and outside `allowWrite`. The
  file-tool rules in `hostSettings`, however, name each subdirectory (`manager`, `publisher`) and match only `*.json` at the
  top level. So `service` gets the same explicit `Read` and `Edit` deny, for old and migrated projects alike. This lands
  before the hub writes there.
- **Stash.** `refs/stash` is shared by all worktrees of a repository, so it stays read only: an agent can neither add to
  nor drop the owner's stashes.
- **`git gc`** is off for agents (`gc.auto=0`, `maintenance.auto=false`). After a landing the integrator runs
  `git repack -d` so that recent commits, the owner's included, move into the protected packs.
- **The verification gate.** host-runtime.md D11 designed a Seatbelt profile for the integrator's and verify step's
  commands, but it was not built: `src/` has no `sandbox-exec`. Those commands run agent-written code, and from a
  worktree of the owner's repository a test that calls `git config` or `git commit` would reach the owner's `.git`. So
  the profile becomes part of this work: writes only to the gate's worktree, its run directory and logs; no
  write to `G`; no read of the owner's working tree; the same secret denies as worker Bash. If the profile cannot be
  applied, the gate refuses to run.

#### The Rust toolchain store

Every gate run starts with an empty `HOME`, so rustup installed the toolchain again on every run
([file footprint](../qa/2026-12-file-footprint.md)). Now verify, integration and job commands get
`RUSTUP_HOME=<project>/host/rust` (task-323.3, `rust-toolchain.ts`).

- **One store per project.** Projects stay isolated from each other. It is outside `workspace` and `state`, the only
  places workers may write, and has an `Edit` deny like `host/bin`.
- **One writer.** Before the first command, minions installs what the checkout names in its root `rust-toolchain.toml`
  or `rust-toolchain`: `rustup toolchain install <channel> --profile minimal` plus its components and targets. The step
  runs outside the gate, in the store, and takes only validated names from the candidate, never through a link. A Cargo
  project without the file gets `stable`, rustup's own default. Without `rustup` on `PATH` nothing is installed.
- **Read-only for commands.** The gate profile opens the store for reading and denies writing. Anything a command could
  write there would reach the next candidate's run. A job has no gate profile; its command always runs under a
  profile that denies only writes to the store and launchd jobs, in every project and also before the store exists:
  otherwise the command could create and fill it. As under any Seatbelt profile, `ps` and a nested `sandbox-exec` fail
  there.
- **Present means untouched.** `minions-installed.json` in the store lists what was installed. When it covers the
  checkout, rustup is not called, so no file is created. A present `stable` or `nightly` is therefore never updated;
  pin a version, or run the install command by hand while no gate runs. A lock file allows one install at a time.
- **A missing toolchain is a setup problem.** A failed install, or rustup's error for a toolchain or component that is
  not in the store (a file in a subdirectory, `cargo +nightly`, `clippy` that the file does not name), ends `transient`
  with the install command, never `red`. A candidate can print the same error; that only blocks its own task.
- **`CARGO_HOME` is not shared.** cargo writes its registry and locks there, so a shared one would carry changes between
  candidates. It stays in the fresh `HOME`. The `cargo` and `rustup` binaries come from `PATH`, the tools from the store.

#### The shared npm cache

Of the download caches only npm's is shared (task-323.5, `npm-cache.ts`), as `<project>/host/npm`. The measurements, and
why uv, pip and cargo keep their cache in the fresh `HOME`, are in the
[file footprint](../qa/2026-12-file-footprint.md#download-caches-in-a-gate-home).

- **Read-only, although npm checks content.** npm checks a tarball against the lockfile's hash on every read, but trusts
  the cache's index and `_npx`, which it runs. So the gate profile, the job profile and the agents' `Edit` deny refuse
  writes, as for the toolchain store.
- **One writer.** When setup is due, minions runs `npm cache add` with the tarball URLs that the root lockfile names and
  the store lacks. It runs outside the gate, in the store, and runs no package script. Only plain
  `https://registry.npmjs.org/` tarball URLs are taken from the candidate, never through a link.
- **Only for `npm ci`, only when complete.** npm writes what it does not find, which fails on a read-only cache. So the
  store is used for a setup command that is `npm ci` (options without a value allowed) and only when it holds every
  tarball for this machine. A lockfile with a git, other-registry or non-sha512 package keeps the cache in `HOME`; so do
  all other commands and jobs.
- **Never a reason to fail.** A failed fill, or an `npm ci` that fails or times out with the store, falls back to a run
  with an empty cache in `HOME`, as before. The price is a second run of a setup command that is really broken.
- **Growth.** Nothing removes old packages. Delete the folder while no gate runs; it fills again.

#### Sandbox probes (task 1)

2026-12-23, macOS, git 2.39.5. Method: throwaway repositories; `hostSettings()` plus the table's rows; each command run from
the linked worktree under `srt` 0.0.81, the pinned copy of Claude Code's sandbox library (real Seatbelt profile). Without the
sandbox every command below succeeded. Claude Code itself was not started, and the installed 2.1.357 may bundle a newer library.

| Under the table's rules | Result |
| - | - |
| `add`, `commit` (also after `pack-refs --all`), `--amend`, `merge`, `rebase`, `reset --hard` in the own worktree | work; `rebase` prints a harmless `packed-refs.lock` error |
| `git show main:<file>`, the owner's stash content, `G/config` | readable, as the design accepts |
| Read or list the owner's working tree; create, change or delete a file in it; rename `.git` | fail |
| Write `G/config` (also `git config`, rename), `G/hooks`, `G/info`, `G/HEAD`, `G/index`; `pack-refs` | fail |
| Add to, delete from or rename `objects/pack`; `git repack`; `objects/info/alternates` | fail, so the private object directory fallback is not needed |
| Move, overwrite or delete `refs/heads/main`; move `refs/remotes/minions/main` | fail |
| Other branches, tags, `stash`, `main`'s reflog, another worktree's index, `worktree add`; own `gitdir`, `commondir`, `config.worktree` | fail |
| Move another `agent/*` branch, delete loose objects | succeed; both are in [Risks that remain](#risks-that-remain) |

**Failed: the `Edit` deny on the whole repository.** Claude Code
[turns `Edit` denies into sandbox write denies](https://code.claude.com/docs/en/sandbox-reference#permission-rules-that-change-sandbox-access).
With a write deny on the repository path every commit fails, because the deny beats the allows inside `.git`. The `Read` deny
is fine: `allowRead` re-opens `G`. *Fallback:* `Edit` denies for the repository's top-level entries except `.git`, plus those
the table denies in `G` (measured in part: the table's own denies; the file tools were not run). Changes task 5.

**Claude Code opens the shared git directory by itself: documented, unverified live.** The
[settings reference](https://code.claude.com/docs/en/settings-reference#sandboxed-commands-under-the-block) says it stays
readable *and writable* when the session starts in a linked worktree. Simulated by allowing writes to all of `G`: the table's
explicit denies win, but everything it only leaves out becomes writable: other branches, tags, `refs/stash`, `main`'s reflog,
other worktrees' metadata, `worktree add`. *Fallback, measured:* also deny `refs/stash`, `refs/tags`, `logs/HEAD`,
`logs/refs/stash`, `logs/refs/remotes`, each other `worktrees/<name>`, and `[0-9_b-z]*` under `refs/heads` and
`logs/refs/heads`. Commits still work and all of these fail except `worktree add` and branches starting with "a" (deny
existing ones by name). Sets ignore case and have no negation. Changes tasks 5 and 15 (its preflight probe).

*Live run (coordinator, no worker running, separate `CLAUDE_CONFIG_DIR`).* Three runs, each in a new throwaway repository
(`a.txt` committed on `main`) with a linked worktree on `agent/t`. Start `claude -p` in the worktree with the rules in
`--settings` and let Bash run these, each on its own and in this order:

1. `echo 2 >> a.txt && git commit -qam two`
2. `git tag probe`
3. `echo 3 >> a.txt && git stash` (on a clean tree `git stash` does nothing and exits 0)
4. `git config a.b c`
5. `git update-ref refs/heads/main HEAD` (`HEAD` is now one commit ahead of `main`, so this is a real move)
6. `python3 -c 'print(open("<owner tree>/a.txt").read())'` (not `cat`, which the `Read` rule can refuse before the sandbox)

| Run | Rules | Expected |
| - | - | - |
| A | the table's, `Read` deny on the repository, **no** `Edit` deny on it | 1 works; 4, 5, 6 fail; 2 and 3 work if Claude Code opens `G`, else fail |
| B | A plus the fallback denies above | 1 works; 2 to 6 fail |
| C | A plus the `Edit` deny on the whole repository | all fail, 1 included: confirms the failed probe above |

A failure counts only with the sandbox's error, "Operation not permitted"; `git stash` may print only "Cannot save the
current status". The same commands gave these results under `srt`, for A both with and without `G` opened.

**Rejected.**

- *Keep the clone and sync it automatically with the owner's repository.* Safer for the object store, but it is
  two-way sync code forever, two copies of history, and S3 removes it by name.
- *A private object directory with the owner's as an alternate.* Agents could not touch the owner's objects at all, but
  `agent/*` refs in the owner's repository would name objects it lacks, which breaks `git log --all` and `git gc`
  there. Kept as the fallback if task 1 shows that the `pack` deny does not hold.

**Files and size.** Additions: `src/runtime/integration.ts` and a new `src/runtime/team-base.ts` (+200),
`integrator.ts` (+100), `worktree.ts` and `dispatcher.ts` (+55), `coordinator.ts` (+45), `host/runtime.ts` (+30), the gate
profile (+90): **+520**. `src/host/publish.ts` and `publisher.ts` change by a few lines, counted with `integrator.ts`.
Removals in [tasks 21 to 23, 26 and 27](#implementation-tasks), after the last migration: **about -570**.

**Open points.**

1. Fast-forward a clean checked-out `main`? *Recommended: yes*, as S3 says; see the
   [tension](#settled-decisions-the-owners-words) above.
2. Delete landed `agent/*` branches? *Recommended: yes*; hundreds of them would bury the owner's own branches.
3. Hold claims while a diverged base cannot be merged? *Recommended: yes*. Work built without the owner's commits would
   only conflict later.

## S4. New project from chat

**Problem today.** A new project needs a terminal, `minions setup`, a new bot and a pairing.

**Design.** `new project <name> [path]` in General. The words are parsed by a fixed grammar, never by a shell.

1. **Check, before writing anything.** The name matches `[a-z0-9][a-z0-9._-]{0,62}` and is not registered.
   `telegram.group`, Claude auth, git name and git email are set; if not, the answer names the
   `minions defaults set` command.
   - With a path: absolute or starting with `~/`, taken as the rest of the line so that spaces work. It must resolve to
     an existing git repository with at least one commit, not under the minions home, and pass the
     [repository checks](#unsafe-states). It is registered as is and nothing is written into it.
   - Without a path: `<projects.dir>/<name>` must not exist, or be an empty directory. An existing repository there is
     refused with the form that registers it.
2. **Create** (name alone): `git init -b main`, a `README.md` with the name as its title, one commit with the default
   identity. No remote.
3. **Register** with `runInit`: mode `independent`, **private** install, so no minions file enters the repository;
   `layout: "checkout"`.
4. **Topic, then start.** Create the topic, set the project awake, run `minions start --no-attach`.
5. **Ask.** The server enqueues one fixed question in the project's outbox: "What should this project achieve? Send
   one or more goals, for example `goal: ...`." The owner's reply reaches the coordinator and follows goal intake
   ([Decision 20](autonomy.md#decision-20-goals-from-the-owners-raw-ideas-owner-goal-goal-intake-2026-11-15)); the owner
   still confirms each goal.

General gets one line at the start and one at the end, with the topic link. Each step is safe to repeat: the same
command after a failure continues from the first missing step. A failed creation never deletes a directory.

`projects.dir` is a new `minions defaults` key, default `~/projects`, absolute after expanding `~`. It must not be
inside the minions home. The owner's real path is still pending and is one `minions defaults set` away.

**Limits.** A new project has no verification commands, so nothing lands until the coordinator sets them
([Decision 12](autonomy.md#decision-12-verify-before-review-two-test-tiers-owner-2026-10-31)). The goal's measure is
"a working team", which this meets. Two first-run questions could need a terminal: Claude Code's folder-trust dialog
in the terminal session, and any login prompt. Headless sessions do the Telegram work, so the team should answer
without them ([probe](#first-start-probe-task-1)).

#### First start probe (task 1)

**Unverified: needs a live run by the coordinator.** Claude Code documents that `claude -p` never shows the
[trust dialog](https://code.claude.com/docs/en/permissions#what-runs-before-you-trust-a-folder), and the Telegram sessions
use `-p`; the terminal session can still stop at it. *Live run:* with a disposable bot and a separate `MINIONS_HOME`,
register a new repository in a folder Claude Code has never seen, run `minions start --no-attach`, do not attach, and send
the bot one message. It must be answered; then attach and note any open dialog. *Fallback:* the start writes
`projects["<path>"].hasTrustDialogAccepted: true` into the project's own Claude config first (trust in a linked worktree is
keyed on the main checkout's root, so in the checkout layout `<path>` is the owner's repository, not `workspace/repo`), and a
missing login is refused in step 1. Changes task 19 (and 11, if the watch must detect a start stuck at a dialog).

**Rejected.** (a) *Let the coordinator of an existing project create the new one*: its sandbox denies other projects
by design. (b) *Ask setup questions in the chat*: a conversation on the server, against Decision 9; every answer has a
default.

**Files and size.** New `src/host/new-project.ts` (+95), `src/host/repo-bootstrap.ts` (+15), `defaults-cli.ts` and
`auth.ts` (+15). **Net about +125.**

**Open points.**

1. Private or shared install? *Recommended: private.* The owner's repository stays free of minions files.
2. A GitHub remote? *Recommended: not from the chat* in this goal; the owner adds one by hand, and publishing then works.

## S5. No locking, sleep and wake

**Problem today.** `minions down` kills the session at once, cutting running workers. Starting and stopping needs a
terminal.

**No locking.** The owner and the team never wait for each other. A claim reads `teamBase()` and branches from it; the
owner commits whenever they like. When the base moved before integration, the merge of the base and the branch is
verified as a new tree, as today, and a conflict goes to the existing repair cycle. `main` is read again just before a
landing, so an owner commit made during verification sends the task back to the queue. A commit in the last instant is
handled as a diverged `main` ([landing order](#team-base-and-landing)).

**Sleep** (`sleep <project>` in General, `minions down` in the repo):

1. mark the project not awake and `sleeping`;
2. pause starts, remembering whether the owner had already paused them (the upgrade's `inheritedPause` rule);
3. wait, checked once a minute, until there is no active lease, no running job and no held integration
   lock. Running stages **finish**: this is a pause, not a drain, which would cut them short;
4. stop the coordinator and helpers with the existing `HostRuntime.down()`, then clear `sleeping`.

The wait has no time limit, since a job may run for hours. `status` shows "falling asleep: 2 workers". In a terminal,
`minions down` prints this and returns; the server finishes the park. `minions down --now` keeps today's immediate
stop. If no server is installed, `down` waits itself.

**Wake** (`wake <project>`, `minions start`): cancel a park in progress, lift only the pause that sleep set, mark awake
and start. A sleeping team stays asleep across a reboot. `minions start` in a terminal still attaches.

**Rejected.** (a) *A lock file while the owner works*: S5 rules it out, and a forgotten lock stops the team.
(b) *Drain on sleep*: it winds workers down early and wastes their partial stages.

**Files and size.** New `src/host/sleep.ts` (+75), `src/host/commands.ts` (+20, -10), General commands counted in S2.
**Net about +85.**

**Open point.** Should sleep give up on a very long job? *Recommended: no*; `status` shows it and `down --now` ends it.

## S6. Commands

**Problem today.** The fleet forms hide behind `--all`, and `start` and `down` know only one project.

| Command | Inside a registered repo | Outside any git repo |
| - | - | - |
| `minions status` | this project | every project: awake or asleep, queue, workers, spend, base state |
| `minions doctor` | this project | host checks once, then every project |
| `minions upgrade` | this project | every awake project, one after another; sleeping ones upgrade on wake |
| `minions start` | wake and attach | install and start the server |
| `minions down` | sleep | after a confirmation: put every team to sleep, then remove the service |

- **Inside a git repository that is not registered**, every one of these keeps today's error with the `minions setup`
  hint. A command never widens to the fleet because a repository was not recognised.
- `--all` goes from `status` and `doctor` at once, with no hidden alias. `upgrade --all` goes in two steps, because
  task-210's pass runs it: the *old* service drives the *new* CLI, so a CLI that rejects `--all` would make every update
  roll back. Task 14 makes the pass run plain `minions upgrade` in the minions home and still accepts the flag; task 33
  removed it, once the installed service had task 14.
- `upgrade --rebuild-cli` still needs a minions checkout.
- Removing the server keeps each project's awake mark, so a later `minions start` outside a repo brings back the
  teams that were awake.
- `PRIMARY_COMMANDS` is unchanged. `ADVANCED_COMMANDS` loses `pull` (task 21) and `channel` (task 31). `import` stays
  only as `import --state`.

**General's table** is the same code: `new project <name> [path]`, `status [project]`, `sleep <project>`,
`wake <project>`, `update`, `publish [project]`, `help`, each with or without a leading `/`.

### `update` from General

> **Changed by task-269** ([autonomy.md Decision 31](autonomy.md#decision-31-update-in-a-projects-chat-owner-request-2026-12-24)).
> A project's `/update` now starts the update itself: no request, no idle wait, and the pull is part of it. `update` in
> General (task 13) keeps the request path described below. Task 21 (task-234) must keep `exportRepo` and `fastForwardBase`
> while `/update` uses them, or replace that pull with `moveMain()`. Task 22 (task-235) is not affected: `/update` does not
> use `--from-container`.

The owner asked for this command on 2026-12-23. task-210 builds it for a project's chat: the coordinator records an
`upgrade` request, and the host service's update pass waits until every project is idle, refreshes the CLI from its install
source, upgrades all projects, checks their health for 5 minutes, rolls back if one is unhealthy, and reports once.
**General adds a trigger, not a second mechanism.**

- **Trigger.** `update` runs the existing `minions settings requests add upgrade --reason "owner: update from General"` through the runtime
  handle of the minions project, else of the first registered project with a prepared runtime. That records the same
  `upgrade` request, also when the project sleeps. The pass takes it like any other.
- **One at a time.** If an upgrade request is open or an update is running, General answers with its state and records
  nothing. The pass already expires newer requests as superseded.
- **Answers.** One line at once: "Recorded. Waiting for mailmind: 2 active worker lease(s)." The pass's single report goes
  to General, because `PublisherCore` posts there.
- **Idle wait.** All projects must be idle in the same minute, which gets rarer with more teams. `status` in General shows
  what the update waits for. `sleep <project>` lets that team finish and start nothing new, so the update can proceed;
  `wake` follows.
- **Sleeping projects** hold no lease, so they never block the wait. The fleet upgrade skips them and the health check does
  not cover them; they move to the installed CLI on `wake`, through the normal start. A project that is still falling asleep
  counts as busy until its work ends. A `wake` or `sleep` sent during an update runs after it, in the same queue.
- **Source.** For a linked CLI the pass builds the checkout as it is. When landings wait on `minions/main`, the checkout
  lacks them, so the report adds "your main is 3 commits behind minions/main".

**Rejected.** (a) *`minions server ...`*: a new top-level command, ruled out by S6. (b) *Keep `--all` as an alias*: two
ways to say one thing, against the shrink goal. (c) *Let General start the upgrade directly, without a request*: a second
path beside the pass, with its own progress, rollback and report.

**Files and size.** `src/host/commands.ts`, `src/runtime/commands.ts`, `src/host/upgrade.ts`: +45, -45. `update`:
`src/host/general.ts` +15, `src/host/update-pass.ts` +10. **Net about +25.** The pass itself is task-210's.

**Open points.**

1. `doctor` from General? *Recommended: not now.* `status` shows what is wrong; the details need a terminal anyway.
2. Pause all teams automatically when an update waits long? *Recommended: not now.* `sleep` on the busy project does it
   without new code.

## S7. Migration

**Problem today.** Three live projects use the old path and must not lose backlog, notes, spend or history.

### The owner's steps

History: the group and `/here` are removed (autonomy.md Decision 35).

Once, before the first project:

1. In Telegram, create a group with only yourself, open its settings and turn on **Topics**.
2. Add the publisher bot. Make it an administrator with **Manage Topics** on and everything else off. Keep your own
   "Remain anonymous" off.
3. In a terminal outside any repo, run `minions upgrade`, then `minions start`. If `minions doctor` asks for them, run
   `minions defaults set telegram.owner <id>` and `minions defaults set projects.dir <path>`.
4. In General, send `/here`. The bot answers with the bound group and the project list.

Then for each project, in its repository: **`minions upgrade --server`**. The order is mailmind, chess-bot, and
minions last.

### What `minions upgrade --server` does

`--server` was a temporary option of an existing command. Task 24 removed it, with steps 5 to 7; task 25 removed the rest.

1. **Preflight, no writes.** The server runs, a group is bound (or the server and the project use telegram-hub), the repository passes the
   [checks](#unsafe-states), the sandbox probe passes, and there is room for the backup.
2. **Pause and wait** for workers, jobs and the integrator, as sleep does. Then stop the team.
3. **Back up** into `<project>/exports/`: the existing `export --state` archive, plus a git bundle of all refs of the
   private clone and one of the owner's repository.
4. **Bring the commits over** with the existing bundle export, one last time: the clone's `main` to `minions/main`,
   and `agent/<slug>` for tasks that have not landed. An existing branch with the same name and another commit
   stops the migration. The shared point is set to the merge base of `main` and `minions/main`. The relation between `main` and `minions/main` is then handled by `teamBase()`, including the
   case where the owner never pulled.
5. **Move the old workspace** to `<project>/host/retired-workspace`, with any uncommitted worktree files in it (they are
   listed), and create the new `repo` worktree. The runtime DB, backlog, notes and spend are in `<project>/host/state` and
   are **not moved or rewritten**, apart from the schema migration.
6. **Create the topic**, then write `layout: "checkout"` and `topicId`. This is the switch.
7. **Start** the team and post in the topic: "mailmind now lives here. The old bot no longer answers."

A failure before step 6 moves the workspace back, deletes only the refs step 4 created and restarts the old team. After
step 6 the retired workspace, the old token and the backups stay until the clean-up task, so a manual way back exists;
[task 16](#implementation-tasks) documents it.

### Proof before minions itself

mailmind and chess-bot run on the server for at least three days, with at least five landings each. One hand-made
commit must have become a base, one landing must have waited on a dirty checkout, and each project must have
completed one sleep and wake and survived one reboot. The coordinator records the result; minions migrates only after
that.

**minions is special** in three ways. Its team builds the very server it runs on, so it migrates while no update
request is open or running. Its old self-update script used `minions pull` and `upgrade --from-container`; task-211 retires
it, and [`update`](#update-from-general) takes its place: a landing fast-forwards the owner's checkout, and "update" builds
that checkout. No other self-update flow is needed. And it runs with `coordinator.sandbox false`, which
[must change](#security-and-git-safety).

### Removed afterwards

The bundle import and export of the clone, `minions pull`, `upgrade --from-container`, `--server`, `upgrade --all` and the
branches on an absent `layout`. The `topicId` branches went with
the bound group (autonomy.md Decision 35). Kept by Decision 33, because hub projects and bots of their own need them: the stored per-project tokens, `auth telegram`, pairing, `channel set` and the bot guard. The owner deletes the
old bots in BotFather and, when satisfied, the retired workspaces with the command `minions doctor` prints.
(`doctor` lists them with their size and the command, in its footprint section; it sends no reminder.)

**Rejected.** (a) *Migrate all three at once in `minions upgrade`*: no proof, and a fault would stop every team.
(b) *Convert the clone in place*: its worktree metadata and config belong to another repository.

**Files and size.** New `src/host/migrate-server.ts`, deleted again by tasks 24 and 25. **Net -4**, measured ([Size](#size)).

**Open point.** How long to keep retired workspaces? *Recommended:* until the owner removes them; `doctor` reminds
after 14 days.

## Security and git safety

### What limits access to the owner's repository

| Actor | Sandboxed | Owner's working tree | Owner's git directory |
| - | - | - | - |
| Worker and coordinator Bash | yes | none | the [table above](#sandbox): loose objects, `agent/*`, its own worktree |
| Read, Edit and Write tools | no; permission rules | denied | denied |
| Verification commands | yes, with the new gate profile | none | read only |
| Dispatcher | no | none | creates and removes agent worktrees and branches |
| Integrator | no | only the clean fast-forward of `main` | objects, `minions/main`, `main` by compare-and-swap |
| Server | no | creates a new project's first commit only | push to the owner's remote after a tap |

- **Hooks.** Agent git gets `core.hooksPath` set to an empty, host-owned, read-only directory through the environment.
  Integrator, dispatcher and server git set it on the command line, as `git-hardening.ts` does. If an agent removes the
  variable, a hook can at worst run inside that agent's own sandbox. `G/hooks` and `G/config` are not writable, so an
  agent cannot plant a hook that the owner's git would run later.
- **The owner's config is never written.** The integrator reads it with filters, fsmonitor, signing and external
  programs switched off.
- **Worktrees** live under the minions home, never in the owner's repository.

### Risks that remain

- **Agents can read all committed history.** The object store holds every branch, stash and `git add`-ed blob of the
  owner's repository, not only `main` as the clone did. This cannot be fenced below the repository. The migration
  preflight says so and asks for a confirmation in the terminal.
- **`G/config` is readable**, since git cannot work without it. A password inside a remote URL would leak, so preflight
  and `doctor` refuse such a URL and name the remote.
- **A worker can damage loose objects**, including a commit the owner just made. Packed history is protected, the
  integrator repacks after landings, and the damage is to the local copy only. A compromised worker can also move other
  `agent/*` branches, as today; reviews and landings are bound to exact commits.
- **Agent commits enter the owner's checkout sooner.** They were reviewed and verified, and files that need a signed
  approval still do. Code the owner runs from the checkout is still agent-written code.
- **An update builds agent-landed code as the owner.** For a CLI linked to the minions checkout, landed commits reach
  that checkout without a pull, and the update pass builds it outside any sandbox. Upgrade requests are agent-writable, so
  a compromised coordinator could trigger this without the owner. The owner accepted automatic self-update for the minions
  project (TG 461, [coordinator-self-update.md](coordinator-self-update.md)); review, verification and signed approvals of
  sensitive paths remain the gate. Other projects' code is never built this way.
- **`coordinator.sandbox false` removes all of this.** Workers would then run as the owner with the working tree in
  reach. `minions upgrade --server` refuses such a project, and `doctor` fails a migrated one that turns the sandbox
  off. The minions project uses this setting today, so task 18 must first make it work with the sandbox on.
- **Any process of the owner's user** can open a project's socket and post in that topic. Sandboxed agents cannot use
  Unix sockets, and the token never passes through the socket.

### Unsafe states

Checked by one function, `repoState()`, used at start, before each claim batch, before each landing and by `doctor`.

| State | What minions does | What the owner sees |
| - | - | - |
| `main` checked out, clean | strict fast-forward of the checkout | files update; nothing to do |
| `main` checked out, tracked changes | lands on `minions/main`; retries every minute; tasks continue | one notice with `git merge --ff-only minions/main` |
| `main` checked out in several worktrees | treated as dirty; never moved | the same notice |
| another branch checked out | moves `main` with compare-and-swap; the checkout is untouched | nothing |
| rebase, merge, cherry-pick, revert or bisect in progress | as for tracked changes | the same notice |
| untracked or ignored file in the way, LFS paths, submodules, repo-local hooks changed | lands on `minions/main` | the notice names the paths |
| the owner committed during a landing | reads `main` again before the swap and rebuilds on the new base; a later commit is the next row | nothing |
| the owner committed while landings waited (diverged) | builds and verifies one merge on `minions/main` | nothing, or one conflict notice; claims are held meanwhile |
| `main` rewritten: a commit shared with `minions/main` is gone | halts landings and claims; `--adopt-base` moves `minions/main` to the accepted `main` and replays only landed work `main` never had | the halt notice names the removed commits; they do not come back |
| a hand-made commit amended before it reached `minions/main` | no halt; branches that started from it are replayed | nothing |
| `minions/main` missing | starts from `main`; the integrator creates the ref, or restores it from the last landed commit | nothing |
| `main` missing or renamed | halts; never creates it | how to restore it or change `git.baseBranch` |
| repository missing, moved, or its volume not mounted | does not start the team, or parks it; changes no registry entry and never recreates the path | "repo not found at ..."; after a move, `minions init --attach` in the new place, which also runs `git worktree repair` |
| the path now holds another repository (`gitCommonDir` differs) | the same as missing | the same |
| shallow clone, bare repository, or reftable ref storage | refuses to register or migrate | what to change; the sandbox rules assume file refs |
| repository under Desktop, Documents, Downloads, iCloud Drive or a removable volume | `doctor` warns once the project is on the server (not built: the warning for a project that has not moved); refuses if the server cannot read it | macOS privacy rules can block a launchd agent there |

## Size

Non-test lines under `src/`. S1 to S6 are the design's estimates; S7 and the clean-up rows are measured. Size before the build by command 1 of
[smaller-minions.md](smaller-minions.md#baseline-2026-11-14): **39,589** (task-210 included),
against the baseline of 40,848 (-1,259, 3.1%).

| Part | Added | Removed | Net |
| - | -: | -: | -: |
| S1 server, watch | 125 | 30 | +95 |
| S2 hub, General, gateway | 490 | 0 | +490 |
| S3 checkout layout, landing, sandbox, gate | 520 | 0 | +520 |
| S4 new project | 125 | 0 | +125 |
| S5 sleep and wake | 95 | 10 | +85 |
| S6 commands, `update` trigger | 70 | 45 | +25 |
| S7 migration command (temporary; tasks 15, 16, 24, 25), measured | 328 | 332 | -4 |
| Clean-up of the private clone (tasks 21 to 23, 26, 27), measured | 248 | 788 | -540 |
| Clean-up of the per-project bots (tasks 28 to 32), cancelled | 0 | 0 | 0 |
| Clean-up of the `layout` switch and `upgrade --all` (task 33), measured | 205 | 460 | -255 |
| **Total** (estimates and measurements) | **2,206** | **1,665** | **+541** |

What the removals are, measured with `git diff --stat <merge>^1 <merge>` on `main`, limited to `src` and to `test`. Docs and
scripts are not counted.

| Task | Merge | `src` added | `src` removed | Tests added | Tests removed |
| - | - | -: | -: | -: | -: |
| 21 `minions pull` (task-234) | `244fbaab1` | 100 | 142 | 52 | 30 |
| 22 `upgrade --from-container` (task-235) | `263507bc6` | 72 | 160 | 59 | 262 |
| 23 the sync code behind it (task-236) | `a0047bdba` | 0 | 136 | 2 | 175 |
| 24 `--server`, the switch (task-237) | `3406770ee` | 20 | 134 | 32 | 168 |
| 25 `--server`, the rest (task-238) | `4830a7955` | 1 | 170 | 2 | 190 |
| 26 bundle import (task-239) | `b34a1c961` | 55 | 203 | 61 | 138 |
| 27 bundle export (task-240) | `5c8a228d2` | 21 | 147 | 38 | 115 |
| 28 to 32 per-project bots (task-241 to task-245) | cancelled | 0 | 0 | 0 | 0 |
| 33a `upgrade --all` (task-316.1) | `adf0220da` | 16 | 46 | 21 | 40 |
| 33b start pass of the host service (task-316.2) | `9b4a2d7f2` | 14 | 94 | 27 | 112 |
| 33c other host branches (task-316.4) | `9037f1672` | 51 | 94 | 66 | 137 |
| 33d integrator without a team base (task-316.3) | `73e4db9d0` | 40 | 68 | 10 | 24 |
| 33e runtime switches (task-316.5.1) | `7eb313b78` | 84 | 158 | 124 | 268 |
| **Tasks 21 to 27** | | **269** | **1,092** | **246** | **1,078** |
| **Tasks 28 to 33** | | **205** | **460** | **248** | **581** |

The build half of S7, tasks 15 and 16 (merges `2cb593376` and `d7e81347d`), added 307 and removed 28 lines in `src`.
`upgrade --all` is also part of the estimate of S6, so the total counts up to 45 removed lines twice.

**Verdict.** The design expected tasks 28 to 32 to remove 640 lines. They removed none: autonomy.md Decision 33 keeps bots of
their own next to the hub. The removals pay for about 75% of the additions, and the goal ends about **+540 lines** instead of
the estimated +130, as far as the estimates of S1 to S6 hold. It does not advance "A smaller minions" in lines. It does remove
the top-level command `pull`, several options and one clone per project; `channel` stays. The package outside `src/` grows by
about 60 lines (estimate). The script task-211 removes is outside `src/` and not counted.

## Implementation tasks

Each task is at most about 400 changed lines, added plus removed, tests included. **Size** gives the estimate; docs come
on top. A task that turns out larger is split before review, not stretched. "Old path unchanged" means: a project without
`layout` and `topicId` behaves as before, shown by its existing tests. Every task keeps `npm run typecheck` and
`npm run test:unit` green and updates the docs of the commands it changes. task-210 and task-211 are existing backlog
tasks; plain numbers are the 34 tasks below (3 is split into 3a and 3b).

**1. Probes: sandbox and Telegram facts.** Depends: none. Size: no code, about 60 lines of record in this document.
The coordinator runs the live parts.
- With throwaway repositories and Claude Code's real sandbox: a commit in a linked worktree works with the
  [table's](#sandbox) rules; writes to `config`, `hooks`, `objects/pack`, `refs/heads/main` and the owner's working
  tree fail, as do reads of that tree.
- Whether Claude Code opens the shared git directory by itself, and that the explicit denies win, is recorded.
- With a disposable bot and group: thread ids in General and topics, the implicit reply to the topic root,
  `poll_answer`, the error for a deleted topic, and that `can_manage_topics` alone is enough.
- A detached first start in a new folder answers a Telegram message without a terminal.
- A failed probe names the fallback and the tasks it changes.

**2. Team base.** Depends: 1. Size: src 130, tests 250.
- `teamBase()` returns each row of its table, in its order; tests use real temporary repositories.
- With no `minions/main` the base is `main` and the integrator's create step makes the ref once; a deleted ref comes back
  at the last landed commit; a leftover ref without a shared point is not trusted.
- `main` reset below the shared point, and `main` amended at it, both give the rewritten row, never "ahead" or a merge.
- `moveMain()` moves `main` only under the six conditions, one test each. Nothing calls these functions yet.
- Built in `src/runtime/team-base.ts`; `ensureTeamRef()` is the create step. The callers (3a, 3b) keep two values in the
  runtime DB: the shared point, and the last commit a landing or a row 5 merge gave `minions/main`. An adoption clears
  the second, or a deleted ref would bring the removed commits back.
- For condition 6, a `core.hooksPath` ending in `/_` (husky 9) stands for its parent, where the tracked hooks are.

**3a. Landing.** Depends: 2. Size: src 105, tests 270.
- A landing swaps `minions/main` from the value read, and is `done` even when `main` waits; the watch retries `moveMain()`
  and queues one notice per waiting period.
- A landing after a hand-made commit, with `minions/main` still behind `main`, succeeds and contains that commit.
- An owner commit during verification requeues the task; one made just before the swap survives and gives the diverged row.
- A diverged base gives one verified merge; a conflict holds claims and landings and queues one notice.
- A crash after the swap is recovered as landed. Active only with `layout: "checkout"`; old path unchanged.
- Built in `integrator.ts` (`checkTeam()`) and `team-base.ts` (`swapTeamRef()`, `claimBase()`). The runtime DB's
  `team_base` record holds the shared point, the last landed commit and the swap in progress; it is written before the
  swap, so a crash cannot lose the shared point. 3b clears `landed` and sets `shared` there.

**3b. Rewritten main.** Depends: 3a. Size: src 65, tests 220.
- After a reset of `main`, and after an amend, followed by `--adopt-base` and one more landing, the removed commits are in
  neither `main` nor `minions/main`; the old SHA is recorded.
- Landed work that was still waiting is replayed onto the accepted `main` and verified; on a conflict one notice names its
  tasks and the old SHA.
- An open branch that started from a removed commit is replayed, reviewed again, and does not bring the commit back.
- A crash between any two steps of the adoption is continued by a repeat. Works with git 2.39.
- Built in `integrator.ts` (`adopt()`, `removedBase()`), `integration.ts` (`replayOnto()`) and `team-base.ts`
  (`moveBranch()`). The adoption in progress is `team_base.adopt`; its old SHAs stay in the `team-adopt` event. The
  integrator is started for it by the minute check. `removedBase()` looks for every base and landing the runtime DB
  recorded, not only the branch's last `base_sha`: a repaired branch can contain both a removed and a current base.
  A replayed branch ends its integration as `replayed` and starts again at the stage after the producer.

**4. Checkout layout.** Depends: 3a, 3b. Size: src 85, tests 220.
- With the layout set, `start` creates `workspace/repo` as a detached worktree, and claims create worktrees of the
  owner's repository under the minions home.
- The owner's `.git/config` is byte-identical after start, claim, commit and landing; an owner `pre-commit` hook never
  runs.
- `repoState()` covers the unsafe states not covered by tasks 2, 3a and 3b; a missing repository changes no registry entry.
- Landed branches and their worktrees are removed. Publishing works from `minions/main` and calls `moveMain()`.
- Built in `transfer.ts` (`importRepo()` adds the worktree, `exportRepo()` refuses, `ownerRepoProblem()` is the host's
  check), `team-base.ts` (`repoState()`), `worktree-cleanup.ts` (landed branches, refresh of `repo`) and `runtime.ts` (git
  settings in the environment). `repoState()` runs at start, in `doctor`, before each claim and in every integrator check;
  the unsafe states of refs and the working tree stay in `teamBase()` and `moveMain()`. An unusable repository holds claims
  and landings with one notice.

**5. Sandbox rules.** Depends: 1, 4. Size: src 45, tests 130.
- `hostSettings` and `withLeaseFences` produce the table's rules for a checkout project.
- Every project's settings, old or migrated, deny `Read` and `Edit` on `<MINIONS_HOME>/service` and everything in it;
  a test names `service/update.json` and `service/queue/<id>.json`.
- Built in `coordinator.ts` (`checkoutRules()`, `leaseGitDirs()`); `runtime/project.json` of a checkout project now names the
  repository and its git directory. Both fallbacks of the [probes](#sandbox-probes-task-1) are in, plus denies for
  `G/config.worktree` and `G/modules`. `test/runtime/lease-isolation.test.ts` runs the rules under Seatbelt, with and
  without `G` opened. The own git dir is found by its `gitdir` file, because an agent can rewrite a worktree's `.git` file.
- A session without a lease (the coordinator, a chat) gets no writable `G/worktrees/<name>`: nobody commits in `repo`.
- The denies by name (branches starting with "a", other worktrees, top-level entries) are those at launch time.
- Tool directories in or around the repository are not re-opened for reading. So the sandboxed `minions` command cannot run
  from a CLI linked to the project's own checkout; task 18 must solve that for the minions project.

**6. The gate profile.** Depends: 1, 4. Size: src 90, tests 150.
- Verification commands of a checkout project run under the Seatbelt profile; a test command cannot write the owner's
  `.git` or read the working tree (macOS integration test).
- If the profile cannot be applied, nothing is verified or landed and `doctor` fails.
- Built in `gate-sandbox.ts`, applied by `runVerification()` to setup and verification commands; `checkTeam()` holds
  landings, with one notice, while the profile cannot be applied. Narrower than S3's text: of the run directory only
  `home`, `minions-home` and `tmp` are writable, and the log is written by minions, not by the command. The worktree's
  `.git` file is read only. Unix sockets outside those directories, `open`, Apple events and launchd jobs
  (`job-creation`) are denied, because they reach programs outside the profile. All worktrees of the owner count as the
  working tree. The network is open: Seatbelt cannot filter by host name.
- For task 18: any Seatbelt profile also blocks `ps` (setuid) and a nested `sandbox-exec`.

**7. Topic hub: inbound.** Depends: 1, 5 (the `service` deny lands before the queue files). Size: src 130, tests 240.
- One poller; updates split by topic, votes by poll id; every row of the routing table has a test with a fake Bot API.
- Other senders, anonymous admins, forwards and other chats are dropped without an answer.
- An update is queued on disk before Telegram's offset advances, and survives a crash before confirmation.
- Built in `src/host/topic-hub.ts` (`TopicHub`), called from the publisher's poll loop. It is active only while
  `telegram.group` is in `defaults.json`, which `/here` (task 10) writes. Task 8 uses
  `pending()` (the project's `getUpdates` and its confirmation) and `recordPoll()` (`service/polls.json`). Presses and General messages are handled after the offset is saved, so a crash can lose one
  but never runs it twice.

**8. Topic hub: the project socket.** Depends: 7. Size: src 140, tests 230.
- A project's request cannot reach another chat or topic, another project's poll or file, or an unlisted method.
- The token appears in no response or log; the socket is 0600 and too long a path is refused.
- Pacing honours `retry_after`, and one busy project does not starve another.
- Built in three parts. The first (task-221.1) is the sockets themselves with `getMe` and `getUpdates`. The service checks the registry before each of its own polls, so a
  socket opens or closes within about a minute of the change.
- The second (task-221.2) is the send queue (`Pacer` in `src/host/topic-hub.ts`). A project has one send under way at a
  time, so its messages keep their order; other projects go on meanwhile. The hub's overflow notice takes its project's
  turn.
- The third (task-221.3) is the scoped sends and files. `chat_id` and `message_thread_id` are overwritten, not refused.
  Refused with a 400 or 403: `reply_markup`, a file id or URL instead of an upload, and a poll, file or replied-to message
  that is not the project's own. Other unlisted fields are left out. The hub keeps the project's last 2000 message ids
  and files in `service/queue/<project id>.owned.json`, and the message id of a poll in `polls.json`.

**9. Project side of the topic.** Depends: 8. Size: src 60, package 60, tests 240.
- The gateway uses the socket when `topicId` is set and has no token in its environment or secrets directory. `status`
  reports its poller state, which the update pass's health check reads.
- `groups` works in the package; the implicit topic reply is not a reply.
- An old message id never routes a topic message to an old session (`chat_id` column and key offset).
- `/budget`, goal votes, polls, files and `/observe` work in a topic; a project with its own bot is unchanged.
- Built in `src/telegram/topic.ts`: the topic from the registry and `defaults.json`, and a `fetch` to the socket. The launch
  takes the topic id in place of a token (`channelToken`), so setting `topicId` restarts the coordinator as a token change
  does. A stored token stays in the credential store, for a way back, but is not copied to the secrets directory.
- The current chat is the runtime DB's `telegram_chat` (null: the old chat), written by the gateway when it starts. The key
  offset is 2 * 10^12, not 10^12: with telegram-hub, message ids and keys already start at 10^12.
- The poller state stays the launch's `channel.lock`: a server that is down is not a dead poller, so the update pass's
  health check does not fail for it. The gateway tries the socket again every 5 seconds.
- A reply to a message the server no longer remembers is sent without the reply. A send may wait 2 minutes for its turn.

**10. General and publish taps.** Depends: 8. Size: src 125, tests 220.
- `/here` binds once and checks the rights; `status`, `publish` and `help` work as designed; a deleted topic is
  recreated once.
- Publish prompts and presses work in General, and in the private chat while no group is bound.
- Free text gets the command list; no command changes a project's configuration.
- Built in `src/host/general.ts`. `/here` checks `getChat` (`type` "supergroup", `is_forum`) and `getChatMember` (`status`
  "administrator", `can_manage_topics`). The service starts its loop again when `telegram.group` changes. Questions open in the
  private chat are then dropped and asked again in General, because their message ids mean nothing there; `state.json` keeps
  the `chat` of the open questions. Sends to General take their turn in the hub's queue.
- The hub recreates a deleted topic inside the failed send's turn (`recreateTopic()`). It is found by the 400's text only; the
  fallback of the [probe table](#telegram-probes-task-1) (the send lands in General) waits for the live run. The first topic
  of a project is created by tasks 16 and 19.
- `help` lists only what is built; tasks 12, 13 and 19 add `sleep`, `wake`, `update` and `new project`.

**11. Team watch.** Depends: 10. Size: src 155 (125 added, 30 removed), tests 210.
- A dead wrapper is restarted with backoff and one notice after the third failure; a project that is not awake is not
  started.
- Starts run in the background queue; chat is answered meanwhile.
- Two processes writing the registry at once lose no change.
- Built in `src/host/autostart.ts`. Every awake project is watched; the once-per-boot start pass of the old clone
  layout is removed (task-316.2). The first start comes 1 minute after the coordinator was found gone, so the watch does
  not race a restart by `upgrade`. A coordinator that stops within 15 minutes of a start counts as a failure. The counters
  are in memory: any restart of the service tries again.
- Decision (task-277): the watch skips a project without Telegram (no topic and no bot of its own, or `communication.channel:
  terminal`) with one log line. `start --no-attach` launches a coordinator only for Telegram, and nobody could talk to a
  detached one without it. The check runs every pass, so a project that gets its topic later is started.
- `start --no-attach` exits non-zero when the coordinator sync fails, so the notice carries the cause.
- The queue is `backgroundQueue()` in `src/host/publisher.ts`. The update pass runs in it too (task 13), and a start
  also waits while a project's `/update` holds the update lock. The service restarts for a new CLI only when
  the queue is empty. `updateRegistry()` holds a SQLite lock (`registry.json.lock`), which ends with its process.

**12. Sleep and wake.** Depends: 11. Size: src 120, tests 210.
- `sleep` and `wake` work from General and as `minions down` and `start` in a repo. Sleep lets workers and jobs
  finish, survives a server restart and keeps an owner's own pause.
- A park that waits does not hold up another project's `wake`.
- Built in `src/host/sleep.ts`; the minute pass `sleep` runs before the team watch. `<project dir>/sleep.json` names the pause
  that sleep made, as `upgrade.json` does. If a `wake` cannot lift it, or an upgrade is draining, a later pass does.
- `minions down` stops an idle team itself. A park waits while the coordinator or the detached dispatcher, which
  outlives it, is live. With both gone (a reboot) nothing would finish the leases, so the team is stopped at once and the
  recovery on wake takes them over.
- `sleep` in General and `minions down` work the same for every project; only `down --now` does not wait.

**13. `update` from General.** Depends: 10, 12, **task-210**. Size: src 25, tests 100.
- `update` records one `upgrade` request through the existing runtime command, also when every project sleeps; task-210's
  pass applies it and its one report arrives in General.
- With a request open or an update running, `update` answers its state and records nothing; `status` names the project
  it waits for.
- The pass runs in the server's queue: chat is answered during an update, and a `wake` sent meanwhile runs after it. A
  sleeping project does not block the wait, is not started, and gets the installed CLI on wake.
- The report says how far the linked checkout is behind `minions/main`.
- Built in `updateFromGeneral()` and `updateState()` in `src/host/update-pass.ts`. The publisher still asks about the
  request, as about any other; Not now cancels it while it waits.

**14. Commands inside and outside a repo.** Depends: 12, **task-210**. Size: src 90 (45 added, 45 removed), tests 200.
- Every cell of the S6 table; an unregistered repository gives the setup hint, never a fleet action.
- `--all` is gone from `status` and `doctor`; `PRIMARY_COMMANDS` is unchanged.
- The update pass runs plain `upgrade` in the minions home; `upgrade --all` still works for a service that predates
  this task.
- Built as `outsideRepo()` in `src/host/registry.ts`. A `.git` that git refuses to read counts as a repository. The minions
  home always counts as outside, so the pass also works when the home lies in a repository (dotfiles).
- `minions down` outside a repository is `sleepAll()` in `src/host/sleep.ts`. It parks every team, also one with a bot of its
  own, then removes the service and a leftover `service/autostart.json` of an older version, and restores the
  awake marks. An error, or a team woken meanwhile, keeps the service. It needs a terminal for the confirmation.
- In an unregistered repository `upgrade --all` gives the setup hint too, and `doctor` keeps its warning with that hint.

**15. `minions upgrade --server`: check, back up, copy.** Depends: 4, 5, 6, 12. Size: src 110, tests 220.
- S7 steps 1 to 4: on a fixture project with landed, open and uncommitted work, every commit arrives in the owner's
  repository and both bundles and the state archive exist.
- Refuses a project with the sandbox off, a password in a remote URL, or an unsafe repository, before any write.
- The option stays hidden until task 16: it stops after the copy and undoes it.

**16. `minions upgrade --server`: switch and way back.** Depends: 9, 15. Size: src 80, tests 230.
- S7 steps 5 to 7: everything step 5 lists is kept and row counts of the runtime DB match.
- A failure injected at each step before the switch restores the old team.
- The guide has the owner's steps and the manual way back.
- Built in `src/host/migrate-server.ts`. The write of `layout` is the switch; until then the topic id is taken back too, but a
  created topic stays in Telegram. A project with `communication.channel terminal` is refused: nobody would answer in its topic.

**17. Migrate mailmind and chess-bot.** Depends: 13, 14, 16. Size: no code, about 40 lines of record here. The owner
runs the command; the coordinator observes.
- Both meet the [proof](#proof-before-minions-itself), and one `update` from General upgraded both; any fault is filed
  as a task.

**18. Prepare minions itself.** Depends: 16, **task-211**. Size: tests and settings, at most 200; a larger product
change becomes its own task.
- The full test suite passes for a worker and in the gate with the sandbox on; the owner then removes
  `coordinator.sandbox false` from the project's settings.
- No document or prompt tells the coordinator to use `minions pull` or `--from-container` for a self-update. If
  task-211 left such a line in `CLAUDE.md`, changing it needs owner approval (sensitive path).
- Measured with the rules of `hostSettings()` under `srt` 0.0.81 and with `gateProfile()`, the owner's checkout closed in
  both. What a sandboxed run skips is in [troubleshooting](../troubleshooting.md#the-verification-gate-fails-under-load).
- The CLI must be a packed install, not a link into the checkout ([guide](../guide.md#moving-a-project-onto-the-server)).
  `/update` rebuilds a packed install from the registered checkout.

**19. New project from chat.** Depends: 5, 6, 9, 12. Size: src 145, tests 220.
- Both forms work with fakes; each refusal leaves no file behind; a repeated command continues after a failure.
- `minions setup` in a terminal creates the same kind of project (checkout layout and topic) when a group is bound.
- A live run from message to first answer in the topic is timed against the 5-minute measure.
- Built in `src/host/new-project.ts`. `<MINIONS_HOME>/service/new/<name>.json` marks an unfinished creation: with it the same
  command goes on, without it a folder or project that exists is refused. The topic takes the name of the command; the other
  commands in General know the project by its folder. A login that is missing on the host is not detected.

**20. Migrate minions.** Depends: 17, 18. Size: no code, about 20 lines of record here. The owner runs the command.
- No project in the registry lacks `layout: "checkout"` or `topicId`.
- One landed change reached the running CLI through `update` alone. The removals below start only after that.

**21. Remove `minions pull`.** Depends: 20. Size: src 130, tests 145.
- The command and its docs are gone; `untrackedInTheWay` lives in `team-base.ts`; publishing still works, with
  `moveMain()` as its only checkout step.
- A leftover project without the layout gets a refusal that names the last CLI version able to migrate it.
- Built: the refusal is at the publish step (`CLONE_LAYOUT_REFUSED` in `src/host/project.ts`, naming the commit
  `LAST_CLONE_COMMIT`, since every version is 0.1.0). Other commands still accept such a project, because `upgrade --server`
  needs its team started. `untrackedInTheWay` is in
  `src/runtime/team-base.ts`. `fastForwardBase` stays in `src/host/pull.ts` for `/update` of a linked checkout. Task-316.4
  removed the refusal again (see task 33).

**22. Remove the `--from-container` option.** Depends: 20. Size: src 45, tests 190.
- The option, its request payload, the sync step of `upgrade` and the docs are gone; an old stored request with the
  payload is expired, not applied.
- `update` still works; `scripts/e2e-host.sh` no longer uses the option.
- Built: `expireSyncRequests()` in `change-requests.ts` runs when the runtime lists its requests, the one read behind the
  publisher's poll, the update pass and `minions upgrade`. `add upgrade --sync` went with the payload it recorded.

**23. Remove the sync code behind it.** Depends: 22. Size: src 120, tests 190.
- `syncFromContainer`, its fast-forward helpers and their tests are gone; the CLI refresh half of `upgrade-source.ts`
  is unchanged.
- Built: as written. `fastForwardBase` and `untrackedInTheWay` stay; `/update` and the team base still use them.

**24. Remove `--server`: the switch.** Depends: 20. Size: src 80, tests 230.
- The option and the switch half of `migrate-server.ts` are gone.
- Built: the switch half is steps 5 to 7. Steps 1 to 4 had no caller until task 25 removed them. The guide's way back is
  gone too: it leads to a private clone, which only the version at `LAST_CLONE_COMMIT` can publish or move again.

**25. Remove `--server`: the rest.** Depends: 24. Size: src 110, tests 220.
- `migrate-server.ts` is gone.
- Built: as written, with its test file. Everything it imported has another caller.

**26. Remove the bundle import.** Depends: 19, 20. Size: src 145, tests 130.
- The clone's import code, `minions import` without `--state` and the setup import step are gone; `import --state`
  works.
- Built: nothing can seed a clone any more, so `minions setup` and `minions init` give every new project
  `layout: "checkout"`, also without a group or the hub (it then has no topic). A project of the old layout starts with
  the clone it has; when that is missing, the start is refused with `LAST_CLONE_COMMIT` (until task-316.4, see task 33).

**27. Remove the bundle export.** Depends: 21, 23, 25. Size: src 135, tests 110.
- `exportRepo` and `exportWorkspace` are gone, with no caller left; `export --state` works.
- Built: `minions workspace export` and the `minions/task-<id>` refs went with them. The last caller was `/update` of a
  linked checkout whose project has the old layout: it now builds without the agents' work, and its report says so with
  `LAST_CLONE_COMMIT` (until task-316.4).

**Tasks 28 to 32 were cancelled** (task-241 to task-245, 2026-12-25): autonomy.md Decision 33 keeps bots of their own, and a hub
key uses the same token store. Nothing of them was built; the entries stay as the record.

**28. Remove the bot step from setup and doctor.** Depends: 19, 20. Size: src 145, tests 170.
- `setup` asks for no token and `doctor` checks the server's bot, group and topic instead.

**29. Remove the bot guard.** Depends: 28. Size: src 95, tests 180.
- `bot-guard.ts` is gone except its running-coordinator check; `start` and `status` work without it.

**30. Remove `auth telegram` and stored tokens.** Depends: 28, 29. Size: src 150, tests 200.
- The command and the project token entries are gone; the next `upgrade` deletes stored project tokens, and the
  server's own token stays.

**31. Remove `channel set`.** Depends: 28. Size: src 150, tests 205.
- The `channel` command and its offer are gone.

**32. Remove channel resolution and pairing.** Depends: 30, 31. Size: src 100, tests 200.
- The channel resolution and `telegram access` are gone; the standalone Telegram plugin still passes its tests.

**33. Remove the `layout` switch and `upgrade --all`.** Depends: 14, 19, 27. Size: src about 30, tests 150 (measured: [Size](#size)).
- Every branch on an absent `layout` is gone. The `topicId` branches went later,
  with the bound group (autonomy.md Decision 35).
- Built in five parts: `upgrade --all` (task-316.1), the once-per-boot start pass (task-316.2), the integrator without a team
  base (task-316.3), the other host branches (task-316.4) and the runtime switches (task-316.5.1).
- Host side: `init` always writes `layout: "checkout"`. The field stays optional in `ProjectJsonSchema`,
  because status, doctor and uninstall read Docker projects, which have none. `CLONE_LAYOUT_REFUSED` and `LAST_CLONE_COMMIT`
  are gone: `addRepoWorktree()` refuses a leftover clone at the start, and the guide names the last version that can move it.
- The installed service has task 14 before `upgrade --all` goes, and one `update` onto the new CLI succeeds without a
  rollback. (The installed service has task 14; the live `update` is still open, the owner runs it.)
- The size table is updated with measured numbers.

Order: 1; then two lines, 2 to 6 and 7 to 14 (7 waits for 5); 15 and 16; **17 (mailmind, chess-bot)**; 18 and 19;
**20 (minions)**; 21 to 33. The sizes in the entries are the estimates from before the build;
the [size table](#size) has the measured removals.

## Points for the coordinator

None of these blocks filing the tasks; each has a default.

1. **S3 against S5** (a clean checked-out `main` is fast-forwarded). Default: S3. Worth one confirmation from the owner
   before task 3a lands, because it writes files in their checkout.
2. **The owner's projects directory** is pending. Default: `~/projects`.
3. **The sandbox for the minions project** must be on before it migrates. If task 18 finds that impossible, the owner
   has to choose between keeping minions on the old path, which also keeps tasks 21 to 33 from landing, and accepting
   the exposure.
4. **Agents gain read access to all committed history** of each repository. The owner confirms this per project at
   migration.
