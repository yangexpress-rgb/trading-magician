import { describe, expect, it } from 'vitest';
import { rng } from './lab-event-score';
import {
  deflatedSharpe,
  normPpf,
  scoreWhySigns,
  scoreWhySplits,
  signWords,
  type LabWhyRows,
} from './lab-event-why';

/** Weekdays from 2016 for `n` bars. */
const calendar = (n: number) => {
  const out: string[] = [];
  for (let d = Date.UTC(2016, 0, 4); out.length < n; d += 86_400_000) {
    const w = new Date(d).getUTCDay();
    if (w !== 0 && w !== 6) out.push(new Date(d).toISOString().slice(0, 10));
  }
  return out;
};

const normal = (r: () => number) => {
  const u = Math.max(r(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
};

const C = 5;
const DAYS = calendar(252 * 9);

/**
 * Each stock: 60 stocks, 20% of bars are events. `plant` lifts events whose column 0 is in its top
 * tenth; column 1 lifts every bar in its top tenth, events or not (good anywhere, so no gap).
 */
function eachRows(seed: number, plant: number): LabWhyRows {
  const r = rng(seed);
  const third = Int8Array.from(DAYS, () => Math.floor(r() * 3));
  const rows: { day: number; x: number[]; ev: number; ex: number; pool: number }[] = [];
  for (let s = 0; s < 60; s++)
    for (let d = 0; d < DAYS.length; d++) {
      const x = Array.from({ length: C }, () => r());
      const ev = r() < 0.2 ? 1 : 0;
      let ex = 0.02 * normal(r);
      if (ev && (x[0] as number) >= 0.9) ex += plant;
      if ((x[1] as number) >= 0.9) ex += 0.01;
      rows.push({
        day: d,
        x,
        ev,
        ex,
        pool: s * 1000 + Number(DAYS[d]!.slice(0, 4)) * 3 + third[d]!,
      });
    }
  rows.sort((a, b) => a.day - b.day);
  const X = new Float32Array(rows.length * C);
  rows.forEach((row, i) => X.set(row.x, i * C));
  return {
    columns: Array.from({ length: C }, (_, c) => `Column ${c}`),
    X,
    excess: Float64Array.from(rows, (x) => x.ex),
    event: Uint8Array.from(rows, (x) => x.ev),
    day: Int32Array.from(rows, (x) => x.day),
    sample: new Uint8Array(rows.length).fill(1),
    pool: Int32Array.from(rows, (x) => x.pool),
    days: DAYS,
  };
}

/** Every stock: 80 members, 12% of days are event days; `plant` lifts stocks with column 0 high on them. */
function everyRows(seed: number, plant: number): LabWhyRows {
  const r = rng(seed);
  const third = Int8Array.from(DAYS, () => Math.floor(r() * 3));
  const evDay = Uint8Array.from(DAYS, () => (r() < 0.12 ? 1 : 0));
  const rows: { day: number; x: number[]; ex: number }[] = [];
  for (let d = 0; d < DAYS.length; d++)
    for (let s = 0; s < 80; s++) {
      const x = Array.from({ length: C }, () => r());
      let ex = 0.02 * normal(r);
      if (evDay[d] && (x[0] as number) >= 0.8) ex += plant;
      rows.push({ day: d, x, ex });
    }
  const X = new Float32Array(rows.length * C);
  rows.forEach((row, i) => X.set(row.x, i * C));
  return {
    columns: Array.from({ length: C }, (_, c) => `Column ${c}`),
    X,
    excess: Float64Array.from(rows, (x) => x.ex),
    event: Uint8Array.from(rows, (x) => evDay[x.day] as number),
    day: Int32Array.from(rows, (x) => x.day),
    sample: new Uint8Array(rows.length).fill(1),
    days: DAYS,
    dayPool: Int32Array.from(DAYS, (k, d) => Number(k.slice(0, 4)) * 10 + third[d]!),
  };
}

describe('section E: the normal distribution and the deflated Sharpe', () => {
  it('inverts the normal distribution', () => {
    expect(normPpf(0.975)).toBeCloseTo(1.959963984540054, 8);
    expect(normPpf(0.001)).toBeCloseTo(-3.090232306167813, 8);
    expect(normPpf(0.5)).toBeCloseTo(0, 10);
  });

  it('deflates a Sharpe by the tries and stays a probability', () => {
    const r = rng(3);
    const x = Float64Array.from({ length: 1000 }, () => 0.003 + 0.01 * normal(r));
    const one = deflatedSharpe(x, 1, 0, 0);
    const many = deflatedSharpe(x, 500, 0.002, 0);
    expect(one).toBeGreaterThan(0.99);
    expect(many).toBeLessThan(one);
    expect(many).toBeGreaterThanOrEqual(0);
  });
});

describe('section E: the signs', () => {
  it('finds a sign planted on the events and passes over one good on every bar', () => {
    const why = scoreWhySigns({ rows: eachRows(11, 0.012), question: 'each', window: 5, seed: 1 });
    expect(why.folds).toEqual([2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024]);
    const top = why.signs[0];
    expect(top?.column).toBe('Column 0');
    expect(top?.side).toBe('ge');
    expect(top?.verdict.code).toBe('holds_up');
    expect(top?.diff).toBeGreaterThan(0.008);
    expect(why.signs.some((s) => s.column === 'Column 1' && s.verdict.code === 'holds_up')).toBe(
      false,
    );
  });

  it('holds up nothing on a copy with no effect', () => {
    const why = scoreWhySigns({ rows: eachRows(12, 0), question: 'each', window: 5, seed: 1 });
    expect(why.signs.filter((s) => s.verdict.code === 'holds_up')).toEqual([]);
    expect(why.control.runs).toBe(4);
  });

  it('finds which stocks did best on a market event, and nothing without one', () => {
    const yes = scoreWhySigns({
      rows: everyRows(21, 0.008),
      question: 'every',
      window: 5,
      seed: 2,
    });
    expect(yes.signs[0]?.column).toBe('Column 0');
    expect(yes.signs[0]?.verdict.code).toBe('holds_up');
    const no = scoreWhySigns({ rows: everyRows(22, 0), question: 'every', window: 5, seed: 2 });
    expect(no.signs.filter((s) => s.verdict.code === 'holds_up')).toEqual([]);
  });

  it('comes out the same for the same seed', () => {
    const a = scoreWhySigns({ rows: eachRows(13, 0.006), question: 'each', window: 5, seed: 7 });
    const b = scoreWhySigns({ rows: eachRows(13, 0.006), question: 'each', window: 5, seed: 7 });
    expect(a).toEqual(b);
  });

  it('words a sign plainly', () => {
    expect(signWords('Volume ratio', 'le', 0.2)).toBe('Volume ratio in the lowest 20%');
    expect(signWords('Volume ratio', 'ge', 0.9)).toBe('Volume ratio in the highest 10%');
  });
});

describe('section E: the fixed splits', () => {
  it('splits the events by VIX third, SPY and the part of the session', () => {
    const N = 400;
    const move = Float64Array.from({ length: N }, (_, t) => (t % 3 === 0 ? 0.02 : 0));
    const events = [0, 30, 60, 90, 120, 150];
    const why = scoreWhySplits({
      move,
      events,
      window: 5,
      third: Int8Array.from({ length: N }, (_, t) => t % 3),
      spy: Int8Array.from({ length: N }, (_, t) => (t < 200 ? 0 : 1)),
      part: Int8Array.from({ length: N }, () => 1),
    });
    expect(why.splits.map((s) => s.name)).toEqual([
      'VIX third',
      'SPY against its 200-day average',
      'Part of the session',
    ]);
    const vix = why.splits[0]!.groups;
    expect(vix[0]!.events).toBe(6);
    expect(vix[0]!.eventMove).toBeCloseTo(0.02, 10);
    expect(vix[1]!.events).toBe(0);
    expect(vix[1]!.eventMove).toBeNull();
    expect(why.splits[1]!.groups[0]!.events).toBe(6);
  });
});
