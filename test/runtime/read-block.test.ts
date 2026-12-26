// Permission prompts of the read block (task-302): the pre-read hook, the answer to a prompt, their registration and the per-day count.
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { coordinatorSettings, hostPromptNote } from '../../src/runtime/coordinator.js';
import { collectDashboard, renderDashboard } from '../../src/runtime/dashboard.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { runHook } from '../../src/runtime/hooks.js';
import { PRE_READ_HOOK_COMMAND, readBlockPrompts, relativeReadAfterCd, startReadBlockCount } from '../../src/runtime/read-block.js';
import { defaults, ownerCheckout } from '../helpers.js';
import { tmp } from './fixtures.js';

const bash = (command: unknown) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
const noContext = async () => { throw new Error('no context'); };

describe('a relative path read after cd', () => {
  it.each([
    ['cd "x" && cat a.ts', 'cat', 'a.ts'],
    ['cd x; sed -n 1,5p src/a.ts', 'sed', 'src/a.ts'],
    ['pushd x && head docs/a.md', 'head', 'docs/a.md'],
    ['cd /abs/repo && tail -n 20 /abs/log b.log', 'tail', 'b.log'],
    ["cd x && grep -rn -A 3 'foo bar' src", 'grep', 'src'],
    ['cd x && rg --glob "*.ts" foo src/runtime', 'rg', 'src/runtime'],
    ["cd x && awk -F: '{print $1}' a.txt", 'awk', 'a.txt'],
    ['cd x && npm test && wc -l < /abs/b a.txt', 'wc', 'a.txt'],
    ['cd x\nfor f in a b; do cat src/$f; done', 'cat', 'src/$f'],
    ['cd x && echo "$(cat VERSION)"', 'cat', 'VERSION'],
    // The current directory is the relative path of these.
    ['cd x && ls -la', 'ls', '.'],
    ['cd x && find . -name a', 'find', '.'],
    ['cd x && rg foo', 'rg', '.'],
    ['cd x && grep -rn foo', 'grep', '.'],
  ])('is found: %s', (command, reader, path) => {
    expect(relativeReadAfterCd(command)).toEqual({ reader, path });
  });

  it.each([
    'cat a.ts',
    'cat /abs/path',
    'cat a.ts && cd x',
    'cd x && cat /abs/a.ts ~/b "$F"',
    "cd x && sed -n '1,5p' /abs/a.ts",
    "cd x && grep -rn -e foo --include '*.ts' /abs/src",
    'cd x && find /abs -name "*.ts"',
    'cd x && ls /abs',
    'cd x && npm run test:unit',
    'cd x && MINIONS_TEST_MAX_WORKERS=2 npm run test:unit 2>&1 | tail -20',
    "cd x && npm test | grep -E 'fail|pass' | head -n 5 | sed -n 1,5p | awk '{print $1}' | rg foo | wc -l",
    'git -C x show HEAD:src/a.ts',
    'cd x && git diff -- src/a.ts',
    'cd x && git commit -m "cd y && cat a.ts"',
    "cd x && minions work submit lease-1 --role engineer --json <<'RESULT'\ncat a.ts\nRESULT",
  ])('is not found: %s', (command) => {
    expect(relativeReadAfterCd(command)).toBeNull();
  });
});

describe('minions hook pre-read', () => {
  const decide = async (stdin: string) => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try { return (await runHook('pre-read', noContext, stdin)).stdout; } finally { write.mockRestore(); }
  };

  it('denies with what to do instead, and allows by saying nothing', async () => {
    const out = JSON.parse((await decide(bash('cd "x" && cat a.ts')))!).hookSpecificOutput;
    expect(out).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(out.permissionDecisionReason).toMatch(/`cat` reads the relative path "a\.ts" after a directory change.*absolute path.*`git -C <absolute dir>`.*Read tool/);
    expect(await decide(bash('cd x && npm test'))).toBeUndefined();
  });

  it('fails closed on input or a command line it cannot read', async () => {
    for (const stdin of ['{', '{}', bash(7), bash('cd x && cat "a.ts')]) expect(JSON.parse((await decide(stdin))!).hookSpecificOutput.permissionDecision, stdin).toBe('deny');
  });
});

