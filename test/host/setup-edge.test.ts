// Edge cases for `minions setup`: idempotent --yes reruns (shared and private), --dry-run on an existing
// installation, declined integrations leaving nothing behind, secret-free error paths, and CLI wiring
// (non-TTY refusal, stdin-only tokens, install.sh passthrough flags).
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allFiles, fakeRuntime, scripted, step } from './setup-fakes.js';
import { commitAll, fsStatus } from './fs-git.js';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
vi.mock('../../src/host/publisher-service.js', async (orig) => (await import('./setup-fakes.js')).withFakeService(await orig()));
vi.mock('../../src/plugin/generate.js', async () => (await import('./setup-fakes.js')).pluginMock());

const { runSetup, formatSetup } = await import('../../src/host/setup.js');
const { runInit } = await import('../../src/host/install.js');
const { loadCredentialRefs } = await import('../../src/host/credentials.js');
const { loadRegistry } = await import('../../src/host/registry.js');
const { hostRuntimePaths, projectPaths, repoPaths } = await import('../../src/core/paths.js');
const { formatStateBackup, register } = await import('../../src/host/commands.js');
const { modeDefaults } = await import('../../src/config/modes.js');
const { makeRepo, withHome } = await import('./fixtures.js');
type SetupResult = import('../../src/host/setup.js').SetupResult;

const TG_TOKEN = '987654321:AAHsecretsecretsecretsecretsecre_-9876';

let env: ReturnType<typeof withHome>;
beforeEach(() => { env = withHome(); });
afterEach(() => {
  env.cleanup();
  vi.restoreAllMocks();
});

const repoNamed = (name = 'repo') => makeRepo(env.root, name);

/** Path -> content + mtime of every file under the roots (excluding the repo's .git internals). */
function snapshot(...roots: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const root of roots) {
    for (const p of allFiles(root)) {
      if (p.includes(`${join(root, '.git')}/`)) continue;
      out[p] = `${statSync(p).mtimeMs}:${readFileSync(p, 'utf8')}`;
    }
  }
  return out;
}

/** Everything a user or the model could see from a run (result, rendering, prompts, notes). */
const visible = (r: SetupResult, a?: ReturnType<typeof scripted>) =>
  JSON.stringify(r) + formatSetup(r) + (a ? a.asked.join('\n') + a.info.join('\n') : '');

describe('minions setup: idempotent reruns', () => {
  it.each(['shared', 'private'] as const)('--yes rerun (%s) writes nothing, keeps one registry entry and a stored token, and does not re-import', async (visibility) => {
    const repo = repoNamed();
    const rt = fakeRuntime();
    const first = await runSetup({ mode: 'independent', path: repo, yes: true, visibility, runtime: rt.runtime, ...(visibility === 'private' ? { tokens: { telegram: TG_TOKEN } } : {}) });
    expect(step(first, 'init').status).toBe('done');
    if (visibility === 'shared') expect(existsSync(repoPaths(repo).configJson)).toBe(true);
    else expect(existsSync(repoPaths(repo).dir)).toBe(false);
    const before = snapshot(env.home, repo);

    rt.calls.length = 0;
    const again = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: rt.runtime });
    expect(again.projectId).toBe(first.projectId);
    expect(again.rerun).toBe(true);
    expect(step(again, 'init').status).toBe('kept');
    if (visibility === 'private') expect(step(again, 'telegram').status).toBe('kept');
    expect(again.init.applied!.written).toEqual([]);
    expect(again.init.applied!.removed).toEqual([]);
    expect(again.localConfig.changed).toEqual([]);
    expect(snapshot(env.home, repo)).toEqual(before);
    expect(Object.keys((await loadRegistry()).projects)).toEqual([first.projectId]);
    expect(rt.calls).toEqual(['running?', 'start', 'repo?', 'coordinator']);
    expect(step(again, 'container').status).toBe('kept');
    expect(step(again, 'import').status).toBe('kept');
    expect(step(again, 'coordinator').status).toBe('kept');
  });
});

describe('minions setup: --dry-run', () => {
  it('on an existing installation writes nothing, stores no piped token, and makes no container calls', async () => {
    const repo = repoNamed();
    const rt = fakeRuntime();
    const first = await runSetup({ mode: 'independent', path: repo, yes: true, visibility: 'shared', runtime: rt.runtime });
    const before = snapshot(env.home, repo);
    rt.calls.length = 0;
    const a = scripted();
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, dryRun: true, io: a.io, tokens: { telegram: TG_TOKEN }, runtime: rt.runtime });
    expect(r.dryRun).toBe(true);
    expect(r.rerun).toBe(true);
    expect(r.projectId).toBe(first.projectId);
    expect(a.asked).toEqual([]);
    expect(rt.calls).toEqual([]);
    expect(snapshot(env.home, repo)).toEqual(before);
    expect((await loadCredentialRefs(first.projectId)).telegram).toBeUndefined();
    expect(visible(r)).not.toContain(TG_TOKEN);
  });
});

