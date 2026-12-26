// Config snippets of the harness tests: a Codex block, a gate role, and what validateConfig says about a patch of the defaults.
import { validateConfig } from '../src/config/resolve.js';
import type { MinionsConfig } from '../src/config/schema.js';
import { MinionsError } from '../src/core/errors.js';
import { defaults } from './helpers.js';

export const CODEX = { models: { default: 'gpt-6.1-sol', allowed: ['gpt-6.1-sol', 'gpt-6.1-mini'] } };
export const gate = (over: Record<string, unknown> = {}) => ({ description: 'Second-opinion review.', promptText: 'Review the head.', contract: 'gate', ...over });
export const cfgWith = (patch: Record<string, unknown>): Record<string, unknown> => ({ ...defaults(), ...patch });
/** A config object that skips validateConfig (e.g. a later phase's assignment), as the runtime would hold it. */
export const raw = (patch: Record<string, unknown>): MinionsConfig => cfgWith(patch) as unknown as MinionsConfig;
export function issues(patch: Record<string, unknown>): { path: string; message: string }[] {
  try { validateConfig(cfgWith(patch), 'test'); } catch (e) {
    if (e instanceof MinionsError) return (e.details as { issues: { path: string; message: string }[] }).issues;
    throw e;
  }
  return [];
}
export const paths = (patch: Record<string, unknown>) => issues(patch).map((i) => i.path);
