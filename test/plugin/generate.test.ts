import { describe, expect, it } from 'vitest';
import { LIVE_CLAUDE_RUN_GUIDANCE, renderPolicySummary, renderTemplate } from '../../src/plugin/generate.js';
import { DRAIN_HOOK_COMMAND } from '../../src/runtime/drain.js';
import { hangGuarded } from '../../src/runtime/hook-guard.js';
import { PRE_BASH_HOOK_COMMAND, PRE_SSH_HOOK_COMMAND, PRE_FILE_READ_HOOK_COMMAND, PRE_FILE_WRITE_HOOK_COMMAND } from '../../src/runtime/hooks.js';
import type { MinionsConfig } from '../../src/config/schema.js';
import { defaults, FAKE_MINIONS, runHookCommand } from '../helpers.js';
import { pluginRenderer } from './render.js';

const renderer = pluginRenderer();
/** Plugin output per distinct config, generated once per file (task-104.3): nothing here writes into it; `fresh` generates anew. */
const generated = new Map<string, ReturnType<typeof renderer.gen>>();
function gen(cfg: MinionsConfig = defaults(), o: { fresh?: boolean } = {}) {
  const key = JSON.stringify(cfg);
  const hit = o.fresh ? undefined : generated.get(key);
  if (hit) return hit;
  const p = renderer.gen(cfg);
  if (!o.fresh) generated.set(key, p);
  return p;
}

function frontmatter(md: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(md);
  if (!m) throw new Error('no frontmatter');
  return Object.fromEntries(m[1]!.split('\n').map((l) => {
    const i = l.indexOf(':');
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  }));
}
const toolList = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const EXPECTED = [
  '.claude-plugin/plugin.json',
  'agents/engineer-deep.md', 'agents/engineer.md', 'agents/reviewer.md', 'agents/tester.md',
  'coordinator.md',
  'hooks/hooks.json',
  'skills/grill-me/SKILL.md', 'skills/intake/SKILL.md', 'skills/maintain-context/SKILL.md', 'skills/orchestrate/SKILL.md',
  'skills/recover/SKILL.md',
  'skills/status/SKILL.md', 'skills/task/SKILL.md',
];
/** Generated worker definitions and the lease role each runs under. */
const WORKER_AGENTS = [['engineer', 'engineer'], ['engineer-deep', 'engineer'], ['tester', 'tester'], ['reviewer', 'reviewer']] as const;
const AGENT_FIELDS = new Set(['name', 'description', 'tools', 'disallowedTools', 'model', 'maxTurns', 'effort', 'skills', 'color']);

