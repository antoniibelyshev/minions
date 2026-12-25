import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { BacklogAdapter } from '../backlog/types.js';
import { agentTypeRole, DEEP_SUFFIX } from '../config/roles.js';
import type { MinionsConfig, RoleContract } from '../config/schema.js';
import { sha256 } from '../core/fsutil.js';
import { hangGuarded } from './hook-guard.js';
import { redact } from '../core/output.js';
import type { BuiltinLeaseRole, DrainNoticeVia, LeaseRole, RuntimeDb } from './db.js';
import { TELEGRAM_TOOL_PREFIXES } from './coordinator.js';
import { markReady, markTurnEnd, markTurnStart } from './coordinator-ready.js';
import { runtimePaths } from './paths.js';
import { noteTranscript } from './context-reset.js';
import { ack, pending } from './outbox.js';
import { trackCoordinatorUsage } from './coordinator-usage.js';
import { answersPrompt, recordReadBlockPrompt, relativeReadAfterCd, relativeReadHint } from './read-block.js';
import type { DispatchHold } from './dispatch-state.js';
import { hookScope } from './session-scope.js';
import { sessionStopGuard } from './session-stop.js';
import { scanShell, ShellParseError, type ShellScan } from './shell-scan.js';
import { bashStateReference, protectedStatePath, stateGuard, type StateGuard } from './state-guard.js';

export interface HookDeps { db: RuntimeDb; backlog: BacklogAdapter; config: MinionsConfig }
export type HookLoader = () => HookDeps | Promise<HookDeps>;
/** The drain hook needs only the runtime DB (it runs on every worker tool call during a drain). */
export type DrainLoader = () => DrainDeps | Promise<DrainDeps>;
/** The config is optional for the drain hook: without it the lease roles decide and the notice falls back to a generic wording. */
export type DrainDeps = Pick<HookDeps, 'db'> & { config?: MinionsConfig };
/** stdout: exact text Claude Code reads (absent = allow). Exit code is always 0. */
export interface HookOutput { stdout?: string; reason: string }

export const MAX_LOG_BYTES = 1024 * 1024;

/** Control characters (incl. ESC, CR, LF) are escaped so a logged string cannot forge lines or terminal sequences. */
const sanitizeLogLine = (s: string) => redact(s).slice(0, 2000).replace(/[\u0000-\u001f\u007f\u0080-\u009f]/g, (c) => (c === '\n' ? '\\n' : `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`));

/**
 * Appends a redacted, sanitized line to hooks.log (/state/logs; the host runtime uses <project>/host/logs,
 * outside the agent-writable dirs, via MINIONS_LOG_DIR), rotating to hooks.log.1 at ~1MB. Hooks run
 * outside the Claude Code sandbox, so the file is opened with O_NOFOLLOW and must be a regular file:
 * a symlink planted at the log path is never followed. Never throws.
 */
export function hookLog(line: string, path = runtimePaths().hooksLog): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
      const st = lstatSync(path);
      if (st.isFile() && st.size >= MAX_LOG_BYTES) renameSync(path, `${path}.1`);
    } catch { /* no log yet */ }
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      if (!fstatSync(fd).isFile()) return;
      writeSync(fd, `${new Date().toISOString()} ${sanitizeLogLine(line)}\n`);
    } finally { closeSync(fd); }
  } catch { /* logging must never break a hook */ }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The Stop guard's progress fingerprint of held decisions: a hold resolved, added or re-held changes it. */
export const holdsFingerprint = (holds: DispatchHold[]): string => sha256(JSON.stringify({ holds: holds.map((h) => `${h.taskId}:${h.kind}:${h.at}`).sort() }));

/** The continuation text while the dispatcher holds tasks for a decision. */
export const holdsReason = (holds: DispatchHold[]): string =>
  `minions: the dispatcher holds ${holds.length} task(s) for your decision: ${holds.slice(0, 5).map((h) => `${h.taskId} (${h.kind})`).join(', ')}. See \`minions work autopilot status --json\`; handle each, then \`minions work autopilot resume <taskId>\` if its status did not change. If you cannot decide, ask the owner and stop.`;

/**
 * Stop hook: records the transcript and usage of the coordinator session (MINIONS_SESSION, phase 6) and asks its
 * sessionStopGuard. There is no global guard (task-152.4): a held decision goes to its task session, so a process
 * without a session always stops; a malformed value allows the stop and records nothing.
 */
export async function stopHook(input: unknown, load: HookLoader, env: NodeJS.ProcessEnv = process.env): Promise<HookOutput> {
  // A headless worker ends when its stage is done; the dispatcher records it.
  if (env[WORKER_LEASE_ENV]) return { reason: `allow: headless worker ${String(env[WORKER_LEASE_ENV]).slice(0, 60)}` };
  const inp = isObj(input) ? input : {};
  const session = hookScope(env);
  if (session.invalid) return { reason: 'allow: MINIONS_SESSION is not a session key (nothing recorded)' };
  let deps: HookDeps;
  try { deps = await load(); } catch (e) { return { reason: `allow: state unavailable (${(e as Error).message})` }; }
  const { db, config } = deps;
  // Context-reset trigger input (task-45): the session's transcript, for its latest usage. Never affects the decision.
  try { noteTranscript(db, inp, new Date(), session.scope); } catch { /* best-effort */ }
  // Coordinator token tracking (task-57.1): this turn's main-session usage from the transcript. Bounded, never throws, never affects the decision.
  try { trackCoordinatorUsage({ db, config, env }, inp); } catch { /* best-effort */ }
  if (session.scope) return sessionStopGuard(deps, session.scope);
  return { reason: 'allow: no coordinator session (holds go to their task sessions)' };
}

export type NoticesLoader = () => Promise<{ db: RuntimeDb; config: MinionsConfig }>;
/** At most this many notifications per prompt (the rest show at the next one). */
export const PROMPT_NOTICES_MAX = 20;

/**
 * UserPromptSubmit hook of the terminal session without Telegram (`minions hook prompt`): shows the due outbox items
 * (the `notify pending` list) to the owner and to claude, then acks them as delivered
 * via `terminal`. Nothing due: no output.
 */
export async function promptNoticesHook(load: NoticesLoader, now: () => Date = () => new Date()): Promise<HookOutput> {
  const { db } = await load();
  const items = pending(db, { limit: PROMPT_NOTICES_MAX }, now);
  if (!items.length) return { reason: 'allow: no due notifications' };
  const text = `minions notifications (${items.length}):\n${items.map((i) => `- [${i.kind}${i.taskId ? ` ${i.taskId}` : ''}] ${i.text}`).join('\n')}`;
  for (const i of items) ack(db, i.key, 'terminal', now);
  return {
    stdout: JSON.stringify({ systemMessage: text, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `Shown to the owner at this prompt:\n${text}` } }),
    reason: `context: ${items.length} notification(s) shown (${items.map((i) => i.key).join(', ')})`,
  };
}

/** Shape of a worker agent type: `minions:<name>` with a role-name-like name (`<role>-deep` included). */
const WORKER_TYPE = /^minions:[a-z][a-z0-9-]{0,40}$/;
const MARKER = /minions-lease:\s*(lease-[A-Za-z0-9_-]+)/g;

const deny = (reason: string): HookOutput => ({
  stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }),
  reason: `deny: ${reason}`,
});

/**
 * PreToolUse(Agent) guard (docs/design/autonomy.md Decision 10): minions workers run only under the autopilot
 * dispatcher (headless `claude -p --agent minions:<role>`, or `minions work run` for a process harness), never as an
 * Agent-tool subagent, so every `minions:*` agent type is denied. Other agent types pass.
 */
export function preAgentHook(input: unknown): HookOutput {
  const inp = isObj(input) ? input : {};
  const ti = isObj(inp.tool_input) ? inp.tool_input : {};
  const type = typeof ti.subagent_type === 'string' ? ti.subagent_type : '';
  if (!type.startsWith('minions:')) return { reason: `allow: not a minions worker (${type || 'none'})` };
  const shown = JSON.stringify(type.slice(0, 80)).slice(1, -1);
  return deny(`${shown} is a minions worker: workers run only under the autopilot dispatcher, which starts every runnable stage by itself. \`minions work autopilot status --json\` shows what runs and which tasks wait for your decision.`);
}

