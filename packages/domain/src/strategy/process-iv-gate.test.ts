import { describe, expect, it } from 'vitest';
import type { OptionSignal } from '../options/signals';
import { ivGateCheck, ivGateWords } from './process-run';

/** The IV-percentile entry gate (brief v0.2 §5, P2, N566, ADR 0154). */
describe('IV percentile gate (N566)', () => {
  const gate = { minPercentile: 50 };
  const signal = (pct: number | null, history: number): OptionSignal => ({
    asOfDate: '2026-12-03',
    values: { iv_percentile_252d: pct } as OptionSignal['values'],
    source: 'recorded',
    ivHistoryDays: history,
  });

  it('§5 reference check: SPY at 57.5 over 247 days passes P = 50', () => {
    expect(ivGateCheck(gate, signal(57.49, 247), 'SPY')).toEqual({
      pass: true,
      unknown: false,
      percentile: 57.49,
      asOf: '2026-12-03',
      historyDays: 247,
      words: "SPY's IV percentile 57.5 on 2026-12-03 (247 days of history) is at or above 50",
    });
  });

  it('opens at exactly P and sits out below it', () => {
    expect(ivGateCheck(gate, signal(50, 200), 'SPY').pass).toBe(true);
    const low = ivGateCheck(gate, signal(49.9, 200), 'SPY');
    expect(low).toMatchObject({ pass: false, unknown: false });
    expect(low.words).toBe("sat out: SPY's IV percentile 49.9 on 2026-12-03 is below 50");
  });

  it('UNKNOWN never opens: warming up, or no reading in the last 5 trading days', () => {
    expect(ivGateCheck(gate, signal(null, 87), 'SPY')).toMatchObject({
      pass: false,
      unknown: true,
      words:
        "sat out: SPY's IV percentile is unknown on 2026-12-03: 87 of the 120 days of IV history it needs",
    });
    expect(ivGateCheck(gate, undefined, 'SPY')).toMatchObject({ pass: false, unknown: true });
  });

  it('says what it does', () => {
    expect(ivGateWords(gate)).toBe(
      "Enter only when the underlying's IV percentile (1 year) is 50 or more; an unknown reading sits the day out",
    );
  });
});
