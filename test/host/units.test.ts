import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { modeDefaults } from '../../src/config/modes.js';
import { MinionsError } from '../../src/core/errors.js';
import { projectPaths, volumeNames } from '../../src/core/paths.js';
import { discover, proposeSetup, proposeVerification, sanitizeRemoteUrl } from '../../src/host/discovery.js';
import { CONTAINER } from '../../src/core/paths.js';
import { ProjectJsonSchema } from '../../src/host/project.js';
import { MinionsConfigSchema } from '../../src/config/schema.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { nodeVersionOk } from '../../src/host/doctor.js';
import type { ProjectJson } from '../../src/host/project.js';
import { bindProject, resolveIdentity, sharedProjectId, type Registry } from '../../src/host/registry.js';
import { exportRepo, secretLikePaths, type TransferTarget } from '../../src/host/transfer.js';
import { runWizard, type WizardIO } from '../../src/host/wizard.js';
import { makeRepo, withHome } from './fixtures.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const project = (): ProjectJson => ({
  version: 1, projectId: ID, repoPath: '/Users/x/repo', gitCommonDir: '/Users/x/repo/.git', visibility: 'private',
  mode: 'supervised', baseBranch: 'main', remoteUrl: null,
  gitIdentity: { name: 'Ada', email: 'ada@example.com' },
});


describe('registry identity', () => {
  const reg = (projects: Registry['projects'] = {}): Registry => ({ version: 1, projects });
  const entry = (dir: string) => ({ gitCommonDir: dir, repoPath: dir.replace(/\/\.git$/, ''), visibility: 'shared' as const });

  it('new repo gets a fresh uuid; registered repo keeps its id', () => {
    const a = resolveIdentity(reg(), { commonDir: '/r/.git' });
    expect(a.source).toBe('new');
    expect(a.projectId).toMatch(/^[0-9a-f-]{36}$/);
    expect(resolveIdentity(reg({ [ID]: entry('/r/.git') }), { commonDir: '/r/.git' })).toEqual({ projectId: ID, source: 'registry' });
  });

  it('adopts an unregistered shared id (fresh clone on a new machine)', () => {
    expect(resolveIdentity(reg(), { commonDir: '/r/.git', sharedId: ID })).toEqual({ projectId: ID, source: 'shared' });
  });

  it('rejects a shared id bound to another repository unless --attach / --new-identity', () => {
    const r = reg({ [ID]: entry('/other/.git') });
    expect(() => resolveIdentity(r, { commonDir: '/r/.git', sharedId: ID })).toThrow(/copied project identity/);
    expect(resolveIdentity(r, { commonDir: '/r/.git', sharedId: ID, attach: true }).source).toBe('attached');
    const n = resolveIdentity(r, { commonDir: '/r/.git', sharedId: ID, newIdentity: true });
    expect(n.projectId).not.toBe(ID);
    expect(n.replacesSharedId).toBe(ID);
  });

  it('ignores a shared projectId that is not a UUID (it becomes a host path segment)', async () => {
    const env = withHome();
    try {
      const repo = makeRepo(env.root);
      mkdirSync(join(repo, '.minions'));
      for (const bad of ['../../../../tmp/evil', `${ID}/../x`, 42]) {
        writeFileSync(join(repo, '.minions', 'config.json'), JSON.stringify({ projectId: bad }));
        expect(await sharedProjectId(repo)).toBeUndefined();
      }
      writeFileSync(join(repo, '.minions', 'config.json'), JSON.stringify({ projectId: ID }));
      expect(await sharedProjectId(repo)).toBe(ID);
    } finally { env.cleanup(); }
  });

  it('bindProject replaces older bindings of the same common dir', () => {
    const r = bindProject(reg({ old: entry('/r/.git'), [ID]: entry('/x/.git') }), 'new', entry('/r/.git'));
    expect(Object.keys(r.projects).sort()).toEqual([ID, 'new'].sort());
  });
});

