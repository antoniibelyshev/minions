# Telegram thread model: forum topics instead of DM reply chains

Status: **design only (task-179), nothing built, awaiting the owner's poll.** The owner asked for the look of a
Telegram channel (thread 614, 2026-11-16): a top-level message from either side is a post, and the exchange about it
is that post's discussion. Read against `main` at `7765b656`. Bot API facts are from the reference as published on
2026-11-19 (Bot API 10.4, [changelog](https://core.telegram.org/bots/api-changelog)). No Bot API call was made for
this design. Points the reference leaves open are listed under [Unknowns](#unknowns) with the live check that settles
each one. Only the coordinator runs live checks, never a worker.

**Removed 2026-12 (owner request):** the owner digest described below is gone; every notification goes out at once
([autonomy.md](autonomy.md) Decision 24).

Related: [telegram-channel.md](telegram-channel.md) (the channel server, inbound and outbound formats, access and
pairing), [coordinator-sessions.md](coordinator-sessions.md) (sessions and the routing model),
[autonomy.md](autonomy.md) Decisions 5 to 7 (reply context, thread sessions, the gateway). It builds on the final shapes
of task-175 (multi-choice polls, message splitting), task-176 (inbound attachments), task-177 (outbound files) and
task-178 (HTML formatting).

## Summary (for Telegram)

- Today a thread is a **reply chain in the DM**. The owner has to reply to the right message, and the bot labels its
  messages with `ref: #<id>`. Telegram shows none of this structure.
- Since Bot API 9.3/9.4, a **private chat with a bot can have forum topics**. The bot can create and rename them, and
  every message carries `message_thread_id`. This is the owner's "forum topics" idea **without a group**. Nothing new
  to pair, the bot needs no admin rights, polls stay non-anonymous, and `access.json` does not change.
- **Recommendation: topics in the bot's DM.** One topic per conversation (`thread:<topic id>`), a topic per task only
  when the task has something to say to the owner, and two bot-made topics: **Digest** and **Notices**. The ref footer
  is retired (the topic is the label). Fallback if the live check fails: a private forum supergroup with only the
  owner and the bot. A channel with a discussion group is **not recommended**: channel polls are anonymous, the
  author of a channel post cannot be identified by user id, and it means two chats to pair.
- Four build tasks after task-175 to task-178. The first live check needs the topic mode switched on in @BotFather
  for a disposable bot.

## The problem

The owner's conversation is one Telegram DM. Threading works by reply chains:

- **Inbound.** The channel server forwards `reply_to_message_id` (packages/telegram-channel/src/channel/core.ts
  `toNotification`). The gateway (src/runtime/gateway.ts `routeInbound`) calls `resolveRoute`
  (src/runtime/router.ts), which tries these rules in order: (1) a reply to a message whose `tg_messages` row names a
  session; (2) `/s <key>`, a typed `#<ref>`, or one known task id; (3) an answer to an open question; (4) otherwise a
  new `thread:<message_id>` session. A poll vote finds its question through `questionOf`.
- **Outbound.** `deliverDue` sends every item as a reply to `threadReplyTarget(session)`, which is the newest
  `tg_messages` row of that session. The channel server also keeps its own bounded `MessageMap`
  (`<state dir>/channel-messages.json`, 500 entries) for reply quotes, poll lookup and the default `reply_to`
  (`lastInbound` per chat).
- **The ref footer rule** (tasks 58 and 66, generate.ts `threadingGuidance`): every coordinator message ends with
  `ref: #<id>`, and an owner message that carries a ref belongs to that thread. The server appends the footer from the
  `ref` argument (`withRefFooter`, config `refFooter`, default on). The gateway's own outbound path sends no ref.

This works, but it is fragile and invisible:

- A top-level message in the DM always starts a new thread. To continue a thread, the owner has to scroll to the
  right message and reply to it. A forgotten reply opens a stray `thread:<id>` session, which then has to find its
  owner through the sessions index and `coordinator handover`.
- One chat interleaves every thread, so related messages are scattered among all the others.
- Two message maps (`channel-messages.json` and `tg_messages`) and a footer convention exist only to rebuild a
  structure that Telegram can hold natively.

## Options

1. **Topics in a forum.**
   - 1a. **Topics in the bot's private chat** (Bot API 9.3, 2025-12-31, and 9.4, 2026-02-09). @BotFather switches
     topic mode on for the bot. Topics can be created by the bot (`createForumTopic`) and, when the bot allows it, by
     the user. This option is not in the brief. It was found while checking the reference and is the recommendation.
   - 1b. **A private forum supergroup** (`is_forum`) with only the owner and the bot. This is the variant the brief
     names.
2. **A private channel plus its linked discussion group.** Owner posts are channel posts. Each post is
   automatically forwarded into the group, and the comments on it form its thread.
3. **The current DM with reply chains** (the baseline).

## Comparison

| | 1a. Topics in the bot DM | 1b. Private forum supergroup | 2. Private channel + discussion group | 3. DM reply chains (today) |
| - | - | - | - | - |
| **Thread identity** | `message_thread_id` of the topic (the id of its `forum_topic_created` service message). It is on every message in the topic, and `is_topic_message` is true ([Message](https://core.telegram.org/bots/api#message)) | Same: `message_thread_id` plus `is_topic_message` | The channel post id. Its automatic forward in the group (`is_automatic_forward`, `sender_chat` = the channel) has its own group message id. A comment replies to that forward, so its `reply_to_message` is the forward, and its `message_thread_id` is (unknown U6) the forward's id. Thread = forward id, mapped to the post id through `forward_origin` ([MessageOriginChannel](https://core.telegram.org/bots/api#messageoriginchannel)) | The root of a reply chain: `reply_to_message_id` looked up in `tg_messages`, or a typed `#ref`. Nothing structural |
| **Who may post, owner identified by** | Only the owner (a private chat, `chat.id` = `from.id` ∈ `allowFrom`). Unchanged gate | Owner: `from.id` ∈ `allowFrom` and no `sender_chat`. An anonymous admin posts with `sender_chat` = the group and `from` = 1087968824 (GroupAnonymousBot), and the owner can also post as a channel they own ([sender_chat](https://core.telegram.org/bots/api#message)): both are dropped. Nobody else may be a member (checked) | Channel posts: `sender_chat` = the channel, and `from` "may be empty". **The author cannot be identified by user id**, only as "an admin of the private channel" (`author_signature` is a display name, not an id). Comments in the group: `from.id` ∈ `allowFrom` | `from.id` ∈ `allowFrom` in a private chat (built) |
| **Polls** | `sendPoll` with `is_anonymous: false` and `message_thread_id`. The vote arrives as [`poll_answer`](https://core.telegram.org/bots/api#pollanswer) with `user` (built path, plus the topic) | Non-anonymous poll in the topic. `poll_answer` carries `user`, or `voter_chat` when the owner votes as an anonymous admin, which is then dropped (owner must not "remain anonymous") | **Channel polls are anonymous** (a Telegram rule. The Bot API reference only says `is_anonymous` defaults to true: unknown U7). The bot gets no `poll_answer`, only [`poll`](https://core.telegram.org/bots/api#update) updates with vote counts and no voter. Workaround: post every poll as a comment in the discussion group (non-anonymous there), so the thread's question sits under the post, not in it | Non-anonymous `sendPoll` and `poll_answer` (built) |
| **Notifications on the owner's phone** | One private chat: every bot message notifies as today. Topics show unread counters. Muting single topics: unknown U4 | Group notification settings apply (on by default for a two-member group: U4). Topics can be muted one by one in Telegram's apps | Channel posts notify the subscriber. Comments in the discussion group notify like group messages, or only replies to the owner's own comments if the group is muted. The owner reads the bot's answers under a post, one tap deeper | Every bot message notifies |
| **Bot admin rights** | None. Topic mode is a @BotFather setting (`has_topics_enabled` in [getMe](https://core.telegram.org/bots/api#getme)). Optionally allow users to create topics (`allows_users_to_create_topics`) | Admin with `can_manage_topics` ([createForumTopic](https://core.telegram.org/bots/api#createforumtopic), [closeForumTopic](https://core.telegram.org/bots/api#closeforumtopic)). As an admin the bot gets every message, so [privacy mode](https://core.telegram.org/bots/features#privacy-mode) does not matter | Channel: admin with `can_post_messages` (and `can_edit_messages` for edits). Group: admin too. With privacy mode a non-admin bot sees only commands and replies to itself, and the owner's comment replies to the forward, not to the bot | None |
| **Chats to pair** | 0 new (the existing DM) | 1 new (the group), DM kept | 2 new (channel and group), DM kept | 1 (the DM, built) |
| **Failure modes** | Owner blocks the bot ([`my_chat_member`](https://core.telegram.org/bots/api#update)). Topic deleted by the owner (if allowed): send fails, so recreate it. Topic mode switched off in @BotFather: getMe shows it, fall back to reply chains. `closeForumTopic` does not exist for private chats ("forum supergroup" only), so a done topic is renamed, not closed | Bot removed or demoted (`my_chat_member`): nothing works, so warn in the DM. Topic closed by the owner: a non-admin cannot post, and an admin with `can_manage_topics` can (U5). Topic deleted: send fails, so recreate it. Topics switched off: `is_forum` false. A basic group turned into a supergroup gets a **new chat id** (`migrate_to_chat_id`), so pair after topics are on. Another member joins: drop everything until they leave | Bot removed from either chat. Group unlinked from the channel (`linked_chat_id` changes): comments stop. Forward not seen (bot not admin in the group): the post has no thread. Channel polls not attributable. Two ids per thread to keep in step | A forgotten reply opens a stray thread. A reply to an evicted message (500-entry map) loses its thread |

## Recommendation: topics in the bot DM (1a), forum supergroup (1b) as the fallback

The owner leans to forum topics. This design agrees, and argues for the **private-chat** variant:

1. **It is the structure the owner asked for, natively.** Each topic is a post, and its messages are the discussion.
   Telegram's apps list the topics with unread counters. A new topic (by the owner or the bot) is a new
   conversation. Writing inside a topic continues it, with no reply needed.
2. **No new trust surface.** The chat stays the owner's private chat with the bot. `access.json`, the pairing CLI, the
   gate's "private chat only" rule and the doctor's "no groups" check stay as they are. A group brings in member
   checks, anonymous admins, posting as a channel, admin rights and a chat id that changes on migration. A channel
   adds an author that cannot be identified and anonymous polls.
3. **Everything built keeps working.** Non-anonymous polls with `poll_answer` (Decision 5), quotes and reply
   metadata (`reply_to_message` is "for replies in the same chat and message thread"), task-176 downloads, task-177
   files (`sendPhoto`/`sendDocument` take `message_thread_id`), task-178 HTML, and task-175 splitting. Each send only
   gains one parameter.
4. **Smallest change.** No new chat kind, no second chat to keep in step, and the DM fallback is the same chat with
   the old reply-chain routing.

Against 1a: the feature is recent (Bot API 9.3/9.4), so client support on every device the owner uses is unknown
(U1). It has no close or reopen for private topics, and the "general" area of a private chat with topics is not
described (U2). If the live check finds that 1a does not work on the owner's devices, **1b** is the fallback. It has
the same topic model with `can_manage_topics`, plus the access additions in [Fallback 1b](#fallback-1b-private-forum-supergroup).
The routing and outbound design below does not change. **Option 2 is not recommended** for the reasons in the table:
anonymous polls break Decision 5's attributable answers, channel posts break owner identification by user id, and one
thread has two ids in two chats.

### Bot API calls and update types of the chosen model

| Call or update | Use | Reference |
| - | - | - |
| `getMe` → `has_topics_enabled`, `allows_users_to_create_topics` | Probe and doctor: topics mode is on for the bot. At gateway start: pick topics or reply chains | [getMe](https://core.telegram.org/bots/api#getme), [User](https://core.telegram.org/bots/api#user) |
| `createForumTopic(chat_id, name ≤ 128, icon_color?)` → `ForumTopic.message_thread_id` | A topic for an owner message written outside any topic, for a task's first owner-facing item, and for Digest and Notices | [createForumTopic](https://core.telegram.org/bots/api#createforumtopic), [ForumTopic](https://core.telegram.org/bots/api#forumtopic) |
| `editForumTopic(chat_id, message_thread_id, name?)` | `coordinator topic` renames the topic. A finished task's topic gets the `✓ ` prefix | [editForumTopic](https://core.telegram.org/bots/api#editforumtopic) |
| `closeForumTopic` / `reopenForumTopic` | **Not used in 1a** (forum supergroups only). In 1b: close a task topic at `done`/`cancelled`, reopen it on a new owner message | [closeForumTopic](https://core.telegram.org/bots/api#closeforumtopic), [reopenForumTopic](https://core.telegram.org/bots/api#reopenforumtopic) |
| `sendMessage`, `sendPoll`, `sendPhoto`, `sendDocument`, `sendChatAction` with `message_thread_id` | Every outbound send goes into the session's topic. A `reply_parameters.message_id` must be in the same topic ("always false" `allow_sending_without_reply` across topics) | [sendMessage](https://core.telegram.org/bots/api#sendmessage), [sendPoll](https://core.telegram.org/bots/api#sendpoll), [sendChatAction](https://core.telegram.org/bots/api#sendchataction), [ReplyParameters](https://core.telegram.org/bots/api#replyparameters) |
| `stopPoll` | Unchanged (by chat and message id) | [stopPoll](https://core.telegram.org/bots/api#stoppoll) |
| Update `message` with `message_thread_id`, `is_topic_message`, `forum_topic_created` (`name`, `is_name_implicit`), `forum_topic_edited` | Inbound routing by topic. A user-created topic's name comes from its service message | [Message](https://core.telegram.org/bots/api#message), [ForumTopicCreated](https://core.telegram.org/bots/api#forumtopiccreated) |
| Update `edited_message`, `poll_answer` | Unchanged | [Update](https://core.telegram.org/bots/api#update) |
| Update `my_chat_member` | **New in `allowed_updates`:** the owner blocked or unblocked the bot (1a), or the bot was removed or demoted (1b). Logged, shown in `minions status`, and in 1b a DM notice | [Update](https://core.telegram.org/bots/api#update), [ChatMemberUpdated](https://core.telegram.org/bots/api#chatmemberupdated) |

`allowed_updates` becomes `["message", "edited_message", "poll_answer", "my_chat_member"]`
([getUpdates](https://core.telegram.org/bots/api#getupdates): a list replaces the previous setting, and an empty
list means "everything except chat_member and reactions", so the list stays explicit). 1b adds nothing: an admin bot
gets every group message. Option 2 would need `channel_post`, `edited_channel_post` and `poll` as well.

## Design (1a)

### Sessions and topics

- **A topic is a thread.** The session key is `thread:<message_thread_id>`. It fits `parseSessionKey` today
  (`thread:[1-9]\d{0,15}`) and lives in the same id space as the old `thread:<message_id>` keys. Old reply-chain
  roots are older message ids, so a new topic never reuses an old key (U3 confirms the id space).
- **New table `tg_topics`** (runtime DB migration): `chat_id TEXT, thread_id INTEGER, session TEXT, name TEXT,
  kind TEXT ('thread'|'task'|'digest'|'notices'), created_by TEXT ('owner'|'bot'), state TEXT ('open'|'done'|'gone'),
  created_at, updated_at`, unique `(chat_id, thread_id)`, index on `session`. A session may own several topics (after
  a handover). Outbound goes to the topic with its newest owner message, else the newest topic.
- **How the owner starts a new request.**
  - **A new topic** (owner-created, when `allows_users_to_create_topics`): the first message in it has a
    `message_thread_id` that `tg_topics` does not know. The gateway records the topic with the name from
    `forum_topic_created` (or "New topic" when it never saw the service message) and routes the message to
    `thread:<thread_id>`. The thread session's first-turn duty stays: read the sessions index, then hand over or set
    its topic. Its `coordinator topic` now also renames the Telegram topic, but only when `is_name_implicit` was set
    or the bot created the topic. The owner's own names are kept.
  - **A message outside any topic** (no `message_thread_id`, or the general area if there is one, U2): rules 1 to 3 of
    `resolveRoute` apply as today (a reply into an old reply chain, `/s`, `#ref`, a named task, an open question's
    number). If one matches, the message goes to that session, and the bot's answer goes into that session's topic,
    created if needed. If none matches (rule 4), the gateway creates a topic, named from the first 40 characters of
    the message, maps it to `thread:<new thread_id>`, and routes the message there. The bot's first message in the
    new topic quotes the owner's message as an external reply (`reply_parameters` with the owner's message id, a
    cross-topic reply: U2). A silent one-line pointer goes where the owner wrote: "→ <topic name>
    https://t.me/<bot>/<thread_id>" (`disable_notification`, the private-topic link format of Bot API 10.4).
- **Routing inside a topic is by topic first.** The new rule 0 says: a known `message_thread_id` routes to its
  `tg_topics.session`. Inside a topic, a named task id or a typed `#ref` does **not** move the message to another
  session. The topic owns it, and the coordinator can still `coordinator handover`. A bare number or `Q<n>` inside a
  topic answers only that session's open questions. A `reply_to_message` whose id equals the topic's
  `message_thread_id` (an implicit reply to the topic root, U3) does not count as a reply. A reply to a message of
  another session inside the same topic still routes by topic.
- **Task sessions get a topic lazily, not when the session opens.** Under the autopilot (Decision 10) most tasks
  never talk to the owner, and a topic per task would bury the owner's own conversations. The rules:
  - When an outbox item of `task:<id>` is due and the session has no topic, the item goes to the topic of the thread
    that created the task, when known. That is Decision 6's "the task's decisions are posted into the thread that
    created the task". It needs a `created_by_session` mark on the task: `backlog create` records `MINIONS_SESSION`
    in its event. Otherwise the gateway creates a topic named `<task id> <title>` (cut to 128 characters).
  - When the task reaches `done` or `cancelled`, its bot-created topic is renamed with a `✓ ` prefix (1a) or closed
    with `closeForumTopic` (1b). It is never deleted: the history stays readable. A later owner message in it reopens
    the session as today, and reopens the topic in 1b.
  - Thread sessions keep their idle close (`threadIdleMinutes`). Their topics stay as they are, and a later message in
    the topic reopens the session (built behaviour, now by topic).
- **Where the digest and unthreaded notifications go.** The bot creates two system topics on first use and records
  them as `kind = digest | notices`:
  - **Digest**: the digest text and its polls (polls reply to the digest message, as today, now inside the topic).
    `Q<n>` answers work in the Digest topic and outside topics. In the Digest topic, a bare number answers the latest
    digest's question.
  - **Notices**: items whose session is null or `general`, `/sessions` and `/budget` answers given outside a topic,
    and gateway warnings. Inside a topic, `/sessions` and `/budget` answer in that topic.
  - Pairing replies and `/start` `/help` `/status` answer where they were asked.
- **What replaces the ref footer: nothing in the text.** The topic name is the label. In topics mode the gateway
  turns `refFooter` off. A typed `#<ref>` outside a topic still routes through rule 2 for old messages. The single
  coordinator's `reply` tool gains a `thread` argument (the topic id) instead of `ref`. Its prompt drops the "end every
  message with `ref: #<id>`" rule in topics mode.

### Inbound changes

- **Channel core** (`toNotification`, `pollAnswerNotification`): new meta `thread_id` (from `message_thread_id` when
  `is_topic_message`) and `topic_name` (from `forum_topic_created` when it is in the same update). A
  `forum_topic_created`, `forum_topic_edited` or `forum_topic_closed` service message from the owner becomes a
  `topic_event` notification (no content for the session, used by the gateway only). A poll answer gets the poll's
  recorded `thread_id`.
- **Gate:** unchanged for 1a (private chat, owner sender). A message with `sender_chat` set is dropped in every mode.
- **Gateway** (`routeInbound`): rule 0 above, then today's rules for messages outside topics. Rule 4 creates the topic
  before `sendToSession`. `sendToSession` records the owner message in `tg_messages` with its `thread_id`.
- **Router** (`resolveRoute`): `RouteInput` gains `threadId`. A new `RouteRule` `'topic'` is added. `threadReplyTarget`
  becomes per topic: the newest `tg_messages` row of the session **in its current topic**. A reply target in another
  topic would fail to send ("always False" for replies in another forum topic).

### Outbound changes

- `GatewaySender.send` / `sendPoll` (and task-177's file sends) take `threadId`. `deliverDue` resolves the item's topic
  (`tg_topics` by session, the lazy rules above, Digest for the digest, Notices for the rest) before the send.
  task-175's chunks all go into the same topic, and each chunk replies to the previous one as designed.
- `ChannelServer.send` / `sendPoll` pass `message_thread_id`. Their default `reply_to` (`lastInbound`) is keyed by
  chat **and topic**. A default reply target from another topic is the main failure to avoid.
- Topic creation, renaming and the `✓ ` mark are gateway steps (no model call). They are done before the item's send
  in the same round. A failed `createForumTopic` fails the item like any send (retry backoff), and the topic is not
  recorded.
- A send that fails because the topic is gone (deleted by the owner; the error text is unknown U5) marks the topic
  `gone`, and the next round creates a new one for the session.

### Message map and `tg_messages`

- `tg_messages` gains `chat_id TEXT` and `thread_id INTEGER` (migration; old rows keep nulls, which means "the DM
  without a topic"). `recordSent` and `sendToSession` fill them. Rule 1 (a reply to a known message) is unchanged.
- The channel server's `MessageMap` entries (`SentMessage`) gain `threadId?`. `lastInbound` becomes keyed by
  `chatId:threadId`. The `version: 1` file still loads: entries without a thread are "no topic". This design keeps
  the two maps. Folding `channel-messages.json` into `tg_messages` would be a separate clean-up, not needed for
  topics.

### Access model and pairing

- **1a: no change to `access.json` or `minions telegram access`.** Exactly one allowlisted chat, the owner's DM, as
  today. Comments and topic messages are gated by the owner's user id because the chat is private. The doctor gets a
  `telegram.topics` item: getMe's `has_topics_enabled` (warn when topics mode is configured but off) and
  `allows_users_to_create_topics` (info: when false, the owner starts new requests outside topics and the bot makes
  the topic). Turning topics on is a step for the bot's owner in @BotFather (a host step, never done by an agent).
- **1b only:** see [Fallback 1b](#fallback-1b-private-forum-supergroup).

### Migration for an already-paired DM owner

- Config `communication.telegram.threads: replies | topics | auto`. The default stays `replies` until the phase 4
  live check passes, then becomes `auto`. `auto` means topics when getMe says `has_topics_enabled`, else replies.
  Restart-required, like every Telegram setting.
- The switch needs no re-pairing. The DM keeps its history. Old open `thread:<message_id>` sessions keep their keys.
  The first outbound item of such a session in topics mode creates its topic (named from `coordinator topic`, or the
  first owner message) and records it. Then the owner continues there. A reply to an old message outside topics still
  routes by rule 1.
- **The DM keeps working as the fallback.** It is the same chat. If topics mode goes off (BotFather toggle, U1
  failure), `auto` falls back to reply chains with the ref footer, and `tg_topics` rows stay for a later switch back.
  Rollback is `threads: replies`.

### Prompt and template changes

- `THREAD_SESSION_NOTE` (src/runtime/router-prompt.ts): "You are the Telegram topic «name». Every owner message in it
  comes to you; your answers go into it." The first-turn duty stays (sessions index, then handover or
  `coordinator topic`), and the note adds that `coordinator topic` renames the Telegram topic. The `(in reply to: ...)`
  header now appears only for explicit replies.
- The general-session note: its answers go to the Notices topic.
- generate.ts `threadingGuidance` / `telegramGuidance` (single coordinator with the `reply` tool): in topics mode, no
  `ref: #<id>` footer, pass `thread` (the inbound `thread_id` meta) instead of `ref`. The bare-number rule becomes
  "a bare number answers this topic's open poll".
- templates/plugin/skills/task/SKILL.md: owner messages for the task arrive from its topic («task id title») or from
  the thread that created it, and a done task's topic is marked by the runtime (the session does nothing).
- Prompts never tell a session to create, rename or delete topics through the Bot API. That is the gateway's job,
  and the token stays there.

## Fallback 1b: private forum supergroup

Only if the live check rules out 1a. The routing, outbound and table design above apply unchanged, with these
additions:

- **Access:** `access.json` gains `forum: { chatId: "-100…", pairedAt }` (minions-owned; not the plugin's `groups`
  key, which stays "always ignored"). `evaluateAccess` accepts exactly one forum chat. The gate delivers a group
  message only when `chat.id` = `forum.chatId`, the chat is a forum, `from.id` ∈ `allowFrom` and `sender_chat` is
  absent. Everything else in groups is dropped. The DM stays allowlisted and keeps working.
- **Pairing:** the owner creates the group, enables topics **before** adding the bot (so the chat id is final), adds
  the bot as admin with `can_manage_topics`, and sends `/pair` in it. The bot, which sees every message as an admin,
  answers with a 6-character code. `minions telegram access pair-chat <code>` on the host (TTY-only, typed
  confirmation, like `pair`) checks `getChat` (`is_forum`, `type: supergroup`), `getChatMemberCount` = 2 and
  `getChatMember(bot)` rights, then writes `forum`. Who else may be in the chat: **nobody**. A member count above 2
  at start, or a member join seen in a service message, drops everything from the group and warns in the DM until
  fixed.
- **Failure handling:** `my_chat_member` (bot removed or demoted) and `migrate_to_chat_id` warn in the DM. Outbound
  then falls back to the DM with a one-line notice until the owner pairs again.

## Phased build tasks (proposed, not created; after the owner's poll and task-175 to task-178)

1. **Channel: topic plumbing.** Criteria: `BotApi.createForumTopic`, `editForumTopic`, `closeForumTopic`/`reopenForumTopic`
   (1b only) and getMe's topic fields; `message_thread_id` passed on `sendMessage`, `sendPoll`, `sendChatAction` and
   task-177's file sends; inbound meta `thread_id`/`topic_name` and `topic_event`; `MessageMap` entries and
   `lastInbound` keyed by topic (v1 file still loads); `my_chat_member` added to `allowed_updates` and logged; fake Bot
   API tests (send into a topic, default reply target never from another topic, service messages); typecheck and unit
   tests pass. Depends: task-175, task-176, task-177, task-178.
2. **Runtime: topic routing and lifecycle.** Criteria: `tg_topics` table and the `tg_messages` `chat_id`/`thread_id`
   migration; config `communication.telegram.threads` (`replies` default); `resolveRoute` rule 0 (topic) and the
   in-topic narrowing of rules 2 and 3; rule 4 creates a topic with the pointer line; `deliverDue` sends into the
   session's topic (lazy task topics via `created_by_session`, Digest and Notices topics); `✓ ` mark at
   `done`/`cancelled`; `coordinator topic` renames bot-made or implicitly named topics; a `gone` topic is recreated;
   ref footer off in topics mode; tests with the fake sender for each rule; typecheck and unit tests pass. Depends: 1.
3. **Prompts, doctor and docs.** Criteria: `THREAD_SESSION_NOTE`, the general note, `threadingGuidance` and the task
   skill updated as in [Prompt and template changes](#prompt-and-template-changes); doctor `telegram.topics` and the
   probe item; docs/design/telegram-channel.md and autonomy.md Decision 6 updated to the built shape; prompt snapshot
   tests updated; typecheck and unit tests pass. Depends: 2.
4. **Live check and default (coordinator-run).** Criteria: on a disposable bot with topics mode on, U1 to U5 settled
   and recorded in this doc; a round trip (a new topic from the owner, a message outside topics, a poll in a topic, a
   task topic with its `✓` mark, the digest topic) on the owner's devices; then the default becomes `auto`, or, if 1a
   fails, a follow-up task for [Fallback 1b](#fallback-1b-private-forum-supergroup) is filed. Depends: 3.

The first live check (U1, U2) can run before task 1 to decide 1a against 1b early. It needs only a disposable bot
with topics mode switched on in @BotFather.

## Unknowns

| # | Unknown | Why it matters | Live check (disposable bot, coordinator-run) |
| - | - | - | - |
| U1 | Do the owner's Telegram apps (phone and desktop) show topics in a private bot chat, and can the owner create a topic there when `allows_users_to_create_topics` is on? | 1a against 1b | Enable topics mode in @BotFather; `createForumTopic` in the DM; open the chat on each device; try creating a topic by hand |
| U2 | Does a private chat with topics have a general area (messages without `message_thread_id`)? What does an old message from before the switch look like? Does a cross-topic `reply_parameters` (quote of a general-area message from inside a topic) work? | The "message outside any topic" path and the pointer line | Send from the owner outside any topic and record the update; `sendMessage` into a new topic replying to that message id; check the old history after the switch |
| U3 | Are topic ids in the chat's message id space (`message_thread_id` = the service message's `message_id`)? Do plain messages in a topic carry `reply_to_message` = the topic root (the supergroup behaviour)? | Session keys never collide; implicit replies are ignored correctly | Record raw updates for a plain message and an explicit reply in a topic |
| U4 | Notifications: per-topic mute in a private chat; default notification state of a two-member forum supergroup | The Notices and Digest topics may be muted by the owner | Mute one topic on the phone; send to it and to another topic |
| U5 | Error texts and codes when sending to a deleted topic, and (1b) to a closed topic as a non-admin and as an admin with `can_manage_topics` | The `gone` detection and closed task topics | Delete a topic by hand, then `sendMessage` to it; in 1b close a topic and send with and without the right |
| U6 | (Option 2, only if reconsidered) Do comments in a discussion group carry `message_thread_id` = the automatic forward's id, and how soon does the forward of a bot channel post arrive? | Thread identity for option 2 | Post in the channel; comment; record both updates |
| U7 | (Option 2) Does `sendPoll` with `is_anonymous: false` to a channel fail? The reference only says the default is true; Telegram's apps make channel polls anonymous | Polls in option 2 | `sendPoll` with `is_anonymous: false` to a test channel; record the error |
