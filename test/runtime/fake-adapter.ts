// The test-only `fake` process adapter (docs/design/agent-runtimes.md D10). No config can select it: production
// registers adapters in src/runtime/runner/adapters.ts only; the runner tests inject this one.
import { isAbsolute } from 'node:path';
import { MinionsError } from '../../src/core/errors.js';
import { sumUsage, type ProcessAdapter } from '../../src/runtime/runner/adapter.js';

/**
 * The test harness (D10): `test/fixtures/fake-harness.mjs`, a Node script driven by a scenario file. The
 * scenario is written into the harness home; usage arrives as `{"type":"usage",...}` JSONL on stdout, the final
 * message as `{"type":"final","text":...}`.
 */
export function fakeAdapter(opts: { script: string; scenario: unknown; node?: string; secretEnv?: Record<string, string> }): ProcessAdapter {
  if (!isAbsolute(opts.script)) throw new MinionsError('INTERNAL', 'fake adapter: the script path must be absolute');
  return {
    id: 'fake',
    plan(input) {
      const scenarioFile = `${input.harnessHome}/scenario.json`;
      return {
        argv: [opts.node ?? process.execPath, opts.script],
        env: { FAKE_SCENARIO: scenarioFile, FAKE_ROLE: input.role.name },
        secretEnv: opts.secretEnv ?? {},
        files: [{ path: scenarioFile, content: JSON.stringify(opts.scenario), mode: 0o600 }],
        stdin: input.instructions,
      };
    },
    parseEvent(line) {
      if (!line.startsWith('{')) return null;
      try {
        const e = JSON.parse(line) as { type?: string; input?: number; output?: number; cached?: number; text?: string };
        if (e.type === 'usage' && Number.isFinite(e.input) && Number.isFinite(e.output)) {
          return { usage: { inputTokens: e.input!, outputTokens: e.output!, ...(e.cached ? { cachedInputTokens: e.cached } : {}) } };
        }
        if (e.type === 'final' && typeof e.text === 'string') return { finalMessage: e.text };
      } catch { /* not an event */ }
      return null;
    },
    finalUsage: sumUsage,
  };
}
