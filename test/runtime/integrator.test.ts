// Local integrator (task-82.2, docs/design/local-auto-integration.md phase 2): queue, lock, verify runner and
// recovery, on temp repositories with fake verification commands (never the workspace checkout, never npm test).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { RuntimeDb, SCHEMA_VERSION } from '../../src/runtime/db.js';
import { porcelainPaths } from '../../src/runtime/integration.js';
import {
  enqueueIntegration, INTEGRATION_BASE_META, integrationLock,
  integrationRows, integratorAlive, runIntegrator, runVerification, VERIFY_EVIDENCE, type IntegratorDeps,
} from '../../src/runtime/integrator.js';
import { pending } from '../../src/runtime/outbox.js';
import { defaults } from '../helpers.js';
import { gitSync, initRepo, tmp } from './fixtures.js';

const branchOf = (task: string) => `agent/${task}-thing`;

function commit(dir: string, file: string, content: string, msg = `edit ${file}`): string {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), content);
  gitSync(dir, 'add', file);
  gitSync(dir, 'commit', '-q', '-m', msg);
  return gitSync(dir, 'rev-parse', 'HEAD');
}
/** Commits files on a new branch from `from` without touching the main checkout. */
function branchWith(repo: string, branch: string, from: string, files: Record<string, string>): string {
  const wt = join(tmp('minions-integrator-wt-'), 'wt');
  gitSync(repo, 'worktree', 'add', '-q', '-b', branch, wt, from);
  let sha = '';
  for (const [f, c] of Object.entries(files)) sha = commit(wt, f, c);
  gitSync(repo, 'worktree', 'remove', '--force', wt);
  return sha;
}

function setup(o: { commands?: string[]; setupCommands?: string[] } = {}) {
  const root = tmp('minions-integrator-');
  const repo = join(root, 'repo');
  const init = initRepo(repo);
  const B = commit(repo, 'base.txt', 'base\n', 'base change');
  const db = new RuntimeDb(join(root, 'minions.db'));
  const cfg = structuredClone(defaults()) as MinionsConfig;
  cfg.verification.commands = o.commands ?? ['true'];
  cfg.verification.setupCommands = o.setupCommands ?? [];
  const deps: IntegratorDeps = {
    db, repo, integrationDir: join(root, 'integration'), runDir: join(root, 'run', 'integration'), rustStore: join(root, 'rust'), npmStore: join(root, 'npm'), logDir: join(root, 'logs', 'integration'),
    team: { agentsDir: root, gate: async () => ({ argv: [] }) },
    config: () => cfg, env: { PATH: process.env.PATH, TELEGRAM_BOT_TOKEN: 'secret-token', ANTHROPIC_API_KEY: 'secret-key' },
    timing: { pollMs: 50, killGraceMs: 500, reapGraceMs: 500 },
  };
  /** A task branch from init with one file, queued. */
  const queue = (task: string, files: Record<string, string> = { [`${task}.txt`]: `${task}\n` }) => {
    const H = branchWith(repo, branchOf(task), init, files);
    enqueueIntegration(db, { taskId: task, branch: branchOf(task), head: H });
    return H;
  };
  return { root, repo, init, B, db, cfg, deps, queue };
}
const mainOf = (repo: string) => gitSync(repo, 'rev-parse', 'refs/heads/main');
const rowOf = (db: RuntimeDb, task: string) => integrationRows(db, task).at(-1)!;
const waitFor = async (cond: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 25)); }
};

