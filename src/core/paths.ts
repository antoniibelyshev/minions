import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MinionsError } from './errors.js';

/**
 * Host data root. MINIONS_HOME overrides (tests). macOS: ~/Library/Application Support/Minions.
 * Linux and others: $XDG_DATA_HOME/minions, or ~/.local/share/minions when XDG_DATA_HOME is unset,
 * empty or relative (the XDG Base Directory spec says relative values must be ignored). Everything
 * (registry, host-wide defaults, projects, credential file store) stays under this one root;
 * XDG_CONFIG_HOME is deliberately not used, so a project's state is never split across two trees.
 */
export function hostRoot(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = homedir()): string {
  if (env.MINIONS_HOME) return env.MINIONS_HOME;
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Minions');
  const xdg = env.XDG_DATA_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, '.local', 'share'), 'minions');
}

export const registryPath = () => join(hostRoot(), 'registry.json');
/** Host-wide defaults applied to new projects at init (e.g. { claudeAuth }). */
export const defaultsPath = () => join(hostRoot(), 'defaults.json');
/** Host credential store for the file backend (0700 dirs, 0600 files). Never mounted into a container. */
export const credentialStoreDir = () => join(hostRoot(), 'credentials');
export const credentialStoreFile = (projectId: string, name: string) => join(credentialStoreDir(), projectId, name);
export const projectDir = (projectId: string) => join(hostRoot(), 'projects', projectId);
/** Host-only, never mounted: the CLI backups `minions upgrade` keeps (src/host/cli-backup.ts). */
export const managerDir = () => join(hostRoot(), 'manager');
/**
 * Host-only, never mounted, under the host runtime's sandbox read deny: the host publisher (docs/design/autonomy.md
 * Decision 17): its bot token reference, pending approval prompts, Telegram offset, heartbeat and service record.
 * The token itself is in the credential store (`<root>/credentials/publisher/` for the file backend).
 */
export const publisherDir = () => join(hostRoot(), 'publisher');
export function publisherPaths() {
  const dir = publisherDir();
  return {
    dir,
    credentialJson: join(dir, 'credential.json'),
    stateJson: join(dir, 'state.json'),
    heartbeatJson: join(dir, 'heartbeat.json'),
    serviceJson: join(dir, 'service.json'),
    offsetJson: join(dir, 'telegram-offset.json'),
    logFile: join(dir, 'publisher.log'),
    lock: join(dir, 'lock'),
  };
}

/**
 * File name of the headless Claude token in the secrets dir: a `claude setup-token` OAuth token (or an Anthropic API
 * key) the owner stores with `minions auth set login --headless-token`, for headless runs in a fresh CLAUDE_CONFIG_DIR.
 */
export const CLAUDE_HEADLESS_TOKEN_FILE = 'claude-headless-token';

export function projectPaths(projectId: string) {
  const dir = projectDir(projectId);
  return {
    dir,
    projectJson: join(dir, 'project.json'),
    configJson: join(dir, 'config.json'),
    configLocalJson: join(dir, 'config.local.json'),
    manifestJson: join(dir, 'manifest.json'),
    journalJson: join(dir, 'journal.json'),
    composeYaml: join(dir, 'compose.yaml'),
    runtimeDir: join(dir, 'runtime'),
    runtimeConfigJson: join(dir, 'runtime', 'config.json'),
    /** Public half of the host-held approval signing key (read-only for agents; see src/host/approvals.ts). */
    approvalPublicKey: join(dir, 'runtime', 'approval-public-key.pem'),
    pluginDir: join(dir, 'plugin'),
    exportsDir: join(dir, 'exports'),
    /** Host-only credential references (never mounted). */
    credentialsJson: join(dir, 'credentials.json'),
    /**
     * Host-provisioned secret files (dir 0700, files 0600), bind-mounted read-only as a directory at
     * /opt/minions/secrets: the Claude key copy plus the materialized Telegram token and Codex key.
     */
    secretsDir: join(dir, 'secrets'),
    apiKeyFile: join(dir, 'secrets', 'anthropic-api-key'),
    telegramTokenFile: join(dir, 'secrets', 'telegram-bot-token'),
    codexKeyFile: join(dir, 'secrets', 'codex-api-key'),
    /** Headless Claude token (`claude setup-token`, login method) for `minions coordinator live-run`; materialized like the others. */
    claudeHeadlessTokenFile: join(dir, 'secrets', CLAUDE_HEADLESS_TOKEN_FILE),
    /** Non-secret record of the last key refresh (time, redacted error). */
    authStateJson: join(dir, 'auth-state.json'),
    logsDir: join(dir, 'logs'),
    /** Host runtime (no Docker) only: the agents' own clone, state, and PATH shims. */
    hostDir: join(dir, 'host'),
  };
}

