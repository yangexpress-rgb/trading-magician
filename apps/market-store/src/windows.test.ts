import { zonedWallTimeToIso } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { nextNightly, nextWindow, windowAt, windowsOn, WindowGuard } from './windows';

const ny = (local: string) => Date.parse(zonedWallTimeToIso(local, 'America/New_York')!);

describe('outlook windows', () => {
  it('blocks 08:40–09:30, 15:20–16:51 and 21:00–21:50 on a full day', () => {
    const d = '2026-12-22';
    expect(windowAt(ny(`${d}T08:39`))).toBeUndefined();
    expect(windowAt(ny(`${d}T08:40`))?.name).toBe('pre-open');
    expect(windowAt(ny(`${d}T09:29`))?.name).toBe('pre-open');
    expect(windowAt(ny(`${d}T09:30`))).toBeUndefined();
    expect(windowAt(ny(`${d}T15:19`))).toBeUndefined();
    expect(windowAt(ny(`${d}T15:20`))?.name).toBe('pre-close');
    expect(windowAt(ny(`${d}T16:50`))?.name).toBe('pre-close');
    expect(windowAt(ny(`${d}T16:51`))).toBeUndefined();
    expect(windowAt(ny(`${d}T21:00`))?.name).toBe('evening');
    expect(windowAt(ny(`${d}T21:49`))?.name).toBe('evening');
    expect(windowAt(ny(`${d}T21:50`))).toBeUndefined();
    expect(windowAt(ny(`${d}T22:00`))).toBeUndefined();
  });

  it('moves the afternoon window to 12:20–13:51 on half days', () => {
    for (const d of ['2026-12-24', '2026-11-27', '2025-07-03']) {
      expect(windowAt(ny(`${d}T12:19`))).toBeUndefined();
      expect(windowAt(ny(`${d}T12:20`))?.name).toBe('pre-close');
      expect(windowAt(ny(`${d}T13:50`))?.name).toBe('pre-close');
      expect(windowAt(ny(`${d}T13:51`))).toBeUndefined();
      expect(windowAt(ny(`${d}T15:30`))).toBeUndefined();
    }
  });

  it('follows New York time across daylight saving', () => {
    const [pre] = windowsOn('2026-07-15');
    expect(new Date(pre!.start).toISOString()).toBe('2026-07-15T12:40:00.000Z');
    const [winter] = windowsOn('2026-12-22');
    expect(new Date(winter!.start).toISOString()).toBe('2026-12-22T13:40:00.000Z');
  });

  it('has no window on weekends and holidays (N858)', () => {
    for (const d of ['2026-12-25', '2026-12-26', '2026-12-27'])
      for (const t of ['09:00', '12:30', '15:30', '21:10'])
        expect(windowAt(ny(`${d}T${t}`))).toBeUndefined();
    // The next one after Christmas Friday is Monday morning's.
    expect(new Date(nextWindow(ny('2026-12-25T10:00')).start).toISOString()).toBe(
      '2026-12-28T13:40:00.000Z',
    );
  });

  it('names the next window and the next 22:00 run', () => {
    expect(nextWindow(ny('2026-12-22T17:00')).name).toBe('evening');
    expect(nextWindow(ny('2026-12-22T22:00')).name).toBe('pre-open');
    expect(new Date(nextNightly(ny('2026-12-22T17:00'))).toISOString()).toBe(
      '2026-12-23T03:00:00.000Z',
    );
    expect(new Date(nextNightly(ny('2026-12-22T22:30'))).toISOString()).toBe(
      '2026-12-24T03:00:00.000Z',
    );
  });
});

describe('WindowGuard', () => {
  it('waits inside a window and resumes after it', async () => {
    let now = ny('2026-12-24T12:30');
    const slept: number[] = [];
    const lines: string[] = [];
    const guard = new WindowGuard(
      {
        now: () => now,
        sleep: async (ms) => {
          slept.push(ms);
          now += ms;
        },
      },
      (l) => lines.push(l),
    );
    await guard.clear();
    expect(new Date(now).toISOString() >= '2026-12-24T18:51:00.000Z').toBe(true);
    expect(guard.pauses).toBe(1);
    expect(lines[0]).toContain('pre-close');
    // Outside a window it returns at once.
    await guard.clear();
    expect(slept).toHaveLength(1);
  });

  it('does not wait on a holiday (N858)', async () => {
    const guard = new WindowGuard({
      now: () => ny('2026-12-25T15:20'),
      sleep: async () => {
        throw new Error('should not wait');
      },
    });
    await guard.clear();
    expect(guard.pauses).toBe(0);
  });

  it('can be turned off (one-off owner commands)', async () => {
    const guard = new WindowGuard(
      {
        now: () => ny('2026-12-22T09:00'),
        sleep: async () => {
          throw new Error('should not wait');
        },
      },
      () => {},
      false,
    );
    await guard.clear();
  });
});
