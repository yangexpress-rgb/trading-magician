import {
  atr,
  bracketProfile,
  ema,
  regularSession,
  tradingDays,
  type Bar,
  type BarRequest,
  type BracketExecution,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { planSeries, type BarSource } from '../data';
import { DEFAULT_BACKTEST_INPUTS, type BacktestInputs } from '../inputs';
import { simulate } from '../engine';
import { A, close, compare, constant, INSTRUMENTS, leg, strategy } from '../test-utils';
import {
  decodeWorkPackage,
  encodeWorkPackage,
  runWorkPackage,
  WORK_PACKAGE_VERSION,
  type BacktestWorkPackage,
} from '../work-package';
import { bracketCapabilityProblem } from './capability';
import { BRACKET_ASSUMPTIONS } from './backtest';

/**
 * N1005 (ADR 0266), Phase 3a-5: bracket strategies through the real back-test pipeline
 * (`runWorkPackage` → `simulate` → `simulateBracket`), on synthetic hourly bars only.
 *
 * The fixture: DEMO-A trades flat at 100 (high 100.5, low 99.5, so every true range is 1 and
 * Wilder ATR14 is exactly 1) until the 10:00–11:00 bar of Mon 5 Feb 2024 closes at 100.25, which
 * crosses Enter when (hourly close > 100.2). From the next bar it trades at 102.25 (high 102.75,
 * low 102.25, so the trail, EMA20 − 0.25 × ATR14, stays below every low).
 *
 * - Frozen stop S = lowest low of the 4 bars (99.5) − 0.25 × ATR (1) = 99.25.
 * - U = 99.25 ÷ 0.92 = 107.8804… → 107.88 (down to the tick).
 * - Shares = floor(0.5% × 100,000 ÷ (107.88 − 99.25)) = floor(500 ÷ 8.63) = 57.
 * - The entry fills at the 11:00 bar's open, 100.25 (a limit: no slippage). R₀ = 1.00.
 * - Session 1 is 5 Feb; 19 Feb is a holiday, so session 20 is Mon 4 Mar, and the scheduled exit
 *   sells at the open of its 15:00 bar, less slippage.
 */

const FROM = '2024-02-01';
const TO = '2024-03-08';
const HALF = 30 * 60_000;
const HOUR = 60 * 60_000;
const SIGNAL_END = Date.parse('2024-02-05T16:00:00Z'); // 11:00 New York

/** Clock-hour bars of every session from `from` to `to`, priced by `price(start, end)`. */
function hourly(
  from: string,
  to: string,
  price: (end: number) => [number, number, number, number],
) {
  const out: Bar[] = [];
  for (const day of tradingDays(from, to)) {
    const s = regularSession(day);
    if (!s) continue;
    const open = Date.parse(s.open);
    const closeAt = Date.parse(s.close);
    const ends = [open + HALF];
    for (let t = open + HALF + HOUR; t <= closeAt; t += HOUR) ends.push(t);
    let start = open;
    for (const end of ends) {
      const [o, h, l, c] = price(end);
      out.push({
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        open: new Decimal(o),
        high: new Decimal(h),
        low: new Decimal(l),
        close: new Decimal(c),
        volume: new Decimal(1_000_000),
      });
      start = end;
    }
  }
  return out;
}

/** The fixture, with an optional drop on one bar after the entry. */
function path(drop?: { end: number; bar: [number, number, number, number] }) {
  return (end: number): [number, number, number, number] => {
    if (drop && end === drop.end) return drop.bar;
    if (end < SIGNAL_END) return [100, 100.5, 99.5, 100];
    if (end === SIGNAL_END) return [100, 100.5, 99.5, 100.25];
    if (end === SIGNAL_END + HOUR) return [100.25, 100.75, 99.75, 100.25]; // the entry bar
    return [102.25, 102.75, 102.25, 102.25];
  };
}

function source(bars: Bar[]): BarSource & { asked: BarRequest[] } {
  const asked: BarRequest[] = [];
  return {
    asked,
    async getBars(req: BarRequest) {
      asked.push(req);
      return {
        bars: bars.filter(
          (b) => b.start.slice(0, 10) >= req.from && b.start.slice(0, 10) <= req.to,
        ),
        dataVersion: 'synthetic-hourly@1',
        warnings: [],
      };
    },
  };
}

function definition(b: BracketExecution): StrategyDefinition {
  const def = strategy(
    compare({ ...close(A), interval: '1h' }, 'gt', constant('100.2')),
    [leg('buy')],
    compare(close(A), 'lt', constant('0')),
    [leg('sell', { side: 'sell' })],
  );
  def.exit.condition.children = []; // the bracket decides the exits
  def.entry.schedule = { which: 'every', bar: '1h', days: 'daily' };
  return { ...def, bracket: b };
}

function pkg(def: StrategyDefinition): BacktestWorkPackage {
  const inputs: BacktestInputs = { ...DEFAULT_BACKTEST_INPUTS, interval: '1h', from: FROM, to: TO };
  return {
    version: WORK_PACKAGE_VERSION,
    runId: '00000000-0000-4000-8000-0000000000b1',
    inputs,
    definition: def,
    instruments: new Map(INSTRUMENTS),
    members: [],
    plans: planSeries(def, inputs, []),
    universeWarnings: [],
    readWarnings: [],
  };
}

async function run(def: StrategyDefinition, bars = hourly('2023-12-01', TO, path())) {
  const out = await runWorkPackage(pkg(def), { bars: source(bars) });
  if (out.status !== 'done') throw new Error(out.status);
  return out.result;
}

describe('bracket execution through the back-test pipeline (N1005, 3a-5)', () => {
  it('lifts the guard for the two tested profiles, and for nothing else', () => {
    expect(bracketCapabilityProblem(definition(bracketProfile('frozen_stop')))).toBeUndefined();
    expect(bracketCapabilityProblem(definition(bracketProfile('scale_out_trail')))).toBeUndefined();
    const custom = bracketProfile('scale_out_trail');
    delete (custom.protection as { trail?: unknown }).trail;
    expect(bracketCapabilityProblem(definition(custom))).toMatch(/neither the frozen-stop profile/);
    const daily = definition(bracketProfile('frozen_stop'));
    daily.entry.schedule = { which: 'last', bar: '1d', days: 'daily' };
    expect(bracketCapabilityProblem(daily)).toMatch(/Check Entry is not every hour/);
    const withExit = definition(bracketProfile('frozen_stop'));
    withExit.exit.condition.children = [compare(close(A), 'lt', constant('90'))];
    expect(bracketCapabilityProblem(withExit)).toMatch(/Exit when has conditions/);
  });

  it('frozen_stop (T01–T03 profile, S1): one trade, reconciled to the cent', async () => {
    const r = await run(definition(bracketProfile('frozen_stop')));
    const b = r.bracket!;
    expect(b.profile).toBe('frozen_stop');
    expect(b.trades).toHaveLength(1);
    const t = b.trades[0]!;
    expect(t).toMatchObject({
      stop: '99.25',
      maxEntry: '107.88',
      planned: '57',
      filled: '57',
      averageEntry: '100.25',
      riskPerShare: '1',
      rUnavailable: null,
      status: 'closed',
    });
    // The session-20 exit: Mon 4 Mar 2024, at the open of the 15:00 bar, less 5 bps.
    expect(t.exits).toEqual([
      {
        reason: 'scheduled_exit',
        shares: '57',
        price: '102.198875',
        time: '2024-03-04T20:00:00.000Z',
      },
    ]);
    // R = (57 × 102.198875 − 57 × 100.25 − 0) ÷ (57 × 1.00).
    expect(t.realizedR).toBe('1.948875');
    // Slippage 57 × 102.25 × 5 bps = 2.914125, in the price and reported apart.
    expect(t).toMatchObject({ commissions: '0', slippage: '2.914125', netPnl: '111.085875' });
    expect(b.reconciliation).toEqual({
      grossPnl: '114', // 57 × (102.25 − 100.25): before slippage and commissions
      commissions: '0',
      slippage: '2.914125',
      netPnl: '111.085875',
      heldValue: '0',
      finalEquityLessInitial: '111.085875',
      // 3b-3: all of it realized, nothing held; cash = equity.
      realizedPnl: '111.085875',
      unrealizedPnl: '0',
      cash: '100111.085875',
      holdingsValue: '0',
      finalEquity: '100111.085875',
    });
    expect(r.metrics.finalEquity).toBe('100111.09');
    expect(r.fills.map((f) => [f.side, f.quantity, f.price, f.time])).toEqual([
      ['buy', '57', '100.25', '2024-02-05T16:00:00.000Z'],
      ['sell', '57', '102.198875', '2024-03-04T20:00:00.000Z'],
    ]);
  });

  it('scale_out_trail (T04–T05 profile, S4): a third at +2R, the rest at session 20, reconciled', async () => {
    const r = await run(definition(bracketProfile('scale_out_trail', 'S4')));
    const t = r.bracket!.trades[0]!;
    // +2R = 100.25 + 2 × 1.00 = 102.25: the next bar opens there, so floor(57 ÷ 3) = 19 sell at the
    // open (a limit: no slippage); the trail starts after that and never reaches the lows of 102.25.
    expect(t.exits).toEqual([
      { reason: 'profit_take', shares: '19', price: '102.25', time: '2024-02-05T17:00:00.000Z' },
      {
        reason: 'scheduled_exit',
        shares: '38',
        price: '102.198875',
        time: '2024-03-04T20:00:00.000Z',
      },
    ]);
    // S4: $0.0035 on every executed share: 57 in + 19 + 38 out = 114 shares = $0.399.
    expect(t.commissions).toBe('0.399');
    expect(t.slippage).toBe('1.94275'); // 38 × 102.25 × 5 bps; the entry and the limit paid none
    // R = (19 × 102.25 + 38 × 102.198875 − 57 × 100.25 − 0.399) ÷ 57 = 111.65825 ÷ 57.
    expect(t.realizedR).toBe('1.958917');
    expect(t.netPnl).toBe('111.65825');
    expect(r.bracket!.reconciliation).toMatchObject({
      netPnl: '111.65825',
      commissions: '0.399',
      finalEquityLessInitial: '111.65825',
    });
    expect(r.metrics.commission).toBe('0.4');
    // What the result says it assumed is what it charged.
    expect(r.assumptions.join(' ')).toMatch(/Commission 0.0035 per share, at least 0 per fill/);
    expect(r.assumptions.join(' ')).toMatch(/5 bps of slippage/);
    expect(r.assumptions).toEqual(expect.arrayContaining(BRACKET_ASSUMPTIONS));
  });

  it('scale_out_trail: the trail rises from the next bar and sells the rest when touched', async () => {
    // A drop on the 14:00 bar of 7 Feb: low 101.0, below the trail by then.
    const dropEnd = Date.parse('2024-02-07T20:00:00Z');
    const bars = hourly('2023-12-01', TO, path({ end: dropEnd, bar: [102.25, 102.5, 101, 101.5] }));
    const r = await run(definition(bracketProfile('scale_out_trail')), bars);
    const t = r.bracket!.trades[0]!;
    expect(t.exits.map((e) => [e.reason, e.shares, e.time])).toEqual([
      ['profit_take', '19', '2024-02-05T17:00:00.000Z'],
      ['trailing_stop', '38', '2024-02-07T19:00:00.000Z'],
    ]);
    // The level in force on that bar: EMA20 − 0.25 ATR14 after the bar before it, worked out here
    // from the bars alone. It sells at that level less 5 bps (the bar opened above it).
    const upTo = bars.filter((b) => Date.parse(b.end) <= dropEnd - HOUR);
    const last = upTo.length - 1;
    const level = ema(
      upTo.map((b) => b.close),
      20,
    )[last]!.minus(atr(upTo, 14)[last]!.times('0.25'));
    expect(level.gt(100.25)).toBe(true); // raised above the frozen stop, never lowered
    expect(new Decimal(t.exits[1]!.price).toString()).toBe(level.times('0.9995').toString());
    const rec = r.bracket!.reconciliation;
    expect(new Decimal(rec.netPnl).minus(rec.finalEquityLessInitial).abs().lt('1e-8')).toBe(true);
  });

  it('runs the same from the package’s JSON, as the Studio receives it, and byte for byte twice', async () => {
    const def = definition(bracketProfile('scale_out_trail', 'S4'));
    const bars = hourly('2023-12-01', TO, path());
    const direct = await runWorkPackage(pkg(def), { bars: source(bars) });
    const viaJson = await runWorkPackage(decodeWorkPackage(encodeWorkPackage(pkg(def))), {
      bars: source(bars),
    });
    expect(JSON.stringify(viaJson)).toBe(JSON.stringify(direct));
  });

  it('loads warm-up bars for ATR14 and the EMA before the first day', async () => {
    const src = source(hourly('2023-12-01', TO, path()));
    await runWorkPackage(pkg(definition(bracketProfile('scale_out_trail'))), { bars: src });
    const exec = src.asked.find((q) => q.interval === '1h');
    expect(exec && exec.from < '2024-01-10').toBe(true); // 200 bars ≈ 31 sessions back
  });

  it('pins the costs: the run’s own commission and slippage settings are not used', () => {
    const def = definition(bracketProfile('frozen_stop', 'S4'));
    const p = pkg(def);
    const inputs = { ...p.inputs, slippageBps: '50', commissionPerShare: '1' };
    const r = simulate({
      definition: def,
      instruments: INSTRUMENTS,
      inputs,
      data: {
        series: new Map([
          [p.plans[0]!.spec ? seriesKeyOf(p) : '', hourly('2023-12-01', TO, path())],
        ]),
        dataVersions: [],
        warnings: [],
      },
    });
    expect(r.bracket!.costs).toEqual({
      commissionPerShare: '0.0035',
      commissionMin: '0',
      slippageBps: '5',
    });
    expect(
      r.fills.every((f) => f.commission === new Decimal(f.quantity).times('0.0035').toString()),
    ).toBe(true);
  });
});

function seriesKeyOf(p: BacktestWorkPackage): string {
  const s = p.plans.find((x) => x.spec.interval === '1h')!.spec;
  return `${s.instrumentId}|${s.interval}|${s.adjustment}|${s.session}`;
}
