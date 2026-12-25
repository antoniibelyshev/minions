// task-33.5: the deterministic model suggestion of `work next` (docs/design/roles-and-workflows.md D12).
import { describe, expect, it } from 'vitest';
import { suggestModel, type ModelInput } from '../src/config/models.js';
import type { MinionsConfig } from '../src/config/schema.js';

type Models = MinionsConfig['models'];
const cfg = (over: Partial<Models> = {}): Pick<MinionsConfig, 'models'> => ({ models: { default: 'sonnet', allowed: ['sonnet', 'opus', 'haiku'], selection: 'coordinator', ...over } });
const gate = (over: Partial<ModelInput> = {}): ModelInput => ({ contract: 'gate', labels: [], deepVariant: false, ...over });
const producer = (over: Partial<ModelInput> = {}): ModelInput => ({ contract: 'producer', labels: [], deepVariant: true, ...over });

const fullId = { default: 'claude-opus-5-5', allowed: ['claude-opus-5-5', 'sonnet', 'opus', 'haiku'] };
const high = ['risk:high'];
const low = ['risk:low'];

describe('suggestModel: stage hint > role model > risk rule > default', () => {
  // `agentModel` is what the Agent call passes: null for the default and for the model of the role's definition.
  it.each<[string, ModelInput, Partial<ReturnType<typeof suggestModel>>, Partial<Models>?]>([
    ['no hint, role model or risk: the default', producer(), { model: 'sonnet', agentModel: null, deep: false, rule: 'default' }],
    ['the stage hint wins over the role model and the risk rules',
      producer({ stageModel: 'haiku', roleModel: 'opus', labels: high, repairAfterFailure: true }), { model: 'haiku', agentModel: 'haiku', deep: true, rule: 'stage' }],
    ['the stage hint wins over risk:low', gate({ stageModel: 'opus', labels: low }), { model: 'opus', rule: 'stage' }],
    ['the role model wins over risk:low', gate({ roleModel: 'opus', labels: low }), { model: 'opus', agentModel: null, deep: false, rule: 'role' }],
    ['the role model wins over risk:high', producer({ roleModel: 'haiku', labels: high }), { model: 'haiku', rule: 'role', deep: true }],
    ['a stage hint equal to the role model is omitted', gate({ stageModel: 'opus', roleModel: 'opus' }), { agentModel: null }],
    ['a stage hint unlike the role model is passed', gate({ stageModel: 'sonnet', roleModel: 'opus' }), { agentModel: 'sonnet' }],
    ['risk:high: the strongest alias and the deep variant', producer({ labels: high }), { model: 'opus', agentModel: 'opus', deep: true, rule: 'risk-high' }],
    ['risk:high without a deep variant', gate({ labels: high }), { model: 'opus', agentModel: 'opus', deep: false, rule: 'risk-high' }],
    ['a repair after a failed attempt', producer({ repairAfterFailure: true }), { model: 'opus', agentModel: 'opus', deep: true, rule: 'repair-after-failure' }],
    ['risk:low: the cheapest alias for a gate', gate({ labels: low }), { model: 'haiku', agentModel: 'haiku', deep: false, rule: 'risk-low' }],
    ['risk:low: the cheapest alias for a verifier', gate({ contract: 'verifier', labels: low }), { model: 'haiku', rule: 'risk-low' }],
    ['risk:low: the default for a producer', producer({ labels: low }), { model: 'sonnet', rule: 'default', deep: false }],
    ['an all-hinted workflow counts as risk:low', gate({ contract: 'verifier', allHinted: true }), { model: 'haiku', rule: 'risk-low' }],
    ['risk:high wins over risk:low', gate({ labels: [...low, ...high] }), { model: 'opus', rule: 'risk-high' }],
    ['the strongest allowed alias', gate({ labels: high }), { model: 'sonnet', rule: 'risk-high', agentModel: null }, { allowed: ['sonnet', 'haiku'] }],
    ['the cheapest allowed alias', gate({ labels: low }), { model: 'sonnet', rule: 'risk-low' }, { allowed: ['sonnet', 'opus'] }],
    ['no tiered alias allowed: the default', gate({ labels: high }), { model: 'claude-x-1', agentModel: null, deep: false, rule: 'default' }, { default: 'claude-x-1', allowed: ['claude-x-1', 'fable'] }],
    ['a full model ID default is never passed', producer(), { model: 'claude-opus-5-5', agentModel: null, deep: false, rule: 'default' }, fullId],
    ['an alias beside a full model ID default is passed', gate({ labels: low }), { model: 'haiku', agentModel: 'haiku' }, fullId],
    ['selection fixed: the deep variant is an effort choice and still applies', producer({ labels: high }), { model: 'sonnet', agentModel: null, deep: true, rule: 'fixed' }, { selection: 'fixed' }],
  ])('%s', (_name, input, want, models) => {
    expect(suggestModel(cfg(models), input)).toMatchObject(want);
  });

  it('always the default, omitted in the call, whatever the hint, role model or risk', () => {
    const c = cfg({ selection: 'fixed' });
    for (const x of [producer(), gate({ stageModel: 'haiku' }), gate({ roleModel: 'opus' }), gate({ labels: ['risk:low'] }), gate({ labels: ['risk:high'] }), producer({ repairAfterFailure: true })]) {
      expect(suggestModel(c, x)).toMatchObject({ model: 'sonnet', agentModel: null, rule: 'fixed' });
    }
  });
});
