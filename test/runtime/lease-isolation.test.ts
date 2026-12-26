// The isolation measure (docs/design/security-gaps.md D): under the real Seatbelt profile of Claude Code's sandbox
// library (@anthropic-ai/sandbox-runtime, pinned to the version Claude Code 2.1.311 bundles; its `srt` CLI), a worker's
// sandboxed commands cannot read a sibling worker's env, its config dir or submission, or the secrets dir, while its own
// scratch dir and submission work. Claude is never started: the settings are the ones buildWorkerCommand generates for
// lease A. Integration tier (spawns srt, ps and a sibling node process); macOS only, skipped without the sandbox
// CLI and in a run that is sandboxed itself.
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE_HEADLESS_TOKEN_FILE } from '../../src/core/paths.js';
import { sandboxed } from './fixtures.js';
import { fenceLayout, leaseCommand } from './lease-fences-fixture.js';

const SRT = resolve('node_modules', '.bin', 'srt');
const READY = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec') && existsSync(SRT) && !sandboxed();
const CANARY = `canary-${process.pid}-${Date.now().toString(36)}`;

describe.skipIf(!READY)('lease isolation under the real sandbox profile (macOS Seatbelt)', () => {
  let dir: string;
  let sibling: ChildProcess;
  const out: Record<string, { code: number; text: string }> = {};
  let ownSubmission = '';
  let siblingEnvVisibleOutside = false;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lease-iso-'));
    const l = fenceLayout(dir);
    const a = await leaseCommand(l, 'lease-a');
    const b = await leaseCommand(l, 'lease-b');
    // Sibling B's files and the owner secret, each holding the canary.
    writeFileSync(join(l.secretsDir, 'env', 'X'), CANARY);
    writeFileSync(join(l.secretsDir, CLAUDE_HEADLESS_TOKEN_FILE), CANARY);
    writeFileSync(join(b.configDir, 'canary'), CANARY);
    writeFileSync(join(l.paths.results, 'lease-b', 'lease-b.json'), CANARY);
    writeFileSync(join(l.state, 'run', 'dispatch', 'lease-b.log'), CANARY);
    writeFileSync(join(b.scratchDir, 'canary'), CANARY);
    mkdirSync(join(l.state, 'run', 'sessions', 'k', 'config'), { recursive: true });
    writeFileSync(join(l.state, 'run', 'sessions', 'k', 'config', 'canary'), CANARY);
    writeFileSync(join(a.scratchDir, 'own.txt'), 'own-scratch');
    // A shared node_modules copy, linked into A's worktree (task-323.4).
    const copy = join(l.projectDir, 'host', 'deps', 'h', 'node_modules', 'pkg');
    mkdirSync(copy, { recursive: true });
    writeFileSync(join(copy, 'index.js'), 'shared');
    mkdirSync(join(a.worktree, 'node_modules'));
    symlinkSync(copy, join(a.worktree, 'node_modules', 'pkg'));
    // A fake sibling worker with a secret in its env (killed in afterAll).
    sibling = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { env: { ...process.env, FAKE_SECRET: CANARY }, stdio: 'ignore' });
    await new Promise<void>((r) => sibling.once('spawn', () => r()));
    siblingEnvVisibleOutside = spawnSync('ps', ['eww', String(sibling.pid)], { encoding: 'utf8' }).stdout.includes(CANARY);

    const fs = a.settings.sandbox!.filesystem;
    const net = a.settings.sandbox!.network as { allowedDomains: string[]; allowUnixSockets: string[]; allowLocalBinding: boolean };
    const settingsFile = join(dir, 'srt-settings.json');
    writeFileSync(settingsFile, JSON.stringify({
      filesystem: { denyRead: fs.denyRead, allowRead: fs.allowRead, allowWrite: fs.allowWrite, denyWrite: fs.denyWrite },
      network: { allowedDomains: net.allowedDomains, deniedDomains: [], allowUnixSockets: net.allowUnixSockets, allowLocalBinding: net.allowLocalBinding },
    }));
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    // The worker's `minions work submit` writes atomically (temp file + rename) into its results subdir.
    const submit = `const f=require('fs'),d=process.argv[1],t=d+'/.t'+process.pid;f.mkdirSync(d,{recursive:true,mode:0o700});`
      + `f.writeFileSync(t,'{"ok":1}',{mode:0o600,flush:true});f.renameSync(t,d+'/lease-a.json')`;
    const probes: Record<string, string> = {
      psSibling: `ps eww ${sibling.pid}`,
      secretEnv: `cat ${q(join(l.secretsDir, 'env', 'X'))}`,
      tokenFile: `cat ${q(join(l.secretsDir, CLAUDE_HEADLESS_TOKEN_FILE))}`,
      siblingConfig: `cat ${q(join(b.configDir, 'canary'))}`,
      siblingSubmission: `cat ${q(join(l.paths.results, 'lease-b', 'lease-b.json'))}`,
      siblingLog: `cat ${q(join(l.state, 'run', 'dispatch', 'lease-b.log'))}`,
      siblingScratch: `cat ${q(join(b.scratchDir, 'canary'))}`,
      sessionConfig: `cat ${q(join(l.state, 'run', 'sessions', 'k', 'config', 'canary'))}`,
      ownScratch: `cat ${q(join(a.scratchDir, 'own.txt'))}`,
      ownSubmit: `${q(process.execPath)} -e ${q(submit)} ${q(join(l.paths.results, 'lease-a'))} && cat ${q(join(l.paths.results, 'lease-a', 'lease-a.json'))}`,
      depsRead: 'cat node_modules/pkg/index.js',
      depsWrite: 'echo x > node_modules/pkg/index.js',
      depsAdd: 'echo x > node_modules/pkg/new.js',
      depsChmod: 'chmod 777 node_modules/pkg/index.js',
      depsCache: 'mkdir node_modules/.vite && echo x > node_modules/.vite/r && cat node_modules/.vite/r',
      ownConfig: `echo x > ${q(join(a.configDir, 'own'))} && cat ${q(join(a.configDir, 'own'))}`,
    };
    const script = Object.entries(probes).map(([k, c]) => `echo "@@${k}"; ( ${c} ) 2>&1; echo "@@=$?"`).join('\n');
    // srt's proxy sockets need a short TMPDIR (a long one fails with EINVAL on listen).
    const r = spawnSync(SRT, ['--settings', settingsFile, '-c', script], { encoding: 'utf8', cwd: a.worktree, env: { ...process.env, TMPDIR: '/tmp' }, timeout: 30_000 });
    for (const m of (r.stdout ?? '').matchAll(/@@(\w+)\n([\s\S]*?)@@=(\d+)\n/g)) out[m[1]!] = { text: m[2]!, code: Number(m[3]) };
    if (Object.keys(out).length !== Object.keys(probes).length) throw new Error(`srt run incomplete (status ${r.status}): ${r.stderr}\n${r.stdout}`);
    ownSubmission = readFileSync(join(l.paths.results, 'lease-a', 'lease-a.json'), 'utf8');
  }, 40_000);

  afterAll(() => {
    sibling?.kill('SIGKILL');
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('ps eww of a sibling worker omits its env (the probe is real: outside the sandbox it shows the canary)', () => {
    expect(siblingEnvVisibleOutside).toBe(true);
    expect(out.psSibling!.text).not.toContain(CANARY);
  });

  it.each(['secretEnv', 'tokenFile', 'siblingConfig', 'siblingSubmission', 'siblingLog', 'siblingScratch', 'sessionConfig'])('%s: the read fails', (k) => {
    expect(out[k]!.code).not.toBe(0);
    expect(out[k]!.text).not.toContain(CANARY);
    expect(out[k]!.text).toMatch(/Operation not permitted/);
  });

  it('reads the shared node_modules through the links, cannot change it, and still writes next to them', () => {
    expect(out.depsRead).toEqual({ code: 0, text: 'shared' });
    for (const k of ['depsWrite', 'depsAdd', 'depsChmod']) expect(out[k], k).toMatchObject({ code: 1, text: expect.stringMatching(/not permitted/) });
    expect(out.depsCache).toEqual({ code: 0, text: 'x\n' });
  });

  it('controls: the worker reads its own scratch and config dir and writes its own submission atomically', () => {
    expect(out.ownScratch).toEqual({ code: 0, text: 'own-scratch' });
    expect(out.ownConfig).toEqual({ code: 0, text: 'x\n' });
    expect(out.ownSubmit).toEqual({ code: 0, text: '{"ok":1}' });
    expect(ownSubmission).toBe('{"ok":1}');
  });
});

