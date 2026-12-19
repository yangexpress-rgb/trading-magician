import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { computeMetric, getMetric } from './metrics';
import { validateStrategy } from './validate';
import { CONTEXT_INSTRUMENT_ID } from './evaluate';
import { context, validDefinition } from './test-fixtures';
import type { IndicatorExpr, MarketExpr, StrategyDefinition } from './schema';

type Bar = { open: number; close: number; high: number; low: number };
const bar = (o: Bar) => ({
  value(expr: MarketExpr | IndicatorExpr) {
    return expr.kind === 'market' ? new Decimal(o[expr.field as keyof Bar]) : undefined;
  },
});
const at = (o: Bar) => computeMetric({ metric: 'lower_wick', params: {} }, 'X', bar(o))?.toNumber();

describe('lower_wick (N798, BNF deviation campaign)', () => {
  it('is (min(open, close) − low) / (high − low) of the daily bar', () => {
    // Up day: body 98→100, low 80, high 101: (98 − 80) / 21.
    expect(at({ open: 98, close: 100, high: 101, low: 80 })).toBeCloseTo(18 / 21, 12);
    // Down day: open 100, close 98 — the lower of the two counts.
    expect(at({ open: 100, close: 98, high: 101, low: 80 })).toBeCloseTo(18 / 21, 12);
    // No lower wick when the body's bottom is the low.
    expect(at({ open: 90, close: 100, high: 101, low: 90 })).toBe(0);
    // Hammer at exactly half.
    expect(at({ open: 15, close: 20, high: 20, low: 10 })).toBe(0.5);
  });

  it('has no value when the day has no range', () => {
    expect(at({ open: 20, close: 20, high: 20, low: 20 })).toBeUndefined();
  });

  it('reads stocks and ETFs, not indices, and takes no settings', () => {
    const spec = getMetric('lower_wick');
    expect(spec?.params).toEqual([]);
    expect(spec?.assetClasses).not.toContain('index');
  });

  it('works on "this instrument" in a group filter', () => {
    const def = validDefinition();
    const grouped: StrategyDefinition = {
      ...def,
      trade: {
        kind: 'group',
        universe: { type: 'builtin', id: 'sp500' },
        filter: {
          kind: 'group',
          id: 'wick-filter',
          op: 'and',
          negate: false,
          children: [
            {
              kind: 'comparison',
              id: 'wick-cmp',
              left: {
                kind: 'metric',
                id: 'wick-metric',
                metric: 'lower_wick',
                params: {},
                instrumentId: CONTEXT_INSTRUMENT_ID,
              },
              operator: 'gte',
              right: { kind: 'constant', id: 'wick-half', value: '0.5' },
            },
          ],
        },
      },
    } as StrategyDefinition;
    const issues = validateStrategy(grouped, context()).errors.filter((e) =>
      JSON.stringify(e.path).includes('filter'),
    );
    expect(issues).toEqual([]);
  });
});
