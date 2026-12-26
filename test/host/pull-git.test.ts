// The base fast-forward of `/update` against real temp git repos (integration tier: runs git). Untracked files do
// not block it unless the incoming range adds a path one occupies; tracked changes still do. And the whole
// `/update` of the owner: there the build, the fleet upgrade and the runtimes are fakes.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../../src/core/exec.js';
import { hostRuntimePaths } from '../../src/core/paths.js';
import { LAST_CLONE_COMMIT, type ProjectJson } from '../../src/host/project.js';
import { fastForwardBase } from '../../src/host/pull.js';
import { runOwnerUpdate, updatePass, type UpdateDeps } from '../../src/host/update-pass.js';
import type { CliCheck } from '../../src/host/upgrade-source.js';
import { git, makeRepo, withHome } from './fixtures.js';

let home: ReturnType<typeof withHome>;
beforeEach(() => { home = withHome(); });
afterEach(() => home.cleanup());

describe('pull: base fast-forward in a real checkout', () => {
  /** main checked out, refs/remotes/minions/main one commit ahead that adds `added` (as an export leaves it). */
  function repo(added: Record<string, string> = { 'feature.txt': 'agent\n' }) {
    const r = makeRepo(home.root);
    const base = git(r, 'rev-parse', 'HEAD');
    git(r, 'checkout', '-q', '-b', 'tmp');
    for (const [p, c] of Object.entries(added)) { mkdirSync(join(r, p, '..'), { recursive: true }); writeFileSync(join(r, p), c); }
    git(r, 'add', '.');
    git(r, 'commit', '-q', '-m', 'agent work');
    const ahead = git(r, 'rev-parse', 'HEAD');
    git(r, 'checkout', '-q', 'main');
    git(r, 'update-ref', 'refs/remotes/minions/main', ahead);
    git(r, 'branch', '-q', '-D', 'tmp');
    return { r, base, ahead };
  }

  it('fast-forwards with only untracked files present (the owner\'s .minions/) and keeps them', async () => {
    const s = repo();
    mkdirSync(join(s.r, '.minions'));
    writeFileSync(join(s.r, '.minions', 'config.json'), '{}\n');
    writeFileSync(join(s.r, '.minions', 'goals.md'), '# goals\n');
    const res = await fastForwardBase(s.r, 'main');
    expect(res).toMatchObject({ action: 'fast-forward', applied: true, from: s.base, to: s.ahead });
    expect(git(s.r, 'rev-parse', 'main')).toBe(s.ahead);
    expect(readFileSync(join(s.r, '.minions', 'goals.md'), 'utf8')).toBe('# goals\n');
  });

  it('refuses and names the path when the range adds a file an untracked one occupies', async () => {
    const s = repo({ '.minions/goals.md': 'from the agents\n' });
    mkdirSync(join(s.r, '.minions'));
    writeFileSync(join(s.r, '.minions', 'goals.md'), '# mine\n');
    const res = await fastForwardBase(s.r, 'main');
    expect(res).toMatchObject({ action: 'skipped', applied: false });
    expect(res.reason).toMatch(/minions\/main adds \.minions\/goals\.md, which an untracked file in the checkout occupies/);
    expect(git(s.r, 'rev-parse', 'main')).toBe(s.base);
    expect(readFileSync(join(s.r, '.minions', 'goals.md'), 'utf8')).toBe('# mine\n');
  });

  it('refuses when an untracked file sits where the range needs a directory', async () => {
    const s = repo({ 'docs/new/page.md': 'x\n' });
    mkdirSync(join(s.r, 'docs'), { recursive: true });
    writeFileSync(join(s.r, 'docs', 'new'), 'a file\n');
    const res = await fastForwardBase(s.r, 'main');
    expect(res).toMatchObject({ action: 'skipped', applied: false });
    expect(res.reason).toMatch(/adds docs\/new,/);
  });

  it('still refuses on a tracked modification', async () => {
    const s = repo();
    writeFileSync(join(s.r, 'README.md'), '# local edit\n');
    const res = await fastForwardBase(s.r, 'main');
    expect(res).toMatchObject({ action: 'skipped', applied: false, reason: expect.stringMatching(/1 uncommitted change\(s\) to tracked files/) });
    expect(git(s.r, 'rev-parse', 'main')).toBe(s.base);
  });
});

