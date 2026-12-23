import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { modeDefaults } from '../src/config/modes.js';
import { applyControl, isRemovedKey, REMOVED_KEYS, resolve, validateConfig } from '../src/config/resolve.js';
import { CAPABILITIES } from '../src/config/schema.js';
import { schemaKeyPaths } from '../src/config/setting-classes.js';
import { MinionsError } from '../src/core/errors.js';
import { ctx, defaults } from './helpers.js';

const fail = (fn: () => unknown): MinionsError => {
  try { fn(); } catch (e) { if (e instanceof MinionsError) return e; throw e; }
  throw new Error('expected a MinionsError');
};

describe('modes', () => {
  it('independent yields documented explicit defaults', () => {
    const c = modeDefaults('independent', ctx);
    expect(validateConfig(c)).toEqual(c);
    expect(c).toMatchObject({
      schemaVersion: 1, configRevision: 1, projectId: ctx.projectId, packageVersion: '0.1.0',
      mode: 'independent', visibility: 'shared', architecture: 'decide',
      intake: { startReady: true },
      delivery: { merge: 'auto-when-eligible' },
      communication: { channel: 'auto' },
      budgets: { dailyUsd: 20, taskUsd: 5 },
      execution: { maxActiveTasks: 3, maxEngineers: 2 },
      coordinator: { sessions: { threads: true } },
      routine: { enabled: true },
      git: { baseBranch: 'main', identity: ctx.identity },
    });
    // The coordinator permission mode is left unset: auto by default (opt-out: coordinator.permissionMode).
    expect(c).not.toHaveProperty('permissionMode');
    expect(Object.keys(c.capabilities).sort()).toEqual([...CAPABILITIES].sort());
    for (const cap of CAPABILITIES) {
      const r = c.capabilities[cap];
      expect(typeof r === 'string' ? r : r.effect).toBe(cap === 'deploy.execute' ? 'deny' : 'allow');
    }
    expect(c.capabilities['code.edit']).toEqual({ effect: 'allow', rules: [{ effect: 'deny', roles: ['reviewer'] }] });
    expect(c.sensitivePaths).toEqual(['.claude/**', '.minions/**', 'CLAUDE.md', 'AGENTS.md', '.githooks/**', '.husky/**', '.github/workflows/**']);
  });

  it('budgets: token caps are optional whole positive numbers (or null); the modes leave them unset', () => {
    const base = defaults();
    expect(base.budgets).not.toHaveProperty('dailyTokens');
    expect(modeDefaults('independent', ctx).budgets).toEqual({ dailyUsd: 20, taskUsd: 5 });
    const ok = validateConfig({ ...base, budgets: { dailyUsd: null, taskUsd: 25, dailyTokens: 20_000_000, taskTokens: null } });
    expect(ok.budgets).toEqual({ dailyUsd: null, taskUsd: 25, dailyTokens: 20_000_000, taskTokens: null });
    for (const bad of [{ dailyTokens: 0 }, { dailyTokens: -5 }, { taskTokens: 1.5 }, { taskTokens: '4M' }, { weeklyTokens: 1 }]) {
      expect(() => validateConfig({ ...base, budgets: { dailyUsd: null, taskUsd: null, ...bad } }), JSON.stringify(bad)).toThrow(MinionsError);
    }
  });

  it('supervised yields documented explicit defaults', () => {
    const c = modeDefaults('supervised', ctx);
    validateConfig(c);
    expect(c).toMatchObject({ mode: 'supervised', visibility: 'private', architecture: 'propose', intake: { startReady: true },
      execution: { maxActiveTasks: 2, maxEngineers: 1 }, delivery: { merge: 'disabled' }, communication: { channel: 'terminal' },
      budgets: { dailyUsd: null, taskUsd: null } });
    expect(c).not.toHaveProperty('coordinator');
    expect(c).not.toHaveProperty('routine');
    expect(c.capabilities['base.merge']).toBe('deny');
    expect(c.capabilities['ci.edit']).toBe('allow');
    expect(c.capabilities['deploy.execute']).toBe('deny');
    expect(c.sensitivePaths).toContain('**/migrations/**');
  });
});

