import { describe, expect, it } from 'vitest';
import { tradingDays } from '../market/calendar';
import { isLongGap, longGapsAhead } from './gaps';

const days = tradingDays('2016-08-01', '2017-03-31');

describe('long gaps in the bars (ADR 0210 item 7)', () => {
  it('is long from 21 sessions without a bar, not at 20', () => {
    expect(isLongGap(days[0]!, days[1]!)).toBe(false);
    expect(isLongGap(days[0]!, days[21]!)).toBe(false); // 20 sessions without a bar
    expect(isLongGap(days[0]!, days[22]!)).toBe(true); // 21
    expect(isLongGap('2016-09-06', '2023-05-15')).toBe(true); // EMC, then a fund
  });

  it('counts sessions, not calendar days, at every start of the year', () => {
    for (let i = 0; i + 22 < days.length; i++) {
      expect(isLongGap(days[i]!, days[i + 21]!), days[i]).toBe(false);
      expect(isLongGap(days[i]!, days[i + 22]!), days[i]).toBe(true);
    }
  });

  it('gives each bar the last bar before the next long gap', () => {
    const series = [...days.slice(0, 3), ...days.slice(40, 42), ...days.slice(80, 82)];
    expect([...longGapsAhead(series)]).toEqual([2, 2, 2, 4, 4, 7, 7]);
    expect([...longGapsAhead(days.slice(0, 3))]).toEqual([3, 3, 3]);
    expect([...longGapsAhead([])]).toEqual([]);
  });
});
