import { tradingDays } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import type { Minute } from '../intraday-momentum/days';
import { normal, rng } from '../intraday-momentum/stats';
import { memberDaysOf, sampled } from './data';
import { ORB } from './definitions';
import { checksOf, nameDays, type Daily, type Record } from './features';
import { handCheck } from './handcheck';
import { runPlant } from './plant';
import { dayReturn, flipControl, outcome, picks, verdictOf, type Outcome } from './portfolio';
import { openingRange, sideOf, tradeOf } from './trade';

const m = (t: number, o: number, h: number, l: number, c: number, v = 100): Minute => ({
  t,
  o,
  h,
  l,
  c,
  v,
});
/** A rising range 100 to 101 (high 101, low 99.5). */
const range = [
  m(0, 100, 100.5, 99.5, 100.2),
  m(1, 100.2, 100.6, 100, 100.4),
  m(4, 100.4, 101, 100.3, 101),
];

describe('the rules of one day', () => {
  it('joins the first five minutes and reads the side', () => {
    const or = openingRange(range, 5);
    expect(or).toEqual({ o: 100, h: 101, l: 99.5, c: 101, v: 300 });
    expect(sideOf(or!)).toBe(1);
    expect(openingRange(range.slice(1), 5)).toBeNull();
    expect(sideOf({ o: 1, h: 1, l: 1, c: 1, v: 1 })).toBe(0);
  });

  it('enters at the level, or at an open past it, and exits at the close', () => {
    const or = openingRange(range, 5)!;
    const day = [
      ...range,
      m(5, 100.9, 100.95, 100.8, 100.9),
      m(6, 100.9, 101.2, 100.9, 101.1),
      m(389, 101.1, 101.6, 101, 101.5),
    ];
    const t = tradeOf(day, 390, or, 1, 0.5, 5)!;
    expect(t.entry).toBe(101);
    expect(t.entryT).toBe(6);
    expect(t.stopped.cautious).toBe(false);
    expect(t.gross.cautious).toBeCloseTo(101.5 / 101 - 1, 12);
    const gap = tradeOf(
      [...range, m(5, 101.3, 101.4, 101.2, 101.3), m(389, 101.3, 101.3, 101.3, 101.3)],
      390,
      or,
      1,
      0.5,
      5,
    )!;
    expect(gap.entry).toBe(101.3);
    expect(tradeOf([...range, m(5, 100, 100.5, 99, 100)], 390, or, 1, 0.5, 5)).toBeNull();
  });

  it('stops at the stop, or at an open past it', () => {
    const or = openingRange(range, 5)!;
    const touch = tradeOf(
      [
        ...range,
        m(5, 100.9, 101.1, 100.9, 101),
        m(6, 101, 101, 100.4, 100.5),
        m(389, 100.5, 102, 100.5, 102),
      ],
      390,
      or,
      1,
      0.5,
      5,
    )!;
    expect(touch.exit.cautious).toBe(100.5);
    expect(touch.stopped.other).toBe(true);
    const gapped = tradeOf(
      [...range, m(5, 100.9, 101.1, 100.9, 101), m(6, 100.2, 100.3, 100, 100.1)],
      390,
      or,
      1,
      0.5,
      5,
    )!;
    expect(gapped.exit.other).toBe(100.2);
  });

  it('reads a stop in the entry minute both ways', () => {
    const or = openingRange(range, 5)!;
    const t = tradeOf(
      [...range, m(5, 100.9, 101.2, 100.4, 101.1), m(389, 101.1, 101.9, 101, 101.8)],
      390,
      or,
      1,
      0.5,
      5,
    )!;
    expect(t.sameMinute).toBe(true);
    expect(t.exit.cautious).toBe(100.5);
    expect(t.stopped.cautious).toBe(true);
    expect(t.exit.other).toBe(101.8);
    expect(t.stopped.other).toBe(false);
  });

  it('mirrors it all for a short', () => {
    const down = [m(0, 100, 100.5, 99.5, 99.8), m(4, 99.8, 99.9, 99, 99.2)];
    const or = openingRange(down, 5)!;
    expect(sideOf(or)).toBe(-1);
    const t = tradeOf(
      [...down, m(5, 99.3, 99.3, 98.8, 98.9), m(389, 98.9, 99, 98, 98)],
      390,
      or,
      -1,
      0.5,
      5,
    )!;
    expect(t.entry).toBe(99);
    expect(t.stop).toBe(99.5);
    expect(t.gross.cautious).toBeCloseTo(-(98 / 99 - 1), 12);
  });
});

