import { describe, expect, it } from 'vitest';
import type { OptionSignal } from '../options/signals';
import { ivGateCheck, ivGateNeeds, ivGateWords } from './process-run';
import { processBlockSchema } from './schema';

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
      words: "SPY's IV percentile 57.49 on 2026-12-03 (247 days of history) is at or above 50",
    });
  });

  it('opens at exactly P and sits out below it', () => {
    expect(ivGateCheck(gate, signal(50, 200), 'SPY').pass).toBe(true);
    const low = ivGateCheck(gate, signal(49.9, 200), 'SPY');
    expect(low).toMatchObject({ pass: false, unknown: false });
    expect(low.words).toBe("sat out: SPY's IV percentile 49.90 on 2026-12-03 is below 50");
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

/** IV gate range brief v0.1 §3–§4, §6 C1–C3 (N716, ADR 0199). */
describe('IV percentile range (N716)', () => {
  const signal = (pct: number | null): OptionSignal => ({
    asOfDate: '2026-12-12',
    values: { iv_percentile_252d: pct } as OptionSignal['values'],
    source: 'recorded',
    ivHistoryDays: 250,
  });
  const ceiling = { maxPercentile: 30 };
  const band = { minPercentile: 20, maxPercentile: 40 };

  it('C1: a ceiling enters at or under it and skips above, naming the reading and the bound', () => {
    expect(ivGateCheck(ceiling, signal(12), 'SPY')).toMatchObject({
      pass: true,
      words: "SPY's IV percentile 12 on 2026-12-12 (250 days of history) is at or below 30",
    });
    expect(ivGateCheck(ceiling, signal(62), 'SPY')).toEqual({
      pass: false,
      unknown: false,
      percentile: 62,
      asOf: '2026-12-12',
      historyDays: 250,
      outside: 'above',
      words:
        "sat out: SPY's IV percentile 62 on 2026-12-12 is above 30, outside the range up to 30",
    });
  });

  it('C2: a band enters inside and skips on either side with its reason', () => {
    expect(ivGateCheck(band, signal(31), 'SPY')).toMatchObject({
      pass: true,
      words: "SPY's IV percentile 31 on 2026-12-12 (250 days of history) is between 20 and 40",
    });
    expect(ivGateCheck(band, signal(10), 'SPY')).toMatchObject({
      pass: false,
      outside: 'below',
      words:
        "sat out: SPY's IV percentile 10 on 2026-12-12 is below 20, outside the range 20 to 40",
    });
    expect(ivGateCheck(band, signal(55), 'SPY')).toMatchObject({
      pass: false,
      outside: 'above',
      words:
        "sat out: SPY's IV percentile 55 on 2026-12-12 is above 40, outside the range 20 to 40",
    });
  });

  it('C3: a reading exactly on either bound enters', () => {
    expect(ivGateCheck(band, signal(20), 'SPY').pass).toBe(true);
    expect(ivGateCheck(band, signal(40), 'SPY').pass).toBe(true);
    expect(ivGateCheck(ceiling, signal(30), 'SPY').pass).toBe(true);
    expect(ivGateCheck({ minPercentile: 30 }, signal(30), 'SPY').pass).toBe(true);
  });

  it('R1: a floor alone decides and reads as before the range', () => {
    const floor = { minPercentile: 50 };
    for (const v of [0, 49.9, 50, 50.1, 100])
      expect(ivGateCheck(floor, signal(v), 'SPY').pass).toBe(v >= 50);
    expect(ivGateCheck(floor, signal(49.9), 'SPY').words).toBe(
      "sat out: SPY's IV percentile 49.90 on 2026-12-12 is below 50",
    );
    expect(ivGateNeeds(floor)).toBe('at least 50');
  });

  it('C5: unknown sits out whatever the bounds', () => {
    for (const gate of [ceiling, band]) {
      expect(ivGateCheck(gate, signal(null), 'SPY')).toMatchObject({ pass: false, unknown: true });
      expect(ivGateCheck(gate, undefined, 'SPY')).toMatchObject({ pass: false, unknown: true });
    }
    expect(ivGateCheck(ceiling, undefined, 'SPY').words).toContain('(the gate needs at most 30)');
    expect(ivGateCheck(band, undefined, 'SPY').words).toContain('(the gate needs 20 to 40)');
  });

  it('says what each shape does, with no high or low framing', () => {
    expect(ivGateWords(ceiling)).toBe(
      "Enter only when the underlying's IV percentile (1 year) is 30 or less; an unknown reading sits the day out",
    );
    expect(ivGateWords(band)).toBe(
      "Enter only when the underlying's IV percentile (1 year) is between 20 and 40; an unknown reading sits the day out",
    );
  });

  it('the schema keeps a floor as saved, takes a ceiling or a band, and refuses an empty or upside-down range', () => {
    const block = (ivGate: unknown) =>
      processBlockSchema.safeParse({ id: 'b', on: {}, ...(ivGate ? { ivGate } : {}) });
    expect(block({ minPercentile: 30 }).data?.ivGate).toEqual({ minPercentile: 30 });
    expect(block({ maxPercentile: 30 }).success).toBe(true);
    expect(block({ minPercentile: 20, maxPercentile: 20 }).success).toBe(true);
    expect(block({}).error?.issues[0]?.message).toBe('Set a lower or an upper bound');
    const flipped = block({ minPercentile: 40, maxPercentile: 20 });
    expect(flipped.error?.issues[0]).toMatchObject({
      message: 'Make the lower bound no more than the upper bound',
      path: ['ivGate', 'maxPercentile'],
    });
    expect(block({ maxPercentile: 101 }).success).toBe(false);
  });
});
