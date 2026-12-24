// teamBase(), ensureTeamRef() and moveMain() on real temporary repositories (docs/design/minions-server.md, "Team base
// and landing"; integration tier: runs git).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureTeamRef, moveMain, teamBase } from '../../src/runtime/team-base.js';
import { git, makeRepo, withHome } from '../host/fixtures.js';

let home: ReturnType<typeof withHome>;
let repo: string;
let base: string;
beforeEach(() => { home = withHome(); repo = makeRepo(home.root); base = head(); });
afterEach(() => { vi.unstubAllEnvs(); home.cleanup(); });

const REF = 'refs/remotes/minions/main';
const head = (ref = 'refs/heads/main') => git(repo, 'rev-parse', ref);
const write = (dir: string, path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };

/** A commit on the checked-out branch, as the owner makes one. */
function commit(files: Record<string, string>, dir = repo): string {
  for (const [p, text] of Object.entries(files)) write(dir, p, text);
  git(dir, 'add', '-f', '.');
  git(dir, 'commit', '-q', '-m', `change ${Object.keys(files).join(' ')}`);
  return git(dir, 'rev-parse', 'HEAD');
}

/** Agent work on top of `from` that only minions/main has: main and the checkout stay as they were. */
function landed(files: Record<string, string>, from = head()): string {
  git(repo, 'checkout', '-q', '--detach', from);
  const sha = commit(files);
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'update-ref', REF, sha);
  return sha;
}

const rows = (shared: string | null, failedMerge?: { main: string; minions: string }) => teamBase(repo, { branch: 'main', shared, ...(failedMerge ? { failedMerge } : {}) });

describe('teamBase: the rows of the table', () => {
  it('1: no minions/main, or a leftover without a shared point: main', async () => {
    expect(await rows(null)).toEqual({ relation: 'missing', base, main: base, minions: null, shared: null });
    expect(await rows(base)).toMatchObject({ relation: 'missing', base });
    const old = landed({ 'old.txt': 'x\n' });
    expect(await rows(null)).toMatchObject({ relation: 'missing', base, minions: old });
  });

  it('2: main reset below the shared point is rewritten, not ahead', async () => {
    const shared = commit({ 'a.txt': 'a\n' });
    landed({ 'b.txt': 'b\n' });
    git(repo, 'reset', '-q', '--hard', base);
    expect(await rows(shared)).toMatchObject({ relation: 'rewritten', base: null, main: base, shared });
  });

  it('2: main amended at the shared point is rewritten, not diverged', async () => {
    const shared = commit({ 'a.txt': 'a\n' });
    git(repo, 'update-ref', REF, shared);
    git(repo, 'commit', '-q', '--amend', '-m', 'amended');
    expect(await rows(shared)).toMatchObject({ relation: 'rewritten', base: null, main: head() });
  });

  it('2: a shared point whose commit is gone from the repository is rewritten', async () => {
    git(repo, 'update-ref', REF, base);
    expect(await rows('1'.repeat(40))).toMatchObject({ relation: 'rewritten', base: null });
  });

  it('3: main equal to, or ahead of, minions/main: main, and the shared point advances to minions/main', async () => {
    const l = commit({ 'a.txt': 'a\n' });
    git(repo, 'update-ref', REF, l);
    expect(await rows(base)).toEqual({ relation: 'contained', base: l, main: l, minions: l, shared: l });
    const hand = commit({ 'hand.txt': 'h\n' });
    expect(await rows(base)).toEqual({ relation: 'contained', base: hand, main: hand, minions: l, shared: l });
    // Amending the hand-made commit, which minions/main never had, is no rewrite.
    git(repo, 'commit', '-q', '--amend', '-m', 'amended');
    expect(await rows(l)).toMatchObject({ relation: 'contained', base: head() });
  });

  it('4: minions/main ahead: minions/main, and the shared point advances to main', async () => {
    const main = commit({ 'a.txt': 'a\n' });
    const l = landed({ 'b.txt': 'b\n' });
    expect(await rows(base)).toEqual({ relation: 'ahead', base: l, main, minions: l, shared: main });
  });

  it('5 and 6: diverged; unmergeable after a failed verification of the same pair, or on a conflict', async () => {
    const l = landed({ 'b.txt': 'b\n' });
    const main = commit({ 'hand.txt': 'h\n' });
    expect(await rows(base)).toEqual({ relation: 'diverged', base: null, main, minions: l, shared: base });
    expect(await rows(base, { main, minions: l })).toMatchObject({ relation: 'unmergeable', base: null });
    expect(await rows(base, { main: base, minions: l })).toMatchObject({ relation: 'diverged' });
    commit({ 'b.txt': 'other\n' });
    expect(await rows(base)).toMatchObject({ relation: 'unmergeable', base: null, minions: l, shared: base });
    expect(head(REF)).toBe(l);
  });

  it('a missing main is an error, never a base', async () => {
    git(repo, 'branch', '-m', 'main', 'trunk');
    await expect(rows(base)).rejects.toMatchObject({ code: 'PRECONDITION' });
  });
});

