// `new project` in the server's topic and the same kind of project from `minions setup` (docs/design/minions-server.md S4), on real
// temporary repositories with a fake telegram-hub, start and runtime.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/plugin/generate.js', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  return { generatePlugin: async (_cfg: unknown, outDir: string) => { await mkdir(outDir, { recursive: true }); await writeFile(join(outDir, 'coordinator.md'), 'x\n'); return []; } };
});

const { loadDefaults, saveDefaults } = await import('../../src/host/auth.js');
const { loadCredentialRefs, provisionPublisherToken, readTelegramToken, removePublisherToken } = await import('../../src/host/credentials.js');
const { runDefaultsSet } = await import('../../src/host/defaults-cli.js');
const { runInit } = await import('../../src/host/install.js');
const { GOALS_QUESTION, newProject } = await import('../../src/host/new-project.js');
const { loadProjectJson } = await import('../../src/host/project.js');
const { loadRegistry } = await import('../../src/host/registry.js');
const { runSetup } = await import('../../src/host/setup.js');
const { projectPaths } = await import('../../src/core/paths.js');
const { git, makeRepo, withHome } = await import('./fixtures.js');
const { scripted } = await import('./setup-fakes.js');
const { runProgram } = await import('../run-cli.js');
const { buildProgram } = await import('../../src/program.js');

let env: ReturnType<typeof withHome>;
let projects: string;
let hub: Awaited<ReturnType<typeof fakeHub>>;
beforeEach(async () => {
  env = withHome();
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); // no identity but the one in the defaults
  vi.stubEnv('MINIONS_CREDENTIAL_STORE', 'file');
  projects = join(env.root, 'projects');
  await saveDefaults({ claudeAuth: { method: 'login' }, git: { name: 'Owner', email: 'o@example.test' }, telegram: { owner: '42' }, projects: { dir: projects } });
  hub = await fakeHub();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); env.cleanup(); });

/** A telegram-hub that knows a project by its path, as the real one: the same path returns the project it already is. */
async function fakeHub(projects: Record<string, string> = {}) {
  const state = { down: false };
  const dir = join(env.root, 'hub');
  mkdirSync(join(dir, 'keys'), { recursive: true });
  const key = (name: string) => `thub_${name.replaceAll('-', '_').padEnd(32, '0')}`;
  const write = (name: string) => writeFileSync(join(dir, 'keys', `${name}.key`), `${key(name)}\n`);
  writeFileSync(join(dir, 'keys', '_admin.key'), 'admin\n');
  Object.values(projects).forEach(write);
  vi.stubEnv('TELEGRAM_HUB_DIR', dir);
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit = {}) => {
    if (state.down) return Response.json({ error: { message: 'no such folder' } }, { status: 400 });
    if (String(url).endsWith('/admin/projects')) {
      const { name, path } = JSON.parse(String(init.body)) as { name: string; path: string };
      const created = !projects[path];
      if (created) write(projects[path] = name);
      return Response.json({ name: projects[path], created });
    }
    const auth = new Headers(init.headers).get('authorization');
    return Response.json({ name: Object.values(projects).find((n) => auth === `Bearer ${key(n)}`), bot: 'hub_bot', paired: true });
  });
  await provisionPublisherToken({ token: `thub_${'s'.repeat(32)}` });
  /** The key the only minions project stores. */
  const stored = async () => {
    const id = Object.keys((await loadRegistry()).projects)[0]!;
    return (await loadCredentialRefs(id)).telegram ? readTelegramToken(id) : null;
  };
  return Object.assign(state, { projects, key, stored });
}

/** The server's topic with a fake team; `fail` names the step that fails. */
function general() {
  const s = { fail: '', starts: [] as string[], asked: [] as string[] };
  const send = async (args: string) => {
    const jobs: (() => Promise<void>)[] = [];
    const told: string[] = [];
    hub.down = s.fail === 'topic';
    const answer = await newProject(args, {
      queue: { add: (job) => { jobs.push(job); }, busy: () => jobs.length > 0 },
      tell: async (t) => { told.push(t); },
      deps: {
        start: async (p) => { s.starts.push(p.repoPath); return s.fail === 'start' ? { ok: false, detail: 'no tmux' } : { ok: true, detail: '' }; },
        handle: async () => (s.fail === 'question' ? null : { exec: async (argv, input) => { s.asked.push(`${argv[4]} ${input}`); return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: '' } as never; } }),
      },
    });
    for (const job of jobs) await job();
    return { answer, told };
  };
  return Object.assign(s, { send });
}
const only = async () => {
  const all = Object.entries((await loadRegistry()).projects);
  expect(all).toHaveLength(1);
  return { entry: all[0]![1], project: await loadProjectJson(all[0]![0]) };
};
const files = () => (readdirSync(env.root, { recursive: true }) as string[]).sort();

