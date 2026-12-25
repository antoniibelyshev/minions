// The fakes the `minions setup` tests share: scripted prompts, the container runtime, and the two mocked modules (other host tests use `pluginMock` too). Use:
//
//   vi.mock('../../src/plugin/generate.js', async () => (await import('./setup-fakes.js')).pluginMock());
//   vi.mock('../../src/host/publisher-service.js', async (orig) => (await import('./setup-fakes.js')).withFakeService(await orig()));
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as Service from '../../src/host/publisher-service.js';
import type { SetupResult, SetupRuntime } from '../../src/host/setup.js';

/** The host service is installed by every setup run (with or without a remote): never a real launchd / systemd unit here. */
export const withFakeService = (real: typeof Service) => ({ ...real, installPublisherService: async () => ({ action: 'installed', kind: null, path: null, started: true, warnings: [] }) });

/** A plugin generator that writes only the manifest and the two settings the tests look for. */
export const pluginMock = () => ({
  generatePlugin: async (cfg: { delivery: { merge: string }; communication: { channel: string } }, outDir: string) => {
    mkdirSync(join(outDir, '.claude-plugin'), { recursive: true });
    writeFileSync(join(outDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'minions' }) + '\n');
    writeFileSync(join(outDir, 'coordinator.md'), `merge ${cfg.delivery.merge} channel ${cfg.communication.channel}\n`);
    return [];
  },
});

/** Scripted prompts: answers are matched by question prefix; unmatched questions take the default. */
export function scripted(answers: Record<string, string> = {}, secrets: string[] = []) {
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
export function fakeRuntime(kind?: 'docker' | 'host') {
  const state = { running: false, imported: false, coordinator: false };
  const calls: string[] = [];
  const runtime: SetupRuntime = {
    ...(kind ? { kind: async () => kind } : {}),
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

export const step = (r: SetupResult, id: string) => r.steps.find((s) => s.id === id)!;

export function allFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort();
}
