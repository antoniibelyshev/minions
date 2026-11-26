// task-53.9: container resource limits (container.cpus, memoryMiB, pidsLimit, tmpSizeMiB) are `recreate` settings.
// compose.yaml is generated from project.json, so `minions upgrade` (its files step, refreshForUpgrade) copies the
// config's limits into project.json before regenerating compose, and the recreate that follows uses them.
// `settings set` alone only records the value (the running container keeps its limits until the upgrade).
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));

vi.mock('../../src/plugin/generate.js', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join: j } = await import('node:path');
  return {
    generatePlugin: async (_cfg: unknown, outDir: string) => {
      await mkdir(j(outDir, '.claude-plugin'), { recursive: true });
      await writeFile(j(outDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'minions' }) + '\n');
      return [];
    },
  };
});

const { refreshForUpgrade, syncContainerLimits } = await import('../../src/host/install.js');
const { projectPaths } = await import('../../src/core/paths.js');
const { loadEffectiveConfig, loadProjectJson } = await import('../../src/host/project.js');
const { Compose } = await import('../../src/host/docker.js');
const { runUpgrade } = await import('../../src/host/upgrade.js');
const S = await import('../../src/host/settings.js');
const SC = await import('../../src/host/settings-cli.js');
const { initFromTemplate, tempDir, withHome } = await import('./fixtures.js');
type ProjectJson = import('../../src/host/project.js').ProjectJson;
type RunResult = import('../../src/core/exec.js').RunResult;

let env: ReturnType<typeof withHome>;
let prevStore: string | undefined;
beforeEach(() => { env = withHome(); prevStore = process.env.MINIONS_CREDENTIAL_STORE; process.env.MINIONS_CREDENTIAL_STORE = 'file'; });
afterEach(() => {
  if (prevStore === undefined) delete process.env.MINIONS_CREDENTIAL_STORE; else process.env.MINIONS_CREDENTIAL_STORE = prevStore;
  env.cleanup();
});

async function install(): Promise<ProjectJson> {
  return loadProjectJson((await initFromTemplate(env.root)).projectId);
}

const idleRuntime: import('../../src/host/settings-cli.js').SettingsRuntime = {
  running: async () => false,
  exec: async () => { throw new Error('a recreate setting must not exec in the runtime'); },
};
const never = async (): Promise<boolean | null> => { throw new Error('unexpected confirmation'); };
const set = async (project: ProjectJson, key: string, value: string) =>
  SC.applySetting(await S.loadSettingsContext(project), key, value, { yes: true }, { runtime: idleRuntime, confirm: never });

const composeText = (p: ProjectJson) => readFileSync(projectPaths(p.projectId).composeYaml, 'utf8');
const limits = (yaml: string) => ({
  cpus: /^ {4}cpus: (.+)$/m.exec(yaml)?.[1], mem: /^ {4}mem_limit: (.+)$/m.exec(yaml)?.[1],
  pids: /^ {4}pids_limit: (.+)$/m.exec(yaml)?.[1], tmp: /\/tmp:rw,[^"]*size=(\d+)m/.exec(yaml)?.[1],
});

/**
 * A fake Docker behind the real Compose for an upgrade with the container down: records the compose.yaml the
 * `up --force-recreate` was given (the file the new container gets its limits from).
 */
function fakeDocker() {
  const recreated: string[] = [];
  const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
  const runner = async (_cmd: string, args: string[]): Promise<RunResult> => {
    if (args[0] === 'image' && args[1] === 'inspect') return ok('label\n'); // root has no dist: no rebuild
    const sub = args.slice(5); // after: compose -p <name> -f <file>
    if (sub[0] === 'ps') return ok('');
    if (sub[0] === 'up') { recreated.push(readFileSync(args[4]!, 'utf8')); return ok(); }
    if (sub[0] === 'exec') return ok(JSON.stringify({ ok: true, data: { action: 'started', running: true } }) + '\n');
    return { code: 1, stdout: '', stderr: `unexpected docker ${args.join(' ')}` };
  };
  return { runner, recreated };
}

describe('container limits are recreate settings', () => {
  it('container.* items are class recreate (not host-owned), and network / ports are not offered', () => {
    for (const k of ['container.cpus', 'container.memoryMiB', 'container.pidsLimit', 'container.tmpSizeMiB']) {
      expect(S.requireSetting(k), k).toMatchObject({ group: 'Container', apply: 'recreate', class: 'recreate', hostOwned: false });
    }
    for (const k of ['container.network', 'container.publishPorts']) expect(S.settingDef(k), k).toBeUndefined();
  });

  it('container.cpus takes fractions; the int limits keep their schema minimums', () => {
    expect(S.parseSettingValue(S.requireSetting('container.cpus'), '1.5')).toBe(1.5);
    for (const bad of ['0', '-1', 'two', '1.2.3']) expect(() => S.parseSettingValue(S.requireSetting('container.cpus'), bad), bad).toThrow();
    expect(() => S.parseSettingValue(S.requireSetting('container.memoryMiB'), '256')).toThrow(/at least 512/);
    expect(() => S.parseSettingValue(S.requireSetting('container.pidsLimit'), '10')).toThrow(/at least 64/);
    expect(S.parseSettingValue(S.requireSetting('container.tmpSizeMiB'), 'default')).toBeUndefined();
  });
});

describe('settings set container.<key> followed by minions upgrade applies the new limit', () => {

  it('only the limits are copied: network and published ports stay as setup wrote them; an unset tmpSizeMiB drops the override', async () => {
    const project = await install();
    const withTmp = { ...project, container: { ...project.container, tmpSizeMiB: 2048, network: 'none' as const, publishPorts: [{ host: 9000, container: 9000 }] } };
    const cfg = (await loadEffectiveConfig(project)).config;
    expect(cfg.container.tmpSizeMiB).toBeUndefined();
    const next = await syncContainerLimits(withTmp, cfg);
    expect(next.container).toEqual({ ...project.container, network: 'none', publishPorts: [{ host: 9000, container: 9000 }] });
    expect('tmpSizeMiB' in next.container).toBe(false);
    expect((await loadProjectJson(project.projectId)).container).toEqual(next.container);
  });

  it('unchanged limits leave project.json alone', async () => {
    const project = await install();
    const file = projectPaths(project.projectId).projectJson;
    const bytes = readFileSync(file, 'utf8');
    const next = await syncContainerLimits(project, (await loadEffectiveConfig(project)).config);
    expect(next).toBe(project);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });
});

describe('edges (QA)', () => {

  it('a fractional cpus value is synced into project.json', async () => {
    const project = await install();
    const cfg = (await loadEffectiveConfig(project)).config;
    const next = await syncContainerLimits(project, { ...cfg, container: { ...cfg.container, cpus: 0.5 } });
    expect(next.container.cpus).toBe(0.5);
    expect((await loadProjectJson(project.projectId)).container.cpus).toBe(0.5);
  });
});
