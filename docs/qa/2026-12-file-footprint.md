# File footprint: baseline and target, December 2026 (task-323)

The minions home on the owner's Mac holds about 335,000 files, and Spotlight and the device-management agent use much
CPU. That their load comes from our file changes is likely, not proven. This is the state before any change of task-323,
at `4dc1e562c`, and the target the changes are judged against.

Sources:

- **Owner**: measured by the owner on the host, rounded, taken from the description of task-323. Not rechecked: a
  sandboxed worker cannot read these folders.
- **Sandbox**: measured for this record in a worker sandbox on the same Mac (Apple M4 Max, 16 cores, macOS 15.8.3,
  Node 25.6.1, npm 11.9.0, load average 8-10, other work running). Files are `find -type f`, bytes are `du -sh`.
- **Derived**: calculated from the numbers in this record.

## Files and bytes per place

"-" means the source gives no number.

| Place | Files | Bytes | Source and date |
|---|---|---|---|
| The whole minions home | 335,000 | 35 GB | Owner, 2026-12-26 |
| chess-bot, gate home of `verify` | 68,000 | 1.4 GB, 1.3 GB of it `.rustup` | Owner, 2026-12-26 |
| chess-bot, gate home of `integration` | 68,000 | 1.4 GB, 1.3 GB of it `.rustup` | Owner, 2026-12-26 |
| Rust HTML manual (`toolchains/*/share/doc`) in these two together | 124,000 | - | Owner, 2026-12-26 |
| mailmind, gate homes of `verify` and `integration` | 7,200 each | - | Owner, 2026-12-26 |
| Retired workspace of chess-bot | 44,600 | 26 GB | Owner, 2026-12-26 |
| Retired workspace of minions | 32,800 | 1 GB | Owner, 2026-12-26 |
| Retired workspace of flat-scout | 2,100 | - | Owner, 2026-12-26 |
| Folder of an unregistered project (`85a44761`) | 10,900 | 1 GB | Owner, 2026-12-26 |
| One minions task worktree after `npm ci` | 3,655 | 115 MB | Sandbox, 2026-12-26 |
| `node_modules` in that worktree | 3,114 | 104 MB | Sandbox, 2026-12-26 |
| The owner's stable Rust toolchain (1.99.1, in `~/.rustup`, not in the minions home) | 66,151 | 1.3 GB | Sandbox, 2026-12-26 |
| The manual (`share/doc`) in that toolchain | 66,010 | 920 MB | Sandbox, 2026-12-26 |

A gate home is `host/state/run/{verify,integration}/home` in the project folder; a retired workspace is
`host/retired-workspace`. Without its manual the toolchain is 141 files (derived).

## Files created per task and per gate run

| Event | Files created | Source and date |
|---|---|---|
| Task worktree of minions, with `npm ci` | 3,655: 3,114 in `node_modules`, 541 others | Sandbox, 2026-12-26 |
| Gate run that installs Rust, the toolchain alone | about 66,000 | Derived, 2026-12-26: size of the toolchain above |
| The same gate run, everything in its home | about 68,000 | Derived, 2026-12-26: the owner's count of a chess-bot gate home, which starts empty |

These are the files left at the end. Temporary files that `npm ci`, rustup or the tests create and delete again are not
counted. Every file is also deleted later, which is one more file event.

## Wall time of a worktree setup

