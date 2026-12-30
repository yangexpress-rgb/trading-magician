import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STUDIO_TIMING_DEFAULTS } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { barsFinalAt } from './lab';
import { mayStartRefresh } from './lab-intraday-refresh';
import { readStudioTimingFile, StudioTimingHolder, studioTimingFile } from './studio-timing';

const clear = () => undefined;

describe('the owner’s job times on the Studio (N949)', () => {
  it('keeps what a hello brought and reads it back after a restart', async () => {
    const home = await mkdtemp(join(tmpdir(), 'timing-'));
    expect(await readStudioTimingFile(home)).toEqual(STUDIO_TIMING_DEFAULTS);
    const holder = await StudioTimingHolder.load(home);
    // An older app sends nothing: nothing changes, no file.
    expect(await holder.take(undefined)).toEqual([]);
    const late = {
      eveningAt: '02:00',
      nightAt: '03:00',
      intradayUntil: '07:00',
      discoverySlots: 2,
    };
    expect(await holder.take(late)).toEqual([
      'eveningAt',
      'nightAt',
      'intradayUntil',
      'discoverySlots',
    ]);
    expect(holder.current()).toEqual(late);
    expect(JSON.parse(await readFile(studioTimingFile(home), 'utf8'))).toEqual(late);
    expect((await StudioTimingHolder.load(home)).current()).toEqual(late);
    expect(await holder.take(late)).toEqual([]);
    // Out of its limits: the defaults, as the app would read it.
    expect(await holder.take({ nightAt: '06:00' })).toHaveLength(4);
    expect(holder.current()).toEqual(STUDIO_TIMING_DEFAULTS);
  });

  it('reads the second read after midnight as the next morning', () => {
    // Tue Dec 29 2026 closes 16:00 EST (21:00Z).
    expect(new Date(barsFinalAt('2026-12-29')).toISOString()).toBe('2026-12-30T01:15:00.000Z');
    expect(new Date(barsFinalAt('2026-12-29', '02:00')).toISOString()).toBe(
      '2026-12-30T07:00:00.000Z',
    );
    // A half day (Thu Nov 26 2026 is Thanksgiving; Fri Nov 27 closes 13:00).
    expect(new Date(barsFinalAt('2026-11-27', '02:00')).toISOString()).toBe(
      '2026-11-28T07:00:00.000Z',
    );
  });

  it('starts the intraday refresh in the owner’s window', () => {
    const w = { from: '03:00', until: '07:00' };
    expect(mayStartRefresh(new Date('2026-12-30T03:30:00Z'), clear, w)).toMatch(/03:00 and 07:00/); // 22:30
    expect(mayStartRefresh(new Date('2026-12-30T08:30:00Z'), clear, w)).toBeNull(); // 03:30
    expect(mayStartRefresh(new Date('2026-12-30T12:00:00Z'), clear, w)).toMatch(/03:00 and 07:00/); // 07:00
  });
});
