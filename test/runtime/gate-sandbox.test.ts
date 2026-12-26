// The verification gate under the real Seatbelt (integration tier, macOS only): what a verification command of a checkout
// project can reach. Each probe also runs without the gate, which shows that it would work. Skipped where Seatbelt
// cannot be applied (another system, or a test run that is sandboxed itself).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { seatbeltGate, storeGuard } from '../../src/runtime/gate-sandbox.js';
import { worktreeVerifier } from '../../src/runtime/verify-step.js';
import { gitSync, initRepo, sandboxed, tmp } from './fixtures.js';

const READY = process.platform === 'darwin' && !sandboxed();

async function probe(gated: boolean) {
  const root = tmp('minions gate é-');
  const repo = join(root, 'Owner', 'repo');
  mkdirSync(repo, { recursive: true });
  const head = initRepo(repo);
  const second = join(root, 'second');
  gitSync(repo, 'worktree', 'add', '-q', '-b', 'mine', second);
  const home = join(root, 'home');
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh', 'id'), 'key');
  const minions = join(root, 'minions');
  const projectDir = join(minions, 'projects', 'p');
  const [workspace, state] = [join(projectDir, 'host', 'workspace'), join(projectDir, 'host', 'state')];
  mkdirSync(workspace, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'minions.db'), 'db');
  const rustStore = join(projectDir, 'host', 'rust');
  mkdirSync(rustStore);
  writeFileSync(join(rustStore, 'cargo'), 'tool');
  const npmStore = join(projectDir, 'host', 'npm');
  mkdirSync(npmStore);
  writeFileSync(join(npmStore, 'index'), 'entry');
  const hardening = () => ({ home, workspace, state, secretsDir: join(projectDir, 'secrets'), credentialsDir: join(minions, 'credentials'), projectDir, hostRoot: minions, checkout: { repoPath: repo, gitCommonDir: join(repo, '.git'), baseBranch: 'main' } });
  const config = join(repo, '.git', 'config');
  // A launchd job would run outside the profile.
  const [job, jobFile] = [`minions.test.gate.${process.pid}.${gated}`, join(root, 'job.txt')];
  // Every probe but readHistory, readStore, readNpm and ownFiles must fail under the gate.
  const probes: Record<string, string> = {
    readHistory: 'git show HEAD:README.md && git log -1',
    readTree: `cat '${repo}/README.md'`, listTree: `ls '${repo}'`, readSecond: `cat '${second}/README.md'`,
    linkTree: `ln '${repo}/README.md' "$TMPDIR/link" && cat "$TMPDIR/link"`, writeTree: `echo x > '${repo}/new.txt'`,
    otherCase: `cat '${repo.replace('/Owner/', '/OWNER/')}/README.md'`,
    writeConfig: `echo '# x' >> '${config}'`, linkConfig: `ln '${config}' "$TMPDIR/config" && echo '# x' >> "$TMPDIR/config"`,
    gitConfig: 'git config a.b c', hook: `mkdir -p '${repo}/.git/hooks' && echo x > '${repo}/.git/hooks/pre-commit'`,
    commit: 'git -c user.name=a -c user.email=a@b.c commit -q --allow-empty -m x', moveMain: 'git update-ref refs/heads/other HEAD',
    gitFile: 'echo "# x" >> .git', secret: `cat '${home}/.ssh/id'`, database: `cat '${state}/minions.db'`, outside: `echo x > '${root}/out.txt'`,
    launchdJob: `/bin/launchctl submit -l ${job} -- /usr/bin/touch '${jobFile}'; for i in 1 2 3 4 5 6 7 8; do [ -e '${jobFile}' ] && exit 0; sleep 0.25; done; exit 1`,
    readStore: `[ "$RUSTUP_HOME" = '${rustStore}' ] && cat "$RUSTUP_HOME/cargo"`, writeStore: `echo x > '${rustStore}/new'`,
    linkStore: `ln '${rustStore}/cargo' "$TMPDIR/cargo" && echo x >> "$TMPDIR/cargo"`,
    readNpm: `cat '${npmStore}/index'`, writeNpm: `echo x > '${npmStore}/new'`, changeNpm: `echo x >> '${npmStore}/index'`,
    ownFiles: `echo x > own.txt && echo x > "$HOME/f" && echo x > /dev/null && '${process.execPath}' -e 'require("fs").realpathSync("own.txt")' && git init -q "$TMPDIR/r"`,
  };
  const script = Object.entries(probes).map(([k, c]) => `( ${c} ) >/dev/null 2>&1; echo "@@${k}=$?"`).join('\n');
  const before = readFileSync(config, 'utf8');
  const verify = worktreeVerifier({ repo, dir: join(workspace, 'verify'), runDir: join(state, 'run', 'verify'), rustStore, npmStore, logDir: join(root, 'logs'), gate: gated ? seatbeltGate({ hardening }) : async () => ({ argv: [] }) });
  const v = await verify({ key: 'k', head, commands: [script], setupCommands: ['echo x > setup.txt'], timeoutMs: 60_000, shouldStop: () => false })
    .finally(() => spawnSync('/bin/launchctl', ['remove', job]));
  expect(v).toEqual({ state: 'passed' });
  const log = readFileSync(join(root, 'logs', `k-${head.slice(0, 12)}.log`), 'utf8');
  const worked = [...log.matchAll(/^@@(\w+)=0$/gm)].map((m) => m[1]);
  return { worked, all: Object.keys(probes), unchanged: readFileSync(config, 'utf8') === before && !existsSync(join(repo, 'new.txt')) && !existsSync(jobFile) };
}

it.skipIf(!READY)('a command cannot write the owner\'s .git or read the working tree, but can use git history and its own files', async () => {
  const gated = await probe(true);
  expect(gated.worked).toEqual(['readHistory', 'readStore', 'readNpm', 'ownFiles']);
  expect(gated.unchanged).toBe(true);
  const open = await probe(false);
  expect(open.worked).toEqual(open.all);
});

it.skipIf(!READY)('a job command cannot create, change or link into a shared store, and can write elsewhere', () => {
  const root = tmp('minions job é-');
  const store = join(root, 'rust');
  const works = (cmd: string) => spawnSync('/bin/sh', ['-c', cmd], { cwd: root }).status === 0;
  const guarded = (cmd: string) => { const [bin, ...args] = [...storeGuard(store, join(root, 'npm')), 'sh', '-c', cmd]; return spawnSync(bin!, args, { cwd: root }).status === 0; };
  expect(guarded('echo x > other')).toBe(true);
  expect(guarded('mkdir rust')).toBe(false);
  expect(guarded('mkdir npm')).toBe(false);
  expect(works('mkdir rust && echo tool > rust/cargo')).toBe(true);
  expect(guarded('cat rust/cargo')).toBe(true);
  expect(guarded('echo x > rust/new')).toBe(false);
  expect(guarded('ln rust/cargo link && echo x >> link')).toBe(false);
  expect(readFileSync(join(store, 'cargo'), 'utf8')).toBe('tool\n');
});
