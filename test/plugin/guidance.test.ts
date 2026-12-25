// What the generated plugin tells the coordinator and the workers: standing goals, planning, experiments and
// retrospectives (docs/design/autonomy.md Decision 16), the bundled grill-me skill (task-174), testing (Decision 12),
// process harness holds (task-14.7, agent-runtimes D8) and the autopilot that runs every stage (Decision 10).
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/resolve.js';
import type { MinionsConfig } from '../../src/config/schema.js';
import { classifyKey } from '../../src/config/setting-classes.js';
import { currentValue, settingDef, type SettingsContext } from '../../src/host/settings.js';
import { MAX_POLL_OPTION_LENGTH, MAX_POLL_OPTIONS, MAX_POLL_QUESTION_LENGTH } from '../../src/runtime/outbox.js';
import { GENERAL_SESSION_NOTE, threadSessionNote } from '../../src/runtime/router-prompt.js';
import { defaults } from '../helpers.js';
import { gen } from './harness.js';

const reader = async (cfg?: MinionsConfig) => (await gen(cfg)).read;
const section = (md: string, from: string, to?: string) => md.slice(md.indexOf(from), to ? md.indexOf(to, md.indexOf(from) + from.length) : undefined);

describe('coordinator prompt: goals, planning, experiments, retrospectives', () => {
  it('independent with the routine on: the goals file in the repo, routine planning wakes with their limits', async () => {
    const c = defaults('independent');
    c.routine = { enabled: true };
    const coord = await (await reader(c))('coordinator.md');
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
    const r = await reader(defaults('supervised'));
    const coord = await r('coordinator.md');
    expect(coord).toContain('`goals.md` in the project\'s minions directory on the host');
    expect(coord).toMatch(/The routine does not wake you to plan here \(the routine is off\)/);
    expect(await r('skills/orchestrate/SKILL.md')).toMatch(/Create them as `idea` and ask the owner which to start/);
  });

  it('the routine on but planWhenIdle off says so', async () => {
    const c = defaults('independent');
    c.routine = { enabled: true, planWhenIdle: false };
    expect(await (await reader(c))('coordinator.md')).toMatch(/does not wake you to plan here \(`routine.planWhenIdle` is off\)/);
  });
});

