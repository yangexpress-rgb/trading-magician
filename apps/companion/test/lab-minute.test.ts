import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  assertLocalFolder,
  assertUnsealed,
  csvLines,
  dayStored,
  fetchMinuteDay,
  nyMinute,
  sessionMinutes,
  symbolsForDay,
  VP_CSV_HEADER,
  type AskMinuteBars,
} from '../src/lab-minute';

describe('volume-profile minute store (spec v1.1)', () => {
  it('refuses every day from 2020 on', () => {
    expect(() => assertUnsealed('2019-12-31')).not.toThrow();
    expect(() => assertUnsealed('2020-01-02')).toThrow(/sealed/);
    expect(() => assertUnsealed('2025-03-03')).toThrow(/sealed/);
  });

  it('refuses cloud-synced folders', () => {
    expect(() => assertLocalFolder('/Users/y/TM minute')).not.toThrow();
    expect(() =>
      assertLocalFolder('/Users/y/Library/Mobile Documents/com~apple~CloudDocs/x'),
    ).toThrow();
    expect(() => assertLocalFolder('/Users/y/Library/CloudStorage/GoogleDrive-a/x')).toThrow();
    expect(() => assertLocalFolder('/Users/y/Dropbox/x')).toThrow();
  });

  it('counts New York minutes in winter and summer, and short sessions', () => {
    expect(nyMinute('2016-01-04', '2016-01-04T14:30:00Z')).toBe(570);
    expect(nyMinute('2016-01-04', '2016-01-04T09:00:00Z')).toBe(240);
    expect(nyMinute('2016-07-05', '2016-07-05T13:30:00Z')).toBe(570);
    expect(sessionMinutes('2016-01-04').closeMinute).toBe(960);
    expect(sessionMinutes('2016-11-25').closeMinute).toBe(780); // day after Thanksgiving
  });

  it('a day holds members of that day and of the next sessions', () => {
    const periods = [
      { symbol: 'AAA', from: '2010-01-01', to: null },
      { symbol: 'OLD', from: '2010-01-01', to: '2016-01-05' }, // last member day 01-04
      { symbol: 'GONE', from: '2010-01-01', to: '2016-01-04' },
      { symbol: 'NEW', from: '2016-01-20', to: null },
      { symbol: 'LATE', from: '2016-03-01', to: null },
    ];
    expect(symbolsForDay('2016-01-04', '2016-02-03', periods)).toEqual(['AAA', 'NEW', 'OLD']);
  });

  it('keeps bars from 04:00 to before the close, sorted, one per minute', () => {
    const bar = (t: string, c: number) => ({ t, o: c, h: c + 1, l: c - 1, c, v: 10, vw: c, n: 3 });
    const lines = csvLines(
      '2016-01-04',
      'AAA',
      'AAA',
      [
        bar('2016-01-04T14:31:00Z', 2),
        bar('2016-01-04T08:59:00Z', 0), // 03:59: dropped
        bar('2016-01-04T14:30:00Z', 1),
        bar('2016-01-04T21:00:00Z', 9), // 16:00: dropped
        bar('2016-01-04T14:30:00Z', 5), // same minute again: first kept
      ],
      960,
    );
    expect(lines).toEqual(['AAA,AAA,570,1,2,0,1,10,1,3', 'AAA,AAA,571,2,3,1,2,10,2,3']);
  });

  it('writes the day file, its manifest last, and refuses a sealed day', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vp-'));
    const asked: string[] = [];
    const ask: AskMinuteBars = async (r) => {
      asked.push(`${r.from}-${r.to}:${r.symbols.join('+')}`);
      const t = r.from === '04:00' ? '2016-01-04T12:00:00Z' : '2016-01-04T14:30:00Z';
      return {
        bars: Object.fromEntries(
          r.symbols.map((s) => [s, JSON.stringify([{ t, o: 1, h: 2, l: 0.5, c: 1.5, v: 7 }])]),
        ),
      };
    };
    const m = await fetchMinuteDay(dir, ask, '2016-01-04', ['AAA', 'BBB'], () => new Date(0));
    expect(asked).toEqual(['04:00-09:30:AAA+BBB', '09:30-16:00:AAA+BBB']);
    expect(m.rows).toBe(4);
    const body = await readFile(join(dir, '2016', '2016-01-04.csv.gz'));
    expect(createHash('sha256').update(body).digest('hex')).toBe(m.sha256);
    const text = gunzipSync(body).toString();
    expect(text.split('\n')[0]).toBe(VP_CSV_HEADER);
    expect(text).toContain('AAA,AAA,420,1,2,0.5,1.5,7,,');
    expect(await dayStored(dir, '2016-01-04')).toBe(true);
    expect(await dayStored(dir, '2016-01-05')).toBe(false);
    await expect(fetchMinuteDay(dir, ask, '2020-01-02', ['AAA'])).rejects.toThrow(/sealed/);
  });
});