describe('minions setup: a run that cannot finish', () => {
  it('--dry-run says setup would stop on a file minions does not own', async () => {
    const repo = repoNamed();
    mkdirSync(repoPaths(repo).dir);
    writeFileSync(repoPaths(repo).readme, 'mine\n');
    const o = { mode: 'independent', visibility: 'shared', path: repo, runtime: fakeRuntime().runtime } as const;
    const r = await runSetup({ ...o, yes: false, dryRun: true });
    const out = formatSetup(r);
    expect(out).toContain('Setup would stop: files not owned by minions are in the way: ');
    expect(r.nextSteps[0]).toContain(r.init.plan.writes.find((w) => w.action === 'conflict')!.path);
    expect(out).not.toContain('Rerun without --dry-run');
    expect(r.steps.map((s) => s.id)).toEqual(['init']);
    await expect(runSetup({ ...o, yes: true })).rejects.toMatchObject({ code: 'CONFLICT' }); // the real run does stop
  });

  it('a shallow clone is refused before anything is written or installed; --dry-run says so', async () => {
    const repo = repoNamed();
    writeFileSync(join(repo, '.git', 'shallow'), `${'a'.repeat(40)}\n`);
    const before = snapshot(env.home, repo);
    const rt = fakeRuntime();
    const ensureService = vi.fn();
    const o = { mode: 'independent', path: repo, runtime: rt.runtime, publisher: { enable: vi.fn(), ensureService } } as const;
    await expect(runSetup({ ...o, yes: true })).rejects.toMatchObject({ code: 'PRECONDITION', message: expect.stringContaining('git fetch --unshallow') });
    expect(formatSetup(await runSetup({ ...o, yes: false, dryRun: true }))).toMatch(/Setup would stop: .*this clone is shallow/);
    expect(snapshot(env.home, repo)).toEqual(before);
    expect(ensureService).not.toHaveBeenCalled();
    expect(rt.calls).toEqual([]);
  });

  it('a rerun goes on in a shallow clone whose repository is already imported', async () => {
    const repo = repoNamed();
    const rt = fakeRuntime();
    const o = { mode: 'independent', path: repo, yes: true, runtime: rt.runtime } as const;
    const first = await runSetup(o);
    mkdirSync(hostRuntimePaths(first.projectId).repo, { recursive: true });
    writeFileSync(join(repo, '.git', 'shallow'), `${'a'.repeat(40)}\n`);
    expect(step(await runSetup(o), 'import').status).toBe('kept');
  });
});

describe('minions export --state', () => {
  it('prints a restore command with a shell-quoted path', () => {
    const archive = '/Users/x/Library/Application Support/Minions/state.tar.gz';
    expect(formatStateBackup({ archive, files: 1, bytes: 1, schemaVersion: 1, skipped: [], activeLeases: 0 } as unknown as Parameters<typeof formatStateBackup>[0]))
      .toContain(`Restore with: minions import --state '${archive}'`);
  });
});

describe('minions setup: declined integrations leave nothing behind', () => {
  it('declining Telegram writes no credential, secret, local layer, or repo file', async () => {
    const repo = repoNamed();
    const a = scripted({ 'Set up Telegram': 'n' });
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, io: a.io, visibility: 'private', runtime: fakeRuntime().runtime });
    const paths = projectPaths(r.projectId);
    expect(a.asked.some((q) => q.startsWith('secret:'))).toBe(false);
    expect(existsSync(join(paths.dir, 'credentials.json'))).toBe(false);
    expect(allFiles(paths.secretsDir)).toEqual([]);
    expect(existsSync(paths.configLocalJson)).toBe(false);
    expect(fsStatus(repo).join('\n')).toBe('');
    const eff = JSON.parse(readFileSync(paths.runtimeConfigJson, 'utf8'));
    expect(eff.communication.channel).toBe('auto'); // the default; terminal while no bot token is stored
    expect(eff.delivery.merge).toBe('auto-when-eligible');
  });
});

