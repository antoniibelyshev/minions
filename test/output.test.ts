import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireMode, runtimeMode } from '../src/core/cli-helpers.js';
import { MinionsError } from '../src/core/errors.js';
import { emit, reportError } from '../src/core/output.js';
import { ChannelError } from '../packages/telegram-channel/src/index.js';

const capture = (stream: 'stdout' | 'stderr') => {
  const chunks: string[] = [];
  vi.spyOn(process[stream], 'write').mockImplementation((c: string | Uint8Array) => (chunks.push(String(c)), true));
  return chunks;
};

afterEach(() => { vi.restoreAllMocks(); delete process.env.MINIONS_RUNTIME; });

describe('output', () => {
  it('emits JSON envelopes and maps error codes', () => {
    const out = capture('stdout');
    emit({ a: 1 }, { json: true });
    const code = reportError(new MinionsError('CONFLICT', 'stale ghp_abcdefghijklmnopqrstuvwxyz0123', 'retry'), { json: true });
    expect(JSON.parse(out[0]!)).toEqual({ ok: true, data: { a: 1 } });
    const err = JSON.parse(out[1]!);
    expect(err).toMatchObject({ ok: false, error: { code: 'CONFLICT', hint: 'retry' } });
    expect(err.error.message).not.toContain('ghp_abcdef');
    expect(code).toBe(4);
  });

  it('maps unknown errors to INTERNAL in human mode', () => {
    const errs = capture('stderr');
    expect(reportError(new Error('boom'), { json: false })).toBe(1);
    expect(errs[0]).toContain('error [INTERNAL]: boom');
  });

  it('requireMode throws INCOMPATIBLE_RUNTIME', () => {
    expect(runtimeMode()).toBe('host');
    expect(() => requireMode('runtime')).toThrow(expect.objectContaining({ code: 'INCOMPATIBLE_RUNTIME' }));
    // The Docker runtime's `container` value is gone: it is the host CLI now, not an agent runtime.
    process.env.MINIONS_RUNTIME = 'container';
    expect(runtimeMode()).toBe('host');
    expect(() => requireMode('runtime')).toThrow(MinionsError);
    process.env.MINIONS_RUNTIME = 'host';
    expect(runtimeMode()).toBe('host-runtime');
    expect(() => requireMode('host')).toThrow(MinionsError);
    requireMode('runtime');
  });
});

describe('ChannelError of the telegram-channel package (task-181)', () => {
  it('counts as a MinionsError, so callers and the CLI report it as before the move', () => {
    const e = new ChannelError('CONFLICT', 'another poller', 'stop it');
    expect(e).toBeInstanceOf(MinionsError);
    expect(new MinionsError('INTERNAL', 'x')).toBeInstanceOf(MinionsError);
    expect(new Error('x')).not.toBeInstanceOf(MinionsError);
    const err = capture('stderr');
    expect(reportError(e, { json: false })).toBe(4);
    expect(err.join('')).toBe('error [CONFLICT]: another poller\nhint: stop it\n');
  });
});