/** One synthetic name walking at random (seeded), with its daily bars. */
function walk(seed: number, days: string[], loud = 1) {
  const rand = rng(seed);
  let p = 50;
  const daily: Daily[] = [];
  const minutes = new Map<string, Minute[]>();
  for (const d of days) {
    const list: Minute[] = [];
    for (let t = 0; t < 390; t++) {
      const o = p;
      const c = o * (1 + normal(rand) * 0.001);
      list.push(
        m(t, o, Math.max(o, c) * 1.0003, Math.min(o, c) * 0.9997, c, t < 5 ? 3000 * loud : 3000),
      );
      p = c;
    }
    minutes.set(d, list);
    daily.push([
      d,
      list[0]!.o,
      Math.max(...list.map((x) => x.h)),
      Math.min(...list.map((x) => x.l)),
      p,
      390 * 3000,
    ]);
  }
  return { daily, minutes };
}

describe('a name over its member days', () => {
  const days = tradingDays('2016-01-04', '2016-03-31');
  it('needs 14 sessions before the averages, the ATR and the relative volume', () => {
    const { daily, minutes } = walk(3, days);
    const { records, missing } = nameDays('X', daily, minutes, days);
    expect(missing).toEqual([]);
    expect(records[13]!.relVol).toBeNull();
    expect(records[14]!.relVol).toBeCloseTo(1, 9);
    expect(records[14]!.avgVolume).toBe(390 * 3000);
    expect(records[13]!.atr).toBeNull();
    expect(records[15]!.atr).toBeGreaterThan(0);
    expect(checksOf(records[13]!).history).toBe(false);
  });

  it('counts member-days with no minutes or no first minute', () => {
    const { daily, minutes } = walk(4, days);
    minutes.delete(days[20]!);
    minutes.set(days[21]!, minutes.get(days[21]!)!.slice(1));
    const { missing } = nameDays('X', daily, minutes, days);
    expect(missing).toEqual([
      { date: days[20], why: 'noMinutes' },
      { date: days[21], why: 'noFirstMinute' },
    ]);
  });

  it('agrees with the independent recomputation on every day', () => {
    const { daily, minutes } = walk(5, days);
    const { records } = nameDays('X', daily, minutes, days);
    const samples = records.map((r) => ({
      symbol: 'X',
      date: r.date,
      length: 390,
      atr: r.atr,
      minutes: minutes
        .get(r.date)!
        .map(
          (x) => [x.t, x.o, x.h, x.l, x.c, x.v] as [number, number, number, number, number, number],
        ),
    }));
    const h = handCheck(samples, new Map(records.map((r) => [r.date, [r]])));
    expect(h.agree).toBe(samples.length);
    expect(h.passes).toBe(true);
  });
});

const rec = (symbol: string, relVol: number, gross: number, entry = 100): Record => ({
  date: '2016-02-01',
  symbol,
  side: 1,
  relVol,
  open: 100,
  avgVolume: 2e6,
  atr: 2,
  trade: {
    side: 1,
    entryT: 6,
    entry,
    stop: entry - 0.2,
    sameMinute: false,
    stopped: { cautious: false, other: false },
    exit: { cautious: entry * (1 + gross), other: entry * (1 + gross) },
    gross: { cautious: gross, other: gross },
  },
});

