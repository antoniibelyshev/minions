// task-14.6: the `codex` credential kind (an OpenAI API key for Codex process workers, agent-runtimes D5), the owner-only
// modes of the secret files (docs/design/host-only-runtime.md A7) and the lifecycle of their container copies.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fs-git.js')).withFsGit(await orig()));
import type { RunResult } from '../../src/core/exec.js';
import { writeKeyFile } from '../../src/host/auth.js';
import { authPlan } from '../../src/host/auth-cli.js';
import * as C from '../../src/host/credentials.js';
import { CONTAINER, projectPaths } from '../../src/core/paths.js';
import { runDoctor } from '../../src/host/doctor.js';
import { runInit } from '../../src/host/install.js';
import { prepareSecretsDir } from '../../src/host/secrets-access.js';
import { makeRepo, withHome } from './fixtures.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const KEY = 'sk-proj-AbcdefghijklmnopqrstuvwxyzABCDEF0123456789';
const KEY2 = 'sk-proj-Rotatedrotatedrotatedrotated9876543210';

let env: ReturnType<typeof withHome>;
let prevStore: string | undefined;
beforeEach(() => { env = withHome(); prevStore = process.env.MINIONS_CREDENTIAL_STORE; process.env.MINIONS_CREDENTIAL_STORE = 'file'; });
afterEach(() => {
  if (prevStore === undefined) delete process.env.MINIONS_CREDENTIAL_STORE; else process.env.MINIONS_CREDENTIAL_STORE = prevStore;
  env.cleanup();
});

describe('codex credential kind', () => {
  it('checks the key shape without echoing it', () => {
    for (const ok of [`  ${KEY}\r\n`, `${KEY}\n\n`]) expect(C.checkOpenAiKeyFormat(ok).token).toBe(KEY);
    for (const bad of ['', 'not-a-key', 'sk-short', `sk-${'a'.repeat(30)} x`, `"${KEY}"`]) {
      let msg = '';
      try { C.checkOpenAiKeyFormat(bad); } catch (e) { msg = `${(e as Error).message} ${(e as { hint?: string }).hint ?? ''}`; }
      expect(msg).not.toBe('');
      expect(msg).not.toContain(KEY);
      if (bad) expect(msg).not.toContain(bad);
    }
    expect(C.codexKeyGuidance().join('\n')).toMatch(/CODEX_API_KEY, never as an argument/);
    expect(C.CREDENTIAL_KINDS.map((k) => k.name)).toEqual(['telegram', 'codex', 'claude']);
    expect(C.CODEX_CREDENTIAL.fileName).toBe('codex-api-key');
    expect(CONTAINER.codexKeyFile.endsWith('/codex-api-key')).toBe(true);
  });

  it('provisions, rotates, materializes, reports status and removes the key; status never includes it', async () => {
    const repo = makeRepo(env.root);
    expect((await C.codexCredentialStatus(ID)).state).toBe('missing');
    const r = await C.provisionCodexKey({ projectId: ID, token: KEY, repoPath: repo });
    expect(r).toMatchObject({ projectId: ID, backend: 'file', warnings: [] });
    expect((await C.loadCredentialRefs(ID)).codex).toMatchObject({ backend: 'file' });
    expect(await C.readCodexKey(ID)).toBe(KEY);
    expect(await C.codexCredentialStatus(ID)).toMatchObject({ state: 'ok', backend: 'file' });

    await C.provisionCodexKey({ projectId: ID, token: KEY2, repoPath: repo });
    expect(await C.readCodexKey(ID)).toBe(KEY2);
    expect(await C.materializeSecrets(ID)).toEqual({ telegram: false, codex: true, claude: false });
    const mounted = `${projectPaths(ID).secretsDir}/codex-api-key`;
    expect(readFileSync(mounted, 'utf8')).toBe(KEY2 + '\n');
    expect(statSync(mounted).mode & 0o777).toBe(0o600);

    const file = new C.FileStore(C.CODEX_CREDENTIAL).path(ID);
    chmodSync(file, 0o644);
    expect(await C.codexCredentialStatus(ID)).toMatchObject({ state: 'invalid', detail: expect.stringMatching(/mode is 644/) });
    chmodSync(file, 0o600);
    writeFileSync(file, 'garbage-not-a-key\n');
    const s = await C.codexCredentialStatus(ID);
    expect(s).toMatchObject({ state: 'invalid', detail: expect.stringMatching(/not an OpenAI API key/) });

    expect(await C.removeCodexKey(ID)).toEqual({ removed: true, backend: 'file' });
    expect([file, mounted].filter((f) => existsSync(f))).toEqual([]);
    expect((await C.codexCredentialStatus(ID)).state).toBe('missing');
    expect((await C.loadCredentialRefs(ID)).codex).toBeUndefined();
    expect(await C.removeCodexKey(ID)).toEqual({ removed: false, backend: null });
    expect(JSON.stringify(s)).not.toMatch(/sk-proj/);
  });

  it('task-14.14: refuses an Anthropic (sk-ant-) key, which also matches the sk- shape, without echoing it', async () => {
    const ant = 'sk-ant-api03-AbcdefghijklmnopqrstuvwxyzABCDEF0123456789';
    let msg = '';
    try { C.checkOpenAiKeyFormat(ant); } catch (e) { msg = `${(e as Error).message} ${(e as { hint?: string }).hint ?? ''}`; }
    expect(msg).toMatch(/Anthropic API key/);
    expect(msg).not.toContain(ant);
    const repo = makeRepo(env.root);
    for (const token of [ant, 'ghp_wrongkind']) await expect(C.provisionCodexKey({ projectId: ID, token, repoPath: repo })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect((await C.loadCredentialRefs(ID)).codex).toBeUndefined();
    // One stored by an older build is reported as invalid.
    await C.provisionCodexKey({ projectId: ID, token: KEY, repoPath: repo });
    writeFileSync(new C.FileStore(C.CODEX_CREDENTIAL).path(ID), ant + '\n');
    const s = await C.codexCredentialStatus(ID);
    expect(s).toMatchObject({ state: 'invalid', detail: expect.stringMatching(/not an OpenAI API key/) });
    expect(JSON.stringify(s)).not.toContain(ant);
  });
});

describe('secrets directory modes', () => {
  const mode = (p: string) => statSync(p).mode & 0o777;

  it('dir 0700, token and key files 0600', async () => {
    const repo = makeRepo(env.root);
    await C.provisionCodexKey({ projectId: ID, token: KEY, repoPath: repo });
    const p = projectPaths(ID);
    await C.materializeSecrets(ID);
    await writeKeyFile(ID, 'sk-test');
    expect(mode(p.secretsDir)).toBe(0o700);
    expect(mode(p.codexKeyFile)).toBe(0o600);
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
