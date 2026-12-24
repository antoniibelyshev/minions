# Cost and reliability report: 2026-12-24

**Status: draft without numbers.** The figures come from the runtime DB, which only the coordinator may read. It runs
the command below; its output, the README proposal and the "Phase 9 result" paragraph in
[coordinator-sessions.md](../../design/coordinator-sessions.md) follow from that. Do not quote this file before then.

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
- A model without a known price gets no USD figure.

## Output

Not recorded yet.

## Proposed README paragraph

Not written yet: it needs the output.
