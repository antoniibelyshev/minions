// `new project` in General and the same kind of project from `minions setup` (docs/design/minions-server.md S4), on real
// temporary repositories with a fake Telegram, start and runtime.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../src/plugin/generate.js', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  return { generatePlugin: async (_cfg: unknown, outDir: string) => { await mkdir(outDir, { recursive: true }); await writeFile(join(outDir, 'coordinator.md'), 'x\n'); return []; } };
});

const { loadDefaults, saveDefaults } = await import('../../src/host/auth.js');
const { loadCredentialRefs, provisionPublisherToken } = await import('../../src/host/credentials.js');
const { runDefaultsSet } = await import('../../src/host/defaults-cli.js');
const { runInit } = await import('../../src/host/install.js');
const { GOALS_QUESTION, newProject } = await import('../../src/host/new-project.js');
const { loadProjectJson } = await import('../../src/host/project.js');
const { loadRegistry } = await import('../../src/host/registry.js');
const { runSetup } = await import('../../src/host/setup.js');
const { git, makeRepo, withHome } = await import('./fixtures.js');

let env: ReturnType<typeof withHome>;
let projects: string;
beforeEach(async () => {
  env = withHome();
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); // no identity but the one in the defaults
  vi.stubEnv('MINIONS_CREDENTIAL_STORE', 'file');
  projects = join(env.root, 'projects');
  await saveDefaults({ claudeAuth: { method: 'login' }, git: { name: 'Owner', email: 'o@example.test' }, telegram: { owner: '42', group: '-1001234567890' }, projects: { dir: projects } });
});
afterEach(() => { vi.unstubAllEnvs(); env.cleanup(); });