describe('orchestrate skill: the plan procedure, experiments and the retrospective', () => {
  it('the wake reads plan reasons; plan reads goals and outcomes, promotes ideas first, files 1-3 ready tasks, records idle, stops', async () => {
    const orch = await (await reader(defaults('independent')))('skills/orchestrate/SKILL.md');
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
    const orch = await (await reader(defaults('independent')))('skills/orchestrate/SKILL.md');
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
    const r = await reader(defaults('independent'));
    expect(await r('skills/intake/SKILL.md')).toContain('A message starting `goal:` (or a new standing objective) is not a task but a goal proposal: create no task;');
    const s = section(await r('coordinator.md'), '## Goals, planning, experiments', '## Testing');
    expect(s).toContain('Goals come only from that file or an owner vote on a goal proposal (`minions backlog goals propose`');
    expect(s).toContain('never add or write one yourself');
  });

  it('engineer and reviewer know the experiment label', async () => {
    const r = await reader(defaults('independent'));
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

describe.each(['independent', 'supervised'] as const)('grill-me in the %s plugin', (mode) => {
  it('ships the skill, model-invocable, with the rounds/frontier method and the channels', async () => {
    const g = await gen(defaults(mode));
    expect(g.rel).toContain('skills/grill-me/SKILL.md');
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

describe('testing in the generated plugin (docs/design/autonomy.md Decision 12)', () => {
  it('engineer writes unit tests for new behaviour and runs the fast checks itself', async () => {
    const eng = await (await reader())('agents/engineer.md');
    expect(eng).toMatch(/Tests are your responsibility: write or update unit tests for the new behaviour that prove each acceptance criterion/);
    expect(eng).toMatch(/edge cases/);
    expect(eng).toMatch(/Focus on the important, user-visible or risky behaviour of the change; do not chase exhaustive small cases of low-importance helpers/);
    expect(eng).toMatch(/No tester runs after you: the runtime runs the verification commands on your head/);
    expect(eng).toMatch(/Testing rule: from the brief's verification commands/);
  });

  it('testing rule: engineers run typecheck + unit tier, reviewers rerun nothing, nobody the integration tier or baselines', async () => {
    const cfg = defaults();
    cfg.verification.commands = ['npm run typecheck', 'npm test'];
    const read = await reader(cfg);
    const eng = await read('agents/engineer.md');
    expect(eng).toMatch(/run the typecheck \(or build\) and the unit tests only/);
    expect(eng).toMatch(/targeted test files while iterating, then the unit tier once before you submit \(for example `npm run test:unit`/);
    expect(eng).toMatch(/Do not run the full suite or the integration tier, and never rerun tests on the base branch for a baseline comparison/);
    expect(eng).toMatch(/`TMPDIR` set to the scratch dir, whose path may contain spaces/);
    expect(eng).toMatch(/The CLI refuses a `complete` engineer result with a failing check, a skipped verification command, or no passing test run/);

    const rev = await read('agents/reviewer.md');
    expect(rev).toMatch(/Verification already passed on this head: the runtime ran the verification commands \(`npm run typecheck`, `npm test`\) on it/);
    expect(rev).toMatch(/Do not rerun tests, the typecheck or the linter/);
    expect(rev).not.toContain('needsQa');

    const t = await read('agents/tester.md');
    const taskQa = t.slice(t.indexOf('## Task QA'));
    expect(taskQa).toMatch(/Run targeted checks only.*Do not rerun the full suite, the unit tier the engineer already ran, or the integration tier, and never rerun tests on the base branch/);
    const sweep = t.slice(t.indexOf('## QA sweep'), t.indexOf('## Task QA'));
    expect(sweep).toMatch(/a sweep may run the integration tier/);
  });

  it('reviewer reviews the code, the test quality and the coverage of new behaviour', async () => {
    const rev = await (await reader())('agents/reviewer.md');
    expect(rev).toMatch(/Review the code, the test quality and the coverage of new behaviour/);
    expect(rev).toMatch(/You own test adequacy/);
    expect(rev).toMatch(/Missing or weak tests are a reason to request changes/);
    expect(rev).toMatch(/do not request changes only for missing tests of trivial or low-importance code/);
  });

  it('engineer, engineer-deep and reviewer follow the test maturity of the brief; the review files tests for a newly stable component', async () => {
    const read = await reader();
    for (const f of ['agents/engineer.md', 'agents/engineer-deep.md']) {
      expect(await read(f), f).toMatch(/`testMaturity` block\): in an `active` component test only user-visible or risky behaviour, in a `stable` one cover the changed code fully/);
    }
    expect(await read('agents/reviewer.md')).toMatch(/`testMaturity` block\): in an `active` component ask for no tests beyond user-visible or risky behaviour, in a `stable` one missing coverage of the changed code is a requested change/);
    const orch = await read('skills/orchestrate/SKILL.md');
    const review = orch.slice(orch.indexOf('## 5. Review'), orch.indexOf('## Experiments'));
    expect(review).toMatch(/minions backlog maturity --json.*turned stable since the last review.*file one `tests for <component>` task \(label `small`, key `maturity:<component>:<month>`/);
  });

  it('tester runs system-level QA sweeps against the base branch and a workflow tester stage', async () => {
    const base = defaults();
    const t = await (await reader({ ...base, git: { ...base.git, baseBranch: 'trunk' } }))('agents/tester.md');
    expect(t).toMatch(/system-level QA: end-to-end flows, install and upgrade paths, and regressions across features/);
    expect(t).toContain('## QA sweep (`kind: "qa-sweep"`)');
    expect(t).toMatch(/You test the base branch \(`trunk`\) itself, not a ticket branch/);
    expect(t).toMatch(/Do not commit/);
    expect(t).toMatch(/finding that can become a backlog task: `task: <title>/);
    expect(t).toContain('## Task QA (`kind: "task"`)');
    expect(t).not.toMatch(/QA label/);
  });

  it('QA sweeps include an efficiency pass with severity-tagged findings, focused on what matters', async () => {
    const t = await (await reader())('agents/tester.md');
    const sweep = t.slice(t.indexOf('## QA sweep'), t.indexOf('## Task QA'));
    expect(sweep).toMatch(/efficiency pass over the base: logical inefficiencies \(redundant work, needless I\/O or process spawns, slow paths, duplicated logic\)/);
    expect(sweep).toMatch(/Report each like other findings, adding `\| where: <file:line> \| severity: high\|medium\|low`/);

    const coord = await (await reader())('coordinator.md');
    expect(coord).toMatch(/Every sweep includes an efficiency pass \(logical inefficiencies, code style\) on the same cadence, with no separate role or command; its findings carry a severity/);
    const orch = await (await reader())('skills/orchestrate/SKILL.md');
    expect(orch).toMatch(/including the sweep's efficiency-pass findings \(same cadence, no extra role or command\); batch or skip `severity: low` nits/);
  });

  it('coordinator explains the verify step, the two tiers, verify:full and QA sweeps', async () => {
    const cfg = defaults();
    cfg.verification.commands = ['npm run test:unit'];
    cfg.verification.periodic = { commands: ['npm run test:integration'], everyHours: 12 };
    const coord = await (await reader(cfg))('coordinator.md');
    expect(coord).toContain('## Testing');
    expect(coord).toMatch(/Stage order per task: engineer → verify \(the dispatcher runs the verification commands on the head; no worker\) → reviewer → delivered/);
    expect(coord).toMatch(/The fast tier, `verification.commands` \(`npm run test:unit`\)/);
    expect(coord).toMatch(/The slow tier, `verification.periodic` \(`npm run test:integration` every 12 h\)/);
    expect(coord).toMatch(/Tasks need no tester/);
    expect(coord).toMatch(/Label a task `verify:full` only when .*Use it sparingly/);
    expect(coord).not.toMatch(/Your first task is to set them up/);
    expect(coord).toMatch(/QA sweeps test `main` itself, not a ticket branch/);
    expect(coord).toContain('--label qa-sweep');
    expect(coord).not.toMatch(/needsQa|QA label/);

    const orch = await (await reader(cfg))('skills/orchestrate/SKILL.md');
    expect(orch).toMatch(/engineer `complete` → the verify step on its head/);
    expect(orch).not.toMatch(/needsQa|testerRequired/);
  });

  it('a project without verification commands: setting them up is the coordinator\'s first task', async () => {
    const cfg = defaults();
    cfg.verification.commands = [];
    cfg.delivery.merge = 'auto-when-eligible';
    const coord = await (await reader(cfg))('coordinator.md');
    expect(coord).toMatch(/This project has no `verification.commands`, so nothing is verified before review and the integrator lands nothing on `main`/);
    expect(coord).toMatch(/Your first task is to set them up: find the project's fast checks \(unit tests, typecheck, lint/);
    expect(coord).toMatch(/set them as `verification.periodic`/);
  });
});

describe('minimal, in-scope changes in the generated plugin', () => {
  it('engineer and engineer-deep make only the changes the acceptance criteria need', async () => {
    const read = await reader();
    for (const f of ['agents/engineer.md', 'agents/engineer-deep.md']) {
      const eng = await read(f);
      expect(eng, f).toMatch(/Change only what the acceptance criteria need: no unrequested features, options, abstractions, refactors, renames, reformatting or drive-by fixes, and touch only the files the task needs/);
      expect(eng, f).toMatch(/Prefer the smallest diff that meets the criteria; report anything else worth doing in `findings` instead of doing it/);
    }
  });

  it('reviewer treats scope creep as a requested change, not a nit', async () => {
    const rev = await (await reader())('agents/reviewer.md');
    expect(rev).toMatch(/Scope creep is a requested change, not a nit: .*request changes and ask the engineer to drop them/);
  });

  it('coordinator worker briefs name what is out of scope', async () => {
    const coord = await (await reader())('coordinator.md');
    expect(coord).toMatch(/\*\*Task text is the brief\.\*\*[^\n]*Name what is out of scope, so engineers change only what the task needs/);
  });
});

/** The phase 1 (b) pilot as setup writes it: a codex-reviewer gate after the Claude reviewer. */
const pilot = (): MinionsConfig => {
  const c = defaults();
  return validateConfig({
    ...c,
    harnesses: { default: 'codex', codex: { models: { default: 'gpt-test', allowed: ['gpt-test'] } } },
    roles: { 'codex-reviewer': { description: 'Second review.', promptText: 'Review.', contract: 'gate', harness: 'codex' } },
    workflows: { default: ['engineer', 'reviewer', 'codex-reviewer'] },
  }, 'test');
};

describe('process-harness guidance', () => {
  it('a process role gets what its holds mean in coordinator.md and orchestrate', async () => {
    const read = await reader(pilot());
    for (const text of [await read('coordinator.md'), await read('skills/orchestrate/SKILL.md')]) {
      expect(text).toContain('Roles on a process harness here: `codex-reviewer` on OpenAI Codex CLI. The dispatcher runs them through the process runner (`minions work run`)');
      expect(text).toMatch(/`harness-violation:` is a security event.*tell the owner/);
      expect(text).toMatch(/A `launch-failed` hold .* is fixed by the owner on the host/);
    }
    expect(await read('coordinator.md')).toMatch(/minions:orchestrate` describes[^\n]*\n\nRoles on a process harness here[^\n]*\n\nStage order per task/);
    // No Claude agent definition for the process role (unchanged from task-14.2).
    await expect(read('agents/codex-reviewer.md')).rejects.toThrow();
  });

  it('Claude-only configs get no process-harness text and no stray blank lines', async () => {
    const read = await reader(defaults());
    const coord = await read('coordinator.md');
    const orch = await read('skills/orchestrate/SKILL.md');
    expect(coord).not.toContain('Roles on a process harness');
    expect(orch).not.toContain('Roles on a process harness');
    expect(coord).toMatch(/never read full briefs or worker result JSON\.\n\nStage order per task/);
    expect(orch).toMatch(/\n\nWhat the dispatcher does without you/);
    // A codex block alone (no role on it) changes nothing either.
    const c = defaults();
    const only = await reader(validateConfig({ ...c, harnesses: { codex: { models: { default: 'gpt-test', allowed: ['gpt-test'] } } } }, 'test'));
    expect(await only('coordinator.md')).toBe(coord);
  });
});

const withWorkflows = (): MinionsConfig => {
  const c = defaults() as MinionsConfig & { roles?: unknown; workflows?: unknown };
  c.roles = { writer: { description: 'Writes docs.', promptText: 'Write.', contract: 'producer', edits: { paths: ['docs/**'] } } };
  c.workflows = { docs: ['writer', { role: 'reviewer', model: 'haiku' }] };
  delete (c.execution as { maxEngineers?: number }).maxEngineers;
  c.execution.maxByRole = { engineer: 2, writer: 1 };
  return c;
};

describe('coordinator.md and orchestrate: the autopilot runs the stages', () => {
  it('the coordinator never claims, spawns or records; it handles holds with autopilot status|resume', async () => {
    const read = await reader();
    const coord = await read('coordinator.md');
    expect(coord).toContain('**The autopilot dispatcher runs every stage.**');
    expect(coord).toContain('You never claim, spawn, record or release workers; a hook refuses `minions:*` Agent calls.');
    expect(coord).toContain('`minions work autopilot status --json` lists the holds');
    expect(coord).toContain('`minions work autopilot resume <taskId> --json`');
    for (const gone of ['work advance', 'work claim', 'subagent_type', 'briefMarker', 'dispatch.mode', '--usage <subagent_tokens>']) expect(coord).not.toContain(gone);

    const orch = await read('skills/orchestrate/SKILL.md');
    expect(orch).toContain('## 2. Handle each hold');
    for (const kind of ['invalid', 'replan', 'needs-split', 'needs-changes', 'partial', 'blocked', 'awaiting-human', 'publication', 'qa-findings', 'no-result', 'claim-failed', 'launch-failed']) {
      expect(orch).toContain(`\`${kind}\``);
    }
    for (const gone of ['work advance', 'work claim', 'subagent_type', 'Spawn']) expect(orch).not.toContain(gone);
    expect(orch).toMatch(/`minions work next --json` shows what can start \(`runnable`.*`waiting`.*`stuck`/);
  });

  it('configured workflows and per-role limits are rendered', async () => {
    const read = await reader(withWorkflows());
    const coord = await read('coordinator.md');
    expect(coord).toMatch(/\(the `default` workflow\)\. One active stage per task\. Configured workflows: `docs` \(writer → reviewer \[haiku\]\)/);
    expect(coord).toContain('2 concurrent engineers (per-role limits: engineer 2, writer 1; other roles only by the task limit)');
    expect(await read('skills/status/SKILL.md')).toContain('per role from `capacity.byRole` in the status, limits engineer 2, writer 1; other roles only by the task limit');
    expect(await read('skills/orchestrate/SKILL.md')).toContain('limits engineer 2, writer 1; other roles only by the task limit applied');
    const plain = await (await reader())('coordinator.md');
    expect(plain).toContain('No other workflows are configured: tasks run the default.');
    expect(plain).toContain('per-role limits: engineer 2; other roles only by the task limit');
  });
});
