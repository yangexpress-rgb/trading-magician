import Decimal from 'decimal.js';
import {
  createDefinition,
  fngBars,
  fngPublishInstant,
  nyDate,
  regularSession,
  sequentialIds,
  tradingDays,
  type Bar,
  type Comparison,
  type Expr,
  type MarketExpr,
  type PlannedOrder,
  type StoredFngDay,
  type StrategyDefinition,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { seriesKey, watchOnlyInstruments } from './data';
import { simulate } from './engine';
import { spyBars } from './fixtures/spy-strategies';
import { MarketView } from './market';
import { inputs, loaded } from './test-utils';
import type { InstrumentRef } from './index';

/**
 * Fear & Greed brief v0.2 acceptance checks 4 and 5 (N498, ADR 0140): FNG's
 * daily bar ends at 18:00 New York, so a daily strategy deciding at the 16:00
 * close reads the day before, and a value more than 3 trading days old is
 * unknown. The VIX keeps its own behaviour.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const SPY = '00000000-0000-4000-8000-0000000005b1';
const FNG = '00000000-0000-4000-8000-0000000000f9';
const VIX = '00000000-0000-4000-8000-000000000f1c';
const INSTRUMENTS = new Map<string, InstrumentRef>([
  [SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }],
  [FNG, { symbol: 'FNG', assetClass: 'index', lotSize: '1' }],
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
const num = (v: string): Expr => ({ kind: 'constant', id: nid('n'), value: v });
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

const spy = spyBars(500, 7);
const DAYS = tradingDays('2023-01-03', '2030-12-31').slice(0, spy.length);
/** A score that swings through extreme fear and greed every few weeks. */
const scoreOn = (i: number) => (50 + 45 * Math.sin(i / 6.5)).toFixed(4);
const stored: StoredFngDay[] = DAYS.map((date, i) => ({
  date,
  score: scoreOn(i),
  rating: 'fear',
  knownAt: fngPublishInstant(date),
}));
const fng = fngBars(stored, '2023-01-01', '2030-12-31', new Date('2031-01-01T00:00:00Z'));

/** Buy SPY when FNG is below 25 (extreme fear); sell when it is back above 50. */
function fearFixture(): StrategyDefinition {
  const def = createDefinition(sequentialIds('f'));
  def.risk = {
    ...def.risk,
    maxOrderNotional: '1000000',
    maxStrategyExposure: '1000000',
    dailyLossLimit: '50000',
  };
  def.entry.condition.children = [cmp(close(FNG), 'lt', num('25'))];
  def.entry.orders = [leg('buy')];
  def.exit.condition.children = [cmp(close(FNG), 'gt', num('50'))];
  def.exit.orders = [leg('sell', { side: 'close' })];
  return def;
}

describe('check 4: a daily strategy at the close reads the day before (18:00 publication)', () => {
  const def = fearFixture();
  const window = inputs('2023-03-01', '2024-10-31');
  const run = simulate({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: window,
    data: loaded({ [SPY]: spy, [FNG]: fng }),
  });

  it('enters, and every entry was decided on the previous trading day being below 25', () => {
    const entries = run.trades.filter((t) => t.entryTime);
    expect(entries.length).toBeGreaterThan(2);
    for (const t of entries) {
      // Decided at the previous SPY close, filled at this bar's open.
      const k = spy.findIndex((b) => b.start === t.entryTime) - 1;
      const decidedOn = nyDate((spy[k] as Bar).start);
      const i = DAYS.indexOf(decidedOn);
      expect(Number(scoreOn(i - 1))).toBeLessThan(25);
    }
  });

  it('decides exactly as with yesterday’s value at today’s close', () => {
    // The same series moved one trading day later and ending at the close.
    const shifted: Bar[] = fng.slice(0, -1).map((b, i) => {
      const s = regularSession(DAYS[i + 1] as string);
      return { ...b, start: s?.open as string, end: s?.close as string };
    });
    const asYesterday = simulate({
      definition: def,
      instruments: INSTRUMENTS,
      inputs: window,
      data: loaded({ [SPY]: spy, [FNG]: shifted }),
    });
    expect(asYesterday.trades.map((t) => [t.entryTime, t.exitTime])).toEqual(
      run.trades.map((t) => [t.entryTime, t.exitTime]),
    );
    expect(run.trades.length).toBeGreaterThan(0);
  });

  it('never trades FNG and never sets the clock from it', () => {
    expect(run.fills.every((f) => f.symbol === 'SPY')).toBe(true);
    expect(run.equity.every((p) => !p.time.endsWith('T23:00:00.000Z'))).toBe(true);
  });
});

describe('check 5: an FNG value more than 3 trading days old reads unknown', () => {
  const key = seriesKey({
    instrumentId: FNG,
    interval: '1d',
    adjustment: 'split_and_dividend',
    session: 'regular',
  });
  const vixKey = key.replace(FNG, VIX);
  // The poller stops after Tue 2026-11-24's value.
  const days = tradingDays('2026-11-02', '2026-11-24');
  const bars = fngBars(
    days.map((date) => ({
      date,
      score: '20',
      rating: 'extreme fear',
      knownAt: fngPublishInstant(date),
    })),
    '2026-11-01',
    '2026-12-31',
    new Date('2027-01-01T00:00:00Z'),
  );
  const vixBars = bars.map((b) => ({
    ...b,
    end: regularSession(nyDate(b.start))?.close as string,
  }));
  const view = () =>
    new MarketView(
      new Map([
        [key, bars],
        [vixKey, vixBars],
      ]),
      watchOnlyInstruments(
        new Map([
          [FNG, { symbol: 'FNG', assetClass: 'index', lotSize: '1' }],
          [VIX, { symbol: 'VIX', assetClass: 'index', lotSize: '1' }],
        ]),
      ),
    );
  const at = (iso: string) => {
    const v = view();
    v.advance(Date.parse(iso));
    return {
      fng: v.value(close(FNG), 0)?.toString(),
      fngStale: v.isStale(close(FNG)),
      vix: v.value(close(VIX), 0)?.toString(),
    };
  };

  it('reads at 3 trading days old (Mon Nov 30 close: Thanksgiving skipped)', () => {
    expect(at('2026-11-30T21:00:00Z')).toEqual({ fng: '20', fngStale: false, vix: '20' });
  });

  it('is unknown at 4 trading days old; the VIX keeps its last close', () => {
    expect(at('2026-12-01T21:00:00Z')).toEqual({ fng: undefined, fngStale: true, vix: '20' });
  });

  it('the age limit comes from the listing, so a plain set of ids has none', () => {
    const plain = new MarketView(new Map([[key, bars]]), new Set([FNG]));
    plain.advance(Date.parse('2026-12-10T21:00:00Z'));
    expect(plain.value(close(FNG), 0)).toEqual(new Decimal(20));
  });
});
