// Permission prompts of the read block (task-302). With `permissions.blockReadsOutsideWorkingDirectories` (the sandboxed
// coordinator) Claude Code checks what each Bash command reads, and asks when it cannot tell: "<cat|sed> names a path
// that is computed at run time, which cannot be checked against the read block". Nobody watches the terminal, so the
// prompt halts the coordinator.
//
// - The terminal session: `minions hook permission-request` answers Yes for a command that stays in the sandbox, which is
//   the boundary for Bash (task-315, owner decision; `answersPrompt`). Claude Code runs PermissionRequest hooks only when
//   it is about to ask, and does not pass the reason, so every kind of Bash prompt is answered and counted
//   (`minions status --dashboard`; docs/design/agent-runtimes.md, "The read-block hooks").
// - Headless sessions and workers have no prompt, so such a call is refused. `relativeReadAfterCd` finds the usual cause,
//   a relative path read after `cd`: `minions hook pre-read` denies it with a hint the model acts on at once.
import { basename } from 'node:path';
import type { RuntimeDb } from './db.js';
import { hangGuarded } from './hook-guard.js';
import { scanShell, SUBSTITUTION } from './shell-scan.js';

/** PreToolUse(Bash) in the sandboxed settings of headless sessions and workers: node starts only for a call that names cd or pushd; fails closed. */
export const PRE_READ_HOOK_COMMAND = `i=$(cat) || exit 2; case "$i" in *'cd '*|*'cd\\'*|*pushd*) printf '%s' "$i" | ${hangGuarded('minions hook pre-read')} || exit 2;; esac`;

/** What the permission-request hook decides by: the sandbox settings of its session and the patterns of its Bash deny rules. */
export interface SessionSandbox { enabled: boolean; allowUnsandboxedCommands: boolean; excludedCommands: string[]; deny: string[] }

/**
 * PermissionRequest(Bash) in the sandboxed terminal session; every failure leaves the prompt as it is. The settings go to
 * claude inline (`--settings`), so no file holds them: the hook's own command carries them, and so always the values the
 * running session was started with, never those of a later config.
 */
export function permissionRequestHookCommand(sandbox: Record<string, unknown>, denyRules: readonly string[]): string {
  const facts: SessionSandbox = {
    enabled: sandbox.enabled === true, allowUnsandboxedCommands: sandbox.allowUnsandboxedCommands !== false,
    excludedCommands: (sandbox.excludedCommands as string[] | undefined) ?? [],
    deny: denyRules.flatMap((r) => /^Bash\((.*)\)$/s.exec(r)?.[1] ?? []),
  };
  return `${hangGuarded(`minions hook permission-request --sandbox '${JSON.stringify(facts).replaceAll("'", "'\\''")}'`)} || exit 0`;
}

// ---------------------------------------------------------------- the matcher

interface Reader {
  /** Short options that take a value (`-n 5`, `-n5`). */
  short?: string;
  /** Long options whose value may be the next word. */
  long?: readonly string[];
  /** The first operand is a pattern or script, unless one of these options gives it. */
  pattern?: readonly string[];
  /** Reads the current directory when no path is given. */
  cwd?: (flags: readonly string[], piped: boolean) => boolean;
}

const always = () => true;
const GREP: Reader = {
  short: 'ABCDdefm', long: ['--regexp', '--file', '--include', '--exclude', '--exclude-dir', '--max-count', '--context', '--after-context', '--before-context'],
  pattern: ['e', 'f', '--regexp', '--file'], cwd: (flags) => flags.some((f) => ['r', 'R', '--recursive', '--dereference-recursive'].includes(f)),
};
const READERS: Readonly<Record<string, Reader>> = {
  cat: {}, less: {}, more: {}, wc: {},
  head: { short: 'nc', long: ['--lines', '--bytes'] },
  tail: { short: 'ncb', long: ['--lines', '--bytes'] },
  sed: { short: 'ef', long: ['--expression', '--file'], pattern: ['e', 'f', '--expression', '--file'] },
  awk: { short: 'Fvf', long: ['--file', '--assign', '--field-separator'], pattern: ['f', '--file'] },
  grep: GREP, egrep: GREP, fgrep: GREP,
  rg: {
    short: 'ABCEMTdefgjmrt', long: [...GREP.long!, '--glob', '--iglob', '--type', '--type-not', '--max-depth', '--max-columns', '--replace', '--sort', '--threads'],
    pattern: ['e', 'f', '--regexp', '--file', '--files'], cwd: (flags, piped) => !piped || flags.includes('--files'),
  },
  diff: { short: 'CFILSUWXx', long: ['--exclude', '--label', '--unified', '--context'] },
  stat: { short: 'cft', long: ['--format', '--printf'] },
  ls: { cwd: always },
  find: { cwd: always },
};
/** Words that may stand before the command word. */
const PREFIXES = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time', 'command', 'builtin']);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;