describe('generatePlugin', () => {
  it('writes the expected files with absolute paths, sorted, with sha256', async () => {
    const { files, rel, out } = await gen();
    expect([...rel].sort()).toEqual(EXPECTED);
    expect(files.map((f) => f.path)).toEqual([...files.map((f) => f.path)].sort());
    for (const f of files) {
      expect(f.path.startsWith(out)).toBe(true);
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(rel.some((r) => r.includes('_partials'))).toBe(false);
  });

  it('passes --expected-version in every `minions backlog update` it tells the coordinator to run, and never syncs unreviewed commits for a self-update', async () => {
    const { rel, read } = await gen();
    let seen = 0;
    for (const r of rel) {
      expect(await read(r), r).not.toMatch(/--from-container|--sync\b|add upgrade.*minions pull/);
      for (const m of (await read(r)).matchAll(/minions backlog update [^`]*/g)) {
        seen++;
        expect(m[0], r).toContain('--expected-version <v>');
      }
    }
    expect(seen).toBeGreaterThanOrEqual(3);
  });

  it('agent frontmatter uses only allowed fields; workers lack Agent; reviewer is read-only', async () => {
    const cfg = defaults();
    const { read } = await gen(cfg);
    for (const [agent, role] of WORKER_AGENTS) {
      const fm = frontmatter(await read(`agents/${agent}.md`));
      for (const k of Object.keys(fm)) expect(AGENT_FIELDS.has(k), `${agent}: ${k}`).toBe(true);
      expect(fm.name).toBe(agent);
      expect(fm.description).toBeTruthy();
      expect(fm.model).toBe(cfg.models.default);
      expect(fm.maxTurns).toBe(String(cfg.execution.attemptMaxTurns));
      const tools = toolList(fm.tools);
      expect(tools).not.toContain('Agent');
      expect(toolList(fm.disallowedTools)).toContain('Agent');
      if (role === 'reviewer') {
        expect(tools.sort()).toEqual(['Bash', 'Glob', 'Grep', 'Read']);
        expect(toolList(fm.disallowedTools)).toEqual(expect.arrayContaining(['Edit', 'Write', 'NotebookEdit']));
        expect(await read('agents/reviewer.md')).toMatch(/Never edit, create or delete files in the repository or worktree[\s\S]*never `git commit`/);
      } else {
        expect(tools.sort()).toEqual(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write']);
      }
    }
  });

  it('every worker prompt forbids printing secret values or environment dumps (task-206)', async () => {
    const { read } = await gen();
    for (const [agent] of WORKER_AGENTS) {
      const md = await read(`agents/${agent}.md`);
      expect(md, agent).toContain('- Never print, echo or log a secret value or an environment dump (`env`, `printenv`, `set`, `ps e`); name secrets, never quote them.');
    }
  });

  it('worker prompts include the result contract and role policy', async () => {
    const { read } = await gen();
    for (const [agent, role] of WORKER_AGENTS) {
      const md = await read(`agents/${agent}.md`);
      for (const f of ['status', 'summary', 'branch', 'headSha', 'modifiedPaths', 'checks', 'acceptanceEvidence', 'findings', 'nextAction']) {
        expect(md, `${role} ${f}`).toContain(`"${f}"`);
      }
      expect(md).toContain('needs_split');
      expect(md).toContain('minions-lease');
      expect(md).toContain(`Not permitted for the ${role}`);
      expect(md).toMatch(/upgrade is pending \(a drain\).*prefix `wip:`.*`partial` result.*Never discard uncommitted changes/);
    }
    expect(await read('agents/reviewer.md')).toContain('"verdict": "approve"');
  });

  it('skill frontmatter has name and description only', async () => {
    const { read } = await gen();
    for (const s of ['orchestrate', 'status', 'intake', 'recover', 'maintain-context', 'task']) {
      const fm = frontmatter(await read(`skills/${s}/SKILL.md`));
      expect(Object.keys(fm).sort()).toEqual(['description', 'name']);
      expect(fm.name).toBe(s);
    }
  });

  it('plugin.json and hooks.json have the expected shape', async () => {
    const cfg = defaults();
    const { read } = await gen(cfg);
    const manifest = JSON.parse(await read('.claude-plugin/plugin.json'));
    expect(manifest.name).toBe('minions');
    expect(manifest.version).toBe(cfg.packageVersion);
    const hooks = JSON.parse(await read('hooks/hooks.json'));
    expect(Object.keys(hooks)).toEqual(['hooks']);
    expect(hooks.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'minions hook stop' }] }]);
    expect(hooks.hooks.PreToolUse).toEqual([
      { matcher: 'Agent', hooks: [{ type: 'command', command: `${hangGuarded('minions hook pre-agent')} || exit 2`, timeout: 30 }] },
      // Subagents cannot run minions work run|claim|release (task-14.5); node starts only for subagent calls naming minions.
      { matcher: 'Bash', hooks: [{ type: 'command', command: PRE_BASH_HOOK_COMMAND, timeout: 30 }] },
      // A call to an owner SSH host in a form that would stay sandboxed is refused with the form to use.
      { matcher: 'Bash', hooks: [{ type: 'command', command: PRE_SSH_HOOK_COMMAND, timeout: 30 }] },
      // Subagents cannot write (or read) the runtime state through the file tools (task-72).
      { matcher: 'Edit|MultiEdit|Write|NotebookEdit', hooks: [{ type: 'command', command: PRE_FILE_WRITE_HOOK_COMMAND, timeout: 30 }] },
      { matcher: 'Read|Glob|Grep', hooks: [{ type: 'command', command: PRE_FILE_READ_HOOK_COMMAND, timeout: 30 }] },
      // Every tool; gated by a shell test so node starts only while a drain is requested.
      { matcher: '*', hooks: [{ type: 'command', command: DRAIN_HOOK_COMMAND }] },
    ]);
  });

  it('is deterministic for the same config', async () => {
    const a = await gen(defaults(), { fresh: true });
    const b = await gen(defaults(), { fresh: true });
    expect(a.files.map((f) => f.sha256)).toEqual(b.files.map((f) => f.sha256));
  });

  it('config changes are reflected in coordinator.md', async () => {
    const [base, a] = [defaults(), await gen()];
    const coord = await a.read('coordinator.md');
    expect(coord).toContain(`At most ${base.execution.maxActiveTasks} active tasks and ${base.execution.maxEngineers} concurrent engineers`);
    expect(coord).toContain('minions pull');

    const hash = (g: Awaited<ReturnType<typeof gen>>) => g.files.find((f) => f.path.endsWith('coordinator.md'))!.sha256;
    const more = await gen({ ...base, execution: { ...base.execution, maxActiveTasks: 5, maxEngineers: 4 } });
    expect(hash(more)).not.toBe(hash(a));
    expect(await more.read('coordinator.md')).toContain('4 concurrent engineers');

    const sens = await gen({ ...base, sensitivePaths: [...base.sensitivePaths, 'secret/**'] });
    expect(hash(sens)).not.toBe(hash(a));
    expect(await sens.read('coordinator.md')).toContain('`secret/**`');
    expect(await sens.read('agents/engineer.md')).toContain('`secret/**`');
  });
});

describe('reporting granularity', () => {
  const withProgress = (progress: MinionsConfig['communication']['progress']) => {
    const base = defaults();
    return gen({ ...base, communication: { ...base.communication, progress } });
  };
  const section = (coord: string) => coord.slice(coord.indexOf('## Communicating with the user'));

  it('renders the reporting level, and keeps ask-gated approvals at every one', async () => {
    for (const progress of ['milestones', 'tasks', 'quiet'] as const) {
      const comm = section(await (await withProgress(progress)).read('coordinator.md'));
      expect(comm).toContain('Every capability whose effect is `ask` still needs the user\'s explicit approval first');
      expect(comm).toContain('sensitive-path changes before publication/integration');
      expect(comm).toContain(`Reporting level: ${progress}`);
      expect(comm.includes('do not report deliveries or progress until asked'), progress).toBe(progress === 'quiet');
    }
  });

  it('keeps the existing safety rules in the generated prompt', async () => {
    const g = await gen();
    const coord = await g.read('coordinator.md');
    expect(coord).toContain('`ask` = get the user\'s explicit approval first');
    expect(coord).toContain('never permission to change this policy');
    expect(coord).toMatch(/Sensitive paths \(changes need human approval/);
    expect(coord).toMatch(/\| deploy\.execute \| deny \|/);
    expect(await g.read('skills/orchestrate/SKILL.md')).toContain('Approvals for `ask` capabilities and sensitive paths are always requested explicitly');
  });

});

describe('renderTemplate', () => {
  const r = (t: string, json = false) => renderTemplate(t, { a: 'x"y' }, { p: 'P {{a}}' }, { name: 't', json });
  it('substitutes vars and partials', () => {
    expect(r('{{a}} {{> p}}')).toBe('x"y P x"y');
    expect(r('{"k": "{{a}}"}', true)).toBe('{"k": "x\\"y"}');
  });
  it('rejects unknown and malformed placeholders', () => {
    expect(() => r('{{b}}')).toThrow(/unknown placeholder/);
    expect(() => r('{{> q}}')).toThrow(/unknown partial/);
    expect(() => r('{{ a-b }}')).toThrow(/malformed/);
  });
  it('does not reinterpret braces inside values', () => {
    expect(renderTemplate('{{a}}', { a: '{{x}}' }, {}, { name: 't' })).toBe('{{x}}');
  });
});

describe('renderPolicySummary', () => {
  it('is role-aware', () => {
    const cfg = defaults();
    expect(renderPolicySummary(cfg, 'reviewer')).toMatch(/Not permitted for the reviewer: .*code\.edit/);
    expect(renderPolicySummary(cfg, 'engineer')).not.toMatch(/Not permitted for the engineer: .*code\.edit/);
  });
});

describe('Telegram tools are coordinator-only', () => {
  const telegram = () => { const c = defaults(); c.communication.channel = 'telegram'; return c; };

  it('worker agents have explicit tool allowlists with no MCP (Telegram) tools when Telegram is configured', async () => {
    const { read } = await gen(telegram());
    for (const [role] of WORKER_AGENTS) {
      const md = await read(`agents/${role}.md`);
      const tools = toolList(frontmatter(md).tools);
      expect(tools.length, role).toBeGreaterThan(0); // an explicit allowlist: omitted `tools` would inherit every tool
      for (const t of tools) expect(t, role).toMatch(/^(Read|Edit|Write|Grep|Glob|Bash)$/);
      expect(md, role).not.toMatch(/mcp__|telegram/i);
    }
  });

  it('only the coordinator prompt describes the Telegram channel and its access rules', async () => {
    const { read } = await gen(telegram());
    const coord = await read('coordinator.md');
    expect(coord).toContain('Communication channel: Telegram');
    expect(coord).toContain('`<channel source="minions-telegram" chat_id=… message_id=… …>`');
    expect(coord).toContain('the channel server drops unpaired senders');
    expect(coord).toMatch(/Never give them to workers/);
    expect(coord).toMatch(/Pairing and access changes .* happen only there/);
    const terminal = defaults(); terminal.communication.channel = 'terminal';
    const term = await gen(terminal);
    expect(await term.read('coordinator.md')).toContain('Telegram is not configured for this project.');
    const auto = await gen();
    expect(await auto.read('coordinator.md')).toContain('Communication channel: auto (Telegram when a bot token is provisioned for this project, otherwise terminal)');
  });

  it('task-52: coordinator and worker guidance agree on controlled live claude runs (no active worker, separate CLAUDE_CONFIG_DIR)', async () => {
    const terminal = defaults(); terminal.communication.channel = 'terminal';
    for (const cfg of [telegram(), terminal]) {
      const { read } = await gen(cfg);
      const coord = await read('coordinator.md');
      // In every channel mode: the rule protects the container's live state, not the configured channel.
      expect(coord).toContain(LIVE_CLAUDE_RUN_GUIDANCE);
      expect(coord).toMatch(/Only you run it, at a controlled moment: no worker lease is active/);
      expect(coord).toMatch(/separate, fresh `CLAUDE_CONFIG_DIR`/);
      expect(coord).toMatch(/`minions coordinator live-run -- <claude args>`.*refuses while a worker lease is active/);
      expect(coord).toMatch(/workers never launch claude sessions/);
      if (cfg.communication.channel === 'telegram') expect(coord).toMatch(/Never launch other claude sessions yourself outside a controlled live run \(see Testing\), and never ask a worker to/);
      expect(coord).not.toMatch(/Never launch nested claude sessions \(`claude -p` and the like\) yourself/);
      for (const [role] of WORKER_AGENTS) {
        const md = await read(`agents/${role}.md`);
        expect(md, role).toMatch(/Never launch nested Claude Code sessions \(`claude -p`/);
        expect(md, role).toMatch(/channel plugins against the live state dir/);
        expect(md, role).toMatch(/only the coordinator runs it, at a controlled moment: no worker running, with a separate `CLAUDE_CONFIG_DIR`/);
      }
    }
  });
});

describe('models.effort / models.coordinator', () => {
  const withModels = (m: Partial<MinionsConfig['models']>): MinionsConfig => {
    const c = defaults();
    c.models = { ...c.models, default: 'claude-opus-5-5', allowed: ['claude-opus-5-5', 'sonnet', 'opus', 'haiku'], ...m };
    return c;
  };

  it('worker frontmatter gets `effort` only when set; the coordinator guidance mentions it', async () => {
    const g = await gen(withModels({ effort: 'medium' }));
    for (const a of ['engineer', 'tester', 'reviewer']) {
      const fm = frontmatter(await g.read(`agents/${a}.md`));
      expect(fm.model).toBe('claude-opus-5-5');
      expect(fm.effort).toBe('medium');
    }
    expect(frontmatter(await g.read('agents/engineer-deep.md')).effort).toBe('high');
    expect(await g.read('coordinator.md')).toMatch(/reasoning effort engineer `medium`, tester `medium`, reviewer `medium`/);
    const plain = await gen();
    for (const a of ['engineer', 'tester', 'reviewer']) expect(frontmatter(await plain.read(`agents/${a}.md`)), a).not.toHaveProperty('effort');
    expect(frontmatter(await plain.read('agents/engineer-deep.md')).effort).toBe('high');
    expect(await plain.read('coordinator.md')).toMatch(/reasoning effort engineer the Claude Code default, tester the Claude Code default/);
  });

  it('effortByRole overrides models.effort per role; engineer-deep defaults to one level above the engineer', async () => {
    const g = await gen(withModels({ effort: 'medium', effortByRole: { engineer: 'low', coordinator: 'high' } }));
    const fx = async (a: string) => frontmatter(await g.read(`agents/${a}.md`)).effort;
    expect(await fx('engineer')).toBe('low');
    expect(await fx('engineer-deep')).toBe('medium');
    expect(await fx('tester')).toBe('medium');
    expect(await fx('reviewer')).toBe('medium');
    const coord = await g.read('coordinator.md');
    expect(coord).toMatch(/reasoning effort engineer `low`, tester `medium`, reviewer `medium`/);
    expect(coord).toContain('run the deep engineer (`minions:engineer-deep`, effort `medium`)');
    expect(coord).toContain('now engineer `low`, tester `medium`, reviewer `medium`'); // the Staffing owner default
  });

  it('engineer-deep is the engineer template under its own name, model and engineer role', async () => {
    const g = await gen(withModels({ effortByRole: { engineer: 'low' } }));
    const deep = await g.read('agents/engineer-deep.md');
    const eng = await g.read('agents/engineer.md');
    const fm = frontmatter(deep);
    expect(fm.name).toBe('engineer-deep');
    expect(fm.model).toBe('claude-opus-5-5');
    expect(fm.description).toMatch(/^Minions engineer \(higher reasoning effort, for hard debugging, architecture work, or after a failed attempt\)\./);
    expect(frontmatter(eng).description).toMatch(/^Minions engineer\. /);
    const body = (md: string) => md.slice(md.indexOf('\n---\n') + 5);
    expect(body(deep)).toBe(body(eng));
    expect(deep).toContain('Not permitted for the engineer');
  });

  it('steers worker models through labels and config, never per call (autonomy Decision 10)', async () => {
    for (const cfg of [withModels({}), withModels({ selection: 'fixed' }), defaults()]) {
      const g = await gen(cfg);
      for (const f of ['coordinator.md', 'skills/orchestrate/SKILL.md']) {
        const text = await g.read(f);
        expect(text, f).not.toMatch(/model: "/);
        expect(text, f).toContain('Steer it with a `risk:low` or `risk:high` label when you create a task, a stage `model` in a workflow, or `roles.<role>.model`');
      }
    }
    expect(await (await gen({ ...defaults(), models: { ...defaults().models, selection: 'fixed' } })).read('coordinator.md')).toContain('Selection is fixed: every worker runs `sonnet`.');
    expect(await (await gen(withModels({}))).read('coordinator.md')).toContain('The dispatcher runs each stage on the model `work next` suggests (`suggestedModel`)');
  });
});

describe('file hand-offs and compact reads', () => {
  it('coordinator.contextReset.enabled: false changes nothing in the generated coordinator prompt', async () => {
    const off = await (await gen({ ...defaults(), coordinator: { contextReset: { enabled: false } } } as MinionsConfig)).read('coordinator.md');
    expect(off).toBe(await (await gen()).read('coordinator.md'));
    expect(off).toContain('minions coordinator handoff --read --json'); // a handoff is still read on start
  });
});

describe('file hand-off templates render completely (task-9 edge cases)', () => {
  it('no generated file keeps an unrendered placeholder, and each worker gets its own role in the commands', async () => {
    const { read, rel } = await gen();
    for (const f of rel) {
      const text = await read(f);
      expect(text, f).not.toMatch(/\{\{|\}\}/);
      expect(text, f).not.toContain('--role {{');
    }
    for (const [agent, role] of WORKER_AGENTS) {
      const md = await read(`agents/${agent}.md`);
      const roles = [...md.matchAll(/minions work (?:brief|submit) <leaseId> --role (\w+)/g)].map((m) => m[1]);
      expect(roles.length, role).toBeGreaterThanOrEqual(2);
      expect(new Set(roles), role).toEqual(new Set([role]));
      expect(md, role).toContain('Only if `minions work submit` itself fails');
      expect(md, role).toContain('end with exactly one line, `brief unavailable: <error>`, and no WorkerResult');
      expect(md, role).toContain('minions-lease: <leaseId>');
    }
  });
});

describe('owner behaviour defaults (task-34)', () => {
  const ownerSection = (coord: string) => coord.slice(coord.indexOf('## Owner defaults'), coord.indexOf('## Communicating with the user'));

  it('the section is short; intake, budget and permission mode follow the config', async () => {
    const base = defaults();
    const none = ownerSection(await (await gen(base)).read('coordinator.md'));
    expect(none.length).toBeLessThan(4400); // the prompt is read every session
    expect(none).toContain('Capabilities marked `ask` and sensitive paths still need explicit approval');
    expect(none).toContain('Only the owner changes the caps (`/budget` in Telegram), never you');
    expect(ownerSection(await (await gen({ ...base, intake: { ...base.intake, startReady: false } })).read('coordinator.md'))).toContain('Starting them still needs the owner\'s authorization in this project');
    expect(none).toContain('The coordinator is launched in `auto` by default (`coordinator.permissionMode`)');
    expect(ownerSection(await (await gen({ ...base, coordinator: { permissionMode: 'bypassPermissions' } })).read('coordinator.md'))).toContain('fully unattended (`bypassPermissions`)');

    const strict = ownerSection(await (await gen({ ...base, coordinator: { permissionMode: 'acceptEdits' } })).read('coordinator.md'));
    expect(strict).toContain('runs the coordinator in `acceptEdits` permission mode');
    expect(strict).not.toContain('launched in `auto`');
  });

  it('task-58: threads Telegram replies under the owner message they answer', async () => {
    const base = defaults();
    const coord = await (await gen({ ...base, communication: { ...base.communication, channel: 'telegram' } })).read('coordinator.md');
    const comm = coord.slice(coord.indexOf('## Communicating with the user'));
    expect(comm).toMatch(/\*\*Threads\.\*\* When you answer an owner Telegram message .*pass `reply_to` = that message's `message_id` to `reply`, even when it is the latest message/);
    const terminal = defaults(); terminal.communication.channel = 'terminal';
    expect(await (await gen(terminal)).read('coordinator.md')).not.toContain('**Threads.**');
  });

  it('local delivery, independent without local integration: verifies the merge before the base moves, then commits or aborts', async () => {
    const base = defaults('independent');
    const cfg = { ...base, delivery: { merge: 'disabled' as const }, git: { ...base.git, baseBranch: 'trunk' } };
    const g = await gen(cfg);
    const coord = await g.read('coordinator.md');
    // Host runtime only (host-only-runtime.md F-4): no container paths or classes in the coordinator prompt.
    for (const gone of ['/workspace/repo', 'container clone', 'container-recreate', 'Docker container']) expect(coord).not.toContain(gone);
    const merge = coord.indexOf('`git merge --no-ff --no-commit agent/<slug>`');
    const verify = coord.indexOf('then run the verification commands on the merged tree');
    const commit = coord.indexOf('If they pass, `git commit --no-edit`');
    expect(merge).toBeGreaterThan(-1);
    expect(verify).toBeGreaterThan(merge);
    expect(commit).toBeGreaterThan(verify);
    expect(coord).toMatch(/On a conflict or a failure, `git merge --abort` \(`trunk` has not moved\)/);
    expect(coord).toContain('with `trunk` checked out and a clean tree, never while draining:');
    expect(coord).toMatch(/Never resolve conflicts yourself or reset `trunk`/);
    expect(coord).toMatch(/Sensitive-path changes need the user's explicit approval\./);
  });

  it('the project policy states the mode and how closely the owner supervises', async () => {
    const policy = (md: string) => md.slice(md.indexOf('## Project policy'), md.indexOf('## Owner defaults'));
    const sup = policy(await (await gen(defaults('supervised'))).read('coordinator.md'));
    expect(sup).toContain('- Mode: `supervised`');
    expect(sup).toMatch(/the owner reviews and merges all code, so you and the workers are free to experiment/);
    const ind = policy(await (await gen(defaults('independent'))).read('coordinator.md'));
    expect(ind).toContain('- Mode: `independent`');
    expect(ind).toMatch(/make decisions within the policy and record each one/);
  });

  it('local delivery, supervised (base.merge denied): never merges, also with local integration switched on', async () => {
    for (const merge of ['disabled', 'auto-when-eligible'] as const) {
      const g = await gen({ ...defaults('supervised'), delivery: { merge } });
      const coord = await g.read('coordinator.md');
      expect(coord).toContain('Never merge into the local `main`: the user integrates. Say "delivered", never "merged".');
      expect(coord).not.toMatch(/git merge --no-ff|Then integrate|The runtime integrates approved tasks/);
      expect(await g.read('skills/orchestrate/SKILL.md')).not.toContain('Local delivery: then integrate');
    }
  });

});

describe('local integration prompts (task-82.4)', () => {
  const local = (mode: 'independent' | 'supervised', merge: 'disabled' | 'auto-when-eligible') => {
    const c = defaults(mode);
    c.delivery = { ...c.delivery, merge };
    c.verification.commands = ['npm run typecheck', 'npm test'];
    return c;
  };
  const deliverySection = (md: string) => md.slice(md.indexOf('## Delivery'), md.indexOf('\n\n', md.indexOf('Never merge into, commit on')) + 1 || undefined);

  it('with local integration on, the coordinator gets no manual merge steps and never merges, commits on or resets the base', async () => {
    const g = await gen(local('independent', 'auto-when-eligible'));
    const coord = await g.read('coordinator.md');
    expect(coord).not.toMatch(/git merge --no-ff|--no-commit|git commit --no-edit|git merge --abort/);
    expect(coord).toContain('resume no hold and merge nothing (the runtime\'s integrator stops a running verification by itself and queues it again).');
    const orch = await g.read('skills/orchestrate/SKILL.md');
    expect(orch).toMatch(/Local integration: the approved task goes to `merging` and the runtime integrates it into the local `main` \(never merge it yourself\)/);
    expect(orch).not.toMatch(/as described under Delivery \(verify before committing the merge/);
    expect(deliverySection(coord)).toMatchSnapshot();
  });

  it('base.merge "ask": every landing needs the signed approval', async () => {
    const c = local('independent', 'auto-when-eligible');
    c.capabilities['base.merge'] = 'ask';
    const coord = await (await gen(c)).read('coordinator.md');
    expect(deliverySection(coord)).toMatchSnapshot();
  });

  it('the `merging` lines of the drain rule, orchestrate and recover skills appear only with local integration on', async () => {
    const off = await gen(local('independent', 'disabled'));
    expect(await off.read('coordinator.md')).toContain('resume no hold and start no local integration merge (an upgrade could interrupt a `--no-commit` merge and leave the repo mid-merge). A hook');
    expect(await off.read('skills/orchestrate/SKILL.md')).toContain('reviewer `approve` → `delivered` (local delivery). Local delivery: then integrate');
    expect(await off.read('skills/recover/SKILL.md')).not.toContain('Tasks in `merging`');
    const on = await gen(local('independent', 'auto-when-eligible'));
    expect(await on.read('skills/orchestrate/SKILL.md')).toContain('(local delivery; `merging` with local integration on: the runtime integrates it, no worker runs for it). Local integration:');
    expect(await on.read('skills/recover/SKILL.md')).toMatch(/their brief carries `resume`\.\n {3}- Tasks in `merging` have no lease and no worker: the runtime's integrator owns them/);
  });
});