describe('the portfolio', () => {
  it('takes the top 20 by relative volume, at least 1.0', () => {
    const recs = Array.from({ length: 30 }, (_, i) => rec(`S${i}`, 0.5 + i * 0.1, 0.01));
    const p = picks(recs);
    expect(p.length).toBe(20);
    expect(p[0]!.symbol).toBe('S29');
    expect(picks(recs.slice(0, 6)).length).toBe(1);
  });

  it('holds 5% slots and pays the cost on both sides', () => {
    expect(dayReturn([rec('A', 2, 0.01)], 'cautious', 'verdict')).toBeCloseTo(
      0.05 * (0.01 - 0.001),
      12,
    );
    expect(dayReturn([rec('A', 2, 0.01, 35)], 'cautious', 'paperCommission')).toBeCloseTo(
      0.05 * (0.01 - 0.0002),
      12,
    );
  });

  it('flips whole days: a market with no edge centres on minus the costs', () => {
    const days = tradingDays('2016-01-04', '2016-12-30');
    const rand = rng(9);
    const map = new Map(days.map((d) => [d, [rec('A', 2, normal(rand) * 0.01)]]));
    const c = flipControl(map, days, 'cautious', 400, 1);
    expect(c.centreBps).toBeCloseTo(-0.05 * 10, 0);
  });

  it('labels a sign disagreement between the readings', () => {
    const o = (bps: number): Outcome =>
      ({
        pooled: { costs: { verdict: { meanBps: bps } } },
        windows: {
          W1: { costs: { verdict: { meanBps: bps } } },
          W2: { costs: { verdict: { meanBps: bps } } },
        },
      }) as unknown as Outcome;
    const ctl = { draws: 1, centreBps: 0, p95Bps: 1 };
    expect(verdictOf(o(3), o(2), ctl, ctl).label).toBe('holds');
    expect(verdictOf(o(3), o(-1), ctl, ctl).label).toBe('not settled on minute bars');
    expect(verdictOf(o(0.5), o(0.4), ctl, ctl).label).toBe('does not hold');
  });

  it('counts every trading day, a day without picks as 0', () => {
    const days = tradingDays('2016-01-04', '2016-01-08');
    const o = outcome(new Map([[days[0]!, [rec('A', 2, 0.02)]]]), days, 'cautious');
    expect(o.pooled.costs.verdict.days).toBe(5);
    expect(o.pooled.trades.trades).toBe(1);
  });
});

describe('the load', () => {
  it('names member-days by the company the store holds, and counts stays with none', () => {
    const { names, unpriced } = memberDaysOf([
      {
        group: 'sp500',
        symbol: 'FB',
        from: '2016-01-04',
        to: '2016-01-08',
        instrumentId: 1,
        heldAs: 'META',
      },
      {
        group: 'ndx',
        symbol: 'FB',
        from: '2016-01-04',
        to: '2016-01-08',
        instrumentId: 1,
        heldAs: 'META',
      },
      {
        group: 'sp500',
        symbol: 'OLD',
        from: '2016-01-04',
        to: '2016-01-05',
        instrumentId: null,
        heldAs: null,
      },
    ]);
    expect(names.get('META')?.length).toBe(5);
    expect(unpriced).toEqual([{ symbol: 'OLD', from: '2016-01-04', to: '2016-01-05', days: 2 }]);
    expect(typeof sampled('META', '2016-01-04')).toBe('boolean');
  });
});

describe('the known answer', () => {
  it('finds the planted drift, about 0 without it, and the flip control calibrates', () => {
    const p = runPlant({ names: 40, planted: 20, days: 80 }, 4);
    expect(p.lines[0]!.found).toBe(true);
    expect(Math.abs(p.lines[0]!.grossBps - ORB.plant.driftBps)).toBeLessThan(1);
    expect(p.lines[1]!.found).toBe(true);
    expect(p.passes).toBe(true);
  }, 120_000);
});
