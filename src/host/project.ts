// Host-control project record (project.json) and effective-config loading for a registered project.
import { z } from 'zod';
import { modeDefaults, toMode } from '../config/modes.js';
import { resolve, type EffectiveConfig } from '../config/resolve.js';
import { MODES } from '../config/schema.js';
import { MinionsError } from '../core/errors.js';
import { readJson, readJsonIfExists } from '../core/fsutil.js';
import { projectPaths, repoPaths } from '../core/paths.js';
import { VERSION } from '../core/version.js';
import { ClaudeAuthSchema, ClaudeDirSchema } from './auth.js';

/** Docker settings that a project.json of an earlier minions holds: dropped on read, never written. */
const DOCKER_FIELDS = ['imageTag', 'container'] as const;
const withoutDockerFields = (v: unknown) => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
  const out = { ...(v as Record<string, unknown>) };
  for (const k of DOCKER_FIELDS) delete out[k];
  return out;
};

export const ProjectJsonSchema = z.preprocess(withoutDockerFields, z.object({
  version: z.literal(1),
  projectId: z.uuid(),
  repoPath: z.string().min(1),
  gitCommonDir: z.string().min(1),
  visibility: z.enum(['shared', 'private']),
  mode: z.enum(MODES),
  baseBranch: z.string().min(1),
  remoteUrl: z.string().nullable(),
  gitIdentity: z.object({ name: z.string().min(1), email: z.string().min(1) }).strict(),
  /**
   * Claude authorization (host-only; never in shared/repository config, which the strict
   * MinionsConfig schema rejects). Absent = interactive login.
   */
  claudeAuth: ClaudeAuthSchema.optional(),
  /** This project's CLAUDE_CONFIG_DIR for the `login` method, when it differs from the host-wide default (recordClaudeDir). */
  claudeConfigDir: ClaudeDirSchema.optional(),
  /**
   * Agent runtime (host-only, like claudeAuth; docs/design/host-only-runtime.md H2): `init` writes "host", the only
   * runtime. Absent or any other value = not a host project (set up for Docker), which requireHostProject refuses.
   */
  runtime: z.string().optional(),
  /** "checkout": the agents work from the owner's repository and land on minions/<base> (docs/design/minions-server.md). `init` always writes it; absent only in a project set up for Docker. */
  layout: z.literal('checkout').optional(),
  /** Telegram user id allowlisted when the project's bot first starts (from `minions defaults set telegram.owner`). */
  telegramOwner: z.string().regex(/^\d{1,20}$/).optional(),
}).strict());
export type ProjectJson = z.infer<typeof ProjectJsonSchema>;

export type RuntimeKind = 'host';
/** 'host' only for an explicit "host" (H2); null = not a host project (a missing field included), see requireHostProject. */
export const runtimeOf = (p: Pick<ProjectJson, 'runtime'>): RuntimeKind | null => (p.runtime === 'host' ? 'host' : null);

export const DOCKER_RUNTIME_REFUSED = 'This project was set up for Docker, which this minions version no longer supports.';

/**
 * H3: refuses a project that is not a host project (INCOMPATIBLE_RUNTIME). Runs where a command needs the project's
 * runtime; the list of projects, `doctor` and `uninstall` read such a project without it.
 */
export function requireHostProject<P extends Pick<ProjectJson, 'runtime'>>(project: P): P {
  if (runtimeOf(project) !== 'host') throw new MinionsError('INCOMPATIBLE_RUNTIME', DOCKER_RUNTIME_REFUSED);
  return project;
}

export const loadProjectJson = (projectId: string) => readJson(projectPaths(projectId).projectJson, ProjectJsonSchema);
/** loadProjectJson, refusing a project that is not a host project (requireHostProject). */
export const loadHostProject = async (projectId: string) => requireHostProject(await loadProjectJson(projectId));

/** Subset of project.json the runtime may read (runtime/project.json). */
export const runtimeProjectInfo = (p: ProjectJson) => ({
  projectId: p.projectId, visibility: p.visibility, mode: p.mode,
  baseBranch: p.baseBranch, remoteUrl: p.remoteUrl, gitIdentity: p.gitIdentity,
  ...(p.telegramOwner ? { telegramOwner: p.telegramOwner } : {}),
  layout: 'checkout', repoPath: p.repoPath, gitCommonDir: p.gitCommonDir,
});

/** Removes fields that are personal and must not be committed to shared configuration. */
export function sharedConfigView(cfg: Record<string, unknown>): Record<string, unknown> {
  const out = structuredClone(cfg);
  const git = out.git as { identity?: unknown } | undefined;
  if (git) delete git.identity;
  return out;
}

/**
 * Resolves the effective configuration of a registered project:
 * mode defaults (host identity from project.json) < project config < config.local.json.
 */
export async function loadEffectiveConfig(project: ProjectJson): Promise<EffectiveConfig & { sources: Record<string, string> }> {
  const paths = projectPaths(project.projectId);
  const projectFile = projectConfigPath(project);
  const projectRaw = await readJsonIfExists<Record<string, unknown>>(projectFile);
  if (!projectRaw) throw new MinionsError('NOT_FOUND', `Project configuration missing: ${projectFile}`, 'Run `minions init` again to regenerate it.');
  const local = await readJsonIfExists(paths.configLocalJson);
  const sources = { project: projectFile, local: paths.configLocalJson };
  return { ...resolveEffective(project, projectRaw, local, sources), sources };
}

export const projectConfigPath = (p: Pick<ProjectJson, 'visibility' | 'repoPath' | 'projectId'>) =>
  p.visibility === 'shared' ? repoPaths(p.repoPath).configJson : projectPaths(p.projectId).configJson;

type Ctx = Pick<ProjectJson, 'projectId' | 'mode' | 'baseBranch' | 'gitIdentity'>;

/** Effective config from raw layers; defaults carry the host-side identity and base branch. */
export function resolveEffective(project: Ctx, projectRaw: Record<string, unknown>, local: unknown, sources?: Record<string, string>): EffectiveConfig {
  const mode = toMode(projectRaw.mode) ?? project.mode;
  const defaults = modeDefaults(mode, {
    baseBranch: project.baseBranch, identity: project.gitIdentity,
    projectId: project.projectId, packageVersion: VERSION,
  });
  return resolve({ defaults, project: projectRaw, local, sources });
}