Three runs in the sandbox on 2026-12-26 with a warm npm cache, in a local clone because the sandbox does not let a worker
add a worktree to the owner's repository. `npm ci` includes the build that the `prepare` script runs. The commands are
under [Repeat the measurement](#repeat-the-measurement).

| Step | Run 1 | Run 2 | Run 3 | Median |
|---|---|---|---|---|
| `git worktree add` | 0.15 s | 0.15 s | 0.12 s | 0.15 s |
| `npm ci` | 3.14 s | 1.58 s | 1.85 s | 1.85 s |
| Both | 3.29 s | 1.72 s | 1.96 s | 1.96 s |

For comparison, an APFS clone of `node_modules` (`cp -Rc`) took 0.67 s (one run). It saves time and bytes, not files: it
creates the same 3,114.

## Why Rust is installed again and again

1. `runVerification` (`src/runtime/integrator.ts`) deletes and recreates `home`, `minions-home` and `tmp`
   (`GATE_RUN_DIRS` in `src/runtime/gate-sandbox.ts`) before every run.
2. `verifyEnv` sets `HOME` to that empty `home` and passes neither `RUSTUP_HOME` nor `CARGO_HOME`, so rustup looks for its
   toolchains in `$HOME/.rustup` and finds none.
3. When a gate command calls `cargo` in a project that names its toolchain (`rust-toolchain.toml`), rustup installs that
   toolchain into the fresh `HOME`. The next run deletes it and starts over.

Steps 1 and 2 are read from the code. The first attempt at task-323 saw step 3 start in the sandbox: with an empty `HOME`
and a `rust-toolchain.toml`, `cargo --version` begins an install. The owner saw one chess-bot toolchain that was installed
again on 2026-12-24. How often it happens per day was not measured.

## Download caches in a gate home

Added by task-323.5. **What fills mailmind's gate homes is still not known**: a worker sandbox cannot list them. Instead,
each tool ran in the sandbox on 2026-12-26 with an empty `HOME`, on a small project. npm ran without install scripts.

| Tool, project | Files in `HOME` | What they are |
|---|---|---|
| npm 11.9.0, `npm ci` of minions (76 packages) | about 180 | `.npm/_cacache`: 90 content and 90 index files; 1 log |
| uv 0.10.3, `uv sync` of `pytest` | 517 | `.cache/uv`: 488 in `archive-v0` (unpacked wheels), 29 others |
| cargo 1.99.1, `cargo fetch` of `serde`, `itoa` (8 crates) | 337 | `.cargo/registry`: 316 in `src` (unpacked crates), 8 `.crate` files, 9 of the index; 4 others |
| pip | not measured | pip could not check TLS certificates in the sandbox |

npm keeps two files per package, uv and cargo every file of every package. Gate runs also delete `.venv` each time and keep
`node_modules`, so a Python project fills its cache on every run, a Node project only when its lockfile changes. 7,200
files therefore look more like uv than npm. That is a guess until the listing below is run.

| Cache | Shared? | Why |
|---|---|---|
| npm `_cacache`, for a setup command `npm ci` | **Yes**, read-only, filled by minions | npm checks each tarball against the lockfile on every read: a changed one was refused as corrupt. It trusts the index, so gate commands must not write the cache. With a complete read-only cache `npm ci` passed. With one package missing it failed, with an empty one it had not ended after 10 minutes, so an incomplete cache is never used |
| npm for `npx`, `npm install`, jobs, other registries, git packages | No | They need cache entries that no lockfile lists, or that minions cannot fetch without the candidate's settings; `npx` runs what is in `_npx` unchecked |
| uv | No | It trusts what it unpacked: a changed `archive-v0` file was installed although `uv.lock` has the hashes, so no gate command may write it. And it does not start on a read-only cache (`Failed to initialize cache`) |
| cargo registry | No | It trusts what is there: a changed file in `src` and a changed `.crate` were both compiled in spite of the checksums in `Cargo.lock`. cargo also writes its locks and index there |
| pip | No | Not tested. By design it checks hashes only with `--require-hashes`, and it installs wheels it built earlier from its cache |

Files in a gate home after a run in which setup ran:

| Project | Before | After | Source |
|---|---|---|---|
| minions, `npm ci` | about 180 | 0 | Sandbox, 2026-12-26; the cache was made read-only with file permissions, not with the gate profile |
| mailmind | 7,200 | **owner, to collect** | Before: owner, 2026-12-26 |

The shared cache holds the same two files per package, but once per project: 152 files for minions. If mailmind's files are
uv's, its number does not change. To collect it, let two gate runs finish after the upgrade, then run in a normal terminal:

```bash
M="${MINIONS_HOME:-$HOME/Library/Application Support/Minions}"
for h in "$M"/projects/*/host/state/run/verify/home "$M"/projects/*/host/state/run/integration/home; do
  [ -d "$h" ] || continue
  echo "$h: $(find "$h" -type f | wc -l)"
  (cd "$h" && find . -type f | cut -d/ -f2-4 | sort | uniq -c | sort -rn | head -10)
done
```

Run it before the upgrade as well: the old homes still show what the 7,200 files are.

## Target

Set on 2026-12-26, before any change of task-323 landed. A change that misses its number is recorded as a miss; the number
stays.

| Measure | Baseline | Target |
|---|---|---|
| Files a gate run creates in its home, Rust project | about 68,000 | below 100, none of them from a toolchain |
| Files created per minions task worktree | 3,655 | below 600 |
| Files in the minions home, leftovers removed | 335,000 | below 245,000 |
| Files in the minions home, leftovers removed and the gate-home target met | 335,000 | below 115,000 |
| Worktree setup, both steps, median of 3 | 1.96 s | at most 1.96 s |

- **Gate home**: the toolchain is about 66,000 of the 68,000 files. Nobody has listed the other 2,000 or so, so the shared
  toolchain (task-323.3) alone may not get below 100. cargo's registry is a likely part of them, and it cannot be shared
  safely ([Download caches](#download-caches-in-a-gate-home)), so this target may be missed.
- **Task worktree**: the 541 files outside `node_modules` stay. Only a `node_modules` that is not copied per worktree gets
  below 600; task-323.4 compares the options.
- **Minions home**: the leftovers are the three retired workspaces and the unregistered project, 90,400 files, which leaves
  244,600. The two chess-bot gate homes are another 136,000, which leaves 108,600. This assumes that the owner's 335,000
  includes all of them. Deleting a leftover is the owner's decision: it can hold the only copy of ignored files.
- **CPU** has no target yet, because its baseline is still to be collected (next section).

## Repeat the measurement

### Only on the host: owner, to collect

A worker sandbox can read neither the process list nor these folders, so the owner runs this part in a normal terminal.
Its commands were not run for this record.

| Number | Teams running | Teams idle |
|---|---|---|
| `mds_stores` CPU | owner, to collect | owner, to collect |
| `fseventsd` CPU | owner, to collect | owner, to collect |
| `minions doctor` footprint section | owner, to collect | not needed |

CPU, ten samples about a minute apart, once per column:

```bash
for n in 1 2 3 4 5 6 7 8 9 10; do
  date
  ps -c -o pid,%cpu,time,etime,comm -p "$(pgrep -d, -x mds_stores),$(pgrep -d, -x fseventsd)"
  sleep 60
done
```

`%cpu` covers at most the last minute. The growth of `TIME` between the first and the last sample, divided by the time
between them, is the better number. Record the date and what else ran.

- **Running**: workers or gate runs are active the whole time (`minions status` before and after).
- **Idle**: run `minions pause --drain` in each project, wait until `minions status` shows no running work, then wait ten
  more minutes for Spotlight to finish. Afterwards run `minions resume --starts` in each project that was not paused before.

Footprint, once task-323.1 has added the section to doctor:

```bash
minions doctor
```

Until then, the total and the largest places by hand:

```bash
M="${MINIONS_HOME:-$HOME/Library/Application Support/Minions}"
find "$M" -type f | wc -l; du -sh "$M"
find "$M/projects" -type d \( -path '*/host/state/run/verify/home' -o -path '*/host/state/run/integration/home' \
  -o -path '*/host/retired-workspace' \) -prune -print | while IFS= read -r d; do
  echo "$d"; find "$d" -type f | wc -l; du -sh "$d"
done
```

### Anywhere: worktree setup and toolchain

Worktree setup, from the root of a minions checkout, three times (a cold npm cache makes the first run slower):

```bash
D="$(mktemp -d "${TMPDIR:-/tmp}/footprint.XXXXXX")"
git clone -q --no-checkout . "$D/repo"
time git -C "$D/repo" worktree add -q --detach "$D/wt" HEAD
time npm --prefix "$D/wt" ci
find "$D/wt" -type f | wc -l; find "$D/wt/node_modules" -type f | wc -l; du -sh "$D/wt" "$D/wt/node_modules"
time cp -Rc "$D/wt/node_modules" "$D/clone"
rm -rf "$D"
```

The Rust toolchain:

```bash
T="$HOME/.rustup/toolchains/stable-aarch64-apple-darwin"
find "$T" -type f | wc -l; find "$T/share/doc" -type f | wc -l; du -sh "$T" "$T/share/doc"
```
