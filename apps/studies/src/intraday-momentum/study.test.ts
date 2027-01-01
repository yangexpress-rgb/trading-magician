import { tradingDays } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { a1Rows, net, runA1 } from './a1';
import { applySchedule, checkMarks } from './a2';
import { months } from './data';
import { buildDays, pricePath, type DailyRow, type Minute } from './days';
import { calibrateA1, calibrateA2, plantA1, plantA2, plantPasses } from './plant';
import { normal, percentile, permuteWithin, rng } from './stats';

describe('intraday momentum study', () => {
  it('splits the read into months', () => {
    expect(months('2015-12-01', '2016-02-10')).toEqual([
      ['2015-12-01', '2015-12-31'],
      ['2016-01-01', '2016-01-31'],
      ['2016-02-01', '2016-02-10'],
    ]);
  });

  it('carries the last price through minutes with no trade', () => {
    const minutes = new Map([
      [
        '2016-01-04',
        [
          { t: 0, o: 10, h: 11, l: 10, c: 11, v: 1 },
          { t: 2, o: 11, h: 12, l: 11, c: 12, v: 1 },
        ] as Minute[],
      ],
    ]);
    const { days } = buildDays([['2016-01-04', 10, 12, 10, 12]], minutes);
    const path = pricePath(days.get('2016-01-04')!);
    expect([...path.slice(0, 4)]).toEqual([10, 11, 11, 12]);
    expect(path.length).toBe(391);
  });

  it('checks from 10:00 to 15:30, and to 12:30 on a half day', () => {
    expect(checkMarks(390)).toEqual([30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 360]);
    expect(checkMarks(210).at(-1)).toBe(180);
  });

  it('takes a cost each side', () => {
    expect(net(1, 0.001, 1)).toBeCloseTo(0.0008, 12);
    expect(net(-1, 0.001, 1)).toBeCloseTo(-0.0012, 12);
    expect(net(0, 0.001, 1)).toBe(0);
    // Long at 100, flip short at 110, closed at 99: +10% then +10%, no cost.
    expect(applySchedule([100, 110], 99, [1, -1], 0).r).toBeCloseTo(1.1 * 1.1 - 1, 12);
    expect(applySchedule([100, 110], 99, [1, -1], 0).entries).toBe(2);
    expect(applySchedule([100], 100, [1], 10).r).toBeCloseTo(0.999 / 1.001 - 1, 12);
  });

  it('permutes only within a group', () => {
    const groups = ['a', 'b', 'a', 'b', 'a'];
    const p = permuteWithin(groups, rng(1));
    p.forEach((to, i) => expect(groups[to]).toBe(groups[i]));
    expect([...p].sort()).toEqual([0, 1, 2, 3, 4]);
    expect(percentile([1, 2, 3, 4, 5], 50)).toBe(3);
  });

  it('A1 finds a planted late-day effect and nothing where none was planted', () => {
    // Synthetic SPY: the last half hour is noise unrelated to the day's move so far.
    const rand = rng(3);
    const sessions = tradingDays('2015-12-01', '2024-12-31');
    const daily: DailyRow[] = [];
    const minutes = new Map<string, Minute[]>();
    const vix = new Map<string, number>();
    let close = 100;
    for (const date of sessions) {
      const open = close;
      let p = open;
      const list: Minute[] = [];
      for (let t = 0; t < 390; t++) {
        const next = p * (1 + normal(rand) * 0.0005);
        list.push({ t, o: p, h: Math.max(p, next), l: Math.min(p, next), c: next, v: 1 });
        p = next;
      }
      minutes.set(date, list);
      daily.push([date, open, p, p, p]);
      vix.set(date, 10 + 20 * rand());
      close = p;
    }
    const { days } = buildDays(daily, minutes);
    const made = a1Rows(days, days, vix, sessions);
    expect(made.rows.length).toBeGreaterThan(2200);
    const lines = plantA1('A1 synthetic', made.rows, 11);
    expect(plantPasses(lines, [calibrateA1('A1 synthetic', made.rows, 11)])).toBe(true);
    // The real rule on noise does not hold.
    expect(runA1('noise', 'SPY', 'SPY', made, true).verdict?.holds).toBe(false);
  }, 120_000);

  it('A2 finds planted momentum and nothing in a random walk', () => {
    const lines = plantA2();
    expect(lines.map((l) => [l.copy, l.found])).toEqual([
      ['nothing planted', false],
      ['planted', true],
    ]);
    const c = calibrateA2();
    expect(c.pass).toBe(true);
  }, 120_000);
});
