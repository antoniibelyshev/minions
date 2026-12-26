// The OpenAI API key an earlier minions stored for Codex workers (docs/design/smaller-minions.md R2): it can still be
// deleted. Also the owner-only modes of the secret files (docs/design/host-only-runtime.md A7) and the lifecycle of
// their container copies.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
import type { RunResult } from '../../src/core/exec.js';
import { writeKeyFile } from '../../src/host/auth.js';
import { authPlan } from '../../src/host/auth-cli.js';
import * as C from '../../src/host/credentials.js';
import { projectPaths } from '../../src/core/paths.js';
import { runDoctor } from '../../src/host/doctor.js';
import { runInit } from '../../src/host/install.js';
import { prepareSecretsDir } from '../../src/host/secrets-access.js';
import { buildProgram } from '../../src/program.js';
import { runProgram } from '../run-cli.js';
import { makeRepo, withHome } from './fixtures.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const KEY = 'sk-proj-AbcdefghijklmnopqrstuvwxyzABCDEF0123456789';

let env: ReturnType<typeof withHome>;
let prevStore: string | undefined;
beforeEach(() => { env = withHome(); prevStore = process.env.MINIONS_CREDENTIAL_STORE; process.env.MINIONS_CREDENTIAL_STORE = 'file'; });
afterEach(() => {
  if (prevStore === undefined) delete process.env.MINIONS_CREDENTIAL_STORE; else process.env.MINIONS_CREDENTIAL_STORE = prevStore;
  env.cleanup();
});

/** The state an earlier minions left: the key in the file store, its reference and its copy in the secrets dir. */
async function storedKey(id: string): Promise<string[]> {
  const store = new C.FileStore(C.CODEX_CREDENTIAL);
  await store.set(id, KEY);
  mkdirSync(projectPaths(id).secretsDir, { recursive: true });
  writeFileSync(projectPaths(id).credentialsJson, JSON.stringify({ version: 1, codex: { backend: 'file', ref: store.ref(id), updatedAt: '2026-12-01T00:00:00Z' } }));
  const copy = C.secretFile(id, C.CODEX_CREDENTIAL);
  writeFileSync(copy, KEY + '\n', { mode: 0o600 });
  return [store.path(id), copy];
}

describe('an OpenAI key an earlier minions stored', () => {
  it('is no longer copied for the runtime, and a stale copy goes', async () => {
    const [stored, copy] = await storedKey(ID);
    expect(await C.materializeSecrets(ID)).toEqual({ telegram: false, codex: false, claude: false });
    expect([existsSync(stored!), existsSync(copy!)]).toEqual([true, false]);
  });

  it('`minions auth remove codex` deletes the key, its reference and its copy; --dry-run deletes nothing', async () => {
    const repo = makeRepo(env.root);
    const id = (await runInit({ mode: 'independent', path: repo, yes: true, visibility: 'private' })).plan.projectId;
    const files = await storedKey(id);
    const cli = async (...args: string[]) => {
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(repo);
      try { return await runProgram(buildProgram(), ['auth', 'remove', ...args, '--json']); } finally { cwd.mockRestore(); }
    };
    expect(JSON.parse((await cli('codex', '--dry-run')).out).data).toMatchObject({ dryRun: true, removed: false });
    expect(files.map((f) => existsSync(f))).toEqual([true, true]);
    const r = await cli('codex');
    expect(JSON.parse(r.out).data).toMatchObject({ projectId: id, removed: true, backend: 'file' });
    expect(r.out).not.toContain(KEY);
    expect(files.map((f) => existsSync(f))).toEqual([false, false]);
    expect((await C.loadCredentialRefs(id)).codex).toBeUndefined();
    expect(JSON.parse((await cli('codex')).out).data).toMatchObject({ removed: false, backend: null });
    expect((await cli('claude')).code).not.toBe(0);
  });

  it('is deleted from the macOS Keychain when it was stored there', async () => {
    mkdirSync(projectPaths(ID).dir, { recursive: true });
    writeFileSync(projectPaths(ID).credentialsJson, JSON.stringify({ version: 1, codex: { backend: 'keychain', ref: `keychain:minions.codex/${ID}`, updatedAt: '2026-12-01T00:00:00Z' } }));
    const calls: string[][] = [];
    const runner = async (cmd: string, args: string[]): Promise<RunResult> => { calls.push([cmd, ...args]); return ok(); };
    expect(await C.removeCodexKey(ID, runner)).toEqual({ removed: true, backend: 'keychain' });
    expect(calls).toEqual([['security', 'delete-generic-password', '-s', 'minions.codex', '-a', ID]]);
  });
});

