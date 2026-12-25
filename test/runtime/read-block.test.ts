// Permission prompts of the read block (task-302): the pre-read hook, its registration and the per-day count.
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { coordinatorSettings, hostPromptNote } from '../../src/runtime/coordinator.js';
import { collectDashboard, renderDashboard } from '../../src/runtime/dashboard.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { runHook } from '../../src/runtime/hooks.js';
import { PERMISSION_REQUEST_HOOK_COMMAND, PRE_READ_HOOK_COMMAND, readBlockPrompts, relativeReadAfterCd, startReadBlockCount } from '../../src/runtime/read-block.js';
import { defaults } from '../helpers.js';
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

describe('the generated settings and prompt', () => {
  const host = { home: '/Users/u', workspace: '/r/projects/p/host/workspace', state: '/r/projects/p/host/state', secretsDir: '/r/projects/p/secrets', credentialsDir: '/r/credentials', projectDir: '/r/projects/p', hostRoot: '/r' };
  type Settings = { permissions: { blockReadsOutsideWorkingDirectories?: boolean }; hooks?: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
  const settings = (o: { sandbox?: boolean; host?: null; readySignal?: boolean; telegram?: boolean }) => {
    const cfg: MinionsConfig = { ...defaults(), coordinator: { ...defaults().coordinator, ...(o.sandbox === undefined ? {} : { sandbox: o.sandbox }) } };
    return coordinatorSettings(cfg, { auth: 'login', host: o.host === null ? null : host, readySignal: o.readySignal, telegram: o.telegram }) as Settings;
  };
  const commands = (s: Settings, event: string) => (s.hooks?.[event] ?? []).map((e) => e.hooks[0]!.command);

  it('the hook comes with the read block: every sandboxed session, next to the Telegram hook; none without the sandbox', () => {
    const s = settings({});
    expect(s.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(s.hooks!.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: PRE_READ_HOOK_COMMAND, timeout: 30 }] }]);
    expect(commands(settings({ telegram: true }), 'PreToolUse')).toHaveLength(2);
    for (const off of [settings({ sandbox: false, readySignal: true }), settings({ host: null, readySignal: true })]) {
      expect(off.permissions).not.toHaveProperty('blockReadsOutsideWorkingDirectories');
      expect(Object.keys(off.hooks!)).toEqual(['UserPromptSubmit', 'SessionStart', 'Stop', 'Notification']);
    }
  });

  it('only the terminal session, which can prompt, counts prompts', () => {
    expect(commands(settings({ readySignal: true }), 'PermissionRequest')).toEqual([PERMISSION_REQUEST_HOOK_COMMAND]);
    expect(commands(settings({}), 'PermissionRequest')).toEqual([]);
  });

  it('the host prompt tells the model to read by absolute path or with the Read tool', () => {
    expect(hostPromptNote({ repo: '/w/repo', state: '/s', workspace: '/w' })).toContain('Read files by absolute path or with the Read tool, never `cd <dir> && cat <relative path>`');
  });
});

describe('the count of read-block prompts', () => {
  const newDb = () => new RuntimeDb(join(tmp('minions-read-block-'), 'minions.db'));

  it('the hook counts prompts with a cd or a computed path, never decides, and leaves the prompt when the DB fails', async () => {
    const db = newDb();
    startReadBlockCount(db);
    const ask = (command: string, load = async () => ({ db })) => runHook('permission-request', load, bash(command));
    for (const command of ['cd x && git status', 'cat "$F"', 'curl https://example.com', 'npm install']) expect((await ask(command)).stdout).toBeUndefined();
    expect((await ask('cd x && git status', noContext)).stdout).toBeUndefined();
    expect(readBlockPrompts(db, new Date()).at(-1)!.count).toBe(2);
  });

  it('the dashboard shows it per UTC day from the first counted day, 0 included; nothing when it never started', () => {
    const db = newDb();
    const now = new Date('2026-12-28T10:00:00Z');
    const show = () => { const m = collectDashboard({ db, tasks: [], now }); return { prompts: m.readBlockPrompts, text: renderDashboard(m, { width: 100, now }) }; };
    expect(show().prompts).toEqual([]);
    expect(show().text).not.toContain('read-block');
    startReadBlockCount(db, new Date('2026-12-26T09:00:00Z'));
    startReadBlockCount(db, new Date('2026-12-28T09:00:00Z')); // a later launch keeps the first day
    for (const at of ['2026-12-26T10:00:00Z', '2026-12-26T23:59:00Z', '2026-12-28T01:00:00Z']) db.addEvent('read-block-prompt', null, undefined, at);
    expect(show().prompts).toEqual([{ day: '2026-12-26', count: 2 }, { day: '2026-12-27', count: 0 }, { day: '2026-12-28', count: 1 }]);
    expect(show().text).toContain('read-block prompts (UTC): 12-26: 2 12-27: 0 12-28: 1');
  });
});