describe('discovery', () => {
  let env: ReturnType<typeof withHome>;
  beforeEach(() => { env = withHome(); });
  afterEach(() => env.cleanup());

  it('reads git metadata and package scripts without running them', async () => {
    const repo = makeRepo(env.root);
    const d = await discover(repo);
    expect(d.git).toMatchObject({ currentBranch: 'main', baseBranch: 'main', remoteUrl: null, dirty: false, userName: 'Ada Lovelace', userEmail: 'ada@example.com' });
    expect(d.verificationCommands).toEqual(['npm run lint', 'npm test']);
    expect(d.instructions).toMatchObject({ claudeMd: false, agentsMd: false, claudeDir: false });
    expect(d.host.cpus).toBeGreaterThan(0);
  });

  it('proposes commands per package manager and skips placeholder test scripts', () => {
    expect(proposeVerification({ test: 'echo "Error: no test specified" && exit 1' }, 'npm')).toEqual([]);
    expect(proposeVerification({ test: 'jest', typecheck: 'tsc' }, 'pnpm')).toEqual(['pnpm run typecheck', 'pnpm test']);
  });

  it('proposes setupCommands from the lockfile (none without one)', async () => {
    expect(proposeSetup(new Set(['package.json', 'package-lock.json']))).toEqual(['npm ci']);
    expect(proposeSetup(new Set(['package.json', 'npm-shrinkwrap.json']))).toEqual(['npm ci']);
    expect(proposeSetup(new Set(['package.json', 'pnpm-lock.yaml']))).toEqual(['pnpm i --frozen-lockfile']);
    expect(proposeSetup(new Set(['package.json', 'yarn.lock']))).toEqual(['yarn --immutable']);
    expect(proposeSetup(new Set(['package.json']))).toEqual([]);
    const repo = makeRepo(env.root);
    expect((await discover(repo)).setupCommands).toEqual([]);
    writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion": 3}\n');
    expect((await discover(repo)).setupCommands).toEqual(['npm ci']);
  });

  it('strips credentials embedded in the remote URL', () => {
    expect(sanitizeRemoteUrl('https://x-access-token:ghp_secret@github.com/o/r.git')).toBe('https://github.com/o/r.git');
    expect(sanitizeRemoteUrl('https://ghp_secret@github.com/o/r.git')).toBe('https://github.com/o/r.git');
    expect(sanitizeRemoteUrl('ssh://git:pw@github.com/o/r.git')).toBe('ssh://git@github.com/o/r.git');
    expect(sanitizeRemoteUrl('git@github.com:o/r.git')).toBe('git@github.com:o/r.git');
    expect(sanitizeRemoteUrl('https://github.com/o/r.git')).toBe('https://github.com/o/r.git');
    expect(sanitizeRemoteUrl(null)).toBeNull();
  });

});

