import { describe, expect, it } from 'vitest';
import {
  differenceMatrix,
  normalCdf,
  normalQuantile,
  overfitting,
  scoreSearch,
  searchGrid,
  seeded,
  walkForward,
  type SearchDial,
  type SearchTable,
} from './search';

const MONTHS = Array.from({ length: 108 }, (_, i) => {
  const y = 2016 + Math.floor(i / 12);
  return `${y}-${String((i % 12) + 1).padStart(2, '0')}`;
});

function gauss(rand: () => number) {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

const DIALS: SearchDial[] = [
  { name: 'RSI(2) below', values: [1, 2, 3, 4, 5] },
  { name: 'Exit close > SMA(5)', values: [0, 1] },
];

/**
 * Ten versions on two dials. Every month the market part is shared (so months pair up);
 * each version adds `effect(dials)` a trade and its own noise of `own` points.
 */
function table(
  effect: (d: Record<string, number>) => number,
  own: number,
  seed = 7,
  baseEdge = 1,
): SearchTable {
  const rand = seeded(seed);
  const grid = searchGrid(DIALS, 1);
  const shared = MONTHS.map(() => baseEdge + 2 * gauss(rand));
  return {
    months: MONTHS,
    dials: DIALS,
    baseId: 'v-3-0',
    versions: grid.map((d) => {
      const id = `v-${d['RSI(2) below']}-${d['Exit close > SMA(5)']}`;
      const base = id === 'v-3-0';
      const cells = shared.map((s) => {
        const x = s + (base ? 0 : effect(d) + own * gauss(rand));
        return { n: 5, sum: 5 * x };
      });
      return { id, dials: d, cells, netReturnPct: 10, maxDrawdownPct: base ? 2 : 1.5 };
    }),
  };
}

describe('search grid (N1008)', () => {
  it('lists every combination up to 300, in order', () => {
    const g = searchGrid(DIALS, 1);
    expect(g).toHaveLength(10);
    expect(g[0]).toEqual({ 'RSI(2) below': 1, 'Exit close > SMA(5)': 0 });
  });
  it('cuts a bigger grid to a seeded draw of 300, the same each time', () => {
    const four = Array.from({ length: 4 }, (_, i) => ({ name: `d${i}`, values: [1, 2, 3, 4, 5] }));
    const a = searchGrid(four, 42);
    expect(a).toHaveLength(300);
    expect(searchGrid(four, 42)).toEqual(a);
    expect(searchGrid(four, 43)).not.toEqual(a);
  });
  it('refuses five dials or a dial with one value', () => {
    const five = Array.from({ length: 5 }, (_, i) => ({ name: `d${i}`, values: [1, 2] }));
    expect(() => searchGrid(five, 1)).toThrow(/1 to 4 dials/);
    expect(() => searchGrid([{ name: 'x', values: [1, 1] }], 1)).toThrow(/two or more/);
  });
});

describe('normal helpers', () => {
  it('match known values', () => {
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(0.01)).toBeCloseTo(-2.326348, 5);
    expect(normalCdf(1.959964)).toBeCloseTo(0.975, 5);
    expect(normalCdf(-1)).toBeCloseTo(0.158655, 5);
  });
});

