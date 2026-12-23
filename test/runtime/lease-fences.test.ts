// Per-lease sandbox read fences of a worker launch (docs/design/security-gaps.md B1), unit tier: the settings
// buildWorkerCommand generates, no subprocess. The real Seatbelt check is lease-isolation.test.ts (integration tier).
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_HEADLESS_TOKEN_FILE } from '../../src/core/paths.js';
import { hostSettings, withLeaseFences } from '../../src/runtime/coordinator.js';
import { leaseResultsDir, removeLeaseFiles, submissionPath } from '../../src/runtime/handoff.js';
import { fenceLayout, leaseCommand, type FenceLayout } from './lease-fences-fixture.js';

let dir: string;
let l: FenceLayout;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fences-')); l = fenceLayout(dir); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const added = (all: string[], base: string[]) => all.filter((x) => !base.includes(x));

describe('worker launch: per-lease sandbox fences', () => {
  it('denies the shared per-lease dirs and re-opens exactly the lease\'s own config dir, log, scratch and results subdir', async () => {
    const { settings, configDir, scratchDir } = await leaseCommand(l, 'lease-a');
    const base = (hostSettings(l.host).sandbox.filesystem as { denyRead: string[]; allowRead: string[]; allowWrite: string[] });
    const fs = settings.sandbox!.filesystem;
    const run = join(l.state, 'run');
    const own = [configDir, join(run, 'dispatch', 'lease-a.log'), scratchDir, join(l.state, 'results', 'lease-a')];
    expect(added(fs.denyRead, base.denyRead)).toEqual([join(run, 'dispatch'), join(run, 'sessions'), join(l.state, 'results'), join(l.state, 'cache', 'tmp', 'leases')].map((d) => `${d}/**/*`));
    expect(added(fs.allowRead, base.allowRead)).toEqual([join(run, 'dispatch', 'plugin'), ...own]);
    expect(added(fs.allowWrite, base.allowWrite)).toEqual(own);
    // The base lists are kept whole: the secrets dir and the three token files stay denied.
    expect(fs.denyRead.slice(0, base.denyRead.length)).toEqual(base.denyRead);
    expect(fs.denyRead).toEqual(expect.arrayContaining([join(l.secretsDir, 'env'), join(l.secretsDir, 'anthropic-api-key'), join(l.secretsDir, 'telegram-bot-token'), join(l.secretsDir, CLAUDE_HEADLESS_TOKEN_FILE)]));
    // Nothing of another lease is re-opened (the temp root itself may be a lease's scratch dir named lease-b...).
    expect([...fs.allowRead, ...fs.allowWrite].some((p) => p.replace(dir, '').includes('lease-b'))).toBe(false);
    // The lease's results subdir exists before the worker starts (private).
    expect(statSync(join(l.state, 'results', 'lease-a')).mode & 0o777).toBe(0o700);
  });

  it('fences each lease to its own dirs', async () => {
    const a = (await leaseCommand(l, 'lease-a')).settings.sandbox!.filesystem;
    const b = (await leaseCommand(l, 'lease-b')).settings.sandbox!.filesystem;
    expect(a.denyRead).toEqual(b.denyRead);
    expect(b.allowRead.filter((p) => p.includes('lease-'))).toEqual(a.allowRead.filter((p) => p.includes('lease-')).map((p) => p.replace(/lease-a/g, 'lease-b')));
  });

  it('changes nothing when the sandbox is off (coordinator.sandbox false)', async () => {
    const { settings } = await leaseCommand(l, 'lease-a', { sandbox: false });
    expect(settings).not.toHaveProperty('sandbox');
    expect(withLeaseFences({ permissions: {} }, { shared: ['/s'], readable: [], own: ['/o'] })).toEqual({ permissions: {} });
  });
});

describe('per-lease results dir (a write-only shared dir would refuse the atomic rename under Seatbelt)', () => {
  it('puts the submission in <results>/<lease>/ and removes the whole subdir when the lease ends', async () => {
    const p = { briefs: join(l.state, 'briefs'), results: l.paths.results };
    expect(submissionPath(p, 'lease-a')).toBe(join(l.paths.results, 'lease-a', 'lease-a.json'));
    mkdirSync(leaseResultsDir(p, 'lease-a'), { recursive: true });
    writeFileSync(submissionPath(p, 'lease-a'), '{}');
    expect(await removeLeaseFiles(p, 'lease-a')).toEqual([]);
    expect(existsSync(leaseResultsDir(p, 'lease-a'))).toBe(false);
    expect(() => leaseResultsDir(p, '../x')).toThrow(/Invalid lease id/);
  });
});
