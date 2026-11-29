// The isolation line in `minions status` and the isolation check in `minions doctor` (task-206).
import { describe, expect, it } from 'vitest';
import type { MinionsConfig } from '../../src/config/schema.js';
import { isolationCheck } from '../../src/host/doctor.js';
import { collectStatus, humanStatus } from '../../src/runtime/commands.js';
import type { RuntimeDb } from '../../src/runtime/db.js';
import { humanIsolation, isolationStatus } from '../../src/runtime/isolation.js';
import { defaults } from '../helpers.js';

type Coordinator = Partial<NonNullable<MinionsConfig['coordinator']>>;
const withCoordinator = (c: Coordinator): MinionsConfig => {
  const cfg = defaults();
  return { ...cfg, coordinator: { ...cfg.coordinator, ...c } } as MinionsConfig;
};

const OFF_CASES: [string, Coordinator, RegExp][] = [
  ['sandbox false', { sandbox: false }, /coordinator\.sandbox is false/],
  ['unsandboxedCommands', { unsandboxedCommands: ['uv run python -m train *'] }, /coordinator\.unsandboxedCommands is set \(1 pattern /],
  ['sshHosts', { sshHosts: ['me@gpu1', 'gpu2'] }, /coordinator\.sshHosts is set \(.*2 hosts/],
];

/** Just enough of the runtime DB for collectStatus; the optional blocks fail and are omitted. */
const fakeDb = {
  activeLeases: () => [], paused: () => ({ intake: false, starts: false }), pauseChanges: () => [], drain: () => null, coordinatorLock: () => null,
} as unknown as RuntimeDb;
const status = (cfg: MinionsConfig) => collectStatus({ db: fakeDb, config: cfg, backlog: async () => { throw new Error('no backlog'); } });

describe('isolation status', () => {
  it('is on with the defaults (sandbox unset, no unsandboxed commands, no SSH hosts) and with sandbox true and empty lists', async () => {
    expect(isolationStatus(defaults())).toEqual({ state: 'on', causes: [] });
    expect(isolationStatus(withCoordinator({ sandbox: true, unsandboxedCommands: [], sshHosts: [] }))).toEqual({ state: 'on', causes: [] });
    const s = await status(defaults());
    expect(s.isolation).toEqual({ state: 'on', causes: [] });
    expect(humanStatus(s)).toMatch(/^isolation: on \(/m);
    expect(isolationCheck(defaults())).toMatchObject({ name: 'isolation', status: 'ok' });
  });

  for (const [label, c, cause] of OFF_CASES) {
    it(`is off when ${label}, naming the cause in status (red on a terminal) and doctor`, async () => {
      const cfg = withCoordinator(c);
      const s = await status(cfg);
      expect(s.isolation?.state).toBe('off');
      expect(s.isolation?.causes).toHaveLength(1);
      expect(s.isolation?.causes[0]).toMatch(cause);
      const plain = humanStatus(s);
      expect(plain).toMatch(/^isolation: OFF: /m);
      expect(plain).toMatch(cause);
      expect(plain).not.toContain('\x1b[');
      expect(humanStatus(s, { color: true })).toContain(`\x1b[31misolation: OFF: ${s.isolation!.causes[0]}\x1b[0m`);
      const d = isolationCheck(cfg);
      expect(d).toMatchObject({ name: 'isolation', status: 'warn' });
      expect(d.detail).toMatch(cause);
      expect(d.hint).toMatch(/coordinator\.sandbox true/);
      expect(d.hint).toMatch(/unsandboxedCommands/);
    });
  }

  it('lists every cause when several are set', () => {
    const i = isolationStatus(withCoordinator({ sandbox: false, unsandboxedCommands: ['make gpu'], sshHosts: ['h'] }));
    expect(i.state).toBe('off');
    expect(i.causes).toHaveLength(3);
    expect(humanIsolation(i)).toMatch(/sandbox is false.*; .*unsandboxedCommands.*; .*sshHosts/);
  });

  it('keeps the existing status fields (the isolation entry is additive)', async () => {
    const s = await status(defaults());
    expect(s).toMatchObject({ configRevision: defaults().configRevision, mode: defaults().mode, queue: {}, activeLeases: [], backlogError: 'no backlog' });
  });
});
