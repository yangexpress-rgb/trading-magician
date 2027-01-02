import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { MAX_CONDITION_BARS } from './explain';
import { riskAtrTrend, SPY, spyBars, twoLegs } from './fixtures/spy-strategies';
import { dailyBars, inputs, loaded } from './test-utils';
import {
  checkDistance,
  fillNextReturns,
  traceable,
  traceTradeExtremes,
  type SessionTraceRow,
} from './trace';
import type { InstrumentRef } from './index';

/** Strategy Tune 1a (N997, ADR 0258): the session-by-session trace of a traced run. */

const INSTRUMENTS = new Map<string, InstrumentRef>([
  [SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }],
]);

/** The fixture's random walk, four seeds joined end to end from 2016, when a run needs more sessions. */
function barsFrom2016(count: number) {
  const rows: [number, number, number, number, number][] = [];
  for (let seed = 7; rows.length < count; seed++) {
    const walk = spyBars(640, seed);
    const first = Number(walk[0]!.open);
    const k = rows.length ? rows.at(-1)![3] / first : 1;
    for (const b of walk) {
      if (rows.length >= count) break;
      rows.push([
        Number(b.open) * k,
        Number(b.high) * k,
        Number(b.low) * k,
        Number(b.close) * k,
        Number(b.volume),
      ]);
    }
  }
  return dailyBars('2016-01-04', rows);
}

function run(trace: boolean, count = 640, to = '2025-06-30') {
  const bars = count > 640 ? barsFrom2016(count) : spyBars(count);
  const data = loaded({ [SPY]: bars });
  const def = riskAtrTrend();
  def.risk = { ...def.risk, trailingStopPct: '5' };
  return simulate({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: inputs(count > 640 ? '2016-01-04' : '2023-01-03', to, { trace }),
    data,
  });
}

describe('session trace (N997)', () => {
  it('is kept only when asked', () => {
    expect(run(false).trace).toBeUndefined();
    expect(run(true).trace?.length).toBeGreaterThan(0);
  });

  it('has one row per step, matching the equity curve, with the asset bar and returns', () => {
    const r = run(true);
    const rows = r.trace!;
    expect(rows.length).toBe(r.equity.length);
    rows.forEach((row, i) => {
      expect(row.time).toBe(r.equity[i]!.time);
      expect(row.equity).toBeCloseTo(Number(r.equity[i]!.equity), 2);
    });
    const bars = spyBars(640);
    const byEnd = new Map(bars.map((b) => [b.end, b]));
    for (const row of rows) {
      const bar = byEnd.get(row.time)!;
      expect(row.close).toBe(Number(bar.close));
      expect(row.high).toBe(Number(bar.high));
    }
    // Close-to-close and next returns agree with the closes.
    const i = 100;
    const a = rows[i]!;
    const b = rows[i + 1]!;
    expect(b.ret).toBeCloseTo((b.close! / a.close! - 1) * 100, 3);
    expect(a.next[0]).toBeCloseTo(b.ret!, 3);
    expect(a.next[3]).toBeCloseTo((rows[i + 10]!.close! / a.close! - 1) * 100, 3);
    expect(rows.at(-1)!.next).toEqual([null, null, null, null]);
  });

  it('puts every fill on the session it filled in, with the exit reason', () => {
    const r = run(true);
    const rows = r.trace!;
    const traced = rows.flatMap((x) => x.fills ?? []);
    expect(traced.length).toBe(r.fills.length);
    for (const t of r.trades.filter((t) => t.status === 'closed')) {
      const exitRow = rows.find((x) =>
        x.fills?.some((f) => f.cycle === t.cycle && f.phase !== 'entry'),
      );
      expect(exitRow?.fills?.find((f) => f.phase !== 'entry')?.reason).toBe(t.exitReason);
    }
    // Held quantity follows the fills.
    let held = 0;
    for (const row of rows) {
      for (const f of row.fills ?? []) held += f.side === 'buy' ? f.quantity : -f.quantity;
      expect(row.quantity).toBeCloseTo(held, 6);
    }
  });

  it('keeps the Entry readings with their distance from flipping, and the stops while held', () => {
    const rows = run(true).trace!;
    const checked = rows.filter((x) => x.entry);
    expect(checked.length).toBeGreaterThan(300);
    const c = checked[200]!.entry!.checks[0]!;
    expect(c.dist).toBeCloseTo((c.left! - c.right!) / Math.abs(c.right!), 5);
    const fired = rows.filter((x) => x.entry?.outcome === 'fired');
    expect(fired.length).toBeGreaterThan(0);
    const held = rows.filter((x) => x.quantity !== 0);
    expect(held.length).toBeGreaterThan(0);
    const atr = held.filter((x) => x.stops?.some((s) => s.kind === 'atr_stop'));
    expect(atr.length).toBeGreaterThan(held.length * 0.8);
    const trail = held.filter((x) => x.stops?.some((s) => s.kind === 'strategy_trail'));
    expect(trail.length).toBeGreaterThan(held.length * 0.8);
    const s = atr[0]!.stops!.find((x) => x.kind === 'atr_stop')!;
    expect(s.reads).toBe(atr[0]!.close);
    expect(s.dist).toBeCloseTo((s.reads - s.level) / s.reads, 5);
    expect(rows.filter((x) => x.quantity === 0).every((x) => !x.stops)).toBe(true);
  });

  it('is not held to the results’ 2,500-bar cap', () => {
    const r = run(true, 2600, '2026-12-31');
    expect(r.conditions!.entry.evaluated).toBeGreaterThan(MAX_CONDITION_BARS);
    expect(r.conditions!.entry.barsTruncated).toBe(true);
    const entryRows = r.trace!.filter((x) => x.entry).length;
    expect(entryRows).toBe(r.conditions!.entry.evaluated);
  });

  it('gives each trade its best and worst close while held', () => {
    const r = run(true);
    const ext = traceTradeExtremes(r.trace!);
    const real = r.trades.filter((t) => t.status !== 'aborted');
    expect(ext.map((e) => e.cycle)).toEqual(real.map((t) => t.cycle));
    for (const e of ext) {
      if (!e.best || !e.worst) continue;
      expect(e.best.pct).toBeGreaterThanOrEqual(e.worst.pct);
    }
    const closed = ext.filter((e) => e.exitTime);
    expect(closed.length).toBeGreaterThan(0);
    const t = r.trades.find((x) => x.cycle === closed[0]!.cycle)!;
    expect(closed[0]!.exitReason).toBe(t.exitReason);
  });
});