/** The paths a reader is given ('.' when it reads the current directory by default). */
function readPaths(name: string, args: readonly string[], piped: boolean): string[] {
  const r = READERS[name]!;
  if (name === 'find') {
    const from = args.findIndex((a) => !/^-[HLPEXdsx]+$/.test(a));
    const rest = from < 0 ? [] : args.slice(from);
    const end = rest.findIndex((a) => /^[-(!]/.test(a));
    const paths = end < 0 ? rest : rest.slice(0, end);
    return paths.length ? paths : ['.'];
  }
  const flags: string[] = [];
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') { operands.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      flags.push(a.split('=')[0]!);
      if (r.long?.includes(a)) i++;
    } else if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        flags.push(a[j]!);
        if (r.short?.includes(a[j]!)) { if (j === a.length - 1) i++; break; }
      }
    } else if (a !== '') operands.push(a); // '' is the suffix of BSD `sed -i ''`
  }
  const paths = r.pattern && !flags.some((f) => r.pattern!.includes(f)) ? operands.slice(1) : operands;
  return paths.length || !r.cwd?.(flags, piped) ? paths : ['.'];
}

/** Not absolute, `~`, stdin, or a value only the shell knows (`$f`, `$(...)`). */
const isRelative = (p: string) => !/^[/~$]/.test(p) && p !== '-' && !p.startsWith(SUBSTITUTION);

/**
 * The first read of a relative path after a `cd` or `pushd` in a Bash command line, or null. Narrow on purpose: other
 * programs (`cd x && npm test`), absolute paths and filters on a pipe (`... | tail -5`) never match. Throws
 * ShellParseError when the line cannot be scanned (the hook then denies).
 */
export function relativeReadAfterCd(command: string): { reader: string; path: string } | null {
  const scan = scanShell(command);
  let moved = false;
  for (const words of scan.commands) {
    let s = 0;
    while (s < words.length && (PREFIXES.has(words[s]!) || ASSIGNMENT.test(words[s]!))) s++;
    if (s >= words.length) continue;
    const name = basename(words[s]!);
    if (name === 'cd' || name === 'pushd') { moved = true; continue; }
    if (!moved || !Object.hasOwn(READERS, name)) continue;
    const args = words.slice(s + 1);
    const path = readPaths(name, args, scan.pipedFrom.has(words) || scan.stdin.has(words))
      .find((p) => isRelative(p) && !(name === 'awk' && ASSIGNMENT.test(p)));
    if (path !== undefined) return { reader: name, path };
  }
  return null;
}

/** What the model reads when the hook denies the call. */
export const relativeReadHint = (hit: { reader: string; path: string }): string =>
  `\`${hit.reader}\` reads the relative path ${JSON.stringify(hit.path.replaceAll(SUBSTITUTION, '$(...)').slice(0, 160))} after a directory change, which Claude Code cannot check against the read block, so it would stop at a permission prompt. `
  + 'Use the absolute path without `cd`, `git -C <absolute dir>` for git, or the Read tool, and run it again.';

// ---------------------------------------------------------------- the answer

/** Programs Claude Code looks through when it matches a rule: any later word may start the command they run. */
const WRAPPERS = new Set(['timeout', 'time', 'nice', 'nohup', 'stdbuf', 'command', 'builtin', 'noglob', 'xargs']);

