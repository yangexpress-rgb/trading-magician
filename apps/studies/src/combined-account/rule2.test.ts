import { describe, expect, it } from 'vitest';
import { sleeves, type Day } from './combine';
import { rule2 } from './rule2';

const days = (n: number, f: (t: number) => Partial<Day>): Day[] =>
  Array.from({ length: n }, (_, t) => ({
    date: `2016-01-${String(t + 4).padStart(2, '0')}`,
    ret: 0,
    cashShare: 1,
    exposureShare: 0,
    ...f(t),
  }));

describe('rule 2 shared pool', () => {
  it('matches separate sleeves when only one part-time strategy trades and no order is cut', () => {
    const s402 = days(10, (t) =>
      t >= 2 && t < 8 ? { ret: 0.004, exposureShare: 0.4, cashShare: 0.6 } : {},
    );
    const flat = days(10, () => ({}));
    const s548 = days(10, () => ({ ret: 0.01, exposureShare: 1, cashShare: 0 }));
    const w = { S00402: 0.5, S00553: 0, S00548: 0.5 };
    const r = rule2(s402, flat, s548, w, 5);
    const one = sleeves([s402, flat, s548], [0.5, 0, 0.5], { rebalanceYearly: true, costBps: 5 });
    // S00402's base is its share of the pool (all of it here), so the two agree.
    expect(r.value.at(-1)).toBeCloseTo(one.value.at(-1) as number, 10);
    expect(r.refusals).toHaveLength(0);
  });

  it('refuses the later order when both want the whole pool, S00553 first', () => {
    const want = (t: number) => (t >= 1 ? { exposureShare: 0.95, cashShare: 0.05 } : {});
    const s402 = days(5, want);
    const s553 = days(5, want);
    const s548 = days(5, () => ({}));
    const r = rule2(s402, s553, s548, { S00402: 0.5, S00553: 0.5, S00548: 0 }, 5);
    expect(r.orders.S00553).toBe(1);
    expect(r.orders.S00402).toBe(1);
    const refused = r.refusals.filter((f) => f.strategy === 'S00402');
    expect(refused).toHaveLength(1);
    expect(r.refusals.filter((f) => f.strategy === 'S00553')).toHaveLength(0);
    expect(r.invested.at(-1)).toBeCloseTo(1, 6);
  });
});
