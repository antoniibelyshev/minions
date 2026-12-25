import { describe, expect, it } from 'vitest';
import { defaults } from '../helpers.js';
import { pluginRenderer } from './render.js';

const { reader: gen } = pluginRenderer();

describe('testing in the generated plugin (docs/design/autonomy.md Decision 12)', () => {
  it('testing rule: engineers run typecheck + unit tier, reviewers rerun nothing, nobody the integration tier or baselines', async () => {
    const cfg = defaults();
    cfg.verification.commands = ['npm run typecheck', 'npm test'];
    const read = await gen(cfg);
    for (const f of ['agents/engineer.md', 'agents/engineer-deep.md']) {
      const eng = await read(f);
      expect(eng).toMatch(/run the typecheck \(or build\) and the unit tests only/);
      expect(eng).toMatch(/Do not run the full suite or the integration tier, and never rerun tests on the base branch for a baseline comparison/);
      expect(eng).toMatch(/The CLI refuses a `complete` engineer result with a failing check, a skipped verification command, or no passing test run/);
      expect(eng).toMatch(/`testMaturity` block\): in an `active` component test only user-visible or risky behaviour, in a `stable` one cover the changed code fully/);
    }
    const rev = await read('agents/reviewer.md');
    expect(rev).toMatch(/Verification already passed on this head: the runtime ran the verification commands \(`npm run typecheck`, `npm test`\) on it/);
    expect(rev).toMatch(/Do not rerun tests, the typecheck or the linter/);
    expect(rev).toMatch(/`testMaturity` block\): in an `active` component ask for no tests beyond user-visible or risky behaviour/);
  });

  it('the tester has a QA sweep of the base branch, which commits nothing, and a workflow stage with targeted checks only', async () => {
    const base = defaults();
    const t = await (await gen({ ...base, git: { ...base.git, baseBranch: 'trunk' } }))('agents/tester.md');
    const sweep = t.slice(t.indexOf('## QA sweep (`kind: "qa-sweep"`)'), t.indexOf('## Task QA (`kind: "task"`)'));
    expect(sweep).toMatch(/You test the base branch \(`trunk`\) itself, not a ticket branch/);
    expect(sweep).toMatch(/Do not commit/);
    expect(sweep).toMatch(/a sweep may run the integration tier/);
    expect(t.slice(t.indexOf('## Task QA (`kind: "task"`)'))).toMatch(/Run targeted checks only/);
  });

  it('the coordinator gets the configured tiers; without verification commands, setting them up is its first task', async () => {
    const cfg = defaults();
    cfg.verification.commands = ['npm run test:unit'];
    cfg.verification.periodic = { commands: ['npm run test:integration'], everyHours: 12 };
    const coord = await (await gen(cfg))('coordinator.md');
    expect(coord).toMatch(/The fast tier, `verification.commands` \(`npm run test:unit`\)/);
    expect(coord).toMatch(/The slow tier, `verification.periodic` \(`npm run test:integration` every 12 h\)/);
    expect(coord).toMatch(/Label a task `verify:full` only when .*Use it sparingly/);
    expect(coord).toContain('--label qa-sweep');
    expect(coord).not.toMatch(/Your first task is to set them up/);

    cfg.verification.commands = [];
    cfg.delivery.merge = 'auto-when-eligible';
    const none = await (await gen(cfg))('coordinator.md');
    expect(none).toMatch(/This project has no `verification.commands`, so nothing is verified before review and the integrator lands nothing on `main`/);
    expect(none).toMatch(/Your first task is to set them up/);
  });
});
