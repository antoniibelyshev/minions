// The bundled grill-me skill and when the coordinator runs it (task-174).
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { generatePlugin } from '../../src/plugin/generate.js';
import { MAX_POLL_OPTION_LENGTH, MAX_POLL_OPTIONS, MAX_POLL_QUESTION_LENGTH } from '../../src/runtime/outbox.js';
import { GENERAL_SESSION_NOTE, threadSessionNote } from '../../src/runtime/router-prompt.js';
import { defaults } from '../helpers.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

async function gen(cfg: MinionsConfig) {
  const out = await mkdtemp(join(tmpdir(), 'minions-plugin-grill-'));
  dirs.push(out);
  const files = await generatePlugin(cfg, out);
  return { files: files.map((f) => f.path), read: (rel: string) => readFile(join(out, rel), 'utf8'), out };
}

describe.each(['independent', 'supervised'] as const)('grill-me in the %s plugin', (mode) => {
  it('ships the skill, model-invocable, with the rounds/frontier method and the channels', async () => {
    const g = await gen(defaults(mode));
    expect(g.files).toContain(join(g.out, 'skills', 'grill-me', 'SKILL.md'));
    const skill = await g.read('skills/grill-me/SKILL.md');
    expect(skill).toMatch(/^---\nname: grill-me\ndescription: .+\n---\n/);
    expect(skill).not.toMatch(/disable-model-invocation/);
    expect(skill).toMatch(/design tree/);
    expect(skill).toMatch(/\*\*frontier\*\* is every open decision whose prerequisites are already settled/);
    expect(skill).toMatch(/Ask the whole frontier in one round\*\*, as one poll per question\. Number each question and put your recommended answer first/);
    expect(skill).toMatch(/depends on another question still open in this round belongs to a later round/);
    expect(skill).toMatch(/Facts are your job, never the owner's/);
    expect(skill).toMatch(/`Explore` Agent \(never a `minions:\*` agent, never a worker\)/);
    expect(skill).toMatch(/Build no task and record no design before they confirm/);
    expect(skill).toMatch(/never approval beyond what policy says/);
    expect(skill).not.toMatch(/\{\{\w+\}\}/);
  });

  it('sends a round as one poll per question in every session kind, never as a text list', async () => {
    const skill = await (await gen(defaults(mode))).read('skills/grill-me/SKILL.md');
    const sending = skill.slice(skill.indexOf('## Sending a round'));
    expect(sending).toMatch(/The same in every session \(interactive coordinator, thread, general\): one `question` outbox item per question/);
    expect(sending).toContain('--key question:<topic>:<round>-<q> --kind question --option "<recommended answer> (recommended)" --option "<alternative>"');
    expect(sending).toContain('`question:<session key>:<n>`');
    expect(sending).toMatch(/Only when the round needs shared context\*\*.*one `status` item with one line/);
    expect(skill).not.toMatch(/--kind other|other:<session key>|no `--option`|Q1 yes/);
  });

  it('names the outbox poll limits', async () => {
    const skill = await (await gen(defaults(mode))).read('skills/grill-me/SKILL.md');
    expect(skill).toContain(`a question is at most ${MAX_POLL_QUESTION_LENGTH} characters, an option at most ${MAX_POLL_OPTION_LENGTH} characters, and a poll has 2 to ${MAX_POLL_OPTIONS} options including "Other"`);
    // "Other" takes one of Telegram's options, so the author has one less.
    expect(skill).toContain(`The runtime adds "Other" itself, so never write it: give 2 to ${MAX_POLL_OPTIONS - 1} options of your own`);
    expect(skill).toMatch(/Move detail that does not fit into a preceding `status` item/);
  });

  it('the coordinator prompt says when to grill and when not to', async () => {
    const g = await gen(defaults(mode));
    const coord = await g.read('coordinator.md');
    const owner = coord.slice(coord.indexOf('- **Big features.**'), coord.indexOf('- **Task text is the brief.**'));
    expect(owner).toMatch(/- \*\*Grilling\.\*\* Before writing that design, run `\/minions:grill-me` \(rounds of polls, one per question, recommended option first, until the owner confirms\)/);
    expect(owner).toMatch(/an unclear goal with several decisions on it, a plan with open design choices, a `replan` hold where the goal is in doubt, and when the owner asks \("grill me"\)/);
    expect(owner).toMatch(/Not for a clear goal, your own decisions, controls, status, or a single choice \(a poll\)/);
    // The single-choice poll rule stays, with a pointer to grilling.
    expect(coord).toMatch(/Use a poll for every real choice you put to the user\. A design with several open decisions goes through `\/minions:grill-me` instead/);
    expect(coord).not.toMatch(/\{\{\w+\}\}/);
  });

  it('intake and orchestrate reference the skill', async () => {
    const g = await gen(defaults(mode));
    const intake = await g.read('skills/intake/SKILL.md');
    expect(intake).toMatch(/For a big feature, create a design task first, settle its decisions with `\/minions:grill-me`/);
    expect(intake).toMatch(/when the goal itself is unclear and more than one decision hangs on it, run `\/minions:grill-me` instead/);
    const orch = await g.read('skills/orchestrate/SKILL.md');
    expect(orch).toMatch(/`replan`: .*`\/minions:grill-me` when the goal itself is in doubt/);
    expect(orch.slice(orch.indexOf('## 4. Plan'))).toMatch(/open design choices .* settle them with `\/minions:grill-me` first/);
    for (const t of [intake, orch]) expect(t).not.toMatch(/\{\{\w+\}\}/);
  });
});

describe('grilling rounds from headless sessions', () => {
  it('general and thread sessions point to the poll form of the skill, not to free text', () => {
    const thread = threadSessionNote('thread:7');
    expect(GENERAL_SESSION_NOTE).toMatch(/\*\*A grilling round\*\* \(`\/minions:grill-me`.*one `--kind question` item per question .*as the skill's "Sending a round" says/);
    expect(thread).toMatch(/A grilling round \(`\/minions:grill-me`.*one poll per question, as the skill's "Sending a round" says/);
    for (const note of [GENERAL_SESSION_NOTE, thread]) expect(note).not.toMatch(/other:general|not a poll|no `--option`|no options|Q1 yes/);
  });
});
