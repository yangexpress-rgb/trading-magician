import {
  bracketProfile,
  CONTEXT_INSTRUMENT_ID,
  regularSession,
  tradingDays,
  type Bar,
  type BarRequest,
  type Comparison,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { planSeries, type BarSource } from '../data';
import { DEFAULT_BACKTEST_INPUTS, type BacktestInputs } from '../inputs';
import { A, close, compare, constant, leg, strategy } from '../test-utils';
import { runWorkPackage, WORK_PACKAGE_VERSION, type BacktestWorkPackage } from '../work-package';
import type { InstrumentRef } from '../index';
import { bracketSelectionCount } from './backtest';

/**
 * N1007 (ADR 0268), Phase 3b-2 (Yong, 2 Jan 2027, 14:51 and 15:03): a bracket Selection ranks
 * AFTER qualification. Point-in-time members → data and eligibility checks → the rank filter →
 * Enter when → rank the qualifying → take the count → portfolio limits and sizing. A well-ranked
 * stock that fails Enter when, lacks data, or already has a cycle open never takes a slot.
 *
 * Fixture: four stocks ranked by their 5-day daily return, W > X > Y > Z. Hourly bars are flat
 * (ATR14 = 1) except the 9:30–10:00 bar of Mon 5 Feb 2024, which closes at 100.25, inside Enter
 * when (100.2 < close < 100.3), for every stock named as signalling.
 */

const uid = (n: number) => `00000000-0000-4000-8000-0000000003${n.toString(16).padStart(2, '0')}`;
const W = uid(1);
const X = uid(2);
const Y = uid(3);
const Z = uid(4);
const SYMBOL: Record<string, string> = { [W]: 'W', [X]: 'X', [Y]: 'Y', [Z]: 'Z' };
const INSTRUMENTS = new Map<string, InstrumentRef>([
  ...Object.entries(SYMBOL).map(
    ([id, symbol]) => [id, { symbol, assetClass: 'stock', lotSize: '1' }] as const,
  ),
  [A, { symbol: 'DEMO-A', assetClass: 'stock', lotSize: '1' }], // named by the unused Exit when
]);
const FROM = '2024-02-01';
const TO = '2024-02-09';
const HALF = 30 * 60_000;
const HOUR = 60 * 60_000;
const SIGNAL = Date.parse('2024-02-05T15:00:00Z');

function hourly(signals: boolean, skip?: string): Bar[] {
  const out: Bar[] = [];
  for (const day of tradingDays('2023-12-01', TO)) {
    const s = regularSession(day)!;
    const open = Date.parse(s.open);
    const ends = [open + HALF];
    for (let t = open + HALF + HOUR; t <= Date.parse(s.close); t += HOUR) ends.push(t);
    let start = open;
    for (const end of ends) {
      const c = signals && end === SIGNAL ? 100.25 : 100;
      if (new Date(start).toISOString() !== skip)
        out.push({
          start: new Date(start).toISOString(),
          end: new Date(end).toISOString(),
          open: new Decimal(100),
          high: new Decimal(100.5),
          low: new Decimal(99.5),
          close: new Decimal(c),
          volume: new Decimal(1_000_000),
        });
      start = end;
    }
  }
  return out;
}

/** Daily bars rising by `slope` a day (the ranking's 5-day return). */
function daily(slope: number): Bar[] {
  return tradingDays('2023-10-01', TO).map((day, k) => {
    const s = regularSession(day)!;
    const c = new Decimal(100).times(new Decimal(1 + slope).pow(k));
    return {
      start: s.open,
      end: s.close,
      open: c,
      high: c,
      low: c,
      close: c,
      volume: new Decimal(1_000_000),
    };
  });
}

function source(series: Map<string, { hourly: Bar[]; daily: Bar[] }>): BarSource {
  return {
    async getBars(req: BarRequest) {
      const s = series.get(req.instrumentId);
      const bars = (req.interval === '1d' ? s?.daily : s?.hourly) ?? [];
      return {
        bars: bars.filter(
          (b) => b.start.slice(0, 10) >= req.from && b.start.slice(0, 10) <= req.to,
        ),
        dataVersion: 'synthetic-ranking@1',
        warnings: [],
      };
    },
  };
}

const thisClose = { ...close(A), instrumentId: CONTEXT_INSTRUMENT_ID, interval: '1h' as const };
const band: Comparison[] = [
  { ...compare(thisClose, 'gt', constant('100.2')), id: 'lo' },
  { ...compare(thisClose, 'lt', constant('100.3')), id: 'hi' },
];

function group(count: { type: 'fixed' | 'percent'; value: number }, order: string[]) {
  const def = strategy(
    compare(thisClose, 'gt', constant('100.2')),
    [leg('buy-each', { instrumentId: CONTEXT_INSTRUMENT_ID })],
    compare(close(A), 'lt', constant('0')),
    [leg('sell', { side: 'sell' })],
  );
  def.entry.condition.children = band;
  def.exit.condition.children = [];
  def.entry.schedule = { which: 'every', bar: '1h', days: 'daily' };
  def.trade = {
    kind: 'group',
    universe: { type: 'list', instrumentIds: order },
    ranking: {
      metric: 'return_days',
      params: { lookbackDays: '5', skipDays: '0' },
      direction: 'desc',
      count,
    },
  } as StrategyDefinition['trade'];
  return { ...def, bracket: bracketProfile('frozen_stop') } as StrategyDefinition;
}

async function run(
  def: StrategyDefinition,
  stocks: Record<string, { slope: number; signals: boolean; skip?: string }>,
  members = Object.keys(stocks),
  memberSpans?: Map<string, { from: string; to: string | null }[]>,
) {
  const inputs: BacktestInputs = { ...DEFAULT_BACKTEST_INPUTS, interval: '1h', from: FROM, to: TO };
  const pkg: BacktestWorkPackage = {
    version: WORK_PACKAGE_VERSION,
    runId: '00000000-0000-4000-8000-0000000000c1',
    inputs,
    definition: def,
    instruments: new Map(INSTRUMENTS),
    members,
    ...(memberSpans ? { memberSpans } : {}),
    plans: planSeries(def, inputs, members),
    universeWarnings: [],
    readWarnings: [],
  };
  const series = new Map(
    Object.entries(stocks).map(([id, s]) => [
      id,
      { hourly: hourly(s.signals, s.skip), daily: daily(s.slope) },
    ]),
  );
  const out = await runWorkPackage(pkg, { bars: source(series) });
  if (out.status !== 'done') throw new Error(out.status);
  return out.result;
}
const placed = (r: Awaited<ReturnType<typeof run>>) =>
  [...new Set(r.fills.filter((f) => f.side === 'buy').map((f) => SYMBOL[f.instrumentId]))].sort();

describe('ranking among qualifying candidates (3b-2)', () => {
  it('a top-ranked stock without a signal takes no slot: the next qualifying ones do', async () => {
    const stocks = {
      [W]: { slope: 0.004, signals: false }, // best ranked, no signal
      [X]: { slope: 0.003, signals: true },
      [Y]: { slope: 0.002, signals: true },
      [Z]: { slope: 0.001, signals: true },
    };
    const r = await run(group({ type: 'fixed', value: 2 }, [W, X, Y, Z]), stocks);
    // Ranking first and qualifying after would take W and X, then drop W: only X.
    expect(placed(r)).toEqual(['X', 'Y']);
    expect(r.bracket!.signals).toMatchObject({ confirmed: 3, placed: 2, rankedOut: 1 });
  });

  it('a stock without the data for an entry takes no slot either', async () => {
    const stocks = {
      [X]: { slope: 0.003, signals: true, skip: '2024-02-02T16:00:00.000Z' }, // ATR-window gap
      [Y]: { slope: 0.002, signals: true },
      [Z]: { slope: 0.001, signals: true },
    };
    const r = await run(group({ type: 'fixed', value: 2 }, [X, Y, Z]), stocks);
    expect(placed(r)).toEqual(['Y', 'Z']);
    expect(r.bracket!.signals).toMatchObject({ atrWindow: 1, placed: 2, rankedOut: 0 });
  });

  it('takes the percentage of the qualifying candidates, floored, at least one', async () => {
    const stocks = {
      [W]: { slope: 0.004, signals: false },
      [X]: { slope: 0.003, signals: true },
      [Y]: { slope: 0.002, signals: true },
      [Z]: { slope: 0.001, signals: true },
    };
    // 50% of 3 qualifying = 1.5 → 1 (the best qualifying, X). W's rank is irrelevant.
    const r = await run(group({ type: 'percent', value: 50 }, [W, X, Y, Z]), stocks);
    expect(placed(r)).toEqual(['X']);
    expect(r.bracket!.signals).toMatchObject({ placed: 1, rankedOut: 2 });
  });

  it('breaks ties by symbol, whatever the order of the members', async () => {
    const stocks = {
      [Y]: { slope: 0.002, signals: true },
      [X]: { slope: 0.002, signals: true }, // tied with Y
      [Z]: { slope: 0.001, signals: true },
    };
    const a = await run(group({ type: 'fixed', value: 1 }, [Y, X, Z]), stocks, [Y, X, Z]);
    const b = await run(group({ type: 'fixed', value: 1 }, [Z, X, Y]), stocks, [Z, X, Y]);
    expect(placed(a)).toEqual(['X']);
    expect(placed(b)).toEqual(['X']);
    expect(a.bracket!.trades).toEqual(b.bracket!.trades);
  });

  it('3b-3: point-in-time members only, one reconciled portfolio, whatever the member order', async () => {
    const stocks = {
      [X]: { slope: 0.003, signals: true },
      [Y]: { slope: 0.002, signals: true },
      [Z]: { slope: 0.001, signals: true }, // best placed to fill a slot, but left on 5 Feb
    };
    const spans = new Map([
      [X, [{ from: '2020-01-01', to: null }]],
      [Y, [{ from: '2020-01-01', to: null }]],
      [Z, [{ from: '2020-01-01', to: '2024-02-05' }]],
    ]);
    const a = await run(group({ type: 'fixed', value: 3 }, [X, Y, Z]), stocks, [X, Y, Z], spans);
    const b = await run(group({ type: 'fixed', value: 3 }, [Z, Y, X]), stocks, [Z, Y, X], spans);
    expect(placed(a)).toEqual(['X', 'Y']);
    expect(a.bracket!.trades).toEqual(b.bracket!.trades);
    expect(a.fills).toEqual(b.fills);
    const rec = a.bracket!.reconciliation;
    const same = (p: string, q: string) => new Decimal(p).minus(q).abs().lt('1e-8');
    expect(same(new Decimal(rec.realizedPnl).plus(rec.unrealizedPnl).toString(), rec.netPnl)).toBe(
      true,
    );
    expect(same(new Decimal(rec.cash).plus(rec.holdingsValue).toString(), rec.finalEquity)).toBe(
      true,
    );
    expect(Number(rec.holdingsValue)).toBeGreaterThan(0); // still held when the run ends
  });

  it('counts the selection as Yong set out (200 members: 30, 5, 2 and 0 signals)', () => {
    const pct = { count: { type: 'percent' as const, value: 20 } };
    expect(bracketSelectionCount(pct, 30)).toBe(6);
    expect(bracketSelectionCount(pct, 5)).toBe(1);
    expect(bracketSelectionCount(pct, 2)).toBe(1);
    expect(bracketSelectionCount(pct, 0)).toBe(0);
    expect(bracketSelectionCount({ count: { type: 'fixed', value: 10 } }, 3)).toBe(10);
    expect(bracketSelectionCount({ count: { type: 'fixed', value: 10 } }, 0)).toBe(0);
  });
});
