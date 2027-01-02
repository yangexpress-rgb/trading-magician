import { describe, expect, it } from 'vitest';
import {
  chain,
  closesByDay,
  compound,
  correlation,
  drawdownShares,
  onCalendar,
  sleeves,
  worstDrawdown,
  yearly,
  type Day,
  type EquityPoint,
} from './combine';
import { RUNS, SPLITS } from './definitions';
import { parseTbill } from './browser';
import { checkRun, runStudy, type StoredRun } from './study';

const pt = (time: string, equity: number, cash = 0, gross = equity - cash): EquityPoint => ({
  time,
  equity: String(equity),
  cash: String(cash),
  grossExposure: String(gross),
});
const day = (date: string, ret: number, cashShare = 0, exposureShare = 1): Day => ({
  date,
  ret,
  cashShare,
  exposureShare,
});

describe('combined-account study', () => {
  it('takes the last point of each New York day', () => {
    const days = closesByDay([
      pt('2016-01-04T15:00:00Z', 100),
      pt('2016-01-04T20:55:00Z', 101),
      pt('2016-01-05T04:00:00Z', 102), // 23:00 NY on Jan 4
      pt('2016-01-05T21:00:00Z', 103),
    ]);
    expect(days.map((d) => [d.date, d.equity])).toEqual([
      ['2016-01-04', 102],
      ['2016-01-05', 103],
    ]);
  });

  it('chains pieces by return, each against its own starting capital', () => {
    const days = chain(
      [
        {
          initialCapital: 100,
          equity: [pt('2016-01-04T21:00:00Z', 110), pt('2016-01-05T21:00:00Z', 121)],
        },
        { initialCapital: 10, equity: [pt('2016-01-06T21:00:00Z', 11)] },
      ],
      '2016-01-01',
      '2024-12-31',
    );
    expect(days.map((d) => Number(d.ret.toFixed(6)))).toEqual([0.1, 0.1, 0.1]);
  });

  it('drops days outside the study', () => {
    const days = chain(
      [
        {
          initialCapital: 100,
          equity: [pt('2024-12-31T21:00:00Z', 100), pt('2025-01-02T21:00:00Z', 200)],
        },
      ],
      '2016-01-01',
      '2024-12-31',
    );
    expect(days.map((d) => d.date)).toEqual(['2024-12-31']);
  });

  it('fills missing calendar days with no return', () => {
    const d = onCalendar(
      [day('2016-01-05', 0.1, 0.2, 0.8)],
      ['2016-01-04', '2016-01-05', '2016-01-06'],
    );
    expect(d.map((x) => [x.ret, x.cashShare])).toEqual([
      [0, 1],
      [0.1, 0.2],
      [0, 0.2],
    ]);
  });

  it('keeps sleeves apart and rebalances on the first day of a year at a cost', () => {
    const a = [day('2016-12-30', 1), day('2017-01-03', 0)];
    const b = [day('2016-12-30', 0), day('2017-01-03', 0)];
    const r = sleeves([a, b], [0.5, 0.5], { rebalanceYearly: true, costBps: 100 });
    expect(r.value[0]).toBeCloseTo(1.5);
    // Sleeves 1.0 and 0.5 go back to 0.75 each; 0.25 moves in each, at 1% of the invested part.
    expect(r.value[1]).toBeCloseTo(1.5 - 0.005);
    expect(r.sleeves[0]?.[1]).toBeCloseTo((1.5 - 0.005) / 2);
  });

  it('pays interest on the cash share of the day before', () => {
    const a = [day('2016-01-04', 0, 1, 0), day('2016-01-05', 0, 1, 0)];
    const r = sleeves([a], [1], { rebalanceYearly: false, costBps: 0, cashRate: () => 0.01 });
    expect(r.value[1]).toBeCloseTo(1.01 * 1.01);
  });

  it('finds the worst drawdown and its recovery', () => {
    const dates = ['d1', 'd2', 'd3', 'd4', 'd5'];
    const dd = worstDrawdown(dates, [1.2, 0.9, 1.0, 1.25, 1.1]);
    expect(dd.depth).toBeCloseTo(0.25);
    expect([dd.peak, dd.trough, dd.recovered]).toEqual(['d1', 'd2', 'd4']);
  });

  it('measures calendar-year returns and compound return', () => {
    const y = yearly(['2016-12-30', '2017-12-29'], [1.1, 1.21]);
    expect(y.get('2016')).toBeCloseTo(0.1);
    expect(y.get('2017')).toBeCloseTo(0.1);
    expect(compound('2016-01-01', ['2016-12-31'], [1.1])).toBeCloseTo(0.1, 2);
  });

  it('correlates and splits a drawdown by sleeve', () => {
    expect(correlation([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1);
    const a = [day('d1', 0), day('d2', -0.2)];
    const b = [day('d1', 0), day('d2', -0.1)];
    const r = sleeves([a, b], [0.5, 0.5], { rebalanceYearly: false, costBps: 0 });
    const s = drawdownShares(r, worstDrawdown(r.dates, r.value));
    expect(s.sleeves[0]).toBeCloseTo(2 / 3);
  });

  it('declares splits that add to one', () => {
    for (const w of Object.values(SPLITS))
      expect(Object.values(w).reduce((s, x) => s + x, 0)).toBeCloseTo(1);
    expect(RUNS.strategies.S00553).toHaveLength(18);
    expect(RUNS.s00553OneBp).toHaveLength(18);
  });

  it('refuses a run that reads sealed days or carries another cost', () => {
    const run = (to: string, slip: string, last = '2024-12-31T21:00:00Z'): StoredRun => ({
      id: 'x',
      status: 'completed',
      inputs: { from: '2023-01-01', to, slippageBps: slip, initialCapital: '100' },
      result: { equity: [pt(last, 100)] },
    });
    expect(checkRun(run('2025-01-01', '5'), '5')).toBeNull();
    expect(checkRun(run('2025-07-01', '5'), '5')).toMatch(/ends after/);
    expect(checkRun(run('2025-01-01', '1'), '5')).toMatch(/slippage/);
    expect(checkRun(run('2025-01-01', '5', '2025-01-02T21:00:00Z'), '5')).toMatch(/points from/);
  });

  it('runs end to end on flat synthetic runs and states the rule 2 outcome', () => {
    const runs = new Map<string, StoredRun>();
    const curve = (rate: number): EquityPoint[] => {
      const out: EquityPoint[] = [];
      let e = 100;
      for (
        let t = Date.parse('2016-01-04T21:00:00Z');
        t <= Date.parse('2016-03-31T21:00:00Z');
        t += 86_400_000
      ) {
        e *= 1 + rate * Math.sin(t / 5e8);
        out.push(pt(new Date(t).toISOString(), e, e * 0.5));
      }
      return out;
    };
    const all = [
      ...Object.values(RUNS.strategies).flat(),
      ...RUNS.s00553OneBp,
      ...Object.values(RUNS.references).flat(),
    ];
    all.forEach((id, i) =>
      runs.set(id, {
        id,
        status: 'completed',
        inputs: {
          from: '2016-01-01',
          to: '2021-01-01',
          slippageBps: RUNS.s00553OneBp.includes(id) ? '1' : '5',
          initialCapital: '100',
        },
        result: { equity: curve(0.001 * ((i % 5) + 1)) },
      }),
    );
    const r = runStudy(runs, parseTbill('observation_date,TB3MS\n2016-01-01,0.26\n'));
    expect(r.lines.find((l) => l.label === 'Split A')).toBeDefined();
    expect(r.rule2.reason).toMatch(/rule 2|beat/);
  });
});
