import { describe, expect, it } from 'vitest';
import { tradingDays } from '@tm/domain';
import { sampleDays, summarizeBars, tickerOn, type IntradayBar } from '../src/lab-premarket';

// 2016-01-04: New York is UTC-5, so 09:05 = 14:05Z and 09:30 = 14:30Z.
const CUTOFF = Date.parse('2016-01-04T14:05:00Z');
const OPEN = Date.parse('2016-01-04T14:30:00Z');
const bar = (t: string, c: number, v: number, vw = c): IntradayBar => ({
  t: `2016-01-04T${t}:00Z`,
  o: c - 0.1,
  h: c + 0.2,
  l: c - 0.3,
  c,
  v,
  vw,
});

describe('members’ pre-market summary (index outlook §5)', () => {
  it('keeps bars starting before 09:05 as pre-market and the 09:30 bar as the open', () => {
    const r = summarizeBars(
      '2016-01-04',
      'AAPL',
      'AAPL',
      [
        bar('14:30', 105, 5000), // 09:30 bar
        bar('13:00', 100, 100, 99.5), // 08:00
        bar('14:00', 102, 300, 102.5), // 09:00 bar, ends 09:05: still pre-market
        bar('14:05', 103, 50), // 09:05 bar: after the cutoff, ignored
      ],
      CUTOFF,
      OPEN,
    );
    expect(r.preBars).toBe(2);
    expect(r.preFirstT).toBe('2016-01-04T13:00:00Z');
    expect(r.preLastT).toBe('2016-01-04T14:00:00Z');
    expect(r.preLast).toBe(102);
    expect(r.preHigh).toBeCloseTo(102.2, 9);
    expect(r.preLow).toBeCloseTo(99.7, 9);
    expect(r.preVolume).toBe(400);
    expect(r.preVwap).toBeCloseTo((99.5 * 100 + 102.5 * 300) / 400, 9);
    expect(r.open0930).toBeCloseTo(104.9, 9);
    expect(r.close0935).toBe(105);
    expect(r.volume0930).toBe(5000);
  });

  it('a member with no pre-market trade counts as zero bars, prices empty', () => {
    const r = summarizeBars('2016-01-04', 'XYZ', 'XYZ', [], CUTOFF, OPEN);
    expect(r).toMatchObject({
      preBars: 0,
      preLast: null,
      preVolume: 0,
      preVwap: null,
      close0935: null,
    });
  });

  it('reads a member under the ticker it traded as that day', () => {
    expect(tickerOn('AABA', '2017-06-16')).toBe('YHOO');
    expect(tickerOn('AABA', '2017-06-19')).toBe('AABA');
    expect(tickerOn('MSFT', '2016-01-04')).toBe('MSFT');
  });

  it('samples the same evenly spread days of each year', () => {
    const days = tradingDays('2016-01-04', '2017-12-29');
    const got = sampleDays(days, 12);
    expect(got).toHaveLength(24);
    expect(got.filter((d) => d.startsWith('2016'))).toHaveLength(12);
    expect(sampleDays(days, 12)).toEqual(got);
    expect(new Set(got.map((d) => d.slice(0, 7))).size).toBe(24); // one a month
  });
});
