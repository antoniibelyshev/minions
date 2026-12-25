// Owner-only modes of the host-provisioned secret files (docs/design/host-only-runtime.md A7): dir 0700, files 0600.
import { lstatSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { projectPaths } from '../../src/core/paths.js';
import { writeKeyFile } from '../../src/host/auth.js';
import { authPlan } from '../../src/host/auth-cli.js';
import { materializeSecrets, provisionCodexKey } from '../../src/host/credentials.js';
import { prepareSecretsDir } from '../../src/host/secrets-access.js';
import { makeRepo, homeEachTest } from './fixtures.js';

const ID = '3f2b8c1e-7d4a-4e9b-9c2f-1a2b3c4d5e6f';
const TOKEN = 'sk-proj-11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789';

describe('secrets directory modes', () => {
  const env = homeEachTest({ fileStore: true });
  const mode = (p: string) => statSync(p).mode & 0o777;

  it('dir 0700, token and key files 0600', async () => {
    const repo = makeRepo(env.root);
    await provisionCodexKey({ projectId: ID, token: TOKEN, repoPath: repo });
    const p = projectPaths(ID);
    await materializeSecrets(ID);
    await writeKeyFile(ID, 'sk-test');
    expect(mode(p.secretsDir)).toBe(0o700);
    expect(mode(p.codexKeyFile)).toBe(0o600);
    expect(mode(p.apiKeyFile)).toBe(0o600);
  });

  it('narrows a dir and files an earlier minions widened (0750/0640) back to owner-only; symlinks are left alone', async () => {
    const p = projectPaths(ID);
    await writeKeyFile(ID, 'sk-test');
    const { chmodSync } = await import('node:fs');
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
