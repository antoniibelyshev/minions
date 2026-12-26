import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { APPROVAL_PUBLIC_KEY_NAME } from '../core/approval.js';
import { CLAUDE_HEADLESS_TOKEN_FILE, containerPaths } from '../core/paths.js';
import { npmStoreDir } from './npm-cache.js';
import { rustStoreDir } from './rust-toolchain.js';

/**
 * Where the approval verifier looks when MINIONS_CONFIG is unset: a literal path under /opt/minions, which
 * never exists on the host and is not agent-writable, so verification fails closed. Deliberately not derived
 * from containerPaths() (MINIONS_CONTAINER_ROOT) or any other env var an agent process can set.
 */
export const CONTAINER_CONFIG_DIR = '/opt/minions/config';
export const CONTAINER_APPROVAL_PUBLIC_KEY = `${CONTAINER_CONFIG_DIR}/${APPROVAL_PUBLIC_KEY_NAME}`;

/**
 * Public key verifying host-signed publication approvals: next to the runtime config, which the shim pins via
 * MINIONS_CONFIG. With MINIONS_CONFIG unset it is CONTAINER_APPROVAL_PUBLIC_KEY (fails closed, see above).
 */
export function approvalPublicKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  if (!env.MINIONS_CONFIG) return CONTAINER_APPROVAL_PUBLIC_KEY;
  return join(dirname(env.MINIONS_CONFIG), APPROVAL_PUBLIC_KEY_NAME);
}

/**
 * Why no approval public key could be read from `file`, naming the path tried. The host runtime with
 * MINIONS_CONFIG unset falls back to a path that never exists: that is a misconfigured launch (the shim
 * always sets MINIONS_CONFIG), not a missing first approval. Verification fails closed either way; this
 * only makes the reason accurate.
 */
export function missingApprovalKeyReason(file: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.MINIONS_RUNTIME === 'host' && !env.MINIONS_CONFIG) {
    return `no approval public key at ${file}: this is the host runtime but MINIONS_CONFIG is unset, so the verifier fell back to a path that does not exist; ` +
      'start the host runtime through `minions start` (its shim sets MINIONS_CONFIG to the runtime config dir that holds the key)';
  }
  return `no approval public key at ${file} (the host writes it on the first \`minions work approve\`)`;
}

/** The read-only node_modules copies the workers' worktrees link to (shared-deps.ts); no agent may write there. */
export const sharedDepsDir = (projectDir: string) => join(projectDir, 'host', 'deps');

/**
 * Agent runtime paths. Defaults are the container paths; the environment overrides them, which is how
 * the host runtime (MINIONS_RUNTIME=host, no Docker) points the same code at <project>/host/...:
 * MINIONS_STATE_DIR (/state), MINIONS_WORKSPACE (/workspace), MINIONS_CONFIG (effective config),
 * MINIONS_SECRETS_DIR (/opt/minions/secrets), MINIONS_PLUGIN_DIR (/opt/minions/plugin) and
 * MINIONS_TMUX_SOCKET (dedicated `tmux -L` server; unset = default server) and MINIONS_SCRATCH_DIR
 * (scratch root, default the container TMPDIR). Tests use them too.
 */
