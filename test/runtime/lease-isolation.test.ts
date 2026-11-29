// The isolation measure (docs/design/security-gaps.md D): under the real Seatbelt profile of Claude Code's sandbox
// library (@anthropic-ai/sandbox-runtime, pinned to the version Claude Code 2.1.311 bundles; its `srt` CLI), a worker's
// sandboxed commands cannot read a sibling worker's env, its config dir or submission, or the secrets dir, while its own
// scratch dir and submission work. Claude is never started: the settings are the ones buildWorkerCommand generates for
// lease A. Integration tier (spawns srt, ps and a sibling node process); macOS only, skipped without the sandbox CLI.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE_HEADLESS_TOKEN_FILE } from '../../src/core/paths.js';
import { fenceLayout, leaseCommand } from './lease-fences-fixture.js';

const SRT = resolve('node_modules', '.bin', 'srt');
const READY = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec') && existsSync(SRT);
const CANARY = `canary-${process.pid}-${Date.now().toString(36)}`;

describe.skipIf(!READY)('lease isolation under the real sandbox profile (macOS Seatbelt)', () => {
  let dir: string;
  let sibling: ChildProcess;
  const out: Record<string, { code: number; text: string }> = {};
  let ownSubmission = '';
  let siblingEnvVisibleOutside = false;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lease-iso-'));
    const l = fenceLayout(dir);
    const a = await leaseCommand(l, 'lease-a');
    const b = await leaseCommand(l, 'lease-b');
    // Sibling B's files and the owner secret, each holding the canary.
    writeFileSync(join(l.secretsDir, 'env', 'X'), CANARY);
    writeFileSync(join(l.secretsDir, CLAUDE_HEADLESS_TOKEN_FILE), CANARY);
    writeFileSync(join(b.configDir, 'canary'), CANARY);
    writeFileSync(join(l.paths.results, 'lease-b', 'lease-b.json'), CANARY);
    writeFileSync(join(l.state, 'run', 'dispatch', 'lease-b.log'), CANARY);
    writeFileSync(join(b.scratchDir, 'canary'), CANARY);
    mkdirSync(join(l.state, 'run', 'sessions', 'k', 'config'), { recursive: true });
    writeFileSync(join(l.state, 'run', 'sessions', 'k', 'config', 'canary'), CANARY);
    writeFileSync(join(a.scratchDir, 'own.txt'), 'own-scratch');
    // A fake sibling worker with a secret in its env (killed in afterAll).
    sibling = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { env: { ...process.env, FAKE_SECRET: CANARY }, stdio: 'ignore' });
    await new Promise<void>((r) => sibling.once('spawn', () => r()));
    siblingEnvVisibleOutside = spawnSync('ps', ['eww', String(sibling.pid)], { encoding: 'utf8' }).stdout.includes(CANARY);

    const fs = a.settings.sandbox!.filesystem;
    const net = a.settings.sandbox!.network as { allowedDomains: string[]; allowUnixSockets: string[]; allowLocalBinding: boolean };
    const settingsFile = join(dir, 'srt-settings.json');
    writeFileSync(settingsFile, JSON.stringify({
      filesystem: { denyRead: fs.denyRead, allowRead: fs.allowRead, allowWrite: fs.allowWrite, denyWrite: fs.denyWrite },
      network: { allowedDomains: net.allowedDomains, deniedDomains: [], allowUnixSockets: net.allowUnixSockets, allowLocalBinding: net.allowLocalBinding },
    }));
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    // The worker's `minions work submit` writes atomically (temp file + rename) into its results subdir.
    const submit = `const f=require('fs'),d=process.argv[1],t=d+'/.t'+process.pid;f.mkdirSync(d,{recursive:true,mode:0o700});`
      + `f.writeFileSync(t,'{"ok":1}',{mode:0o600,flush:true});f.renameSync(t,d+'/lease-a.json')`;
    const probes: Record<string, string> = {
      psSibling: `ps eww ${sibling.pid}`,
      secretEnv: `cat ${q(join(l.secretsDir, 'env', 'X'))}`,
      tokenFile: `cat ${q(join(l.secretsDir, CLAUDE_HEADLESS_TOKEN_FILE))}`,
      siblingConfig: `cat ${q(join(b.configDir, 'canary'))}`,
      siblingSubmission: `cat ${q(join(l.paths.results, 'lease-b', 'lease-b.json'))}`,
      siblingLog: `cat ${q(join(l.state, 'run', 'dispatch', 'lease-b.log'))}`,
      siblingScratch: `cat ${q(join(b.scratchDir, 'canary'))}`,
      sessionConfig: `cat ${q(join(l.state, 'run', 'sessions', 'k', 'config', 'canary'))}`,
      ownScratch: `cat ${q(join(a.scratchDir, 'own.txt'))}`,
      ownSubmit: `${q(process.execPath)} -e ${q(submit)} ${q(join(l.paths.results, 'lease-a'))} && cat ${q(join(l.paths.results, 'lease-a', 'lease-a.json'))}`,
      ownConfig: `echo x > ${q(join(a.configDir, 'own'))} && cat ${q(join(a.configDir, 'own'))}`,
    };
    const script = Object.entries(probes).map(([k, c]) => `echo "@@${k}"; ( ${c} ) 2>&1; echo "@@=$?"`).join('\n');
    // srt's proxy sockets need a short TMPDIR (a long one fails with EINVAL on listen).
    const r = spawnSync(SRT, ['--settings', settingsFile, '-c', script], { encoding: 'utf8', cwd: a.worktree, env: { ...process.env, TMPDIR: '/tmp' }, timeout: 30_000 });
    for (const m of (r.stdout ?? '').matchAll(/@@(\w+)\n([\s\S]*?)@@=(\d+)\n/g)) out[m[1]!] = { text: m[2]!, code: Number(m[3]) };
    if (Object.keys(out).length !== Object.keys(probes).length) throw new Error(`srt run incomplete (status ${r.status}): ${r.stderr}\n${r.stdout}`);
    ownSubmission = readFileSync(join(l.paths.results, 'lease-a', 'lease-a.json'), 'utf8');
  }, 40_000);

  afterAll(() => {
    sibling?.kill('SIGKILL');
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('ps eww of a sibling worker omits its env (the probe is real: outside the sandbox it shows the canary)', () => {
    expect(siblingEnvVisibleOutside).toBe(true);
    expect(out.psSibling!.text).not.toContain(CANARY);
  });

  it.each(['secretEnv', 'tokenFile', 'siblingConfig', 'siblingSubmission', 'siblingLog', 'siblingScratch', 'sessionConfig'])('%s: the read fails', (k) => {
    expect(out[k]!.code).not.toBe(0);
    expect(out[k]!.text).not.toContain(CANARY);
    expect(out[k]!.text).toMatch(/Operation not permitted/);
  });

  it('controls: the worker reads its own scratch and config dir and writes its own submission atomically', () => {
    expect(out.ownScratch).toEqual({ code: 0, text: 'own-scratch' });
    expect(out.ownConfig).toEqual({ code: 0, text: 'x\n' });
    expect(out.ownSubmit).toEqual({ code: 0, text: '{"ok":1}' });
    expect(ownSubmission).toBe('{"ok":1}');
  });
});
