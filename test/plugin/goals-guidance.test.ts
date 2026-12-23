// Standing goals, planning, experiments and retrospectives in the generated plugin (docs/design/autonomy.md Decision 16).
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { generatePlugin } from '../../src/plugin/generate.js';
import { currentValue, settingDef, type SettingsContext } from '../../src/host/settings.js';
import { classifyKey } from '../../src/config/setting-classes.js';
import { validateConfig } from '../../src/config/resolve.js';
import { GENERAL_SESSION_NOTE, threadSessionNote } from '../../src/runtime/router-prompt.js';
import { defaults } from '../helpers.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

async function gen(cfg: MinionsConfig) {
  const out = await mkdtemp(join(tmpdir(), 'minions-plugin-goals-'));
  dirs.push(out);
  await generatePlugin(cfg, out);
  return (rel: string) => readFile(join(out, rel), 'utf8');
}
const section = (md: string, from: string, to?: string) => md.slice(md.indexOf(from), to ? md.indexOf(to, md.indexOf(from) + from.length) : undefined);

describe('coordinator prompt: goals, planning, experiments, retrospectives', () => {
  it('independent with the routine on: the goals file in the repo, routine planning wakes with their limits', async () => {
    const c = defaults('independent');
    c.routine = { enabled: true };
    const coord = await (await gen(c))('coordinator.md');
    const s = section(coord, '## Goals, planning, experiments', '## Testing');
    expect(s).toContain('`.minions/goals.md` in the owner\'s checkout');
    expect(s).toContain('`minions backlog goals set <id> done|paused|open --reason <text> --json`');
    expect(s).toMatch(/the routine wakes you to plan \(`plan` among the wake reasons, or the message `\/minions:orchestrate plan`; at most 4 a day, 120 min apart\)/);
    expect(s).toMatch(/\*\*Experiments\.\*\* .*label `experiment`.*hypothesis, measurement command, acceptance threshold/);
    expect(s).toMatch(/\*\*Retrospectives\.\*\* .*`retro.due`/);
    expect(s).toContain('a goal whose next step needs long compute or the owner is recorded blocked (the owner is asked), and only a goal with nothing worthwhile left is recorded exhausted');
    expect(coord).not.toMatch(/\{\{\w+\}\}/);
  });

  it('supervised (private, routine off): the goals file on the host, no planning wakes, plans proposed as ideas', async () => {
    const r = await gen(defaults('supervised'));
    const coord = await r('coordinator.md');
    expect(coord).toContain('`goals.md` in the project\'s minions directory on the host');
    expect(coord).toMatch(/The routine does not wake you to plan here \(the routine is off\)/);
    expect(await r('skills/orchestrate/SKILL.md')).toMatch(/Create them as `idea` and ask the owner which to start/);
  });

  it('the routine on but planWhenIdle off says so', async () => {
    const c = defaults('independent');
    c.routine = { enabled: true, planWhenIdle: false };
    expect(await (await gen(c))('coordinator.md')).toMatch(/does not wake you to plan here \(`routine.planWhenIdle` is off\)/);
  });
});