function world() {
  const repo = makeRepo(home.root);
  writeFileSync(join(repo, 'package.json'), '{"name":"minions","version":"0.1.0"}');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'package');
  const origin = join(home.root, 'origin.git');
  git(repo, 'clone', '-q', '--bare', repo, origin);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'branch', '-q', '--set-upstream-to=origin/main', 'main');
  /** A commit on top of `from`, made in a worktree of its own. */
  let n = 0;
  const commit = (from: string, file: string) => {
    const dir = join(home.root, `work-${n++}`);
    git(repo, 'worktree', 'add', '-q', '--detach', dir, from);
    writeFileSync(join(dir, file), `${file}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', `Add ${file}`);
    return git(dir, 'rev-parse', 'HEAD');
  };
  const ok = (data: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' });
  const project = { projectId: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'minions', repoPath: repo, baseBranch: 'main', project: undefined as ProjectJson | undefined };
  const w = {
    repo, commit, start: git(repo, 'rev-parse', 'main'), agents: '', built: [] as string[], outbox: [] as string[],
    push: (sha: string) => git(repo, 'push', '-q', origin, `${sha}:refs/heads/main`),
    head: () => git(repo, 'rev-parse', 'HEAD'),
    /** The project was started and has no `layout`; the real agentsMissing() then answers. */
    oldClone() {
      const { bin, minionsShim } = hostRuntimePaths(project.projectId);
      mkdirSync(bin, { recursive: true });
      writeFileSync(minionsShim, '');
      project.project = {
        version: 1, projectId: project.projectId, repoPath: repo, gitCommonDir: join(repo, '.git'), visibility: 'private', runtime: 'host',
        mode: 'supervised', baseBranch: 'main', remoteUrl: null, gitIdentity: { name: 'Ada', email: 'ada@example.com' },
      };
    },
    async update(request = false) {
      if (w.agents) git(repo, 'update-ref', 'refs/remotes/minions/main', w.agents);
      const deps: Partial<UpdateDeps> = {
        handle: async () => async (args, input) => {
          if (args[1] === 'notify') w.outbox.push(input!);
          return ok({ activeLeases: [], requests: request ? [{ id: 'cr_0000000a', kind: 'upgrade', status: 'proposed' }] : [] });
        },
        runner: async (cmd, args, o) => (cmd === 'git' ? run(cmd, args, o) : args.at(-1) === 'upgrade' ? ok({ ok: true, projects: [] }) : ok({})),
        installed: async () => ({ path: repo, realPath: repo, kind: 'link', version: '0.1.0', stamp: null, resolved: null, running: true }),
        check: async () => ({ action: 'rebuild' }) as CliCheck,
        apply: async () => { w.built.push(w.head()); },
        backup: async () => ({ name: 'b', file: join(home.root, 'b.tgz'), version: '0.1.0', stamp: '' }),
        ...(project.project ? {} : { agentsMissing: async () => null }),
      };
      if (request) await updatePass(deps).run(project, { publisher: null, log: () => undefined, projects: [project] });
      else await runOwnerUpdate(project.projectId, [project], () => undefined, deps);
      return w.outbox.at(-1)!;
    },
  };
  return w;
}

describe('/update pulls a linked checkout', () => {
  it('to the commit that has upstream and the agents\' work, keeping untracked files', async () => {
    const w = world();
    const up = w.commit('main', 'upstream.txt');
    w.push(up);
    w.agents = w.commit(up, 'agents.txt');
    writeFileSync(join(w.repo, 'mine.txt'), 'mine\n');
    const text = await w.update();
    expect(w.head()).toBe(w.agents);
    expect(w.built).toEqual([w.agents]);
    expect(text).toMatch(/Commits brought in \(2\):\n- \w+ Add agents\.txt\n- \w+ Add upstream\.txt\n/);
    expect(readFileSync(join(w.repo, 'mine.txt'), 'utf8')).toBe('mine\n');
    expect(await w.update()).toContain('No new commits.');
  });

  it('an upgrade request pulls nothing; its report says how far main is behind minions/main', async () => {
    const w = world();
    w.agents = w.commit(w.commit('main', 'one.txt'), 'two.txt');
    git(w.repo, 'update-ref', 'refs/remotes/minions/main', w.agents);
    expect(await w.update(true)).toContain('your main is 2 commits behind minions/main');
    expect(w.built).toEqual([w.start]);
    expect(await w.update()).not.toContain('behind minions/main');
  });

  it('an unreachable upstream is reported and the agents\' work still comes in', async () => {
    const w = world();
    git(w.repo, 'remote', 'set-url', 'origin', join(home.root, 'gone.git'));
    w.agents = w.commit('main', 'agents.txt');
    const text = await w.update();
    expect(w.built).toEqual([w.agents]);
    expect(text).toContain('Upstream origin could not be reached, so its new commits are not included');
  });

  it('a project whose agents have a private clone: builds without their work and the report says so', async () => {
    const w = world();
    const up = w.commit('main', 'upstream.txt');
    w.push(up);
    w.agents = w.commit(up, 'agents.txt'); // left by an older version's export
    w.oldClone();
    const text = await w.update();
    expect(w.built).toEqual([up]);
    expect(text).toContain('The agents\' work was not fetched: its agents still work in a private clone');
    expect(text).toContain(LAST_CLONE_COMMIT);
  });

  it('stops before the build and changes nothing: diverged, a tracked change in the way, another branch', async () => {
    const w = world();
    w.push(w.commit('main', 'upstream.txt'));
    w.agents = w.commit('main', 'agents.txt');
    expect(await w.update()).toContain('origin/main and minions/main have diverged; nothing was changed.');

    w.agents = '';
    git(w.repo, 'update-ref', '-d', 'refs/remotes/minions/main');
    writeFileSync(join(w.repo, 'package.json'), '{"name":"minions","version":"0.2.0"}');
    expect(await w.update()).toMatch(/1 uncommitted change\(s\) to tracked files: commit or stash, then git merge --ff-only origin\/main \(in /);
    expect(readFileSync(join(w.repo, 'package.json'), 'utf8')).toContain('0.2.0');
    git(w.repo, 'checkout', '-q', '--', 'package.json');

    git(w.repo, 'switch', '-q', '-c', 'wip');
    expect(await w.update()).toMatch(/is on wip, not main\. Run: cd .* git switch main/);
    expect(w.built).toEqual([]);
    expect(w.head()).toBe(w.start);
  });
});