describe('removed keys (docs/design/smaller-minions.md, Removals (package 2))', () => {
  // Sets `key` to `v`; with v undefined, only creates its parent objects (the same skeleton without the key).
  // A capability name is one key holding a dot (`capabilities["pr.merge"]`), as an earlier minions wrote it.
  const keySegs = (key: string) => key.startsWith('capabilities.') ? ['capabilities', key.slice('capabilities.'.length)] : key.split('.');
  const setPath = (o: Record<string, unknown>, key: string, v?: unknown) => {
    const segs = keySegs(key);
    let cur = o;
    for (const s of segs.slice(0, -1)) cur = (cur[s] ??= {}) as Record<string, unknown>;
    if (v !== undefined) cur[segs.at(-1)!] = v;
  };
  const layers = (v?: unknown) => {
    const full = structuredClone(defaults()) as unknown as Record<string, unknown>;
    const project: Record<string, unknown> = {};
    // The full config takes a key only where its parent object is in the defaults (an empty skeleton object, such as
    // coordinator.contextReset without its required fields, would not validate); the layers take every key.
    const parentIn = (o: Record<string, unknown>, key: string) => {
      let cur: unknown = o;
      for (const s of keySegs(key).slice(0, -1)) cur = (cur as Record<string, unknown> | undefined)?.[s];
      return typeof cur === 'object' && cur !== null;
    };
    for (const key of REMOVED_KEYS) { if (parentIn(full, key)) setPath(full, key, v); setPath(project, key, v); }
    return { full, project };
  };

  it('a config holding every removed key loads: each one is dropped silently, nothing else changes', () => {
    const old = layers('left by an earlier minions'), clean = layers();
    expect(validateConfig(old.full)).toEqual(validateConfig(clean.full));
    const { config, provenance } = resolve({ defaults: defaults(), project: old.project, local: old.project });
    expect(config).toEqual(resolve({ defaults: defaults(), project: clean.project, local: clean.project }).config);
    expect(Object.keys(provenance).filter(isRemovedKey)).toEqual([]);
    expect(applyControl(defaults(), old.project)).toEqual(applyControl(defaults(), clean.project));
  });

  it('the old-config shims are gone: profile is an unknown field, not a mode', () => {
    const { mode: _m, ...raw } = defaults();
    expect(fail(() => validateConfig({ ...raw, profile: 'project-owner' })).message).toContain('profile: unknown field');
  });

  it('a config.local.json from before smaller-minions B7 (GitHub delivery keys) loads (task-190)', () => {
    const local = {
      delivery: { mode: 'local', provider: 'github' },
      verification: { ciAuthority: 'advisory', testerRequired: true },
      capabilities: { 'pr.merge': 'deny', 'base.merge': 'deny' },
    };
    const { config } = resolve({ defaults: defaults(), local });
    expect(config).toEqual(resolve({ defaults: defaults(), local: { capabilities: { 'base.merge': 'deny' } } }).config);
    expect(config.capabilities['base.merge']).toBe('deny');
  });

  it('a config that still sets routine.digestAt loads, the key dropped and the rest of the routine kept (task-208)', () => {
    const routine = { enabled: true, digestAt: ['09:00'], tickMinutes: 5, timezone: 'America/New_York', overnight: '22:00-06:00' };
    const { digestAt: _d, ...kept } = routine;
    expect(validateConfig({ ...defaults(), routine }).routine).toEqual(kept);
    const { config } = resolve({ defaults: defaults(), project: { routine }, local: { routine: { digestAt: 'whatever' } } });
    expect(config.routine).toEqual({ ...defaults().routine, ...kept });
    expect(modeDefaults('independent', ctx).routine).toEqual({ enabled: true });
  });

  // Every key path the schema has ever held (test/fixtures/config-key-history.json, the leaves of schemaKeyPaths;
  // seeded from the git history of schema/config.schema.json). A key leaves the schema only through REMOVED_KEYS,
  // so a config written by an earlier minions still loads.
  const history: string[] = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'config-key-history.json'), 'utf8'));
  // Removed keys a config is refused for on purpose: an old config holding one has no `mode` (the shim mapped it).
  const REFUSED = ['profile'];
  const covers = (current: readonly string[], key: string) =>
    current.some((c) => c === key || c.startsWith(key + '.') || key.startsWith(c + '.'));
  const unlistedRemovals = (current: readonly string[]) =>
    history.filter((k) => !covers(current, k) && !isRemovedKey(k) && !REFUSED.includes(k));

  it('every key in the schema is recorded in the key history (add a new key to test/fixtures/config-key-history.json)', () => {
    expect(schemaKeyPaths().filter((k) => !history.includes(k))).toEqual([]);
  });

  it('a key removed from the schema is listed in REMOVED_KEYS', () => {
    expect(unlistedRemovals(schemaKeyPaths())).toEqual([]);
    // The guard catches a removal that is not listed: drop keys from the current schema without touching REMOVED_KEYS.
    const without = (gone: string[]) => schemaKeyPaths().filter((k) => !gone.includes(k));
    expect(unlistedRemovals(without(['execution.maxActiveTasks', 'capabilities.base.merge']))).toEqual(['capabilities.base.merge', 'execution.maxActiveTasks']);
    expect(unlistedRemovals(without(schemaKeyPaths().filter((k) => k.startsWith('dispatch.'))))).toEqual(
      history.filter((k) => k.startsWith('dispatch.') && !isRemovedKey(k)));
  });
});