describe('orchestrate skill: the plan procedure, experiments and the retrospective', () => {
  it('the wake reads plan reasons; plan reads goals and outcomes, promotes ideas first, files 1-3 ready tasks, records idle, stops', async () => {
    const orch = await (await gen(defaults('independent')))('skills/orchestrate/SKILL.md');
    expect(orch).toMatch(/`plan` when the queue is empty and a goal is open\)\. Handle exactly those \(step 2 for the holds, step 4 for `plan`\)/);
    expect(orch).toContain('Invoked as `/minions:orchestrate plan` (the argument `plan`): go straight to step 4.');
    const plan = section(orch, '## 4. Plan', '## Experiments');
    expect(plan).toContain('`minions backlog goals --json`');
    expect(plan).toMatch(/Promote existing `idea` tasks that serve a goal before inventing new ones/);
    expect(plan).toMatch(/next 1-3 highest-value tasks/);
    expect(plan).toMatch(/idempotency key `plan:<goal id>:<short slug>`/);
    expect(plan).toMatch(/Create them `ready` \(this project starts work without the owner\)/);
    expect(plan).toContain('`minions backlog goals set <id> done --reason "<the measurement>" --json`');
    expect(plan).toContain('`minions backlog goals record idle --reason "<why>" --json`');
    expect(plan).toMatch(/Never file filler work/);
    // Blocked (Decision 18.2): long compute or the owner is a block, never "nothing worthwhile left".
    expect(plan).toMatch(/needs more machine time than a worker has .* is a job: record the goal blocked on compute with the job spec \(step 5\), never as nothing worthwhile/);
    const blocked = plan.slice(plan.indexOf('5. **Blocked**'), plan.indexOf('6. **Nothing worthwhile left**'));
    expect(blocked).toContain('`minions backlog goals record blocked <id> --reason compute');
    expect(blocked).toMatch(/--reason owner/);
    expect(blocked).toMatch(/--reason other/);
    expect(blocked).toContain('`minions backlog goals answer <id> run-now|overnight|skip --json`');
    const nothing = plan.slice(plan.indexOf('6. **Nothing worthwhile left**'), plan.indexOf('7. Stop.'));
    expect(nothing).not.toMatch(/every next step needs the owner/);
    expect(nothing).toContain('Never record a goal exhausted when its next step is known but blocked');
    const exp = section(orch, '## Experiments', '## Retrospective');
    expect(exp).toMatch(/a `job` task \(`ref: task:<id>`, exclusive for timing-sensitive measurements\) runs it/);
    expect(exp).toMatch(/\*\*Hypothesis\*\*; \*\*Measurement\*\*.*\*\*Threshold\*\*.*\*\*Record\*\*/);
    expect(exp).toMatch(/Records directory\*\*: choose it once per project/);
    expect(exp).toMatch(/only the record/);
    const retro = section(orch, '## Retrospective');
    expect(retro).toMatch(/repair cycles.*over the per-task budget.*flaky checks/);
    expect(retro).toMatch(/as `idea` \(provenance `agent-hypothesis`, key `retro:<date>:<n>`\)/);
    expect(retro).toMatch(/minions itself .* write it to the owner/);
    expect(retro).toContain('minions control set verification.periodic');
    expect(retro).toContain('`minions backlog goals record retro');
    expect(retro).toMatch(/`idle` in `minions backlog goals --json` \(minutes per reason since the last retrospective/);
  });

  it('the review reads small, compares, files one docs task and 1-3 experiments, marks, and never messages the owner', async () => {
    const orch = await (await gen(defaults('independent')))('skills/orchestrate/SKILL.md');
    expect(orch).toContain('As `/minions:orchestrate review`: go straight to step 5.');
    const review = section(orch, '## 5. Review', '## Experiments');
    expect(review).toContain('**Never message the owner for a finding**');
    expect(review).toMatch(/`fleet`: .*when present, else review this project only/);
    expect(review).toContain('Never read worker results');
    expect(review).toMatch(/\*\*Compare\*\* with the previous finding/);
    expect(review).toMatch(/\*\*Write the finding\*\* to a temporary file/);
    expect(review).toMatch(/File one docs task\*\*.*`docs\/process\/findings\/NNNN-YYYY-MM-DD\.md`.*--label small.*--key finding:<date>/);
    expect(review).toMatch(/File 1-3 experiment tasks\*\*.*`experiment`.*file none and say why/);
    expect(review).toContain('`minions backlog goals record review --finding <the path>');
  });

  it('the general session (sessions on) knows the routine\'s plan and review messages', () => {
    expect(GENERAL_SESSION_NOTE).toContain('The message `/minions:orchestrate review` comes from the routine');
    expect(GENERAL_SESSION_NOTE).toContain('The message `/minions:orchestrate plan` comes from the routine');
  });

  it('goals from Telegram (Decision 20): general and thread sessions propose drafts and never write goals or the poll', () => {
    for (const [note, key] of [[GENERAL_SESSION_NOTE, 'general'], [threadSessionNote('thread:42'), 'thread:42']] as const) {
      const g = note.slice(note.indexOf('**A raw goal idea**'));
      expect(g).toMatch(/^\*\*A raw goal idea\*\* \(`goal: \.\.\.`.*it is not a task\. Read `minions backlog goals --json`/);
      expect(g).toMatch(/refines an existing goal, say so and draft a replacement of it \(`--replaces <id>`\)\. Draft 2-3 formulations/);
      expect(g).toContain('a title of at most 60 characters, 2-4 lines of text, how it is measured');
      expect(g).toContain(`\`minions backlog goals propose --draft '<json>' --draft '<json>' [--replaces <id>] --session ${key} --json\``);
      expect(g).toContain('Never write goals.md and never enqueue the goal poll yourself.');
      expect(g).toMatch(/On \*\*None of these\*\*, ask the owner for their own words and propose again/);
    }
  });

  it('goals from Telegram: the intake skill and the coordinator goals guidance', async () => {
    const r = await gen(defaults('independent'));
    expect(await r('skills/intake/SKILL.md')).toContain('A message starting `goal:` (or a new standing objective) is not a task but a goal proposal: create no task;');
    const s = section(await r('coordinator.md'), '## Goals, planning, experiments', '## Testing');
    expect(s).toContain('Goals come only from that file or an owner vote on a goal proposal (`minions backlog goals propose`');
    expect(s).toContain('never add or write one yourself');
  });

  it('engineer and reviewer know the experiment label', async () => {
    const r = await gen(defaults('independent'));
    expect(await r('agents/engineer.md')).toMatch(/\*\*Experiments\*\* \(label `experiment`\).*baseline run on the base branch is part of the task.*Threshold missed: revert the change/);
    expect(await r('agents/engineer.md')).toMatch(/does not fit your turn and time limits: do not shorten it; write the job spec/);
    expect(await r('agents/reviewer.md')).toMatch(/\*\*Experiments\*\* \(label `experiment`\).*a missed threshold lands only the record/);
  });
});

describe('config: the planning keys', () => {
  it('validate, are classified live (planWhenIdle host-owned), and are host settings with the mode default', () => {
    const c = defaults('independent');
    c.routine = { enabled: true, planWhenIdle: true, maxPlanWakesPerDay: 2, minPlanGapMinutes: 60 };
    expect(() => validateConfig(c, 'test')).not.toThrow();
    const bad = defaults('independent');
    bad.routine = { minPlanGapMinutes: 0 };
    expect(() => validateConfig(bad, 'test')).toThrow(/minPlanGapMinutes/);
    expect(classifyKey('routine.planWhenIdle')).toMatchObject({ class: 'live', hostOwned: true });
    expect(classifyKey('routine.maxPlanWakesPerDay')).toMatchObject({ class: 'live', hostOwned: false });
    expect(classifyKey('routine.overnight')).toMatchObject({ class: 'live', hostOwned: true });
    expect(() => validateConfig({ ...c, routine: { overnight: '22:00-06:00', blockedRecheckHours: 12 } }, 'test')).not.toThrow();
    expect(() => validateConfig({ ...c, routine: { overnight: '1am-7am' } }, 'test')).toThrow(/overnight/);
    const def = settingDef('routine.planWhenIdle')!;
    const ctx = (mode: 'independent' | 'supervised') => ({ config: defaults(mode) }) as unknown as SettingsContext;
    expect(currentValue(def, ctx('independent'))).toBe(true);
    expect(currentValue(def, ctx('supervised'))).toBe(false);
    expect(() => validateConfig({ ...c, routine: { reviewEveryDays: 0, reviewHour: 23 } }, 'test')).not.toThrow();
    expect(() => validateConfig({ ...c, routine: { reviewHour: 24 } }, 'test')).toThrow(/reviewHour/);
    for (const k of ['routine.reviewEveryDays', 'routine.reviewHour']) {
      expect(settingDef(k)).toBeDefined();
      expect(classifyKey(k)).toMatchObject({ class: 'live', hostOwned: false });
    }
    expect(settingDef('routine.maxPlanWakesPerDay')!.loosens!(4, 6)).toMatch(/more planning wakes per day \(4 -> 6/);
  });
});
