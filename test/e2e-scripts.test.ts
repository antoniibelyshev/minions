// Guard against silent rot of the opt-in end-to-end script (task-193): it runs only by hand
// (`npm run e2e:host`), so a removed subcommand or option used to surface only when someone ran them. This reads every
// `minions` invocation in the scripts and resolves it against the real command tree, without running anything.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Command, Option } from 'commander';
import { buildProgram } from '../src/program.js';

const root = join(import.meta.dirname, '..');
const SCRIPTS = ['scripts/e2e-host.sh'];

/**
 * How the scripts call the CLI, in command position (line start, `$(`, after `;`, `|`, `&`): the installed bin, the
 * host shim, or a copied cli.js (`cx minions`: the old container form, kept so a stray one is still checked).
 */
const INVOCATION = /(?<=(?:^|\$\(|[;|&])[ \t]*)(?:"\$M2?"|"\$SHIM"|\bcx minions|\bnode "[^"]*\/cli\.js")[ \t]+/g;

/** Shell-ish words of one invocation, up to the end of the command (pipe, redirect, `)`, `;`, `&&`). */
function words(rest: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < rest.length) {
    while (rest[i] === ' ' || rest[i] === '\t') i++;
    if (i >= rest.length || /[|)<>;&\n]/.test(rest[i]!) || /^\d>/.test(rest.slice(i))) break;
    let w = '';
    while (i < rest.length && !/[\s|)<>;&]/.test(rest[i]!)) {
      const q = rest[i];
      if (q === '"' || q === "'") {
        const end = rest.indexOf(q, i + 1);
        w += rest.slice(i, end + 1);
        i = end + 1;
      } else w += rest[i++];
    }
    out.push(w);
  }
  return out;
}

interface Invocation { file: string; line: number; words: string[] }

function invocations(file: string, text: string): Invocation[] {
  const found: Invocation[] = [];
  text.split('\n').forEach((src, n) => {
    if (src.trimStart().startsWith('#')) return;
    for (const m of src.matchAll(INVOCATION)) found.push({ file, line: n + 1, words: words(src.slice(m.index + m[0].length)) });
  });
  return found;
}

const longs = (c: Command) => (c.options as readonly Option[]).map((o) => o.long).filter(Boolean);

/** Problems resolving one invocation against the command tree: an unknown subcommand or option. */
function problems(program: Command, words: string[]): string[] {
  let cmd = program;
  let i = 0;
  for (; i < words.length && /^[a-z][a-z0-9-]*$/.test(words[i]!); i++) {
    const sub = cmd.commands.find((c) => c.name() === words[i] || c.aliases().includes(words[i]!));
    if (!sub) break;
    cmd = sub;
  }
  const out: string[] = [];
  const next = words[i];
  if (cmd === program && !next?.startsWith('-')) out.push(`unknown command ${next ?? '(none)'}`);
  else if (cmd.commands.length && !cmd.registeredArguments.length && next !== undefined && /^[a-z][a-z0-9-]*$/.test(next)) out.push(`unknown subcommand ${cmd.name()} ${next}`);
  const known = new Set<string | undefined>(['--help']);
  for (let c: Command | null = cmd; c; c = c.parent) longs(c).forEach((l) => known.add(l));
  for (const w of words.slice(i)) {
    if (w === '--') break;
    if (w.startsWith('--') && !known.has(w.split('=')[0])) out.push(`unknown option ${w} for ${cmd.name()}`);
  }
  // `minions export` only writes a state backup now; the ref fetch moved to `minions pull`.
  if (cmd.name() === 'export' && cmd.parent === program && !words.includes('--state')) out.push('export without --state (use `minions pull`)');
  return out;
}

describe('e2e scripts use only existing minions commands (task-193)', () => {
  const program = buildProgram();
  const all = SCRIPTS.flatMap((f) => invocations(f, readFileSync(join(root, f), 'utf8')));

  it('finds the invocations of the script', () => {
    for (const f of SCRIPTS) expect(all.filter((v) => v.file === f).length).toBeGreaterThan(20);
  });

  it('every invocation resolves to an existing command and options', () => {
    const bad = all.flatMap((v) => problems(program, v.words).map((p) => `${v.file}:${v.line}: ${p} (minions ${v.words.join(' ')})`));
    expect(bad).toEqual([]);
  });

  it('clears the inherited runtime environment before it sets its own MINIONS_HOME (task-291)', () => {
    const text = readFileSync(join(root, 'scripts/e2e-host.sh'), 'utf8');
    expect(text).toMatch(/^unset \$\{!MINIONS_@\} CLAUDE_CONFIG_DIR CLAUDECODE$[\s\S]*^export MINIONS_HOME=/m);
  });

  it('flags removed commands and the removed export form', () => {
    expect(problems(program, ['telegram', 'install', '--json'])).toEqual(['unknown subcommand telegram install']);
    expect(problems(program, ['export', '--json'])).toEqual(['export without --state (use `minions pull`)']);
    expect(problems(program, ['config', 'show'])).toEqual(['unknown command config']);
    expect(problems(program, ['pull', '--no-ff-main', '--bogus'])).toEqual(['unknown option --bogus for pull']);
    expect(problems(program, ['pull', '--no-ff-main', '--json'])).toEqual([]);
    expect(problems(program, ['pull', '--ff-main'])).toEqual(['unknown option --ff-main for pull']);
  });

  it('splits words at pipes, redirects and command substitution ends', () => {
    expect(words('backlog create --title "Add greeting" --ac x --json)" | json')).toEqual(['backlog', 'create', '--title', '"Add greeting"', '--ac', 'x', '--json']);
    expect(words('upgrade --now --json >/dev/null 2>&1; rc=$?')).toEqual(['upgrade', '--now', '--json']);
    expect(words('doctor --json 2>"$e"')).toEqual(['doctor', '--json']);
  });
});
