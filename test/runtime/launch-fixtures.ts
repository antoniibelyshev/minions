// Layouts for the coordinator launch tests: a plugin dir with a coordinator prompt, state and secrets in a temp dir.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimePaths } from '../../src/runtime/paths.js';
import { writeProjectFacts } from '../helpers.js';
import { tmp } from './fixtures.js';

export function layout() {
  const root = tmp('minions-launch-');
  for (const d of ['plugin', 'secrets', 'state']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'plugin', 'coordinator.md'), 'You are the coordinator.');
  return {
    ...runtimePaths({ MINIONS_WORKSPACE: join(root, 'ws'), MINIONS_STATE_DIR: join(root, 'state'), MINIONS_SECRETS_DIR: join(root, 'secrets') }),
    pluginDir: join(root, 'plugin'), coordinatorPrompt: join(root, 'plugin', 'coordinator.md'),
  };
}

/** The host runtime's directories, with process.env pointing at them (the test file puts it back). `token` null: no bot token file. */
export function hostLayout(token: string | null) {
  const root = tmp('minions-host-launch-');
  const project = join(root, 'projects', 'p1');
  const env = {
    MINIONS_RUNTIME: 'host', MINIONS_HOME: root, MINIONS_PROJECT_DIR: project,
    MINIONS_WORKSPACE: join(project, 'host', 'workspace'), MINIONS_STATE_DIR: join(project, 'host', 'state'), MINIONS_SECRETS_DIR: join(project, 'host', 'secrets'),
    MINIONS_CONFIG: join(project, 'runtime', 'config.json'),
  };
  for (const d of [env.MINIONS_WORKSPACE, env.MINIONS_STATE_DIR, env.MINIONS_SECRETS_DIR, join(project, 'host', 'bin'), join(root, 'plugin')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, 'plugin', 'coordinator.md'), 'You are the coordinator.');
  writeProjectFacts(env.MINIONS_CONFIG);
  if (token !== null) writeFileSync(join(env.MINIONS_SECRETS_DIR, 'telegram-bot-token'), token + '\n', { mode: 0o600 });
  for (const k of Object.keys(process.env)) if (k.startsWith('MINIONS_') || k === 'TELEGRAM_STATE_DIR' || k === 'CLAUDE_CONFIG_DIR') delete process.env[k];
  Object.assign(process.env, env);
  return { ...runtimePaths(process.env), pluginDir: join(root, 'plugin'), coordinatorPrompt: join(root, 'plugin', 'coordinator.md') };
}
