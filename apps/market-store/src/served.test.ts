import { tradingDays } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { alpacaPrice } from './adjust';
import { computeFactors, multipliers, type FactorAction, type FactorRow } from './factors';
import { rowsAsServed, simplestFraction, type ServedDay } from './served';

/**
 * Factors as Alpaca applied them (N838, N852), from bars made up here: raw prices, and both
 * adjusted versions rounded by Alpaca's rule for what "Alpaca" did, which the list of actions the
 * store holds says only in part.
 */

interface Applied {
  day: string;
  split?: Decimal.Value;
  /** Dividends and spin-offs, from the raw close before. */
  rest?: (close: Decimal) => Decimal;
}

const FROM = '2021-01-04';
const LAST = '2024-06-28';
const cents = (x: number) => Number(x.toFixed(2));

/** Bars of a stock near `price`, and what `applied` made of them. */
function market(price: number, applied: Applied[]) {
  const days = tradingDays(FROM, LAST);
  let level = price;
  const raw = days.map((day, i) => {
    const e = applied.find((a) => a.day === day);
    if (e?.split) level *= new Decimal(e.split).toNumber();
    const c = level * (1 + 0.03 * Math.sin(i * 1.7) + 0.02 * Math.sin(i * 0.31));
    return [c * 0.998, c * 1.011, c * 0.987, c].map(cents);
  });
  const events = applied.map((a) => {
    const split = new Decimal(a.split ?? 1);
    const close = new Decimal(raw[days.indexOf(a.day) - 1]![3]!);
    return {
      exDate: a.day,
      splitRatio: split.toString(),
      dividendFactor: (a.rest?.(close.times(split)) ?? new Decimal(1)).toString(),
      spinoffFactor: '1',
      status: 'ok' as const,
    };
  });
  const by = multipliers(days, events, LAST);
  const served: ServedDay[] = days.map((day, i) => {
    const { split, all } = by[i]!;
    const px = (m: Decimal) => raw[i]!.map((x) => (m.eq(1) ? x : alpacaPrice(x, split, m)));
    return { day, raw: raw[i]!, split: px(split), all: px(all) };
  });
  return { days: served, by, closes: days.map((day, i) => ({ day, c: String(raw[i]![3]) })) };
}

let ids = 0;
const act = (kind: FactorAction['kind'], exDate: string, rest: Partial<FactorAction> = {}) => ({
  id: `a${(ids += 1)}`,
  kind,
  exDate,
  oldRate: null,
  newRate: null,
  cashRate: null,
  ...rest,
});
const dividend = (day: string, cash: string) => act('cash_dividend', day, { cashRate: cash });
const paid = (cash: Decimal.Value) => (close: Decimal) =>
  new Decimal(1).minus(new Decimal(cash).div(close));

function read(
  m: ReturnType<typeof market>,
  actions: FactorAction[],
  current: FactorRow[] = [],
  asOf = LAST,
) {
  return rowsAsServed({
    days: m.days,
    rowsWith: (moves) => computeFactors(m.closes, actions, asOf, moves),
    actions,
    current,
    asOf,
  });
}
const rest = (r: FactorRow) => new Decimal(r.dividendFactor).times(r.spinoffFactor);
/** The largest relative difference between the rows' multipliers and what was applied. */
function error(m: ReturnType<typeof market>, rows: FactorRow[]) {
  const got = multipliers(
    m.days.map((d) => d.day),
    rows,
    LAST,
  );
  return Math.max(...got.map((g, i) => Math.abs(g.all.div(m.by[i]!.all).toNumber() - 1)));
}

const A = '2022-03-10';
const B = '2022-09-15';
const C = '2023-05-11';

