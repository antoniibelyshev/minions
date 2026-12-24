# Process findings

One file per weekly review: how the work went in each project on this device, and what to try next. The coordinator
writes it from the task outcome records, and a `small` docs task lands it. Design:
[autonomy.md, Decision 29](../../design/autonomy.md#decision-29-metrics-driven-process-experiments-owner-2026-12-23).

- **File name:** `NNNN-YYYY-MM-DD.md`, the next free number and the date of the review, for example
  `0001-2027-01-04.md`.
- **No owner message for a finding.** The owner reads findings on request. Only a finding that needs a decision, or an
  experiment that lands a process change, sends one Telegram message.
- **No secrets:** leave out tokens, private paths and message text from other projects.

## Template

Repeat the project section for each project on this device. Write `n/a` for a number that is not available.

```markdown
# Finding NNNN: YYYY-MM-DD

Period: <last review> to <this review>

## <project>

| Measure | This week | Last week |
| - | - | - |
| Landed tasks | | |
| Median tokens | | |
| Median wall time | | |
| Repair rate | | |
| Holds | | |
| Integration retries | | |
| Regressions | | |

**What changed since last week:** <process changes, experiments started or ended, and what the numbers did>

**Worth measuring next:** <the open question, and the number that would answer it>

**Hypotheses** (1-3):

1. <change> will <effect>. Threshold: <measure and value, over about 10 landed tasks>.
```
