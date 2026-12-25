// Permission prompts of the read block (task-302). With `permissions.blockReadsOutsideWorkingDirectories` (the sandboxed
// coordinator) Claude Code checks what each Bash command reads, and asks when it cannot tell: "<cat|sed> names a path
// that is computed at run time, which cannot be checked against the read block". Nobody watches the terminal, so the
// prompt halts the coordinator.
//
// - `relativeReadAfterCd` finds the usual cause, a relative path read after `cd`: `minions hook pre-read` denies it with
//   a hint, which the model acts on at once. The read block itself is unchanged.
// - `minions hook permission-request` counts the prompts that still appear (Claude Code runs PermissionRequest hooks only
//   when it is about to ask, and does not pass the reason). It counts by a looser rule than the matcher, so a form the
//   matcher misses shows up in `minions status --dashboard`. The owner saw 2 such prompts on 2026-12-25, before the count.
import { basename } from 'node:path';
import type { RuntimeDb } from './db.js';
import { hangGuarded } from './hook-guard.js';
import { scanShell, SUBSTITUTION } from './shell-scan.js';

/** PreToolUse(Bash) in the sandboxed settings: node starts only for a call that names cd or pushd; fails closed. */
export const PRE_READ_HOOK_COMMAND = `i=$(cat) || exit 2; case "$i" in *'cd '*|*'cd\\'*|*pushd*) printf '%s' "$i" | ${hangGuarded('minions hook pre-read')} || exit 2;; esac`;
/** PermissionRequest(Bash) in the sandboxed terminal session: only counts, so every failure leaves the prompt as it is. */
export const PERMISSION_REQUEST_HOOK_COMMAND = `${hangGuarded('minions hook permission-request')} || exit 0`;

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

// ---------------------------------------------------------------- the count

const PROMPT_EVENT = 'read-block-prompt';
/** Meta key: when a launch first counted, so earlier days are not shown as 0. */
const SINCE_META = 'read_block_prompts_since';
const DAY_MS = 86_400_000;

/** A Bash prompt that the read block may have caused: the command changes directory or names something computed. */
export const maybeReadBlockPrompt = (command: string): boolean => /(^|[\s;&|({])(cd|pushd)\s/.test(command) || /[$`]/.test(command);

export function startReadBlockCount(db: Pick<RuntimeDb, 'getMeta' | 'setMeta'>, now: Date = new Date()): void {
  if (!db.getMeta(SINCE_META)) db.setMeta(SINCE_META, now.toISOString());
}

export function recordReadBlockPrompt(db: Pick<RuntimeDb, 'addEvent'>, now: Date = new Date()): void {
  db.addEvent(PROMPT_EVENT, null, undefined, now.toISOString());
}

/** Prompts per UTC day, oldest first: the last `days` days, none before the count started (empty: it never did). */
export function readBlockPrompts(db: Pick<RuntimeDb, 'getMeta' | 'all'>, now: Date, days = 7): { day: string; count: number }[] {
  const since = db.getMeta(SINCE_META)?.slice(0, 10);
  if (!since) return [];
  const counts = new Map(db.all<{ day: string; n: number }>('SELECT substr(at, 1, 10) AS day, COUNT(*) AS n FROM events WHERE kind = ? GROUP BY day', PROMPT_EVENT).map((r) => [r.day, r.n]));
  return Array.from({ length: days }, (_, i) => new Date(now.getTime() - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10))
    .filter((day) => day >= since).map((day) => ({ day, count: counts.get(day) ?? 0 }));
}