describe('secrets directory modes', () => {
  const mode = (p: string) => statSync(p).mode & 0o777;

  it('dir 0700, token and key files 0600', async () => {
    const repo = makeRepo(env.root);
    await C.provisionClaudeHeadlessToken({ projectId: ID, token: 'sk-ant-oat01-' + 'a'.repeat(30), repoPath: repo });
    const p = projectPaths(ID);
    await C.materializeSecrets(ID);
    await writeKeyFile(ID, 'sk-test');
    expect(mode(p.secretsDir)).toBe(0o700);
    expect(mode(p.claudeHeadlessTokenFile)).toBe(0o600);
    expect(mode(p.apiKeyFile)).toBe(0o600);
  });

  it('narrows a dir and files an earlier minions widened (0750/0640) back to owner-only; symlinks are left alone', async () => {
    const p = projectPaths(ID);
    await writeKeyFile(ID, 'sk-test');
    chmodSync(p.secretsDir, 0o750);
    chmodSync(p.apiKeyFile, 0o640);
    const outside = `${env.root}/outside`;
    writeFileSync(outside, 'x', { mode: 0o644 });
    symlinkSync(outside, `${p.secretsDir}/link`);
    await prepareSecretsDir(p.secretsDir);
    expect(mode(p.secretsDir)).toBe(0o700);
    expect(mode(p.apiKeyFile)).toBe(0o600);
    expect(lstatSync(`${p.secretsDir}/link`).isSymbolicLink()).toBe(true);
    expect(mode(outside)).toBe(0o644); // never followed
  });

  it('auth plan shows the key file mode 0600', () => {
    const key = { method: 'api-key' as const, source: { type: 'env' as const, name: 'MY_KEY' } };
    expect(authPlan(key, ID).writes.at(-1)).toMatch(/\(0600\)$/);
  });
});

function plant(projectId: string) {
  mkdirSync(projectPaths(projectId).secretsDir, { recursive: true });
  for (const k of C.CREDENTIAL_KINDS) writeFileSync(C.secretFile(projectId, k), 'secret\n', { mode: 0o600 });
}
const copies = (projectId: string) => C.CREDENTIAL_KINDS.map((k) => existsSync(C.secretFile(projectId, k)));
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });

describe('container copy lifecycle', () => {
  it('clearStaleSecrets removes the copies once and reports whether it removed any', async () => {
    plant(ID);
    expect(await C.clearStaleSecrets(ID)).toBe(true);
    expect(copies(ID)).toEqual([false, false, false]);
    expect(await C.clearStaleSecrets(ID)).toBe(false);
  });

  it('doctor leaves copies alone when the container is running', async () => {
    const repo = makeRepo(env.root);
    const r = await runInit({ mode: 'independent', path: repo, yes: true, visibility: 'private' });
    const id = r.plan.projectId;
    plant(id);
    const runner = async (_c: string, args: string[]): Promise<RunResult> => args.includes('ps') ? ok('abc\n') : ok('{}');
    const doc = await runDoctor({ cwd: repo, runner });
    expect(doc.checks.find((c) => c.name === 'secrets.copy')).toBeUndefined();
    expect(copies(id)).toEqual([true, true, true]);
  });
});
