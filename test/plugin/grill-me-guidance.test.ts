// The bundled grill-me skill and when the coordinator runs it (task-174).
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { generatePlugin } from '../../src/plugin/generate.js';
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
    expect(skill).toMatch(/Ask the whole frontier in one round\*\*, as one message\. Number each question and give your recommended answer, worded so "yes" accepts it/);
    expect(skill).toMatch(/depends on another question still open in this round belongs to a later round/);
    expect(skill).toMatch(/Facts are your job, never the owner's/);
    expect(skill).toMatch(/`Explore` Agent \(never a `minions:\*` agent, never a worker\)/);
    expect(skill).toMatch(/Build no task and record no design before they confirm/);
    expect(skill).toContain('❓ **Q1** - **<title>**');
    expect(skill).toContain('➡️ <recommended answer>');
    expect(skill).toContain('--kind question --hold none');
    expect(skill).toMatch(/--kind other --hold none --json` with the round as text on stdin \(no `--option`/);
    expect(skill).not.toMatch(/\{\{\w+\}\}/);
  });

  it('the coordinator prompt says when to grill and when not to', async () => {
    const g = await gen(defaults(mode));
    const coord = await g.read('coordinator.md');
    const owner = coord.slice(coord.indexOf('- **Big features.**'), coord.indexOf('- **Task text is the brief.**'));
    expect(owner).toMatch(/- \*\*Grilling\.\*\* Before writing that design, run `\/minions:grill-me` \(rounds of numbered questions with recommended answers until the owner confirms\)/);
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
  it('general and thread sessions send a round as one free-text outbox item', () => {
    expect(GENERAL_SESSION_NOTE).toContain('`minions notify enqueue --key other:general:<n> --kind other --hold none --json` with the round on stdin (no options)');
    const thread = threadSessionNote('thread:7');
    expect(thread).toMatch(/A grilling round \(`\/minions:grill-me`.*\) is free text, not a poll: `--kind other --hold none` with the round on stdin and no `--option`/);
  });
});