describe('search selection (N1008)', () => {
  it('differences are zero for the current version and shared noise cancels', () => {
    const t = table(() => 0.5, 0);
    const D = differenceMatrix(t);
    const base = t.versions.findIndex((v) => v.id === t.baseId);
    expect(D[base]?.every((x) => x === 0)).toBe(true);
    expect(D[0]?.every((x) => Math.abs((x as number) - 0.5) < 1e-9)).toBe(true);
  });

  it('walk-forward picks from earlier years only', () => {
    // A version that is best only from 2022 on cannot be picked for 2019-2021.
    const t = table(() => 0, 0.05);
    const late = t.versions.find((v) => v.id === 'v-5-1');
    if (!late) throw new Error('no version');
    late.cells.forEach((c, i) => {
      if (c && Number(MONTHS[i]?.slice(0, 4)) >= 2022) c.sum += 5 * 3;
    });
    const wf = walkForward(t);
    expect(wf.picks.map((p) => p.year)).toEqual([2019, 2020, 2021, 2022, 2023, 2024]);
    expect(wf.picks.slice(0, 4).every((p) => p.versionId !== 'v-5-1')).toBe(true);
    expect(wf.picks.at(-1)?.versionId).toBe('v-5-1');
  });

  it('keeps a real, smooth improvement', () => {
    // Best at RSI 4, falling off gently: a plateau.
    const t = table((d) => 0.6 - 0.1 * Math.abs((d['RSI(2) below'] as number) - 4), 0.3);
    const s = scoreSearch(t, { seed: 11, priorTries: 4 });
    expect(s.gate.ok).toBe(true);
    expect(s.picked.startsWith('v-4-')).toBe(true);
    expect(s.walkForward.scored.t).toBeGreaterThan(2);
    expect(s.overfitting.probability).toBeLessThan(0.2);
    expect(s.overfitting.splits).toBe(70);
    expect(s.plateau.ok).toBe(true);
    expect(s.deflated.trials).toBe(14);
    expect(s.deflated.probability).toBeGreaterThan(0.95);
    expect(s.control.shuffled).toHaveLength(19);
    expect(s.control.passed).toBe(true);
    expect(s.planted?.passed).toBe(true);
    expect(s.verdict).toBe('keep');
  });

  it('finds nothing in noise, and says why', () => {
    const t = table(() => 0, 0.3);
    const s = scoreSearch(t, { seed: 11, priorTries: 4 });
    expect(s.verdict).toBe('none_found');
    expect(s.overfitting.probability).toBeGreaterThan(0.2);
    expect(s.reasons.length).toBeGreaterThan(0);
  });

  it('calls a lone winner a peak, not a plateau', () => {
    const t = table(
      (d) => (d['RSI(2) below'] === 2 && d['Exit close > SMA(5)'] === 1 ? 0.8 : 0),
      0.3,
    );
    const s = scoreSearch(t, { seed: 11, priorTries: 0 });
    expect(s.picked).toBe('v-2-1');
    expect(s.plateau.ok).toBe(false);
    expect(s.plateau.neighbours.length).toBe(3);
    expect(s.verdict).toBe('none_found');
    expect(s.reasons).toContain('a peak, not a plateau');
  });

  it('refuses at the gate when the floor is over half the edge', () => {
    // Each version's own noise is large against a current edge of 0.5.
    const t = table(() => 0, 3, 7, 0.5);
    const s = scoreSearch(t, { seed: 11, priorTries: 0 });
    expect(s.gate.ok).toBe(false);
    expect(s.gate.floorPct).toBeGreaterThan(0.25);
    expect(s.verdict).toBe('gate_refused');
  });

  it('does not keep a version whose worst drawdown is deeper', () => {
    const t = table((d) => 0.6 - 0.1 * Math.abs((d['RSI(2) below'] as number) - 4), 0.3);
    for (const v of t.versions) if (v.id !== t.baseId) v.maxDrawdownPct = 3;
    const s = scoreSearch(t, { seed: 11, priorTries: 4 });
    expect(s.verdict).toBe('none_found');
    expect(s.reasons.some((r) => r.startsWith('worst drawdown deeper'))).toBe(true);
  });

  it('gives the same control copies for the same seed', () => {
    const t = table(() => 0.2, 0.3);
    const a = scoreSearch(t, { seed: 5, priorTries: 0 });
    const b = scoreSearch(t, { seed: 5, priorTries: 0 });
    expect(a.control.shuffled).toEqual(b.control.shuffled);
    expect(a.planted).toEqual(b.planted);
  });
});

describe('probability of overfitting (CSCV)', () => {
  it('is 0 when one version is best in every half', () => {
    const D = [
      Array(48).fill(0),
      Array.from({ length: 48 }, (_, i) => 1 + (i % 3)),
      Array(48).fill(-1),
    ];
    expect(overfitting(D)).toEqual({ probability: 0, splits: 70 });
  });
  it('is 1 when the best on one half is the worst on the other', () => {
    // Version 1 wins the first half of the months, version 2 the second half.
    const a = Array.from({ length: 48 }, (_, i) => (i < 24 ? 1 : -1));
    const b = a.map((x) => -x);
    const D = [Array(48).fill(0), a, b];
    const o = overfitting(D);
    // Splits that mix halves evenly tie; those are decided by rank with ties shared.
    expect(o.splits).toBe(70);
    expect(o.probability).toBeGreaterThan(0.5);
  });
});
