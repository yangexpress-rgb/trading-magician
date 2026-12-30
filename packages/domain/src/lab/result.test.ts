import { describe, expect, it } from 'vitest';
import {
  LabCandidate,
  labGainPct,
  labGapLine,
  labPerTrade,
  labPrecursorLine,
  labStabilityLine,
  labUnitWords,
} from './result';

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

describe('stability check (N876)', () => {
  const check = {
    provisional: true,
    ran: true,
    reruns: 5,
    need: 4,
    change: 1e-6,
    share: 0.5,
    heldUp: 3,
    passed: 1,
  };

  it('says how many rules held up again, and that its numbers are provisional', () => {
    expect(labStabilityLine(check)).toBe(
      'Stability check: 1 of 3 rules that held up did so again in at least 4 of 5 slightly changed reruns. ' +
        'Provisional: only two planted rules were used to choose its numbers.',
    );
    expect(labStabilityLine({ ...check, ran: false, heldUp: 0, passed: 0 })).toContain(
      'not run, because no rule held up',
    );
    expect(labStabilityLine({ ...check, provisional: false })).not.toContain('Provisional');
  });

  it('reads a rule that failed it, and results from before it', () => {
    const failed = {
      ...candidate,
      stability: { again: 2, shares: [1, 0.6, 0.1, 0, 0] },
      verdict: { code: 'unstable', text: 'Not stable: held up again in 2 of 5' },
    };
    expect(LabCandidate.parse(failed).verdict.code).toBe('unstable');
    expect(LabCandidate.parse(candidate).stability).toBeUndefined();
  });
});

describe('precursor and gap lines (N900, N901)', () => {
  it('says the four numbers both ways round and the same-day figure', () => {
    expect(
      labPrecursorLine({
        rows: 1000,
        signed: 100,
        winnersWithSign: 0.31,
        othersWithSign: 0.12,
        winRateWithSign: 0.09,
        baseRate: 0.04,
        timesSameDay: 2.1,
      }),
    ).toBe(
      'Before a win the sign was there 31% of the time, on other days 12%. When the sign was there, a win followed 9% of the time, against 4% on all days, and 2.10 times as often as for the average stock on the same days.',
    );
    expect(labGapLine({ winners: 10, medianGapPct: 1.234, medianShare: 0.25 })).toContain(
      'a median 1.23% (25% of the move)',
    );
  });
});

describe('intraday runs count bars, small gains keep their digits (N956)', () => {
  it('names the bars of an intraday run', () => {
    expect(labUnitWords('day').many).toBe('days');
    expect(labUnitWords('5m').many).toBe('5-minute bars');
    expect(labUnitWords('1h').one).toBe('hourly bar');
    expect(
      labPrecursorLine(
        {
          rows: 1000,
          signed: 100,
          winnersWithSign: 0.11,
          othersWithSign: 0.1,
          winRateWithSign: 0.43,
          baseRate: 0.41,
          timesSameDay: 1.06,
        },
        '5m',
      ),
    ).toBe(
      'Before a win the sign was there 11% of the time, in other 5-minute bars 10%. When the sign was there, a win followed 43% of the time, against 41% in all 5-minute bars, and 1.06 times as often as for the average stock in the same 5-minute bars.',
    );
  });

  it('shows two decimals, and two significant digits under 0.10%', () => {
    expect(labGainPct(0.0123)).toBe('1.23%');
    expect(labGainPct(0.001)).toBe('0.10%');
    expect(labGainPct(0)).toBe('0.00%');
    expect(labGainPct(0.00031)).toBe('0.031%');
    expect(labGainPct(0.0000312)).toBe('0.0031%');
    expect(labGainPct(-0.0000312)).toBe('-0.0031%');
    expect(labGainPct(0.00000004)).toBe('0.0000%');
    expect(labGainPct(-0.00000004)).toBe('0.0000%');
  });
});
