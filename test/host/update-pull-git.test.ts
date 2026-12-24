// The pull of the owner's `/update` against real temporary git repositories (integration tier: runs git); the build,
// the fleet upgrade and the runtimes are fakes.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../../src/core/exec.js';
import { runOwnerUpdate, type UpdateDeps } from '../../src/host/update-pass.js';
import type { CliCheck } from '../../src/host/upgrade-source.js';
import { git, makeRepo, withHome } from './fixtures.js';

let home: ReturnType<typeof withHome>;
beforeEach(() => { home = withHome(); });
afterEach(() => home.cleanup());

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
  const project = { projectId: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'minions', repoPath: repo, baseBranch: 'main' };
  const w = {
    repo, commit, start: git(repo, 'rev-parse', 'main'), agents: '', built: [] as string[], outbox: [] as string[],
    push: (sha: string) => git(repo, 'push', '-q', origin, `${sha}:refs/heads/main`),
    head: () => git(repo, 'rev-parse', 'HEAD'),
    async update() {
      const deps: Partial<UpdateDeps> = {
        handle: async () => async (args, input) => { if (args[1] === 'notify') w.outbox.push(input!); return ok({}); },
        runner: async (cmd, args, o) => (cmd === 'git' ? run(cmd, args, o) : args.includes('--all') ? ok({ ok: true, projects: [] }) : ok({})),
        installed: async () => ({ path: repo, realPath: repo, kind: 'link', version: '0.1.0', stamp: null, resolved: null, running: true }),
        check: async () => ({ action: 'rebuild' }) as CliCheck,
        apply: async () => { w.built.push(w.head()); },
        backup: async () => ({ name: 'b', file: join(home.root, 'b.tgz'), version: '0.1.0', stamp: '' }),
        exportAgents: async () => { if (w.agents) git(repo, 'update-ref', 'refs/remotes/minions/main', w.agents); return true; },
      };
      await runOwnerUpdate(project.projectId, [project], () => undefined, deps);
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

  it('an unreachable upstream is reported and the agents\' work still comes in', async () => {
    const w = world();
    git(w.repo, 'remote', 'set-url', 'origin', join(home.root, 'gone.git'));
    w.agents = w.commit('main', 'agents.txt');
    const text = await w.update();
    expect(w.built).toEqual([w.agents]);
    expect(text).toContain('Upstream origin could not be reached, so its new commits are not included');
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
