import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { SPY, QQQ, riskAtrTrend, spyBars, twoLegs } from './fixtures/spy-strategies';
import {
  A,
  INSTRUMENTS,
  close,
  compare,
  constant,
  dailyBars,
  inputs,
  leg,
  loaded,
  strategy,
} from './test-utils';
import type { InstrumentRef } from './index';

/**
 * What the cycle card reads (N166): the cycle on each Entry bar that opened
 * one, each instrument's share of a cycle's P/L, and the trailing stop's last check.
 */

const crossover = () =>
  strategy(
    compare(close(), 'gt', constant('100')),
    [leg('buy-a')],
    compare(close(), 'lt', constant('100')),
    [leg('sell-a', { side: 'sell' })],
  );

describe('the cycle card records', () => {
  it('links each firing Entry bar to the cycle it opened', () => {
    const bars = dailyBars('2024-03-04', [
      [99, 99, 99, 99],
      [101, 101, 101, 101], // Entry fires: cycle 1
      [100, 103, 99, 102],
      [98, 98, 98, 98], // Exit fires
      [99, 99, 99, 99],
      [101, 101, 101, 101], // Entry fires again: cycle 2
      [102, 102, 102, 102],
    ]);
    const r = simulate({
      definition: crossover(),
      instruments: INSTRUMENTS,
      inputs: inputs('2024-03-04', '2024-03-12'),
      data: loaded({ [A]: bars }),
    });
    const fired = r.conditions!.entry.bars.filter((b) => b.outcome === 'fired');
    expect(fired.map((b) => b.cycle)).toEqual([1, 2]);
    // Bars that didn't fire carry no cycle.
    expect(
      r
        .conditions!.entry.bars.filter((b) => b.outcome !== 'fired')
        .every((b) => b.cycle === undefined),
    ).toBe(true);
    // The firing bar is when the cycle's Entry order was decided.
    for (const b of fired) {
      const order = r.orders!.find((o) => o.cycle === b.cycle && o.phase === 'entry');
      expect(order?.decidedAt).toBe(b.time);
    }
  });

  it("splits a two-leg cycle's P/L by instrument, adding up to the trade", () => {
    const r = simulate({
      definition: twoLegs(),
      instruments: new Map<string, InstrumentRef>([
        [SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }],
        [QQQ, { symbol: 'QQQ', assetClass: 'etf', lotSize: '1' }],
      ]),
      inputs: inputs('2023-11-01', '2025-06-30'),
      data: loaded({ [SPY]: spyBars(), [QQQ]: spyBars(640, 11) }),
    });
    expect(r.trades.length).toBeGreaterThan(0);
    for (const t of r.trades.filter((x) => x.status !== 'aborted')) {
      const d = r.cycles!.find((c) => c.cycle === t.cycle)!;
      expect(d.instruments.map((i) => i.symbol).sort()).toEqual(['QQQ', 'SPY']);
      const sum = (k: 'grossPnl' | 'costs' | 'netPnl') =>
        d.instruments.reduce((s, i) => s.plus(i[k]), new Decimal(0));
      // Each part is rounded to cents, so the sum can be a cent off the total.
      expect(sum('netPnl').minus(t.netPnl).abs().lte(0.02)).toBe(true);
      expect(sum('grossPnl').minus(t.grossPnl).abs().lte(0.02)).toBe(true);
      expect(sum('costs').minus(t.costs).abs().lte(0.02)).toBe(true);
    }
  });

  it('keeps the trailing stop’s last check, with the level the hit close crossed', () => {
    const def = riskAtrTrend();
    def.exit.rules = [{ kind: 'trailingStop', id: 'ts', percent: '1' }];
    def.exit.condition.children = [];
    const r = simulate({
      definition: def,
      instruments: new Map<string, InstrumentRef>([
        [SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }],
      ]),
      inputs: inputs('2023-11-01', '2025-06-30'),
      data: loaded({ [SPY]: spyBars() }),
    });
    const hits = r.trades.filter((t) => t.exitReason === 'trailing_stop');
    expect(hits.length).toBeGreaterThan(0);
    for (const t of hits) {
      const ts = r.cycles!.find((c) => c.cycle === t.cycle)!.trailingStop!;
      expect(ts.hit).toBe(true);
      expect(ts.direction).toBe('long');
      expect(new Decimal(ts.close).lt(ts.level)).toBe(true);
      expect(new Decimal(ts.level).toFixed(2)).toBe(new Decimal(ts.peak).times(0.99).toFixed(2));
      expect(new Decimal(ts.peak).gte(ts.entryPrice)).toBe(true);
      expect(ts.checks).toBeGreaterThan(0);
      // Decided on the close before the exit filled.
      expect(ts.time < t.exitTime!).toBe(true);
    }
  });
});