describe('wizard', () => {
  let env: ReturnType<typeof withHome>;
  beforeEach(() => { env = withHome(); });
  afterEach(() => env.cleanup());

  it('asks only what nothing else answers: Claude auth without a default; never secrets', async () => {
    const repo = makeRepo(env.root);
    const discovery = await discover(repo);
    const questions: string[] = [];
    const io: WizardIO = {
      ask: async (q, def) => { questions.push(q); return q.startsWith('Claude authorization') ? '1' : def; },
      info: () => undefined,
    };
    const r = await runWizard({ discovery, projectId: ID, mode: 'supervised', yes: false, io });
    expect(r.asked).toEqual(['claudeAuth.method']);
    expect(r.claudeAuth).toEqual({ method: 'login' });
    expect(r.config).toMatchObject({ mode: 'supervised', visibility: 'private', intake: { startReady: true }, delivery: { merge: 'disabled' } });
    expect(r.config.verification.commands).toEqual(['npm run lint', 'npm test']);
    for (const q of questions) expect(q).not.toMatch(/token|password|secret|api key/i);
    // A default authorization (defaults.json or the previous project) answers that question too.
    const quiet = await runWizard({ discovery, projectId: ID, mode: 'independent', yes: false, io, auth: { default: { method: 'login' } } });
    expect(quiet.asked).toEqual([]);
  });

  it('takes the git identity from defaults.json over the repository config', async () => {
    const discovery = await discover(makeRepo(env.root));
    const r = await runWizard({ discovery, projectId: ID, mode: 'independent', yes: true, gitIdentity: { name: 'Bot', email: 'bot@example.com' } });
    expect(r.config.git.identity).toEqual({ name: 'Bot', email: 'bot@example.com' });
  });

  it('defaults verification.setupCommands from the lockfile and keeps none unset', async () => {
    const repo = makeRepo(env.root);
    writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    const discovery = await discover(repo);
    expect((await runWizard({ discovery, projectId: ID, mode: 'independent', yes: true })).config.verification.setupCommands).toEqual(['pnpm i --frozen-lockfile']);
    const bare = await discover(makeRepo(env.root, 'bare'));
    expect((await runWizard({ discovery: bare, projectId: ID, mode: 'independent', yes: true })).config.verification.setupCommands).toBeUndefined();
  });

  it('--yes accepts the mode defaults without asking', async () => {
    const repo = makeRepo(env.root);
    const r = await runWizard({ discovery: await discover(repo), projectId: ID, mode: 'independent', yes: true });
    expect(r.asked).toEqual([]);
    expect(r.config).toMatchObject({ mode: 'independent', visibility: 'shared' });
    expect(r.config).not.toHaveProperty('permissionMode');
  });

  it('--config uses a validated file; unknown fields fail', async () => {
    const repo = makeRepo(env.root);
    const { writeFileSync } = await import('node:fs');
    const cfg = modeDefaults('supervised', { baseBranch: 'main', identity: { name: 'A', email: 'a@b' }, projectId: ID, packageVersion: '0.1.0' });
    const good = join(env.root, 'good.json');
    writeFileSync(good, JSON.stringify(cfg));
    const r = await runWizard({ discovery: await discover(repo), projectId: ID, mode: 'supervised', yes: false, configFile: good });
    expect(r.config.mode).toBe('supervised');
    const bad = join(env.root, 'bad.json');
    writeFileSync(bad, JSON.stringify({ ...cfg, extra: 1 }));
    await expect(runWizard({ discovery: await discover(repo), projectId: ID, mode: 'supervised', yes: false, configFile: bad })).rejects.toThrow(/extra: unknown field/);
  });
});

describe('transfer + doctor helpers', () => {
  it('flags tracked secret-looking files but not examples', () => {
    expect(secretLikePaths(['.env', 'app/.env.production', '.env.example', 'certs/server.pem', 'keys/id_rsa', 'keys/id_rsa.pub', 'src/index.ts', '.npmrc']))
      .toEqual(['.env', 'app/.env.production', 'certs/server.pem', 'keys/id_rsa', '.npmrc']);
  });

  it('export uses its own bundle name and refuses a copied file that is not a regular file', async () => {
    const env = withHome();
    try {
      const repo = makeRepo(env.root);
      const dirs = { import: join(env.root, 'rt', 'import'), exports: join(env.root, 'rt', 'exports') };
      mkdirSync(dirs.exports, { recursive: true });
      const fetched: string[][] = [];
      const target: TransferTarget = {
        dirs, hostFs: true,
        // runtime output names a traversal path: it must be ignored; the agent-writable bundle is swapped for a symlink
        exec: async (args) => {
          symlinkSync(join(repo, '.git', 'config'), args[3]!);
          return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: { path: `${dirs.exports}/..`, refs: ['refs/heads/main'] } }) };
        },
        putFile: async () => undefined,
        getFile: async (src, dst) => { fetched.push([src, dst]); },
      };
      await expect(exportRepo({ ...project(), repoPath: repo }, { target, repoPath: repo })).rejects.toMatchObject({ code: 'PRECONDITION' });
      expect(fetched).toEqual([]);
      expect(readdirSync(projectPaths(ID).exportsDir)).toEqual([]);
    } finally { env.cleanup(); }
  });

  it('node version check', () => {
    expect(nodeVersionOk('v22.13.0')).toBe(true);
    expect(nodeVersionOk('v22.12.1')).toBe(false);
    expect(nodeVersionOk('v25.1.0')).toBe(true);
  });
});
