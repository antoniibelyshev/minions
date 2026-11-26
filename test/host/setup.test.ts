import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
// The host service is installed by every setup run (with or without a remote): never a real launchd / systemd unit here.
vi.mock('../../src/host/publisher-service.js', async (orig) => ({ ...(await orig<typeof import('../../src/host/publisher-service.js')>()), installPublisherService: async () => ({ action: 'installed', kind: null, path: null, started: true, warnings: [] }) }));

vi.mock('../../src/plugin/generate.js', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join: j } = await import('node:path');
  return {
    generatePlugin: async (cfg: { delivery: { merge: string }; communication: { channel: string } }, outDir: string) => {
      await mkdir(j(outDir, '.claude-plugin'), { recursive: true });
      await writeFile(j(outDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'minions' }) + '\n');
      await writeFile(j(outDir, 'coordinator.md'), `merge ${cfg.delivery.merge} channel ${cfg.communication.channel}\n`);
      return [];
    },
  };
});

const { runSetup, formatSetup, shellQuote } = await import('../../src/host/setup.js');
const { loadCredentialRefs, readTelegramToken } = await import('../../src/host/credentials.js');
const { loadEffectiveConfig, loadProjectJson } = await import('../../src/host/project.js');
const { loadRegistry } = await import('../../src/host/registry.js');
const { projectPaths, repoPaths } = await import('../../src/core/paths.js');
const { MinionsError } = await import('../../src/core/errors.js');
const { dockerDown, dockerUp, makeRepo, withHome } = await import('./fixtures.js');
const { addOrigin } = await import('./fs-git.js');
type SetupRuntime = import('../../src/host/setup.js').SetupRuntime;
type SetupResult = import('../../src/host/setup.js').SetupResult;

const TG_TOKEN = '123456789:AAHfakefakefakefakefakefakefake_-0123';

let env: ReturnType<typeof withHome>;
let prevStore: string | undefined;
beforeEach(() => { env = withHome(); prevStore = process.env.MINIONS_CREDENTIAL_STORE; process.env.MINIONS_CREDENTIAL_STORE = 'file'; });
afterEach(() => {
  if (prevStore === undefined) delete process.env.MINIONS_CREDENTIAL_STORE; else process.env.MINIONS_CREDENTIAL_STORE = prevStore;
  env.cleanup();
});

/** Scripted prompts: answers are matched by question prefix; unmatched questions take the default. */
function scripted(answers: Record<string, string> = {}, secrets: string[] = []) {
  const asked: string[] = [];
  const info: string[] = [];
  return {
    asked, info,
    io: {
      ask: async (q: string, def: string) => {
        asked.push(q);
        const key = Object.keys(answers).find((k) => q.startsWith(k));
        return key ? answers[key]! : def;
      },
      info: (l: string) => { info.push(l); },
      secret: async (prompt: string) => { asked.push(`secret:${prompt}`); return secrets.shift() ?? ''; },
    },
  };
}

/** Fake container runtime: records calls, keeps state across reruns. */
function fakeRuntime(state = { running: false, imported: false, coordinator: false }) {
  const calls: string[] = [];
  const runtime: SetupRuntime = {
    containerRunning: async () => { calls.push('running?'); return state.running; },
    start: async () => { calls.push('start'); state.running = true; },
    repoPresent: async () => { calls.push('repo?'); return state.imported; },
    importRepo: async () => {
      calls.push('import'); state.imported = true;
      return { bundle: '/tmp/b', commit: 'a'.repeat(40), baseBranch: 'main', warnings: [], container: {} };
    },
    launchCoordinator: async () => {
      calls.push('coordinator');
      const was = state.coordinator; state.coordinator = true;
      return was ? { action: 'none', reason: 'already running' } : { action: 'started', reason: 'not running' };
    },
    attachCommand: (id) => `docker compose -p minions-${id.slice(0, 8)} exec app minions coordinator`,
  };
  return { runtime, calls, state };
}

const step = (r: SetupResult, id: string) => r.steps.find((s) => s.id === id)!;

function allFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

