import { describe, expect, it } from 'vitest';
import { hostRuns, nextHostRun, watchedRun } from './host-watch';

const at = (iso: string) => new Date(iso);

describe('when the ML host is watched (N810)', () => {
  it('knows a trading day’s four runs, a half day’s earlier two, and none on a holiday', () => {
    expect(hostRuns('2026-12-23')).toEqual([
      { run: 'preopen', at: '2026-12-23T14:10:00.000Z' },
      { run: 'preclose', at: '2026-12-23T20:50:00.000Z' },
      { run: 'outcome', at: '2026-12-23T21:31:00.000Z' },
      { run: 'evening', at: '2026-12-24T02:30:00.000Z' },
    ]);
    expect(hostRuns('2026-12-24').map((r) => r.at)).toEqual([
      '2026-12-24T14:10:00.000Z',
      '2026-12-24T17:50:00.000Z',
      '2026-12-24T18:31:00.000Z',
      '2026-12-25T02:30:00.000Z',
    ]);
    expect(hostRuns('2026-12-25')).toEqual([]);
    expect(hostRuns('2026-12-26')).toEqual([]);
  });

  it('watches from 30 minutes before a run to 20 minutes after it', () => {
    expect(watchedRun(at('2026-12-23T13:39:59Z'))).toBeUndefined();
    expect(watchedRun(at('2026-12-23T13:40:00Z'))?.run).toBe('preopen');
    expect(watchedRun(at('2026-12-23T14:30:00Z'))?.run).toBe('preopen');
    expect(watchedRun(at('2026-12-23T14:30:01Z'))).toBeUndefined();
    // The overnight number's run is watched from 3:20 PM, and into the outcome's own window.
    expect(watchedRun(at('2026-12-23T20:19:59Z'))).toBeUndefined();
    expect(watchedRun(at('2026-12-23T20:20:00Z'))?.run).toBe('preclose');
    expect(watchedRun(at('2026-12-23T21:10:00Z'))?.run).toBe('preclose');
    expect(watchedRun(at('2026-12-23T21:10:01Z'))?.run).toBe('outcome');
    // Christmas Eve: from 12:20 PM.
    expect(watchedRun(at('2026-12-24T17:20:00Z'))?.run).toBe('preclose');
    // The evening run is due after midnight UTC; the New York day decides.
    expect(watchedRun(at('2026-12-24T02:05:00Z'))?.run).toBe('evening');
    // Christmas Eve's evening run is watched; Christmas is not.
    expect(watchedRun(at('2026-12-25T02:05:00Z'))?.run).toBe('evening');
    expect(watchedRun(at('2026-12-25T13:45:00Z'))).toBeUndefined();
  });

  it('names the next run across a long weekend', () => {
    expect(nextHostRun(at('2026-12-25T02:40:00Z'))).toEqual({
      run: 'preopen',
      at: '2026-12-28T14:10:00.000Z',
    });
  });

  it('keeps New York times in summer', () => {
    expect(hostRuns('2026-07-01').map((r) => r.at)).toEqual([
      '2026-07-01T13:10:00.000Z',
      '2026-07-01T19:50:00.000Z',
      '2026-07-01T20:31:00.000Z',
      '2026-07-02T01:30:00.000Z',
    ]);
  });
});
