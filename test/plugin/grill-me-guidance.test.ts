// The bundled grill-me skill and when the coordinator runs it (task-174).
import { describe, expect, it } from 'vitest';
import { MAX_POLL_OPTION_LENGTH, MAX_POLL_OPTIONS, MAX_POLL_QUESTION_LENGTH } from '../../src/runtime/outbox.js';
import { GENERAL_SESSION_NOTE, THREAD_SESSION_NOTE } from '../../src/runtime/router-prompt.js';
import { defaults } from '../helpers.js';
import { pluginRenderer } from './render.js';

const { gen } = pluginRenderer();

describe('grill-me in the generated plugin', () => {
  it.each(['independent', 'supervised'] as const)('%s: ships the skill, model-invocable, with the outbox poll limits; intake and orchestrate reference it', async (mode) => {
    const g = await gen(defaults(mode));
    expect(g.rel).toContain('skills/grill-me/SKILL.md');
    const skill = await g.read('skills/grill-me/SKILL.md');
    expect(skill).toMatch(/^---\nname: grill-me\ndescription: .+\n---\n/);
    expect(skill).not.toMatch(/disable-model-invocation/);
    expect(skill).toMatch(/`Explore` Agent \(never a `minions:\*` agent, never a worker\)/);
    expect(skill).toMatch(/never approval beyond what policy says/);
    expect(skill).toContain(`a question is at most ${MAX_POLL_QUESTION_LENGTH} characters, an option at most ${MAX_POLL_OPTION_LENGTH} characters, and a poll has 2 to ${MAX_POLL_OPTIONS} options including "Other"`);
    // "Other" takes one of Telegram's options, so the author has one less.
    expect(skill).toContain(`The runtime adds "Other" itself, so never write it: give 2 to ${MAX_POLL_OPTIONS - 1} options of your own`);
    for (const f of ['intake', 'orchestrate']) expect(await g.read(`skills/${f}/SKILL.md`)).toContain('`/minions:grill-me`');
  });

  it('sends a round as one poll per question in every session kind, never as a text list', async () => {
    const skill = await (await gen(defaults())).read('skills/grill-me/SKILL.md');
    expect(skill).toContain('--key question:<topic>:<round>-<q> --kind question --option "<recommended answer> (recommended)" --option "<alternative>"');
    expect(skill).not.toMatch(/--kind other|other:<session key>|no `--option`|Q1 yes/);
    for (const note of [GENERAL_SESSION_NOTE, THREAD_SESSION_NOTE]) {
      expect(note).toMatch(/grilling round.*\(`\/minions:grill-me`.*per question.*as the skill's "Sending a round" says/i);
      expect(note).not.toMatch(/other:general|not a poll|no `--option`|no options|Q1 yes/);
    }
  });
});
