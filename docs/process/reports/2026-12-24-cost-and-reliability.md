# Cost and reliability report: 2026-12-24

**Status: recorded.** The coordinator ran the command on 2026-12-24 at 21:21 UTC against this project's runtime DB
(a build of this branch at b7c5842f). The output is below, verbatim; the same figures are in
[2026-12-24-cost-and-reliability.json](2026-12-24-cost-and-reliability.json). The "Phase 9 result" paragraph in
[coordinator-sessions.md](../../design/coordinator-sessions.md) points here.

## Command

Run by the coordinator with a build that has the option:

```bash
minions work spend --report          # markdown, for "Output" below
minions work spend --report --json   # the same figures
```

It only reads. Without `--since` it covers every task the runtime has started. Run it in each project for that project's
full report; the other projects on the device appear here only with their 30-day fleet figures.

## Definitions

| Term | Meaning |
| - | - |
| Started task | A task with at least one lease; the date range selects tasks by their first lease |
| Outcome | The backlog status now (`done` and `delivered` are landed), else the task's outcome record |
| Worker tokens | The latest usage figure of each lease, summed over the task's leases |
| Task's own sessions | Coordinator sessions with the key `task:<id>` |
| Shared sessions | All other coordinator sessions (coordinator, thread, general, interactive), divided by the tasks that landed in the same time; a share, never added to a task's own numbers |
| Approved by the first review | The first reviewer lease that gave a verdict approved; a review stopped before its verdict does not count |
| Repair cycles | The task's count in `repairs` |
| Interventions | Dispatcher holds plus owner questions, as the outcome records count them; the coordinator answers most holds |
| Regression | A landed task that a later task names as `regressionOf` |
| p90 | The nearest-rank 90th percentile |

Every USD figure is an estimate at API prices. The project runs on a subscription, so it is not a bill.

## Before and after the redesign

- **Before:** landed before 2026-11-14 09:50 UTC, when thread sessions, the gateway and the autopilot (Decisions 6, 7
  and 10) reached main (2827998b).
- **After:** started from 2026-11-16 23:13 UTC, when task-152.1 (5eb83842) made headless sessions the only way.
- **Excluded:** tasks between the two dates, unfinished tasks, and all that is not engineer plus reviewer work: other
  stages, design tasks, QA sweeps, jobs and periodic-verification fixes.
- **Minimum:** 10 tasks on each side. Below it the report says that the records do not support a comparison and gives
  only the current numbers.
- **Not controlled for:** models, spend caps, package sizes, and verification before review.

## Limits

- Outcome records exist only since 2026-11-15. For older tasks the outcome is the backlog status, and the attempts and
  repairs come from the leases and `repairs`. The report counts these tasks.
- Worker totals come in two kinds: one from the dispatcher, with the cache reads of every API call, and one from the
  task notification of a worker the coordinator launched, without them. They have separate rows and do not compare.
- Worker totals have no input, output and cache split. Their USD figure prices every token at the input rate, and most
  are cache reads at a tenth of it, so it is far too high.
- A model without a known price gets no USD figure. The coordinator runs on `claude-fable-5-1`, which has no price in
  `usdPerMTok`, so every coordinator USD figure after mid-November is n/a.
- The report covers the tasks with a lease in the runtime DB: 139 started tasks, the first on 2026-10-29. The backlog
  counts 333 done and 78 cancelled tasks; the rest finished before the runtime DB kept lease records (or never had a
  worker lease: design-only, cancelled before a start) and are outside this report.
- The other projects on this device had no fleet figures at the time of the run (`otherProjects: null`), so the report
  is for this project only.

## Output

Command: `minions work spend --report` (no range), run 2026-12-24 21:21 UTC.

## minions: cost and reliability

Tasks first started 2026-10-29T18:36Z to 2026-12-24T21:21Z (UTC): 139 started, 136 landed. Every USD figure is an estimate at API prices, not a bill.

### Cost per landed task (2026-10-29T18:36Z to 2026-12-24T21:21Z)

|  | n | median | mean | p90 |
| - | - | - | - | - |
| Workers, dispatcher total | 116 | 2.2M | 3.6M | 7.7M |
| Workers, dispatcher total, USD (estimate at API prices) | 116 | $11.10 | $17.76 | $38.52 |
| Workers, task-notification total | 20 | 244k | 302k | 616k |
| Workers, task-notification total, USD (estimate at API prices) | 20 | $1.22 | $1.51 | $3.08 |
| Coordinator, the task's own sessions | 113 | 236k | 385k | 817k |
| Coordinator, the task's own sessions, USD (estimate at API prices) | 4 | $0.14 | $0.17 | $0.33 |

- Shared coordinator sessions, per landed task (a share, not in the table): 465k (n=136, 2026-10-29T18:38Z to 2026-12-24T21:21Z), USD n/a (n=136) (estimate at API prices). By role: coordinator 23.4M, thread 18.3M, general 20.9M, interactive 619k.
- A dispatcher total counts every API call with its cache reads; a task-notification total does not. Never compare the two.
- Worker tokens have no input, output and cache split, so their USD figure prices each token at the input rate. Most are cache reads (a tenth of that rate), so it is far too high.
- Landed tasks not in the worker rows: 0 with both kinds of total, 0 without one. 4 in the rows have a lease without a figure (understated).
- No known price, so no USD figure: claude-fable-5-1.

