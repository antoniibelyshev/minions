# Security gaps on the host runtime (design)

Status: **built: packages 1-3** (task-204 read fences and the isolation test, task-205 value masking, task-206 prompt
rule, short-secret warning, `isolation` in `status`/`doctor`, docs); the owner chose option 1 on 2026-11-28. Package 4
(broker) was not chosen. Measured in package 1: Seatbelt refuses a rename inside a read-denied dir, so the write-only
results dir of B1 did not hold and each lease submits into its own results subdir (the fallback of open question 2).
User-facing summary: [guide.md "Security model"](../guide.md#security-model). Goal "Close the known security gaps"
(owner approved the design on 2026-11-27). Pointer: [autonomy.md Decision 23](autonomy.md#decision-23-security-gaps-on-the-host-runtime-design).
Scope: the macOS host runtime only ([host-only-runtime.md](host-only-runtime.md)); Docker is gone, and so is
everything that assumed a uid boundary inside a container.

**Measure (from the goal):** a test shows that one worker cannot read another worker's env or the secrets dir, and
that secret values are masked in results.

## Facts from the code (main at 9c74a5a1, Claude Code 2.1.311)

Who holds which secret, and when:

| Secret | On disk | In whose process env | When |
| - | - | - | - |
| Owner secrets `<NAME>` | `<project>/secrets/env/<NAME>`, dir 0700, file 0600 (`owner-secrets.ts`) | The worker's `claude` of a granted role, and from there its Bash children and unsandboxed hooks (`dispatch-launch.ts:154-157`: `cfg.env`, then `secretEnv`, then `workerEnv`) | From launch to lease end |
| Claude login token (login method) | `<project>/secrets/<headless token file>` | Every worker's `claude` and every headless coordinator session (`credentialEnv`, `headless.ts:95`) as `CLAUDE_CODE_OAUTH_TOKEN` | Process lifetime |
| Claude API key (key methods) | `<project>/secrets/anthropic-api-key` | Nobody: `apiKeyHelper` (`cat <file>`) runs unsandboxed when Claude Code needs it | On demand |
| Telegram bot token | `<project>/secrets/telegram-bot-token` | The channel server / gateway only | Process lifetime |

- **Readers of the values:** the dispatcher (unsandboxed, `secretEnv` at each launch), the host CLI, the
  apiKeyHelper. Coordinator sessions never hold owner secrets (`sessions.ts` `SESSION_ENV_ALLOW`).
- **Claude Code scrubs its own credential from Bash.** Measured in this worker: `CLAUDE_CODE_OAUTH_TOKEN` is absent
  from the Bash env but present in the parent `claude` process env. Owner secrets are not scrubbed (they are meant for
  the worker's commands).
- **Per-lease files under the state dir:** the worker's `CLAUDE_CONFIG_DIR` `<state>/run/dispatch/config/<lease>/`
  (settings and Claude Code's session transcripts, which hold every tool output the worker saw), the worker log
  `<state>/run/dispatch/<lease>.log`, the scratch dir `<state>/cache/tmp/leases/<lease>`, the submission
  `<results>/<lease>.json`; session config dirs under `<state>/run/sessions/<key>/config`. `hostSettings` puts the
  whole state dir in `allowRead` and `allowWrite` for every agent, so a worker's sandboxed Bash can read a sibling's
  transcript and log today.
- **What the sandbox denies (when on).** `hostSettings` (`coordinator.ts:200`): `denyRead` of the data root, the
  credential store, `secrets/env` and the three token files; `allowUnixSockets: []`; network to npm (plus owner
  domains). The Seatbelt profile Claude Code 2.1.311 generates (strings in the binary) starts with `(deny default)`,
  allows `process-info*` and `signal` only `(target same-sandbox)`, and allows `sysctl-read` by name list
  (`kern.proc.pid.*`, `kern.proc.all`, no `kern.procargs2`). So `ps eww <pid>` of a process outside the sandbox
  (another worker's `claude`) should show no env. **Not yet measured**: this is what package 1's test proves.
- **This project today runs without the sandbox.** This lease's worker was started with `--permission-mode
  bypassPermissions` and no `sandbox` block in `--settings` (`coordinator.sandbox: false` in `config.local.json`,
  allowed by the "fully autonomous" decision, host-runtime.md "Auto permission mode on the host"). Measured from its
  Bash: a write to `$HOME` and a listing of `~/Library/Keychains` succeeded, and `ps eww $PPID` returned the parent
  `claude`'s env including `CLAUDE_CODE_OAUTH_TOKEN` (value not printed). With the sandbox off, the only fence is the
  PreToolUse hook guard, which matches path text and is bypassed by any indirection. **No sandbox-based option can
  meet the measure while the sandbox is off.**
- **Masking today:** `redact` (`core/output.ts`, token-shaped patterns) on CLI output; `scrubCredentials`
  (`core/redact.ts`, patterns plus `key=value`) on handoffs, observations and backlog writes; exact-value masking only
  for process-harness results (`runner/run.ts` `redactSecrets`) and the state backup's refusal. Claude workers'
  results are stored as submitted (`handoff.ts` `submitResult`) and recorded into the DB without value masking; the
  worker log tail (`summarizeWorkerLog`) is not masked either.

## A. Env isolation

**A1. Keep secrets in the worker env; the sandbox keeps siblings out.** The grant is "this role may use the value",
so the worker's own env holding it is intended. What must hold is that no *other* worker can read it.
- Closes: `ps eww` / `sysctl` reads of a sibling's `claude` from sandboxed Bash (same-sandbox rule), for owner
  secrets and the login token alike.
- Does not close: anything with the sandbox off; the owner's `sshHosts` / `unsandboxedCommands` exceptions (they run
  unsandboxed and can read every same-uid env); unsandboxed hooks (minions code, not agent code).
- Owner-visible: none if the sandbox is on; `status`/`doctor` gain an `isolation` line that is red when it is off.
- Files: `doctor.ts`, `status` view; ~40 non-test lines. Risk: Claude Code changes its profile; the test pins it.

**A2. Per-lease broker.** An unsandboxed process (in the dispatcher) holds the values; the worker gets a per-lease
token and a unix socket (opened in `allowUnixSockets` for that path only) and calls `minions secret use <NAME> --op
<op>`; the broker runs only allowlisted operations (`git fetch` with a credential helper, an HTTP request to a host
named in the grant) and returns the output, masked.
- Closes: owner secrets leave the worker env entirely, so even the granted worker cannot print them.
- Does not close: the login token (Claude Code needs it in its own env); any operation not on the allowlist (`npm
  publish`, a test suite reading `API_KEY`) stops working; sandbox off (any same-uid process can talk to the socket
  and steal the token file).
- Owner-visible: `secrets set --use git:<host>|http:<host>`; a granted role loses free use of the value.
- Files: new `runtime/secret-broker.ts`, dispatcher wiring, CLI, settings; ~400-500 lines. Risk: the allowlist is an
  API surface; HTTPS injection without TLS interception means the broker makes the request itself.

**A3. Credential helper reading a file only the broker can open.** Under one uid "only the broker" is the sandbox
`denyRead` again, and the helper runs inside the sandboxed `git`, so it cannot read that file. It collapses into A2
(helper asks the broker) or A4 (file owned by another user). Not a separate option.

**A4. Per-worker macOS users** (`minions-w1..wN`). Setup needs admin: `sysadminctl -addUser` per slot, a hidden
group, ACLs on the workspace and state, a sudoers rule letting the owner's dispatcher run `sudo -u minions-wN` without
a password, a Claude login per user or a token passed in, toolchains under the owner's `~` made readable.
- Closes: env and files across workers by the kernel's uid check, even with the sandbox off.
- Does not close: the coordinator and the dispatcher stay one uid; workers still share the workspace through ACLs.
- Owner-visible: an admin password at setup, users in System Settings, slower launches, uninstall steps.
- Files: setup, dispatcher, permissions, doctor, uninstall; 600+ lines. Too heavy for a single-owner Mac.

## B. Secrets dir and other workers' dirs

**B1. Sandbox deny rules by path, per lease.** Already: `secrets/env` and the token files are in `denyRead`. Add to
each worker's launch settings (`buildWorkerCommand` already builds them per lease): `denyRead` of
`<state>/run/dispatch/config`, `<state>/run/dispatch/*.log` (as the dir `run/dispatch` minus the plugin dir, which
only the unsandboxed `claude` reads), `<state>/run/sessions`, `<results>` and `<state>/cache/tmp/leases`, with
`allowRead`/`allowWrite` re-opening the lease's own scratch dir. The sandboxed `minions work submit|brief` must still
write `<results>/<lease>.json` and the DB: `allowWrite` of the results dir with `denyRead` of it (a writer that cannot
read siblings).
- Closes: sibling transcripts, logs, submissions and scratch; the secrets dir (already).
- Does not close: sandbox off; the shared workspace (other leases' worktrees: code, not secrets).
- Owner-visible: none. Files: `dispatch-launch.ts`, `coordinator.ts`; ~60-90 lines. Risk: Seatbelt write-only
  paths and re-open order must be verified (package 1 test).

**B2. 0700 dirs under a different user:** needs A4. **B3. Not materializing secrets on disk:** the dispatcher must
re-read values across restarts, and the Keychain is reachable from the sandbox over `mach-lookup` (host-runtime.md),
so moving them there is weaker than a `denyRead`ed 0600 file. Not recommended.

## C. Masking in results

- **Known values.** A helper `knownSecretValues(paths)` (from `state-backup.ts` `secretValues`) reads every owner
  secret, the API key, the bot token and the login token, in unsandboxed code only. `maskValues(text, values)` (moved
  from `runner/run.ts` `redactSecrets` into `core/redact.ts`) masks each value of 8+ bytes and its forms: JSON-escaped,
  base64 (standard and URL), percent-encoded, then applies `scrubCredentials`.
- **Where, before storage:** (1) `work submit` runs in the worker's sandboxed Bash, which cannot read the secrets dir
  but holds its granted values in its env: it masks the env values of the names in the value-free manifest (readable,
  `runtime/secrets.json`) before writing the submission. (2) The dispatcher re-masks the submission with all known
  values before `recordSubmitted`, so the DB never holds one, and adds a finding `runtime: masked N secret value(s)`.
  (3) The dispatcher masks `stderrTail` and the log tail in `WorkerExit`. (4) The gateway masks outbound Telegram text
  by value. Notes, handoffs and backlog writes come from the coordinator, which holds no values: the pattern scrub
  stays there, and the values only reach the coordinator through (2) and (3), already masked.
- **Unmaskable:** values a worker derives (split, reversed, hashed, encrypted, a token minted with the secret), values
  under 8 bytes (`secrets set` warns), secrets read from elsewhere with the sandbox off, values committed to the repo
  (a publish-time scan is a follow-up, not in this goal).
- **The brief:** the worker prompt (`workerPrompt`, plugin base rules) gains one rule: "Never print, echo or log a
  secret value or an environment dump (`env`, `printenv`, `set`, `ps e`); name secrets, never quote them." Masking
  stays the backstop, not the rule.
- Files: `core/redact.ts`, `handoff.ts`, `dispatcher.ts`, `dispatch-launch.ts`, `gateway.ts`, `runner/run.ts`,
  `secrets.ts`, prompt; ~200-250 lines.

## D. Test plan for the measure

- **Isolation (unit tier, macOS only, skipped elsewhere or without `sandbox-exec`).** The real profile comes from
  Claude Code's sandbox library (`@anthropic-ai/sandbox-runtime`, its `srt` CLI), pinned as a dev dependency to the
  version the tested Claude Code bundles; the test never starts `claude`. It writes the worker settings that
  `buildWorkerCommand` produces for lease A (temp state, secrets and results dirs), starts a fake sibling worker B
  (`node -e` sleeping, env `FAKE_SECRET=<canary>`), and runs under `srt` for A: `ps eww <B>`, `cat secrets/env/X`,
  `cat <B's config dir>/canary`, `cat <B's submission>`. Each must fail or omit the canary; controls: A reads its own
  scratch file and writes its submission. Budget under 2 s; over that it moves to the integration tier.
- **Masking (unit tier, fakes):** a planted value in a result's summary, a finding and a check detail, plain, JSON-escaped,
  base64 and percent-encoded, never reaches the submission file, the DB row, `stderrTail` or the outbox; the masked
  count finding appears; a 6-byte value is not masked and `secrets set` warns; patterns still apply.
- **Status line (unit):** `isolation` is red with `coordinator.sandbox false` or `unsandboxedCommands`/`sshHosts` set.
- **Integration tier / coordinator-run:** a real `claude -p` worker with the sandbox on runs the same probes (needs a
  live Claude Code, so the coordinator runs it at a controlled moment, never a worker); re-run on each Claude Code
  upgrade to catch profile drift.

## Recommendation

The smallest set that meets the measure: **A1 + B1 + C + D**, and the measure holds **only with the sandbox on**.
A2 (broker) is the next step if the owner wants granted workers unable to print their own secrets; A4 is not
recommended. Because this project runs with `coordinator.sandbox false`, the owner must either turn the sandbox on
(and keep `unsandboxedCommands` narrow) or accept that isolation is documented as off; masking (C) helps either way.

## Open questions (answer first)

1. *Can the login token leave the `claude` env?* No, assume not: Claude Code reads it from its env; the sandbox's
   same-sandbox rule protects it. Package 1 checks whether 2.1.x accepts a file-descriptor variant.
2. *Does a narrower `allowRead` re-open a `denyRead` dir, and does Seatbelt allow write-only results?* Yes per the
   Claude Code docs for reads; write-only is unverified, and package 1's test decides (fallback: a per-lease results subdir).
3. *Add a dev dependency for the real profile?* Yes, pinned and dev-only; a hand-written profile would prove nothing.
4. *Mask or refuse a result holding a value?* Mask and add a finding; refusing would cost a correction for a leak the
   runtime already contained.
5. *Should sandbox-off refuse granted secrets?* No: the owner chose fully autonomous; `status` and `doctor` show red.

## Owner poll

1. **(Recommended)** Sandbox-backed isolation plus value masking (packages 1-3); turn the sandbox on for the guarantee,
   or keep it off with `isolation: off` shown in `status`.
2. Option 1 plus a secret broker (package 4): granted secrets leave the worker env; some uses of a secret stop working.
3. Per-worker macOS users: admin setup, works with the sandbox off; about 600+ lines.
4. Masking only (package 2); isolation stays a documented limit.

## Implementation packages (each at most about 400 changed lines)

1. **Worker read fences and the isolation test** (B1, D isolation; ~90 lines + test). Acceptance: on macOS a unit test
   under the pinned sandbox profile shows `ps eww` of a sibling and reads of `secrets/env` and a sibling's config dir
   and submission fail, while the worker's own scratch and submission work.
2. **Value masking** (C; ~250 lines + tests). Acceptance: a planted secret value in any encoding listed in C never
   reaches the submission file, the DB, the worker tail or the outbox, and the result carries a masked-count finding.
3. **Prompt rule, warnings and docs** (~100 lines). Acceptance: the worker prompt carries the never-print rule,
   `secrets set` warns under 8 bytes, `status`/`doctor` show `isolation` red when the sandbox is off; guide and
   autonomy "Known limits" updated.
4. **(Option 2 only) Secret broker** (A2; ~400 lines). Acceptance: a granted role's env holds no owner secret, and an
   allowlisted `git fetch` through the broker succeeds while a non-allowlisted op is refused.
