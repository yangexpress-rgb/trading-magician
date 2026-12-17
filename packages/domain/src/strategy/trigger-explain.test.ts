import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  CONTEXT_INSTRUMENT_ID,
  evaluateCondition,
  withContext,
  withPositions,
  type ConditionGroup,
  type SeriesResolver,
} from './index';
import {
  decidingLeaves,
  explainCondition,
  explainFromValues,
  leafCalculation,
  neededText,
  verdictText,
} from './trigger-explain';

const pos = (id: string, field: 'gain_pct' | 'days_held' | 'off_peak_pct') => ({
  kind: 'position' as const,
  id,
  field,
  instrumentId: CONTEXT_INSTRUMENT_ID,
  interval: '1d' as const,
  adjustment: 'split_and_dividend' as const,
  session: 'regular' as const,
});
const gte = (id: string, left: ReturnType<typeof pos>, value: string) => ({
  kind: 'comparison' as const,
  id,
  operator: 'gte' as const,
  left,
  right: { kind: 'constant' as const, id: `${id}-k`, value },
});
/** S00163-SD's Exit when: Gain % ≥ 8 OR days held ≥ 15 OR off best close % ≥ 8. */
const exit: ConditionGroup = {
  kind: 'group',
  id: 'x',
  op: 'or',
  negate: false,
  children: [
    gte('g', pos('gain', 'gain_pct'), '8'),
    gte('d', pos('days', 'days_held'), '15'),
    gte('p', pos('peak', 'off_peak_pct'), '8'),
  ],
};
const XYL = 'xyl-id';
const symbol = (id: string) => (id === XYL ? 'XYL' : undefined);
// The Dec 16 close: bought at 101.0277 (best close since), closed at 91.80.
const entry = new Decimal('91.80').div(new Decimal(1).minus('0.091336722847191640978'));

function xylView(): SeriesResolver {
  const base: SeriesResolver = {
    value: (e) => (e.instrumentId === XYL ? new Decimal('91.80') : undefined),
    isStale: () => false,
  };
  const r = withPositions(base, (id) =>
    id === XYL
      ? {
          quantity: new Decimal(19),
          averagePrice: entry,
          peak: entry,
          checkClose: new Decimal('91.80'),
          checkCloseAt: Date.parse('2026-12-16T21:00:00Z'),
          openedAt: Date.parse('2026-12-08T14:30:06Z'),
          daysHeld: 7,
        }
      : undefined,
  );
  return withContext(r, XYL);
}

describe('explainCondition (N742)', () => {
  it('labels each condition of the S00163 XYL exit and names the one that fired', () => {
    const view = xylView();
    const truth = evaluateCondition(exit, view);
    const x = explainCondition(exit, view, symbol, truth);
    expect(x.truth).toBe(true);
    expect(x.leaves.map((l) => [l.measure, l.met])).toEqual([
      ['XYL position gain %', false],
      ['XYL position trading days held', false],
      ['XYL position off best close since entry %', true],
    ]);
    expect(decidingLeaves(x).map((l) => l.id)).toEqual(['p']);
    expect(verdictText(x, 'exit')).toBe(
      'Exit fired: XYL position off best close since entry % was 9.13, needed ≥ 8',
    );
    const [gain, days, peak] = x.leaves;
    expect(leafCalculation(peak!, x.anchors)).toBe(
      'best close $101.03 → close $91.80 = 9.13% given back',
    );
    expect(leafCalculation(gain!, x.anchors)).toBe('entry $101.03 → last $91.80 = -9.13%');
    expect(leafCalculation(days!, x.anchors)).toContain('2026-12-08');
    expect(x.anchors[0]).toMatchObject({ symbol: 'XYL', side: 'long', daysHeld: 7 });
    expect(neededText(peak!)).toBe('≥ 8');
  });
});

describe('explainFromValues (N742, events before it)', () => {
  const values = {
    peak: '9.1336722847191640978',
    gain: '-9.1336722847191640978',
    days: '7',
  };
  it('joins stored values to the definition by expression id', () => {
    const x = explainFromValues(exit, values, symbol, true, { contextInstrumentId: XYL });
    expect(x.leaves.map((l) => [l.measure, l.reading, l.met])).toEqual([
      ['XYL position gain %', values.gain, false],
      ['XYL position trading days held', '7', false],
      ['XYL position off best close since entry %', values.peak, true],
    ]);
    expect(verdictText(x, 'exit')).toContain('off best close since entry % was 9.13');
  });
  it('shows the calculation when the cycle still holds the anchors', () => {
    const x = explainFromValues(exit, values, symbol, true, {
      contextInstrumentId: XYL,
      anchors: [
        {
          instrumentId: XYL,
          symbol: 'XYL',
          side: 'long',
          quantity: '19',
          entryPrice: entry.toString(),
          bestClose: entry.toString(),
          close: '91.8',
        },
      ],
    });
    expect(leafCalculation(x.leaves[2]!, x.anchors)).toBe(
      'best close $101.03 → close $91.80 = 9.13% given back',
    );
  });
});