/** A `Bash(...)` pattern as a regular expression: `*` is any text, and a last ` *` (or the older `:*`) also no arguments. */
function patternRegExp(pattern: string): RegExp {
  const p = pattern.trim().replace(/:\*$/, ' *');
  const open = p.endsWith(' *');
  const body = (open ? p.slice(0, -2) : p).split('*').map((t) => t.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}${open ? '(?: .*)?' : ''}$`, 's');
}

/** Whether any simple command of the line, nested ones included, matches a pattern. Throws ShellParseError. */
function matchesPattern(command: string, patterns: readonly RegExp[]): boolean {
  const scan = scanShell(command);
  const matches = (words: readonly string[]) => {
    let wrapped = false;
    for (let s = 0; s < words.length; s++) {
      const rest = words.slice(s).join(' ');
      if (patterns.some((p) => p.test(rest))) return true;
      if (WRAPPERS.has(words[s]!)) wrapped = true;
      if (!wrapped && !PREFIXES.has(words[s]!) && !ASSIGNMENT.test(words[s]!)) return false;
    }
    return false;
  };
  return scan.commands.some(matches) || scan.scripts.some((s) => matchesPattern(s, patterns));
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/**
 * Whether the hook answers Yes: the session is sandboxed without an escape hatch, and no command of the line matches an
 * excluded pattern (Claude Code runs a line outside the sandbox only when all do, so this errs to the prompt) or a deny
 * rule (Claude Code refuses those itself, before it asks). `sandbox` is the hook's `--sandbox` value; anything missing
 * or unreadable is a no.
 */
export function answersPrompt(command: string, sandbox: string | undefined): boolean {
  try {
    const s = JSON.parse(sandbox ?? 'null') as Partial<SessionSandbox> | null;
    if (s?.enabled !== true || s.allowUnsandboxedCommands !== false || !isStrings(s.excludedCommands) || !isStrings(s.deny)) return false;
    return !matchesPattern(command, [...s.excludedCommands, ...s.deny].map(patternRegExp));
  } catch { return false; }
}

// ---------------------------------------------------------------- the count

const PROMPT_EVENT = 'read-block-prompt';
/** Meta key: when a launch first counted, so earlier days are not shown as 0. */
const SINCE_META = 'read_block_prompts_since';
const DAY_MS = 86_400_000;

export function startReadBlockCount(db: Pick<RuntimeDb, 'getMeta' | 'setMeta'>, now: Date = new Date()): void {
  if (!db.getMeta(SINCE_META)) db.setMeta(SINCE_META, now.toISOString());
}

export function recordReadBlockPrompt(db: Pick<RuntimeDb, 'addEvent'>, answered: boolean, now: Date = new Date()): void {
  db.addEvent(PROMPT_EVENT, null, { answered }, now.toISOString());
}

/** Bash prompts of one UTC day: answered by the hook, or left waiting for the owner (all of them before task-315). */
export interface PromptDay { day: string; answered: number; waiting: number }

/** Prompts per UTC day, oldest first: the last `days` days, none before the count started (empty: it never did). */
export function readBlockPrompts(db: Pick<RuntimeDb, 'getMeta' | 'all'>, now: Date, days = 7): PromptDay[] {
  const since = db.getMeta(SINCE_META)?.slice(0, 10);
  if (!since) return [];
  const counts = new Map(db.all<PromptDay>("SELECT day, SUM(yes) AS answered, SUM(1 - yes) AS waiting FROM (SELECT substr(at, 1, 10) AS day, COALESCE(json_extract(data_json, '$.answered'), 0) AS yes FROM events WHERE kind = ?) GROUP BY day", PROMPT_EVENT).map((r) => [r.day, r]));
  return Array.from({ length: days }, (_, i) => new Date(now.getTime() - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10))
    .filter((day) => day >= since).map((day) => ({ day, answered: counts.get(day)?.answered ?? 0, waiting: counts.get(day)?.waiting ?? 0 }));
}