describe('minions setup: secrets on error paths', () => {
  it('a malformed piped Telegram token fails without echoing the value', async () => {
    const repo = repoNamed();
    const badTg = 'not:a-telegram-secret-value';
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, visibility: 'private', tokens: { telegram: badTg }, runtime: fakeRuntime().runtime });
    expect(step(r, 'telegram')).toMatchObject({ status: 'failed', detail: expect.stringContaining('Create a bot with /newbot') });
    expect(step(r, 'coordinator').status).toBe('done'); // no retry without a terminal, setup continues
    expect(visible(r)).not.toContain(badTg);
    expect(existsSync(join(projectPaths(r.projectId).dir, 'credentials.json'))).toBe(false);
  });
});

describe('plain `minions init`', () => {
  it('asks the mode first (no default); the host runtime does not offer the Telegram token', async () => {
    const repo = repoNamed();
    const a = scripted({ 'Mode': 'independent', 'Store the Telegram bot token': 'n' });
    const r = await runInit({ path: repo, yes: false, io: a.io, visibility: 'private' });
    expect(a.asked[0]).toBe('Mode (independent/supervised)');
    expect(r.plan.mode).toBe('independent');
    expect(r.plan.runtime).toBe('host');
    expect(a.asked.some((q) => q.startsWith('Store the Telegram bot token'))).toBe(false);
  });

  it('non-interactive init without --mode fails with a clear error and writes nothing', async () => {
    const repo = repoNamed();
    await expect(runInit({ path: repo, yes: true, visibility: 'private' }))
      .rejects.toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/Choose a mode/), hint: expect.stringMatching(/--mode independent/) });
    expect((await loadRegistry()).projects).toEqual({});
  });
});

describe('CLI wiring', () => {
  const setupCmd = () => {
    const program = new Command();
    register(program);
    return program.commands.find((c) => c.name() === 'setup')!;
  };

  it('registers setup with stdin-only token flags (no option takes a token value)', () => {
    const cmd = setupCmd();
    const longs = cmd.options.map((o) => o.long).sort();
    expect(longs).toEqual(['--attach', '--config', '--dry-run', '--hub-project', '--mode', '--new-identity', '--no-attach-coordinator', '--private', '--shared', '--telegram-token-stdin', '--yes'].sort());
    for (const o of cmd.options.filter((x) => /token/.test(x.long ?? ''))) expect(o.required || o.optional).toBe(false);
  });

  it('refuses without a terminal unless --yes/--dry-run, and piped tokens require --yes; nothing is written', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const repo = makeRepo(env.root);
    const isTTY = process.stdin.isTTY;
    vi.stubEnv('MINIONS_RUNTIME', ''); // the host CLI (MINIONS_RUNTIME=host is the host agent runtime)
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      for (const args of [['setup', repo], ['setup', repo, '--telegram-token-stdin']]) {
        const program = new Command();
        register(program);
        await expect(program.parseAsync(args, { from: 'user' })).rejects.toThrow(/^exit [1-9]/);
      }
      const out = err.mock.calls.map((c) => String(c[0])).join('');
      expect(out).toContain('setup needs a terminal');
      expect(out).toContain('--yes');
      expect(exit).toHaveBeenCalledTimes(2);
      expect(allFiles(env.home)).toEqual([]);
      expect(existsSync(repoPaths(repo).dir)).toBe(false);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
      vi.unstubAllEnvs();
    }
  });
});

describe('install.sh', () => {
  it('runs `minions setup` with the target and passes the remaining arguments through unchanged', () => {
    const sh = readFileSync(join(import.meta.dirname, '..', '..', 'install.sh'), 'utf8');
    expect(sh).toMatch(/^exec minions setup "\$target" "\$@"$/m);
    expect(sh).not.toMatch(/exec minions init/);
  });
});