it('a name alone creates the repository, registers it, opens its topic, starts the team and asks for the goals', async () => {
  git(env.root, 'init', '-q'); // a repository around the projects directory is not the project
  const g = general();
  const { answer, told } = await g.send('blog');
  const repo = join(projects, 'blog');
  expect(answer).toBe(`Creating blog in ${repo}. I tell you when its team runs.`);
  expect(told).toEqual(["blog is ready: the topic blog in your chat with the hub's bot"]);
  expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# blog\n');
  expect(git(repo, 'log', '--format=%an <%ae>', 'main')).toBe('Owner <o@example.test>');
  expect(git(repo, 'status', '--porcelain') + git(repo, 'remote')).toBe('');
  const { entry, project } = await only();
  expect(entry).toMatchObject({ repoPath: repo, visibility: 'private', autostart: true });
  expect(project).toMatchObject({ mode: 'independent', layout: 'checkout', baseBranch: 'main', telegramOwner: '42', claudeAuth: { method: 'login' } });
  expect(hub.projects).toEqual({ [repo]: 'blog' });
  expect(await hub.stored()).toBe(hub.key('blog'));
  expect(g.starts).toEqual([repo]);
  expect(g.asked).toEqual([`new-project:goals ${GOALS_QUESTION}`]);
});

it('a path, also with spaces, registers the repository as it is', async () => {
  mkdirSync(join(env.root, 'my code'));
  const repo = makeRepo(env.root, 'my code/Web Shop');
  const before = [git(repo, 'rev-parse', 'HEAD'), readdirSync(repo)];
  const { told } = await general().send(`shop ${repo}`);
  expect(told).toEqual(["shop is ready: the topic web-shop in your chat with the hub's bot\nCommands in General know it by its folder: Web Shop."]);
  expect([git(repo, 'rev-parse', 'HEAD'), readdirSync(repo)]).toEqual(before);
  expect(git(repo, 'status', '--porcelain')).toBe('');
  expect((await only()).project).toMatchObject({ repoPath: repo, layout: 'checkout' });
});

