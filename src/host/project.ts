// Host-control project record (project.json) and effective-config loading for a registered project.
import { z } from 'zod';
import { modeDefaults, toMode } from '../config/modes.js';
import { resolve, type EffectiveConfig } from '../config/resolve.js';
import { AptPackagesSchema, MODES } from '../config/schema.js';
import { MinionsError } from '../core/errors.js';
import { readJson, readJsonIfExists } from '../core/fsutil.js';
import { projectPaths, repoPaths, volumeNames } from '../core/paths.js';
import { VERSION } from '../core/version.js';
import { ClaudeAuthSchema } from './auth.js';

const port = z.number().int().min(1).max(65535);

export const ProjectJsonSchema = z.object({
  version: z.literal(1),
  projectId: z.uuid(),
  repoPath: z.string().min(1),
  gitCommonDir: z.string().min(1),
  visibility: z.enum(['shared', 'private']),
  mode: z.enum(MODES),
  imageTag: z.string().min(1),
  baseBranch: z.string().min(1),
  remoteUrl: z.string().nullable(),
  gitIdentity: z.object({ name: z.string().min(1), email: z.string().min(1) }).strict(),
  container: z.object({
    cpus: z.number().positive(),
    memoryMiB: z.number().int().min(512),
    pidsLimit: z.number().int().min(64),
    /** Size cap of the /tmp tmpfs (RAM, counted against memoryMiB); absent = DEFAULT_TMP_SIZE_MIB (src/host/docker.ts). */
    tmpSizeMiB: z.number().int().min(64).optional(),
    publishPorts: z.array(z.object({ host: port, container: port }).strict()),
    network: z.enum(['outbound-internet', 'none']),
    /** container.aptPackages applied to the image (sorted, unique; absent = none); runtimeImageTag in docker.ts derives the tag. */
    aptPackages: AptPackagesSchema.optional(),
    /** GPUs passed to the container, resolved from container.gpus (absent = none; resolveGpus in docker.ts). */
    gpus: z.literal('nvidia').optional(),
  }).strict(),
  /**
   * Claude authorization (host-only; never in shared/repository config, which the strict
   * MinionsConfig schema rejects). Absent = interactive login inside the container.
   */
  claudeAuth: ClaudeAuthSchema.optional(),
  /**
   * Agent runtime (host-only, like claudeAuth; docs/design/host-only-runtime.md H2): `init` writes "host", the only
   * runtime. Absent or "docker" = a project set up for the removed Docker runtime, which requireHostProject refuses.
   */
  runtime: z.enum(['docker', 'host']).optional(),
  /** Telegram user id allowlisted when the project's bot first starts (from `minions defaults set telegram.owner`). */
  telegramOwner: z.string().regex(/^\d{1,20}$/).optional(),
}).strict();
export type ProjectJson = z.infer<typeof ProjectJsonSchema>;

/** "docker" only for a project of the removed Docker runtime (runtime absent or "docker"); see requireHostProject. */
export type RuntimeKind = 'docker' | 'host';
/** 'host' only for an explicit "host" (H2): a missing field means a project set up for the Docker runtime. */
export const runtimeOf = (p: { runtime?: RuntimeKind }): RuntimeKind => (p.runtime === 'host' ? 'host' : 'docker');

/** The last minions release that runs the Docker runtime (the migration steps need it). */
export const LAST_DOCKER_VERSION = '0.1.0';
export const DOCKER_RUNTIME_REFUSED = 'This project uses the Docker runtime, which this minions version no longer supports.';

/** The migration steps for a Docker project (docs/design/host-only-runtime.md, "Migration of a Docker project"). */
export function dockerMigrationHint(projectId: string): string {
  const volumes = Object.values(volumeNames(projectId));
  return [
    `Move it to the host runtime with the last Docker-capable release, from the repository checkout: npm install -g minions@${LAST_DOCKER_VERSION};`,
    'minions pause --drain (wait until `minions status` shows no active workers); minions pull; minions export --state (note the archive path);',
    'minions down; minions runtime set host --yes; minions start --no-attach; minions import --state <archive>; minions resume.',
    'Then install this release again and run `minions upgrade`.',
    `The Docker volumes are kept; delete them when satisfied: docker volume rm ${volumes.join(' ')}`,
  ].join(' ');
}

/**
 * H3: refuses a project of the removed Docker runtime (INCOMPATIBLE_RUNTIME, with the migration steps). Runs where a
 * command needs the project's runtime; listing (`status --all`), `doctor` and `uninstall` read such a project without it.
 */
export function requireHostProject<P extends Pick<ProjectJson, 'projectId' | 'runtime'>>(project: P): P {
  if (runtimeOf(project) !== 'host') throw new MinionsError('INCOMPATIBLE_RUNTIME', DOCKER_RUNTIME_REFUSED, dockerMigrationHint(project.projectId));
  return project;
}

export const loadProjectJson = (projectId: string) => readJson(projectPaths(projectId).projectJson, ProjectJsonSchema);
/** loadProjectJson, refusing a Docker project (requireHostProject). */
export const loadHostProject = async (projectId: string) => requireHostProject(await loadProjectJson(projectId));

/** Subset of project.json the container may read (mounted ro at /opt/minions/config/project.json). */
export const runtimeProjectInfo = (p: ProjectJson) => ({
  projectId: p.projectId, visibility: p.visibility, mode: p.mode, imageTag: p.imageTag,
  baseBranch: p.baseBranch, remoteUrl: p.remoteUrl, gitIdentity: p.gitIdentity,
  ...(p.telegramOwner ? { telegramOwner: p.telegramOwner } : {}),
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
