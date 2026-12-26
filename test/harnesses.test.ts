// Phase rules of the process runner (docs/design/agent-runtimes.md D9). No config can choose a process harness.
import { describe, expect, it } from 'vitest';
import { CURRENT_PHASE, PHASE_RULES, phaseAllows } from '../src/config/harnesses.js';

describe('phase rules (D9)', () => {
  it('this build enforces phase 1 option (b): only project gates; (a) adds producers, phase 2 every worker contract', () => {
    expect(CURRENT_PHASE).toBe(PHASE_RULES['1b']);
    const roles = [
      { contract: 'producer', builtin: true }, { contract: 'producer', builtin: false }, { contract: 'verifier', builtin: true },
      { contract: 'verifier', builtin: false }, { contract: 'gate', builtin: true }, { contract: 'gate', builtin: false },
    ] as const;
    const table = (id: '1a' | '1b' | '2') => roles.map((r) => phaseAllows('codex', r, PHASE_RULES[id]));
    expect(table('1b')).toEqual([false, false, false, false, false, true]);
    expect(table('1a')).toEqual([true, true, false, false, false, true]);
    expect(table('2')).toEqual([true, true, true, true, true, true]);
    expect(roles.every((r) => phaseAllows('claude', r, PHASE_RULES['1b']))).toBe(true);
  });
});
