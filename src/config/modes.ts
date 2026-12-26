import { DEFAULT_SENSITIVE_PATHS, INDEPENDENT_SENSITIVE_PATHS, defaultCapabilities } from './capabilities.js';
import { MODES, type MinionsConfig, type Mode } from './schema.js';

export interface ModeContext {
  baseBranch: string;
  identity: { name: string; email: string };
  projectId: string;
  packageVersion: string;
}

/** A mode name; undefined otherwise. */
export function toMode(v: unknown): Mode | undefined {
  return (MODES as readonly unknown[]).includes(v) ? v as Mode : undefined;
}

/** Explicit config values of a mode (docs/design/autonomy.md Decision 11). */
export function modeDefaults(mode: Mode, ctx: ModeContext): MinionsConfig {
  const independent = mode === 'independent';
  return {
    schemaVersion: 1,
    configRevision: 1,
    projectId: ctx.projectId,
    packageVersion: ctx.packageVersion,
    mode,
    visibility: independent ? 'shared' : 'private',
    intake: {
      startReady: true,
      scope: { milestone: null, requiredLabels: [], allowedPaths: ['**'] },
    },
    execution: {
      maxActiveTasks: independent ? 3 : 2, maxEngineers: independent ? 2 : 1,
      maxRepairCyclesBeforeReplan: 3, attemptMaxTurns: 80,
    },
    models: { default: 'sonnet', allowed: ['sonnet', 'opus', 'haiku'], selection: 'coordinator' },
    delivery: { merge: independent ? 'auto-when-eligible' : 'disabled' },
    verification: { commands: [], reviewerRequired: true },
    communication: { channel: independent ? 'auto' : 'terminal', progress: 'milestones' },
    budgets: independent ? { taskUsd: 5, dailyUsd: 20 } : { taskUsd: null, dailyUsd: null },
    capabilities: defaultCapabilities(mode),
    sensitivePaths: [...(independent ? INDEPENDENT_SENSITIVE_PATHS : DEFAULT_SENSITIVE_PATHS)],
    architecture: independent ? 'decide' : 'propose',
    git: { baseBranch: ctx.baseBranch, identity: { ...ctx.identity } },
    // coordinator.permissionMode and contextReset stay unset: auto permission mode, routine context resets on.
    ...(independent ? {
      coordinator: { sessions: { threads: true } },
      routine: { enabled: true },
    } : {}),
  };
}
