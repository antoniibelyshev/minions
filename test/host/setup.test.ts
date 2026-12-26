import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { allFiles, fakeRuntime, scripted, step } from './setup-fakes.js';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
vi.mock('../../src/host/publisher-service.js', async (orig) => (await import('./setup-fakes.js')).withFakeService(await orig()));
vi.mock('../../src/plugin/generate.js', async () => (await import('./setup-fakes.js')).pluginMock());

const { runSetup, formatSetup, shellQuote } = await import('../../src/host/setup.js');
const { provisionTelegramToken, readTelegramToken } = await import('../../src/host/credentials.js');
const { loadEffectiveConfig, loadProjectJson } = await import('../../src/host/project.js');
const { loadRegistry } = await import('../../src/host/registry.js');
const { projectPaths, repoPaths } = await import('../../src/core/paths.js');
const { MinionsError } = await import('../../src/core/errors.js');
const { makeRepo, homeEachTest } = await import('./fixtures.js');
const { addOrigin } = await import('./fs-git.js');

const TG_TOKEN = '123456789:AAHfakefakefakefakefakefakefake_-0123';

const env = homeEachTest();

/** Every `minions ...` instruction runs in the repository `q` (shell-quoted), but for the `bare` one. */
function expectInRepo(out: string, q: string, bare?: string) {
  for (const m of out.matchAll(/`([^`]*minions [^`]*)`/g)) expect(m[1]!.startsWith(`cd ${q} && `) || m[1] === `minions setup ${q}` || m[1] === bare, m[1]).toBe(true);
}

