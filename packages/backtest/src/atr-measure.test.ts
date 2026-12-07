import { atrExpr, computeMetric, evaluateExpr, type Expr } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { riskAtrTrend, SPY, spyBars } from './fixtures/spy-strategies';
import { MarketView } from './market';
import { inputs, loaded } from './test-utils';
import type { InstrumentRef } from './index';

/**
 * ATR as a readable measure (brief v0.1, N645, ADR 0173), acceptance 1: on
 * the default split-and-dividend basis the `atr` measure reads the very ATR
 * the risk path (`atrExpr`: ATR stop and ATR sizing) reads.
 */

const INSTRUMENTS = new Map<string, InstrumentRef>([
  [SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }],
]);

const atrMeasure = (period: number): Expr => ({
  kind: 'metric',
  id: 'm-atr',
  metric: 'atr',
  params: { period },
  instrumentId: SPY,
});

describe('atr measure = risk path ATR (N645)', () => {
  it('equals evaluateExpr(atrExpr()) at every bar of a run, as the same values', () => {
    const data = loaded({ [SPY]: spyBars(300) });
    const view = new MarketView(data.series);
    const bars = [...data.series.values()][0]!;
    let defined = 0;
    for (const b of bars) {
      view.advance(Date.parse(b.end));
      for (const period of [3, 14, 20]) {
        const risk = evaluateExpr(atrExpr(SPY, period), view);
        const measure = evaluateExpr(atrMeasure(period), view);
        // Same Decimal instance: one cached series, not a second computation.
        expect(measure).toBe(risk);
        if (risk) defined++;
      }
    }
    expect(defined).toBeGreaterThan(800);
  });

  it("equals the ATR a back test's ATR stop and ATR sizing used, at the bar Entry was decided", () => {
    const data = loaded({ [SPY]: spyBars(640) });
    const bars = [...data.series.values()][0]!;
    const r = simulate({
      definition: riskAtrTrend(), // risk distance ATR(20) × 2, ATR stop, risk-sized leg
      instruments: INSTRUMENTS,
      inputs: inputs('2023-06-01', '2025-06-30'), // default Price adjustment: split and dividend
      data,
    });
    const trades = r.trades.filter((t) => t.atrStop);
    expect(trades.length).toBeGreaterThan(1);
    for (const t of trades) {
      // Entry fills at the open after the bar it was decided on.
      const fill = bars.findIndex((b) => b.start === t.entryTime);
      const view = new MarketView(data.series);
      view.advance(Date.parse(bars[fill - 1]!.end));
      const measure = computeMetric({ metric: 'atr', params: { period: 20 } }, SPY, view);
      // The trade report prints the ATR to 4 places; the test above pins the full value.
      expect(measure?.toDecimalPlaces(4).toString()).toBe(t.atrStop!.atr);
      expect(measure?.toDecimalPlaces(4).toString()).toBe(t.sizing!.atr);
    }
  });
});