describe('minions setup', () => {
  it('runs the whole flow end to end: mode, Telegram, container, import, coordinator', async () => {
    const repo = makeRepo(env.root);
    const a = scripted({ 'Mode': '1', 'Set up Telegram': 'y' }, [TG_TOKEN]);
    const rt = fakeRuntime();
    const r = await runSetup({ path: repo, yes: false, io: a.io, visibility: 'private', runtime: rt.runtime, dockerProbe: dockerUp });

    // Order of the questions: the mode first, then what defaults.json does not answer, then the integrations and the container.
    const order = ['Mode', 'Claude authorization', 'Apply this plan?',
      'Set up Telegram', 'secret:Telegram bot token', 'Check the token with Telegram', 'Build and start the container'];
    const idx = order.map((q) => a.asked.findIndex((x) => x.startsWith(q)));
    expect(idx.every((i) => i >= 0), JSON.stringify(a.asked)).toBe(true);
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
    // The mode answers the rest: no visibility, channel or local integration question.
    expect(a.asked.some((q) => /^(Installation visibility|Communication channel|Store the Telegram|Integrate approved)/.test(q))).toBe(false);

    expect(r.steps.map((s) => [s.id, s.status])).toEqual([
      ['init', 'done'],
      ['telegram', 'done'], ['publish', 'done'], ['harness', 'skipped'], ['container', 'done'], ['import', 'done'], ['coordinator', 'done'],
    ]);
    expect(rt.calls).toEqual(['running?', 'start', 'repo?', 'import', 'coordinator']);
    expect(r.ready).toBe(true);
    expect(await readTelegramToken(r.projectId)).toBe(TG_TOKEN);

    // Choices land in the host-only local layer and in the regenerated plugin/runtime config.
    const paths = projectPaths(r.projectId);
    // communication.channel stays auto (the default): a stored bot token is what turns Telegram on.
    expect(existsSync(paths.configLocalJson)).toBe(false);
    const eff = (await loadEffectiveConfig(await loadProjectJson(r.projectId))).config;
    expect(eff.delivery.merge).toBe('auto-when-eligible');
    expect(eff.communication.channel).toBe('auto');
    expect(readFileSync(join(paths.pluginDir, 'coordinator.md'), 'utf8')).toBe('merge auto-when-eligible channel auto\n');
    expect(JSON.parse(readFileSync(paths.runtimeConfigJson, 'utf8')).communication.channel).toBe('auto');

    // Attach and pairing instructions.
    const out = formatSetup(r);
    expect(r.attach).toContain('exec app minions coordinator');
    expect(out).toContain('minions telegram access pair <code>');
    expect(out).toContain('minions telegram access policy allowlist');
    expect(out).toContain('/login');

    // Secrets never appear in the result, its rendering, prompts, notes, or generated files.
    const visible = JSON.stringify(r) + out + a.asked.join('\n') + a.info.join('\n');
    expect(visible).not.toContain(TG_TOKEN);
    for (const p of [...allFiles(repo), ...allFiles(paths.pluginDir), paths.configJson, paths.runtimeConfigJson, paths.composeYaml].filter((p) => existsSync(p))) {
      expect(readFileSync(p, 'utf8'), p).not.toContain(TG_TOKEN);
    }
  });
  it('asks each optional integration with default no; declining skips cleanly with a note on enabling later', async () => {
    const repo = makeRepo(env.root);
    const a = scripted({ 'Installation visibility': 'private' });
    const rt = fakeRuntime();
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, io: a.io, runtime: rt.runtime, dockerProbe: dockerUp });
    expect(a.asked.find((x) => x.startsWith('Set up Telegram'))).toBeDefined();
    expect(a.asked.some((x) => x.startsWith('secret:'))).toBe(false);
    expect(step(r, 'telegram').status).toBe('skipped');
    expect(step(r, 'telegram').later).toMatch(/minions setup/);
    expect(r.localConfig.changed).toEqual([]);
    expect(existsSync(projectPaths(r.projectId).configLocalJson)).toBe(false);
    const rp = shellQuote(r.init.plan.repoPath); // quoted when the temp path has a space (host TMPDIR)
    expect(formatSetup(r)).toContain(`later: Run \`minions setup ${rp}\` again (or \`cd ${rp} && minions auth telegram\`)`);
    // Core steps default to yes.
    expect(rt.calls).toContain('start');
    expect(step(r, 'coordinator').status).toBe('done');
  });
  it('every printed command names the repository (shell-quoted), so it works from any directory', async () => {
    const repo = makeRepo(env.root, "my repo's dir");
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: fakeRuntime().runtime, dockerProbe: dockerUp });
    const q = `'${r.init.plan.repoPath.replace(/'/g, `'\\''`)}'`;
    expect(r.init.plan.repoPath).toContain("my repo's dir");
    expect(r.ready).toBe(true);
    expect(r.nextSteps[0]).toContain(`\`cd ${q} && minions start\``);
    expect(r.nextSteps.at(-1)).toContain(`\`cd ${q} && minions doctor\``);
    expect(r.nextSteps.at(-1)).toContain(`\`minions setup ${q}\``);
    const out = formatSetup(r);
    expect(out).toContain(`Attach: cd ${q} && minions start   (or: `);
    // Every \`minions ...\` instruction is either \`minions setup <path>\` or prefixed with \`cd <path> &&\`.
    for (const m of out.matchAll(/\`([^\`]*minions [^\`]*)\`/g)) {
      expect(m[1]!.startsWith(`cd ${q} && `) || m[1] === `minions setup ${q}`, m[1]).toBe(true);
    }
    expect(step(r, 'telegram').later).toContain(`\`cd ${q} && minions auth telegram\``);
  });

  it('declining the container step says how to start later from any directory', async () => {
    const repo = makeRepo(env.root);
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, io: scripted({ 'Installation visibility': 'private', 'Build and start the container': 'n' }).io, runtime: fakeRuntime().runtime, dockerProbe: dockerUp });
    const rp = shellQuote(r.init.plan.repoPath); // quoted when the temp path has a space (host TMPDIR)
    expect(step(r, 'container').later).toBe(`Run \`minions setup ${rp}\` again or \`cd ${rp} && minions start\` to start the container and attach the coordinator.`);
    expect(r.nextSteps[0]).toBe(`Run \`cd ${rp} && minions start\` to start the container and attach the coordinator.`);
  });

  it('declining the container step leaves Docker untouched and says how to start later', async () => {
    const repo = makeRepo(env.root);
    const a = scripted({ 'Installation visibility': 'private', 'Build and start the container': 'n' });
    const rt = fakeRuntime();
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, io: a.io, runtime: rt.runtime, dockerProbe: dockerUp });
    expect(rt.calls).toEqual([]);
    expect(step(r, 'container')).toMatchObject({ status: 'skipped', later: expect.stringContaining('minions start') });
    expect(r.attach).toBeNull();
  });

  it('rerun is idempotent: detects config, credentials and container and offers keep/change without duplicating state', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    const first = await runSetup({ mode: 'independent', 
      path: repo, yes: false, runtime: rt.runtime, dockerProbe: dockerUp,
      io: scripted({ 'Installation visibility': 'private', 'Set up Telegram': 'y' }, [TG_TOKEN]).io,
    });
    const paths = projectPaths(first.projectId);
    const snapshot = () => [paths.manifestJson, paths.configLocalJson, paths.configJson, join(paths.dir, 'credentials.json')]
      .map((p) => (existsSync(p) ? readFileSync(p, 'utf8') : null));
    const before = snapshot();
    const refsBefore = await loadCredentialRefs(first.projectId);

    const a = scripted();
    rt.calls.length = 0;
    const again = await runSetup({ mode: 'independent', path: repo, yes: false, io: a.io, runtime: rt.runtime, dockerProbe: dockerUp });
    expect(again.projectId).toBe(first.projectId);
    expect(again.rerun).toBe(true);
    expect(a.asked.find((q) => q.startsWith('Project configuration: keep it or change it?'))).toBeDefined();
    expect(a.asked.find((q) => q.startsWith('Telegram is set up'))).toContain('keep/change/disable');
    expect(a.asked.some((q) => q.startsWith('secret:') || q.startsWith('Starting profile') || q.startsWith('Apply this plan?'))).toBe(false);
    expect(again.steps.filter((s) => ['init', 'telegram', 'container', 'import', 'coordinator'].includes(s.id)).map((s) => s.status))
      .toEqual(['kept', 'kept', 'kept', 'kept', 'kept']);
    expect(again.init.applied!.written).toEqual([]);
    expect(again.localConfig.changed).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(await loadCredentialRefs(first.projectId)).toEqual(refsBefore);
    expect(Object.keys((await loadRegistry()).projects)).toEqual([first.projectId]);
    expect(rt.calls).not.toContain('import');
  });
  it('every printed command in the kept and import branches also names the repository', async () => {
    const repo = makeRepo(env.root, "my repo's dir");
    const rt = fakeRuntime();
    const first = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: rt.runtime, dockerProbe: dockerUp, tokens: { telegram: TG_TOKEN }, visibility: 'private' });
    const q = `'${first.init.plan.repoPath.replace(/'/g, `'\\''`)}'`;
    const inRepo = (c: string) => `\`cd ${q} && ${c}\``;
    // kept import + telegram disabled (token kept)
    const kept = await runSetup({ mode: 'independent', path: repo, yes: false, runtime: rt.runtime, dockerProbe: dockerUp,
      io: scripted({ 'Telegram is set up': 'disable' }).io });
    expect(step(kept, 'import').detail).toContain(inRepo('minions import'));
    expect(step(kept, 'telegram').detail).toContain(inRepo('minions auth telegram --remove'));
    for (const m of formatSetup(kept).matchAll(/\`([^\`]*minions [^\`]*)\`/g)) {
      expect(m[1]!.startsWith(`cd ${q} && `) || m[1] === `minions setup ${q}`, m[1]).toBe(true);
    }
  });
  it('every printed command in the dry-run branch also names the repository', async () => {
    const rt = fakeRuntime();
    const repo3 = makeRepo(env.root, "my repo's dir 3");
    const d = await runSetup({ mode: 'independent', path: repo3, yes: false, dryRun: true, io: scripted().io, runtime: rt.runtime, dockerProbe: dockerUp });
    const q3 = `'${d.init.plan.repoPath.replace(/'/g, `'\\''`)}'`;
    const planned = formatSetup(d); // the init plan above the setup plan is shared with `minions init`
    for (const m of planned.slice(planned.indexOf('Setup plan')).matchAll(/\`([^\`]*minions [^\`]*)\`/g)) {
      // init writes the host runtime: its coordinator step names the bare attach command (setup rewrite: F-2).
      expect(m[1]!.startsWith(`cd ${q3} && `) || m[1] === `minions setup ${q3}` || m[1] === 'minions start', m[1]).toBe(true);
    }
  });
  it('rerun with "change" asks the mode again and rebuilds the configuration from it; the runtime and the token stay', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    const first = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: rt.runtime, dockerProbe: dockerUp, tokens: { telegram: TG_TOKEN }, visibility: 'private' });
    expect(step(first, 'telegram').status).toBe('done');
    const a = scripted({
      'Project configuration: keep it or change it?': 'change',
      'Mode': 'supervised',
    });
    const r = await runSetup({ path: repo, yes: false, io: a.io, runtime: rt.runtime, dockerProbe: dockerUp });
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
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: rt.runtime, dockerProbe: dockerUp });
    expect(r.steps.map((s) => [s.id, s.status])).toEqual([
      ['init', 'done'],
      ['telegram', 'skipped'], ['publish', 'done'], ['harness', 'skipped'], ['container', 'done'], ['import', 'done'], ['coordinator', 'done'],
    ]);
    expect((await loadEffectiveConfig(await loadProjectJson(r.projectId))).config.delivery.merge).toBe('auto-when-eligible');
  });
  it('an invalid token is reported as failed, nothing is stored, and the rest of setup continues', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    const a = scripted({ 'Installation visibility': 'private', 'Set up Telegram': 'y' }, ['not-a-token']);
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, io: a.io, runtime: rt.runtime, dockerProbe: dockerUp });
    expect(step(r, 'telegram')).toMatchObject({ status: 'failed', later: expect.stringContaining('minions auth telegram') });
    expect(JSON.stringify(step(r, 'telegram'))).not.toContain('not-a-token');
    expect((await loadCredentialRefs(r.projectId)).telegram).toBeUndefined();
    expect(existsSync(projectPaths(r.projectId).configLocalJson)).toBe(false);
    expect(step(r, 'coordinator').status).toBe('done');
  });

  it('--dry-run writes nothing, prompts for nothing, and does not touch the container', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    const a = scripted();
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, dryRun: true, io: a.io, runtime: rt.runtime, dockerProbe: dockerUp });
    expect(r.dryRun).toBe(true);
    expect(a.asked).toEqual([]);
    expect(rt.calls).toEqual([]);
    expect(existsSync(env.home) ? allFiles(env.home) : []).toEqual([]);
    expect(existsSync(repoPaths(repo).dir)).toBe(false);
    // init writes the host runtime, which has no Telegram step; every other step is planned.
    expect(step(r, 'telegram').status).toBe('skipped');
    expect(r.steps.slice(1).filter((s) => s.id !== 'telegram').every((s) => s.status === 'planned')).toBe(true);
    expect(formatSetup(r)).toContain('Setup plan');
  });

  it('--dry-run --runtime host plans the host launch: no Telegram question, container or pairing', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    const r = await runSetup({ mode: 'independent', path: repo, yes: false, dryRun: true, io: scripted().io, runtime: rt.runtime, dockerProbe: dockerDown });
    expect(rt.calls).toEqual([]);
    expect(step(r, 'telegram')).toMatchObject({ status: 'skipped', detail: expect.stringMatching(/host runtime has no Telegram/) });
    expect(step(r, 'container').detail).toMatch(/prepare the host runtime/);
    const plan = r.steps.map((s) => `${s.id} ${s.detail}`).join('\n');
    expect(plan).not.toMatch(/Set up Telegram|build the image|start the container|BotFather|pair/);
    expect(formatSetup(r)).not.toMatch(/BotFather|inside the container|minions auth telegram/);
    expect(r.pairing).toEqual([]);
  });

  it('refuses to run without prompts unless --yes or --dry-run', async () => {
    const repo = makeRepo(env.root);
    await expect(runSetup({ mode: 'independent', path: repo, yes: false, runtime: fakeRuntime().runtime, dockerProbe: dockerUp })).rejects.toBeInstanceOf(MinionsError);
  });

  it('a container failure is reported as a failed step with how to retry', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    rt.runtime.start = async () => { throw new MinionsError('DOCKER_UNAVAILABLE', 'Docker daemon is not reachable.'); };
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: rt.runtime, dockerProbe: dockerUp });
    expect(step(r, 'container')).toMatchObject({ status: 'failed', detail: 'Docker daemon is not reachable.' });
    expect(r.ready).toBe(false);
    expect(r.steps.some((s) => s.id === 'coordinator')).toBe(false);
  });

  it('host runtime: Telegram is skipped (no plugins there) and the steps name the host runtime', async () => {
    const repo = makeRepo(env.root);
    const rt = fakeRuntime();
    rt.runtime.kind = async () => 'host';
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: rt.runtime, dockerProbe: dockerUp, tokens: { telegram: TG_TOKEN } });
    expect(step(r, 'telegram')).toMatchObject({ status: 'skipped', detail: expect.stringContaining('host runtime has no Telegram') });
    expect(await readTelegramToken(r.projectId)).toBeNull();
    expect(r.pairing).toEqual([]);
  });
});

// The onboarding goal's scripted walkthrough (.minions/goals.md "Onboarding in the first screen of the README"):
// `minions setup` on a fresh repository with fakes for Docker, the runtime, Telegram and the publisher service.
// It checks the three promises: each step explains itself in plain words before its prompt, a wrong answer
// says how to fix it and is retried or skipped without aborting setup, and a rerun skips what is done.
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
        ensureService: async () => { calls.push('ensureService'); return service('unchanged'); },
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

  const firstRun = [['Mode', '1'], ['Set up Telegram', 'y'], ['Check the token with Telegram', 'n'], ['Publish approved work', 'y'],
    ['Your numeric Telegram user id', '424242'], ['Check the token with Telegram', 'n']] as [string, string][];

  it('happy path on a fresh repo: every step explains itself first, and the final state is a working team', async () => {
    const repo = makeRepo(env.root);
    addOrigin(repo, 'git@example.com:me/demo.git');
    const w = walkthroughIO(firstRun, [TG_TOKEN, PUB_TOKEN]);
    const rt = fakeRuntime();
    const pub = fakePublisher();
    const r = await runSetup({ path: repo, yes: false, io: w.io, visibility: 'private', runtime: rt.runtime, publisher: pub.publisher, dockerProbe: dockerUp });

    // Promise 1: each step prints a plain-words explanation before its first prompt.
    expect(explanationBefore(w.transcript, 'Mode')).toMatch(/supervised/);
    expect(explanationBefore(w.transcript, 'Claude authorization')).toMatch(/login/i);
    explanationBefore(w.transcript, 'Apply this plan?');
    expect(explanationBefore(w.transcript, 'Set up Telegram')).toMatch(/Telegram bot of your own; without it you use the terminal/);
    expect(explanationBefore(w.transcript, 'secret:Telegram bot token')).toMatch(/token/);
    expect(w.printed()).toMatch(/Create a bot: open .*\/newbot/);
    expect(explanationBefore(w.transcript, 'Publish approved work')).toMatch(/only after you tap OK in Telegram/);
    expect(explanationBefore(w.transcript, 'secret:Publisher bot token')).toMatch(/\/start/);
    explanationBefore(w.transcript, 'Which agent should do the work?');
    expect(explanationBefore(w.transcript, 'Build and start the container')).toMatch(/Docker container .* coordinator is the Claude session you talk to/);

    // Final state: project registered, config written, runtime started once, repository imported, coordinator up.
    expect(r.steps.map((s) => [s.id, s.status])).toEqual([
      ['init', 'done'], ['telegram', 'done'], ['publish', 'done'], ['harness', 'skipped'],
      ['container', 'done'], ['import', 'done'], ['coordinator', 'done'],
    ]);
    expect(Object.keys((await loadRegistry()).projects)).toEqual([r.projectId]);
    const paths = projectPaths(r.projectId);
    expect(existsSync(paths.configJson)).toBe(true);
    expect((await loadProjectJson(r.projectId)).repoPath).toBe(r.init.plan.repoPath);
    expect(rt.calls).toEqual(['running?', 'start', 'repo?', 'import', 'coordinator']);
    expect(await readTelegramToken(r.projectId)).toBe(TG_TOKEN);
    expect(pub.calls).toEqual(['enable:false']);
    expect((await (await import('../../src/host/auth.js')).loadDefaults()).telegram?.owner).toBe('424242');
    expect(r.ready).toBe(true);
    // Pairing instructions are shown.
    const out = formatSetup(r);
    expect(r.pairing.length).toBeGreaterThan(0);
    expect(out).toContain('minions telegram access pair <code>');
    expect(out).toContain('Attach: ');
    // Secrets never appear in anything printed.
    const seen = JSON.stringify(r) + out + w.transcript.map((t) => t.text).join('\n');
    expect(seen).not.toContain(TG_TOKEN);
    expect(seen).not.toContain(PUB_TOKEN);
  });

  it('without a git remote or a publisher token the host service is installed, not skipped; the step keeps its id', async () => {
    const repo = makeRepo(env.root);
    const pub = fakePublisher();
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: fakeRuntime().runtime, publisher: pub.publisher, dockerProbe: dockerUp });
    expect(pub.calls).toEqual(['ensureService']);
    expect(step(r, 'publish')).toMatchObject({ status: 'kept', detail: expect.stringMatching(/^service unchanged; no git remote \(origin\): publishing is unavailable/) });
    // The --json id stays `publish`; the summary names it the host service.
    expect(formatSetup(r)).toMatch(/^ {2}host service kept {5}service unchanged; no git remote/m);
    expect(formatSetup(r)).not.toMatch(/^ {2}publish /m);
  });

  it('with a remote, declining publishing still installs the host service; a failed install says how to fix it', async () => {
    const repo = makeRepo(env.root);
    addOrigin(repo, 'git@example.com:me/demo.git');
    const pub = fakePublisher();
    const w = walkthroughIO([['Mode', '1'], ['Set up Telegram', 'n'], ['Publish approved work', 'n']]);
    const r = await runSetup({ path: repo, yes: false, io: w.io, visibility: 'private', runtime: fakeRuntime().runtime, publisher: pub.publisher, dockerProbe: dockerUp });
    expect(pub.calls).toEqual(['ensureService']);
    expect(step(r, 'publish')).toMatchObject({ status: 'kept', detail: expect.stringMatching(/^service unchanged; publishing not set up; push by hand/) });

    const broken = { ...pub.publisher, ensureService: async () => { throw new MinionsError('PRECONDITION', 'launchctl bootstrap failed'); } };
    const again = await runSetup({ mode: 'independent', path: repo, yes: true, runtime: fakeRuntime().runtime, publisher: broken, dockerProbe: dockerUp });
    expect(step(again, 'publish')).toMatchObject({ status: 'failed', detail: expect.stringContaining('the host service could not be installed: launchctl bootstrap failed'),
      later: expect.stringContaining('settings requests serve') });
    expect(step(again, 'coordinator').status).not.toBe('failed');
  });

  it('a wrong Telegram token says how to fix it and is asked again; the good one is stored and setup finishes', async () => {
    const repo = makeRepo(env.root);
    const w = walkthroughIO(firstRun, ['not-a-token', TG_TOKEN]);
    const rt = fakeRuntime();
    const r = await runSetup({ path: repo, yes: false, io: w.io, visibility: 'private', runtime: rt.runtime, dockerProbe: dockerUp });
    expect(w.asked().filter((q) => q.startsWith('secret:Telegram bot token'))).toHaveLength(2);
    const hint = explanationBefore(w.transcript.slice(w.transcript.findIndex((t) => t.text.startsWith('secret:')) + 1), 'secret:Telegram bot token');
    expect(hint).toMatch(/does not look like a Telegram bot token.*Create a bot with \/newbot.*Try again \(2 attempt\(s\) left\)/);
    expect(hint).not.toContain('not-a-token');
    expect(step(r, 'telegram').status).toBe('done');
    expect(await readTelegramToken(r.projectId)).toBe(TG_TOKEN);
    expect(step(r, 'coordinator').status).toBe('done');
  });

  it('after three wrong tokens the step is skipped as failed with the fix, and the rest of setup still runs', async () => {
    const repo = makeRepo(env.root);
    const w = walkthroughIO(firstRun, ['bad-1', 'bad-2', 'bad-3']);
    const rt = fakeRuntime();
    const r = await runSetup({ path: repo, yes: false, io: w.io, visibility: 'private', runtime: rt.runtime, dockerProbe: dockerUp });
    expect(w.asked().filter((q) => q.startsWith('secret:Telegram bot token'))).toHaveLength(3);
    expect(step(r, 'telegram')).toMatchObject({ status: 'failed', detail: expect.stringContaining('Create a bot with /newbot') });
    expect(formatSetup(r)).toMatch(/later: Run `minions setup .*` again/);
    expect(JSON.stringify(r) + w.printed()).not.toMatch(/bad-\d/);
    expect(rt.calls).toEqual(['running?', 'start', 'repo?', 'import', 'coordinator']);
    expect(r.ready).toBe(true);
  });

  it('a piped wrong token is not retried (no terminal to ask again): failed with the fix, setup continues', async () => {
    const repo = makeRepo(env.root);
    const r = await runSetup({ mode: 'independent', path: repo, yes: true, tokens: { telegram: 'not-a-token' }, runtime: fakeRuntime().runtime, dockerProbe: dockerUp });
    expect(step(r, 'telegram')).toMatchObject({ status: 'failed', detail: expect.stringContaining('Create a bot with /newbot') });
    expect(step(r, 'coordinator').status).toBe('done');
  });

  it('a rerun on the same repo skips every step already done and says so', async () => {
    const repo = makeRepo(env.root);
    addOrigin(repo, 'git@example.com:me/demo.git');
    const rt = fakeRuntime();
    const pub = fakePublisher();
    const first = await runSetup({ path: repo, yes: false, io: walkthroughIO(firstRun, [TG_TOKEN, PUB_TOKEN]).io, visibility: 'private', runtime: rt.runtime, publisher: pub.publisher, dockerProbe: dockerUp });
    rt.calls.length = 0; pub.calls.length = 0;

    const w = walkthroughIO([]);
    const r = await runSetup({ path: repo, yes: false, io: w.io, runtime: rt.runtime, publisher: pub.publisher, dockerProbe: dockerUp });
    expect(r.projectId).toBe(first.projectId);
    expect(w.printed()).toContain(`minions is already set up for this repository (project ${r.projectId}).`);
    expect(formatSetup(r)).toContain('(rerun: existing installation detected)');
    expect(r.steps.filter((s) => s.id !== 'harness').map((s) => [s.id, s.status])).toEqual([
      ['init', 'kept'], ['telegram', 'kept'], ['publish', 'kept'], ['container', 'kept'], ['import', 'kept'], ['coordinator', 'kept'],
    ]);
    expect(step(r, 'container').detail).toBe('already running; reused');
    expect(step(r, 'import').detail).toMatch(/^repository already imported/);
    // Nothing done is asked again: no mode, plan, token, owner id or publishing question; no second import.
    expect(w.asked().filter((q) => /^(Mode|Apply this plan|secret:|Set up Telegram|Publish approved work|Your numeric Telegram)/.test(q))).toEqual([]);
    expect(rt.calls).not.toContain('import');
    expect(pub.calls).toEqual(['ensureService']);
  });
});