describe('minions setup', () => {
  it('every printed command names the repository (shell-quoted), so it works from any directory', async () => {
    const repo = makeRepo(env.root, "my repo's dir");
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: fakeRuntime().runtime });
    const q = `'${r.init.plan.repoPath.replace(/'/g, `'\\''`)}'`;
    expect(r.init.plan.repoPath).toContain("my repo's dir");
    expect(r.ready).toBe(true);
    expect(r.nextSteps[0]).toContain(`\`cd ${q} && minions start\``);
    expect(r.nextSteps.at(-1)).toContain(`\`cd ${q} && minions doctor\``);
    expect(r.nextSteps.at(-1)).toContain(`\`minions setup ${q}\``);
    const out = formatSetup(r);
    expect(out).toContain(`Attach: cd ${q} && minions start   (or: `);
    // Every \`minions ...\` instruction is either \`minions setup <path>\` or prefixed with \`cd <path> &&\`.
    expectInRepo(out, q);
    expect(step(r, 'telegram').later).toContain(`\`cd ${q} && minions auth telegram\``);
  });

  it('declining the host runtime step starts nothing and says how to start later', async () => {
    const repo = makeRepo(env.root);
    const a = scripted({ 'Installation visibility': 'private', 'Prepare the host runtime': 'n' });
    const rt = fakeRuntime();
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, io: a.io, runtime: rt.runtime });
    expect(rt.calls).toEqual([]);
    const rp = shellQuote(r.init.plan.repoPath); // quoted when the temp path has a space (host TMPDIR)
    expect(step(r, 'container')).toMatchObject({ status: 'skipped', later: `Run \`minions setup ${rp}\` again or \`cd ${rp} && minions start\` to start the host runtime and attach the coordinator.` });
    expect(r.nextSteps[0]).toBe(`Run \`cd ${rp} && minions start\` to start the host runtime and attach the coordinator.`);
    expect(r.attach).toBeNull();
  });

  it('every printed command in the kept and dry-run branches also names the repository', async () => {
    const repo = makeRepo(env.root, "my repo's dir");
    const rt = fakeRuntime();
    const first = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: rt.runtime, visibility: 'private' });
    const q = `'${first.init.plan.repoPath.replace(/'/g, `'\\''`)}'`;
    const kept = await runSetup({ mode: 'independent', path: repo, yes: false, runtime: rt.runtime, io: scripted().io });
    expect(step(kept, 'init').status).toBe('kept');
    expectInRepo(formatSetup(kept), q);
    const dry = formatSetup(await runSetup({ mode: 'independent', path: repo, yes: false, dryRun: true, io: scripted().io, runtime: rt.runtime }));
    // The init plan above the setup plan is shared with `minions init`; its coordinator step names the bare attach command (setup rewrite: F-2).
    expectInRepo(dry.slice(dry.indexOf('Setup plan')), q, 'minions start');
  });

  it('rerun with "change" asks the mode again and rebuilds the configuration from it; the runtime and the token stay', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    const first = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: rt.runtime, visibility: 'private' });
    await provisionTelegramToken({ projectId: first.projectId, token: TG_TOKEN, repoPath: repo });
    const a = scripted({
      'Project configuration: keep it or change it?': 'change',
      'Mode': 'supervised',
    });
    const r = await runSetup({ path: repo, yes: false, io: a.io, runtime: rt.runtime });
    expect(a.asked.find((q) => q.startsWith('Mode'))).toBe('Mode (independent/supervised)');
    expect(a.asked.some((q) => q.startsWith('Installation visibility'))).toBe(false); // visibility stays as installed
    expect(step(r, 'init').status).toBe('changed');
    expect(step(r, 'telegram').status).toBe('skipped'); // supervised talks in the terminal
    expect(await readTelegramToken(r.projectId)).toBe(TG_TOKEN); // the token is kept
    const eff = (await loadEffectiveConfig(await loadProjectJson(r.projectId))).config;
    expect(eff).toMatchObject({ mode: 'supervised', delivery: { merge: 'disabled' } });
    expect(eff.communication.channel).toBe('terminal');
    expect(r.init.plan.runtime).toBe('host'); // an installed project keeps its runtime (init writes host)
  });
  it('--yes uses defaults: optional integrations off, core steps on, no prompts', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: rt.runtime });
    expect(r.steps.map((s) => [s.id, s.status])).toEqual([
      ['init', 'done'],
      ['telegram', 'skipped'], ['publish', 'done'], ['harness', 'skipped'], ['container', 'done'], ['coordinator', 'done'],
    ]);
    expect((await loadEffectiveConfig(await loadProjectJson(r.projectId))).config.delivery.merge).toBe('auto-when-eligible');
  });
  it('--dry-run writes nothing, prompts for nothing, and does not touch the runtime', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    const a = scripted();
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, dryRun: true, io: a.io, runtime: rt.runtime });
    expect(r.dryRun).toBe(true);
    expect(a.asked).toEqual([]);
    expect(rt.calls).toEqual([]);
    expect(existsSync(env.home) ? allFiles(env.home) : []).toEqual([]);
    expect(existsSync(repoPaths(repo).dir)).toBe(false);
    // init writes the host runtime, whose setup asks for no bot token; every other step is planned.
    expect(step(r, 'telegram')).toMatchObject({ status: 'skipped', detail: expect.stringMatching(/setup asks for no bot token/) });
    expect(step(r, 'container').detail).toMatch(/prepare the host runtime/);
    expect(formatSetup(r)).not.toMatch(/BotFather|container|docker|no Telegram/i);
    expect(formatSetup(r)).toMatch(/Communication: auto \(Telegram when a bot token is stored with `minions auth telegram`/);
    expect(formatSetup(r)).toMatch(/^ {2}host runtime planned /m);
    expect(r.pairing).toEqual([]);
    expect(r.steps.slice(1).filter((s) => s.id !== 'telegram').every((s) => s.status === 'planned')).toBe(true);
    expect(formatSetup(r)).toContain('Setup plan');
  });

  it('refuses to run without prompts unless --yes or --dry-run', async () => {
    const repo = makeRepo(env.root);
    await expect(runSetup({ mode: 'independent', path: repo, yes: false, runtime: fakeRuntime().runtime })).rejects.toBeInstanceOf(MinionsError);
  });

  it('a host runtime failure is reported as a failed step with how to retry', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    rt.runtime.start = async () => { throw new MinionsError('PRECONDITION', 'tmux is not installed.'); };
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: rt.runtime });
    expect(step(r, 'container')).toMatchObject({ status: 'failed', detail: 'tmux is not installed.' });
    expect(r.ready).toBe(false);
    expect(r.steps.some((s) => s.id === 'coordinator')).toBe(false);
  });

  it('host runtime: Telegram is skipped, naming `minions auth telegram`, and the steps name the host runtime', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    const a = scripted();
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, io: a.io, runtime: rt.runtime, tokens: { telegram: TG_TOKEN } });
    expect(step(r, 'telegram')).toMatchObject({ status: 'skipped', detail: expect.stringContaining('setup asks for no bot token'), later: expect.stringMatching(/minions auth telegram`.*minions auth telegram --hub`/) });
    expect(formatSetup(r)).toMatch(/^ {2}host runtime done /m);
    expect(formatSetup(r) + a.info.join('\n')).not.toMatch(/container|docker/i);
    expect(await readTelegramToken(r.projectId)).toBeNull();
    expect(r.pairing).toEqual([]);
  });
});

// The onboarding goal's scripted walkthrough (.minions/goals.md "Onboarding in the first screen of the README"):
// `minions setup` on a fresh repository with fakes for the runtime and the publisher service.
// It checks the three promises: each step explains itself in plain words before its prompt, a wrong answer
// says how to fix it without aborting setup, and a rerun skips what is done.
describe('minions setup: scripted onboarding walkthrough', () => {
  const PUB_TOKEN = '555666777:AAHpublisherpublisherpublisher_-555';

  /** Answers prompts in order (each [prefix, answer] once; unmatched prompts take the default) and records one transcript. */
  function walkthroughIO(answers: [string, string][], secrets: string[] = []) {
    const transcript: { kind: 'info' | 'ask'; text: string }[] = [];
    const queue = [...answers];
    return {
      transcript,
      asked: () => transcript.filter((t) => t.kind === 'ask').map((t) => t.text),
      printed: () => transcript.filter((t) => t.kind === 'info').map((t) => t.text).join('\n'),
      io: {
        ask: async (q: string, def: string) => {
          transcript.push({ kind: 'ask', text: q });
          const i = queue.findIndex(([k]) => q.startsWith(k));
          return i >= 0 ? queue.splice(i, 1)[0]![1] : def;
        },
        info: (l: string) => { transcript.push({ kind: 'info', text: l }); },
        secret: async (prompt: string) => { transcript.push({ kind: 'ask', text: `secret:${prompt}` }); return secrets.shift() ?? ''; },
      },
    };
  }

  /** Publisher fake: stores the token for real (file store), fakes the host service (no launchd). */
  function fakePublisher() {
    const calls: string[] = [];
    const service = (action: 'installed' | 'unchanged') => ({ action, kind: null, path: null, started: true, warnings: [] });
    return {
      calls,
      publisher: {
        enable: async (token: string, verify: boolean) => {
          calls.push(`enable:${verify}`);
          const { provisionPublisherToken } = await import('../../src/host/credentials.js');
          return { token: await provisionPublisherToken({ token, verify }), service: service('installed'), owner: null, warnings: [] };
        },
        ensureService: async () => { calls.push('ensureService'); return { ...service('unchanged'), warnings: ['tmux not found'] }; },
      },
    };
  }

  /** The line printed right before a prompt: an explanation in plain words, not another prompt or a section header. */
  function explanationBefore(t: { kind: string; text: string }[], prefix: string): string {
    const i = t.findIndex((x) => x.kind === 'ask' && x.text.startsWith(prefix));
    expect(i, `prompt ${prefix}`).toBeGreaterThan(0);
    const prev = t[i - 1]!;
    expect(prev.kind, `explanation before ${prefix}`).toBe('info');
    expect(prev.text.trim(), `explanation before ${prefix}`).not.toMatch(/^==/);
    return prev.text;
  }

  const firstRun = [['Mode', '1'], ['Publish approved work', 'y'],
    ['Your numeric Telegram user id', '424242'], ['Check the token with Telegram', 'n']] as [string, string][];

  it('happy path on a fresh repo: every step explains itself first, and the final state is a working team', async () => {
    const repo = makeRepo(env.root);
    addOrigin(repo, 'git@example.com:me/demo.git');
    const w = walkthroughIO(firstRun, [PUB_TOKEN]);
    const rt = fakeRuntime();
    const pub = fakePublisher();
    const r = await runSetup({ path: repo, yes: false, io: w.io, visibility: 'private', runtime: rt.runtime, publisher: pub.publisher });

    // Promise 1: each step prints a plain-words explanation before its first prompt.
    expect(explanationBefore(w.transcript, 'Mode')).toMatch(/supervised/);
    expect(explanationBefore(w.transcript, 'Claude authorization')).toMatch(/login/i);
    explanationBefore(w.transcript, 'Apply this plan?');
    expect(explanationBefore(w.transcript, 'Publish approved work')).toMatch(/only after you tap OK in Telegram/);
    expect(explanationBefore(w.transcript, 'secret:Publisher bot token')).toMatch(/\/start/);
    expect(explanationBefore(w.transcript, 'Prepare the host runtime')).toMatch(/run on this Mac as your user.* coordinator is the Claude session you talk to/);

    // The mode comes first; it answers the visibility, channel and integration questions.
    const idx = ['Mode', 'Claude authorization', 'Apply this plan?', 'Publish approved work', 'secret:Publisher bot token', 'Prepare the host runtime']
      .map((q) => w.asked().findIndex((x) => x.startsWith(q)));
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
    expect(w.asked().some((q) => /^(Installation visibility|Communication channel|Set up Telegram|secret:Telegram|Store the Telegram|Integrate approved|Which agent)/.test(q))).toBe(false);

    // Final state: project registered, config written, runtime started once, coordinator up.
    expect(r.steps.map((s) => [s.id, s.status])).toEqual([
      ['init', 'done'], ['telegram', 'skipped'], ['publish', 'done'], ['harness', 'skipped'],
      ['container', 'done'], ['coordinator', 'done'],
    ]);
    expect(Object.keys((await loadRegistry()).projects)).toEqual([r.projectId]);
    const paths = projectPaths(r.projectId);
    expect(existsSync(paths.configJson)).toBe(true);
    // communication.channel stays auto (the default).
    expect(existsSync(paths.configLocalJson)).toBe(false);
    expect(readFileSync(join(paths.pluginDir, 'coordinator.md'), 'utf8')).toBe('merge auto-when-eligible channel auto\n');
    expect(JSON.parse(readFileSync(paths.runtimeConfigJson, 'utf8')).communication.channel).toBe('auto');
    expect((await loadProjectJson(r.projectId)).repoPath).toBe(r.init.plan.repoPath);
    expect(rt.calls).toEqual(['running?', 'start', 'coordinator']);
    expect(pub.calls).toEqual(['enable:false']);
    expect((await (await import('../../src/host/auth.js')).loadDefaults()).telegram?.owner).toBe('424242');
    expect(r.ready).toBe(true);
    const out = formatSetup(r);
    expect(r.pairing).toEqual([]);
    expect(out).toContain('The host runtime uses your existing Claude Code login on this Mac.');
    expect(out).toContain('Attach: ');
    expect(r.attach).toContain('tmux attach');
    // Secrets never appear in anything printed or in a generated file.
    const seen = JSON.stringify(r) + out + w.transcript.map((t) => t.text).join('\n');
    expect(seen).not.toContain(PUB_TOKEN);
    for (const p of [...allFiles(repo), ...allFiles(paths.pluginDir), paths.configJson, paths.runtimeConfigJson]) expect(readFileSync(p, 'utf8'), p).not.toContain(PUB_TOKEN);
  });

  it('without a git remote or a publisher token the host service is installed, not skipped; the step keeps its id', async () => {
    const repo = makeRepo(env.root);
    const pub = fakePublisher();
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: fakeRuntime().runtime, publisher: pub.publisher });
    expect(pub.calls).toEqual(['ensureService']);
    expect(step(r, 'publish')).toMatchObject({ status: 'kept', detail: expect.stringMatching(/^service unchanged; no git remote \(origin\): publishing is unavailable/) });
    expect(formatSetup(r)).toContain('warning: tmux not found'); // a service file kept because of a bad PATH
    // The --json id stays `publish`; the summary names it the host service.
    expect(formatSetup(r)).toMatch(/^ {2}host service kept {5}service unchanged; no git remote/m);
    expect(formatSetup(r)).not.toMatch(/^ {2}publish /m);
  });

  it('with a remote, declining publishing leaves nothing behind and still installs the host service; a failed install says how to fix it', async () => {
    const repo = makeRepo(env.root);
    addOrigin(repo, 'git@example.com:me/demo.git');
    const pub = fakePublisher();
    const w = walkthroughIO([['Mode', '1'], ['Publish approved work', 'n']]);
    const r = await runSetup({ path: repo, yes: false, io: w.io, visibility: 'private', runtime: fakeRuntime().runtime, publisher: pub.publisher });
    expect(pub.calls).toEqual(['ensureService']);
    expect(step(r, 'publish')).toMatchObject({ status: 'kept', detail: expect.stringMatching(/^service unchanged; publishing not set up; push by hand/) });
    const paths = projectPaths(r.projectId);
    expect(w.asked().some((q) => q.startsWith('secret:'))).toBe(false);
    expect([join(paths.dir, 'credentials.json'), paths.configLocalJson, repoPaths(repo).dir].filter((p) => existsSync(p))).toEqual([]);
    expect(allFiles(paths.secretsDir)).toEqual([]);

    const broken = { ...pub.publisher, ensureService: async () => { throw new MinionsError('PRECONDITION', 'launchctl bootstrap failed'); } };
    const again = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: fakeRuntime().runtime, publisher: broken });
    expect(step(again, 'publish')).toMatchObject({ status: 'failed', detail: expect.stringContaining('the host service could not be installed: launchctl bootstrap failed'),
      later: expect.stringContaining('settings requests serve') });
    expect(step(again, 'coordinator').status).not.toBe('failed');
  });

  it('a wrong publisher token says how to fix it, is not echoed, and the rest of setup still runs', async () => {
    const repo = makeRepo(env.root);
    addOrigin(repo, 'git@example.com:me/demo.git');
    const w = walkthroughIO(firstRun, ['not-a-token']);
    const r = await runSetup({ path: repo, yes: false, io: w.io, visibility: 'private', runtime: fakeRuntime().runtime, publisher: fakePublisher().publisher });
    expect(step(r, 'publish')).toMatchObject({ status: 'failed', detail: expect.stringMatching(/BotFather.*nothing is pushed/), later: expect.stringContaining('minions auth publisher') });
    expect(JSON.stringify(r) + w.printed()).not.toContain('not-a-token');
    expect(r.ready).toBe(true);
  });

  it('a rerun on the same repo skips every step already done and says so', async () => {
    const repo = makeRepo(env.root);
    addOrigin(repo, 'git@example.com:me/demo.git');
    const rt = fakeRuntime();
    const pub = fakePublisher();
    const first = await runSetup({ path: repo, yes: false, io: walkthroughIO(firstRun, [PUB_TOKEN]).io, visibility: 'private', runtime: rt.runtime, publisher: pub.publisher });
    rt.calls.length = 0; pub.calls.length = 0;

    const w = walkthroughIO([]);
    const r = await runSetup({ path: repo, yes: false, io: w.io, runtime: rt.runtime, publisher: pub.publisher });
    expect(r.projectId).toBe(first.projectId);
    expect(w.printed()).toContain(`minions is already set up for this repository (project ${r.projectId}).`);
    expect(formatSetup(r)).toContain('(rerun: existing installation detected)');
    expect(r.steps.filter((s) => s.id !== 'harness').map((s) => [s.id, s.status])).toEqual([
      ['init', 'kept'], ['telegram', 'skipped'], ['publish', 'kept'], ['container', 'kept'], ['coordinator', 'kept'],
    ]);
    expect(step(r, 'container').detail).toBe('already running; reused');
    expect(w.asked().some((q) => q.startsWith('Project configuration: keep it or change it?'))).toBe(true);
    expect(Object.keys((await loadRegistry()).projects)).toEqual([first.projectId]);
    // Nothing done is asked again: no mode, plan, token, owner id or publishing question.
    expect(w.asked().filter((q) => /^(Mode|Apply this plan|secret:|Set up Telegram|Publish approved work|Your numeric Telegram)/.test(q))).toEqual([]);
    expect(pub.calls).toEqual(['ensureService']);
  });
});
