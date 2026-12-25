// Standing goals, planning, experiments and retrospectives in the generated plugin (docs/design/autonomy.md Decision 16).
import { describe, expect, it } from 'vitest';
import { currentValue, settingDef, type SettingsContext } from '../../src/host/settings.js';
import { classifyKey } from '../../src/config/setting-classes.js';
import { validateConfig } from '../../src/config/resolve.js';
import { GENERAL_SESSION_NOTE, THREAD_SESSION_NOTE } from '../../src/runtime/router-prompt.js';
import { defaults } from '../helpers.js';
import { pluginRenderer } from './render.js';

const { reader: gen } = pluginRenderer();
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

describe('orchestrate skill and session notes: what the routine and the CLI rely on', () => {
  it('names the routine\'s arguments, the goal records and the idempotency keys; blocked is not exhausted, and no filler work', async () => {
    const orch = await (await gen(defaults('independent')))('skills/orchestrate/SKILL.md');
    expect(orch).toContain('Invoked as `/minions:orchestrate plan` (the argument `plan`): go straight to step 4.');
    expect(orch).toContain('As `/minions:orchestrate review`: go straight to step 5.');
    const plan = section(orch, '## 4. Plan', '## Experiments');
    for (const command of ['', ' set <id> done --reason "<the measurement>"', ' record idle --reason "<why>"', ' answer <id> run-now|overnight|skip']) {
      expect(plan).toContain(`\`minions backlog goals${command} --json\``);
    }
    expect(plan).toContain('`minions backlog goals record blocked <id> --reason compute');
    expect(plan).toMatch(/idempotency key `plan:<goal id>:<short slug>`/);
    expect(plan).toMatch(/Create them `ready` \(this project starts work without the owner\)/);
    expect(plan).toMatch(/Never file filler work/);
    // Blocked (Decision 18.2): long compute or the owner is a block, never "nothing worthwhile left".
    expect(plan).toContain('Never record a goal exhausted when its next step is known but blocked');
    const review = section(orch, '## 5. Review', '## Experiments');
    expect(review).toContain('**Never message the owner for a finding**');
    expect(review).toContain('Never read worker results');
    expect(review).toMatch(/`docs\/process\/findings\/NNNN-YYYY-MM-DD\.md`.*--key finding:<date>/);
    expect(review).toContain('`minions backlog goals record review --finding <the path>');
    const retro = section(orch, '## Retrospective');
    expect(retro).toMatch(/provenance `agent-hypothesis`, key `retro:<date>:<n>`/);
    expect(retro).toContain('`minions backlog goals record retro');
  });

  it('general and thread sessions know the routine\'s messages, propose goal drafts (Decision 20) and never write goals or the poll', async () => {
    for (const step of ['plan', 'review']) expect(GENERAL_SESSION_NOTE).toContain(`The message \`/minions:orchestrate ${step}\` comes from the routine`);
    for (const [note, key] of [[GENERAL_SESSION_NOTE, 'general'], [THREAD_SESSION_NOTE, '<this key>']] as const) {
      expect(note).toContain(`\`minions backlog goals propose --draft '<json>' --draft '<json>' [--replaces <id>] --session ${key} --json\``);
      expect(note).toContain('Never write goals.md and never enqueue the goal poll yourself.');
    }
    const r = await gen(defaults('independent'));
    expect(await r('skills/intake/SKILL.md')).toContain('A message starting `goal:` (or a new standing objective) is not a task but a goal proposal: create no task;');
    expect(section(await r('coordinator.md'), '## Goals, planning, experiments', '## Testing')).toContain('never add or write one yourself');
  });

  it('engineer and reviewer know the experiment label: a missed threshold lands only the record', async () => {
    const r = await gen(defaults('independent'));
    expect(await r('agents/engineer.md')).toMatch(/\*\*Experiments\*\* \(label `experiment`\).*Threshold missed: revert the change/);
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
