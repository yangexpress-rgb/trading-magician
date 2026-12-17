import { describe, expect, it } from 'vitest';
import { LabCandidate, labPerTrade } from './result';

const year = (y: number, levels: (number | null)[]) => ({
  year: y,
  events: 0,
  days: 0,
  mean: 0,
  sharpe: 0,
  t: 0,
  hitRate: 0,
  levels,
  outOfSample: y >= 2020,
});

const candidate = {
  key: '3:le:0.2',
  atoms: [{ col: 3, column: 'ret[252]', side: 'le', q: 0.2, level: -0.12 }],
  foldsChosen: 1,
  firstChosen: 2020,
  years: [year(2017, [null]), year(2020, [-0.1])],
  events: 300,
  days: 80,
  mean: 0.0004,
  sharpe: 0.02,
  t: 1.1,
  dsrRaw: 0,
  dsrEffective: 0,
  yearsPositive: 3,
  oosYears: 5,
  episodes: 20,
  sessions: 1250,
  bias: {
    missingEvents: 3,
    worstExcess: -0.1,
    worstMean: 0.0003,
    worstDsrEffective: 0,
    departedExcess: -0.01,
    averageMean: 0.0004,
  },
  verdict: { code: 'not_significant', text: 'Not significant after correction' },
};

describe('Pattern Lab result (N748)', () => {
  it('accepts a year whose training threshold is empty (no look-back data yet)', () => {
    // Run 2 on the Mac (2026-12-17) was refused: 2017 had no ret[252] values to set a threshold.
    const parsed = LabCandidate.parse(candidate);
    expect(parsed.years[0]?.levels).toEqual([null]);
    expect(parsed.years[0]?.outOfSample).toBe(false);
  });
});

describe('extra return per trade', () => {
  it('scales the all-days average by sessions over signal days, or says it cannot', () => {
    expect(labPerTrade({ mean: 0.0022, days: 257, sessions: 1285 })).toBeCloseTo(0.011, 12);
    expect(labPerTrade({ mean: 0.0022, days: 257 })).toBeNull();
    expect(labPerTrade({ mean: 0, days: 0, sessions: 100 })).toBeNull();
  });
});