describe('runIntegrator: landing and the verify runner', () => {
  it('merges, verifies in the integration worktree with the allowlisted env, and lands C on minions/main; main follows', async () => {
    const s = setup({ commands: ['mkdir -p node_modules && env > node_modules/env.txt', 'test -f base.txt && test -f task-1.txt'] });
    const H = s.queue('task-1');
    const r = await runIntegrator(s.deps);
    expect(r.exit).toBe('empty');
    expect(r.settled).toEqual([{ id: 1, taskId: 'task-1', phase: 'landed' }]);
    const C = mainOf(s.repo);
    expect(gitSync(s.repo, 'rev-parse', 'refs/remotes/minions/main')).toBe(C);
    expect(gitSync(s.repo, 'rev-list', '--parents', '-n', '1', C).split(' ').slice(1)).toEqual([s.B, H]);
    expect(rowOf(s.db, 'task-1')).toMatchObject({ phase: 'landed', base_sha: s.B, candidate_sha: C, attempt: 1, verify_pid: null });
    expect(s.db.getMeta(INTEGRATION_BASE_META)).toBe(C);
    expect(s.db.events('task-1', 'integrated')).toHaveLength(1);
    // The checkout of main was fast-forwarded; the verification ran on exactly C in the integration worktree.
    expect(gitSync(s.repo, 'status', '--porcelain')).toBe('');
    expect(gitSync(s.deps.integrationDir, 'rev-parse', 'HEAD')).toBe(C);
    const env = readFileSync(join(s.deps.integrationDir, 'node_modules', 'env.txt'), 'utf8');
    expect(env).toMatch(/^MINIONS_TEST_MAX_WORKERS=2$/m);
    expect(env).toMatch(/^CI=1$/m);
    expect(env).toContain(`HOME=${join(s.deps.runDir, 'home')}`);
    expect(env).toContain(`TMPDIR=${join(s.deps.runDir, 'tmp')}`);
    expect(env).not.toMatch(/TELEGRAM|ANTHROPIC|secret/);
    expect(integrationLock(s.db)).toBeNull();
  });

  it('every landing queues one integrated notice with the task, merge SHA and changed paths (capped with a count)', async () => {
    const s = setup();
    s.queue('task-1');
    const many: Record<string, string> = {};
    for (let i = 0; i < 25; i++) many[`src/f${String(i).padStart(2, '0')}.ts`] = `${i}\n`;
    s.queue('task-2', many);
    await runIntegrator(s.deps);
    const C1 = rowOf(s.db, 'task-1').candidate_sha!;
    const C2 = rowOf(s.db, 'task-2').candidate_sha!;
    const notes = pending(s.db, { includeWaiting: true }).filter((n) => n.key.startsWith('integrated:'));
    expect(notes.map((n) => [n.key, n.kind, n.taskId])).toEqual([[`integrated:task-1:${C1}`, 'other', 'task-1'], [`integrated:task-2:${C2}`, 'other', 'task-2']]);
    expect(notes[0]!.text).toBe(`task-1 merged into minions/main at ${C1}; 1 changed path: task-1.txt. ref: #task-1`);
    expect(notes[1]!.text).toContain(`task-2 merged into minions/main at ${C2}; 25 changed paths: src/f00.ts, `);
    expect(notes[1]!.text).toContain('src/f19.ts, … +5 more. ref: #task-2');
    expect(notes[1]!.text).not.toContain('src/f20.ts');
  });

  it('a failing command is red: main stays at B and the log tail is the detail', async () => {
    const s = setup({ commands: ['true', 'echo boom-from-tests; exit 3'] });
    s.queue('task-1');
    const r = await runIntegrator(s.deps);
    expect(r.settled.map((x) => x.phase)).toEqual(['red']);
    expect(mainOf(s.repo)).toBe(s.B);
    const row = rowOf(s.db, 'task-1');
    expect(row.phase).toBe('red');
    expect(row.detail).toMatch(/echo boom-from-tests; exit 3` failed twice: failed again on its rerun \(exit 3\)\nboom-from-tests/);
    expect(readFileSync(row.log_path!, 'utf8')).toContain('boom-from-tests');
  });

  it('a conflict ends as conflict with the paths and leaves main unchanged', async () => {
    const s = setup();
    s.queue('task-1', { 'base.txt': 'other\n' });
    await runIntegrator(s.deps);
    expect(rowOf(s.db, 'task-1')).toMatchObject({ phase: 'conflict' });
    expect(rowOf(s.db, 'task-1').detail).toContain('base.txt');
    expect(mainOf(s.repo)).toBe(s.B);
  });

  it('sensitive paths wait for a signed approval; with one they land', async () => {
    const s = setup();
    const H = s.queue('task-1', { '.minions/config.json': '{}\n' });
    await runIntegrator(s.deps);
    expect(rowOf(s.db, 'task-1')).toMatchObject({ phase: 'awaiting-approval' });
    expect(rowOf(s.db, 'task-1').detail).toContain('.minions/config.json');
    expect(mainOf(s.repo)).toBe(s.B);
    // After the approval the same head is queued again (`work publish` in phase 3): a new row.
    enqueueIntegration(s.db, { taskId: 'task-1', branch: branchOf('task-1'), head: H });
    s.deps.approved = () => true;
    await runIntegrator(s.deps);
    expect(rowOf(s.db, 'task-1').phase).toBe('landed');
  });

});

describe('runIntegrator: lock, pause, drain and halt', () => {

  it('integratorAlive: pid, start time, boot and the `work integrate` command line', () => {
    const l = { pid: 42, start: '100', bootId: 'boot-a', at: 'x' };
    const view = (o: Partial<{ alive: boolean; start: string; cmd: string | null; boot: string }> = {}) => ({
      alive: () => o.alive ?? true, startTime: () => o.start ?? '100', cmdline: () => (o.cmd === undefined ? 'node /usr/bin/minions work integrate' : o.cmd), bootId: () => o.boot ?? 'boot-a',
    });
    expect(integratorAlive(l, view())).toBe(true);
    expect(integratorAlive(l, view({ alive: false }))).toBe(false);
    expect(integratorAlive(l, view({ start: '101' }))).toBe(false);
    expect(integratorAlive(l, view({ boot: 'boot-b' }))).toBe(false);
    expect(integratorAlive(l, view({ cmd: 'node /usr/bin/minions coordinator supervise' }))).toBe(false);
  });

  it('starts nothing while starts are paused or a drain is active', async () => {
    const s = setup();
    s.queue('task-1');
    s.db.setPaused({ starts: true });
    expect((await runIntegrator(s.deps)).exit).toBe('paused');
    s.db.setPaused({ starts: false });
    s.db.setDrain('upgrade');
    expect((await runIntegrator(s.deps)).exit).toBe('draining');
    expect(rowOf(s.db, 'task-1')).toMatchObject({ phase: 'queued', attempt: 0 });
  });

  const stopCases = [
    { phase: 'verification', commands: ['sleep 30 & sleep 30; wait'], setupCommands: [] as string[] },
  ];
  for (const c of stopCases) {
    it(`a stop signal (SIGTERM) during the ${c.phase} re-queues without an attempt and leaves main untouched`, async () => {
      const s = setup({ commands: c.commands, setupCommands: c.setupCommands });
      s.queue('task-1');
      const ac = new AbortController();
      s.deps.signal = ac.signal;
      // The merge step: abort right after the loop picked the row, so the candidate's git runs see an aborted signal.
      if (c.phase === 'merge') s.deps.unmetDependencies = () => { ac.abort(); return []; };
      const run = runIntegrator(s.deps);
      if (c.phase !== 'merge') {
        await waitFor(() => !!rowOf(s.db, 'task-1').verify_pid);
        ac.abort();
      }
      const r = await run;
      expect(r.exit).toBe('stopped');
      expect(r.settled).toEqual([]);
      expect(rowOf(s.db, 'task-1')).toMatchObject({ phase: 'queued', attempt: 0, outcome: 'stopped', verify_pid: null, candidate_sha: null });
      expect(s.db.events('task-1', 'integration-requeued').map((e) => e.data)).toEqual([expect.objectContaining({ outcome: 'stopped', counted: false })]);
      expect(mainOf(s.repo)).toBe(s.B);
      expect(integrationLock(s.db)).toBeNull();
    });
  }
});

describe('queue and helpers', () => {
  it('enqueue is idempotent for the same head and refuses a new head while one runs', () => {
    const s = setup();
    const a = 'a'.repeat(40), b = 'b'.repeat(40);
    const r1 = enqueueIntegration(s.db, { taskId: 'task-9', branch: 'agent/task-9', head: a });
    expect(enqueueIntegration(s.db, { taskId: 'task-9', branch: 'agent/task-9', head: a }).id).toBe(r1.id);
    expect(enqueueIntegration(s.db, { taskId: 'task-9', branch: 'agent/task-9', head: b })).toMatchObject({ id: r1.id, head_sha: b });
    s.db.exec("UPDATE integrations SET phase = 'verifying' WHERE id = ?", r1.id);
    expect(() => enqueueIntegration(s.db, { taskId: 'task-9', branch: 'agent/task-9', head: a })).toThrow(/is verifying/);
    expect(() => enqueueIntegration(s.db, { taskId: 'task-9', branch: 'agent/task-9', head: 'abc' })).toThrow(/full SHA/);
  });

  it('porcelainPaths keeps both whole paths of a staged rename', () => {
    expect(porcelainPaths('R  new name.txt\0old name.txt\0 M other.txt\0')).toEqual(['new name.txt', 'old name.txt', 'other.txt']);
  });
});

describe('schema 12: integrations (after 57.12 schema 11), then 13: poll options', () => {
  it('a schema-11 database (the 57.12 router schema) migrates to 12: integrations is added, the 11 data is kept', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(12); // later migrations run on top
    const file = join(tmp('minions-integrator-db-'), 'v11.db');
    const v11 = new RuntimeDb(file);
    v11.sql.exec('DROP TABLE integrations;');
    v11.sql.exec("INSERT INTO tg_messages (message_id, ref, outbox_key, text_head, session, sent_at) VALUES (7, '#1', 'k', 'hi', 'general', 'now')");
    v11.setMeta('schema_version', '11');
    v11.close();
    const up = new RuntimeDb(file);
    try {
      expect(up.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
      expect(up.all('SELECT message_id, session FROM tg_messages')).toEqual([{ message_id: 7, session: 'general' }]);
      enqueueIntegration(up, { taskId: 'task-1', branch: 'agent/task-1', head: 'a'.repeat(40) });
      expect(() => up.exec("INSERT INTO integrations (task_id, branch, head_sha, phase, queued_at) VALUES ('task-1', 'b', 'c', 'verifying', 'now')")).toThrow(/UNIQUE/);
      up.exec("INSERT INTO integrations (task_id, branch, head_sha, phase, queued_at) VALUES ('task-1', 'b', 'c', 'landed', 'now')");
    } finally { up.close(); }
  });

  it('a schema-10 database applies 11 and 12 in order', () => {
    const file = join(tmp('minions-integrator-db-'), 'v10.db');
    const v10 = new RuntimeDb(file);
    v10.sql.exec('DROP TABLE integrations; DROP TABLE tg_messages; ALTER TABLE outbox DROP COLUMN session; ALTER TABLE outbox DROP COLUMN answered_at;');
    v10.setMeta('schema_version', '10');
    v10.close();
    const up = new RuntimeDb(file);
    try {
      expect(up.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
      const cols = up.all<{ name: string }>('PRAGMA table_info(outbox)').map((c) => c.name);
      expect(cols).toEqual(expect.arrayContaining(['session', 'answered_at', 'options_json']));
      expect(up.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('tg_messages', 'integrations') ORDER BY name")).toEqual([{ name: 'integrations' }, { name: 'tg_messages' }]);
    } finally { up.close(); }
  });
});

describe('runIntegrator: the verify step and unverified work (docs/design/autonomy.md Decision 12)', () => {
  const verified = (s: ReturnType<typeof setup>, task: string, head: string, commands: string[]) =>
    s.db.addEvidence({ task_id: task, head_sha: head, kind: VERIFY_EVIDENCE, config_revision: s.cfg.configRevision, outcome: 'pass',
      details_json: JSON.stringify({ tree: gitSync(s.repo, 'rev-parse', `${head}^{tree}`), commands }) });

  it('lands without running the commands again when the merged tree is the tree the verify step passed (base did not move)', async () => {
    const s = setup({ commands: ['false'] });
    const H = branchWith(s.repo, branchOf('task-1'), s.B, { 'task-1.txt': 'x\n' });
    enqueueIntegration(s.db, { taskId: 'task-1', branch: branchOf('task-1'), head: H });
    verified(s, 'task-1', H, ['false']);
    const r = await runIntegrator(s.deps);
    expect(r.settled).toEqual([{ id: 1, taskId: 'task-1', phase: 'landed' }]);
    expect(s.db.events('task-1', 'integration-verify-skipped')).toHaveLength(1);
  });

  it('verifies the merged tree when the base moved since the verify step', async () => {
    const s = setup({ commands: ['false'] });
    const H = s.queue('task-1'); // from init: main moved to B since
    verified(s, 'task-1', H, ['false']);
    const r = await runIntegrator(s.deps);
    expect(r.settled.map((x) => x.phase)).toEqual(['red']);
    expect(mainOf(s.repo)).toBe(s.B);
  });

  it('keeps the reason as the first line of a transient detail when the output tail is long (timeout, setup failure)', async () => {
    const e = setup();
    const long = 'i=0; while [ $i -lt 30 ]; do printf "%0300d\\n" $i; i=$((i+1)); done';
    const verify = (setupCommands: string[], commands: string[]) => runVerification({
      repo: e.repo, dir: e.deps.integrationDir, runDir: e.deps.runDir, rustStore: e.deps.rustStore, npmStore: e.deps.npmStore, candidate: e.B, setupCommands, commands, timeoutMs: 1_000,
      logPath: join(e.root, 'verify.log'), env: e.deps.env, timing: { pollMs: 50, killGraceMs: 500 }, shouldStop: () => false, gate: async () => ({ argv: [] }),
    });
    const hang = `${long}; exec sleep 30`;
    const t = await verify([], [hang]);
    if (t.state !== 'transient') throw new Error(t.state);
    expect(t.timeout).toEqual({ command: hang, after: '0 min' });
    expect(t.detail.split('\n')[0]).toBe(`\`${hang}\` timed out after 0 min`);
    expect(t.detail).toMatch(/0029$/);
    expect(t.detail).toHaveLength(3_000);

    const s = await verify([`${long}; exit 3`], ['true']);
    if (s.state !== 'transient') throw new Error(s.state);
    expect(s.timeout).toBeUndefined();
    expect(s.detail.split('\n')[0]).toBe(`setup command \`${long}; exit 3\` failed (exit 3)`);
  });

  it('Rust: installs the named toolchain once into the shared store, then reads it; a missing one is a setup problem, not red', async () => {
    const s = setup();
    const bin = join(s.root, 'bin');
    mkdirSync(bin);
    const store = s.deps.rustStore;
    // The stub installs a toolchain only while it is asked to; `cargo` fails as rustup does on a read-only store.
    writeFileSync(join(bin, 'rustup'), `#!/bin/sh\necho "$PWD|$*" >> '${s.root}/calls'\nmkdir -p "$RUSTUP_HOME/toolchains/$3" && echo x > "$RUSTUP_HOME/toolchains/$3/cargo"\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'cargo'), '#!/bin/sh\n[ -f "$RUSTUP_HOME/toolchains/$1/cargo" ] && exit 0\necho "info: syncing channel updates for $1-aarch64-apple-darwin"\necho "error: could not create temp file $RUSTUP_HOME/tmp/x: Operation not permitted (os error 1)" >&2\nexit 1\n', { mode: 0o755 });
    const candidate = commit(s.repo, 'rust-toolchain.toml', '[toolchain]\nchannel = "1.80.0"\ncomponents = ["clippy"]\n');
    const verify = (commands: string[]) => runVerification({
      repo: s.repo, dir: s.deps.integrationDir, runDir: s.deps.runDir, rustStore: store, npmStore: s.deps.npmStore, candidate, setupCommands: [], commands, timeoutMs: 10_000,
      logPath: join(s.root, 'verify.log'), env: { PATH: `${bin}:${process.env.PATH}` }, timing: { pollMs: 50, killGraceMs: 500 }, shouldStop: () => false, gate: async () => ({ argv: [] }),
    });
    const calls = () => readFileSync(join(s.root, 'calls'), 'utf8').trim().split('\n');
    expect(await verify(['cargo 1.80.0', 'test -z "$(ls -A "$HOME")" && touch "$HOME/dirty"'])).toEqual({ state: 'passed' });
    expect(calls()).toEqual([expect.stringMatching(/\/rust\|toolchain install 1\.80\.0 --profile minimal --no-self-update --component clippy$/)]);
    const files = readdirSync(store, { recursive: true }).sort();
    expect(await verify(['cargo 1.80.0', 'test -z "$(ls -A "$HOME")"'])).toEqual({ state: 'passed' });
    expect(readdirSync(store, { recursive: true }).sort()).toEqual(files);
    expect(calls()).toHaveLength(1);

    const missing = await verify(['cargo 1.70.0']);
    if (missing.state !== 'transient') throw new Error(missing.state);
    expect(missing.detail.split('\n')[0]).toMatch(/setup problem, not a code failure.*rustup toolchain install 1\.70\.0-aarch64-apple-darwin --profile minimal/);

    // A flaky first run hides the missing toolchain until the rerun.
    const onRerun = await verify([`[ -e "$HOME/ran" ] || { touch "$HOME/ran"; echo flaky; exit 1; }; cargo 1.70.0`]);
    if (onRerun.state !== 'transient') throw new Error(onRerun.state);
    expect(onRerun.detail.split('\n')[0]).toMatch(/failed on its rerun: .*setup problem, not a code failure.*rustup toolchain install 1\.70\.0-/);
  });

  it('npm: `npm ci` reads the shared cache and leaves nothing in the fresh HOME; when that fails it runs again with a cache in HOME', async () => {
    const s = setup();
    const bin = join(s.root, 'bin');
    mkdirSync(bin);
    const store = s.deps.npmStore;
    const file = join(store, '_cacache', 'content-v2', 'sha512', '01', '01');
    // Like npm, `ci` fails on a shared cache it cannot use ($BROKEN in the tree), and otherwise fills the one in HOME.
    writeFileSync(join(bin, 'npm'), `#!/bin/sh
echo "$1 \${npm_config_cache:-home}" >> '${s.root}/calls'
if [ "$1" = cache ]; then mkdir -p '${file}' && echo x > '${file}/${'01'.repeat(62)}'; exit; fi
if [ -n "$npm_config_cache" ]; then [ ! -e BROKEN ]; else mkdir -p "$HOME/.npm" && echo x > "$HOME/.npm/x"; fi
`, { mode: 0o755 });
    const lock = JSON.stringify({ packages: { 'node_modules/a': { resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}` } } });
    const verify = (candidate: string, setupCommands: string[], commands: string[]) => runVerification({
      repo: s.repo, dir: s.deps.integrationDir, runDir: s.deps.runDir, rustStore: s.deps.rustStore, npmStore: store, candidate, setupCommands, commands, timeoutMs: 10_000,
      logPath: join(s.root, 'verify.log'), env: { PATH: `${bin}:${process.env.PATH}` }, timing: { pollMs: 50, killGraceMs: 500 }, shouldStop: () => false, gate: async () => ({ argv: [] }),
    });
    const calls = () => readFileSync(join(s.root, 'calls'), 'utf8').trim().split('\n');
    const good = commit(s.repo, 'package-lock.json', lock);
    expect(await verify(good, ['npm ci'], ['test -z "$(ls -A "$HOME")" && test -z "$npm_config_cache"'])).toEqual({ state: 'passed' });
    expect(calls()).toEqual(['cache home', `ci ${store}`]);
    // Another command keeps its cache in the fresh HOME.
    expect(await verify(good, ['npm install'], ['test -f "$HOME/.npm/x"'])).toEqual({ state: 'passed' });
    expect(calls().slice(2)).toEqual(['install home']);
    expect(await verify(commit(s.repo, 'BROKEN', ''), ['npm ci'], ['test -f "$HOME/.npm/x"'])).toEqual({ state: 'passed' });
    expect(calls().slice(3)).toEqual([`ci ${store}`, 'ci home']);
  });

  it('refuses to land anything without verification commands (transient at once: the task is blocked with the hint)', async () => {
    const s = setup({ commands: [] });
    s.queue('task-1');
    const r = await runIntegrator(s.deps);
    expect(r.settled.map((x) => x.phase)).toEqual(['transient']);
    expect(rowOf(s.db, 'task-1')).toMatchObject({ attempt: 1 });
    expect(rowOf(s.db, 'task-1').detail).toMatch(/verification\.commands is empty: the integrator never lands unverified work/);
    expect(mainOf(s.repo)).toBe(s.B);
  });
});
