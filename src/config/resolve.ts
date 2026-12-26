import { MinionsError, invalidConfig, zodIssues, type ConfigIssue } from '../core/errors.js';
import { CAPABILITIES, can, ruleEffects, stricter, strictness } from './capabilities.js';
import { autoMergeConfigReasons } from './delivery.js';
import { ENGINEER_ROLE, registeredRoleNames, roleConfigIssues, roleLimit } from './roles.js';
import { workflowConfigIssues } from './workflows.js';
import { MinionsConfigSchema, CapabilityRuleSchema, type Capability, type CapabilityRule, type MinionsConfig } from './schema.js';

export const SUPPORTED = {
  communication: ['terminal', 'telegram', 'auto'],
} as const;

/** Features deferred in v0.1; doctor and the wizard report them as unavailable. */
export const DEFERRED_FEATURES = [
  'config plan/apply transactions', 'backlog migration', 'upgrade plan and schema migration',
  'companion services', 'shared backlog versioned in Git',
] as const;

export interface Unavailable { path: string; value: unknown; reason: string }

/** Settings in a (valid) config that this build cannot honour. */
export function listUnavailable(config: MinionsConfig): Unavailable[] {
  const out: Unavailable[] = [];
  const has = (list: readonly string[], v: string) => list.includes(v);
  if (!has(SUPPORTED.communication, config.communication.channel)) out.push({ path: 'communication.channel', value: config.communication.channel, reason: 'this communication channel is not supported in v0.1' });
  if (config.delivery.merge === 'auto-when-eligible') {
    const why = autoMergeConfigReasons(config);
      if (why.length) out.push({ path: 'delivery.merge', value: config.delivery.merge, reason: `local integration is unavailable: ${why.join('; ')}` });
  }
  return out;
}

function crossFieldIssues(c: MinionsConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  if (!(SUPPORTED.communication as readonly string[]).includes(c.communication.channel)) issues.push({ path: 'communication.channel', message: `"${c.communication.channel}" is not supported by this build (supported: ${SUPPORTED.communication.join(', ')})` });
  if (!c.models.allowed.includes(c.models.default)) issues.push({ path: 'models.default', message: `"${c.models.default}" is not in models.allowed [${c.models.allowed.join(', ')}]` });
  if (c.models.coordinator !== undefined && !c.models.allowed.includes(c.models.coordinator)) issues.push({ path: 'models.coordinator', message: `"${c.models.coordinator}" is not in models.allowed [${c.models.allowed.join(', ')}]` });
  // roles, role references in capability sub-rules, execution.maxByRole / maxEngineers (incl. <= maxActiveTasks).
  issues.push(...roleConfigIssues(c));
  // workflows (D5 invariants 1-2, stage model hints) and roles.<r>.repairTo.
  issues.push(...workflowConfigIssues(c));
  return issues;
}

/**
 * Settings keys removed from the schema (docs/design/smaller-minions.md, "Removals (package 2)"): dotted paths that a
 * loaded config may still hold (written by an earlier minions or its setup). They are dropped before the strict parse,
 * so such a config still loads; nothing is renamed or remapped. A write of one is refused as an unknown key. A `*`
 * segment stands for any one name.
 */