/**
 * Host runtime layout (`runtime: "host"` in project.json). The agents never work in the user's
 * checkout: they get a separate clone under <project>/host/workspace, seeded from a Git bundle of the
 * base branch exactly like the container workspace.
 */
export function hostRuntimePaths(projectId: string) {
  const root = join(projectDir(projectId), 'host');
  return {
    root,
    workspace: join(root, 'workspace'),
    repo: join(root, 'workspace', 'repo'),
    state: join(root, 'state'),
    /** Tool caches (npm, XDG, corepack, pip, ...) of the agents: inside the state dir, never ~/.npm or ~/.cache. */
    cache: join(root, 'state', 'cache'),
    /**
     * Bundle transfer dirs owned by the host CLI (not agent-writable: the sandbox may write only the
     * workspace and state): bundles are never copied through a path an agent could swap for a symlink.
     */
    transfer: join(root, 'transfer'),
    import: join(root, 'transfer', 'import'),
    exports: join(root, 'transfer', 'exports'),
    /** Logs written by unsandboxed hook processes (MINIONS_LOG_DIR); outside the agent-writable dirs. */
    logs: join(root, 'logs'),
    /** PATH shim: `minions` (pins the runtime environment). */
    bin: join(root, 'bin'),
    minionsShim: join(root, 'bin', 'minions'),
    /**
     * Dedicated tmux server socket name (`tmux -L`), so the user's own tmux server is never touched.
     * tmux keeps it in its private per-user directory (/tmp/tmux-<uid>, 0700, ownership-checked);
     * sandboxed commands get no Unix sockets and no access to that directory (see hostSettings). A
     * `-S <project>/host/...` socket is not used: that path exceeds the 104-byte macOS socket path limit.
     */
    tmuxSocket: `minions-${shortId(projectId)}`,
  };
}

/** Shared-install files inside the repository. */
export function repoPaths(repoPath: string) {
  const dir = join(repoPath, '.minions');
  return { dir, configJson: join(dir, 'config.json'), readme: join(dir, 'README.md') };
}

/** Container paths; MINIONS_CONTAINER_ROOT prefixes them (tests only). */
export function containerPaths(root = process.env.MINIONS_CONTAINER_ROOT ?? '') {
  const p = (s: string) => root + s;
  return {
    pluginDir: p('/opt/minions/plugin'),
    coordinatorPrompt: p('/opt/minions/plugin/coordinator.md'),
    configDir: p('/opt/minions/config'),
    secretsDir: p('/opt/minions/secrets'),
    telegramTokenFile: p('/opt/minions/secrets/telegram-bot-token'),
    /** OpenAI API key for Codex process workers; read only by the process runner (agent-runtimes D5). */
    codexKeyFile: p('/opt/minions/secrets/codex-api-key'),
    /** Host-provisioned Claude key (api-key/helper methods), read by the in-container apiKeyHelper. */
    apiKeyFile: p('/opt/minions/secrets/anthropic-api-key'),
    /** Headless Claude token (login method), read only by `minions coordinator live-run`, passed to its claude in env. */
    claudeHeadlessTokenFile: p(`/opt/minions/secrets/${CLAUDE_HEADLESS_TOKEN_FILE}`),
    configJson: p('/opt/minions/config/config.json'),
    /** Public key that verifies host-signed publication approvals (the private key never enters the container). */
    approvalPublicKey: p('/opt/minions/config/approval-public-key.pem'),
    projectJson: p('/opt/minions/config/project.json'),
    workspace: p('/workspace'),
    repo: p('/workspace/repo'),
    worktrees: p('/workspace/worktrees'),
    review: p('/workspace/review'),
    state: p('/state'),
    db: p('/state/minions.db'),
    backlog: p('/state/backlog'),
    notes: p('/state/notes'),
    import: p('/state/import'),
    exports: p('/state/exports'),
    claudeHome: p('/home/node/.claude'),
    cache: p('/home/node/.cache'),
    /**
     * Disk-backed scratch dir (TMPDIR) on the cache volume: exec-allowed (the /tmp and /home/node tmpfs
     * mounts are noexec), outside every git checkout, and not counted against the container memory limit.
     */
    scratch: p('/home/node/.cache/tmp'),
    /** Official Telegram plugin state (access.json, .env, pairing codes); owned by the plugin. */
    telegramStateDir: p('/home/node/.claude/channels/telegram'),
  };
}
export const CONTAINER = containerPaths('');