describe('ensureTeamRef: the create step', () => {
  const ensure = (shared: string | null, last: string | null = null) => ensureTeamRef(repo, { branch: 'main', shared, landed: last });

  it('creates the ref at main once', async () => {
    expect(await ensure(null)).toEqual({ action: 'created', at: base, old: null, shared: base });
    expect(head(REF)).toBe(base);
    commit({ 'hand.txt': 'h\n' });
    expect(await ensure(base, base)).toBeNull();
    expect(head(REF)).toBe(base);
  });

  it('restores a deleted ref at the last landed commit, and the rows apply again', async () => {
    const l = landed({ 'b.txt': 'b\n' });
    git(repo, 'update-ref', '-d', REF);
    expect(await ensure(base, l)).toEqual({ action: 'restored', at: l, old: null, shared: base });
    expect(await rows(base)).toMatchObject({ relation: 'ahead', base: l });
  });

  it('resets a leftover without a shared point to main and reports the old commit', async () => {
    const old = landed({ 'old.txt': 'x\n' });
    expect(await ensure(null)).toEqual({ action: 'reset', at: base, old, shared: base });
    expect(head(REF)).toBe(base);
  });
});

describe('moveMain: the six conditions', () => {
  const move = (to: string) => moveMain(repo, { branch: 'main', to, agentsDir: home.home });
  /** Expects a wait on `condition`, with main unmoved. */
  async function waits(to: string, condition: number, reason: RegExp) {
    const before = head();
    const r = await move(to);
    expect(r).toMatchObject({ state: 'waiting', condition });
    expect((r as { reason: string }).reason).toMatch(reason);
    expect(head()).toBe(before);
  }

  it('moves a clean checked-out main with its files, keeps untracked ones, and is then up to date', async () => {
    const l = landed({ 'b.txt': 'b\n' });
    write(repo, 'notes.txt', 'mine\n');
    expect(await move(l)).toEqual({ state: 'moved', from: base, to: l });
    expect(head()).toBe(l);
    expect(git(repo, 'status', '--porcelain')).toBe('?? notes.txt');
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('b\n');
    expect(await move(base)).toMatchObject({ state: 'up-to-date' });
  });

  it('1: only a strict fast-forward', async () => {
    const l = landed({ 'b.txt': 'b\n' });
    commit({ 'hand.txt': 'h\n' });
    await waits(l, 1, /not a fast-forward/);
  });

  it('2: a checked-out main has no staged or unstaged change; a main that is not checked out just moves', async () => {
    const l = landed({ 'b.txt': 'b\n' });
    write(repo, 'README.md', '# mine\n');
    await waits(l, 2, /uncommitted changes: README\.md/);
    git(repo, 'add', '.');
    await waits(l, 2, /uncommitted changes: README\.md/);
    git(repo, 'worktree', 'add', '-q', '--force', join(home.root, 'second'), 'main');
    await waits(l, 2, /several worktrees/);
    git(repo, 'worktree', 'remove', join(home.root, 'second'));
    git(repo, 'checkout', '-q', '-b', 'feature');
    expect(await move(l)).toMatchObject({ state: 'moved' });
    expect(head()).toBe(l);
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# mine\n');
    expect(existsSync(join(repo, 'b.txt'))).toBe(false);
  });

  it('3: no operation in progress in an owner worktree; an agent\'s own merge does not count', async () => {
    const l = landed({ 'b.txt': 'b\n' });
    const agent = join(home.home, 'worktrees', 'task-1');
    git(repo, 'worktree', 'add', '-q', '--detach', agent, 'main');
    const linked = join(home.root, 'linked');
    git(repo, 'worktree', 'add', '-q', '-b', 'side', linked, 'main');
    commit({ 's.txt': 's\n' }, linked);
    git(linked, 'checkout', '-q', '-b', 'other', 'main');
    commit({ 'o.txt': 'o\n' }, linked);
    git(linked, 'merge', '-q', '--no-commit', 'side');
    await waits(l, 3, /linked has a git operation in progress \(MERGE_HEAD\)/);
    git(linked, 'merge', '--abort');
    // A stopped rebase of main leaves HEAD detached, so main looks free.
    git(repo, '-c', 'sequence.editor=echo break >', 'rebase', '-q', '-i', '--root');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    await waits(l, 3, /a rebase of main/);
    git(repo, 'rebase', '--abort');
    git(repo, 'bisect', 'start');
    await waits(l, 3, /BISECT_LOG/);
    git(repo, 'bisect', 'reset');
    git(agent, 'merge', '-q', '--no-commit', '--no-ff', 'side');
    expect(await move(l)).toMatchObject({ state: 'moved' });
  });

  it('4: no untracked or ignored file where the range adds one', async () => {
    const l = landed({ 'b.txt': 'b\n', '.env': 'agent\n' });
    write(repo, '.env', 'mine\n');
    await waits(l, 4, /in the way in .*: \.env/);
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe('mine\n');
  });

  it('5: no path with a filter attribute (at either end of the range) and no submodule', async () => {
    await waits(landed({ '.gitattributes': '*.bin filter=lfs\n', 'a.bin': 'x\n', 'b.txt': 'b\n' }), 5, /Git LFS\): a\.bin$/);
    git(repo, 'checkout', '-q', '--detach', base);
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${base},vendor/lib`);
    git(repo, 'commit', '-q', '-m', 'submodule');
    const sub = head('HEAD');
    git(repo, 'checkout', '-q', 'main');
    await waits(sub, 5, /submodules.*: vendor\/lib$/);
    commit({ '.gitattributes': '*.bin filter=lfs\n', 'a.bin': 'x\n' });
    await waits(landed({ '.gitattributes': '\n', 'a.bin': 'y\n' }), 5, /Git LFS\): a\.bin$/);
  });

  it('6: no change to the hooks directory that core.hooksPath names', async () => {
    const l = landed({ '.husky/pre-commit': 'echo agent\n', 'b.txt': 'b\n' });
    for (const hooks of ['.husky', join(repo, '.husky'), '.husky/_']) {
      git(repo, 'config', 'core.hooksPath', hooks);
      await waits(l, 6, /git hooks: \.husky\/pre-commit$/);
    }
    git(repo, 'config', 'core.hooksPath', join(home.root, 'my-hooks'));
    expect(await move(l)).toMatchObject({ state: 'moved' });
  });

  it('5 and 6: settings injected through the environment do not hide the owner\'s own', async () => {
    const inject = (key: string, value: string) => {
      vi.stubEnv('GIT_CONFIG_COUNT', '1');
      vi.stubEnv('GIT_CONFIG_KEY_0', key);
      vi.stubEnv('GIT_CONFIG_VALUE_0', value);
    };
    const empty = join(home.root, 'empty');
    mkdirSync(empty);
    const hook = landed({ '.husky/pre-commit': 'echo agent\n' });
    const bin = landed({ 'a.bin': 'x\n' });
    write(home.root, 'attributes', '*.bin filter=lfs\n');
    git(repo, 'config', 'core.hooksPath', '.husky');
    git(repo, 'config', 'core.attributesFile', join(home.root, 'attributes'));
    inject('core.hooksPath', empty);
    // The injected value does win for git itself.
    expect(git(repo, 'config', '--get', 'core.hooksPath')).toBe(empty);
    await waits(hook, 6, /git hooks: \.husky\/pre-commit$/);
    inject('core.attributesFile', '/dev/null');
    await waits(bin, 5, /Git LFS\): a\.bin$/);
  });

  it('a git failure waits and moves nothing', async () => {
    expect(await move('1'.repeat(40))).toMatchObject({ state: 'waiting', condition: null });
    expect(head()).toBe(base);
  });
});