describe('validation', () => {
  it('rejects unknown fields with dotted path', () => {
    const e = fail(() => resolve({ defaults: defaults(), project: { execution: { maxWorkers: 3 } } }));
    expect(e.code).toBe('INVALID_CONFIG');
    expect(e.message).toContain('execution.maxWorkers: unknown field');
  });

  it('rejects model ids and base branches that could inject into frontmatter or git argv', () => {
    const d = defaults();
    for (const m of ['sonnet\ntools: Agent', 'opus # x']) {
      expect(fail(() => validateConfig({ ...d, models: { ...d.models, default: m, allowed: [m] } })).message).toContain('models.');
    }
    for (const b of ['--upload-pack=x', 'a..b', 'main branch']) {
      expect(fail(() => validateConfig({ ...d, git: { ...d.git, baseBranch: b } })).message).toContain('git.baseBranch');
    }
    expect(validateConfig({ ...d, models: { ...d.models, default: 'opus[1m]', allowed: ['opus[1m]'] } }).models.default).toBe('opus[1m]');
  });

  it('validates communication.progress (reporting level) and defaults it to feature-level milestones', () => {
    for (const p of ['independent', 'supervised'] as const) {
      expect(modeDefaults(p, ctx).communication.progress).toBe('milestones');
    }
    const d = defaults();
    for (const progress of ['milestones', 'tasks', 'quiet']) {
      expect(resolve({ defaults: d, project: { communication: { progress } } }).config.communication.progress).toBe(progress);
    }
    expect(fail(() => resolve({ defaults: d, project: { communication: { progress: 'stages' } } })).message).toContain('communication.progress');
  });

  it('rejects wrong types with dotted path', () => {
    const e = fail(() => resolve({ defaults: defaults(), local: { execution: { maxActiveTasks: 'four' } } }));
    expect(e.message).toContain('execution.maxActiveTasks');
    expect(e.message).toContain('local configuration');
  });

  it.each([
    [{ execution: { maxEngineers: 4 } }, 'execution.maxEngineers'],
    [{ models: { default: 'gpt' } }, 'models.default'],
  ])('rejects conflicting settings %j', (project, path) => {
    const e = fail(() => resolve({ defaults: defaults(), project }));
    expect(e.code).toBe('INVALID_CONFIG');
    expect(e.message).toContain(path);
  });

  it('accepts and drops coordinator.sessions.enabled (sessions are always on)', () => {
    const { config } = resolve({ defaults: defaults(), project: { coordinator: { sessions: { enabled: false, max: 2 } } }, local: { coordinator: { sessions: { enabled: true } } } });
    expect(config.coordinator?.sessions).toEqual({ max: 2 });
    // The layer is stripped before the merge, so nothing of it lands (not even an empty sessions object).
    expect(applyControl(defaults(), { coordinator: { sessions: { enabled: true } } }).coordinator?.sessions).toBeUndefined();
  });

  it('accepts and drops routine.minWakeGapMinutes and routine.maxWakesPerDay (no routine wake restarts)', () => {
    const { config } = resolve({ defaults: defaults(), project: { routine: { enabled: true, minWakeGapMinutes: 30, maxWakesPerDay: 8 } }, local: { routine: { maxWakesPerDay: 2 } } });
    expect(config.routine).toEqual({ enabled: true });
    expect(applyControl(defaults(), { routine: { minWakeGapMinutes: 10, tickMinutes: 5 } }).routine).toEqual({ tickMinutes: 5 });
  });
});