describe('trace helpers', () => {
  it('traces only one traded asset on daily bars', () => {
    expect(traceable(riskAtrTrend(), '1d')).toBe(true);
    expect(traceable(riskAtrTrend(), '1h')).toBe(false);
    // SPY and QQQ together: not one asset.
    expect(traceable(twoLegs(), '1d')).toBe(false);
  });

  it('measures distance as a share of the threshold', () => {
    expect(checkDistance(105, 100)).toBeCloseTo(0.05);
    expect(checkDistance(95, -100)).toBeCloseTo(1.95);
    expect(checkDistance(1, 0)).toBeNull();
    expect(checkDistance(null, 3)).toBeNull();
  });

  it('skips sessions without a close when counting forward returns', () => {
    const row = (close: number | null): SessionTraceRow => ({
      time: 't',
      open: close,
      high: close,
      low: close,
      close,
      ret: null,
      next: [],
      quantity: 0,
      value: 0,
      equity: 0,
      pnl: 0,
    });
    const rows = [row(100), row(null), row(110), row(121)];
    fillNextReturns(rows);
    expect(rows[0]!.next[0]).toBeCloseTo(10);
    expect(rows[0]!.next[1]).toBeNull();
    expect(rows[1]!.next).toEqual([null, null, null, null]);
  });

  it('works out best and worst for a short trade from the entry price', () => {
    const base = {
      open: null,
      high: null,
      low: null,
      ret: null,
      next: [],
      value: 0,
      equity: 0,
      pnl: 0,
    };
    const rows: SessionTraceRow[] = [
      {
        ...base,
        time: 'a',
        close: 100,
        quantity: -10,
        fills: [{ side: 'sell_short', phase: 'entry', quantity: 10, price: 100, cycle: 1 }],
      },
      { ...base, time: 'b', close: 90, quantity: -10 },
      { ...base, time: 'c', close: 110, quantity: -10 },
      {
        ...base,
        time: 'd',
        close: 105,
        quantity: 0,
        fills: [
          {
            side: 'buy_to_cover',
            phase: 'exit',
            quantity: 10,
            price: 104,
            cycle: 1,
            reason: 'condition',
          },
        ],
      },
    ];
    const [t] = traceTradeExtremes(rows);
    expect(t!.best).toEqual({ pct: 10, time: 'b' });
    expect(t!.worst).toEqual({ pct: -10, time: 'c' });
    expect(t!.exitPct).toBeCloseTo(-4);
    expect(t!.sessions).toBe(3);
  });
});
