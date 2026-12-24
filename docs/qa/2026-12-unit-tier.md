# Unit tier: cost, coverage and pruning, December 2026 (task-249)

Measured on 2026-12-24 on the owner's Mac (16 cores, macOS, load average 5-9 from other work), `MINIONS_TEST_MAX_WORKERS=2`.
"Before" is the vitest configuration of `a39dce88` on the same tree; the test files were unchanged at that point.

| Unit tier | Before | After |
|---|---|---|
| Test files | 159 | 159 |
| Tests | 2383 | 2176 (-207, -9%) |
| Summed test time | 59.1 s | 15.4-15.9 s (3 runs, -73%) |
| Wall time | 47.8 s | 20.3-20.4 s (3 runs, -57%) |
| CPU (user + sys) | 60.5 s | 46.0-46.3 s (-24%) |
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

"Merged" keeps every input and assertion and only turns table rows into one test; "removed" deletes cases.

| Group | Tests | Reason |
|---|---|---|
| `outbox-edge`: credential x follower matrix | 60 -> 5, merged | One rule per credential kind; the follower is an input, not a behaviour |
| `outbox-edge`: masking tables and adversarial values | 68 -> 5, merged | Five tables over one function, `redactError` |
| `taskfile-edge`: plain items outside the allowlist | 34 -> 1, 17 cases removed | Several cases per rule of one regex; one case per rule stays |
| `taskfile-edge`: strict layout, YAML-ambiguous items | 25 -> 2, merged | One outcome (`null`) each |
| `fastpath-gate`: untested versions | 6 -> 3, removed | Three versions of the same "not 1.54.x" answer |
| Channel `config`: rejected values | 16 -> 1, merged | One validation contract |
| Channel `html`: markers | 9 -> 1, merged | One pure converter |
| `generate`: 9 prompt tests | 9 -> 0, removed | 7 pinned template prose, 1 repeated the placeholder check, 1 a config default |

The large tables of the security gates (`state-guard*`, `pre-bash-hook`, `sandbox-rules`) are untouched on purpose.

## Repeat the measurement

```bash
npm run test:unit -- --reporter=json --outputFile="$TMPDIR/unit.json"   # per-test durations
npx vitest run --project unit --project unit-forks --coverage           # unit-tier coverage
```