/** General with a fake Telegram and team; `fail` names the step that fails. */
function general(onHub = false) {
  const s = { fail: '', topics: [] as unknown[], starts: [] as string[], asked: [] as string[] };
  const send = async (args: string) => {
    const jobs: (() => Promise<void>)[] = [];
    const told: string[] = [];
    const answer = await newProject(args, {
      queue: { add: (job) => { jobs.push(job); }, busy: () => jobs.length > 0 },
      tell: async (t) => { told.push(t); },
      api: onHub ? null : { callRetry: async (method, body) => {
        if (s.fail === 'topic') throw new Error('Bad Request: not enough rights');
        s.topics.push([method, body]);
        return { message_thread_id: 77 };
      } },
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
  expect(told).toEqual(['blog is ready: https://t.me/c/1234567890/77']);
  expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# blog\n');
  expect(git(repo, 'log', '--format=%an <%ae>', 'main')).toBe('Owner <o@example.test>');
  expect(git(repo, 'status', '--porcelain') + git(repo, 'remote')).toBe('');
  const { entry, project } = await only();
  expect(entry).toMatchObject({ repoPath: repo, visibility: 'private', topicId: 77, autostart: true });
  expect(project).toMatchObject({ mode: 'independent', layout: 'checkout', baseBranch: 'main', telegramOwner: '42', claudeAuth: { method: 'login' } });
  expect(g.topics).toEqual([['createForumTopic', { chat_id: -1001234567890, name: 'blog' }]]);
  expect(g.starts).toEqual([repo]);
  expect(g.asked).toEqual([`new-project:goals ${GOALS_QUESTION}`]);
});

it('a path, also with spaces, registers the repository as it is', async () => {
  mkdirSync(join(env.root, 'my code'));
  const repo = makeRepo(env.root, 'my code/Web Shop');
  const before = [git(repo, 'rev-parse', 'HEAD'), readdirSync(repo)];
  const { told } = await general().send(`shop ${repo}`);
  expect(told).toEqual(['shop is ready: https://t.me/c/1234567890/77\nCommands in General know it by its folder: Web Shop.']);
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
  expect([told, g.topics, files()]).toEqual([[], [], before]);
});

it.each([['the name alone', ''], ['a path', 'x']])('the same command goes on after each failure, with %s, and is refused once it is done', async (_, own) => {
  const args = own ? `blog ${makeRepo(env.root, 'blog')}` : 'blog';
  const g = general();
  for (const [step, why] of [['topic', 'not enough rights'], ['start', 'no tmux'], ['question', 'not prepared']] as const) {
    g.fail = step;
    expect((await g.send(args)).told).toEqual([expect.stringMatching(new RegExp(`^blog is not finished: .*${why}[^]*Send the same command again`))]);
  }
  g.fail = '';
  const { answer, told } = await g.send(args);
  expect(answer).toMatch(/^Going on with blog/);
  expect(told).toEqual([expect.stringMatching(/^blog is ready/)]);
  expect(g.topics).toHaveLength(1);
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

/** `minions setup --yes` with a fake runtime, host service and Telegram. */
async function setup(path: string, refuseTopic = false) {
  const calls: string[] = [];
  const r = await runSetup({
    path, mode: 'independent', visibility: 'private', yes: true,
    fetch: (async (url: string) => {
      calls.push(String(url).split('/').pop()!);
      return new Response(JSON.stringify(refuseTopic ? { ok: false, error_code: 400, description: 'not enough rights' } : { ok: true, result: { message_thread_id: 88 } }), { status: refuseTopic ? 400 : 200 });
    }) as never,
    publisher: { enable: async () => { throw new Error('unused'); }, ensureService: async () => ({ action: 'unchanged', kind: null, path: null, started: true, warnings: [] }) },
    runtime: {
      kind: async () => 'host', containerRunning: async () => false, start: async () => undefined, repoPresent: async () => true,
      importRepo: async () => { throw new Error('unused'); }, launchCoordinator: async () => ({ action: 'started' }), attachCommand: () => 'attach',
    },
  });
  return { calls, telegram: r.steps.find((s) => s.id === 'telegram')! };
}

it('setup gives a new project the checkout layout and a topic when a group is bound; a rerun goes on after a failure', async () => {
  await provisionPublisherToken({ token: `1234567:${'A'.repeat(35)}` });
  const repo = makeRepo(env.root);
  expect((await setup(repo, true)).telegram).toMatchObject({ status: 'failed', detail: expect.stringContaining('not enough rights') });
  expect((await only()).entry).not.toHaveProperty('topicId');
  expect(await setup(repo)).toMatchObject({ calls: ['createForumTopic'], telegram: { status: 'done', detail: expect.stringContaining('https://t.me/c/1234567890/88') } });
  expect(await setup(repo)).toMatchObject({ calls: [], telegram: { status: 'kept' } });
  const { entry, project } = await only();
  expect(entry).toMatchObject({ topicId: 88, autostart: true });
  expect(project.layout).toBe('checkout');
});

it('setup keeps the old kind without a group, and for a project that already has it', async () => {
  const repo = makeRepo(env.root);
  const d = await loadDefaults();
  await saveDefaults({ ...d, telegram: { owner: '42' } });
  for (const bound of [false, true]) {
    if (bound) await saveDefaults(d);
    expect(await setup(repo)).toMatchObject({ calls: [], telegram: { status: 'skipped' } });
    const { entry, project } = await only();
    expect([entry.topicId, entry.autostart, project.layout]).toEqual([undefined, undefined, undefined]);
  }
});

it('with the server on telegram-hub the project gets a hub topic of its own, once', async () => {
  const hub = join(env.root, 'hub');
  mkdirSync(join(hub, 'keys'), { recursive: true });
  writeFileSync(join(hub, 'keys', '_admin.key'), 'admin\n');
  writeFileSync(join(hub, 'keys', 'blog.key'), `thub_${'b'.repeat(32)}\n`);
  vi.stubEnv('TELEGRAM_HUB_DIR', hub);
  const added: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit = {}) => {
    if (String(url).endsWith('/admin/projects')) added.push(JSON.parse(String(init.body)));
    return Response.json({ name: 'blog', created: true, bot: 'hub_bot', paired: true });
  });
  try {
    await saveDefaults({ ...await loadDefaults(), telegram: undefined });
    await provisionPublisherToken({ token: `thub_${'s'.repeat(32)}` });
    const g = general(true);
    g.fail = 'start';
    expect((await g.send('blog')).told).toEqual([expect.stringMatching(/not finished: .*no tmux/)]);
    g.fail = '';
    expect((await g.send('blog')).told).toEqual([expect.stringMatching(/^blog is ready: the topic blog in your chat with the hub's bot/)]);
  } finally { vi.unstubAllGlobals(); }
  const { entry, project } = await only();
  expect(entry).toMatchObject({ autostart: true });
  expect(entry).not.toHaveProperty('topicId');
  expect(project.layout).toBe('checkout');
  expect((await loadCredentialRefs(project.projectId)).telegram?.botId).toMatch(/^hub:/);
  expect(added).toHaveLength(1);
});