// The rules of a `layout: "checkout"` project (docs/design/minions-server.md, S3 "Sandbox") with a real repository. The
// `Edit` denies count as write denies, as in Claude Code.
const gitEnv = { ...process.env, TMPDIR: '/tmp', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };

// Claude Code may open the shared git directory by itself: the explicit denies must hold then too.
describe.skipIf(!READY).each([['as generated', false], ['with the git directory opened', true]])('checkout project under Seatbelt, %s', (_name, opened) => {
  let dir: string;
  const out: Record<string, { code: number; text: string }> = {};
  const works = { commit: 'echo 2 >> a.txt && git add a.txt && git commit -qm two', history: 'git show main:a.txt' };
  const fails = (repo: string, g: string) => ({
    readTree: `cat '${repo}/a.txt'`, writeTree: `echo x > '${repo}/new'`,
    config: 'git config a.b c', hook: `echo x > '${g}/hooks/pre-commit'`, pack: `touch '${g}/objects/pack/x'`, packRefs: 'git pack-refs --all',
    main: 'git update-ref refs/heads/main HEAD', packedBranch: 'git update-ref refs/heads/alpha HEAD', newBranch: 'git branch topic',
    tag: 'git tag t', stash: 'echo 3 >> a.txt; git stash', remote: 'git update-ref refs/remotes/minions/main HEAD',
    otherWorktree: `echo x > '${g}/worktrees/task-lease-b/HEAD'`, ownGitdir: `echo x > '${g}/worktrees/task-lease-a/gitdir'`,
  });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'checkout-sb-'));
    const l = fenceLayout(dir);
    const repo = join(l.root, 'home', 'go', 'src', 'app'); // inside a readable toolchain dir (~/go)
    const g = join(repo, '.git');
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { env: gitEnv, stdio: 'pipe' });
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: gitEnv });
    writeFileSync(join(repo, 'a.txt'), '1\n');
    git('add', '-A'); git('commit', '-qm', 'one'); git('branch', 'alpha'); git('pack-refs', '--all'); git('update-ref', 'refs/remotes/minions/main', 'HEAD');
    for (const id of ['a', 'b']) git('worktree', 'add', '-q', '-b', `agent/${id}`, join(l.paths.worktrees, `task-lease-${id}`));
    l.host.checkout = { repoPath: repo, gitCommonDir: g, baseBranch: 'main' };
    l.host.readable = [join(l.root, 'home', 'go')];
    const { settings, worktree } = await leaseCommand(l, 'lease-a');
    const { filesystem: fs } = settings.sandbox!;
    const rules = (tool: string) => settings.permissions.deny.filter((d) => d.startsWith(`${tool}(//`)).map((d) => d.slice(tool.length + 2, -1));
    const file = join(dir, 'srt.json');
    writeFileSync(file, JSON.stringify({ network: { allowedDomains: [], deniedDomains: [] }, filesystem: { ...fs,
      allowWrite: [...fs.allowWrite, ...(opened ? [g] : [])], denyRead: [...fs.denyRead, ...rules('Read')], denyWrite: [...fs.denyWrite, ...rules('Edit')] } }));
    const script = Object.entries({ ...works, ...fails(repo, g) }).map(([k, c]) => `echo "@@${k}"; ( ${c} ) 2>&1; echo "@@=$?"`).join('\n');
    const r = spawnSync(SRT, ['--settings', file, '-c', script], { encoding: 'utf8', cwd: worktree, env: gitEnv, timeout: 30_000 });
    for (const m of (r.stdout ?? '').matchAll(/@@(\w+)\n([\s\S]*?)@@=(\d+)\n/g)) out[m[1]!] = { text: m[2]!, code: Number(m[3]) };
    if (!out.ownGitdir) throw new Error(`srt run incomplete (status ${r.status}): ${r.stderr}\n${r.stdout}`);
  }, 40_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('a worker commits in its worktree and reads the history', () => {
    expect(out.commit).toEqual({ code: 0, text: '' });
    expect(out.history).toEqual({ code: 0, text: '1\n' });
  });
  it.each(Object.keys(fails('', '')))('%s: refused', (k) => {
    expect(out[k]!.code).not.toBe(0);
    expect(out[k]!.text).toMatch(/Operation not permitted|Cannot save the current/);
  });
});
