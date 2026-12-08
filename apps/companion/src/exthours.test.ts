import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  morningWindows,
  previousTradingDay,
  qqqFinished,
  runMornings,
  studyPairs,
} from './exthours';
import { trackbDir } from './trackb';

async function home(): Promise<string> {
  const h = await mkdtemp(join(tmpdir(), 'exthours-'));
  await mkdir(join(trackbDir(h), 'data', 'SPY'), { recursive: true });
  return h;
}

describe('extended-hours entry study (N655)', () => {
  it('fetches only 04:00 to 10:46 ET of the next day, back to back', () => {
    const { windows, start, end } = morningWindows('2026-06-04'); // summer: ET = UTC-4
    expect(start).toBe('2026-06-04T08:00:00Z');
    expect(end).toBe('2026-06-04T14:45:59.999999999Z');
    const quotes = windows.filter((w) => w.stream === 'quotes');
    expect(quotes.map((w) => w.start)).toEqual([
      '2026-06-04T08:00:00Z',
      '2026-06-04T13:30:00Z',
      '2026-06-04T14:00:00Z',
    ]);
    expect(windows.filter((w) => w.stream === 'trades')).toHaveLength(1);
    const winter = morningWindows('2026-01-05');
    expect(winter.start).toBe('2026-01-05T09:00:00Z');
  });

  it('steps over weekends and holidays', () => {
    expect(previousTradingDay('2026-01-20')).toBe('2026-01-16'); // MLK day 01-19
    expect(previousTradingDay('2026-06-08')).toBe('2026-06-05');
  });

  it('pairs each study day with T-1 and T+1 and finds where T+1 is stored', async () => {
    const h = await home();
    await writeFile(
      join(trackbDir(h), 'selected-SPY.json'),
      JSON.stringify({ calm: ['2026-06-03'], normal: ['2026-01-16'], stressed: ['2026-11-30'] }),
    );
    await writeFile(
      join(trackbDir(h), 'data', 'SPY', '2026-06-04.manifest.json'),
      JSON.stringify({ status: 'ok' }),
    );
    await writeFile(
      join(trackbDir(h), 'data', 'SPY', '2026-12-01.manifest.json'),
      JSON.stringify({ status: 'tie_failed' }),
    );
    const pairs = await studyPairs(h, 'SPY');
    expect(pairs.map((p) => [p.T, p.prev, p.next, p.stratum, p.source])).toEqual([
      ['2026-01-16', '2026-01-15', '2026-01-20', 'normal', null],
      ['2026-06-03', '2026-06-02', '2026-06-04', 'calm', 'stored'],
      // a day that failed its tie-out is fetched as a morning, not trusted
      ['2026-11-30', '2026-11-27', '2026-12-01', 'stressed', null],
    ]);
  });

  it('refuses to fetch before Track B QQQ is finished, unless told to', async () => {
    const h = await home();
    expect(qqqFinished(h)).toBe(false);
    await expect(
      runMornings({
        home: h,
        cloud: { ask: () => Promise.reject(new Error('must not fetch')) },
        python: 'python3',
        symbol: 'SPY',
        concurrency: 1,
        now: false,
        log: () => {},
      }),
    ).rejects.toThrow(/QQQ ingest has not finished/);
  });
});
