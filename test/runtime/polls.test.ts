// Question items as Telegram polls (src/runtime/polls.ts).
import { describe, expect, it } from 'vitest';
import { questionPoll } from '../../src/runtime/polls.js';

const poll = (text: string, options?: string[], key = 'question:x:1') => questionPoll({ key, text, ...(options ? { options } : {}) });

describe('questionPoll', () => {
  it('clips to the Telegram limits: question 300, option 100, at most 10 options with Other kept last', () => {
    const p = poll('q'.repeat(700), Array.from({ length: 12 }, (_, k) => `option ${k + 1} ${'x'.repeat(150)}`))!;
    expect(p.question).toHaveLength(300);
    expect(p.options).toHaveLength(10);
    expect(p.options.at(-1)).toBe('Other');
    expect(p.options.every((o) => o.length <= 100)).toBe(true);
  });

  it('options from numbered or bulleted lines, "Other" always last and never twice; free text is no poll', () => {
    expect(poll('Pick one\n- A (recommended)\n- B')).toEqual({ question: 'Pick one', options: ['A (recommended)', 'B', 'Other'] });
    expect(poll('Pick\n1) A\n2) other: say what')).toEqual({ question: 'Pick', options: ['A', 'Other'] });
    expect(poll('Free text?')).toBeNull();
  });

  it('the compute poll keeps its own three choices, no Other', () => {
    expect(poll('Run?', ['Run now', 'Schedule overnight', 'Skip'], 'compute:g:f')!.options).toEqual(['Run now', 'Schedule overnight', 'Skip']);
  });
});
