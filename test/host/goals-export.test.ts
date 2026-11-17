// Adopted goals into the owner's goals.md (Decision 20, "Reaching the owner's goals.md"): src/host/goals-export.ts.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunResult } from '../../src/core/exec.js';
import { applyAdoptedGoals, exportAdoptedGoals, goalsExportLines, type RuntimeExec } from '../../src/host/goals-export.js';
import { markAdoptedExported } from '../../src/runtime/goal-intake.js';
import { parseGoals, readAdoptedGoals, writeAdoptedGoals, type AdoptedGoal } from '../../src/runtime/goals.js';

const rec = (id: string, title: string, o: Partial<AdoptedGoal> = {}): AdoptedGoal => ({
  id, title, text: `Make ${title.toLowerCase()} happen.`, measure: `${title} measured weekly`,
  proposalId: `p-${id}`, vote: { id: 1, pollId: `poll-${id}`, messageId: 7, userId: 'u1', optionId: 0, at: '2026-11-17T10:00:00.000Z' },
  adoptedAt: '2026-11-17T10:00:01.000Z', ...o,
});

let dir: string;
let state: string;
let goalsMd: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'goals-export-'));
  state = join(dir, 'state');
  mkdirSync(state);
  goalsMd = join(dir, 'project', 'goals.md');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ok = (data: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, data }) + '\n', stderr: '' }) as RunResult;

/** A fake runtime answering `backlog goals adopted [--mark-exported]` from the real records store in `state`. */
function runtime(o: { failMark?: boolean; down?: boolean } = {}) {
  const calls: string[][] = [];
  const exec: RuntimeExec = async (args) => {
    calls.push(args);
    if (o.down) return { code: 1, stdout: '', stderr: 'container is not running' } as RunResult;
    const i = args.indexOf('--mark-exported');
    if (i < 0) return ok({ adopted: readAdoptedGoals(state) });
    if (o.failMark) return { code: 1, stdout: JSON.stringify({ ok: false, error: { message: 'locked' } }), stderr: '' } as RunResult;
    return ok(await markAdoptedExported(state, args.slice(i + 1).filter((a) => a !== '--json')));
  };
  return { exec, calls };
}