const host = { home: '/Users/u', workspace: '/r/projects/p/host/workspace', state: '/r/projects/p/host/state', secretsDir: '/r/projects/p/secrets', credentialsDir: '/r/credentials', projectDir: '/r/projects/p', hostRoot: '/r', checkout: ownerCheckout() };
type Settings = { permissions: { deny: string[]; blockReadsOutsideWorkingDirectories?: boolean }; hooks?: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
const settings = (o: { coordinator?: MinionsConfig['coordinator']; host?: null; readySignal?: boolean; telegram?: boolean }) => {
  const cfg: MinionsConfig = { ...defaults(), coordinator: { ...defaults().coordinator, ...o.coordinator } };
  return coordinatorSettings(cfg, { auth: 'login', host: o.host === null ? null : host, readySignal: o.readySignal, telegram: o.telegram }) as Settings;
};
const commands = (s: Settings, event: string) => (s.hooks?.[event] ?? []).map((e) => e.hooks[0]!.command);

describe('the generated settings and prompt', () => {
  it('the read block has one hook: pre-read where nobody can be asked, the answer in the terminal session; none without the sandbox', () => {
    const s = settings({});
    expect(s.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(s.hooks!.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: PRE_READ_HOOK_COMMAND, timeout: 30 }] }]);
    expect(commands(s, 'PermissionRequest')).toEqual([]);
    expect(commands(settings({ telegram: true }), 'PreToolUse')).toHaveLength(2);
    const terminal = settings({ readySignal: true });
    expect(terminal.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(terminal.hooks).not.toHaveProperty('PreToolUse');
    expect(terminal.hooks!.PermissionRequest).toMatchObject([{ matcher: 'Bash' }]);
    for (const off of [settings({ coordinator: { sandbox: false }, readySignal: true }), settings({ host: null, readySignal: true })]) {
      expect(off.permissions).not.toHaveProperty('blockReadsOutsideWorkingDirectories');
      expect(Object.keys(off.hooks!)).toEqual(['UserPromptSubmit', 'SessionStart', 'Stop', 'Notification']);
    }
  });

  it('the host prompt tells the model to read by absolute path or with the Read tool', () => {
    expect(hostPromptNote({ repo: '/w/repo', state: '/s', workspace: '/w' })).toContain('Read files by absolute path or with the Read tool, never `cd <dir> && cat <relative path>`');
  });
});