describe('layering and provenance', () => {
  it('bypassPermissions and sandbox false come only from config.local.json, never the (committable) project layer', () => {
    for (const coordinator of [{ permissionMode: 'bypassPermissions' }, { sandbox: false }]) {
      expect(fail(() => resolve({ defaults: defaults(), project: { coordinator } })).code).toBe('POLICY_DENIED');
      expect(resolve({ defaults: defaults(), local: { coordinator } }).config.coordinator).toMatchObject(coordinator);
    }
  });

  it('records the source of every field', () => {
    const { config, provenance } = resolve({
      defaults: defaults(),
      project: { execution: { maxActiveTasks: 3 }, verification: { commands: ['npm test'] } },
      local: { communication: { progress: 'quiet' } },
      session: { execution: { maxEngineers: 1 } },
    });
    expect(config.execution).toMatchObject({ maxActiveTasks: 3, maxEngineers: 1 });
    expect(provenance['execution.maxActiveTasks']).toBe('project');
    expect(provenance['verification.commands']).toBe('project');
    expect(provenance['communication.progress']).toBe('local');
    expect(provenance['execution.maxEngineers']).toBe('session');
    expect(provenance['models.default']).toBe('default');
    expect(provenance['capabilities.base.merge']).toBe('default');
  });

  it('replaces arrays instead of concatenating', () => {
    const { config } = resolve({ defaults: defaults(), project: { models: { allowed: ['sonnet'] } } });
    expect(config.models.allowed).toEqual(['sonnet']);
  });

  it('session override cannot widen', () => {
    const project = { capabilities: { 'base.merge': 'deny' } };
    const e = fail(() => resolve({ defaults: defaults(), project, session: { capabilities: { 'base.merge': 'allow' } } }));
    expect(e.code).toBe('POLICY_DENIED');
    expect(e.message).toContain('capabilities.base.merge');
    expect(fail(() => resolve({ defaults: defaults(), session: { execution: { maxActiveTasks: 5 } } })).code).toBe('POLICY_DENIED');
    expect(fail(() => resolve({ defaults: defaults(), session: { models: { default: 'gpt' } } })).code).toBe('POLICY_DENIED');
  });

  it('session override can narrow, raising role rules too', () => {
    const { config, provenance } = resolve({ defaults: defaults(), session: { capabilities: { 'code.edit': 'ask', 'base.merge': 'deny' } } });
    expect(config.capabilities['base.merge']).toBe('deny');
    expect(config.capabilities['code.edit']).toEqual({ effect: 'ask', rules: [{ effect: 'deny', roles: ['reviewer'] }] });
    expect(provenance['capabilities.base.merge']).toBe('session');
  });

  it('local overrides cannot remove a project deny', () => {
    const e = fail(() => resolve({ defaults: defaults(), project: {}, local: { capabilities: { 'deploy.execute': 'allow' } } }));
    expect(e.code).toBe('POLICY_DENIED');
  });
});

describe('models.effort and models.coordinator', async () => {
  const { validateConfig } = await import('../src/config/resolve.js');
  const { defaults: d } = await import('./helpers.js');
  const base = () => { const c = d(); c.models = { ...c.models, default: 'claude-opus-5-5', allowed: ['claude-opus-5-5', 'sonnet', 'opus', 'haiku'] }; return c; };

  it('accepts a full model id, effort levels and an allowed coordinator model', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(validateConfig({ ...base(), models: { ...base().models, effort, coordinator: 'claude-opus-5-5' } }, 'x').models).toMatchObject({ effort, coordinator: 'claude-opus-5-5' });
    }
    expect(validateConfig(base(), 'x').models.effort).toBeUndefined();
  });

  it('accepts per-role effort (all keys optional) and rejects unknown roles or levels', () => {
    const roles = { engineer: 'low', engineerDeep: 'high', tester: 'medium', reviewer: 'medium', coordinator: 'medium' } as const;
    expect(validateConfig({ ...base(), models: { ...base().models, effort: 'medium', effortByRole: roles } }, 'x').models.effortByRole).toEqual(roles);
    expect(validateConfig({ ...base(), models: { ...base().models, effortByRole: {} } }, 'x').models.effortByRole).toEqual({});
    expect(validateConfig(base(), 'x').models.effortByRole).toBeUndefined();
    expect(() => validateConfig({ ...base(), models: { ...base().models, effortByRole: { planner: 'low' } } }, 'x')).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => validateConfig({ ...base(), models: { ...base().models, effortByRole: { engineer: 'tiny' } } }, 'x')).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('rejects unknown effort levels and a coordinator model outside models.allowed', () => {
    expect(() => validateConfig({ ...base(), models: { ...base().models, effort: 'extreme' } }, 'x')).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => validateConfig({ ...base(), models: { ...base().models, coordinator: 'gpt-x' } }, 'x')).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it("this repository's .minions/config.json validates (Opus 5.5 workers at medium effort)", async () => {
    const { readFileSync } = await import('node:fs');
    const raw = JSON.parse(readFileSync(new URL('../.minions/config.json', import.meta.url), 'utf8'));
    const cfg = validateConfig({ ...raw, git: { ...raw.git, identity: { name: 'x', email: 'x@example.com' } } }, '.minions/config.json');
    expect(cfg.models).toMatchObject({ default: 'claude-opus-5-5', effort: 'medium', selection: 'coordinator' });
    expect(cfg.models.allowed).toEqual(['claude-opus-5-5', 'sonnet', 'opus', 'haiku']);
  });
});