describe('minions setup: init options (--config, --attach, --new-identity)', () => {
  const writeCfg = async (name: string, mutate: (c: Record<string, any>) => void = () => {}) => {
    const { writeFileSync } = await import('node:fs');
    const cfg = modeDefaults('supervised', { baseBranch: 'main', identity: { name: 'A', email: 'a@b' }, projectId: '00000000-0000-4000-8000-000000000000', packageVersion: '0.1.0' }) as unknown as Record<string, any>;
    mutate(cfg);
    const file = join(env.root, name);
    writeFileSync(file, JSON.stringify(cfg));
    return file;
  };

  it('--config skips the init wizard and the questions the file covers; the container question is still asked', async () => {
    const repo = repoNamed();
    const cfg = await writeCfg('cfg.json');
    const a = scripted();
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, io: a.io, visibility: 'private', configFile: cfg, runtime: fakeRuntime().runtime });
    expect(r.init.plan.mode).toBe('supervised');
    expect(step(r, 'init').status).toBe('done');
    for (const q of ['Installation visibility', 'Mode', 'Project configuration', 'Delivery mode', 'Set up Telegram', 'Communication channel']) {
      expect(a.asked.some((x) => x.startsWith(q)), q).toBe(false);
    }
    expect(a.asked.some((x) => x.startsWith('Build and start the container'))).toBe(true);
    expect(step(r, 'telegram').status).toBe('skipped');

    // Rerun with a changed file: applied without the keep/change question.
    const cfg2 = await writeCfg('cfg2.json', (c) => { c.execution.maxEngineers = 1; });
    const b = scripted();
    const again = await runSetup({ mode: 'independent', path: repo, yes: false, io: b.io, configFile: cfg2, runtime: fakeRuntime().runtime });
    expect(again.rerun).toBe(true);
    expect(again.projectId).toBe(r.projectId);
    expect(step(again, 'init').status).toBe('changed');
    expect(b.asked.some((x) => x.startsWith('Project configuration'))).toBe(false);
    expect(JSON.parse(readFileSync(projectPaths(r.projectId).configJson, 'utf8')).execution.maxEngineers).toBe(1);
  });

  it('--new-identity and --attach are forwarded to init for a copied shared identity', async () => {
    const { cpSync } = await import('node:fs');
    const a = repoNamed('a');
    const ra = await runSetup({ mode: 'independent', path: a, yes: true, visibility: 'shared', runtime: fakeRuntime().runtime });
    commitAll(a, 'minions');
    const b = join(env.root, 'b');
    cpSync(a, b, { recursive: true });
    await expect(runSetup({ mode: 'independent', path: b, yes: true, runtime: fakeRuntime().runtime })).rejects.toMatchObject({ code: 'CONFLICT' });
    const rb = await runSetup({ mode: 'independent', path: b, yes: true, newIdentity: true, runtime: fakeRuntime().runtime });
    expect(rb.projectId).not.toBe(ra.projectId);
    const c = join(env.root, 'c');
    cpSync(a, c, { recursive: true });
    const rc = await runSetup({ mode: 'independent', path: c, yes: true, attach: true, runtime: fakeRuntime().runtime });
    expect(rc.projectId).toBe(ra.projectId);
    expect((await loadRegistry()).projects[ra.projectId]!.repoPath).toBe(c);
  });

  it('the CLI accepts the install.sh passthrough `path --config cfg.json --attach --new-identity`', () => {
    const program = new Command();
    register(program);
    const cmd = program.commands.find((x) => x.name() === 'setup')!;
    cmd.exitOverride();
    cmd.action(() => {});
    cmd.parse(['/tmp/x', '--config', 'cfg.json', '--attach', '--new-identity', '--no-attach-coordinator'], { from: 'user' });
    expect(cmd.opts()).toMatchObject({ config: 'cfg.json', attach: true, newIdentity: true, attachCoordinator: false });
  });
});

describe('minions setup: empty piped tokens', () => {
  it.each([
    [{ telegram: '' }, /--telegram-token-stdin: no Telegram token .*empty/, /first line/],
    [{ telegram: '   ' }, /--telegram-token-stdin/, /first line/],
  ])('%j fails before anything is written and does not echo the input', async (tokens, message, hint) => {
    const repo = repoNamed();
    const rt = fakeRuntime();
    const e = await runSetup({ mode: 'independent', path: repo, yes: true, visibility: 'private', tokens, runtime: rt.runtime }).then(() => null, (x: unknown) => x as { code: string; message: string; hint?: string });
    expect(e).toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(message), hint: expect.stringMatching(hint) });
    expect(JSON.stringify(e)).not.toContain(TG_TOKEN);
    expect(rt.calls).toEqual([]);
    expect(allFiles(env.home)).toEqual([]);
  });

  it('the CLI exits non-zero on empty stdin with --yes --telegram-token-stdin', async () => {
    const { Readable } = await import('node:stream');
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const repo = repoNamed();
    vi.stubEnv('MINIONS_RUNTIME', ''); // the host CLI (MINIONS_RUNTIME=host is the host agent runtime)
    const stdin = Object.assign(Readable.from(['']), { isTTY: false });
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
    try {
      const program = new Command();
      register(program);
      await expect(program.parseAsync(['setup', repo, '--yes', '--private', '--telegram-token-stdin'], { from: 'user' })).rejects.toThrow(/^exit [1-9]/);
      expect(exit).toHaveBeenCalledTimes(1);
      expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('no Telegram token was read from stdin');
      expect(allFiles(env.home)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