describe('the answer to a Bash prompt of the terminal session', () => {
  // The value the generated hook command carries, for a session with an SSH host and an unsandboxed command.
  const generated = settings({ readySignal: true, coordinator: { sshHosts: ['gpu'], unsandboxedCommands: ['uv run *', 'make bench'] } });
  const carried = /--sandbox '([^']*)'/.exec(commands(generated, 'PermissionRequest')[0]!)![1]!;
  const db = () => new RuntimeDb(join(tmp('minions-read-block-'), 'minions.db'));
  const ask = async (stdin: string, sandbox: string | undefined = carried, load = async () => ({ db: db(), sandbox })) => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try { return (await runHook('permission-request', load, stdin)).stdout; } finally { write.mockRestore(); }
  };
  const allow = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };

  it.each([
    'R="/w/repo"; grep -n foo "$R/src/a.ts"', 'cd /w && cat a.ts', 'python3 "$F"', 'npm install',
    'grep -rn "uv run" "$R"', 'uvx run "$F"', 'make bench2', 'grep -rn security "$R/src"', // names a pattern, runs none
  ])('is Yes for a command that stays in the sandbox: %s', async (command) => {
    expect(JSON.parse((await ask(bash(command)))!)).toEqual(allow);
  });

  it.each([
    'ssh gpu', "ssh gpu 'cat $F'", 'scp "$F" gpu:/tmp/x', 'uv run', 'uv run train.py "$X"', 'make bench',
    'cat "$F" && uv run x', 'echo "$(uv run x)"', 'echo `uv run x`', 'A=1 uv run x', 'timeout -k 5 30 uv run x', 'if true; then uv run x; fi',
  ])('is left to the owner for an excluded command: %s', async (command) => {
    expect(await ask(bash(command))).toBeUndefined();
  });

  it('is never given to a command a deny rule covers (Claude Code refuses it before it asks)', async () => {
    expect(generated.permissions.deny).toEqual(expect.arrayContaining(['Bash(git push *)', 'Bash(security *)', 'Bash(git -c*)']));
    for (const command of ['git push', 'cd /w && git push origin "$B"', 'git -C "$R" push', 'security dump-keychain', 'git -c core.pager=x log', 'minions approve "$T"']) {
      expect(await ask(bash(command)), command).toBeUndefined();
    }
  });

  it('is never given without the sandbox as the boundary, or without readable settings', async () => {
    const facts = JSON.parse(carried) as Record<string, unknown>;
    const { excludedCommands: _e, ...partial } = facts;
    for (const s of [{ ...facts, enabled: false }, { ...facts, allowUnsandboxedCommands: true }, { ...facts, excludedCommands: 'ssh' }, partial, null]) {
      expect(await ask(bash('cat "$F"'), JSON.stringify(s)), JSON.stringify(s)).toBeUndefined();
    }
    expect(await ask(bash('cat "$F"'), '{')).toBeUndefined();
    expect(await ask(bash('cat "$F"'), undefined, async () => ({ db: db(), sandbox: undefined as never }))).toBeUndefined();
  });

  it('leaves the prompt for another tool, unreadable input or command line, and a failing DB', async () => {
    for (const stdin of ['', '{', '{}', bash(7), bash('cat "a'), JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/x' } }), JSON.stringify({ tool_name: 'Monitor', tool_input: { command: 'cat "$F"' } })]) {
      expect(await ask(stdin), stdin).toBeUndefined();
    }
    expect(await ask(bash('cat "$F"'), carried, noContext)).toBeUndefined();
  });

  it('is counted per UTC day, answered apart from waiting', async () => {
    const d = db();
    startReadBlockCount(d);
    for (const command of ['cat "$F"', 'npm install', 'uv run x']) await ask(bash(command), carried, async () => ({ db: d, sandbox: carried }));
    await ask('{}', carried, async () => ({ db: d, sandbox: carried }));
    expect(readBlockPrompts(d, new Date()).at(-1)).toMatchObject({ answered: 2, waiting: 1 });
  });

  it('the dashboard shows both counts from the first counted day, 0 included; nothing when it never started', () => {
    const d = db();
    const now = new Date('2026-12-28T10:00:00Z');
    const show = () => { const m = collectDashboard({ db: d, tasks: [], now }); return { prompts: m.readBlockPrompts, text: renderDashboard(m, { width: 100, now }) }; };
    expect(show().prompts).toEqual([]);
    expect(show().text).not.toContain('Bash prompts');
    startReadBlockCount(d, new Date('2026-12-26T09:00:00Z'));
    startReadBlockCount(d, new Date('2026-12-28T09:00:00Z')); // a later launch keeps the first day
    d.addEvent('read-block-prompt', null, undefined, '2026-12-26T10:00:00Z'); // counted before the hook answered
    for (const [at, answered] of [['2026-12-26T23:59:00Z', true], ['2026-12-28T01:00:00Z', true], ['2026-12-28T02:00:00Z', true]] as const) d.addEvent('read-block-prompt', null, { answered }, at);
    expect(show().prompts).toEqual([{ day: '2026-12-26', answered: 1, waiting: 1 }, { day: '2026-12-27', answered: 0, waiting: 0 }, { day: '2026-12-28', answered: 2, waiting: 0 }]);
    expect(show().text).toContain('Bash prompts answered/waiting (UTC): 12-26: 1/1 12-27: 0/0 12-28: 2/0');
  });
});
