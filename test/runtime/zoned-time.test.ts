// Wall-clock time in an IANA zone (src/runtime/zoned-time.ts) and the routine.timezone check.
import { describe, expect, it } from 'vitest';
import { MinionsConfigSchema } from '../../src/config/schema.js';
import { localDayStart, localStamp, zonedParts, zonedTimeToUtc } from '../../src/runtime/zoned-time.js';

const at = (iso: string) => new Date(iso);

describe('zoned time (Intl, no dependency)', () => {
  it('maps Berlin wall-clock times to instants across both DST changes of 2026', () => {
    // Summer (CEST, UTC+2), winter (CET, UTC+1); DST ends Sun 25 Oct 2026 and starts Sun 29 Mar 2026.
    expect(zonedTimeToUtc(2026, 10, 24, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-10-24T06:00:00.000Z');
    expect(zonedTimeToUtc(2026, 10, 25, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-10-25T07:00:00.000Z');
    expect(zonedTimeToUtc(2026, 3, 28, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-03-28T07:00:00.000Z');
    expect(zonedTimeToUtc(2026, 3, 29, 8, 0, 'Europe/Berlin').toISOString()).toBe('2026-03-29T06:00:00.000Z');
    // A time inside the spring-forward gap lands after it (02:30 does not exist: 03:30 CEST).
    expect(localStamp(zonedTimeToUtc(2026, 3, 29, 2, 30, 'Europe/Berlin'), 'Europe/Berlin')).toBe('2026-03-29T03:30');
    // Day overflow is normalised; other zones work too.
    expect(zonedTimeToUtc(2026, 12, 32, 8, 0, 'America/New_York').toISOString()).toBe('2027-01-01T13:00:00.000Z');
  });

  it('local parts and the local day start (the routine\'s "today")', () => {
    expect(zonedParts(at('2026-10-26T23:30:00Z'), 'Europe/Berlin')).toMatchObject({ year: 2026, month: 10, day: 27, hour: 0, minute: 30 });
    expect(localDayStart(at('2026-10-26T23:30:00Z'), 'Europe/Berlin')).toBe('2026-10-26T23:00:00.000Z');
    expect(localDayStart(at('2026-07-01T12:00:00Z'), 'Europe/Berlin')).toBe('2026-06-30T22:00:00.000Z');
    expect(localDayStart(at('2026-10-26T23:30:00Z'), 'UTC')).toBe('2026-10-26T00:00:00.000Z');
  });

  it('config: timezone must be an IANA zone', () => {
    const base = MinionsConfigSchema.shape.routine;
    expect(base.safeParse({ timezone: 'Europe/Berlin' }).success).toBe(true);
    expect(base.safeParse({ timezone: 'Mars/Olympus' }).success).toBe(false);
  });
});
