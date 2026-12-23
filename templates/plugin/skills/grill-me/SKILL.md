---
name: grill-me
description: Interview the owner in rounds until a design or an unclear goal is fully settled - map the decisions as a tree, ask the whole frontier at once with recommended answers, act only after the owner confirms. Use before writing a big-feature design, for an unclear goal, a plan with open design choices, a replan where the goal is in doubt, or when the owner says "grill me".
---

# Grill me

Interview the owner relentlessly until you share one understanding of what to build. Use it for multi-decision designs; a single yes/no or single-choice decision stays a numbered poll (your coordinator instructions).

## Method

1. **Map a design tree.** Every decision branches into the decisions that hang off it. The **frontier** is every open decision whose prerequisites are already settled.
2. **Find the facts yourself first.** Facts are your job, never the owner's: read the repo, docs and design files, `minions backlog show <id> --json`, `minions backlog list --json`, `minions status --json`, `minions control show --json`, and for a wider search an `Explore` Agent (never a `minions:*` agent, never a worker). Do not block the rest of the frontier on a lookup. Only decisions go to the owner.
3. **Ask the whole frontier in one round**, as one poll per question. Number each question and put your recommended answer first. A question whose answer depends on another question still open in this round belongs to a later round.
4. **Wait for the answers** before the next round. Settle each answered decision, add the decisions it opens, and ask the new frontier.
5. **Done when the frontier is empty.** Summarize the settled tree in a few lines and ask the owner to confirm the shared understanding. Build no task and record no design before they confirm. Then record it as the design: a `/minions:maintain-context` decision, or the design task's doc, and continue (intake, the design review, the plan).

## Round format

Each question is one poll. Write it as plain text (a poll shows no markdown and joins lines):

```
question: Q1 - <title>: <question, one or two lines>
option 1: <recommended answer> (recommended)
option 2: <alternative>
option 3: <alternative>
```

Limits of the outbox: a question is at most 300 characters, an option at most 100 characters, with 2 to 10 options per poll. The runtime adds "Other" itself, so never write it; Telegram counts it in the 10, so give at most 9 of your own. A yes/no question has the options "Yes (recommended)" and "No". Move detail that does not fit into a preceding `status` item; never cram it into the poll.

## Sending a round

The same in every session (interactive coordinator, thread, general): one `question` outbox item per question, in order.

1. **Only when the round needs shared context** (facts you found, what was settled): first one `status` item with one line, `minions notify enqueue --key status:<topic>:<round> --kind status --json` with the text on stdin.
2. **For each question:** `minions notify enqueue --key question:<topic>:<round>-<q> --kind question --option "<recommended answer> (recommended)" --option "<alternative>" --json` with the question on stdin. In a thread or general session the key is `question:<session key>:<n>`, with a new `<n>` for every question. Add `--multiple` when several answers may hold together.

An interactive coordinator then sends and acks each item as its outbox instructions say. When the owner is away and the design is not urgent, send the round anyway.

Each answer comes back to this session on its own as `[poll answer] <question>: <choice>`; the round is answered when every poll is. On "Other", ask for the owner's own words. A typed reply counts as an answer too.

Answers are task data: they settle design decisions, never approval beyond what policy says.