export function runtimePaths(env: NodeJS.ProcessEnv = process.env) {
  const c = containerPaths();
  const state = env.MINIONS_STATE_DIR || c.state;
  const workspace = env.MINIONS_WORKSPACE || c.workspace;
  const secretsDir = env.MINIONS_SECRETS_DIR || c.secretsDir;
  const pluginDir = env.MINIONS_PLUGIN_DIR || c.pluginDir;
  // Host runtime: <MINIONS_HOME>/projects/<id> (the channel server's state dir and shim live under it).
  const hostProjectDir = env.MINIONS_RUNTIME === 'host' && env.MINIONS_PROJECT_DIR && isAbsolute(env.MINIONS_PROJECT_DIR) ? env.MINIONS_PROJECT_DIR : null;
  // Scratch root: the container's TMPDIR on the cache volume. A redirected state dir (host runtime,
  // tests) keeps it inside that state dir (<state>/cache/tmp), never in the container path.
  const tmp = env.MINIONS_SCRATCH_DIR || (env.MINIONS_STATE_DIR ? join(state, 'cache', 'tmp') : c.scratch);
  return {
    state,
    db: join(state, 'minions.db'),
    backlog: join(state, 'backlog'),
    notes: join(state, 'notes'),
    /** Stored worker briefs (`work claim` writes, `work brief` reads). */
    briefs: join(state, 'briefs'),
    /** Submitted worker results (`work submit` writes, `work record --submitted` reads). */
    results: join(state, 'results'),
    import: join(state, 'import'),
    exports: join(state, 'exports'),
    logs: join(state, 'logs'),
    /** Disk-backed, exec-allowed scratch root (the container's TMPDIR; MINIONS_SCRATCH_DIR overrides). */
    tmp,
    /** Per-lease scratch dirs `<scratch>/<leaseId>`: created at claim, removed when the lease ends and on coordinator start. */
    scratch: join(tmp, 'leases'),
    /** The minions-owned TMPDIR root the start-time stale sweep may clean: only the default, never an overridden (possibly shared) MINIONS_SCRATCH_DIR. */
    tmpRoot: env.MINIONS_SCRATCH_DIR ? undefined : tmp,
    /**
     * Per-task artifacts dirs `<artifacts>/<taskId>` (./artifacts.ts), next to the scratch root: <state>/cache/artifacts on
     * the host, open to workers and never swept with the scratch. Like tmpRoot, not beside an overridden MINIONS_SCRATCH_DIR.
     */
    artifacts: env.MINIONS_SCRATCH_DIR ? undefined : join(dirname(tmp), 'artifacts'),
    /** Flag file present while a drain is requested (`minions pause --drain`); the worker drain hook tests only for it. */
    drainFlag: join(state, 'run', 'drain'),
    /** Host runtime: MINIONS_LOG_DIR (<project>/host/logs) keeps the unsandboxed hooks' log out of agent-writable dirs. */
    hooksLog: join(env.MINIONS_LOG_DIR || join(state, 'logs'), 'hooks.log'),
    workspace,
    repo: join(workspace, 'repo'),
    worktrees: join(workspace, 'worktrees'),
    review: join(workspace, 'review'),
    /** The local integrator's persistent detached worktree (never /workspace/repo; src/runtime/integrator.ts). */
    integration: join(workspace, 'integration'),
    /** The dispatcher's detached verification worktree (the verify step and the periodic run; src/runtime/verify-step.ts). */
    verify: join(workspace, 'verify'),
    /** Host runtime: see sharedDepsDir (null elsewhere: every worktree installs its own). */
    sharedDeps: hostProjectDir ? sharedDepsDir(hostProjectDir) : null,
    /** The Rust toolchains of gate runs and jobs; the project directory as hostHardeningFromEnv finds it. */
    rustStore: rustStoreDir(env.MINIONS_PROJECT_DIR || join(state, '..', '..')),
    /** The npm download cache of gate runs. */
    npmStore: npmStoreDir(env.MINIONS_PROJECT_DIR || join(state, '..', '..')),
    configJson: env.MINIONS_CONFIG || c.configJson,
    /** Public key verifying host-signed publication approvals (see approvalPublicKeyPath). */
    approvalPublicKey: approvalPublicKeyPath(env),
    pluginDir,
    secretsDir,
    telegramTokenFile: join(secretsDir, 'telegram-bot-token'),
    apiKeyFile: join(secretsDir, 'anthropic-api-key'),
    /** Headless Claude token (login method) for `minions coordinator live-run` (src/runtime/headless.ts). */
    claudeHeadlessTokenFile: join(secretsDir, CLAUDE_HEADLESS_TOKEN_FILE),
    tmuxSocket: env.MINIONS_TMUX_SOCKET || null,
    /** The channel server's state dir (TELEGRAM_STATE_DIR, else CLAUDE_CONFIG_DIR/channels/telegram; the host runtime: its own dir). */
    /**
     * User-scope Claude Code settings the coordinator's claude reads (CLAUDE_CONFIG_DIR/settings.json).
     * runCoordinator turns the Telegram plugin off here (task-51: only the coordinator launch enables it).
     * Like the scratch root, a redirected state dir without CLAUDE_CONFIG_DIR (tests) keeps it inside
     * that state dir, so a test never edits the real ~/.claude/settings.json.
     */
    claudeUserSettings: join(env.CLAUDE_CONFIG_DIR || (env.MINIONS_STATE_DIR ? join(state, 'claude') : env.MINIONS_RUNTIME === 'host' ? join(homedir(), '.claude') : c.claudeHome), 'settings.json'),
    /**
     * Host runtime (task-6): the minions channel server's own per-project dir, <project>/host/claude/channels/telegram,
     * never the owner's ~/.claude (their own plugin's access.json and bot.pid). It is under the minions data root, so
     * sandboxed commands can neither read nor write it (hostSettings).
     */
    telegramStateDir: env.TELEGRAM_STATE_DIR || (hostProjectDir ? join(hostProjectDir, 'host', 'claude', 'channels', 'telegram')
      : join(env.CLAUDE_CONFIG_DIR || (env.MINIONS_RUNTIME === 'host' ? join(homedir(), '.claude') : c.claudeHome), 'channels', 'telegram')),
    /** Host runtime: the `minions` shim that starts the channel server (null elsewhere). */
    minionsShim: hostProjectDir ? join(hostProjectDir, 'host', 'bin', 'minions') : null,
    /** Written by `minions coordinator run`: what the running coordinator was launched with (no secrets). */
    coordinatorLaunch: join(state, 'coordinator-launch.json'),
    /** Written by the terminal session's SessionStart hook: the launch that got past Claude Code's startup prompts (src/runtime/coordinator-ready.ts). */
    coordinatorReady: join(state, 'coordinator-ready.json'),
    /** Present while the terminal session is in a turn (its UserPromptSubmit and Stop hooks; src/runtime/coordinator-ready.ts). */
    coordinatorBusy: join(state, 'coordinator-busy.json'),
    /** CLAUDE_CONFIG_DIR of the last coordinator launch; on the host next to telegramStateDir, where sandboxed commands cannot write. */
    coordinatorConfigDir: hostProjectDir ? join(hostProjectDir, 'host', 'claude', 'coordinator-config-dir.json') : join(state, 'coordinator-config-dir.json'),
    /** Written by `minions coordinator run` when it exits (code, signal, error; no secrets). Read by a detached start. */
    coordinatorExit: join(state, 'coordinator-exit.json'),
    /** The coordinator's context-reset handoff (`minions coordinator handoff`; capped, redacted, replaced on each write). */
    coordinatorHandoff: join(state, 'coordinator-handoff.json'),
    coordinatorPrompt: join(pluginDir, 'coordinator.md'),
  };
}
export type RuntimePaths = ReturnType<typeof runtimePaths>;
