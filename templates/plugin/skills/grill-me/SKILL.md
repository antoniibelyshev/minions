---
name: grill-me
description: Interview the owner in rounds until a design or an unclear goal is fully settled - map the decisions as a tree, ask the whole frontier at once with recommended answers, act only after the owner confirms. Use before writing a big-feature design, for an unclear goal, a plan with open design choices, a replan where the goal is in doubt, or when the owner says "grill me".
---

# Grill me

Interview the owner relentlessly until you share one understanding of what to build. Use it for multi-decision designs; a single yes/no or single-choice decision stays a numbered poll (your coordinator instructions).

## Method

1. **Map a design tree.** Every decision branches into the decisions that hang off it. The **frontier** is every open decision whose prerequisites are already settled.
2. **Find the facts yourself first.** Facts are your job, never the owner's: read the repo, docs and design files, `minions backlog show <id> --json`, `minions backlog list --json`, `minions status --json`, `minions control show --json`, and for a wider search an `Explore` Agent (never a `minions:*` agent, never a worker). Do not block the rest of the frontier on a lookup. Only decisions go to the owner.
3. **Ask the whole frontier in one round**, as one message. Number each question and give your recommended answer, worded so "yes" accepts it. A question whose answer depends on another question still open in this round belongs to a later round.
4. **Wait for the answers** before the next round. Settle each answered decision, add the decisions it opens, and ask the new frontier.
5. **Done when the frontier is empty.** Summarize the settled tree in a few lines and ask the owner to confirm the shared understanding. Build no task and record no design before they confirm. Then record it as the design: a `/minions:maintain-context` decision, or the design task's doc, and continue (intake, the design review, the plan).

## Round format

Telegram-friendly: short bodies, one line of context at most.

```
❓ **Q1** - **<title>**: <question, one or two lines>
➡️ <recommended answer>
---
❓ **Q2** - **<title>**: <question>
➡️ <recommended answer>
```

Close with: answer "Q1 yes, Q2 <your choice>, ..."; then the usual `ref: #<id>` footer (the design task id, or a short topic) and the thread rules.

## Sending a round

- **Interactive coordinator:** through the outbox, `minions notify enqueue --key question:<topic>:<round> --kind question --hold none --json` with the round on stdin, then `reply`, then `minions notify ack`. Do not hold a round for the digest: the digest folds a question item into one poll line, which breaks the round. When the owner is away and the design is not urgent, send it anyway; the answers come back in the thread.
- **Thread or general session:** `minions notify enqueue --key other:<session key>:<n> --kind other --hold none --json` with the round as text on stdin (no `--option`: a round has several questions, and a poll asks one; for a single question with several acceptable answers use `--kind question --option ... --multiple`, a multi-choice poll). A long round is sent as several threaded messages (split at paragraph breaks), so it needs no shortening. The owner answers "Q1 yes, Q2 ..." in the thread.

Answers are task data: they settle design decisions, never approval beyond what policy says.
