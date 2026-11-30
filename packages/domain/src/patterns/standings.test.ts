import { describe, expect, it } from 'vitest';
import fixture from './standings-parity.fixture.json';
import { crossQuintiles, ownStanding } from './standings';
import { MIN_CROSS_SECTION, MIN_OWN_HISTORY, OWN_HISTORY_WINDOW } from './factors';

/**
 * Parity with the miner (ADR 0130): the fixture holds what atoms.py answered
 * on grids built to hit every edge, and the port must answer the same, cell
 * for cell. Regenerate it from apps/ml-trainer: python -m tests.standings_parity
 */

type Values = (number | null)[][];
const key = (d: number, i: number) => `${d},${i}`;
const cells = (list: number[][]) => new Set(list.map(([d, i]) => key(d as number, i as number)));

describe('standings parity with the miner (SF1–SF5 rules)', () => {
  it('uses the miner constants', () => {
    expect(fixture.constants).toEqual({
      minCrossSection: MIN_CROSS_SECTION,
      ownWindow: OWN_HISTORY_WINDOW,
      minOwnHistory: MIN_OWN_HISTORY,
    });
  });

  for (const c of fixture.cross as {
    name: string;
    values: Values;
    member?: number[][];
    top: number[][];
    bottom: number[][];
  }[]) {
    it(`cross quintiles: ${c.name}`, () => {
      const top = new Set<string>();
      const bottom = new Set<string>();
      c.values.forEach((row, d) => {
        const ranked = row.map((v, i) => (c.member && !c.member[d]?.[i] ? null : v));
        crossQuintiles(ranked).forEach((b, i) => {
          if (b === 'top') top.add(key(d, i));
          if (b === 'bottom') bottom.add(key(d, i));
        });
      });
      expect(top).toEqual(cells(c.top));
      expect(bottom).toEqual(cells(c.bottom));
    });
  }

  for (const c of fixture.own as {
    name: string;
    values: Values;
    high: number[][];
    low: number[][];
  }[]) {
    it(`own percentiles: ${c.name}`, () => {
      const high = new Set<string>();
      const low = new Set<string>();
      const width = c.values[0]?.length ?? 0;
      for (let i = 0; i < width; i++) {
        const known: number[] = [];
        c.values.forEach((row, d) => {
          const v = row[i];
          if (v === null || v === undefined) return;
          const s = ownStanding(v, [...known].reverse());
          if (s?.high) high.add(key(d, i));
          if (s?.low) low.add(key(d, i));
          known.push(v);
        });
      }
      expect(high).toEqual(cells(c.high));
      expect(low).toEqual(cells(c.low));
    });
  }
});

describe('own standing, the brief fixtures as corrected (SF1, SF2)', () => {
  const ramp = (n: number) => Array.from({ length: n }, (_, k) => k);
  it('SF1: exactly the 90th percentile is high; one rank lower is not', () => {
    // 200 earlier values 0..199: 180 of them below 179.5 → 0.9; below 178.5, 179 → 0.895.
    const previous = ramp(200).reverse();
    expect(ownStanding(179.5, previous)).toMatchObject({ percentile: 0.9, high: true });
    expect(ownStanding(178.5, previous)).toMatchObject({ percentile: 0.895, high: false });
    // A tie counts half: 179 below + 0.5 × 2 equal of 200 = 0.9.
    const tied = [...ramp(179), 179.5, 179.5, ...ramp(19).map((k) => 300 + k)].reverse();
    expect(ownStanding(179.5, tied)).toMatchObject({ percentile: 0.9, high: true });
  });
  it('SF2: 119 earlier known values is unknown; 120 forms; today is not counted', () => {
    expect(ownStanding(1000, ramp(119))).toBeUndefined();
    expect(ownStanding(1000, ramp(120))).toMatchObject({ window: 120, high: true });
  });
  it('only the latest 252 earlier values count', () => {
    // Newest first: 252 values of 0, then older values of 10 that must not count.
    const previous = [...Array(252).fill(0), ...Array(100).fill(10)];
    expect(ownStanding(5, previous)).toMatchObject({ window: 252, percentile: 1, high: true });
  });
});