describe('a cycle open at the end of the test (N460)', () => {
  const bars = dailyBars('2024-03-04', [
    [99, 99, 99, 99],
    [101, 101, 101, 101], // Entry fires
    [102, 104, 101, 103], // filled at this open
    [104, 106, 103, 105],
    [105, 108, 104, 107.5], // the last close
  ]);
  const run = () =>
    simulate({
      definition: crossover(),
      instruments: INSTRUMENTS,
      inputs: inputs('2024-03-04', '2024-03-08'),
      data: loaded({ [A]: bars }),
    });

  it('records the last close it was valued at, and the value matches the final equity', () => {
    const r = run();
    const t = r.trades.find((x) => x.status === 'open')!;
    expect(t).toBeDefined();
    const end = r.cycles!.find((c) => c.cycle === t.cycle)!.instruments[0]!.end!;
    const last = r.equity[r.equity.length - 1]!;
    expect(end.mark).toBe('107.5');
    expect(end.markTime).toBe(last.time);
    expect(new Decimal(end.quantity).times(end.mark!).toFixed(2)).toBe(
      new Decimal(end.value).toFixed(2),
    );
    expect(new Decimal(last.cash).plus(end.value).toFixed(2)).toBe(
      new Decimal(last.equity).toFixed(2),
    );
    // Net P/L is the value less what the fills cost.
    const fill = r.fills.find((f) => f.cycle === t.cycle)!;
    const paid = new Decimal(fill.quantity).times(fill.price).plus(fill.commission);
    expect(new Decimal(end.value).minus(paid).minus(t.netPnl).abs().lte(0.01)).toBe(true);
  });

  it('adds the end-of-test book, dated the last test day, without adding a timeline row', () => {
    const r = run();
    expect(r.timeline!.length).toBe(r.fills.length);
    const last = r.equity[r.equity.length - 1]!;
    expect(r.endBook).toMatchObject({
      on: '2024-03-08',
      time: last.time,
      after: { cash: last.cash, equity: last.equity, exposure: last.grossExposure },
    });
    expect(r.endBook!.after.holdings).toHaveLength(1);
    expect(r.endBook!.after.holdings[0]!.mark).toBe('107.5');
  });

  it('leaves closed cycles and flat runs without one', () => {
    const r = simulate({
      definition: crossover(),
      instruments: INSTRUMENTS,
      inputs: inputs('2024-03-04', '2024-03-08'),
      data: loaded({
        [A]: dailyBars('2024-03-04', [
          [99, 99, 99, 99],
          [101, 101, 101, 101],
          [100, 103, 99, 102],
          [98, 98, 98, 98], // Exit fires
          [97, 97, 97, 97], // sold at this open
        ]),
      }),
    });
    expect(r.trades.every((t) => t.status === 'closed')).toBe(true);
    expect(r.cycles!.every((c) => c.instruments.every((i) => i.end === undefined))).toBe(true);
    expect(r.endBook).toBeUndefined();
  });
});

describe('Positions rows at their date’s close (N460)', () => {
  it('marks each row at its own date’s close, tying out with that date’s equity point', () => {
    const r = simulate({
      definition: crossover(),
      instruments: INSTRUMENTS,
      inputs: inputs('2024-03-04', '2024-03-08'),
      data: loaded({
        [A]: dailyBars('2024-03-04', [
          [99, 99, 99, 99],
          [101, 101, 101, 101], // Entry fires
          [102, 104, 101, 103], // filled at this open; the date's close is 103
          [104, 106, 103, 105],
          [105, 108, 104, 107.5],
        ]),
      }),
    });
    const row = r.timeline![0]!;
    const h = row.after.holdings[0]!;
    expect(h.dayMark).toBe('103');
    expect(h.dayMarkOn).toBeUndefined();
    expect(new Decimal(h.qty).times(103).toFixed(2)).toBe(new Decimal(h.dayValue!).toFixed(2));
    const point = r.equity.find((p) => p.time.startsWith(row.on))!;
    expect(new Decimal(row.after.dayEquity!).toFixed(2)).toBe(new Decimal(point.equity).toFixed(2));
    expect(new Decimal(row.after.cash).plus(h.dayValue!).toFixed(2)).toBe(
      new Decimal(row.after.dayEquity!).toFixed(2),
    );
    // Stored figures are as before: the row's equity at its own mark.
    expect(new Decimal(row.after.cash).plus(h.value).toFixed(2)).toBe(
      new Decimal(row.after.equity).toFixed(2),
    );
  });
});