/** In-container path of the Telegram bot token (read-only; read only by `minions coordinator run`). */
export const TELEGRAM_TOKEN_CONTAINER_PATH = CONTAINER.telegramTokenFile;

export const SERVICE_NAME = 'app';
export const shortId = (projectId: string) => projectId.slice(0, 8).toLowerCase();
export const composeProjectName = (projectId: string) => `minions-${shortId(projectId)}`;
export function volumeNames(projectId: string) {
  const b = composeProjectName(projectId);
  return { workspace: `${b}-workspace`, state: `${b}-state`, claude: `${b}-claude`, cache: `${b}-cache`, tools: `${b}-tools` };
}

/**
 * Docker runtime: the persistent tools volume (docs/design/autonomy.md Decision 14). Agents install toolchains into it
 * without root; the image and compose.yaml set these locations, and the worker and verification envs pass them on.
 */
export const TOOLS_DIR = '/opt/tools';
export const TOOLS_ENV = {
  CARGO_HOME: `${TOOLS_DIR}/cargo`,
  RUSTUP_HOME: `${TOOLS_DIR}/rustup`,
  GOPATH: `${TOOLS_DIR}/go`,
  UV_INSTALL_DIR: `${TOOLS_DIR}/bin`,
  UV_TOOL_DIR: `${TOOLS_DIR}/uv/tools`,
  UV_TOOL_BIN_DIR: `${TOOLS_DIR}/bin`,
  UV_PYTHON_INSTALL_DIR: `${TOOLS_DIR}/uv/python`,
} as const;
/** PATH entries of the tools volume. They come after the system directories, so an installed tool never shadows a system one. */
export const TOOLS_PATH = [`${TOOLS_DIR}/bin`, `${TOOLS_DIR}/cargo/bin`, `${TOOLS_DIR}/go/bin`, `${TOOLS_DIR}/goroot/bin`] as const;
/** The container PATH: the base image's, then the tools volume (docker/Dockerfile sets the same value). */
export const CONTAINER_PATH = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin', ...TOOLS_PATH].join(':');
/** `path` with the missing TOOLS_PATH entries appended. */
export function withToolsPath(path: string): string {
  const have = path.split(':').filter(Boolean);
  return [...have, ...TOOLS_PATH.filter((d) => !have.includes(d))].join(':');
}
export const imageTag = (packageVersion: string) => `minions-runtime:${packageVersion}`;

/** Package root (directory with package.json named "minions"), resolved from the running CLI file. */
export function packageRoot(from: string = fileURLToPath(import.meta.url)): string {
  let dir = dirname(from);
  for (;;) {
    const pj = join(dir, 'package.json');
    if (existsSync(pj)) {
      try { if ((JSON.parse(readFileSync(pj, 'utf8')) as { name?: string }).name === 'minions') return dir; } catch { /* keep walking */ }
    }
    const up = dirname(dir);
    if (up === dir) throw new MinionsError('INTERNAL', 'Cannot locate the minions package root.', 'Reinstall minions.');
    dir = up;
  }
}
