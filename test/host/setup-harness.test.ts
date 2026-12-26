// The Agents step of `minions setup` (agent-runtimes D8, D9): not asked on the host runtime, which runs every worker on
// Claude Code; and the codex-reviewer pilot helpers. Temp MINIONS_HOME, fake host runtime; no network.
import { describe, expect, it, vi } from 'vitest';
import { fakeRuntime, scripted, step } from './setup-fakes.js';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
vi.mock('../../src/host/publisher-service.js', async (orig) => (await import('./setup-fakes.js')).withFakeService(await orig()));
vi.mock('../../src/plugin/generate.js', async () => (await import('./setup-fakes.js')).pluginMock());

const { runSetup } = await import('../../src/host/setup.js');
const H = await import('../../src/host/harness-setup.js');
const { makeRepo, homeEachTest } = await import('./fixtures.js');
const { defaults } = await import('../helpers.js');
const env = homeEachTest();

const AGENT_Q = 'Which agent should do the work?';

describe('setup: which agent does the work', () => {
  it('is not asked, with prompts, --yes or --dry-run', async () => {
    const a = scripted({ 'Installation visibility': 'private' });
    const host = await runSetup({ mode: 'independent', path: makeRepo(env.root), yes: false, io: a.io, runtime: fakeRuntime().runtime });
    expect(a.asked.some((q) => q.startsWith(AGENT_Q))).toBe(false);
    expect(step(host, 'harness')).toMatchObject({ status: 'skipped', detail: expect.stringContaining('host runtime') });
    const yes = await runSetup({ mode: 'independent', path: makeRepo(env.root, 'other'), yes: true, visibility: 'private', runtime: fakeRuntime().runtime });
    expect(step(yes, 'harness')).toMatchObject({ status: 'skipped', detail: 'the host runtime runs every worker on Claude Code' });
    const dry = await runSetup({ mode: 'independent', path: makeRepo(env.root, 'dry'), yes: false, dryRun: true, io: scripted().io, runtime: fakeRuntime().runtime });
    expect(step(dry, 'harness')).toMatchObject({ status: 'planned', detail: expect.stringContaining('host runtime has no process harnesses') });
  });
});

describe('withPilotStage', () => {
  const cfg = (v: Partial<{ reviewerRequired: boolean }>) => {
    const c = defaults();
    Object.assign(c.verification, v);
    c.roles = { 'codex-reviewer': H.pilotRole() } as never;
    return c;
  };
  it('goes after the last reviewer stage of the derived default, or at the end without one; null when present', () => {
    expect(H.withPilotStage(cfg({}), 'default')).toEqual(['engineer', 'reviewer', 'codex-reviewer']);
    expect(H.withPilotStage(cfg({ reviewerRequired: false }), 'default')).toEqual(['engineer', 'codex-reviewer']);
    const c = cfg({});
    c.workflows = { x: ['engineer', { role: 'reviewer', model: 'sonnet' }, 'codex-reviewer'] };
    expect(H.withPilotStage(c, 'x')).toBeNull();
    c.workflows = { y: ['engineer', 'reviewer', 'tester'] }; // not a valid workflow; only the insert position is checked here
    expect(H.withPilotStage(c, 'y')).toEqual(['engineer', 'reviewer', 'codex-reviewer', 'tester']);
    expect(H.withPilotStage(c, 'missing')).toBeNull();
  });
  it('the pilot role validates as a read-only process gate in this phase', () => {
    expect(H.pilotRole()).toMatchObject({ contract: 'gate', harness: 'codex' });
    expect(H.pilotRole()).not.toHaveProperty('edits');
    expect(H.phaseScopeLines('OpenAI Codex CLI').join(' ')).toMatch(/read-only extra reviewer/);
  });
});
