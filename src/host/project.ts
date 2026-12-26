// Host-control project record (project.json) and effective-config loading for a registered project.
import { z } from 'zod';
import { modeDefaults, toMode } from '../config/modes.js';
import { resolve, type EffectiveConfig } from '../config/resolve.js';
import { MODES } from '../config/schema.js';
import { MinionsError } from '../core/errors.js';
import { readJson, readJsonIfExists } from '../core/fsutil.js';
import { projectPaths, repoPaths, volumeNames } from '../core/paths.js';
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
   * runtime. Absent or "docker" = a project set up for Docker (no longer supported), which requireHostProject refuses.
   */
  runtime: z.enum(['docker', 'host']).optional(),
  /** "checkout": the agents work from the owner's repository and land on minions/<base> (docs/design/minions-server.md). Absent: the private clone. */
  layout: z.literal('checkout').optional(),
  /** Telegram user id allowlisted when the project's bot first starts (from `minions defaults set telegram.owner`). */
  telegramOwner: z.string().regex(/^\d{1,20}$/).optional(),
}).strict());
export type ProjectJson = z.infer<typeof ProjectJsonSchema>;

/** "docker" only for a project set up for Docker (runtime absent or "docker"); see requireHostProject. */
export type RuntimeKind = 'docker' | 'host';
/** 'host' only for an explicit "host" (H2): a missing field means a project set up for Docker. */
export const runtimeOf = (p: { runtime?: RuntimeKind }): RuntimeKind => (p.runtime === 'host' ? 'host' : 'docker');

/** The last commit on main that runs projects in Docker, the parent of the F-1 merge 03b00664a (the migration steps need it). */
export const LAST_DOCKER_COMMIT = '410c1cbc5646a4e77f8d85f72e80920e9efb6b00';
export const DOCKER_RUNTIME_REFUSED = 'This project was set up for Docker, which this minions version no longer supports.';

/**
 * A commit on main that can still move a project without `layout` onto the minions server (`upgrade --server`, with the
 * bundle export and import it uses). The last known one; the refusal below names it.
 */
export const LAST_CLONE_COMMIT = 'a57cd68dac0fbf5d3284653d502cc79dfeeebe0d';
export const CLONE_LAYOUT_REFUSED = 'its agents still work in a private clone, which this minions version no longer publishes from. '
  + 'Move it onto the minions server with an older version: run `minions upgrade --server` of that version in its repository. The last minions version able to do that is '
  + `github:antoniibelyshev/minions#${LAST_CLONE_COMMIT} (npm install -g)`;

/** The migration steps for a Docker project (docs/design/host-only-runtime.md, "Migration of a Docker project"). */
export function dockerMigrationHint(projectId: string): string {
  const volumes = Object.values(volumeNames(projectId));
  return [
    `Move it to the host runtime with the last Docker-capable release, from the repository checkout: npm uninstall -g minions && npm install -g github:antoniibelyshev/minions#${LAST_DOCKER_COMMIT};`,
    'minions pause --drain (wait until `minions status` shows no active workers); minions pull; minions export --state (note the archive path);',
    'minions down; switch the project to the host runtime (the command is in docs/design/host-only-runtime.md, "Migration of a Docker project"); minions start --no-attach; minions import --state <archive>; minions resume.',
    'Then install this release again and run `minions upgrade`.',
    `The Docker volumes are kept; delete them when satisfied: docker volume rm ${volumes.join(' ')}`,
  ].join(' ');
}

/**
 * H3: refuses a project set up for Docker (INCOMPATIBLE_RUNTIME, with the migration steps). Runs where a
 * command needs the project's runtime; the list of projects, `doctor` and `uninstall` read such a project without it.
 */
export function requireHostProject<P extends Pick<ProjectJson, 'projectId' | 'runtime'>>(project: P): P {
  if (runtimeOf(project) !== 'host') throw new MinionsError('INCOMPATIBLE_RUNTIME', DOCKER_RUNTIME_REFUSED, dockerMigrationHint(project.projectId));
  return project;
}

export const loadProjectJson = (projectId: string) => readJson(projectPaths(projectId).projectJson, ProjectJsonSchema);
/** loadProjectJson, refusing a Docker project (requireHostProject). */
export const loadHostProject = async (projectId: string) => requireHostProject(await loadProjectJson(projectId));

/** Subset of project.json the runtime may read (runtime/project.json). */
export const runtimeProjectInfo = (p: ProjectJson) => ({
  projectId: p.projectId, visibility: p.visibility, mode: p.mode,
  baseBranch: p.baseBranch, remoteUrl: p.remoteUrl, gitIdentity: p.gitIdentity,
  ...(p.telegramOwner ? { telegramOwner: p.telegramOwner } : {}),
  ...(p.layout ? { layout: p.layout, repoPath: p.repoPath, gitCommonDir: p.gitCommonDir } : {}),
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