describe('exportAdoptedGoals', () => {
  it('creates a missing goals.md with the block, runs the copy, marks the record and prints the commit reminder', async () => {
    await writeAdoptedGoals(state, [rec('ship-faster', 'Ship faster')]);
    const rt = runtime();
    let copied: string | null = null;
    const r = await exportAdoptedGoals(goalsMd, rt.exec, async () => { copied = readFileSync(goalsMd, 'utf8'); });
    const text = readFileSync(goalsMd, 'utf8');
    expect(text).toBe('## Ship faster\n\nMake ship faster happen.\n\nStatus: open\nMeasure: Ship faster measured weekly\n<!-- added from Telegram 2026-11-17, poll poll-ship-faster -->\n');
    expect(copied).toBe(text); // copied into the runtime before the mark
    expect(rt.calls.at(-1)).toEqual(['minions', 'backlog', 'goals', 'adopted', '--mark-exported', 'ship-faster', '--json']);
    expect(r.marked).toEqual(['ship-faster']);
    expect(readAdoptedGoals(state)[0]!.exportedAt).toBeTruthy();
    expect(parseGoals(text)).toMatchObject([{ id: 'ship-faster', fileStatus: 'open', measure: 'Ship faster measured weekly' }]);
    expect(goalsExportLines(r)).toEqual(['goals.md: 1 goal(s) added from Telegram, commit it', '  Ship faster (poll poll-ship-faster)']);
  });

  it('appends once, keeps the owner\'s text byte for byte, and never re-adds a goal the owner deleted', async () => {
    mkdirSync(join(dir, 'project'));
    const owner = '# Goals\r\n\r\n## Win more games\r\nStatus: open\r\nMeasure: 55%'; // CRLF, no trailing newline
    writeFileSync(goalsMd, owner);
    await writeAdoptedGoals(state, [rec('ship-faster', 'Ship faster')]);
    const rt = runtime();
    await exportAdoptedGoals(goalsMd, rt.exec);
    const once = readFileSync(goalsMd, 'utf8');
    expect(once.startsWith(owner + '\r\n\r\n## Ship faster\r\n')).toBe(true);
    expect(once.endsWith('poll poll-ship-faster -->\r\n')).toBe(true);
    expect(once.replace(/\r\n/g, '')).not.toContain('\n');

    const again = await exportAdoptedGoals(goalsMd, rt.exec);
    expect(again.added).toEqual([]);
    expect(readFileSync(goalsMd, 'utf8')).toBe(once);

    writeFileSync(goalsMd, owner); // the owner deletes the goal
    const after = await exportAdoptedGoals(goalsMd, rt.exec);
    expect(after.added).toEqual([]);
    expect(readFileSync(goalsMd, 'utf8')).toBe(owner);
  });

  it('a replaces record rewrites only that block in place', async () => {
    mkdirSync(join(dir, 'project'));
    const head = 'Intro text.\n\n## Win more games\nStatus: open\nMeasure: 55%\n\n';
    const old = '## Cut costs\nSpend less.\nStatus: open\n\n';
    const tail = '## Keep users\nRetention up.\n';
    writeFileSync(goalsMd, head + old + tail);
    await writeAdoptedGoals(state, [rec('cut-costs-by-half', 'Cut costs by half', { replaces: 'cut-costs' })]);
    const r = await exportAdoptedGoals(goalsMd, runtime().exec);
    expect(r.added).toEqual([{ id: 'cut-costs-by-half', title: 'Cut costs by half', pollId: 'poll-cut-costs-by-half', replaces: 'cut-costs' }]);
    const text = readFileSync(goalsMd, 'utf8');
    expect(text).toBe(head + '## Cut costs by half\n\nMake cut costs by half happen.\n\nStatus: open\nMeasure: Cut costs by half measured weekly\n'
      + '<!-- added from Telegram 2026-11-17, poll poll-cut-costs-by-half -->\n\n' + tail);
    expect(parseGoals(text).map((g) => g.id)).toEqual(['win-more-games', 'cut-costs-by-half', 'keep-users']);
  });

  it('a replaces record with the same id rewrites its block once (a retry after a failed mark changes nothing)', async () => {
    mkdirSync(join(dir, 'project'));
    writeFileSync(goalsMd, '## Ship\nOld text.\n## Other\nx\n');
    await writeAdoptedGoals(state, [rec('ship', 'Ship', { replaces: 'ship' })]);
    const r1 = await exportAdoptedGoals(goalsMd, runtime({ failMark: true }).exec);
    expect(r1.added).toHaveLength(1);
    expect(r1.warnings[0]).toMatch(/did not record the export/);
    expect(readAdoptedGoals(state)[0]!.exportedAt).toBeUndefined();
    const first = readFileSync(goalsMd, 'utf8');
    expect(first).not.toContain('Old text.');
    expect(first.endsWith('## Other\nx\n')).toBe(true);
    const r2 = await exportAdoptedGoals(goalsMd, runtime().exec);
    expect(r2.added).toEqual([]);
    expect(r2.marked).toEqual(['ship']);
    expect(readFileSync(goalsMd, 'utf8')).toBe(first);
  });

  it('an unreachable runtime writes nothing, marks nothing and warns', async () => {
    await writeAdoptedGoals(state, [rec('ship-faster', 'Ship faster')]);
    const r = await exportAdoptedGoals(goalsMd, runtime({ down: true }).exec);
    expect(r.added).toEqual([]);
    expect(existsSync(goalsMd)).toBe(false);
    expect(readAdoptedGoals(state)[0]!.exportedAt).toBeUndefined();
    expect(goalsExportLines(r)[0]).toMatch(/^warning: goals\.md: could not read/);
  });
});

describe('applyAdoptedGoals', () => {
  it('separates the appended block from the owner\'s text with one blank line', () => {
    expect(applyAdoptedGoals('## A\nx\n\n', [rec('b', 'B')]).text.startsWith('## A\nx\n\n## B\n')).toBe(true);
    expect(applyAdoptedGoals('## A\nx\n', [rec('b', 'B')]).text.startsWith('## A\nx\n\n## B\n')).toBe(true);
    expect(applyAdoptedGoals('## A\nx', [rec('b', 'B')]).text.startsWith('## A\nx\n\n## B\n')).toBe(true);
  });

  it('a replaces record whose goal is gone from the file is appended', () => {
    const r = applyAdoptedGoals('## A\n', [rec('b', 'B', { replaces: 'gone' })]);
    expect(r.added).toHaveLength(1);
    expect(r.text.startsWith('## A\n\n## B\n')).toBe(true);
  });
});
