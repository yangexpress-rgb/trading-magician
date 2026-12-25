import { tradingDays } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { computeFactors, type FactorAction } from './factors';
import { SERVED_SESSIONS, servedFactor, type ServedDay } from './served';

const cents = (x: number) => Number(x.toFixed(2));

interface Event {
  day: string;
  split?: number;
  rest?: number;
}

/** Bars as Alpaca serves them: raw, and on both adjustments rounded to the cent. */
function served(from: string, to: string, price: number, events: Event[]): ServedDay[] {
  return tradingDays(from, to).map((day, i) => {
    let split = 1;
    let rest = 1;
    let level = price;
    for (const e of events) {
      if (day < e.day) {
        split *= e.split ?? 1;
        rest *= e.rest ?? 1;
      } else level *= (e.split ?? 1) * (e.rest ?? 1);
    }
    const c = level * (1 + 0.01 * Math.sin(i * 1.7));
    const raw = [c * 0.998, c * 1.011, c * 0.987, c].map(cents);
    return {
      day,
      raw,
      split: raw.map((x) => cents(x * split)),
      all: raw.map((x) => cents(x * split * rest)),
    };
  });
}

const EX = '2022-04-01';

describe('servedFactor (N838)', () => {
  it('reads a spin-off’s factor to far below a cent’s worth', () => {
    const days = served('2022-01-03', '2022-07-01', 266.41, [{ day: EX, rest: 0.9731 }]);
    const r = servedFactor(days, EX, [EX], 1);
    expect(r.factor).not.toBeNull();
    if (r.factor === null) return;
    expect(Math.abs(r.factor / 0.9731 - 1)).toBeLessThan(r.tolerance);
    expect(r.tolerance).toBeLessThan(2e-5);
    expect(r.days).toBe(2 * SERVED_SESSIONS);
  });

  it('counts neither the split of the same day nor the events around it', () => {
    const events = [
      { day: '2022-03-25', rest: 0.99 },
      { day: EX, split: 2, rest: 0.8 },
      { day: '2022-04-08', rest: 0.985 },
    ];
    const days = served('2022-01-03', '2022-07-01', 40, events);
    const known = events.map((e) => e.day);
    const r = servedFactor(days, EX, known, 2);
    expect(r).toMatchObject({ days: 10 });
    expect(Math.abs((r.factor ?? 0) / 0.8 - 1)).toBeLessThan(1e-4);
    // Events the store does not know are seen in the bars and left out all the same.
    expect(servedFactor(days, EX, [EX], 2)).toEqual(r);
  });

  it('says one when Alpaca changed no price for the event', () => {
    const days = served('2022-01-03', '2022-07-01', 23, [{ day: '2022-06-01', rest: 0.99 }]);
    const r = servedFactor(days, EX, [EX, '2022-06-01'], 1);
    expect(r.factor).not.toBeNull();
    if (r.factor !== null) expect(Math.abs(r.factor - 1)).toBeLessThanOrEqual(r.tolerance);
  });

  it('says nothing without bars on both sides, on another split ratio, or for a price of cents', () => {
    const days = served('2022-01-03', '2022-07-01', 40, [{ day: EX, split: 0.5, rest: 0.9 }]);
    expect(
      servedFactor(
        days.filter((d) => d.day >= EX),
        EX,
        [EX],
        0.5,
      ),
    ).toMatchObject({
      factor: null,
      reason: expect.stringMatching(/both sides/),
    });
    expect(servedFactor(days, EX, [EX], 1)).toMatchObject({
      factor: null,
      reason: expect.stringMatching(/another split ratio/),
    });
    const small = served('2022-01-03', '2022-07-01', 0.09, [{ day: EX, rest: 0.9 }]);
    expect(servedFactor(small, EX, [EX], 1)).toMatchObject({
      factor: null,
      reason: expect.stringMatching(/too small/),
    });
  });
});

describe('computeFactors with served factors (N838)', () => {
  const closes = [
    { day: '2022-03-31', c: '100' },
    { day: EX, c: '90' },
  ];
  const act = (kind: FactorAction['kind'], rest: Partial<FactorAction> = {}): FactorAction => ({
    id: kind,
    kind,
    exDate: EX,
    oldRate: null,
    newRate: null,
    cashRate: null,
    ...rest,
  });
  const spin = act('spin_off', { oldRate: '5', newRate: '1' });
  const moves = (factor: number) => new Map([[EX, { factor, tolerance: 1e-5 }]]);

  it('gives the spin-off what the dividend of the same day leaves', () => {
    const dividend = act('cash_dividend', { cashRate: '1' });
    const [row] = computeFactors(closes, [spin, dividend], EX, moves(0.891));
    expect(row).toMatchObject({
      dividendFactor: '0.99',
      spinoffFactor: '0.9',
      status: 'vendor_adjusted',
    });
    expect(Number(row!.cumAll)).toBeCloseTo(0.891, 12);
  });

  it('gives a dividend not below the close before Alpaca’s factor', () => {
    const dividend = act('cash_dividend', { cashRate: '120' });
    const [row] = computeFactors(closes, [dividend], EX, moves(0.999995));
    expect(row).toMatchObject({
      dividendFactor: '1',
      spinoffFactor: '1',
      status: 'vendor_adjusted',
    });
  });

  it('leaves a priced event alone, and one the bars make no sense of unpriced', () => {
    const priced = act('spin_off', { oldRate: '5', newRate: '1', childClose: '50' });
    expect(computeFactors(closes, [priced], EX, moves(0.5))[0]).toMatchObject({
      spinoffFactor: '0.9',
      status: 'ok',
    });
    expect(computeFactors(closes, [spin], EX, moves(1.2))[0]).toMatchObject({
      spinoffFactor: '1',
      status: 'unpriced',
    });
  });
});
