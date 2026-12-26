# The agent runtime: Claude Code

Every worker runs on Claude Code. There is no other harness and no setting to choose one.

> **Process harnesses removed (2026-12-26, owner vote on task-324).** This document used to design a second kind of
> worker: Codex CLI (and later Junie) as an OS process under `minions work run`, isolated by `minions-sandbox`. The
> choices went with task-324.5 and the runner with task-324.6 ([smaller-minions.md](smaller-minions.md#removals-round-2),
> R2 and R1). Code comments that cite a decision D1 to D11 of this document mean that text:
> `git show aae0ed9ed:docs/design/agent-runtimes.md`.

## How a worker runs

| Concern | Claude Code |
| - | - |
| Launch | The dispatcher claims the lease and starts `claude -p --agent minions:<role>` in the lease worktree, headless, with a fresh config dir per lease ([autonomy.md](autonomy.md) Decision 1; `src/runtime/dispatch-launch.ts`). A coordinator can also start one with its Agent tool (`subagent_type: minions:<role>`, prompt with `minions-lease: <id>` and `worktree:` lines). |
| Lease gate | For the Agent tool, `preAgentHook`: registered role, active lease of that role named in the prompt, model is an Agent alias; fails closed. |
| Brief and result | The worker runs `minions work brief` and `minions work submit` from its worktree; `handoff.ts` checks lease, role and cwd. |
| Role permissions | Agent frontmatter `tools` / `disallowedTools`, the coordinator's allow and deny rules (no `git push`, no `gh pr merge`) and the OS sandbox. Authoritative: the checks when the result is recorded. |
| Model and effort | `models.default`, `roles.<r>.model` and the stage hint; effort in the frontmatter. |
| Supervision | `src/runtime/runner/supervise.ts`: a process group of its own, a wall-clock limit and a drain grace. A stop is SIGINT to the group, then SIGTERM, then SIGKILL; what is left of the group is killed when the leader exits. Sessions, jobs and the integrator's commands use it too. |
| Process identity | `src/runtime/runner/record.ts`: pid plus start time, and the boot, so a record never matches a reused pid. `src/runtime/runner/escapees.ts`: ancestry and the environment marker for the supervisor's reap. |
| Telegram | `preTelegramHook` denies workers; only the coordinator's launch enables the channel. |

A lease still records its harness (`leases.harness`, always `claude`), and the claim rules by harness stay in
`src/config/harnesses.ts`; no config can reach their other branches.

## The coordinator-only commands hook

A `PreToolUse(Bash)` entry in the plugin's `hooks.json` runs
`minions hook pre-bash`, which denies `minions work run|claim|release` whenever `agent_id` is set to
anything but null. The hook is defence-in-depth, not a security boundary. It reasons about words in command
position (task-14.5 repair, `src/runtime/shell-scan.ts`): a small scanner joins line continuations, removes
quotes and escapes, splits at `;`, `&`, `|`, newlines and parentheses, drops redirections (also when glued to
a word, as in `run>/dev/null`), skips heredoc bodies (an unquoted delimiter's `$(…)` and backticks are still
scanned, as the shell runs them) and scans command substitutions. A simple command matches when, after
assignments, its command word runs minions (`minions` by any path, or the entry `…/cli.js`), or a wrapper
(`env`, `sudo`, `timeout`, `xargs`, `node`, `npx`, shell keywords, …) has such a word later, followed by
`work` and `run|claim|release` as the next non-option word. Script arguments of shells (`bash -c`, `sh -c`,
`su -c`, `ssh`) and `eval` are scanned recursively. Quoted arguments of other commands (commit messages,
grep patterns) and heredoc bodies are data, so workers can name these commands in results and commits. A line
the scanner cannot parse (unbalanced quotes, deep nesting) fails closed on the raw text, but only when it names
the command. Two shell pre-filters start node only for a subagent call whose input has `minions` followed by
anything but `:` (`"agent_type":"minions:<role>"` alone does not count) or names `cli.js`. Stdin, grep and
minions failures all exit 2. Variables, aliases, functions and substitutions in command position are out of
reach of any text check, and a name split by quotes or backslashes inside the word (`mi''nions`) passes the
pre-filter.

## Claude workers and the runtime state

Task-72. Claude subagent workers (engineer, tester, reviewer and project roles) run as the coordinator's uid
(`node` in the container), and the runtime state is owned by that uid: `minions.db` (0644), `backlog/`,
`briefs/`, `results/` (0755). The OS therefore lets a worker write the DB, the root of trust of every gate
(`pr_url`, `origin_repository`, reviewer evidence, approvals, lease bases), and the backlog files. Before
task-72 nothing else stopped it: the agent definitions only drop the Agent tool, the only worker hook was the
`work run|claim|release` check, and the container coordinator runs without a Claude Code sandbox. The plugin now
adds three layers for Claude subagents (`agent_id` set in the
hook input; Claude Code sets it, a worker cannot remove it from its own calls):

- **File tools (`minions hook pre-file`).** `Edit|MultiEdit|Write|NotebookEdit`: every subagent call reaches node,
  which refuses a target inside the state dir (`src/runtime/state-guard.ts`), checked as written and through
  symlinks (also a dangling one or a missing tail). `Read|Glob|Grep`: refused for the state dir too (Glob and
  Grep also for a directory holding it, and an absolute Glob pattern by its fixed prefix); node starts only when
  the input names `/state` or `MINIONS_STATE_DIR`, so a symlink hiding the path still reads (disclosure, not
  forgery). Exempt: the scratch root and, only when that root is inside the state dir (the host runtime keeps the
  per-lease scratch dirs and tool caches under `<state>/cache`), `<state>/cache`. In the container the scratch
  root is `/home/node/.cache/tmp`, so `/state/cache` is protected like the rest. An exempt path still counts as
  state when its real path (symlinks) leads back into the state, and any write target that is a hardlink to a
  state file (same device and inode; looked up only for a file with more than one link) is refused. The
  coordinator is not affected (it writes `<state>/notes`).
- **Bash (`minions hook pre-bash`).** A subagent command line that names the state dir as an absolute path
  (configured or resolved, `//state`, `/tmp/../state`, `~/…`) or expands `MINIONS_STATE_DIR` is refused.
  This is raw text, so a mention in a commit message or grep pattern is refused too (the deny reason says to pass
  such text through a file: `git commit -F`, or to use the Grep/Write tools). The exception is the heredoc body
  of `minions work submit` (a worker's result, data minions reads on stdin). The exemption is an allowlist and
  fails closed (`withoutSubmitBodies`): the whole command must be exactly one simple command, `minions work
  submit <args>` with `minions` bare or `/usr/local/bin/minions` and the args plain words (`[A-Za-z0-9_.:=/-]`,
  single spaces), followed by one heredoc whose delimiter is a plain quoted word (`'RESULT'` or `"RESULT"`,
  `[A-Za-z_][A-Za-z0-9_]*`; no backslash, empty, unquoted or `<<-` form), and the command must end at the first
  line that is exactly the delimiter (one trailing newline allowed). Nothing may precede or follow it: no `;`,
  `&&`, `|`, redirections, `cd`, function or alias definitions, `env`/`command`/`exec` prefixes, assignments,
  launchers such as `node dist/cli.js`, subshells or groups. With a quoted delimiter the shell expands nothing and
  joins no backslash-newlines, so the body runs nothing. The head line is still checked; any other form gets the
  full check (false refusals are accepted; the deny reason names the accepted form and the
  `minions work submit … < <scratch file>` route, which the check allows). A state-dir path into an exempt subtree is resolved like in the file tools. A worker may run only these minions
  commands: `work brief`, `work submit`, `status`, `backlog ready|list|show|export`, `ci status` and `help`
  (`WORKER_MINIONS_COMMANDS`); every other registered command (`work record`, `backlog update`, `notify`, `sync`,
  `workspace state-import`, `pause`, ...) is the coordinator's. A command that points minions at another state
  dir (`MINIONS_STATE_DIR=<scratch>/state node dist/cli.js …`) is allowed, so a minions checkout can still be
  exercised; `work run|claim|release` stay refused regardless.
- **Coordinator settings (container).** `Edit` deny rules for `minions.db*`, `backlog`, `briefs`, `results`
  and `run` under the state dir (`containerStateDenies`). Rules cannot be scoped per agent, so they bind the
  coordinator too, which never edits those directly. Not in the host runtime, where an Edit deny is also a
  sandbox write deny and the sandboxed minions CLI writes its DB.

Residual risk. The file-tool layer is exact. The Bash layer is a text check: a path or command built at run time
(`d=/sta; sqlite3 ${d}te/minions.db`, `cd /` then `state/…`, a script file or interpreter that computes the
path, a git hook in the worktree, a `minions` function or alias planted in a shell profile the Bash tool sources,
`mi''nions` past the pre-filter, a path outside the state dir such as the
container scratch dir that a link created that way makes point back into it) is out of its reach, and so is the
`work submit` of another active lease from that lease's worktree (submit checks the cwd against the lease
worktree; a worker that learns another lease id can `cd` there). A determined worker can therefore still alter
the DB through Bash. What closes it is OS separation: Claude workers under a uid without
write access to the state dir (the state owned by a minions uid that only the CLI runs as, e.g. a setuid-free
`sudo -u minions minions …` wrapper or a small state daemon), or a Claude Code sandbox for subagent Bash with
`denyWrite` on the state dir. Claude Code applies one sandbox to the whole session, and the coordinator's own
`minions` calls must write the state, so the latter needs those calls to run unsandboxed (an `excludedCommands`
entry), which the container runtime does not set up today.

## The read-block hooks

Task-302, task-315. With `permissions.blockReadsOutsideWorkingDirectories` (every sandboxed host session) Claude Code
asks about a Bash command whose reads it cannot check, e.g. a path held in a variable or a relative path after `cd`.
The code is `src/runtime/read-block.ts`; the file tools stay under the read block, which none of this changes.

- **`minions hook permission-request`** (PermissionRequest, Bash, terminal session) answers Yes when the session has
  `sandbox.enabled` true and `allowUnsandboxedCommands` false, and no command of the line matches a
  `sandbox.excludedCommands` pattern. Owner decision (2026-12-25): the macOS sandbox is the boundary for Bash, and the
  same command with a literal path does not ask. In any other case, or on any error, the prompt stays.
  - The settings reach claude inline (`--settings`), so no file holds them. The generated hook command carries the
    values (`--sandbox <json>`): always those the running session was started with. Managed settings are not seen;
    an `excludedCommands` entry there would not be recognized.
  - Deny rules hold: Claude Code evaluates deny, then ask, then allow, and a PermissionRequest hook "can't approve what
    a deny rule refuses" (hooks reference, Claude Code 2.1.357). The hook also leaves a line that matches a Bash deny rule.
  - The hook input has no reason, so **every** Bash prompt of a sandboxed command is answered, not only the read
    block's: commands Claude Code cannot parse, critical-path removals (`rm -rf "$DIR"/*`; in auto mode Claude Code can
    ignore the answer), paths under a Read or Edit deny rule, and the prompt that replaces the auto mode classifier after
    repeated blocks. The sandbox still limits what they reach, but the workspace and the state dir are writable in it.
    Prompts for a new network host never reach the hook, and an answer has no effect on a Monitor command.
  - Each prompt is a `read-block-prompt` event in the runtime DB, `answered` true or false (target: none false).
- **`minions hook pre-read`** (PreToolUse, Bash) denies a relative path read after `cd` with a hint. Reviewed in
  task-315 and **narrowed** to headless sessions and workers. There nobody can be asked, so Claude Code refuses the call
  anyway and the hint tells the model what to write instead. In the terminal session the prompt is now answered, so the
  deny would only cost a turn for a command the owner wants to run.