export const REMOVED_KEYS: readonly string[] = [
  'permissionMode',
  'models.router',
  'routine.autoPromote',
  // backlog.backend and backlog.ownership, the only keys of the section.
  'backlog',
  'intake.sources',
  'intake.scope.externalAssignee',
  // The whole section (Docker settings, docs/design/host-only-runtime.md F-3); a layer that holds it gets one warning.
  'container',
  'execution.oneActiveStagePerTask',
  // Every worker runs on Claude Code (R2); `*` = any role, so the `codex-reviewer` that setup wrote is covered.
  'harnesses',
  'roles.*.harness',
  // Sessions are always on (task-152.1); the routine never restarts a claude to wake it (task-152.3).
  'coordinator.sessions.enabled',
  'routine.minWakeGapMinutes',
  'routine.maxWakesPerDay',
  // Every notification goes out at once (docs/design/autonomy.md, Decision 24).
  'routine.digestAt',
  // The old-config shims (LEGACY_KEYS, before smaller-minions B7) dropped these silently; they still do (task-190).
  // GitHub delivery and issue capabilities (docs/design/autonomy.md Decision 8): capability names hold a dot.
  'intake.github',
  'delivery.provider',
  'delivery.mode',
  'delivery.method',
  'delivery.deleteMergedBranches',
  'delivery.identityMode',
  'delivery.requireIndependentApproval',
  'delivery.requiredChecksConfigured',
  'verification.ciAuthority',
  'verification.ciPendingTimeoutMinutes',
  'verification.testerRequired',
  'verification.qaLabels',
  'capabilities.git.push',
  'capabilities.pr.create',
  'capabilities.pr.review',
  'capabilities.pr.merge',
  'capabilities.external.read',
  'capabilities.external.comment',
  'capabilities.external.changeStatus',
  'capabilities.external.create',
  // The dispatch mode (Decision 10) and its barrier.
  'dispatch.mode',
  'coordinator.contextReset.barrierTokens',
  // Short-lived keys of the autonomy work (#21).
  'execution.maxRebaseCycles',
  'routine.maxBaseUpdatesPerTask',
];

/** Whether `key` (dotted) is a removed key or lies below one. */
export const isRemovedKey = (key: string) => {
  const segs = key.split('.');
  return REMOVED_KEYS.some((k) => k.split('.').every((s, i) => s === segs[i] || (s === '*' && segs[i] !== undefined)));
};

/**
 * Deletes the dotted path `segs` from `obj`. A key may hold dots itself (capability names such as `pr.merge`), so every
 * split of the path is tried: `capabilities.pr.merge` removes `capabilities["pr.merge"]` (and `capabilities.pr.merge`).
 */
function dropPath(obj: Obj, segs: string[]): void {
  if (segs[0] === '*') { for (const v of Object.values(obj)) if (isObj(v)) dropPath(v, segs.slice(1)); return; }
  for (let i = 1; i <= segs.length; i++) {
    const k = segs.slice(0, i).join('.');
    if (i === segs.length) delete obj[k];
    else if (isObj(obj[k])) dropPath(obj[k], segs.slice(i));
  }
}

/** Warned once per process: a config layer still holds the `container` section (Docker settings). */
export const CONTAINER_SECTION_WARNING = 'the `container` settings section is ignored (agents no longer run in Docker); delete it from the config file.';
let containerWarned = false;

/** A copy of a config (or a layer of one) without REMOVED_KEYS. Anything that is not an object is returned as is. */
export function dropRemovedKeys(raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  if (raw.container !== undefined && !containerWarned) {
    containerWarned = true;
    process.stderr.write(`warning: ${CONTAINER_SECTION_WARNING}\n`);
  }
  const out = structuredClone(raw);
  for (const key of REMOVED_KEYS) dropPath(out, key.split('.'));
  return out;
}

/** Strict schema parse (after dropRemovedKeys) + cross-field checks. Throws INVALID_CONFIG listing dotted paths. */
export function validateConfig(raw: unknown, source?: string): MinionsConfig {
  const r = MinionsConfigSchema.safeParse(dropRemovedKeys(raw));
  if (!r.success) throw invalidConfig(zodIssues(r.error.issues), source);
  const issues = crossFieldIssues(r.data);
  if (issues.length) throw invalidConfig(issues, source);
  return r.data;
}

