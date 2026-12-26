// Publishing against real git (integration tier): a bare repository as origin, the owner's clone with the agents' base
// exported as refs/remotes/minions/<base> (where their work lands), and planPublish / publishCommit from
// src/host/publish.ts: the binding to the agents' base, the fast-forward check, the secret and large-file scan, the
// direct push with the owner's checkout fast-forward, and pull-request mode with a stubbed `gh`.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run, type RunOptions } from '../../src/core/exec.js';
import { LARGE_FILE_BYTES, planPublish, prBranch, publishCommit } from '../../src/host/publish.js';
import { git, makeRepo, tempDir } from './fixtures.js';

const ID = ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.com'];
const roots: string[] = [];
const saved = process.env.GIT_CONFIG_GLOBAL;
beforeAll(() => { process.env.GIT_CONFIG_GLOBAL = '/dev/null'; });
afterAll(() => {
  if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved;
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function commit(repo: string, files: Record<string, string | Buffer>, message: string): string {
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(repo, p, '..'), { recursive: true }); writeFileSync(join(repo, p), c); }
  git(repo, 'add', '-A', '-f'); // -f: the seed ignores .env, and the scan must see one anyway
  git(repo, ...ID, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** origin (bare), the owner's clone on main, and an agents' clone whose main is two commits ahead, exported to the owner. */
function world(agentFiles: Record<string, string | Buffer>[] = [{ 'src/a.ts': 'export const a = 1;\n' }, { 'src/b.ts': 'export const b = 2;\n' }]) {
  const root = tempDir('minions-publish-');
  roots.push(root);
  const seed = makeRepo(root, 'seed');
  const origin = join(root, 'origin.git');
  git(root, 'clone', '-q', '--bare', seed, origin);
  const owner = join(root, 'owner');
  git(root, 'clone', '-q', origin, owner);
  const agents = join(root, 'agents');
  git(root, 'clone', '-q', origin, agents);
  const base = git(owner, 'rev-parse', 'HEAD');
  let head = base;
  agentFiles.forEach((f, i) => { head = commit(agents, f, `agent work ${i + 1}`); });
  git(owner, 'fetch', '-q', agents, '+refs/heads/*:refs/remotes/minions/*');
  return { root, origin, owner, agents, base, head };
}

const originHead = (w: { origin: string }, branch = 'main') => git(w.origin, 'rev-parse', `refs/heads/${branch}`);

describe('planPublish', () => {
  it('plans the outgoing range of an exported commit that fast-forwards origin', async () => {
    const w = world();
    const p = await planPublish({ repo: w.owner, base: 'main', sha: w.head });
    expect(p).toMatchObject({ refusal: null, from: w.base, commits: 2, files: 2, hits: [], subjects: ['agent work 2', 'agent work 1'] });
    expect(p.remoteUrl).toBe(w.origin);
  });

  it('refuses a commit that is unknown, or not on the agents\' base', async () => {
    const w = world();
    expect((await planPublish({ repo: w.owner, base: 'main', sha: 'f'.repeat(40) })).refusal?.code).toBe('unknown-commit');
    git(w.agents, 'checkout', '-q', '-b', 'side');
    const side = commit(w.agents, { 'side.txt': 'x\n' }, 'side');
    git(w.owner, 'fetch', '-q', w.agents, '+refs/heads/*:refs/remotes/minions/*');
    const p = await planPublish({ repo: w.owner, base: 'main', sha: side });
    expect(p.refusal).toMatchObject({ code: 'not-on-base', message: expect.stringMatching(/not on the agents' main \(minions\/main\)/) });
  });

  it('refuses when origin moved (not a fast-forward) and when there is nothing new', async () => {
    const w = world();
    const other = join(w.root, 'other');
    git(w.root, 'clone', '-q', w.origin, other);
    commit(other, { 'theirs.txt': 'x\n' }, 'pushed elsewhere');
    git(other, 'push', '-q', 'origin', 'main');
    expect((await planPublish({ repo: w.owner, base: 'main', sha: w.head })).refusal?.code).toBe('diverged');
    const v = world();
    expect((await planPublish({ repo: v.owner, base: 'main', sha: v.base })).refusal?.code).toBe('up-to-date');
  });

  it('is unavailable without a remote', async () => {
    const w = world();
    git(w.owner, 'remote', 'remove', 'origin');
    expect((await planPublish({ repo: w.owner, base: 'main', sha: w.head })).refusal).toMatchObject({ code: 'no-remote', message: expect.stringMatching(/publishing is unavailable/) });
  });

  it('refuses secret-like files, secret-shaped added lines and large files, naming paths but never values', async () => {
    const key = ['-----BEGIN OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXktdjEAAAAA', '-----END OPENSSH PRIVATE KEY-----'].join('\n');
    const token = `ghp_${'A1b2C3d4'.repeat(5)}`;
    const w = world([{ '.env': 'API=1\n', 'docs/setup.md': 'fine\n' }, { 'deploy/id': `${key}\n`, 'src/conf.ts': `export const t = "${token}";\n` }, { 'assets/big.bin': Buffer.alloc(LARGE_FILE_BYTES + 1, 1) }]);
    const p = await planPublish({ repo: w.owner, base: 'main', sha: w.head });
    expect(p.refusal?.code).toBe('scan');
    expect(p.hits.map((h) => [h.kind, h.path]).sort()).toEqual([
      ['large-file', 'assets/big.bin'], ['secret-content', 'deploy/id'], ['secret-content', 'src/conf.ts'], ['secret-file', '.env'],
    ]);
    expect(JSON.stringify(p)).not.toContain(token);
    expect(JSON.stringify(p)).not.toContain('b3BlbnNzaC1rZXktdjEAAAAA');
    // An example env file is not a secret.
    const ok = world([{ '.env.example': 'API=\n' }]);
    expect((await planPublish({ repo: ok.owner, base: 'main', sha: ok.head })).refusal).toBeNull();
  });
});

describe('publishCommit', () => {
  it('direct: pushes exactly the approved commit and fast-forwards the clean checkout on the base', async () => {
    const w = world();
    const plan = await planPublish({ repo: w.owner, base: 'main', sha: w.head });
    const r = await publishCommit({ repo: w.owner, base: 'main', sha: w.head, plan, agentsDir: w.agents, mode: 'direct' });
    expect(originHead(w)).toBe(w.head);
    expect(r).toMatchObject({ mode: 'direct', ref: 'refs/heads/main', checkout: { action: 'fast-forward', applied: true } });
    expect(git(w.owner, 'rev-parse', 'HEAD')).toBe(w.head);
  });

  it('direct: leaves a checkout with tracked changes alone, keeping its untracked files', async () => {
    const w = world();
    writeFileSync(join(w.owner, 'README.md'), '# my edit\n');
    writeFileSync(join(w.owner, 'notes.txt'), 'mine\n');
    const plan = await planPublish({ repo: w.owner, base: 'main', sha: w.head });
    const r = await publishCommit({ repo: w.owner, base: 'main', sha: w.head, plan, agentsDir: w.agents, mode: 'direct' });
    expect(originHead(w)).toBe(w.head);
    expect(r.checkout).toMatchObject({ applied: false, reason: expect.stringMatching(/has uncommitted changes: README\.md/) });
    expect(git(w.owner, 'rev-parse', 'HEAD')).toBe(w.base);
    expect(git(w.owner, 'status', '--porcelain')).toContain('notes.txt');
  });

  it('direct: a push that raced another one is refused by the remote, never forced', async () => {
    const w = world();
    const plan = await planPublish({ repo: w.owner, base: 'main', sha: w.head });
    const other = join(w.root, 'other');
    git(w.root, 'clone', '-q', w.origin, other);
    const theirs = commit(other, { 'theirs.txt': 'x\n' }, 'pushed meanwhile');
    git(other, 'push', '-q', 'origin', 'main');
    await expect(publishCommit({ repo: w.owner, base: 'main', sha: w.head, plan, agentsDir: w.agents, mode: 'direct' })).rejects.toThrow(/git push origin .* failed/);
    expect(originHead(w)).toBe(theirs);
  });

  it('creates the base on a remote that does not have it yet', async () => {
    const w = world();
    git(w.agents, 'checkout', '-q', '-b', 'release');
    const head = commit(w.agents, { 'r.txt': 'r\n' }, 'release work');
    git(w.owner, 'fetch', '-q', w.agents, '+refs/heads/*:refs/remotes/minions/*');
    const plan = await planPublish({ repo: w.owner, base: 'release', sha: head });
    expect(plan).toMatchObject({ refusal: null, from: null, commits: 3 });
    await publishCommit({ repo: w.owner, base: 'release', sha: head, plan, agentsDir: w.agents, mode: 'direct' });
    expect(originHead(w, 'release')).toBe(head);
  });

  /** A `gh` with a list of pull requests; like GitHub, a PR's head is its branch on the remote. `fail` names a failing verb. */
  type FakePr = { number: number; headRefName: string; state?: string; base?: string; isCrossRepository?: boolean };
  function fakeGh(w: ReturnType<typeof world>, prs: FakePr[] = [], fail?: { verb: string; code: number; stderr: string }) {
    const calls: { args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }[] = [];
    const url = (n: number) => `https://github.com/owner/repo/pull/${n}`;
    const runner = async (cmd: string, args: string[], opts: RunOptions = {}) => {
      if (cmd !== 'gh') return run(cmd, args, opts);
      calls.push({ args, cwd: opts.cwd, env: opts.env });
      const flag = (f: string) => args[args.indexOf(f) + 1]!;
      if (fail && args[1] === fail.verb) return { code: fail.code, stdout: '', stderr: fail.stderr };
      if (args[1] === 'list') {
        const open = prs.filter((p) => (p.state ?? 'open') === flag('--state') && (p.base ?? 'main') === flag('--base'));
        return { code: 0, stdout: JSON.stringify(open.map((p) => ({ number: p.number, url: url(p.number), headRefName: p.headRefName, headRefOid: originHead(w, p.headRefName), isCrossRepository: p.isCrossRepository ?? false }))), stderr: '' };
      }
      if (args[1] === 'edit') return { code: 0, stdout: `${url(Number(args[2]))}\n`, stderr: '' };
      const number = Math.max(6, ...prs.map((p) => p.number)) + 1;
      prs.push({ number, headRefName: flag('--head'), base: flag('--base') });
      return { code: 0, stdout: `Creating pull request...\n${url(number)}\n`, stderr: '' };
    };
    return { runner, calls, prs, verbs: () => calls.map((c) => c.args[1]) };
  }
  type Gh = ReturnType<typeof fakeGh>;
  async function publishPr(w: ReturnType<typeof world>, gh: Gh, sha: string, title = 'Checkout flow') {
    const plan = await planPublish({ repo: w.owner, base: 'main', sha, runner: gh.runner });
    return publishCommit({ repo: w.owner, base: 'main', sha, plan, agentsDir: w.agents, mode: 'pull-request', runner: gh.runner, title, body: 'Tasks: task-1' });
  }
  /** Puts `sha` on a branch of origin, as an earlier publish (or someone else) did. */
  const pushed = (w: ReturnType<typeof world>, sha: string, branch = prBranch(sha)) => { git(w.agents, 'push', '-q', w.origin, `${sha}:refs/heads/${branch}`); return branch; };

  it('pull-request: with none open, pushes a branch, opens the PR with gh, and leaves the base alone', async () => {
    const w = world();
    const gh = fakeGh(w);
    const r = await publishPr(w, gh, w.head);
    expect(r).toMatchObject({ mode: 'pull-request', prUrl: 'https://github.com/owner/repo/pull/7', checkout: null, ref: `refs/heads/${prBranch(w.head)}` });
    expect(r.note).toBeUndefined();
    expect(originHead(w, prBranch(w.head))).toBe(w.head);
    expect(originHead(w)).toBe(w.base);
    expect(gh.verbs()).toEqual(['list', 'create']);
    expect(gh.calls[1]!.args).toEqual(['pr', 'create', '--base', 'main', '--head', prBranch(w.head), '--title', 'Checkout flow', '--body', 'Tasks: task-1']);
    expect(gh.calls[1]!.cwd).toBe(w.owner);
    expect(gh.calls[1]!.env?.GH_PROMPT_DISABLED).toBe('1');
  });

  it('pull-request: updates the open PR whose head is an ancestor, and the same commit twice changes nothing more', async () => {
    const w = world();
    const gh = fakeGh(w);
    const first = git(w.agents, 'rev-parse', `${w.head}~1`);
    await publishPr(w, gh, first);
    for (let i = 0; i < 2; i++) {
      gh.calls.length = 0;
      const r = await publishPr(w, gh, w.head, 'Second');
      expect(r).toMatchObject({ prUrl: 'https://github.com/owner/repo/pull/7', ref: `refs/heads/${prBranch(first)}`, note: `it was already open and is now at ${w.head.slice(0, 12)}` });
      expect(gh.verbs()).toEqual(['list', 'edit']);
      expect(gh.calls[1]!.args).toEqual(['pr', 'edit', '7', '--title', 'Second', '--body', 'Tasks: task-1']);
      expect(git(w.origin, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/minions')).toBe(`${prBranch(first)} ${w.head}`);
    }
    expect(originHead(w)).toBe(w.base);
  });

  it('pull-request: of two open ancestors the newest is updated and the older one is named', async () => {
    const w = world();
    const first = git(w.agents, 'rev-parse', `${w.head}~1`);
    const gh = fakeGh(w, [{ number: 29, headRefName: pushed(w, w.base) }, { number: 30, headRefName: pushed(w, first) }]);
    const r = await publishPr(w, gh, w.head);
    expect(r).toMatchObject({ prUrl: 'https://github.com/owner/repo/pull/30', note: expect.stringMatching(/still open.*\/pull\/29$/) });
    expect(originHead(w, prBranch(w.base))).toBe(w.base);
  });

  it('pull-request: opens a new PR when the earlier one is merged, closed or for another base', async () => {
    const w = world();
    const first = git(w.agents, 'rev-parse', `${w.head}~1`);
    const branch = pushed(w, first);
    const gh = fakeGh(w, [{ number: 3, headRefName: branch, state: 'merged' }, { number: 4, headRefName: branch, state: 'closed' }, { number: 5, headRefName: branch, base: 'release' }]);
    const r = await publishPr(w, gh, w.head);
    expect(gh.verbs()).toEqual(['list', 'create']);
    expect(r.ref).toBe(`refs/heads/${prBranch(w.head)}`);
    expect(r.note).toBeUndefined();
    expect(originHead(w, branch)).toBe(first);
  });

  it('pull-request: a diverged PR is left alone and named; a new one is opened', async () => {
    const w = world();
    const other = join(w.root, 'other');
    git(w.root, 'clone', '-q', w.origin, other);
    const theirs = commit(other, { 'theirs.txt': 'x\n' }, 'pushed to the PR branch by hand');
    const branch = prBranch(w.base);
    git(other, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
    const gh = fakeGh(w, [{ number: 29, headRefName: branch }]);
    const r = await publishPr(w, gh, w.head);
    expect(gh.verbs()).toEqual(['list', 'create']);
    expect(r).toMatchObject({ prUrl: 'https://github.com/owner/repo/pull/30', note: expect.stringMatching(/still open and not updated.*\/pull\/29$/) });
    expect(originHead(w, branch)).toBe(theirs);
  });

  it('pull-request: never touches or names a PR that minions did not open', async () => {
    const w = world();
    const first = git(w.agents, 'rev-parse', `${w.head}~1`);
    const gh = fakeGh(w, [
      { number: 11, headRefName: pushed(w, first, 'feature/checkout') },
      { number: 12, headRefName: pushed(w, first, 'minions/publish-notes') },
      { number: 13, headRefName: pushed(w, first), isCrossRepository: true }, // a fork's branch with our name
    ]);
    const r = await publishPr(w, gh, w.head);
    expect(gh.verbs()).toEqual(['list', 'create']);
    expect(r.note).toBeUndefined();
    for (const p of ['feature/checkout', 'minions/publish-notes', prBranch(first)]) expect(originHead(w, p)).toBe(first);
  });

  it('pull-request: a missing or failing gh is reported with what to do, before anything is pushed', async () => {
    const w = world();
    const refs = git(w.origin, 'for-each-ref');
    await expect(publishPr(w, fakeGh(w, [], { verb: 'list', code: 127, stderr: 'spawn gh ENOENT' }), w.head)).rejects.toMatchObject({ message: expect.stringMatching(/nothing was pushed/), hint: expect.stringMatching(/Install the GitHub CLI/) });
    await expect(publishPr(w, fakeGh(w, [], { verb: 'list', code: 4, stderr: 'not logged in' }), w.head)).rejects.toMatchObject({ hint: expect.stringMatching(/gh auth status/) });
    expect(git(w.origin, 'for-each-ref')).toBe(refs);
  });

  it('pull-request: a gh that fails after the push says what was pushed', async () => {
    const w = world();
    await expect(publishPr(w, fakeGh(w, [], { verb: 'create', code: 1, stderr: 'boom' }), w.head)).rejects.toThrow(/pushed minions\/publish-.*`gh pr create` failed: boom/);
    const v = world();
    const branch = pushed(v, git(v.agents, 'rev-parse', `${v.head}~1`));
    const r = await publishPr(v, fakeGh(v, [{ number: 8, headRefName: branch }], { verb: 'edit', code: 1, stderr: 'boom' }), v.head);
    expect(r).toMatchObject({ prUrl: 'https://github.com/owner/repo/pull/8', note: expect.stringMatching(/title and body were not updated.*boom/) });
    expect(originHead(v, branch)).toBe(v.head);
  });

  it('never pushes a refused plan', async () => {
    const w = world([{ '.env': 'X=1\n' }]);
    const plan = await planPublish({ repo: w.owner, base: 'main', sha: w.head });
    await expect(publishCommit({ repo: w.owner, base: 'main', sha: w.head, plan, agentsDir: w.agents, mode: 'direct' })).rejects.toThrow(/not published/);
    expect(originHead(w)).toBe(w.base);
  });
});