/**
 * PreToolUse(Telegram MCP tools) guard, registered by the coordinator's --settings when Telegram is on.
 * Telegram tools are coordinator-only: a call from any subagent (Claude Code sets agent_id/agent_type in
 * hook input inside a subagent) is denied, whatever its type. The main coordinator thread is allowed.
 *
 * Fails closed on input it cannot decide: non-object input and a missing or non-Telegram tool_name are
 * denied. agent_id / agent_type count as set whenever they are anything but undefined/null, so a
 * non-string or empty value is treated as a subagent marker (deny) rather than ignored.
 */
export function preTelegramHook(input: unknown): HookOutput {
  if (!isObj(input)) return deny('minions could not read the Telegram hook input (not a JSON object); refusing the call.');
  const tool = input.tool_name;
  // The minions channel server's tools.
  if (typeof tool !== 'string' || !TELEGRAM_TOOL_PREFIXES.some((p) => tool.startsWith(p) && tool.length > p.length)) {
    const what = typeof tool === 'string' ? `a non-Telegram tool_name (${JSON.stringify(tool.slice(0, 80))})` : 'no tool_name';
    return deny(`minions pre-telegram hook got ${what}; refusing the call.`);
  }
  const isSet = (v: unknown) => v !== undefined && v !== null;
  if (isSet(input.agent_id) || isSet(input.agent_type)) {
    const agentType = typeof input.agent_type === 'string' && input.agent_type ? input.agent_type : 'unknown type';
    return deny(`${tool} is coordinator-only; subagents (${agentType}) cannot use Telegram tools. Return what you want sent to the coordinator instead.`);
  }
  return { reason: `allow: ${tool} from the coordinator` };
}

// ---------------------------------------------------------------- pre-bash (PreToolUse, Bash)

/**
 * The plugin's PreToolUse(Bash) entry (agent-runtimes D10, task-14.5). Node starts only for a subagent call (the
 * input has an `"agent_id"` key) whose input has `minions` followed by anything but `:` (so a worker's own
 * `"agent_type":"minions:<role>"` alone does not count) or names the entry script (`cli.js`); the coordinator's
 * own calls never reach it. Task-72 adds `/state` (the container state dir, and the last segment of the host
 * runtime's) and `MINIONS_STATE_DIR`, for the runtime-state check; task-96 adds `/secrets` (the mounted secrets dir,
 * protected the same way: stateGuard's secretsDir), task-114 `MINIONS_SECRETS_DIR`. These are speed filters only: any plain command
 * that runs minions or names the state dir contains such a match (a name split by quotes or backslashes does not;
 * like variables, that is out of reach of a text check). Reading stdin, a grep error and every failure of minions
 * itself block (exit 2).
 */
export const PRE_BASH_HOOK_COMMAND = `i=$(cat) || exit 2; case "$i\${MINIONS_WORKER_LEASE:+\\"agent_id\\"}" in *'"agent_id"'*) if [ -z "$MINIONS_WORKER_LEASE" ]; then printf '%s' "$i" | grep -Eq 'minions[^:]|cli\\.[cm]?js|/state|/secrets|MINIONS_STATE_DIR|MINIONS_SECRETS_DIR'; m=$?; [ "$m" = 1 ] && exit 0; [ "$m" = 0 ] || exit 2; fi; printf '%s' "$i" | ${hangGuarded('minions hook pre-bash')} || exit 2;; esac`;

/**
 * The verbs a Claude subagent must never run: they start, claim or end worker leases, run the local integrator, or
 * queue, cancel or run a long-running job (coordinator-only; docs/design/autonomy.md Decision 18.1).
 */
export const COORDINATOR_ONLY_WORK_VERBS = ['run', 'claim', 'release', 'integrate', 'job'] as const;

/** A program word that runs the minions CLI: `minions` (any path) or its entry script (`…/dist/cli.js`). */
const MINIONS_ENTRY = /^(minions|cli\.[cm]?js)$/;

/**
 * Commands that run another command from their arguments (option parsing differs, so every later word is tried
 * as the command), and shell keywords that precede a command.
 */
const COMMAND_WRAPPERS = new Set([
  'env', 'command', 'builtin', 'exec', 'nohup', 'timeout', 'sudo', 'doas', 'xargs', 'nice', 'ionice', 'stdbuf', 'time', 'setsid', 'chrt', 'taskset',
  'unshare', 'nsenter', 'flock', 'strace', 'ltrace', 'chroot', 'busybox', 'setpriv', 'capsh', 'firejail', 'chpst', 'find', 'parallel', 'watch', 'entr',
  'node', 'nodejs', 'npx', 'npm', 'pnpm', 'yarn', 'bun', 'bunx', 'deno', 'tsx', 'ts-node',
  'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '}', 'coproc', 'function',
]);

/** Commands whose arguments are shell scripts (`sh -c '…'`, `su -c '…'`, `ssh host '…'`): each argument is scanned. */
const SCRIPT_RUNNERS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'mksh', 'ash', 'fish', 'su', 'runuser', 'script', 'ssh', 'watch']);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/** Decides one minions invocation: `words[entry]` runs minions; returns the refused command or null. */
type EntryMatch = (words: readonly string[], entry: number) => string | null;

/**
 * `coordinator` subcommands a Claude subagent must never run, whatever state dir it names (task-96): `live-run` starts
 * a headless claude with the runtime's Claude credential, which only the coordinator may do, at a controlled moment.
 * `route`, `send` and `wait` (phase 8) are the router's: a worker never hands messages to sessions.
 * `supervise` (task-57 phase 5) is the session supervisor, which starts headless coordinator sessions: only the
 * wrapper starts it.
 */
export const COORDINATOR_ONLY_COORDINATOR_VERBS = ['live-run', 'supervise', 'send', 'handover'] as const;

/** `group` after the entry word, then one of `verbs` as the next non-option word. */
function groupVerb(words: readonly string[], entry: number, group: string, verbs: readonly string[]): string | null {
  const w = words.indexOf(group, entry + 1);
  if (w < 0) return null;
  const verb = words.slice(w + 1).find((x) => !x.startsWith('-'));
  return verb && verbs.includes(verb) ? `minions ${group} ${verb}` : null;
}

/** `work` then a coordinator-only work verb, or `coordinator live-run|supervise`, after the entry word. */
function coordinatorVerb(words: readonly string[], entry: number): string | null {
  return groupVerb(words, entry, 'work', COORDINATOR_ONLY_WORK_VERBS) ?? groupVerb(words, entry, 'coordinator', COORDINATOR_ONLY_COORDINATOR_VERBS);
}

/** Commands whose arguments are printed as text (so piping them into a shell runs that text). */
const PRINTERS = new Set(['echo', 'printf']);

/**
 * What a command writes to a pipe, as far as a text check can tell: the arguments of echo/printf (joined, and each
 * on its own, with `\n` escapes as newlines) and any heredoc or here-string fed to the command (`cat <<EOF | bash`).
 */
function pipedText(scan: ShellScan, words: readonly string[]): string[] {
  const out = [...(scan.stdin.get(words) ?? [])];
  let s = 0;
  while (s < words.length && ASSIGNMENT.test(words[s]!)) s++;
  if (s < words.length && PRINTERS.has(basename(words[s]!))) {
    const args = words.slice(s + 1).map((a) => a.replace(/\\n/g, '\n'));
    out.push(args.join(' '), ...args);
  }
  return out;
}

/**
 * Scripts a shell in this command may read on stdin: its own heredocs and here-strings, and what the command
 * before it in a pipeline prints. Checked only when the command runs a shell (SCRIPT_RUNNERS) somewhere.
 */