### Success (2026-10-29T18:36Z to 2026-12-24T21:21Z)

| Measure | Value |
| - | - |
| Landed, of started tasks | 98% (136 of n=139) |
| Cancelled | 1% (1 of n=139) |
| Blocked | 0% (0 of n=139) |
| Still open | 1% (2 of n=139) |
| Approved by the first review with a verdict | 81% (108 of n=134) |
| Landed without a repair cycle | 60% (81 of n=136) |
| Repair cycles per landed task | mean 0.66, p90 2 (n=136) |
| Interventions per started task | mean 1.26, p90 3 (n=139): 159 dispatcher holds (the coordinator answers most), 16 owner questions |
| Landed tasks with a linked regression | 0% (0 of n=136) |

2 of n=139 have no outcome record; their outcome is the backlog status.

### Before and after the coordinator redesign

Before: landed before 2026-11-14T09:50:22.000Z. After: started from 2026-11-16T23:13:59.000Z. Only finished engineer-plus-reviewer tasks; left out: 25 of another kind, 24 between the dates.

**The records do not support a fair before/after comparison**, so only the current numbers follow:

- worker tokens: no kind of figure (dispatcher total, task-notification total) covers enough tasks on both sides, and the two kinds do not compare

| Median per landed task | After |
| - | - |
| Workers, dispatcher total | 2.6M (n=74) |
| Workers, dispatcher total, USD (estimate at API prices) | $13.04 (n=74) |
| Coordinator, the task's own sessions | 241k (n=74) |
| Coordinator, the task's own sessions, USD (estimate at API prices) | n/a (n=0) |
| Shared coordinator sessions (share, all landed tasks) | 339k (n=88, 2026-11-16T23:13Z to 2026-12-24T21:21Z) |
| Shared coordinator sessions, USD (estimate at API prices) | n/a (n=88) |
| Approved by the first review with a verdict | 76% (56 of n=74) |
| Landed without a repair cycle | 57% (42 of n=74) |

After covers 2026-11-16T23:13Z to 2026-12-24T21:21Z. Not controlled for: models, spend caps, package sizes, and verification before review.

## What the numbers say

- **Reliability is high and measured.** Of 139 started tasks, 98% landed, 1% were cancelled, none stayed blocked;
  81% were approved by the first review that reached a verdict (n=134) and 60% of the landed tasks needed no repair
  cycle (n=136; mean 0.66 repair cycles per landed task, p90 2). The owner was asked 16 questions over 139 tasks; the
  other 159 interventions were dispatcher holds, most of them answered by the coordinator.
- **Cost per landed task, workers:** median 2.2M tokens (n=116, dispatcher totals with cache reads). The USD column
  ($11.10 median) prices every token at the input rate, which is far too high, so it is not an estimate to quote.
- **Cost per landed task, coordinator:** median 236k tokens in the task's own sessions (mean 385k, n=113) plus a
  465k share of the shared sessions (a mean, n=136). Mean to mean: about 0.79M per landed task over the whole range
  (n=136; the 23 landed tasks without a measured session of their own count as 0), about 0.74M (396k + 339k) since
  the redesign. The share is a mean, so it is only added to the mean, never to the median.
- **Before/after the redesign:** the records do not support a fair worker-side comparison. Before 2026-11-14 the
  worker totals are task-notification totals (no cache reads, n=13); after they are dispatcher totals (n=74). The
  coordinator side can be compared on tokens only, mean per landed task: 1.17M before (all of it a share of shared
  sessions; there were no task sessions; n=20 landed, 2026-10-29 to 2026-11-14) against about 0.74M after (339k
  share, n=88, plus the 396k mean of the task's own sessions, n=74): about 37% lower. The design doc's "Measured
  baseline" (8.6M coordinator tokens per delivered task, n=18, 27 to 28 October, from `minions work spend --json`)
  predates the DB range and includes one blocked session that held two thirds of that spend, so it is a looser
  comparison: about 91% lower.
- **The public "about 40% less USD per delivered task" cannot be confirmed from the records**: the coordinator model
  has no price and the worker totals have no component split. The README should quote tokens and reliability rates,
  not USD.

## Proposed README paragraph

The owner's wording; this is a proposal with the measured figures.

> Measured on this repository, where minions builds itself: of 139 tasks started between 29 October and 24 December
> 2026, 98% landed (finished as done or delivered). The first review that reached a verdict approved 81% of the
> reviewed tasks (n=134), and 60% of the landed tasks needed no repair cycle (n=136, mean 0.66 cycles). A landed task
> cost a median of 2.2M worker tokens (n=116, cache reads included) and a mean of about 0.74M coordinator tokens since
> the headless-session redesign of mid-November 2026 (n=74 to 88), down about 37% from a mean of 1.17M before it
> (n=20). USD figures are not quoted: the project runs on a subscription and the records do not carry a reliable price
> split. The definitions and limits are in `docs/process/reports/2026-12-24-cost-and-reliability.md`;
> `minions work spend --report` prints the current figures.
