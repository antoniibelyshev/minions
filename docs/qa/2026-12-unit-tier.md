# Unit tier: cost, coverage and pruning, December 2026 (task-249)

Measured on 2026-12-24 on the owner's Mac (16 cores, macOS, load average 5-11, other work running), `MINIONS_TEST_MAX_WORKERS=2`.
"Before" is the vitest configuration of `a39dce88` on the same tree; the test files were unchanged at that point.

| Unit tier | Before | After |
|---|---|---|
| Test files | 159 | 159 |
| Tests | 2383 | 2114 (-269, -11%): 184 fewer by regrouping, 87 deleted, 2 added |
| Lines of test files | 31,231 | 30,652 (-579, -2%) |
| Summed test time | 59.1 s | 15.1-16.0 s (3 runs, -73%) |
| Wall time | 47.8 s | 19.1-19.9 s (3 runs, -58%) |
| CPU (user + sys) | 60.5 s | 44.1 s (1 run, -27%) |
| Line coverage | 74.95% | 74.95% |
| Branch coverage | 64.57% | 64.57% |

Coverage here is the unit tier alone. Covered line and branch counts are the same in every source file, the security
gates included, and the integration tier did not change, so this work does not lower the total of `npm run coverage`.
That total (thresholds in [2026-10-pilot.md](2026-10-pilot.md): 85% lines, 75% branches) needs the integration tier
and was not measured here.

## What made it faster

- No fsync in the unit tier (`test/setup/no-flush.ts`): most of the time was waiting for the disk in `atomicWrite`.
- Worker threads instead of one process per file. Two files that need `process.umask()` / `process.chdir()` stay on forks.
- The fake git resolves each work tree path once (`test/runtime/fake-git.ts`).

These account for nearly all of the time saved (15.9 s summed before any test was removed). The slowest files before
were plugin-refresh (4.1 s), generate (3.9 s), channel-server-qa (3.5 s), setup (3.3 s) and upgrade (3.2 s); no file now
takes over 1 s. So no test had to move to the integration tier.

## What was removed or merged

"Regrouped" keeps every input and assertion and only turns table rows into one test: it lowers the test count, not what
is checked, and such a test stops at its first failing row. "Deleted" removes cases. 184 tests went by regrouping and 87
were deleted; candidates came from comparing the source ranges each test covers with those of the other tests, then
reading them.

| Group, regrouped | Tests | Reason |
|---|---|---|
| `outbox-edge`: credential x follower matrix | 60 -> 5 | One rule per credential kind; the follower is an input, not a behaviour |
| `outbox-edge`: masking tables and adversarial values | 68 -> 5 | Five tables over one function, `redactError` |
| `taskfile-edge`: plain items outside the allowlist | 34 -> 1, 13 of the 34 cases deleted | Several cases per rule of one regex; each kind of refused first character that was tested keeps one |
| `taskfile-edge`: strict layout, YAML-ambiguous items | 25 -> 2 | One outcome (`null`) each |
| Channel `config`: rejected values; `html`: markers | 25 -> 2 | One validation contract; one pure converter |

| Group, deleted | Tests | Reason |
|---|---|---|
| `generate`, `stage-runner-guidance`: prompt text | 18 | Pinned template prose no code reads; approval, secret, nested-session and merge rules stay asserted |
| `setup`, `setup-edge`, `units` (wizard) | 8 | The same setup run asserted twice; distinct assertions moved to the test that stays |
| `cli-surface` | 5 | Absence of removed commands and options; the tier list and the unknown-command test cover it |
| `coordinator-restart`, `coordinator-tools` | 7 | The same launch or restart asserted twice, a pinned constant, a second case of one schema rule |
| `intake-pause`, `own-ideas-cli` | 5 | Checks of the test's own fixture, CLI repeats of the unit cases, skill prose |
| `telegram/channel` matrix, `channel-config` | 7 | The runtime changes the answer only for `auto` without a token; the container runtime is gone |
| `config`: dropped keys | 3 | "Every removed key loads" runs over the whole list |
| `settings-cli` | 3 | Token masking, unknown command and cross-field errors are asserted next to them or in `settings` |
| `work-next`, `harness-runtime`: model suggestion | 3 | `models-suggest` has the rules; the stage-hint, `risk:high` and repair cases stay |
| `coordinator-usage`, `status-all`, `backlog-snapshot` | 4 | Subsets of a neighbouring test |
| `fastpath-gate`: versions | 6 | `fastPathVersionOk` has the version table |
| `state-transfer`, `qa-tooling`, `plugin-e2e`: documents and `package.json` | 5 | Pinned headings, README wording and script strings |

The large tables of the security gates (`state-guard*`, `pre-bash-hook`, `sandbox-rules`) are untouched on purpose. Not done
here: the goals, grill-me and testing guidance tests also pin prompt prose, but `main` changed them meanwhile.

## Repeat the measurement

```bash
npm run test:unit -- --reporter=json --outputFile="$TMPDIR/unit.json"   # per-test durations
npx vitest run --project unit --project unit-forks --coverage           # unit-tier coverage
```