function stdinHit(scan: ShellScan, words: readonly string[], depth: number, match: EntryMatch): string | null {
  if (!words.some((w) => SCRIPT_RUNNERS.has(basename(w)))) return null;
  const from = scan.pipedFrom.get(words);
  for (const text of [...(scan.stdin.get(words) ?? []), ...(from ? pipedText(scan, from) : [])]) {
    const hit = scriptHit(text, depth + 1, match);
    if (hit) return hit;
  }
  return null;
}

/** One simple command: assignments skipped, then the command word (or, after a wrapper, any later word). */
function simpleCommandHit(words: readonly string[], depth: number, match: EntryMatch): string | null {
  let s = 0;
  while (s < words.length && ASSIGNMENT.test(words[s]!)) s++;
  if (s >= words.length) return null;
  const head = basename(words[s]!);
  const last = COMMAND_WRAPPERS.has(head) || SCRIPT_RUNNERS.has(head) ? words.length - 1 : s;
  for (let j = s; j <= last; j++) {
    const b = basename(words[j]!);
    if (MINIONS_ENTRY.test(b)) {
      const hit = match(words, j);
      if (hit) return hit;
    }
    if (SCRIPT_RUNNERS.has(b)) {
      for (const arg of words.slice(j + 1)) { const hit = scriptHit(arg, depth + 1, match); if (hit) return hit; }
    }
    if (b === 'eval') { const hit = scriptHit(words.slice(j + 1).join(' '), depth + 1, match); if (hit) return hit; }
  }
  return null;
}

const MAX_SCRIPT_DEPTH = 8;

/**
 * The fallback for a command line the scanner cannot parse (unbalanced quotes, deep nesting): coarse on the raw
 * text, so it fails closed only when the text names the forbidden command at all. Quotes and backslashes are
 * dropped (line continuations joined first), the text is cut at shell separators, words also split at `<` and
 * `>`, and an entry word followed later by `work` and a coordinator-only verb matches.
 */
