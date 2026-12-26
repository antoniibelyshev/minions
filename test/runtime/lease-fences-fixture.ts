// A host-runtime layout under a temp root and the worker command buildWorkerCommand produces for a lease in it
// (shared by lease-fences.test.ts, unit tier, and lease-isolation.test.ts, integration tier).
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MinionsConfig } from '../../src/config/schema.js';
import { buildWorkerCommand } from '../../src/runtime/dispatch-launch.js';
import type { HostHardening } from '../../src/runtime/coordinator.js';
import type { LaunchInput } from '../../src/runtime/dispatcher.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { defaults, ownerCheckout } from '../helpers.js';

export const TOKEN = `sk-ant-oat01-${'t'.repeat(40)}`;

/** What `git worktree add` leaves in the owner's git directory. */
export function addWorktree(host: HostHardening, name: string, path: string) {
  const dir = join(host.checkout.gitCommonDir, 'worktrees', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'gitdir'), `${join(path, '.git')}\n`);
}

/** <root> is the minions data root; the project lives at <root>/projects/p (as on the host). */
export function fenceLayout(rootDir: string) {
  const root = realpathSync(rootDir);
  const projectDir = join(root, 'projects', 'p');
  const state = join(projectDir, 'host', 'state');
  const workspace = join(projectDir, 'host', 'workspace');
  const secretsDir = join(projectDir, 'secrets');
  const paths = runtimePaths({
    MINIONS_STATE_DIR: state, MINIONS_WORKSPACE: workspace, MINIONS_SECRETS_DIR: secretsDir,
    MINIONS_CONFIG: join(projectDir, 'runtime', 'config.json'), MINIONS_PLUGIN_DIR: join(projectDir, 'plugin'),
  });
  const host: HostHardening = { home: join(root, 'home'), workspace, state, secretsDir, credentialsDir: join(root, 'credentials'), projectDir, hostRoot: root, checkout: ownerCheckout(join(root, 'home', 'app')) };
  for (const d of [state, paths.results, paths.scratch, join(secretsDir, 'env'), paths.worktrees]) mkdirSync(d, { recursive: true });
  addWorktree(host, 'task-lease-a1', join(paths.worktrees, 'task-lease-a')); // git adds a number when the name was taken
  addWorktree(host, 'task-lease-b', join(paths.worktrees, 'task-lease-b'));
  return { root, projectDir, state, workspace, secretsDir, paths, host };
}
export type FenceLayout = ReturnType<typeof fenceLayout>;

/** The worker command of `leaseId` (claude is never started: the binary and plugin dir are fakes). */
export async function leaseCommand(l: FenceLayout, leaseId: string, o: { sandbox?: boolean } = {}) {
  const worktree = join(l.paths.worktrees, `task-${leaseId}`);
  const scratchDir = join(l.paths.scratch, leaseId);
  mkdirSync(worktree, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  const cfg = (o.sandbox === false ? { ...defaults(), coordinator: { sandbox: false } } : defaults()) as MinionsConfig;
  const input = {
    cfg, timeoutMs: 60_000,
    stage: { launch: { kind: 'agent' }, agentType: 'minions:engineer', agentModel: null, suggestedModel: 'sonnet' },
    claim: { leaseId, briefMarker: `minions-lease: ${leaseId}`, taskId: 'task-1', title: 't', role: 'engineer', attempt: 1, branch: 'b', worktree, expectedHead: 'h', briefCommand: '', scratchDir },
  } as unknown as LaunchInput;
  const cmd = await buildWorkerCommand(input, {
    paths: l.paths, env: {}, method: 'login', host: l.host, hostRuntime: true, readText: async () => TOKEN, permissionModes: ['auto'],
    pluginDir: async () => join(l.projectDir, 'plugin'), claudeBin: '/usr/bin/true',
  });
  const settings = JSON.parse(cmd.argv[cmd.argv.indexOf('--settings') + 1]!) as {
    permissions: { deny: string[] };
    sandbox?: { filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[]; denyWrite: string[] }; network: Record<string, unknown> };
  };
  return { cmd, settings, worktree, scratchDir, configDir: join(l.state, 'run', 'dispatch', 'config', leaseId) };
}
