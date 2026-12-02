import {
  cboeBars,
  createDefinition,
  parseCboeHistory,
  sequentialIds,
  tradingDays,
  type Bar,
  type Comparison,
  type Expr,
  type MarketExpr,
  type PlannedOrder,
  type StatExpr,
  type StrategyDefinition,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { spyBars } from './fixtures/spy-strategies';
import { inputs, loaded } from './test-utils';
import type { InstrumentRef } from './index';

/**
 * Index brief v0.1 §5 item 3, as reviewed (ADR 0146): an SPX condition
 * evaluates in a back test end to end. SPX bars go through Cboe's close-only
 * `DATE,SPX` file, the same parser and calendar alignment the feed uses:
 * buy SPY when the SPX closes above its 200-day average (BB_MIDDLE over 200
 * bars is the simple average), sell below it.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const SPY = '00000000-0000-4000-8000-0000000005b1';
const SPX = '00000000-0000-4000-8000-000000000593';
const INSTRUMENTS = new Map<string, InstrumentRef>([
  [SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }],
  [SPX, { symbol: 'SPX', assetClass: 'index', lotSize: '1' }],
]);

let seq = 0;
const nid = (p: string) => `${p}${++seq}`;
const close = (instrumentId: string): MarketExpr => ({
  kind: 'market',
  id: nid('m'),
  instrumentId,
  field: 'close',
  interval: '1d',
  adjustment: 'split_and_dividend',
  session: 'regular',
  offset: 0,
});
const sma200 = (): StatExpr => ({
  kind: 'stat',
  id: nid('s'),
  fn: 'BB_MIDDLE',
  input: close(SPX),
  period: 200,
  multiplier: '2',
});
const cmp = (left: Expr, operator: Comparison['operator'], right: Expr): Comparison => ({
  kind: 'comparison',
  id: nid('c'),
  left,
  operator,
  right,
});
const leg = (id: string, partial: Partial<PlannedOrder> = {}): PlannedOrder => ({
  id,
  legLabel: id,
  instrumentId: SPY,
  accountId: ACCOUNT,
  side: 'buy',
  quantity: { type: 'pct_equity', value: '90', rounding: 'down' },
  orderType: 'market',
  timeInForce: 'day',
  timing: { mode: 'immediate' },
  ...partial,
});

const spy = spyBars(700, 41);
const DAYS = tradingDays('2023-01-03', '2030-12-31').slice(0, spy.length);
const us = (d: string) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
// The S&P 500 about ten times SPY, written as Cboe writes it.
const csv = [
  'DATE,SPX',
  ...DAYS.map((d, i) => `${us(d)},${(spy[i]!.close.toNumber() * 10).toFixed(6)}`),
].join('\n');
const parsed = parseCboeHistory(csv);
const spx: Bar[] = cboeBars(
  parsed.days,
  '2023-01-01',
  '2030-12-31',
  new Date('2031-01-01T00:00:00Z'),
).bars;

function fixture(): StrategyDefinition {
  const def = createDefinition(sequentialIds('x'));
  def.risk = {
    ...def.risk,
    maxOrderNotional: '1000000',
    maxStrategyExposure: '1000000',
    dailyLossLimit: '50000',
  };
  def.entry.condition.children = [cmp(close(SPX), 'gt', sma200())];
  def.entry.orders = [leg('buy')];
  def.exit.condition.children = [cmp(close(SPX), 'lt', sma200())];
  def.exit.orders = [leg('sell', { side: 'close' })];
  return def;
}

describe('SPX close > its 200-day average → hold SPY', () => {
  const from = DAYS[260]!;
  const to = DAYS.at(-1)!;
  const run = simulate({
    definition: fixture(),
    instruments: INSTRUMENTS,
    inputs: inputs(from, to),
    data: loaded({ [SPY]: spy, [SPX]: spx }),
  });

  it("reads Cboe's close-only file as flat daily bars", () => {
    expect(parsed.closeOnly).toBe(true);
    expect(spx).toHaveLength(spy.length);
    expect(spx.every((b) => b.high.equals(b.close) && b.low.equals(b.close))).toBe(true);
  });

  it('enters, and each entry was decided with the SPX above its 200-day average', () => {
    const entries = run.trades.filter((t) => t.entryTime);
    expect(entries.length).toBeGreaterThan(0);
    expect(run.conditions?.entry.unknownBars).toBe(0);
    for (const t of entries) {
      const i = spy.findIndex((b) => b.start === t.entryTime) - 1;
      const xs = spx.slice(i - 199, i + 1).map((b) => b.close.toNumber());
      const avg = xs.reduce((a, x) => a + x, 0) / 200;
      expect(spx[i]!.close.toNumber()).toBeGreaterThan(avg);
    }
    expect(run.fills.every((f) => f.symbol === 'SPY')).toBe(true);
  });
});
