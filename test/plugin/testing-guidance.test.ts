import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { generatePlugin } from '../../src/plugin/generate.js';
import { defaults } from '../helpers.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

async function gen(cfg: MinionsConfig = defaults()) {
  const out = await mkdtemp(join(tmpdir(), 'minions-plugin-qa-'));
  dirs.push(out);
  await generatePlugin(cfg, out);
  return (rel: string) => readFile(join(out, rel), 'utf8');
}

describe('testing in the generated plugin (docs/design/autonomy.md Decision 12)', () => {
  it('testing rule: engineers run typecheck + unit tier, reviewers rerun nothing, nobody the integration tier or baselines', async () => {
    const cfg = defaults();
    cfg.verification.commands = ['npm run typecheck', 'npm test'];
    const read = await gen(cfg);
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

  it('engineer, engineer-deep and reviewer follow the test maturity of the brief; the review files tests for a newly stable component', async () => {
    const read = await gen();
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
    const t = await (await gen({ ...base, git: { ...base.git, baseBranch: 'trunk' } }))('agents/tester.md');
    expect(t).toMatch(/system-level QA: end-to-end flows, install and upgrade paths, and regressions across features/);
    expect(t).toContain('## QA sweep (`kind: "qa-sweep"`)');
    expect(t).toMatch(/You test the base branch \(`trunk`\) itself, not a ticket branch/);
    expect(t).toMatch(/Do not commit/);
    expect(t).toMatch(/finding that can become a backlog task: `task: <title>/);
    expect(t).toContain('## Task QA (`kind: "task"`)');
    expect(t).not.toMatch(/QA label/);
  });

  it('coordinator explains the verify step, the two tiers, verify:full and QA sweeps', async () => {
    const cfg = defaults();
    cfg.verification.commands = ['npm run test:unit'];
    cfg.verification.periodic = { commands: ['npm run test:integration'], everyHours: 12 };
    const coord = await (await gen(cfg))('coordinator.md');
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

    const orch = await (await gen(cfg))('skills/orchestrate/SKILL.md');
    expect(orch).toMatch(/engineer `complete` → the verify step on its head/);
    expect(orch).not.toMatch(/needsQa|testerRequired/);
  });

  it('a project without verification commands: setting them up is the coordinator\'s first task', async () => {
    const cfg = defaults();
    cfg.verification.commands = [];
    cfg.delivery.merge = 'auto-when-eligible';
    const coord = await (await gen(cfg))('coordinator.md');
    expect(coord).toMatch(/This project has no `verification.commands`, so nothing is verified before review and the integrator lands nothing on `main`/);
    expect(coord).toMatch(/Your first task is to set them up: find the project's fast checks \(unit tests, typecheck, lint/);
    expect(coord).toMatch(/set them as `verification.periodic`/);
  });
});
