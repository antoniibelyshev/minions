// The base fast-forward decision of `/update` (clean checkout on the base, strict fast-forward only).
import { describe, expect, it } from 'vitest';
import { ffDecision, type FfFacts } from '../../src/host/pull.js';

describe('pull: base fast-forward decision', () => {
  const facts = (o: Partial<FfFacts> = {}): FfFacts => ({ base: 'main', current: 'main', dirty: 0, from: 'a'.repeat(40), to: 'b'.repeat(40), canFastForward: true, contains: false, ...o });

  it('fast-forwards a clean checkout on the base; up to date when equal or when the base already contains the agents\' base', () => {
    expect(ffDecision(facts())).toEqual({ action: 'fast-forward', reason: `main ${'a'.repeat(12)} -> ${'b'.repeat(12)}` });
    expect(ffDecision(facts({ to: 'a'.repeat(40) })).action).toBe('up-to-date');
    expect(ffDecision(facts({ canFastForward: false, contains: true })).action).toBe('up-to-date');
  });

  it('never moves a dirty tree, another checked-out branch, a detached HEAD or a diverged base', () => {
    for (const [o, reason] of [
      [{ dirty: 3 }, /3 uncommitted change\(s\) to tracked files/], [{ inTheWay: ['.minions/goals.md'] }, /adds \.minions\/goals\.md, which an untracked file/],
      [{ current: 'feature' }, /on feature, not main/], [{ current: null }, /detached HEAD/], [{ canFastForward: false }, /diverged/],
    ] as [Partial<FfFacts>, RegExp][]) expect(ffDecision(facts(o))).toMatchObject({ action: 'skipped', reason: expect.stringMatching(reason) });
    expect(ffDecision(facts({ to: null })).action).toBe('skipped');
    expect(ffDecision(facts({ from: null })).action).toBe('skipped');
  });
});
