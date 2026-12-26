// Predicted paths (docs/process/findings/0001-2026-12-24.md, "Predicting the paths"): which repository paths a task will
// touch, read from its brief. A library only: nothing schedules by it yet.
//
// How wrong it may be (replay over 101 landed tasks): the paths named in the brief had a median recall of 50% and a median
// precision of 64%, so expect it to miss half of the files and to name one wrong file in three. Files co-changed 3+ times
// raised recall to 60% but cut precision to 30%, so they are not added. 4 of the 101 briefs name no path.
//
// Architecture decisions:
// - Only paths that exist count: a file the task will create, or one that is gone, is dropped.
// - A directory is returned with a trailing slash, so a caller can tell it from a file and match files by prefix.
import { withIsolatedRepo } from './isolated-git.js';
import type { Landing } from './maturity.js';

/** Share of the landings that makes a file hot. */
export const HOT_SHARE = 0.15;

/** A run of path characters with up to two brace lists (the bound keeps the expansion small). */
const TOKEN = /[\p{L}\p{N}_@.+/-]*(?:\{[^{}\n]*\}[\p{L}\p{N}_@.+/-]*){0,2}/gu;

/** `a/{b,c}.ts` as `a/b.ts` and `a/c.ts`. */
function expandBraces(token: string): string[] {
  const m = /^([^{]*)\{([^{}]*)\}(.*)$/.exec(token);
  return m ? m[2]!.split(',').flatMap((part) => expandBraces(m[1]! + part.trim() + m[3]!)) : [token];
}

/**
 * The tracked files and directories (`src/runtime/`) that `text` names by their path from the repository root, without
 * duplicates. `text` is the task's title, description and acceptance criteria; `trackedFiles` is `git ls-files`.
 */
export function predictedPaths(text: string, trackedFiles: readonly string[]): string[] {
  const named = new Set([...text.matchAll(TOKEN)].flatMap(([token]) => expandBraces(token))
    .map((t) => t.replace(/\.+$/, '')) // before the filter: the full stop of "Update the docs." does not make a path
    .filter((t) => /[./]/.test(t)) // a plain word such as "docs" is prose
    .map((t) => t.replace(/^\.\//, '').replace(/[./]+$/, '')));
  const files = new Set(trackedFiles);
  return [...named].flatMap((path) => {
    if (files.has(path)) return [path];
    const dir = `${path}/`;
    return trackedFiles.some((f) => f.startsWith(dir)) ? [dir] : [];
  });
}

/**
 * The files changed by at least `share` of the landed branches (one that landed twice counts once). The caller picks the
 * window: `landings` is parseLandings (maturity.ts) of the last 30 days' log.
 */
export function hotFiles(landings: readonly Landing[], share = HOT_SHARE): string[] {
  const branches = new Map<string, Set<string>>();
  for (const l of landings) for (const f of l.files) branches.set(f, (branches.get(f) ?? new Set()).add(l.branch));
  const total = new Set(landings.map((l) => l.branch)).size;
  return [...branches].filter(([, b]) => b.size / total >= share).map(([f]) => f);
}

/**
 * For an in-flight task: `predicted` plus the files its branch changed since the merge base of `base` and `head`. Both are
 * commit SHAs (the isolated git dir has no refs). Throws when git cannot compare them.
 */
export async function branchPaths(repo: string, base: string, head: string, predicted: readonly string[] = []): Promise<string[]> {
  const { stdout } = await withIsolatedRepo(repo, (iso) =>
    iso.git(iso.dir, ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', `${base}...${head}`, '--']));
  return [...new Set([...predicted, ...stdout.split('\0').filter(Boolean)])];
}