describe('factors as Alpaca applied them (N852)', () => {
  it('finds a move no list names that only a stock’s first weeks are under (N880)', () => {
    // UAA: a class C share for each share, 66 of 2,700 days after the first bar, and no other event.
    const m = market(85, [
      { day: '2021-02-01', rest: (c) => new Decimal(1).minus(c.div(2).div(c)) },
    ]);
    const r = read(m, []);
    expect(r.rows).toMatchObject([{ exDate: '2021-02-01', status: 'vendor_adjusted' }]);
    expect(error(m, r.rows)).toBeLessThan(1e-6);
    expect(r.after).toBe(r.prices);
    // The next night keeps it.
    expect(read(m, [], r.rows).rows).toEqual(r.rows);
  });

  it('comes to an end when a long stretch agrees except for its own newest days (N910)', () => {
    // The walk stayed on one day for good: 99% of the days agree, and the three it starts with do not.
    const m = market(85, [{ day: '2024-06-26', rest: paid('12.5') }]);
    const r = read(m, []);
    expect(r.rows).toMatchObject([{ exDate: '2024-06-26', status: 'vendor_adjusted' }]);
    expect(error(m, r.rows)).toBeLessThan(1e-6);
    expect(r.after).toBe(r.prices);
    expect(read(m, [], r.rows).rows).toEqual(r.rows);
    // The same before a listed event, where the days after it have no such move.
    const both = market(85, [
      { day: B, rest: paid('9.25') },
      { day: '2022-09-20', rest: paid('0.4') },
    ]);
    const s = read(both, [dividend('2022-09-20', '0.4')]);
    expect(s.rows.map((x) => x.exDate)).toEqual([B, '2022-09-20']);
    expect(error(both, s.rows)).toBeLessThan(1e-6);
  });

  it('leaves the arithmetic alone where it gives Alpaca’s prices', () => {
    const m = market(61, [
      { day: A, rest: paid('0.41') },
      { day: B, split: '0.25' },
      { day: C, rest: paid('0.12') },
    ]);
    const actions = [
      dividend(A, '0.41'),
      act('forward_split', B, { oldRate: '1', newRate: '4' }),
      dividend(C, '0.12'),
    ];
    const r = read(m, actions);
    expect(r).toMatchObject({ corrected: false, after: r.prices });
    expect(r.rows).toEqual(
      computeFactors(m.closes, actions, LAST).map((x) => ({ ...x, status: 'ok' })),
    );
  });

  it('finds the events no list names, a split as its plain ratio', () => {
    const m = market(61, [
      { day: A, rest: paid('0.41') },
      { day: B, split: new Decimal(2).div(3) },
      { day: C, rest: paid('0.35') },
    ]);
    const r = read(m, [dividend(A, '0.41')]);
    expect(r.rows.map((x) => [x.exDate, x.status, x.actionIds.length])).toEqual([
      [A, 'ok', 1],
      [B, 'vendor_adjusted', 0],
      [C, 'vendor_adjusted', 0],
    ]);
    expect(Number(r.rows[1]!.splitRatio)).toBe(2 / 3);
    expect(r.after).toBe(r.prices);
    expect(error(m, r.rows)).toBeLessThan(1e-6);
  });

  it('reads a stock dividend given as the shares held afterwards, and one listed twice', () => {
    const m = market(48, [
      { day: A, split: new Decimal(1).div('1.05') },
      { day: B, split: new Decimal(1).div('1.05') },
    ]);
    const r = read(m, [
      act('stock_dividend', A, { newRate: '1.05' }),
      act('stock_dividend', B, { newRate: '0.05' }),
      act('forward_split', B, { oldRate: '1', newRate: '1.05' }),
    ]);
    for (const x of r.rows) expect(Number(x.splitRatio)).toBeCloseTo(1 / 1.05, 14);
    expect(r.after).toBe(r.prices);
  });

  it('takes the close Alpaca priced a dividend at, to the last digit', () => {
    const other = new Decimal('246.18');
    const m = market(251.3, [
      { day: B, rest: () => new Decimal(1).minus(new Decimal(2).div(other)) },
    ]);
    const [row] = read(m, [dividend(B, '2')]).rows;
    expect(row!.status).toBe('vendor_adjusted');
    expect(Math.abs(Number(row!.dividendFactor) / (1 - 2 / 246.18) - 1)).toBeLessThan(1e-14);
  });

  it('gives an event Alpaca never applied no weight', () => {
    const m = market(33, [{ day: A, rest: paid('0.2') }]);
    const r = read(m, [dividend(A, '0.2'), dividend(B, '0.3')]);
    expect(r.rows.map((x) => [x.exDate, rest(x).eq(1), x.status])).toEqual([
      [A, false, 'ok'],
      [B, true, 'vendor_adjusted'],
    ]);
  });

  it('gives a spin-off without a price its factor beside the day’s dividend', () => {
    const child = new Decimal('41.27');
    const m = market(180, [
      {
        day: C,
        rest: (close) => paid('1.1')(close).times(new Decimal(1).minus(child.div(5).div(close))),
      },
    ]);
    const spin = act('spin_off', C, { oldRate: '5', newRate: '1' });
    const [row] = read(m, [spin, dividend(C, '1.1')]).rows;
    expect(row).toMatchObject({ status: 'vendor_adjusted' });
    // The spun-off company's price is a price in cents, so the factor is exact.
    const close = new Decimal(row!.prevClose!);
    expect(Number(row!.dividendFactor)).toBeCloseTo(1 - 1.1 / close.toNumber(), 14);
    expect(Number(row!.spinoffFactor)).toBeCloseTo(1 - 41.27 / 5 / close.toNumber(), 14);
  });

  it('confirms that Alpaca changed no price for an event without one', () => {
    const m = market(23, []);
    const warrants = act('spin_off', B, { oldRate: '10', newRate: '1' });
    expect(read(m, [warrants]).rows).toMatchObject([
      { spinoffFactor: '1', status: 'vendor_adjusted' },
    ]);
    // Without a served bar it stays open.
    expect(read({ ...m, days: [] }, [warrants]).rows).toMatchObject([{ status: 'unpriced' }]);
  });

  it('moves nothing for single days that fit nothing around them', () => {
    const m = market(90, [{ day: B, rest: paid('0.5') }]);
    for (const at of [40, 41, 300, 700]) {
      const d = m.days[at]!;
      m.days[at] = { ...d, all: d.all.map((x) => cents(x * 1.02)) };
    }
    const actions = [dividend(B, '0.5')];
    expect(read(m, actions).rows).toEqual(computeFactors(m.closes, actions, LAST));
  });

  it('gives the same rows the next night, also once every bar is rounded again', () => {
    const applied: Applied[] = [
      { day: A, rest: () => new Decimal('0.93421337') },
      { day: B, rest: paid('0.35') },
    ];
    const first = read(market(61, applied), []);
    expect(first.rows).toHaveLength(2);
    const again = read(market(61, applied), [], first.rows);
    expect(again.rows).toEqual(first.rows);
    const later = read(
      market(61, [...applied, { day: C, rest: paid('0.4') }]),
      [dividend(C, '0.4')],
      first.rows,
    );
    // Bars rounded at another level tell a factor a digit better, and no more than that.
    expect(later.after).toBe(later.prices);
    for (const [i, r] of first.rows.entries())
      expect(Number(later.rows[i]!.dividendFactor) / Number(r.dividendFactor)).toBeCloseTo(1, 6);
    expect(later.rows[2]).toMatchObject({ exDate: C, status: 'ok' });
  });

  describe('the last ties (N865)', () => {
    const off = new Decimal(1).plus('4e-7');
    const applied = (): Applied[] => [
      { day: A, rest: (c) => paid('0.41')(c).div(off) },
      { day: B, rest: (c) => paid('0.52')(c).times(off) },
      { day: C, rest: paid('0.55') },
    ];
    const listed = [dividend(A, '0.41'), dividend(B, '0.52'), dividend(C, '0.55')];

    it('take the one constant that gives every price, for their own days alone', () => {
      const m = market(361, applied());
      const plain = computeFactors(m.closes, listed, LAST);
      const r = read(m, listed);
      expect(r).toMatchObject({ corrected: true, after: r.prices });
      expect(r.rows.map((x) => x.status)).toEqual(['vendor_adjusted', 'vendor_adjusted', 'ok']);
      expect(error(m, r.rows)).toBeLessThan(4e-7);
      // The days before the older dividend keep the constant they had.
      expect(
        new Decimal(r.rows[0]!.cumAll).div(plain[0]!.cumAll).minus(1).abs().toNumber(),
      ).toBeLessThan(2e-7);
      expect(read(m, listed, r.rows).rows).toEqual(r.rows);
    });

    it('take a split ratio as Alpaca’s volumes show it', () => {
      const ratio = new Decimal('0.7843137255');
      const m = market(61, [{ day: B, split: ratio }]);
      const days = m.days.map((d, i): ServedDay => {
        const shares = 40_000_003 + i * 7_919;
        const { split } = m.by[i]!;
        return { ...d, volume: [shares, new Decimal(shares).div(split).floor().toNumber()] };
      });
      const actions = [act('forward_split', B, { oldRate: '1', newRate: '1.275' })];
      const [row] = read({ ...m, days }, actions).rows;
      expect(row!.status).toBe('vendor_adjusted');
      const off = new Decimal(row!.splitRatio).div(ratio).minus(1).abs().toNumber();
      expect(off).toBeLessThan(5e-10);
      for (const { volume } of days.filter((d) => d.day < B))
        expect(new Decimal(volume![0]).div(row!.splitRatio).floor().toNumber()).toBe(volume![1]);
      // Without the volumes the prices bear the listed ratio out.
      expect(read(m, actions).rows).toMatchObject([{ status: 'ok' }]);
    });

    it('leave a price that no constant near gives', () => {
      const m = market(90, [{ day: B, rest: paid('0.5') }]);
      const d = m.days[40]!;
      m.days[40] = { ...d, all: d.all.map((x) => cents(x + 0.05)) };
      expect(read(m, [dividend(B, '0.5')]).rows).toMatchObject([{ status: 'ok' }]);
    });
  });

  it('gives way to the listed event when the list catches up', () => {
    const m = market(61, [{ day: B, rest: paid('0.35') }]);
    const found = read(m, []).rows;
    expect(found).toMatchObject([{ exDate: B, status: 'vendor_adjusted', actionIds: [] }]);
    const rows = read(m, [dividend(B, '0.35')], found).rows;
    expect(rows).toMatchObject([{ exDate: B, status: 'ok', cashAmount: '0.35' }]);
  });

  it('does not hold an event of today against bars read before Alpaca applied it', () => {
    const m = market(61, [{ day: B, rest: paid('0.35') }]);
    const actions = [dividend(B, '0.35'), dividend('2024-07-01', '0.36')];
    const rows = read(m, actions, [], '2024-07-01').rows;
    expect(rows.map((r) => r.status)).toEqual(['ok', 'ok']);
    expect(Number(rows[1]!.dividendFactor)).toBeLessThan(1);
  });

  it('keeps what it read before when the newest bars are under a dividend still to come (N926)', () => {
    // SKYD's warrants of 2026-10-14 on 2026-12-27: listed, without a price, read off the bars; then
    // Alpaca took a dividend off a day before the store counted it, and the reading was lost.
    const m = market(61, [{ day: B, rest: () => new Decimal('0.7385') }]);
    const spin = act('spin_off', B, { oldRate: '1', newRate: '1' });
    const next = dividend('2024-07-01', '0.2');
    const held = read(m, [spin, next]).rows;
    expect(held).toMatchObject([
      { exDate: B, status: 'vendor_adjusted' },
      { exDate: '2024-07-01', status: 'pending' },
    ]);
    const all = (d: ServedDay) =>
      d.raw.map((x) =>
        alpacaPrice(x, new Decimal(1), new Decimal(d.day < B ? '0.7385' : 1).times('0.9967')),
      );
    const early = { ...m, days: m.days.map((d) => ({ ...d, all: all(d) })) };
    const rest = (r: FactorRow) => Number(r.dividendFactor) * Number(r.spinoffFactor);
    const kept = read(early, [spin, next], held).rows;
    expect(kept.map((r) => r.status)).toEqual(['vendor_adjusted', 'pending']);
    expect(rest(kept[0]!)).toBeCloseTo(0.7385, 4);
    // And found anew, without what was read before.
    expect(rest(read(early, [spin, next]).rows[0]!)).toBeCloseTo(0.7385, 4);
  });

  describe('events after the last bar of a stock that has ended (N859)', () => {
    const ENDED = '2024-12-25';
    const split = (day: string, oldRate: string, newRate: string) =>
      act('reverse_split', day, { oldRate, newRate });
    /** The market's bars with everything multiplied by `f` too, as Alpaca does for a later event. */
    const times = (m: ReturnType<typeof market>, f: Decimal): ReturnType<typeof market> => ({
      ...m,
      by: m.by.map((x) => ({ ...x, all: x.all.times(f) })),
      days: m.days.map((d, i) => ({
        ...d,
        all: d.raw.map((x) => alpacaPrice(x, m.by[i]!.split, m.by[i]!.all.times(f))),
      })),
    });
    /** How many of Alpaca's prices the rows give, read the way the store serves them. */
    const reproduced = (m: ReturnType<typeof market>, rows: FactorRow[]) => {
      const by = multipliers(
        m.days.map((d) => d.day),
        rows,
        ENDED,
      );
      const px = (x: number, i: number, which: 'split' | 'all') => {
        const f = by[i]!;
        return f[which].eq(1) ? x : alpacaPrice(x, f.split, f[which], f.shares);
      };
      return m.days.flatMap((d, i) =>
        d.raw.flatMap((x, k) => [px(x, i, 'split') === d.split[k], px(x, i, 'all') === d.all[k]]),
      );
    };
    const base = () => market(61, [{ day: B, rest: paid('0.35') }]);
    const close = (m: ReturnType<typeof market>) => new Decimal(m.closes.at(-1)!.c);

    it.each([
      ['a last dividend', [dividend('2024-07-01', '0.67')]],
      ['two of them', [dividend('2024-07-01', '0.67'), dividend('2024-08-01', '0.2')]],
      ['a 1-for-50 split of the next company', [split('2024-07-02', '50', '1')]],
    ])('%s that Alpaca left out changes nothing', (_, late) => {
      const m = base();
      const actions = [dividend(B, '0.35'), ...late];
      const first = read(m, actions, [], ENDED);
      expect(new Set(reproduced(m, first.rows))).toEqual(new Set([true]));
      expect(first.after).toBe(first.prices);
      expect(read(m, actions, first.rows, ENDED).rows).toEqual(first.rows);
    });

    it('one that Alpaca applied stays, also where it took another close', () => {
      const m = base();
      const actions = [dividend(B, '0.35'), dividend('2024-07-01', '0.67')];
      const exact = times(m, paid('0.67')(close(m)));
      expect(read(exact, actions, [], ENDED).rows.at(-1)).toMatchObject({ status: 'ok' });
      const other = times(m, paid('0.67')(close(m).minus('0.8')));
      const { rows } = read(other, actions, [], ENDED);
      expect(new Set(reproduced(other, rows))).toEqual(new Set([true]));
      expect(rows.at(-1)).toMatchObject({ exDate: '2024-07-01', status: 'vendor_adjusted' });
    });

    it('finds what Alpaca applied beside a listed event of the same day', () => {
      const m = base();
      const actions = [dividend(B, '0.35'), dividend('2024-07-01', '0.25')];
      const both = times(m, paid('0.3962')(close(m)));
      const { rows } = read(both, actions, [], ENDED);
      expect(new Set(reproduced(both, rows))).toEqual(new Set([true]));
    });
  });

  it('starts from what a ticker’s later company is multiplied by', () => {
    const m = market(61, [{ day: B, rest: paid('0.35') }]);
    const days = m.days.map((d, i) => {
      const { split, all } = m.by[i]!;
      const px = (x: Decimal) => d.raw.map((p) => alpacaPrice(p, split.div(10), x.div(10)));
      return { ...d, split: px(split), all: px(all) };
    });
    const actions = [dividend(B, '0.35')];
    const r = rowsAsServed({
      days,
      rowsWith: (moves) => computeFactors(m.closes, actions, LAST, moves),
      actions,
      current: [],
      asOf: LAST,
      base: { split: 0.1, all: 0.1 },
    });
    expect(r).toMatchObject({ corrected: false, after: r.prices });
  });
});

describe('simplestFraction', () => {
  it('finds the ratio with the smallest terms', () => {
    expect(simplestFraction(0.6666, 0.6667, 1_000)).toEqual([2, 3]);
    expect(simplestFraction(0.95238, 0.95239, 1_000)).toEqual([20, 21]);
    expect(simplestFraction(9.999, 10.001, 1_000)).toEqual([10, 1]);
    expect(simplestFraction(0.314159, 0.31416, 100)).toBeNull();
  });
});
