// `minions start --no-attach` when the coordinator sync fails, through the real program with every command faked: it
// exits with the cause (the team watch puts it in its notice).
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const SYNC_ERROR = JSON.stringify({ ok: false, error: { code: 'INCOMPATIBLE_RUNTIME', message: 'claude is not logged in' } });
vi.mock('../../src/core/exec.js', async (orig) => {
  const real = (await import('./fs-git.js')).withFsGit(await orig<typeof import('../../src/core/exec.js')>());
  return { ...real, run: async (cmd: string, args: string[], opts?: object) => {
    if (cmd === 'git' && args[0] !== '--version' && !args.includes('--git-dir')) return real.run(cmd, args, opts);
    return args.includes('sync') ? { code: 6, stdout: SYNC_ERROR + '\n', stderr: '' } : { code: 0, stdout: '', stderr: '' };
  } };
});
vi.mock('../../src/plugin/generate.js', () => ({ generatePlugin: async () => [] }));
vi.mock('../../src/host/transfer.js', async (orig) => ({ ...await orig<typeof import('../../src/host/transfer.js')>(), addRepoWorktree: async () => ({}) }));
import { parseErrorEnvelope } from '../../src/core/output.js';
import { loadDefaults, saveDefaults } from '../../src/host/auth.js';
import { realAutostartDeps } from '../../src/host/autostart.js';
import { provisionTelegramToken } from '../../src/host/credentials.js';
import { loadRegistry, updateRegistry } from '../../src/host/registry.js';
import { buildProgram } from '../../src/program.js';
import { initFromTemplate, withHome } from './fixtures.js';

let home: ReturnType<typeof withHome>;
beforeEach(() => { home = withHome(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); home.cleanup(); });

it('fails with the cause; the watch may start only a project on Telegram; a topic of the old group mode is refused until the project is on telegram-hub', async () => {
  const { repo, projectId } = await initFromTemplate(home.root);
  const project = { projectId, name: 'repo', repoPath: repo, baseBranch: 'main' };
  vi.spyOn(process, 'cwd').mockReturnValue(repo);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  let out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(((t: string) => { out += t; return true; }) as never);
  const start = () => { out = ''; return buildProgram().parseAsync(['node', 'minions', '--json', 'start', '--no-attach']); };

  expect(await realAutostartDeps().startsDetached(project)).toBe(false);
  vi.stubEnv('CLAUDE_CONFIG_DIR', '/Users/me/.claude-personal');
  await expect(start()).rejects.toThrow('exit 1');
  expect((await loadDefaults()).claude).toEqual({ configDir: '/Users/me/.claude-personal' });
  expect(parseErrorEnvelope(out)?.message).toContain('claude is not logged in');

  await saveDefaults({ telegram: { owner: '42', group: '-1001234567890' } }); // still loads
  await updateRegistry((r) => { r.projects[projectId]!.topicId = 11; return r; });
  await expect(start()).rejects.toThrow('exit');
  expect(JSON.parse(out).error).toMatchObject({ code: 'PRECONDITION', message: expect.stringMatching(/topic of a Telegram group.*telegram-hub is the only channel/), hint: expect.stringContaining('minions auth telegram --hub') });

  vi.stubEnv('MINIONS_CREDENTIAL_STORE', 'file');
  await provisionTelegramToken({ projectId, token: `thub_${'k'.repeat(32)}`, repoPath: repo }); // `minions auth telegram --hub`
  expect((await loadRegistry()).projects[projectId]).not.toHaveProperty('topicId');
  expect(await realAutostartDeps().startsDetached(project)).toBe(true);
  await expect(start()).rejects.toThrow('exit 1');
  expect(parseErrorEnvelope(out)?.message).toBe('The coordinator sync failed: claude is not logged in');
});
