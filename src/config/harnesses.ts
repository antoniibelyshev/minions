/**
 * Harness ids and phase rules of the process runner (docs/design/agent-runtimes.md D1, D9). Every worker runs on
 * Claude Code: no config can choose another harness (REMOVED_KEYS in ./resolve.ts). What is left here is what the
 * unreachable runner (src/runtime/runner) and the claim rules still need; it goes with them.
 */
import type { MinionsConfig, RoleContract } from './schema.js';

export const HARNESS_IDS = ['claude', 'codex'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
/** Wall clock per process-harness attempt when `harnesses.<id>.timeoutMinutes` is unset (D3.6). */
export const DEFAULT_HARNESS_TIMEOUT_MINUTES = 60;

/** Settings of one process harness; not in the config schema. */
export interface ProcessHarnessConfig { models: { default: string; allowed: string[] }; timeoutMinutes?: number }
export interface HarnessesConfig { codex?: ProcessHarnessConfig; network?: { tcpConnectPorts: number[] } }

export const isHarnessId = (v: unknown): v is HarnessId => typeof v === 'string' && (HARNESS_IDS as readonly string[]).includes(v);
export const isProcessHarness = (id: HarnessId): id is 'codex' => id !== 'claude';

/** The `harnesses.<id>` block of a process harness, or undefined. */
export function harnessBlock(cfg: Pick<MinionsConfig, 'harnesses'>, id: HarnessId): ProcessHarnessConfig | undefined {
  return isProcessHarness(id) ? cfg.harnesses?.[id] : undefined;
}

// ---------------------------------------------------------------------------------------------------------
// Phase rules (D9).

export type PhaseId = '1a' | '1b' | '2';

/** Which roles may run on a process harness: by contract, project roles only or built-ins as well. */
export interface ProcessAllowance { contract: RoleContract; roles: 'project' | 'all' }

export interface PhaseRules {
  id: PhaseId;
  summary: string;
  process: readonly ProcessAllowance[];
  /** Active producer leases on a process harness, squad-wide; null = no cap. Enforced by claim and `work next`. */
  processProducerCap: number | null;
}

/** Phase 1 cap on concurrent process-harness producer leases (D9 option a). */
export const PHASE1_PROCESS_PRODUCER_CAP = 1;

export const PHASE_RULES: Readonly<Record<PhaseId, PhaseRules>> = {
  '1b': {
    id: '1b', summary: 'phase 1, option (b): a process harness only for project gate roles (read-only reviewer pilot, e.g. codex-reviewer)',
    process: [{ contract: 'gate', roles: 'project' }],
    processProducerCap: PHASE1_PROCESS_PRODUCER_CAP,
  },
  '1a': {
    id: '1a', summary: `phase 1, option (a): a process harness for producer roles (at most ${PHASE1_PROCESS_PRODUCER_CAP} active squad-wide) and project gate roles`,
    process: [{ contract: 'producer', roles: 'all' }, { contract: 'gate', roles: 'project' }],
    processProducerCap: PHASE1_PROCESS_PRODUCER_CAP,
  },
  '2': {
    id: '2', summary: 'phase 2: a process harness for producer, verifier and gate roles',
    process: [{ contract: 'producer', roles: 'all' }, { contract: 'verifier', roles: 'all' }, { contract: 'gate', roles: 'all' }],
    processProducerCap: null,
  },
};

/** The phase this build enforces. The owner chose phase 1 option (b) (task-14.2); child tasks switch it. */
export const CURRENT_PHASE: PhaseRules = PHASE_RULES['1b'];

/** Whether `role` may run on harness `id` in `phase`. Claude (in-session) is always allowed for worker roles. */
export function phaseAllows(id: HarnessId, role: { contract: RoleContract; builtin: boolean }, phase: PhaseRules = CURRENT_PHASE): boolean {
  if (!isProcessHarness(id)) return true;
  return phase.process.some((a) => a.contract === role.contract && (a.roles === 'all' || !role.builtin));
}
