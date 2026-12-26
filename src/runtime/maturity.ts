// Test maturity (docs/design/autonomy.md Decision 29 point 5): how much testing a component needs follows its churn.
// `minions backlog maturity` reports the table; the engineer and reviewer briefs carry a short block of it.
//
// Architecture decisions:
// - Churn is read from git, not from the outcome records: the first-parent merges of `agent/*` branches on the base (the
//   integrator's `Merge branch '<branch>'`). A branch that landed more than once in the window counts once.
// - Components are those of the base head's tree: each src/<dir> and packages/<name>, and `src root` for files directly in src/.
// - A component that did not exist when the window started is `active` whatever its count: it has no history to be stable by.
// - The owner's lists win over both; a name in both lists is active.
import type { MinionsConfig } from '../config/schema.js';
import { gateGit } from './git-hardening.js';
import { teamBase, type TeamRecord } from './team-base.js';
import { resolveBaseBranch } from './worktree.js';

export const SRC_ROOT = 'src root';
/** Lines of the brief block at most (rule included). */
export const BRIEF_LINES = 20;

export type MaturityClass = 'active' | 'stable';
export interface ComponentMaturity {
  name: string; class: MaturityClass;
  /** Why: the task count, a component newer than the window, or testing.maturity.active / .stable. */
  source: 'churn' | 'new' | 'config';
  /** Landed tasks that touched it in the window. */
  tasks: string[];
}
export interface MaturityReport { windowDays: number; activeTasks: number; since: string; components: ComponentMaturity[] }

/** One landed branch (without `agent/`) and the files its merge changed. */
export interface Landing { branch: string; files: string[] }

export const maturitySettings = (cfg: MinionsConfig) => {
  const m = cfg.testing?.maturity;
  return { windowDays: m?.windowDays ?? 30, activeTasks: m?.activeTasks ?? 3, active: m?.active ?? [], stable: m?.stable ?? [] };
};
type Settings = ReturnType<typeof maturitySettings>;

/** The component of a repository file, or null (tests, docs, ...). */
export function componentOf(file: string): string | null {
  const [top, name, ...rest] = file.split('/');
  if (!name || (top !== 'src' && top !== 'packages')) return null;
  if (rest.length) return `${top}/${name}`;
  return top === 'src' ? SRC_ROOT : null;
}

/** Parses `git log --format=%x00%s --name-only`: the merges of agent branches. */
export function parseLandings(log: string): Landing[] {
  return log.split('\0').flatMap((entry) => {
    const [subject = '', ...files] = entry.split('\n');
    const branch = /^Merge branch 'agent\/([^']+)'/.exec(subject)?.[1];
    return branch ? [{ branch, files: files.filter(Boolean) }] : [];
  });
}

const classOf = (name: string, tasks: number, isNew: boolean, s: Settings): Pick<ComponentMaturity, 'class' | 'source'> => {
  if (s.active.includes(name)) return { class: 'active', source: 'config' };
  if (s.stable.includes(name)) return { class: 'stable', source: 'config' };
  if (isNew) return { class: 'active', source: 'new' };
  return { class: tasks >= s.activeTasks ? 'active' : 'stable', source: 'churn' };
};

/** Classifies the components of the base head, active first, then by churn. */
export function classify(names: readonly string[], before: ReadonlySet<string>, landings: readonly Landing[], s: Settings): ComponentMaturity[] {
  const touched = new Map(names.map((n) => [n, new Set<string>()]));
  for (const l of landings) for (const f of l.files) touched.get(componentOf(f) ?? '')?.add(l.branch);
  return [...touched].map(([name, tasks]) => ({ name, ...classOf(name, tasks.size, !before.has(name), s), tasks: [...tasks] }))
    .sort((a, b) => a.class.localeCompare(b.class) || b.tasks.length - a.tasks.length || a.name.localeCompare(b.name));
}

/** Components in a tree, from `git ls-tree <commit> src/ packages/`. */
function treeComponents(lsTree: string): string[] {
  const names = lsTree.split('\n').flatMap((line) => {
    const m = /^\d+ (tree|blob) \S+\t(.+)$/.exec(line);
    return m ? [componentOf(m[1] === 'tree' ? `${m[2]}/x` : m[2]!)] : [];
  });
  return [...new Set(names.filter((n) => n !== null))];
}

/** The commit the table is read at. While a checkout project (`team`) has no base, minions/<branch> still has the landings. */
async function tableHead(repo: string, branch: string, team: TeamRecord | null): Promise<string> {
  if (!team) return (await resolveBaseBranch(repo, branch)).sha;
  const tb = await teamBase(repo, { ...team, branch });
  return tb.base ?? tb.minions ?? tb.main;
}

/** Reads the table from the repository (read-only); tasks are branch names without `agent/`. `team`: the record of a checkout project. */
export async function maturityReport(repo: string, cfg: MinionsConfig, now: Date = new Date(), team: TeamRecord | null = null): Promise<MaturityReport> {
  const s = maturitySettings(cfg);
  const since = new Date(now.getTime() - s.windowDays * 86_400_000).toISOString();
  const sha = await tableHead(repo, cfg.git.baseBranch, team);
  const out = async (...args: string[]) => (await gateGit(repo, args)).stdout;
  const tree = async (commit: string) => treeComponents(await out('ls-tree', commit, 'src/', 'packages/'));
  const start = (await out('rev-list', '-1', '--first-parent', `--before=${since}`, sha)).trim();
  const log = await out('log', '--first-parent', '-m', '--merges', `--since=${since}`, '--name-only', '--format=%x00%s', sha);
  const components = classify(await tree(sha), new Set(start ? await tree(start) : []), parseLandings(log), s);
  return { windowDays: s.windowDays, activeTasks: s.activeTasks, since, components };
}

/** Components a task's text names by path (`src/<dir>/...`, `src/<file>.ts`, `packages/<name>/...`). */
export function namedComponents(text: string): string[] {
  const names = [...text.matchAll(/(?<![\w./-])(src|packages)\/([\w@.-]*[\w-])(\/?)/g)].map(([, top, name, slash]) =>
    componentOf(top === 'src' && !slash && name!.includes('.') ? `src/${name}` : `${top}/${name}/x`)!);
  return [...new Set(names)];
}

/** The brief's block: the rule, then the components the task names, else the whole table; undefined without components. */
export function briefMaturity(r: MaturityReport, cfg: MinionsConfig, text: string): string[] | undefined {
  const named = namedComponents(text);
  const known = new Map(r.components.map((c) => [c.name, c]));
  // A named component that is not on the base yet: the task creates it.
  const rows = named.length ? named.map((name) => known.get(name) ?? { name, ...classOf(name, 0, true, maturitySettings(cfg)), tasks: [] }) : r.components;
  if (!rows.length) return undefined;
  const lines = rows.map((c) => `${c.name}: ${c.class} (${c.source === 'config' ? 'set in config' : c.source === 'new' ? 'new' : `${c.tasks.length} tasks in ${r.windowDays} days`})`);
  const room = BRIEF_LINES - 2;
  return [
    'active = tests for user-visible or risky behaviour only; the reviewer asks for no more',
    'stable = full coverage expected for changed code',
    ...(lines.length <= room ? lines : [...lines.slice(0, room - 1), `${lines.length - room + 1} more: minions backlog maturity --json`]),
  ];
}
