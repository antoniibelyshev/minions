// Adopted goals into the owner's goals file (docs/design/autonomy.md Decision 20, "Reaching the owner's goals.md").
//
// - At `minions pull` and `minions start` the host asks the runtime for the adopted records
//   (`minions backlog goals adopted --json`) and writes each one without `exportedAt` into the owner's goals source
//   (goalsSourcePath): a `## <title>` block appended at the end, or, for a `replaces` record, written in place of the
//   replaced goal's block. Everything else in the file stays byte for byte (line endings, trailing newline).
// - A record whose goal the file already holds (a write whose mark failed earlier) is not written again, only marked.
// - After the write the caller copies the file into the runtime (refreshDerived), then the records are marked
//   exported through the runtime (`--mark-exported`), so a goal the owner later deletes is never added back. The
//   order keeps the goal visible to the runtime throughout: adopted record, then the copied file.
// - Never committed: the owner sees the change in `git status`. A failure leaves the records unmarked (a warning);
//   the next pull or start retries.
import { readFile, stat } from 'node:fs/promises';
import type { RunResult } from '../core/exec.js';
import { atomicWrite } from '../core/fsutil.js';
import { slug, type AdoptedGoal } from '../runtime/goals.js';
import { parseEnvelope } from './transfer.js';

interface Heading { id: string; start: number; end: number }

/** Lines with their endings kept (the last one may have none). */
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** The `## ` goal blocks of the file as [start, end) line ranges, with the ids parseGoals gives them. */
function headings(lines: string[]): Heading[] {
  const out: Heading[] = [];
  const seen = new Map<string, number>();
  let fence = false;
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r?\n$/, '');
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = fence ? null : /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (!h) return;
    const prev = out.at(-1);
    if (prev) prev.end = i;
    const base = slug(h[1]!.trim());
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push({ id: n > 1 ? `${base}-${n}` : base, start: i, end: lines.length });
  });
  return out;
}

export const exportMarker = (a: Pick<AdoptedGoal, 'adoptedAt' | 'vote'>): string =>
  `<!-- added from Telegram ${a.adoptedAt.slice(0, 10)}, poll ${a.vote.pollId} -->`;

/** The goal's block, every line ended with `eol`. */
export function goalBlock(a: AdoptedGoal, eol: string): string {
  const title = a.title.replace(/\s+/g, ' ').trim();
  const text = a.text.replace(/\r\n?/g, '\n').trim().split('\n');
  return [`## ${title}`, '', ...text, '', 'Status: open', `Measure: ${a.measure.replace(/\s+/g, ' ').trim()}`, exportMarker(a)].map((l) => l + eol).join('');
}

/**
 * Writes the adopted records into the goals text (null: no file yet). Returns the new text and, per record, whether
 * it was written (`added`) or the file already holds it (`present`). Pure.
 */
export function applyAdoptedGoals(text: string | null, records: AdoptedGoal[]): { text: string; added: AdoptedGoal[]; present: AdoptedGoal[] } {
  let cur = text ?? '';
  const eol = /\r\n/.test(cur) ? '\r\n' : '\n';
  const added: AdoptedGoal[] = [];
  const present: AdoptedGoal[] = [];
  for (const a of records) {
    const lines = linesOf(cur);
    const hs = headings(lines);
    const own = hs.find((h) => h.id === a.id);
    // Already in the file: the same write before (the marker), or a goal of that id that is not the one replaced.
    if (own && (lines.slice(own.start, own.end).some((l) => l.includes(exportMarker(a))) || a.replaces !== a.id)) { present.push(a); continue; }
    const block = goalBlock(a, eol);
    const target = a.replaces ? hs.find((h) => h.id === a.replaces) : undefined;
    if (target) {
      // Keep the blank lines that separate the block from the next one.
      let end = target.end;
      while (end > target.start + 1 && lines[end - 1]!.trim() === '') end--;
      cur = [...lines.slice(0, target.start), block, ...lines.slice(end)].join('');
    } else {
      const sep = cur === '' ? '' : (/\n$/.test(cur) ? '' : eol) + (/(^|\n)[ \t\r]*\n$/.test(cur) ? '' : eol);
      cur = cur + sep + block;
    }
    added.push(a);
  }
  return { text: cur, added, present };
}

export type RuntimeExec = (args: string[]) => Promise<RunResult>;

export interface GoalsExportResult {
  /** Goals written into the file (appended or replacing a block). */
  added: { id: string; title: string; pollId: string; replaces?: string }[];
  /** Records marked exported (written now, or already in the file). */
  marked: string[];
  warnings: string[];
}

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/**
 * Exports the runtime's unexported adopted goals into `path`, runs `afterWrite` (the copy into the runtime) once
 * the file changed, then marks the records exported. Never throws: a failure is a warning and leaves the records
 * unmarked.
 */
export async function exportAdoptedGoals(path: string, exec: RuntimeExec, afterWrite: () => Promise<void> = async () => {}): Promise<GoalsExportResult> {
  const out: GoalsExportResult = { added: [], marked: [], warnings: [] };
  let records: AdoptedGoal[];
  try {
    const d = parseEnvelope<{ adopted?: AdoptedGoal[] }>(await exec(['minions', 'backlog', 'goals', 'adopted', '--json']), 'backlog goals adopted');
    records = (Array.isArray(d.adopted) ? d.adopted : []).filter((a) => a && typeof a.id === 'string' && !a.exportedAt);
  } catch (e) {
    out.warnings.push(`goals.md: could not read the goals adopted from Telegram (${describe(e)}); the next pull or start retries.`);
    return out;
  }
  if (!records.length) return out;
  let r: ReturnType<typeof applyAdoptedGoals>;
  try {
    const before = await readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
    r = applyAdoptedGoals(before, records);
    if (r.added.length) {
      const mode = before === null ? undefined : (await stat(path)).mode & 0o777;
      await atomicWrite(path, r.text, mode === undefined ? {} : { mode });
      await afterWrite();
    }
  } catch (e) {
    out.warnings.push(`goals.md: could not write ${path} (${describe(e)}); the goals adopted from Telegram stay unexported and the next pull or start retries.`);
    return out;
  }
  out.added = r.added.map((a) => ({ id: a.id, title: a.title, pollId: a.vote.pollId, ...(a.replaces ? { replaces: a.replaces } : {}) }));
  try {
    const ids = [...r.added, ...r.present].map((a) => a.id);
    const m = parseEnvelope<{ marked?: string[] }>(await exec(['minions', 'backlog', 'goals', 'adopted', '--mark-exported', ...ids, '--json']), 'backlog goals adopted --mark-exported');
    out.marked = Array.isArray(m.marked) ? m.marked : [];
  } catch (e) {
    out.warnings.push(`goals.md: written, but the runtime did not record the export (${describe(e)}); the next pull or start retries without adding the goals twice.`);
  }
  return out;
}

/** The lines to print: what was added (with the poll ids) and the reminder to commit, then the warnings. */
export function goalsExportLines(r: GoalsExportResult): string[] {
  const n = r.added.length;
  return [
    ...(n ? [`goals.md: ${n} goal(s) added from Telegram, commit it`, ...r.added.map((a) => `  ${a.title} (poll ${a.pollId}${a.replaces ? `, replaces ${a.replaces}` : ''})`)] : []),
    ...r.warnings.map((w) => `warning: ${w}`),
  ];
}