export type Source = 'default' | 'project' | 'local' | 'control' | 'session';
export interface EffectiveConfig { config: MinionsConfig; provenance: Record<string, Source> }
export interface ResolveInput {
  defaults: MinionsConfig;
  project?: unknown;
  local?: unknown;
  /** In-memory, non-persistent; may only narrow. */
  session?: unknown;
  /** Labels used in error messages (e.g. file paths). */
  sources?: Partial<Record<Source, string>>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Leaves: non-objects, arrays, and individual capability entries. */
function walk(v: unknown, path: string[], fn: (path: string[], v: unknown) => void): void {
  if (isObj(v) && !(path.length === 2 && path[0] === 'capabilities')) {
    for (const [k, x] of Object.entries(v)) walk(x, [...path, k], fn);
  } else if (path.length) fn(path, v);
}

/** Deep merge; arrays and capability entries replace. Records provenance for overlay leaves. */
function overlay(base: Obj, raw: unknown, source: Source, prov: Record<string, Source>, label: string): Obj {
  if (raw === undefined) return base;
  if (!isObj(raw)) throw invalidConfig([{ path: '', message: 'must be a JSON object' }], label);
  const layer = dropRemovedKeys(raw) as Obj;
  const out = structuredClone(base);
  walk(layer, [], (path, v) => {
    let cur: Obj = out;
    for (const k of path.slice(0, -1)) {
      if (!isObj(cur[k])) cur[k] = {};
      cur = cur[k] as Obj;
    }
    cur[path.at(-1)!] = structuredClone(v);
    // Drop provenance of anything the new leaf replaced.
    const key = path.join('.');
    for (const p of Object.keys(prov)) if (p.startsWith(key + '.')) delete prov[p];
    prov[key] = source;
  });
  syncEngineerAlias(out, layer, source, prov);
  return out;
}

/**
 * execution.maxEngineers is an alias of execution.maxByRole.engineer: a layer that sets only one of them
 * replaces the other one inherited from lower layers, so e.g. a project that writes maxByRole.engineer is not
 * contradicted by the maxEngineers of the defaults. Within one layer both may be set; validation then
 * requires them to agree.
 */
function syncEngineerAlias(out: Obj, layer: Obj, source: Source, prov: Record<string, Source>): void {
  const ex = isObj(layer.execution) ? layer.execution : undefined;
  if (!ex || !isObj(out.execution)) return;
  const byRole = isObj(ex.maxByRole) ? ex.maxByRole : undefined;
  const setsAlias = ex.maxEngineers !== undefined, setsByRole = byRole?.engineer !== undefined;
  if (setsAlias === setsByRole) return;
  const outEx = out.execution as Obj;
  if (setsAlias && isObj(outEx.maxByRole) && outEx.maxByRole.engineer !== undefined) {
    outEx.maxByRole = { ...outEx.maxByRole, engineer: ex.maxEngineers };
    prov['execution.maxByRole.engineer'] = source;
  } else if (setsByRole && outEx.maxEngineers !== undefined) {
    outEx.maxEngineers = byRole!.engineer;
    prov['execution.maxEngineers'] = source;
  }
}

const json = (v: unknown) => JSON.stringify(v);
const asObj = (r: CapabilityRule) => (typeof r === 'string' ? { effect: r, rules: [] } : { effect: r.effect, rules: r.rules ?? [] });

/** Denials from the project layer must survive config.local.json. */
function checkDenyPreserved(project: MinionsConfig, merged: MinionsConfig, label: string): void {
  for (const cap of CAPABILITIES) {
    const p = asObj(project.capabilities[cap]), m = asObj(merged.capabilities[cap]);
    const lost = (p.effect === 'deny' && m.effect !== 'deny') ||
      p.rules.some((r) => r.effect === 'deny' && !m.rules.some((x) => json(x) === json(r)));
    if (lost) {
      throw new MinionsError('POLICY_DENIED', `capabilities.${cap}: ${label} cannot remove a deny set by project configuration.`,
        'Change the project configuration explicitly to lift a denial.', { path: `capabilities.${cap}` });
    }
    // Project role columns (roles.<r>.capabilities and their defaults) are denials too.
    for (const role of registeredRoleNames(project)) {
      if (can(project, cap, { role }) === 'deny' && can(merged, cap, { role }) !== 'deny') {
        throw new MinionsError('POLICY_DENIED', `roles.${role}: ${label} cannot lift the deny of ${cap} set by project configuration.`,
          'Change the project configuration explicitly to lift a denial.', { path: `roles.${role}.capabilities.${cap}` });
      }
    }
  }
}

const widen = (path: string, why: string) => new MinionsError('POLICY_DENIED',
  `${path}: session override would widen policy (${why}).`, 'Session overrides may only narrow; persistent expansion needs a config change.', { path });

/** Applies session overrides to a resolved config, rejecting anything that would widen it. */
function applySession(base: MinionsConfig, session: unknown, prov: Record<string, Source>): MinionsConfig {
  if (!isObj(session)) throw invalidConfig([{ path: '', message: 'must be an object' }], 'session overrides');
  const out = structuredClone(base) as MinionsConfig;
  walk(session, [], (segs, v) => {
    const path = segs.join('.');
    const [head, key] = segs;
    const num = (cur: number) => {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw invalidConfig([{ path, message: 'must be a positive integer' }], 'session overrides');
      if (v > cur) throw widen(path, `${v} > ${cur}`);
      return v;
    };
    const onlyTrue = (cur: boolean) => { if (v !== true && v !== cur) throw widen(path, 'cannot disable'); return cur || v === true; };
    if (head === 'capabilities' && segs.length === 2) {
      const cap = key as Capability;
      if (!(CAPABILITIES as readonly string[]).includes(cap)) throw invalidConfig([{ path, message: 'unknown capability' }], 'session overrides');
      const parsed = CapabilityRuleSchema.safeParse(v);
      if (!parsed.success || typeof parsed.data !== 'string') throw invalidConfig([{ path, message: 'session overrides must be a plain effect (allow|ask|deny)' }], 'session overrides');
      const cur = asObj(out.capabilities[cap]);
      if (strictness(parsed.data) < strictness(cur.effect)) throw widen(path, `${parsed.data} over ${cur.effect}`);
      const e = parsed.data;
      // Raise every rule to at least the override so role/path rules cannot stay looser.
      out.capabilities[cap] = cur.rules.length ? { effect: stricter(cur.effect, e), rules: cur.rules.map((r) => ({ ...r, effect: stricter(r.effect, e) })) } : stricter(cur.effect, e);
    } else if (path === 'execution.maxEngineers') {
      // Alias of maxByRole.engineer: narrow both so they keep agreeing; unset = bounded by maxActiveTasks.
      const n = num(roleLimit(out, ENGINEER_ROLE) ?? out.execution.maxActiveTasks);
      out.execution.maxEngineers = n;
      if (out.execution.maxByRole?.[ENGINEER_ROLE] !== undefined) out.execution.maxByRole[ENGINEER_ROLE] = n;
    } else if (head === 'execution' && key === 'maxByRole' && segs.length === 3) {
      const role = segs[2]!;
      const n = num(roleLimit(out, role) ?? out.execution.maxActiveTasks);
      out.execution.maxByRole = { ...out.execution.maxByRole, [role]: n };
      if (role === ENGINEER_ROLE && out.execution.maxEngineers !== undefined) out.execution.maxEngineers = n;
    } else if (head === 'execution' && segs.length === 2 && key !== 'maxByRole' && key! in out.execution) {
      const k = key as 'maxActiveTasks' | 'maxRepairCyclesBeforeReplan' | 'attemptMaxTurns';
      out.execution[k] = num(out.execution[k]);
    } else if (path === 'models.allowed') {
      if (!Array.isArray(v) || !v.length || !v.every((m) => out.models.allowed.includes(m))) throw widen(path, 'not a subset of allowed models');
      out.models.allowed = v as string[];
    } else if (path === 'models.default') {
      if (typeof v !== 'string' || !base.models.allowed.includes(v)) throw widen(path, `"${String(v)}" is not an allowed model`);
      out.models.default = v;
    } else if (path === 'intake.startReady') {
      if (v !== false && v !== base.intake.startReady) throw widen(path, 'cannot enable');
      out.intake.startReady = v as boolean;
    } else if (path === 'intake.scope.requiredLabels') {
      if (!Array.isArray(v) || !base.intake.scope.requiredLabels.every((l) => v.includes(l))) throw widen(path, 'must keep existing required labels');
      out.intake.scope.requiredLabels = v as string[];
    } else if (path === 'verification.reviewerRequired') {
      out.verification.reviewerRequired = onlyTrue(base.verification.reviewerRequired);
    } else if (path === 'sensitivePaths') {
      if (!Array.isArray(v) || !base.sensitivePaths.every((p) => v.includes(p))) throw widen(path, 'must keep existing sensitive paths');
      out.sensitivePaths = v as string[];
    } else if (path === 'communication.progress') {
      out.communication.progress = v as MinionsConfig['communication']['progress'];
    } else {
      throw new MinionsError('INVALID_CONFIG', `${path}: not a session-overridable setting.`,
        'Change it in the project configuration instead.', { path });
    }
    for (const p of Object.keys(prov)) if (p === path || p.startsWith(path + '.')) delete prov[p];
    if (head === 'capabilities') prov[path] = 'session';
    else walk({ [segs.at(-1)!]: v }, segs.slice(0, -1), (s) => (prov[s.join('.')] = 'session'));
  });
  return validateConfig(out, 'session overrides');
}

/**
 * The choices that drop the agents' last local boundary (no permission prompts at all, no host sandbox, SSH hosts) are the
 * owner's alone: the project layer may be committed to the repository, so only config.local.json may make them.
 */
function checkHostOnlyChoices(project: MinionsConfig, label: string): void {
  if (project.coordinator?.permissionMode === 'bypassPermissions') {
    throw new MinionsError('POLICY_DENIED', `coordinator.permissionMode: ${label} cannot select bypassPermissions.`,
      'Set it in the host-only config.local.json: `minions settings set coordinator.permissionMode bypassPermissions`.', { path: 'coordinator.permissionMode' });
  }
  if (project.coordinator?.sandbox === false) {
    throw new MinionsError('POLICY_DENIED', `coordinator.sandbox: ${label} cannot turn the host sandbox off.`,
      'Set it in the host-only config.local.json: `minions settings set coordinator.sandbox false`.', { path: 'coordinator.sandbox' });
  }
  if (project.coordinator?.allowedDomains?.length) {
    throw new MinionsError('POLICY_DENIED', `coordinator.allowedDomains: ${label} cannot open network hosts to sandboxed commands.`,
      'Set it in the host-only config.local.json: `minions settings set coordinator.allowedDomains <host>`.', { path: 'coordinator.allowedDomains' });
  }
  if (project.coordinator?.unsandboxedCommands?.length) {
    throw new MinionsError('POLICY_DENIED', `coordinator.unsandboxedCommands: ${label} cannot run agent commands outside the sandbox.`,
      'Set it in the host-only config.local.json: `minions settings set coordinator.unsandboxedCommands "<pattern>"`.', { path: 'coordinator.unsandboxedCommands' });
  }
  if (project.coordinator?.sshHosts?.length) {
    throw new MinionsError('POLICY_DENIED', `coordinator.sshHosts: ${label} cannot let agent commands reach SSH hosts.`,
      'Set it in the host-only config.local.json: `minions settings set coordinator.sshHosts <user@host>`.', { path: 'coordinator.sshHosts' });
  }
}

/**
 * A resolved config with the coordinator's control overlay on top (docs/design/autonomy.md Decision 3). The runtime
 * applies it to the config the host resolved; it is trusted like the local layer but without the deny-preservation
 * check (the owner gave the coordinator full control).
 */
export function applyControl(base: MinionsConfig, control: unknown, label = 'control overlay', prov: Record<string, Source> = {}): MinionsConfig {
  if (control === undefined) return base;
  return validateConfig(overlay(base as unknown as Obj, control, 'control', prov, label), label);
}

/** defaults < project < local < session (the runtime adds control, applyControl). Returns the validated config with per-leaf provenance. */
export function resolve(input: ResolveInput): EffectiveConfig {
  const label = (s: Source) => input.sources?.[s] ?? `${s} configuration`;
  const prov: Record<string, Source> = {};
  walk(input.defaults, [], (p) => (prov[p.join('.')] = 'default'));
  let merged = overlay(input.defaults as unknown as Obj, input.project, 'project', prov, label('project'));
  const project = validateConfig(merged, label('project'));
  checkHostOnlyChoices(project, label('project'));
  merged = overlay(merged, input.local, 'local', prov, label('local'));
  let config = validateConfig(merged, input.local === undefined ? label('project') : label('local'));
  if (input.local !== undefined) checkDenyPreserved(project, config, label('local'));
  if (input.session !== undefined) config = applySession(config, input.session, prov);
  return { config, provenance: prov };
}
