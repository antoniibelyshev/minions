// Predicted paths (docs/process/findings/0001-2026-12-24.md): the paths a brief names, the hot files, a branch's own changes.
import { describe, expect, it, vi } from 'vitest';
import type * as IsolatedGit from '../../src/runtime/isolated-git.js';
import { parseLandings } from '../../src/runtime/maturity.js';
import { branchPaths, hotFiles, predictedPaths } from '../../src/runtime/predicted-paths.js';

const git = vi.hoisted(() => vi.fn());
vi.mock('../../src/runtime/isolated-git.js', async (orig) => ({
  ...await orig<typeof IsolatedGit>(),
  withIsolatedRepo: (repo: string, fn: (iso: unknown) => unknown) => fn({ dir: '/iso', git: (cwd: string, args: string[]) => git(repo, cwd, args) }),
}));

const TRACKED = [
  '.github/workflows/ci.yml', 'docs/cli.md', 'docs/design/autonomy.md', 'package.json',
  'src/cli.ts', 'src/runtime/commands.ts', 'src/runtime/db.ts', 'test/runtime/db.test.ts',
];
const predict = (text: string) => predictedPaths(text, TRACKED);

describe('predictedPaths', () => {
  it('finds paths in backticks and bare ones across title, description and criteria, each once', () => {
    const task = { title: 'Fix src/cli.ts', description: 'See `src/runtime/db.ts` (and docs/cli.md).\nAlso `./src/cli.ts:12`.', criteria: ['package.json, src/runtime/db.ts, updated'] };
    expect(predict([task.title, task.description, ...task.criteria].join('\n'))).toEqual(['src/cli.ts', 'src/runtime/db.ts', 'docs/cli.md', 'package.json']);
  });

  it('strips punctuation and link syntax around a path', () => {
    expect(predict('[the guide](docs/cli.md#work), "src/cli.ts"; **src/runtime/db.ts**. Then src/runtime/commands.ts...')).toEqual(
      ['docs/cli.md', 'src/cli.ts', 'src/runtime/db.ts', 'src/runtime/commands.ts']);
  });

  it('returns a directory of tracked files once, with a trailing slash', () => {
    expect(predict('Under `src/runtime/`, src/runtime and .github/workflows.')).toEqual(['src/runtime/', '.github/workflows/']);
    expect(predict('Under docs/.')).toEqual(['docs/']);
  });

  it('expands brace lists', () => {
    expect(predict('`src/runtime/{commands,db}.ts` and {src,test}/runtime/{db, db.test,gone}.ts')).toEqual(
      ['src/runtime/commands.ts', 'src/runtime/db.ts', 'test/runtime/db.test.ts']);
  });

  it('drops paths that are not in the tree', () => {
    expect(predict('Create src/runtime/new.ts; src/run and /src/cli.ts, https://example.com/docs/cli.md do not count')).toEqual([]);
  });

  it('is empty for a brief that names no path', () => {
    expect(predict('Make the docs and/or the runtime clearer, e.g. for v1.2.')).toEqual([]);
    expect(predict('Update the docs. Add a unit test. Clean up src...')).toEqual([]);
    expect(predict('')).toEqual([]);
  });
});

describe('hotFiles', () => {
  // 20 branches: hot.ts in 3 of them (15%), warm.ts in 2; task-0 landed twice.
  const log = [...Array(20).keys(), 0].map((n) =>
    `\0Merge branch 'agent/task-${n}'\n\nf${n}.ts\n${n < 3 ? 'hot.ts\n' : ''}${n < 2 ? 'warm.ts\n' : ''}`).join('');

  it('returns the files at or above the share of the landed branches, 15% by default', () => {
    expect(hotFiles(parseLandings(log))).toEqual(['hot.ts']);
    expect(hotFiles(parseLandings(log), 0.1)).toEqual(['hot.ts', 'warm.ts']);
    expect(hotFiles(parseLandings(log), 0.16)).toEqual([]);
  });

  it('is empty without landings', () => expect(hotFiles([])).toEqual([]));
});

describe('branchPaths', () => {
  it('adds the files changed since the merge base to the predicted set, read through isolated git', async () => {
    git.mockResolvedValue({ code: 0, stdout: 'src/cli.ts\0docs/new file.md\0', stderr: '' });
    expect(await branchPaths('/repo', 'b1', 'h1', ['src/runtime/', 'src/cli.ts'])).toEqual(['src/runtime/', 'src/cli.ts', 'docs/new file.md']);
    expect(await branchPaths('/repo', 'b1', 'h1')).toEqual(['src/cli.ts', 'docs/new file.md']);
    expect(git).toHaveBeenCalledWith('/repo', '/iso', expect.arrayContaining(['diff', '--name-only', 'b1...h1']));
  });
});