function coarseHit(command: string, match: EntryMatch): string | null {
  const flat = command.replace(/\\\r?\n/g, ' ').replace(/["'\\]/g, '');
  for (const piece of flat.split(/[;&|()`\n]|\$\(/)) {
    const words = piece.split(/[\s<>]+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      if (!MINIONS_ENTRY.test(basename(words[i]!))) continue;
      const hit = match(words, i);
      if (hit) return hit;
    }
  }
  return null;
}

function scriptHit(script: string, depth: number, match: EntryMatch): string | null {
  if (depth > MAX_SCRIPT_DEPTH) return coarseHit(script, match);
  let scan: ShellScan;
  try { scan = scanShell(script); } catch (e) {
    if (e instanceof ShellParseError) return coarseHit(script, match);
    throw e;
  }
  for (const words of scan.commands) { const hit = simpleCommandHit(words, depth, match) ?? stdinHit(scan, words, depth, match); if (hit) return hit; }
  for (const nested of scan.scripts) { const hit = scriptHit(nested, depth + 1, match); if (hit) return hit; }
  return null;
}

/**
 * The first `minions work run|claim|release` a Bash command line would run, or null (task-14.5). The line is
 * scanned into simple commands (src/runtime/shell-scan.ts: quotes, continuations, separators, redirections,
 * heredoc bodies, substitutions); a command matches when, after assignments, its command word runs minions
 * (`minions` by any path, or `…/cli.js`), or a wrapper (env, sudo, timeout, xargs, node, …) has such a word
 * later, followed by `work` and a coordinator-only verb as the next non-option word. Script arguments of shells
 * (`bash -c '…'`, `eval`) are scanned recursively, and so are scripts fed to a shell on stdin (its heredoc or
 * here-string, or what echo/printf or a heredoc-fed command pipes into it: `bash <<EOF`, `echo … | bash`). Quoted arguments of other commands (commit messages, grep
 * patterns) and heredoc bodies are data and never match. When the line cannot be scanned, it fails closed on the
 * raw text (coarseHit). Defence-in-depth, not a security boundary: variables, aliases, functions and
 * substitutions in command position are out of reach of any text check, which is why `work run` keeps its own
 * gate (D4 L0).
 */
export function coordinatorOnlyWorkCommand(command: string): string | null {
  return scriptHit(command, 0, coordinatorVerb);
}

/**
 * Every top-level minions command and alias (a test keeps this in step with the program). A worker may run only
 * those in WORKER_MINIONS_COMMANDS; an unknown word is no command (minions refuses it itself), so it never matches.
 */
export const MINIONS_COMMANDS: readonly string[] = [
  'auth', 'backlog', 'channel', 'config', 'control', 'coordinator', 'defaults', 'doctor', 'down', 'export', 'help', 'hook',
  'import', 'init', 'mode', 'notify', 'pause', 'pull', 'resume', 'runtime', 'secrets', 'settings', 'setup', 'start',
  'status', 'stop', 'sync', 'telegram', 'tools', 'uninstall', 'upgrade', 'work', 'workspace',
];

/**
 * What a Claude subagent may run of minions (task-72): its own lease's brief and submit, and read-only queries.
 * `true`: every subcommand; a list: those subcommands (the group alone only prints help). Everything else writes
 * runtime state (`work record`, `backlog update`, `notify`, `sync`, `workspace state-import`, ...) or is
 * host-only, and is the coordinator's.
 */
export const WORKER_MINIONS_COMMANDS: Readonly<Record<string, true | readonly string[]>> = {
  help: true,
  status: true,
  work: ['brief', 'submit'],
  backlog: ['ready', 'list', 'show', 'export'],
  ci: ['status'],
};

/**
 * A minions run with its own state dir (`MINIONS_STATE_DIR=<dir> node dist/cli.js …`, assignment or `env`
 * argument before the entry word) that is not the protected one: how an engineer or tester exercises a minions
 * checkout against a scratch state. A relative value resolves against `cwd` and through symlinks (a link in the
 * worktree to the state dir is no redirect); a `cd` earlier in the line is not followed. Best effort, like the
 * rest of the Bash check.
 */
function redirectedState(before: readonly string[], g: StateGuard, cwd: string): boolean {
  return before.some((w) => {
    const m = /^MINIONS_STATE_DIR=(.+)$/.exec(w);
    return !!m && !bashStateReference(m[1]!, g) && !protectedStatePath(m[1]!, cwd, g);
  });
}

/** The first minions command a worker may not run in `words` (entry at `entry`), or null. */
function workerMinionsHit(g: StateGuard, cwd: string): EntryMatch {
  return (words, entry) => {
    const verb = coordinatorVerb(words, entry);
    if (verb) return verb;
    const [p0, p1] = words.slice(entry + 1).filter((w) => !w.startsWith('-'));
    if (!p0 || !MINIONS_COMMANDS.includes(p0)) return null;
    const allowed = WORKER_MINIONS_COMMANDS[p0];
    if (allowed === true || (allowed && (p1 === undefined || allowed.includes(p1)))) return null;
    if (redirectedState(words.slice(0, entry), g, cwd)) return null;
    return `minions ${p0}${p1 === undefined ? '' : ` ${p1}`}`;
  };
}

/** The installed minions binary in the container (also the git credential helper's path). */
const MINIONS_BIN = '/usr/local/bin/minions';

/**
 * The only submit-heredoc head line whose body is exempt: `minions work submit <args> <<'DELIM'` (or `<<"DELIM"`),
 * with `minions` bare or the installed binary path, args plain words, single spaces, nothing after. At most one
 * `cd /<plain absolute path> && ` may come first (task-88: a subagent's Bash cwd resets to the primary checkout,
 * and submit only works from inside the worktree); that path is checked with the rest of the head line.
 */
const SUBMIT_HEAD = new RegExp(
  `^(?:cd /[A-Za-z0-9_./-]* && )?(?:minions|${MINIONS_BIN.replace(/[./]/g, '\\$&')}) work submit(?: [A-Za-z0-9_.:=/-]+)* <<(['"])([A-Za-z_][A-Za-z0-9_]*)\\1$`,
);

/**
 * The command line with the heredoc body of `minions work submit` left out, for the runtime-state text check: a
 * worker's result is data minions reads on stdin, and its findings often name state paths (task-72). Allowlist,
 * fails closed: the body is left out only when the whole command is one simple command matching SUBMIT_HEAD
 * (no `;`, `||`, `|`, function or alias definitions, `env`/`command` prefixes, assignments, subshells,
 * redirections or launchers such as `node`; the only `&&` allowed is the one after a single leading
 * `cd /<plain absolute path>`, with no options, quotes, expansions or second `cd`), the delimiter is a plain quoted word (`'RESULT'` or `"RESULT"`: the
 * shell expands nothing and joins no backslash-newlines in the body), and the command ends at the first line that
 * is exactly the delimiter (plus at most one newline). The head line itself is still checked. Any other input,
 * including unquoted delimiters, `<<-` and here-strings, is returned unchanged and gets the full check.
 */
export function withoutSubmitBodies(command: string): string {
  const nl = command.indexOf('\n');
  if (nl < 0) return command;
  const head = command.slice(0, nl);
  const delim = SUBMIT_HEAD.exec(head)?.[2];
  if (!delim) return command;
  const lines = command.slice(nl + 1).split('\n');
  if (lines.at(-1) === '') lines.pop();
  // The shell ends the body at the first line equal to the delimiter; it must be the last line.
  return lines.length > 0 && lines.indexOf(delim) === lines.length - 1 ? head : command;
}

/**
 * The first minions command a Claude subagent may not run in a Bash command line, or null: `work run|claim|release`
 * always (coordinatorOnlyWorkCommand), and any other registered command outside WORKER_MINIONS_COMMANDS unless the
 * same simple command points minions at another state dir. Same scanner and limits as coordinatorOnlyWorkCommand.
 */
export function workerMinionsCommand(command: string, g: StateGuard = stateGuard(), cwd: string = process.cwd()): string | null {
  return scriptHit(command, 0, workerMinionsHit(g, cwd));
}

/**
 * PreToolUse(Bash): a Claude subagent (`agent_id` set to anything but undefined/null, as for pre-telegram) may not
 * run `minions work run|claim|release` (only the coordinator starts, claims and releases workers), any other minions
 * command that writes runtime state (task-72: WORKER_MINIONS_COMMANDS), or a command line naming the protected
 * state dir (bashStateReference: the runtime DB, backlog, briefs, results). The coordinator's own calls (no agent_id)
 * are allowed. Fails closed on input it cannot decide: non-object input, another tool or a missing command are denied.
 * Best effort: a path or command built at run time is out of reach of a text check (docs/design/agent-runtimes.md).
 */
export function preBashHook(input: unknown, g?: StateGuard): HookOutput {
  if (!isObj(input)) return deny('minions could not read the Bash hook input (not a JSON object); refusing the call.');
  if (input.tool_name !== 'Bash') return deny(`minions pre-bash hook got ${typeof input.tool_name === 'string' ? `tool ${JSON.stringify(input.tool_name.slice(0, 80))}` : 'no tool_name'}; refusing the call.`);
  const ti = isObj(input.tool_input) ? input.tool_input : null;
  if (!ti || typeof ti.command !== 'string') return deny('minions pre-bash hook got no Bash command; refusing the call.');
  if (input.agent_id === undefined || input.agent_id === null) return { reason: 'allow: Bash from the coordinator' };
  const hit = coordinatorOnlyWorkCommand(ti.command);
  if (hit) return deny(`\`${hit}\` is coordinator-only: a worker cannot start, claim or release workers, or launch a live Claude run (name the check in your findings instead). Finish your own task and return your result instead.`);
  const guard = g ?? stateGuard();
  const state = bashStateReference(withoutSubmitBodies(ti.command), guard);
  if (state) {
    return deny(`Workers may not touch the minions runtime state (${JSON.stringify(state.slice(0, 120))}): the runtime DB, backlog, briefs and results are the coordinator's, and the mounted secrets are read only by minions itself. `
      + 'Use `minions work brief` / `minions work submit` for your lease. If you only mention the path as text, put that text in a file in your scratch dir '
      + '(`git commit -F <file>`) or use the Grep / Write tools. A result that names such a path is accepted only as exactly '
      + "`cd <worktree> && minions work submit <lease> --role <role> --json <<'RESULT'` (or without the `cd`), with an unquoted absolute "
      + 'worktree path and nothing else before or after it; otherwise write the result to a file in your scratch dir and run '
      + '`cd <worktree> && minions work submit <lease> --role <role> --json < <file>`.');
  }
  const cwd = typeof input.cwd === 'string' && input.cwd.startsWith('/') ? input.cwd : process.cwd();
  const cli = workerMinionsCommand(ti.command, guard, cwd);
  if (cli) {
    return deny(`\`${cli}\` is coordinator-only: workers may run only \`minions work brief\`, \`minions work submit\` and read-only queries (status, backlog ready|list|show|export, ci status, help). `
      + 'To exercise a minions checkout, give it a scratch state: `MINIONS_STATE_DIR=<scratch dir>/state node dist/cli.js …`.');
  }
  return { reason: 'allow: Bash from a subagent (no coordinator-only minions command, no runtime state path)' };
}

// ---------------------------------------------------------------- pre-ssh (PreToolUse, Bash)

/**
 * Plugin PreToolUse(Bash) entry of the pre-ssh hook: node starts only for a call whose text names ssh, scp or rsync. It
 * corrects a form, it is no boundary (the sandbox is), so every failure of it allows.
 */
export const PRE_SSH_HOOK_COMMAND = `i=$(cat) || exit 0; case "$i" in *ssh*|*scp*|*rsync*) printf '%s' "$i" | minions hook pre-ssh || exit 0;; esac`;

/** The pre-ssh hook needs only the owner's coordinator.sshHosts. */
export type SshLoader = () => Promise<{ sshHosts: string[] }>;

/** The command with its quoted parts removed (what the shell would split on operators). */
const unquoted = (cmd: string) => cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");

/**
 * A call to one of coordinator.sshHosts in a form the sandbox exception does not cover (src/runtime/coordinator.ts
 * sshPatterns), or null. Claude Code keeps such a call sandboxed and SSH fails with "Operation not permitted", which
 * agents read as missing access; this says what to change instead.
 */
export function sshFormProblem(command: string, hosts: readonly string[]): string | null {
  const host = hosts.find((h) => command.includes(h));
  if (!host) return null;
  const cmd = command.trim();
  const words = unquoted(cmd).split(/\s+/);
  const program = words[0] ?? '';
  if (!['ssh', 'scp', 'rsync'].includes(program)) {
    return /\b(?:ssh|scp|rsync)\b/.test(cmd) ? `start the call with \`ssh\`, \`scp\` or \`rsync\` itself (no \`${program}\`, \`cd ... &&\` or other wrapper before it)` : null;
  }
  if (/[|&;<>`]|\$\(/.test(unquoted(cmd))) return 'nothing outside the quotes: no `2>&1`, `| head`, `> file`, `&&` or `;` after or around the call; put pipes and redirects inside the quoted remote command';
  if (program === 'ssh' && words[1] !== host) return `write the host right after \`ssh\` (\`ssh ${host} '<command>'\`): no options such as \`-o\`, \`-i\` or \`-p\` before it (the owner's ~/.ssh/config sets them)`;
  if (program !== 'ssh' && !words.some((w) => w.startsWith(`${host}:/`) || w.startsWith(`${host}:~/`))) return `write the remote path as \`${host}:~/<path>\` or \`${host}:/<absolute path>\``;
  return null;
}

export function preSshHook(input: unknown, hosts: readonly string[]): HookOutput {
  const cmd = isObj(input) && isObj(input.tool_input) && typeof input.tool_input.command === 'string' ? input.tool_input.command : '';
  const problem = sshFormProblem(cmd, hosts);
  if (!problem) return { reason: 'allow: no SSH host call, or an allowed form' };
  const host = hosts.find((h) => cmd.includes(h))!;
  return deny(`This SSH call would run inside the sandbox, where it fails with "Operation not permitted". The owner allows ${host} outside the sandbox only in exact forms: ${problem}. `
    + `For example: \`ssh ${host} 'nvidia-smi 2>&1 | head -20'\`. Rewrite the call and run it again.`);
}

// ---------------------------------------------------------------- the read block (PreToolUse and PermissionRequest, Bash)

const bashCommand = (input: unknown): string | null =>
  (isObj(input) && isObj(input.tool_input) && typeof input.tool_input.command === 'string' ? input.tool_input.command : null);

/** Sandboxed headless sessions and workers: a relative path read after `cd` is denied with a hint instead of refused without one (read-block.ts). */
export function preReadHook(input: unknown): HookOutput {
  const command = bashCommand(input);
  if (command === null) return deny('minions pre-read hook got no Bash command; refusing the call.');
  const hit = relativeReadAfterCd(command);
  return hit ? deny(relativeReadHint(hit)) : { reason: 'allow: no relative read after a directory change' };
}

/** The sandboxed terminal session is about to ask about a Bash call: answers Yes when the sandbox is the boundary, and counts it. Never denies. */
export async function permissionRequestHook(input: unknown, load: PermissionRequestLoader): Promise<HookOutput> {
  const command = bashCommand(input);
  if (command === null || (input as { tool_name?: unknown }).tool_name !== 'Bash') return { reason: 'prompt: not a Bash call' };
  const { db, sandbox } = await load();
  const answered = answersPrompt(command, sandbox);
  recordReadBlockPrompt(db, answered);
  if (!answered) return { reason: `prompt: left waiting: ${command.slice(0, 500)}` };
  return {
    stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }),
    reason: `allow: the prompt is answered, the command stays in the sandbox: ${command.slice(0, 500)}`,
  };
}
/** `sandbox`: the hook's `--sandbox` value (permissionRequestHookCommand). */
export type PermissionRequestLoader = () => Promise<{ db: RuntimeDb; sandbox?: string }>;

// ---------------------------------------------------------------- pre-file (PreToolUse, file tools)

/** File tools that write, each with the input fields that hold its target path. */
const WRITE_TOOLS: Readonly<Record<string, readonly string[]>> = { Edit: ['file_path'], MultiEdit: ['file_path'], Write: ['file_path'], NotebookEdit: ['notebook_path'] };
/** File tools that read: Read by its file, Glob and Grep by their search root (also a directory holding the state dir). */
const READ_TOOLS: Readonly<Record<string, readonly string[]>> = { Read: ['file_path'], Glob: ['path'], Grep: ['path'] };

/**
 * Plugin PreToolUse entry for the write tools: every subagent call reaches node (a symlink in the worktree can
 * point anywhere, so no text pre-filter could decide). The coordinator's own calls never start node.
 */
export const PRE_FILE_WRITE_HOOK_COMMAND = `i=$(cat) || exit 2; case "$i\${MINIONS_WORKER_LEASE:+\\"agent_id\\"}" in *'"agent_id"'*) printf '%s' "$i" | ${hangGuarded('minions hook pre-file')} || exit 2;; esac`;
/**
 * Plugin PreToolUse entry for the read tools: node starts only for a subagent call whose input names a state dir
 * (`/state`: the container path, and the last segment of the host runtime's), the secrets dir (`/secrets`, task-96) or
 * MINIONS_STATE_DIR. A symlink
 * that hides the path is not caught for reads (disclosure, not forgery: writes are always checked).
 */
export const PRE_FILE_READ_HOOK_COMMAND = `i=$(cat) || exit 2; case "$i\${MINIONS_WORKER_LEASE:+\\"agent_id\\"}" in *'"agent_id"'*) printf '%s' "$i" | grep -Eq '/state|/secrets|MINIONS_STATE_DIR'; m=$?; [ "$m" = 1 ] && exit 0; [ "$m" = 0 ] || exit 2; printf '%s' "$i" | ${hangGuarded('minions hook pre-file')} || exit 2;; esac`;

/**
 * PreToolUse(Edit|MultiEdit|Write|NotebookEdit|Read|Glob|Grep), task-72: a Claude subagent may not write, read or
 * search the protected runtime state (protectedStatePath: as written and through symlinks; Glob/Grep also not a
 * directory that holds it). The scratch dir and the host runtime's tool caches stay open. A relative path resolves
 * against the input's `cwd`. The coordinator (no agent_id) is allowed: it keeps its notes under the state dir.
 * Fails closed: non-object input, another tool or a missing or non-string path field are denied.
 */
export function preFileHook(input: unknown, g?: StateGuard): HookOutput {
  if (!isObj(input)) return deny('minions could not read the file-tool hook input (not a JSON object); refusing the call.');
  const tool = typeof input.tool_name === 'string' ? input.tool_name : '';
  const writes = Object.hasOwn(WRITE_TOOLS, tool);
  const fields = writes ? WRITE_TOOLS[tool] : Object.hasOwn(READ_TOOLS, tool) ? READ_TOOLS[tool] : undefined;
  if (!fields) {
    return deny(`minions pre-file hook got ${tool ? `tool ${JSON.stringify(tool.slice(0, 80))}` : 'no tool_name'}; refusing the call.`);
  }
  if (input.agent_id === undefined || input.agent_id === null) return { reason: `allow: ${tool} from the coordinator` };
  const ti = isObj(input.tool_input) ? input.tool_input : null;
  if (!ti) return deny(`minions pre-file hook got no ${tool} input; refusing the call.`);
  const cwd = typeof input.cwd === 'string' && input.cwd.startsWith('/') ? input.cwd : process.cwd();
  const search = tool === 'Glob' || tool === 'Grep';
  const targets: string[] = [];
  for (const f of fields) {
    const v = ti[f];
    if (v === undefined || v === null) {
      if (search) { targets.push(cwd); continue; }
      return deny(`minions pre-file hook got no ${f} for ${tool}; refusing the call.`);
    }
    if (typeof v !== 'string') return deny(`minions pre-file hook got a non-string ${f} for ${tool}; refusing the call.`);
    targets.push(v || cwd);
  }
  // An absolute Glob pattern names its own root: check the part before the first wildcard.
  if (tool === 'Glob' && typeof ti.pattern === 'string' && ti.pattern.startsWith('/')) {
    const fixed = ti.pattern.split('/').filter((_, i, a) => !a.slice(0, i + 1).some((x) => /[*?[{]/.test(x))).join('/');
    targets.push(fixed || '/');
  }
  const guard = g ?? stateGuard();
  const hit = targets.find((t) => protectedStatePath(t, cwd, guard, { ancestor: search }));
  if (hit !== undefined) {
    return deny(`Workers may not ${writes ? 'write' : 'read or search'} the minions runtime state (${JSON.stringify(hit.slice(0, 160))}): the runtime DB, backlog, briefs and results are the coordinator's, and the mounted secrets are read only by minions itself. `
      + 'Use `minions work brief` / `minions work submit` for your lease; keep temporary files in your scratch dir.');
  }
  return { reason: `allow: ${tool} from a subagent (outside the runtime state)` };
}

// ---------------------------------------------------------------- drain (PreToolUse, every tool)

/** Tool calls a leased worker may make freely after the first drain notice, before it is restricted. */
export const DRAIN_GRACE_CALLS = 10;
const DRAIN_READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite']);
/**
 * The upgrade-drain Bash check (task-3.9): a strict allowlist of whole command forms. Anything it does
 * not recognize is denied; shell grammar beyond these forms is never interpreted.
 *
 * A line without a newline is one or more simple commands joined only by `&&`, optionally starting with
 * `cd <path> &&`. Words are plain (`[A-Za-z0-9_./:=@%+,-]`), single-quoted (no newline), or double-quoted
 * without `$`, a backtick, `\` or a newline; adjacent parts join into one word. Any other character
 * outside quotes is denied, so substitutions, expansions, globs, `;`, `<`, `>`, `!`, `#`, tabs and
 * newlines never reach a shell. A simple command may end with the exact tokens `>/dev/null` and `2>&1`,
 * then `| head -<n>` or `| tail -<n>`. The command name must be a plain word and one of:
 *
 * - `git [-C <path>] [--no-pager] <sub>` with `status|log|diff|show|rev-parse` (no `--ou…` argument,
 *   which git expands to `--output=<file>`), `branch` (no args or one of `--show-current -a -r --list`),
 *   `add <paths|-A|-u>` and `commit -m <quoted message>` (no other flags: no `--amend`, `-a`, `-c`).
 *   `git -c` is denied (core.fsmonitor, core.pager and aliases run commands).
 * - `ls`, `cat <file>`, `pwd`, `echo`, and `minions work submit|brief <lease> [--role <r>] --json`.
 *
 * A line with a newline must be one of three heredoc forms, matched structurally; the body is not parsed:
 * - `[cd <path> && ]minions work submit <lease> [--role <r>] --json <<'RESULT'\n<body>\nRESULT[\n]`,
 *   with no body line exactly `RESULT` (the worker result contract).
 * - `[cd <path> && ][git add … && ]git commit -m "$(cat <<'EOF'\n<body>\nEOF\n)"` and nothing after; no
 *   body line may start with `EOF` (inside `$( )` bash also ends the body at a line like `EOF)`).
 * - `[cd <path> && ][git add … && ]git commit -F - <<'EOF'\n<body>\nEOF[\n]`, no body line exactly `EOF`.
 * The delimiters are single-quoted, so the shell never expands the body.
 *
 * This drain is a cooperative safeguard, not a sandbox: allowed git commands can run programs set in
 * repo config/attributes (core.fsmonitor, diff.external, filter/textconv drivers, commit hooks), and
 * `git -C <path>` or `cd <path>` can point at a repo with pre-staged config. This residual is accepted
 * as the same trust class as worker code already running.
 */
interface ShellWord { text: string; quoted: boolean }
type ShellToken = { kind: 'and' | 'pipe' } | { kind: 'redirect'; text: string } | { kind: 'word'; word: ShellWord };

const PLAIN_CHAR = /^[A-Za-z0-9_./:=@%+,-]$/;
const DRAIN_REDIRECTS = ['2>&1', '>/dev/null'];

function drainTokens(line: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  const boundary = (n: number) => n === line.length || line[n] === ' ';
  let i = 0;
  while (i < line.length) {
    if (line[i] === ' ') { i++; continue; }
    if (line.startsWith('&&', i)) { tokens.push({ kind: 'and' }); i += 2; continue; }
    if (line[i] === '|' && boundary(i + 1)) { tokens.push({ kind: 'pipe' }); i++; continue; }
    const redirect = DRAIN_REDIRECTS.find((r) => line.startsWith(r, i) && boundary(i + r.length));
    if (redirect) { tokens.push({ kind: 'redirect', text: redirect }); i += redirect.length; continue; }
    let text = '';
    let quoted = false;
    const start = i;
    while (i < line.length) {
      const c = line[i]!;
      if (c === "'" || c === '"') {
        const end = line.indexOf(c, i + 1);
        if (end < 0) return null;
        const body = line.slice(i + 1, end);
        if (body.includes('\n') || (c === '"' && /[$`\\]/.test(body))) return null;
        text += body; quoted = true; i = end + 1;
      } else if (PLAIN_CHAR.test(c)) { text += c; i++; }
      else break;
    }
    if (i === start || !(boundary(i) || line.startsWith('&&', i))) return null;
    tokens.push({ kind: 'word', word: { text, quoted } });
  }
  return tokens;
}

/** A newline-free line as its `&&`-joined simple commands (words; `tail` when redirects or a pipe follow), or null. */
function drainChain(line: string): { words: ShellWord[]; tail: boolean }[] | null {
  if (line.includes('\n')) return null;
  const tokens = drainTokens(line);
  if (!tokens) return null;
  const commands: { words: ShellWord[]; tail: boolean }[] = [];
  let k = 0;
  for (;;) {
    const words: ShellWord[] = [];
    while (tokens[k]?.kind === 'word') words.push((tokens[k++] as { word: ShellWord }).word);
    if (!words.length) return null;
    const seen = new Set<string>();
    let tail = false;
    for (let t = tokens[k]; t?.kind === 'redirect'; t = tokens[++k]) {
      if (seen.has(t.text)) return null;
      seen.add(t.text); tail = true;
    }
    if (tokens[k]?.kind === 'pipe') {
      const [cmd, count] = [tokens[k + 1], tokens[k + 2]];
      if (cmd?.kind !== 'word' || count?.kind !== 'word' || cmd.word.quoted || count.word.quoted) return null;
      if (!['head', 'tail'].includes(cmd.word.text) || !/^-[1-9][0-9]{0,5}$/.test(count.word.text)) return null;
      k += 3; tail = true;
    }
    commands.push({ words, tail });
    if (k === tokens.length) return commands;
    if (tokens[k]!.kind !== 'and') return null;
    k++;
  }
}

const DRAIN_GIT_READ = new Set(['status', 'log', 'diff', 'show', 'rev-parse']);
const DRAIN_GIT_BRANCH_ARGS = new Set(['--show-current', '-a', '-r', '--list']);

/** `git` with at most one `-C <path>` and one `--no-pager`: the index of the subcommand word, or -1. Other global options (`-c`) are denied. */
function gitSubcommandAt(words: ShellWord[]): number {
  let i = 1;
  let cd = false;
  let pager = false;
  for (;;) {
    const w = words[i];
    if (!w || w.quoted) return -1;
    if (w.text === '-C' && !cd && words[i + 1]) { cd = true; i += 2; }
    else if (w.text === '--no-pager' && !pager) { pager = true; i++; }
    else return w.text.startsWith('-') ? -1 : i;
  }
}

const isGitCommit = (words: ShellWord[]) => words[0]?.text === 'git' && !words[0].quoted && gitSubcommandAt(words) === words.length - 1 && words.at(-1)!.text === 'commit';

function drainGitOk(words: ShellWord[]): boolean {
  const at = gitSubcommandAt(words);
  if (at < 0) return false;
  const sub = words[at]!.text;
  const args = words.slice(at + 1);
  // git expands unambiguous long-option prefixes: `--ou`, `--outp` all mean `--output=<file>`.
  if (DRAIN_GIT_READ.has(sub)) return !args.some((a) => a.text.startsWith('--ou'));
  if (sub === 'branch') return args.length === 0 || (args.length === 1 && DRAIN_GIT_BRANCH_ARGS.has(args[0]!.text));
  if (sub === 'add') {
    const dashdash = args.findIndex((a) => a.text === '--');
    return (dashdash < 0 ? args : args.slice(0, dashdash)).every((a) => a.text === '-A' || a.text === '-u' || !a.text.startsWith('-'));
  }
  if (sub === 'commit') return args.length === 2 && args[0]!.text === '-m' && !args[0]!.quoted && args[1]!.quoted;
  return false;
}

/** `minions work submit|brief <lease> [--role <r>] --json`. */
function drainMinionsOk(words: ShellWord[], verbs: string[]): boolean {
  const [, work, verb, lease, ...rest] = words.map((w) => (w.quoted ? '' : w.text));
  if (work !== 'work' || !verbs.includes(verb ?? '') || !/^[A-Za-z0-9_-]+$/.test(lease ?? '')) return false;
  const tail = rest.join(' ');
  return tail === '--json' || /^--role [a-z-]+ --json$/.test(tail);
}

/** One simple command at `pos` of `total` in an `&&` chain. */
function drainCommandOk(words: ShellWord[], pos: number, total: number): boolean {
  const name = words[0]!;
  if (name.quoted) return false;
  switch (name.text) {
    case 'cd': return pos === 0 && total > 1 && words.length === 2;
    case 'pwd': return words.length === 1;
    case 'cat': return words.length === 2;
    case 'ls': case 'echo': return true;
    case 'git': return drainGitOk(words);
    case 'minions': return drainMinionsOk(words, ['submit', 'brief']);
    default: return false;
  }
}

/**
 * The head line of a heredoc form (before ` <<'…'`): `[cd <path> && ]` then, for commit forms, `git add …`
 * commands, then the final command, which `last` checks. No redirects or pipes anywhere.
 */
function drainHeredocHead(head: string, last: (words: ShellWord[]) => boolean, adds: boolean): boolean {
  const chain = drainChain(head);
  if (!chain || chain.some((c) => c.tail)) return false;
  return chain.every(({ words }, pos) => {
    if (pos === chain.length - 1) return last(words);
    if (words[0]!.text === 'cd' && !words[0]!.quoted) return drainCommandOk(words, pos, chain.length);
    return adds && words[0]!.text === 'git' && !words[0]!.quoted && words[gitSubcommandAt(words)]?.text === 'add' && drainGitOk(words);
  });
}

/** The body lines of a heredoc closed by `delim` on its own line (plus an optional final newline), or null. */
function heredocBody(rest: string, delim: string): string[] | null {
  const lines = rest.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.pop() !== delim) return null;
  return lines.includes(delim) ? null : lines;
}

const SUBMIT_OPEN = " <<'RESULT'";
const COMMIT_MESSAGE_OPEN = ` -m "$(cat <<'EOF'`;
const COMMIT_FILE_OPEN = " -F - <<'EOF'";

/**
 * True for Bash lines that only commit, inspect, or submit the result (see the allowlist above).
 * Decisions (task-3.9): unknown forms are denied; `git -c` is denied; `git -C <path>` is allowed (workers
 * use it instead of `cd`); `git commit --amend` is denied (it rewrites a commit that may already be recorded).
 */
export function drainSafeBash(command: string): boolean {
  const nl = command.indexOf('\n');
  if (nl < 0) {
    const chain = drainChain(command);
    return !!chain && chain.every(({ words }, pos) => drainCommandOk(words, pos, chain.length));
  }
  const first = command.slice(0, nl);
  const rest = command.slice(nl + 1);
  if (first.endsWith(SUBMIT_OPEN)) {
    return drainHeredocHead(first.slice(0, -SUBMIT_OPEN.length), (w) => w[0]?.text === 'minions' && !w[0].quoted && drainMinionsOk(w, ['submit']), false)
      && heredocBody(rest, 'RESULT') !== null;
  }
  if (first.endsWith(COMMIT_MESSAGE_OPEN)) {
    if (!drainHeredocHead(first.slice(0, -COMMIT_MESSAGE_OPEN.length), isGitCommit, true)) return false;
    const lines = rest.split('\n');
    if (lines.pop() !== ')"' || lines.pop() !== 'EOF') return false;
    return !lines.some((l) => l.startsWith('EOF'));
  }
  if (first.endsWith(COMMIT_FILE_OPEN)) {
    return drainHeredocHead(first.slice(0, -COMMIT_FILE_OPEN.length), isGitCommit, true) && heredocBody(rest, 'EOF') !== null;
  }
  return false;
}

const drainAllowed = (tool: string, ti: Record<string, unknown>): boolean =>
  DRAIN_READ_ONLY_TOOLS.has(tool) || /Handback$/.test(tool) || (tool === 'Bash' && typeof ti.command === 'string' && drainSafeBash(ti.command));

/** How a drain notice is worded (D10): by the role's contract variant, and whether the role commits at all. */
export interface DrainVariant { contract: RoleContract; commits: boolean }
const BUILTIN_DRAIN_VARIANTS: Record<BuiltinLeaseRole, DrainVariant> = {
  engineer: { contract: 'producer', commits: true },
  tester: { contract: 'verifier', commits: true },
  reviewer: { contract: 'gate', commits: false },
};
const builtinDrainVariant = (role: string): DrainVariant | undefined => (Object.hasOwn(BUILTIN_DRAIN_VARIANTS, role) ? BUILTIN_DRAIN_VARIANTS[role as BuiltinLeaseRole] : undefined);

/** What the worker is told on its first tool call after a drain request, by contract variant (a role name of a built-in is accepted too). */
export function drainNotice(variant: DrainVariant | RoleContract | LeaseRole, reason: string): string {
  const v: DrainVariant = typeof variant !== 'string' ? variant
    : builtinDrainVariant(variant) ?? { contract: variant as RoleContract, commits: variant !== 'gate' };
  const head = reason === 'upgrade' ? 'Upgrade pending' : `Drain requested (${reason})`;
  const what = v.contract === 'gate'
    ? `${head}: stop the review now. You have nothing to commit: return a partial WorkerResult right away (findings so far; the remaining review work in findings and nextAction). The review reruns later at the same head.`
    : !v.commits
      ? `${head}: stop now. Your role does not commit: return a partial WorkerResult right away (what you found so far; the remaining work in findings and nextAction).`
      : v.contract === 'verifier'
        ? `${head}: reach a safe checkpoint now. If you changed tests, commit them on your branch (message prefix \`wip:\`); if you have nothing to commit, return a partial WorkerResult right away. List the remaining testing in findings and nextAction.`
        : `${head}: reach a safe checkpoint now. Commit work in progress on your branch (message prefix \`wip:\`), then return a partial WorkerResult that lists the remaining work.`;
  return `${what} Never discard uncommitted changes (no reset, checkout, restore, clean or stash). After about ${DRAIN_GRACE_CALLS} more tool calls only read-only tools, git status|log|diff|show|rev-parse, git add <paths|-A|-u>, git commit -m "<quoted msg>" or the $(cat <<'EOF' … EOF) / -F - <<'EOF' forms (no --amend, no -a), cd <path> && …, and minions work submit|brief <lease> [--role <r>] --json are allowed.`;
}

const addContext = (text: string, reason: string): HookOutput => ({
  stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } }), reason,
});

/** How much of a subagent transcript is searched for its lease marker (the brief is the first message). */
const TRANSCRIPT_HEAD_BYTES = 256 * 1024;

/**
 * The subagent's own transcript: Claude Code keeps it at <session dir>/<session id>/subagents/agent-<agent_id>.jsonl
 * next to the main transcript (`transcript_path`); an `agent_transcript_path` or a `transcript_path`
 * already naming the agent is used as is.
 */
function agentTranscriptPaths(inp: Record<string, unknown>, agentId: string): string[] {
  const out: string[] = [];
  if (typeof inp.agent_transcript_path === 'string') out.push(inp.agent_transcript_path);
  const tp = typeof inp.transcript_path === 'string' ? inp.transcript_path : '';
  if (tp && /^[A-Za-z0-9_-]+$/.test(agentId)) {
    if (basename(tp).includes(agentId)) out.push(tp);
    else out.push(join(dirname(tp), basename(tp, '.jsonl'), 'subagents', `agent-${agentId}.jsonl`));
  }
  return out;
}

function readHead(path: string, max: number): string {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(max);
    return buf.subarray(0, readSync(fd, buf, 0, max, 0)).toString('utf8');
  } finally { closeSync(fd); }
}

/**
 * The active lease(s) of the worker's role a delivered drain notice belongs to: the only one, else the
 * one whose `minions-lease:` marker is in the subagent's transcript, else (conservatively) all of them.
 */
export function noticeLeases<L extends { id: string }>(candidates: L[], inp: Record<string, unknown>, agentId: string): { leases: L[]; via: DrainNoticeVia } {
  if (candidates.length === 1) return { leases: candidates, via: 'only' };
  for (const p of agentTranscriptPaths(inp, agentId)) {
    let text: string;
    try { text = readHead(p, TRANSCRIPT_HEAD_BYTES); } catch { continue; }
    const ids = new Set([...text.matchAll(MARKER)].map((m) => m[1]!));
    const hit = candidates.filter((l) => ids.has(l.id));
    if (hit.length) return { leases: hit, via: 'transcript' };
  }
  return { leases: candidates, via: 'role' };
}

/**
 * PreToolUse(every tool) drain hook; the plugin runs it only while the drain flag file exists. It acts
 * only on minions worker subagents (hook input `agent_id` + a `minions:<role>` `agent_type`) while an
 * active lease of that role exists: the first call gets the checkpoint notice as context, then after
 * DRAIN_GRACE_CALLS everything but read-only tools, the Handback tool, and allowlisted Bash commands
 * is denied (see `drainSafeBash` for the allowlist). The coordinator (no agent_id), other subagents and
 * unleased sessions are always allowed. An error allows the call, except for a minions worker during a
 * drain, which is restricted (fails closed).
 */
export async function drainHook(input: unknown, load: DrainLoader): Promise<HookOutput> {
  const inp = isObj(input) ? input : {};
  const agentId = typeof inp.agent_id === 'string' ? inp.agent_id : '';
  const agentType = typeof inp.agent_type === 'string' ? inp.agent_type : '';
  const tool = typeof inp.tool_name === 'string' ? inp.tool_name : '';
  const ti = isObj(inp.tool_input) ? inp.tool_input : {};
  if (!agentId || !WORKER_TYPE.test(agentType)) return { reason: `allow: not a minions worker (${agentId ? agentType || 'unknown type' : 'main thread'})` };
  try {
    const { db, config } = await load();
    const drain = db.drain();
    if (!drain) return { reason: 'allow: no drain requested' };
    const name = agentType.slice('minions:'.length);
    // A registered role is resolved by the config; otherwise (config unreadable, or the role no longer registered) the lease roles decide: `<r>-deep` runs under an `<r>` lease.
    const def = config ? agentTypeRole(config, agentType) : undefined;
    const active = db.activeLeases();
    // Role names never end in `-deep`, so a `-deep` type without the config runs under its base role's lease.
    const role = def?.name ?? (name.endsWith(DEEP_SUFFIX) ? name.slice(0, -DEEP_SUFFIX.length) : name);
    const roleLeases = active.filter((l) => (l.role as string) === role);
    if (!roleLeases.length) return { reason: `allow: no active ${role} lease` };
    // Unknown contract (config unreadable, project role): the verifier wording covers both "commit" and "nothing to commit".
    const variant: DrainVariant = def ? { contract: def.contract, commits: def.commits } : builtinDrainVariant(role) ?? { contract: 'verifier', commits: true };
    const hits = db.drainHit(drain.eventId, agentId);
    if (hits === 1) {
      // Only on delivery (an agent's first call of this drain): tie the notice to its lease (task-3.10).
      let noted: string;
      try {
        const { leases, via } = noticeLeases(roleLeases, inp, agentId);
        for (const l of leases) db.recordDrainNotice(l, { eventId: drain.eventId, agentId, agentType, tool, via });
        noted = `lease ${leases.map((l) => l.id).join(',')} via ${via}`;
      } catch (e) { noted = `notice not recorded: ${(e as Error).message}`; }
      return addContext(drainNotice(variant, drain.reason), `context: drain notice to ${agentType} ${agentId} (${noted})`);
    }
    if (hits <= DRAIN_GRACE_CALLS + 1 || drainAllowed(tool, ti)) return { reason: `allow: ${agentType} ${agentId} ${tool} during drain (call ${hits})` };
    return deny(`Drain in progress (${drain.reason}): git status|log|diff|show|rev-parse, git add <paths|-A|-u>, git commit -m "<quoted msg>" or the $(cat <<'EOF' … EOF) / -F - <<'EOF' forms, cd <path> && …, and minions work submit|brief are allowed. ` +
      'Commit work in progress (`wip:`), then return a partial WorkerResult listing the remaining work. Uncommitted changes are never discarded.');
  } catch (e) {
    if (drainAllowed(tool, ti)) return { reason: `allow: ${tool} (drain state unreadable: ${(e as Error).message})` };
    return deny(`minions could not read the drain state (${(e as Error).message}); while a drain is pending git status|log|diff|show|rev-parse, git add <paths|-A|-u>, git commit, cd <path> && …, and minions work submit|brief are allowed. Commit work in progress (\`wip:\`) and return a partial WorkerResult.`);
  }
}

async function readStdin(timeoutMs = 5000): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    let data = '';
    const t = setTimeout(() => { process.stdin.pause(); resolve(data); }, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d: string) => (data += d));
    process.stdin.on('end', () => { clearTimeout(t); resolve(data); });
    process.stdin.on('error', () => { clearTimeout(t); resolve(data); });
  });
}

export type HookKind = 'session-start' | 'turn-start' | 'turn-end' | 'stop' | 'pre-agent' | 'pre-telegram' | 'pre-bash' | 'pre-file' | 'pre-ssh' | 'pre-read' | 'permission-request' | 'drain' | 'prompt';

/** Set by the dispatcher in a headless worker's environment (docs/design/autonomy.md Decision 1). */
export const WORKER_LEASE_ENV = 'MINIONS_WORKER_LEASE';
export const WORKER_ROLE_ENV = 'MINIONS_WORKER_ROLE';

/**
 * A headless worker (`claude -p --agent minions:<role>`) is its own main thread, so its hook inputs carry no
 * `agent_id`. Its lease marker stands in for one: every guard then treats it as the worker it is, never as the
 * coordinator. Inputs that already name a subagent are unchanged.
 */
export function asWorkerInput(input: unknown, env: NodeJS.ProcessEnv = process.env): unknown {
  const lease = env[WORKER_LEASE_ENV];
  if (!lease || !isObj(input) || (input.agent_id !== undefined && input.agent_id !== null)) return input;
  const role = env[WORKER_ROLE_ENV];
  return { ...input, agent_id: `headless-${lease}`, ...(role ? { agent_type: `minions:${role}` } : {}) };
}

/** Hooks that allow on unreadable input or an internal error (the others fail closed). */
const failsOpen = (kind: HookKind) => kind === 'stop' || kind === 'drain' || kind === 'pre-ssh' || kind === 'prompt' || kind === 'session-start' || kind === 'turn-start' || kind === 'turn-end' || kind === 'permission-request';

/** Entry point for `minions hook stop|pre-agent|pre-telegram|drain`: reads stdin, prints the decision, never throws, exits 0. */
export async function runHook(kind: HookKind, load: HookLoader | DrainLoader | SshLoader | NoticesLoader | PermissionRequestLoader, stdinText?: string): Promise<HookOutput> {
  let out: HookOutput;
  try {
    const text = stdinText ?? (await readStdin());
    let input: unknown = {};
    let parseError: string | undefined;
    try { input = text.trim() ? JSON.parse(text) : {}; } catch (e) { parseError = (e as Error).message; }
    if (parseError) {
      out = failsOpen(kind) ? { reason: `allow: unreadable hook input (${parseError})` } : deny(`minions could not parse the hook input (${parseError}).`);
    } else {
      if (kind !== 'stop') input = asWorkerInput(input);
      out = kind === 'session-start' ? { reason: `allow: ${await markReady(runtimePaths()) ? 'coordinator ready' : 'not a coordinator launch'}` }
        : kind === 'turn-start' ? { reason: `allow: ${await markTurnStart(runtimePaths()) ? 'turn started' : 'not a coordinator launch'}` }
        : kind === 'turn-end' ? { reason: `allow: ${await markTurnEnd(runtimePaths()) ? 'turn ended' : 'no turn of this launch'}` }
        : kind === 'prompt' ? await promptNoticesHook(load as NoticesLoader) : kind === 'drain' ? await drainHook(input, load as DrainLoader) : kind === 'pre-telegram' ? preTelegramHook(input) : kind === 'pre-bash' ? preBashHook(input) : kind === 'pre-file' ? preFileHook(input)
        : kind === 'pre-read' ? preReadHook(input) : kind === 'permission-request' ? await permissionRequestHook(input, load as PermissionRequestLoader)
        : kind === 'pre-ssh' ? preSshHook(input, (await (load as SshLoader)()).sshHosts)
        : kind === 'stop' ? await stopHook(input, load as HookLoader) : preAgentHook(input);
    }
  } catch (e) {
    out = failsOpen(kind) ? { reason: `allow: internal error (${(e as Error).message})` } : deny(`minions hook failed (${(e as Error).message}).`);
  }
  hookLog(`${kind} ${out.reason}`);
  if (out.stdout) process.stdout.write(out.stdout + '\n');
  return out;
}
