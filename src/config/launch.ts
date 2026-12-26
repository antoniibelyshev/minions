/** How the dispatcher starts a stage: the `launch` entry of `minions work next`. */
import type { ModelSuggestion } from './models.js';
import { DEEP_SUFFIX, type RoleDef } from './roles.js';

export interface Launch {
  kind: 'agent';
  /** The Agent `subagent_type`: `minions:<role>`, or `minions:<role>-deep`. */
  agentType: string;
  /** The Agent call's `model`: null = omit it. */
  agentModel: string | null;
}

/** The launch entry for a stage of `def` with model suggestion `m`. */
export function launchFor(def: Pick<RoleDef, 'name'>, m: ModelSuggestion): Launch {
  return { kind: 'agent', agentType: `minions:${def.name}${m.deep ? DEEP_SUFFIX : ''}`, agentModel: m.agentModel };
}