it.each<[string, (root: string) => string | Promise<string>, RegExp]>([
  ['a bad name', () => '../x', /A name has/],
  ['missing defaults', async () => { await saveDefaults({ telegram: (await loadDefaults()).telegram }); return 'blog'; }, /set auth login` and `minions defaults set git\.name <name>` and `minions defaults set git\.email/],
  ['a registered name', async (root) => { await runInit({ path: makeRepo(root, 'blog'), mode: 'independent', visibility: 'private', yes: true }); return 'blog'; }, /blog is already registered/],
  ['a worktree of a registered repository', async (root) => {
    const repo = makeRepo(root);
    await runInit({ path: repo, mode: 'independent', visibility: 'private', yes: true });
    git(repo, 'worktree', 'add', '-q', '--detach', join(root, 'wt'));
    return `blog ${join(root, 'wt')}`;
  }, /repo is already registered/],
  ['an existing repository under the name', (root) => { mkdirSync(join(root, 'projects')); makeRepo(root, 'projects/blog'); return 'blog'; }, /already a git repository\. To register it, send `new project blog \//],
  ['a folder that is not empty', (root) => { mkdirSync(join(root, 'projects', 'blog'), { recursive: true }); writeFileSync(join(root, 'projects', 'blog', 'x'), ''); return 'blog'; }, /not empty/],
  ['a relative path', () => 'blog code/blog', /must start with/],
  ['a missing path', (root) => `blog ${root}/none`, /no folder/],
  ['a folder without a repository', (root) => { mkdirSync(join(root, 'plain')); return `blog ${root}/plain`; }, /not a git repository/],
  ['a folder inside a repository', (root) => { const r = makeRepo(root); mkdirSync(join(r, 'sub')); return `blog ${r}/sub`; }, /inside the repository/],
  ['a repository without commits', (root) => { git(root, 'init', '-q', '-b', 'main', 'new'); return `blog ${root}/new`; }, /at least one commit/],
  ['a bare repository', (root) => { git(root, 'clone', '-q', '--bare', makeRepo(root), 'bare'); return `blog ${root}/bare`; }, /a bare repository/],
  ['the minions home', (root) => { mkdirSync(join(root, 'home'), { recursive: true }); return `blog ${makeRepo(join(root, 'home'))}`; }, /must not contain each other/],
])('refuses %s and leaves no file behind', async (_, prepare, why) => {
  const args = await prepare(env.root);
  const before = files();
  const g = general();
  const { answer, told } = await g.send(args);
  expect(answer).toMatch(/^Not created: /);
  expect(answer).toMatch(why);
  expect([told, hub.projects, files()]).toEqual([[], {}, before]);
});

it.each([['the name alone', ''], ['a path', 'x']])('the same command goes on after each failure, with %s, and is refused once it is done', async (_, own) => {
  const args = own ? `blog ${makeRepo(env.root, 'blog')}` : 'blog';
  const g = general();
  for (const [step, why] of [['topic', 'no such folder'], ['start', 'no tmux'], ['question', 'not prepared']] as const) {
    g.fail = step;
    expect((await g.send(args)).told).toEqual([expect.stringMatching(new RegExp(`^blog is not finished: .*${why}[^]*Send the same command again`))]);
  }
  g.fail = '';
  const { answer, told } = await g.send(args);
  expect(answer).toMatch(/^Going on with blog/);
  expect(told).toEqual([expect.stringMatching(/^blog is ready/)]);
  expect(Object.keys(hub.projects)).toHaveLength(1);
  const { entry } = await only();
  expect(git(entry.repoPath, 'rev-list', '--count', 'main')).toBe('1');
  expect((await g.send(args)).answer).toMatch(/^Not created: blog is already registered/);
});

it('goes on with a repository whose creation was cut before its first commit', async () => {
  const repo = join(projects, 'blog');
  mkdirSync(join(env.home, 'service', 'new'), { recursive: true });
  writeFileSync(join(env.home, 'service', 'new', 'blog.json'), JSON.stringify({ version: 1, path: repo }));
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  expect((await general().send('blog')).told).toEqual([expect.stringMatching(/^blog is ready/)]);
  expect(git(repo, 'ls-tree', '--name-only', 'main')).toBe('README.md');
});

it('projects.dir is ~/projects unless set, stored absolute, and never inside the minions home', async () => {
  expect((await runDefaultsSet('projects.dir', undefined)).projects.dir).toBe(join(homedir(), 'projects'));
  expect((await runDefaultsSet('projects.dir', '~/code')).projects.dir).toBe(join(homedir(), 'code'));
  await expect(runDefaultsSet('projects.dir', 'code')).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  await expect(runDefaultsSet('projects.dir', join(env.home, 'p'))).rejects.toThrow(/inside the minions home/);
  expect((await loadDefaults()).projects).toEqual({ dir: join(homedir(), 'code') });
});

/** `minions setup --yes` with a fake runtime and host service. */
async function setup(path: string, extra: Partial<Parameters<typeof runSetup>[0]> = {}) {
  const r = await runSetup({
    path, mode: 'independent', visibility: 'private', yes: true,
    publisher: { enable: async () => { throw new Error('unused'); }, ensureService: async () => ({ action: 'unchanged', kind: null, path: null, started: true, warnings: [] }) },
    runtime: {
      kind: async () => 'host', containerRunning: async () => false, start: async () => undefined,
      launchCoordinator: async () => ({ action: 'started' }), attachCommand: () => 'attach',
    },
    ...extra,
  });
  return { telegram: r.steps.find((s) => s.id === 'telegram')! };
}

it('setup gives a new project the checkout layout and a topic; a rerun goes on after a failure', async () => {
  const repo = makeRepo(env.root);
  hub.down = true;
  expect((await setup(repo)).telegram).toMatchObject({ status: 'failed', detail: expect.stringContaining('no such folder') });
  hub.down = false;
  expect((await setup(repo)).telegram).toMatchObject({ status: 'done', detail: expect.stringContaining('the topic repo') });
  expect((await setup(repo)).telegram.status).toBe('kept');
  const { entry, project } = await only();
  expect(entry.autostart).toBe(true);
  expect(project.layout).toBe('checkout');
});

it('without a server on telegram-hub, setup gives a project no topic and `new project` says what to run', async () => {
  await removePublisherToken();
  expect((await general().send('blog')).answer).toMatch(/^Not created: .*minions auth publisher --hub/);
  expect((await setup(makeRepo(env.root))).telegram).toMatchObject({ status: 'skipped' });
  const { entry, project } = await only();
  expect([entry.autostart, project.layout]).toEqual([undefined, 'checkout']);
});

/** `minions auth telegram --hub <args>` in `repo`: the exit code and output. */
async function authHub(repo: string, ...args: string[]) {
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(repo);
  try { return await runProgram(buildProgram(), ['--json', 'auth', 'telegram', '--hub', ...args]); } finally { cwd.mockRestore(); }
}

describe('a repository that already is a hub project of an app', () => {
  // With the folder's name too: the name alone does not tell that the path was taken.
  it.each(['mailmind', 'repo'])('setup without a terminal refuses (the app is "%s"), and registers the team under --hub-project', async (app) => {
    const repo = makeRepo(env.root);
    hub = await fakeHub({ [repo]: app });
    expect((await setup(repo)).telegram).toMatchObject({ status: 'failed', detail: expect.stringMatching(new RegExp(`already has the project "${app}".*consumer.*--hub-project <name>`)) });
    expect(await hub.stored()).toBeNull();
    expect((await setup(repo, { hubProject: 'repo-minions' })).telegram).toMatchObject({ status: 'done', detail: expect.stringContaining('the topic repo-minions') });
    const [id] = Object.keys((await loadRegistry()).projects);
    expect(hub.projects).toEqual({ [repo]: app, [projectPaths(id!).dir]: 'repo-minions' });
    expect(await hub.stored()).toBe(hub.key('repo-minions'));
    expect((await setup(repo)).telegram.status).toBe('kept'); // a rerun needs no name
  });

  it('setup in a terminal asks for the name', async () => {
    const repo = makeRepo(env.root);
    hub = await fakeHub({ [repo]: 'mailmind' });
    const s = scripted({ 'Name of the team\'s own': 'mail-team' });
    expect((await setup(repo, { yes: false, io: s.io })).telegram.status).toBe('done');
    expect(s.info.join('\n')).toContain('already has the project "mailmind"');
    expect(await hub.stored()).toBe(hub.key('mail-team'));
  });

  it('new project says how to connect it, and goes on after that', async () => {
    const repo = makeRepo(env.root, 'blog');
    hub = await fakeHub({ [repo]: 'mailmind' });
    const g = general();
    expect((await g.send(`blog ${repo}`)).told).toEqual([expect.stringMatching(/^blog is not finished: .*"mailmind".*consumer.*minions auth telegram --hub --hub-project <name>/)]);
    expect([await hub.stored(), g.starts]).toEqual([null, []]);
    expect(await authHub(repo, '--hub-project', 'blog-team')).toMatchObject({ code: 0 });
    expect((await g.send(`blog ${repo}`)).told).toEqual([expect.stringMatching(/^blog is ready/)]);
    expect(await hub.stored()).toBe(hub.key('blog-team'));
  });

  it('auth telegram --hub refuses it, registers a fresh path, and reuses the project of the same team', async () => {
    const repo = makeRepo(env.root);
    await runInit({ path: repo, mode: 'independent', visibility: 'private', yes: true });
    hub = await fakeHub({ [repo]: 'mailmind' });
    const refused = await authHub(repo);
    expect(refused.code).not.toBe(0);
    expect(refused.out).toMatch(/already has the project \\"mailmind\\".*--hub-project <name>/s);
    expect(await hub.stored()).toBeNull();
    delete hub.projects[repo]; // fresh
    for (const _ of ['registered', 'reused']) {
      expect(await authHub(repo)).toMatchObject({ code: 0 });
      expect([hub.projects[repo], await hub.stored()]).toEqual(['repo', hub.key('repo')]);
    }
  });
});

it('setup refuses --hub-project before any write while the server is not on telegram-hub', async () => {
  await removePublisherToken();
  await expect(setup(makeRepo(env.root), { hubProject: 'x' })).rejects.toMatchObject({ code: 'PRECONDITION' });
  expect((await loadRegistry()).projects).toEqual({});
});
