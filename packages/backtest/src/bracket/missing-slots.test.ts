import {
  bracketProfile,
  CONTEXT_INSTRUMENT_ID,
  regularSession,
  tradingDays,
  type Bar,
  type BarRequest,
  type BracketExecution,
  type Comparison,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { planSeries, type BarSource } from '../data';
import { DEFAULT_BACKTEST_INPUTS, type BacktestInputs } from '../inputs';
import { A, B, close, compare, constant, INSTRUMENTS, leg, strategy } from '../test-utils';
import { runWorkPackage, WORK_PACKAGE_VERSION, type BacktestWorkPackage } from '../work-package';
import { runBracket } from './run';
import { BRACKET_ASSUMPTIONS } from './backtest';

/**
 * N1005 (ADR 0266), PR 982 review (Yong, 2 Jan 2027, item 2): the execution clock is the exchange
 * calendar's hourly slots, not the bars that exist. Before the fix the clock was the union of
 * the stocks' bar times, so a slot every stock was missing vanished and an entry worked on the
 * bar after it, breaking next-bar-only (H1). Every case here runs through `runWorkPackage`.
 *
 * The fixture: DEMO-A trades flat (open 100, high 100.5, low 99.5, close 100: Wilder ATR14 = 1)
 * except the confirmation bar, which closes at 100.25 and is the only bar inside Enter when
 * (100.2 < hourly close < 100.3). S = 99.5 − 0.25 = 99.25, U = 107.88, 57 shares. Every bar after
 * the confirmation opens at 100, below U, so a working entry fills at the first bar it sees.
 */

const FROM = '2024-02-01';
const TO = '2024-03-08';
const HALF = 30 * 60_000;
const HOUR = 60 * 60_000;
const ms = (iso: string) => Date.parse(iso);

type Ohlcv = [number, number, number, number, number?];

/** Clock-hour bars of every session, priced by the bar's end. */
function hourly(price: (end: number) => Ohlcv, from = '2023-12-01', to = TO): Bar[] {
  const out: Bar[] = [];
  for (const day of tradingDays(from, to)) {
    const s = regularSession(day);
    if (!s) continue;
    const open = ms(s.open);
    const closeAt = ms(s.close);
    const ends = [open + HALF];
    for (let t = open + HALF + HOUR; t <= closeAt; t += HOUR) ends.push(t);
    let start = open;
    for (const end of ends) {
      const [o, h, l, c, v = 1_000_000] = price(end);
      out.push({
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        open: new Decimal(o),
        high: new Decimal(h),
        low: new Decimal(l),
        close: new Decimal(c),
        volume: new Decimal(v),
      });
      start = end;
    }
  }
  return out;
}

const FLAT: Ohlcv = [100, 100.5, 99.5, 100];
/** Flat, with the confirmation bar ending at `signalEnd`, and any bar overridden. */
const path =
  (signalEnd: number, over: Record<number, Ohlcv> = {}) =>
  (end: number): Ohlcv =>
    over[end] ?? (end === signalEnd ? [100, 100.5, 99.5, 100.25] : FLAT);

const without = (bars: Bar[], ...starts: string[]) =>
  bars.filter((b) => !starts.some((s) => ms(b.start) === ms(s)));
const withoutDay = (bars: Bar[], day: string) => bars.filter((b) => !b.start.startsWith(day));

function source(bySymbol: Map<string, Bar[]>): BarSource {
  return {
    async getBars(req: BarRequest) {
      const bars = bySymbol.get(req.instrumentId) ?? [];
      return {
        bars: bars.filter(
          (b) => b.start.slice(0, 10) >= req.from && b.start.slice(0, 10) <= req.to,
        ),
        dataVersion: 'synthetic-hourly@missing-slots',
        warnings: [],
      };
    },
  };
}

const band = (left: Comparison['left']): Comparison[] => [
  { ...compare(left, 'gt', constant('100.2')), id: 'lo' },
  { ...compare(left, 'lt', constant('100.3')), id: 'hi' },
];

function single(b: BracketExecution): StrategyDefinition {
  const def = strategy(
    compare({ ...close(A), interval: '1h' }, 'gt', constant('100.2')),
    [leg('buy')],
    compare(close(A), 'lt', constant('0')),
    [leg('sell', { side: 'sell' })],
  );
  def.entry.condition.children = band({ ...close(A), interval: '1h' });
  def.exit.condition.children = [];
  def.entry.schedule = { which: 'every', bar: '1h', days: 'daily' };
  return { ...def, bracket: b };
}

/** The same rules over a list of A and B, Enter when reading each candidate's own close. */
function group(b: BracketExecution): StrategyDefinition {
  const def = single(b);
  def.trade = { kind: 'group', universe: { type: 'list', instrumentIds: [A, B] } };
  def.entry.condition.children = band({
    ...close(A),
    instrumentId: CONTEXT_INSTRUMENT_ID,
    interval: '1h',
  });
  def.entry.orders = [leg('buy-each', { instrumentId: CONTEXT_INSTRUMENT_ID })];
  return def;
}

function pkg(def: StrategyDefinition, members: string[]): BacktestWorkPackage {
  const inputs: BacktestInputs = { ...DEFAULT_BACKTEST_INPUTS, interval: '1h', from: FROM, to: TO };
  return {
    version: WORK_PACKAGE_VERSION,
    runId: '00000000-0000-4000-8000-0000000000b2',
    inputs,
    definition: def,
    instruments: new Map(INSTRUMENTS),
    members,
    plans: planSeries(def, inputs, members),
    universeWarnings: [],
    readWarnings: [],
  };
}

async function run(def: StrategyDefinition, bars: Map<string, Bar[]>, members: string[] = []) {
  const out = await runWorkPackage(pkg(def, members), { bars: source(bars) });
  if (out.status !== 'done') throw new Error(out.status);
  return out.result;
}
const runA = (bars: Bar[], b = bracketProfile('frozen_stop')) =>
  run(single(b), new Map([[A, bars]]));

const MON_10 = ms('2024-02-05T15:00:00Z'); // the 9:30–10:00 bar of Mon 5 Feb closes at 10:00 NY

describe('the execution clock is the calendar, not the bars (PR 982 review, item 2)', () => {
  it('an entry whose next slot is missing expires as no_bar, releases its cash and never fills later', async () => {
    const bars = without(hourly(path(MON_10)), '2024-02-05T15:00:00Z'); // no 10:00–11:00 bar
    const r = await runA(bars);
    const b = r.bracket!;
    expect(b.signals).toMatchObject({ confirmed: 1, placed: 1 });
    expect(b.entries).toEqual({ no_bar: 1 });
    expect(b.trades).toEqual([]);
    expect(r.fills).toEqual([]);
    // The 11:00–12:00 bar opens at 100, below U: it would have filled there before the fix.
    const at12 = r.equity.find((p) => p.time === '2024-02-05T17:00:00.000Z');
    expect(at12).toBeDefined();
    expect(r.metrics.finalEquity).toBe('100000');
  });

  it('gives the first stock the same lifecycle when an unrelated second stock has the bar', async () => {
    const aBars = without(hourly(path(MON_10)), '2024-02-05T15:00:00Z');
    const bBars = hourly(() => FLAT); // never inside Enter when
    const alone = runBracket(direct([['A', aBars]]));
    const paired = runBracket(
      direct([
        ['A', aBars],
        ['B', bBars],
      ]),
    );
    expect(paired.entries).toEqual(alone.entries);
    expect(paired.decisions).toEqual(alone.decisions);
    expect(alone.entries.map((e) => e.status)).toEqual(['no_bar']);
    // And through the pipeline, as a Selection group of A and B.
    const r = await run(
      group(bracketProfile('frozen_stop')),
      new Map([
        [A, aBars],
        [B, bBars],
      ]),
      [A, B],
    );
    expect(r.bracket!.entries).toEqual({ no_bar: 1 });
    expect(r.fills).toEqual([]);
  });

  it('a whole session missing for every stock: the entry from the close before it expires', async () => {
    const monClose = ms('2024-02-05T21:00:00Z'); // 15:00–16:00 bar, 16:00 NY
    const r = await runA(withoutDay(hourly(path(monClose)), '2024-02-06'));
    expect(r.bracket!.entries).toEqual({ no_bar: 1 });
    expect(r.fills).toEqual([]); // not at Wed 7 Feb 9:30
  });

  it('several missing slots in a row: one no_bar, nothing at the first bar after them', async () => {
    const bars = without(
      hourly(path(MON_10)),
      '2024-02-05T15:00:00Z',
      '2024-02-05T16:00:00Z',
      '2024-02-05T17:00:00Z',
    );
    const r = await runA(bars);
    expect(r.bracket!.entries).toEqual({ no_bar: 1 });
    expect(r.fills).toEqual([]); // not at 13:00
  });

  it('the last slot of a session missing: the entry from 15:00 does not fill at the next open', async () => {
    const at15 = ms('2024-02-05T20:00:00Z'); // 14:00–15:00 bar
    const r = await runA(without(hourly(path(at15)), '2024-02-05T20:00:00Z'));
    expect(r.bracket!.entries).toEqual({ no_bar: 1 });
    expect(r.fills).toEqual([]);
  });

  it('the bar before the session-20 exit missing: the exit still sells at the 15:00 open', async () => {
    // Filled at the 10:00 open of 5 Feb; session 20 is Mon 4 Mar (19 Feb is a holiday).
    const full = hourly(path(MON_10));
    const r = await runA(without(full, '2024-03-04T19:00:00Z')); // no 14:00–15:00 bar on 4 Mar
    const t = r.bracket!.trades[0]!;
    expect(t.exits.map((e) => [e.reason, e.shares, e.time])).toEqual([
      ['scheduled_exit', '57', '2024-03-04T20:00:00.000Z'],
    ]);
    const complete = (await runA(full)).bracket!.trades[0]!;
    expect(t.exits).toEqual(complete.exits);
  });

  it('the scheduled liquidation bar missing for every stock: it sells at the next bar that exists', async () => {
    const r = await runA(without(hourly(path(MON_10)), '2024-03-04T20:00:00Z'));
    const b = r.bracket!;
    expect(b.trades[0]!.exits.map((e) => [e.reason, e.shares, e.time])).toEqual([
      ['scheduled_exit', '57', '2024-03-05T14:30:00.000Z'],
    ]);
    expect(b.counts.scheduledDelayed).toBe(1);
  });

  it('reports the scheduled exit as it runs: at the open of the bar starting an hour before the close', async () => {
    const text = BRACKET_ASSUMPTIONS.join(' ');
    expect(text).toMatch(/sells at the open of the bar starting one hour before the close/);
    expect(text).not.toMatch(/sells at the open of the bar ending/);
    const r = await runA(hourly(path(MON_10)));
    expect(r.assumptions).toEqual(expect.arrayContaining(BRACKET_ASSUMPTIONS));
    expect(r.bracket!.trades[0]!.exits[0]!.time).toBe('2024-03-04T20:00:00.000Z'); // 15:00 NY
  });

  it('a triggered stop that fills in part keeps selling through missing slots, at the next bar', async () => {
    // Wed 7 Feb 10:00–11:00 trades through S = 99.25 on thin volume: 10% of 200 = 20 shares.
    const trigger = ms('2024-02-07T16:00:00Z');
    const bars = without(
      hourly(path(MON_10, { [trigger]: [100, 100, 99, 99.1, 200] })),
      '2024-02-07T16:00:00Z',
      '2024-02-07T17:00:00Z',
    );
    const r = await runA(bars);
    const exits = r.bracket!.trades[0]!.exits;
    expect(exits.map((e) => [e.reason, e.shares, e.time])).toEqual([
      ['protective_stop', '20', '2024-02-07T15:00:00.000Z'],
      ['protective_stop', '37', '2024-02-07T18:00:00.000Z'], // 13:00, no price made up before it
    ]);
    expect(r.bracket!.counts.volumeCapCarry).toBe(1);
  });
});

describe('the calendar clock keeps the session shape', () => {
  const equityTimes = (bars: Bar[], days: string[]) =>
    runBracket({ ...direct([['A', bars]]), days }).equity.map((p) => p.time);

  it('has the 9:30–10:00 bar, early closes, no holidays, and follows daylight saving', () => {
    const bars = hourly(() => FLAT, '2024-11-26', '2024-12-02');
    const times = equityTimes(bars, tradingDays('2024-11-26', '2024-12-02'));
    expect(times.filter((t) => t.startsWith('2024-11-28'))).toEqual([]); // Thanksgiving
    expect(times.filter((t) => t.startsWith('2024-11-29'))).toEqual([
      '2024-11-29T15:00:00.000Z',
      '2024-11-29T16:00:00.000Z',
      '2024-11-29T17:00:00.000Z',
      '2024-11-29T18:00:00.000Z', // 13:00 close
    ]);
    const dst = equityTimes(
      hourly(() => FLAT, '2024-03-08', '2024-03-11'),
      ['2024-03-08', '2024-03-11'],
    );
    expect(dst[0]).toBe('2024-03-08T15:00:00.000Z'); // 10:00 EST
    expect(dst.find((t) => t.startsWith('2024-03-11'))).toBe('2024-03-11T14:00:00.000Z'); // EDT
  });

  it('an entry from the last close of a Friday works on Monday’s 9:30 bar, across a DST change', () => {
    const bars = hourly(path(ms('2024-03-08T21:00:00Z')), '2024-02-01', '2024-03-15');
    const r = runBracket({
      ...direct([['A', bars]]),
      signals: (t) =>
        t === ms('2024-03-08T21:00:00Z')
          ? [{ instrumentId: 'A', stop: new Decimal(99.25), rank: 0 }]
          : [],
    });
    expect(r.fills[0]?.time).toBe('2024-03-11T13:30:00.000Z');
  });

  it('does not trade a bar outside the calendar slots, and counts it', () => {
    const bars = hourly(() => FLAT, '2024-03-04', '2024-03-05');
    const after = {
      ...bars[0]!,
      start: '2024-03-04T22:00:00.000Z',
      end: '2024-03-04T23:00:00.000Z',
    };
    const r = runBracket(direct([['A', [...bars, after]]]));
    expect(r.offCalendarBars).toBe(1);
    expect(r.equity.some((p) => p.time === '2024-03-04T23:00:00.000Z')).toBe(false);
  });
});

describe('incomplete bars in signals and the trail (PR 982 review, item 4)', () => {
  it('an incomplete confirmation bar gives no entry, and says so', async () => {
    const bars = hourly(path(MON_10)).map((b) =>
      ms(b.end) === MON_10 ? { ...b, partsMissing: 1 } : b,
    );
    const r = await runA(bars);
    // Since 3b-1 the rules never see an incomplete hourly bar either: its close can't confirm.
    expect(r.bracket!.signals).toMatchObject({ confirmed: 0, placed: 0 });
    expect(r.bracket!.indicatorLeftOut).toEqual({ incomplete: 1, offCalendar: 0 });
    expect(r.fills).toEqual([]);
  });

  it('an incomplete bar never raises the trailing stop; the protective stop still works on it', () => {
    // S = 102, U = 110.86; fills at 103 (R₀ = 1), +2R = 105 fills at the next open (105.5); then a
    // trailing level of 104.9 would be hit by every later low (104.8).
    const signal = ms('2024-02-05T15:00:00Z');
    const price = (end: number): Ohlcv =>
      end < signal
        ? FLAT
        : end === signal
          ? [100, 100.5, 99.5, 100.25]
          : end === signal + HOUR
            ? [103, 103.5, 102.5, 103]
            : [105.5, 106, 104.8, 105.5];
    const base = hourly(price, '2023-12-01', '2024-02-09');
    const go = (bars: Bar[]) =>
      runBracket({
        ...direct([['A', bars]]),
        bracket: bracketProfile('scale_out_trail'),
        signals: (t) =>
          t === signal ? [{ instrumentId: 'A', stop: new Decimal(102), rank: 0 }] : [],
        trailLevel: () => new Decimal(104.9),
      });
    const complete = go(base);
    expect(complete.trades[0]!.exits.map((e) => e.reason)).toEqual([
      'profit_take',
      'trailing_stop',
    ]);
    // The same bars, every one after the entry bar incomplete: the trail never rises.
    const r = go(base.map((b) => (ms(b.start) > signal ? { ...b, partsMissing: 1 } : b)));
    expect(r.trailIncompleteSkipped).toBeGreaterThan(0);
    expect(r.trades[0]!.exits.map((e) => e.reason)).toEqual(['profit_take']);
    // The protective stop still works on an incomplete bar.
    const crash = go(
      base.map((b) =>
        ms(b.start) === signal + 3 * HOUR
          ? { ...b, low: new Decimal(101), partsMissing: 1 }
          : ms(b.start) > signal
            ? { ...b, partsMissing: 1 }
            : b,
      ),
    );
    expect(crash.trades[0]!.exits.map((e) => e.reason)).toEqual(['profit_take', 'protective_stop']);
  });
});

describe('no off-calendar or incomplete observation reaches the rules or the features (3b-1)', () => {
  const wild = (b: Bar, over: Partial<Bar>): Bar => ({
    ...b,
    open: new Decimal(100.25),
    high: new Decimal(1_000_000),
    low: new Decimal('0.0001'),
    close: new Decimal(100.25), // inside Enter when
    volume: new Decimal(1e12),
    ...over,
  });

  it('an extreme off-calendar bar inside Enter when gives no signal and changes nothing', async () => {
    const clean = hourly(() => FLAT);
    const base = clean.find((b) => b.start === '2024-02-05T16:00:00.000Z')!;
    const off = wild(base, { start: '2024-02-05T22:00:00.000Z', end: '2024-02-05T23:00:00.000Z' });
    const dirty = [...clean, off].sort((x, y) => ms(x.start) - ms(y.start));
    const a = await runA(dirty);
    const z = await runA(clean);
    expect(a.bracket!.signals.confirmed).toBe(0);
    expect(a.bracket!.indicatorLeftOut).toEqual({ incomplete: 0, offCalendar: 1 });
    expect(a.fills).toEqual(z.fills);
    expect(a.equity).toEqual(z.equity);
    expect(a.metrics).toEqual(z.metrics);
  });

  it('an extreme incomplete bar in the history leaves the trade as if that slot were missing', async () => {
    const clean = hourly(path(MON_10));
    const dirty = clean.map((b) =>
      b.start === '2024-01-25T16:00:00.000Z' ? wild(b, { partsMissing: 1 }) : b,
    );
    const a = await runA(dirty);
    const z = await runA(clean.filter((b) => b.start !== '2024-01-25T16:00:00.000Z'));
    expect(a.bracket!.trades).toEqual(z.bracket!.trades);
    expect(a.bracket!.trades[0]).toMatchObject({ stop: '99.25', filled: '57' });
    expect(a.bracket!.indicatorLeftOut).toEqual({ incomplete: 1, offCalendar: 0 });
  });

  it('a missing slot in the ATR window skips the entry, with its reason (provisional 0 defects)', async () => {
    const r = await runA(without(hourly(path(MON_10)), '2024-02-02T16:00:00Z')); // Friday 11:00
    expect(r.bracket!.signals).toMatchObject({ confirmed: 1, atrWindow: 1, placed: 0 });
    expect(JSON.stringify(r.warnings)).toMatch(/14-slot ATR window/);
  });
});

describe('Phase 1 data-quality diagnostics on bracket runs (PR 982 review, item 5)', () => {
  it('reports missing and incomplete hourly bars, and the trade held across them', async () => {
    const bars = without(hourly(path(MON_10)), '2024-02-07T16:00:00Z').map((b) =>
      ms(b.start) === ms('2024-02-08T17:00:00Z') ? { ...b, partsMissing: 1 } : b,
    );
    const r = await runA(bars);
    expect(r.bracket!.trades).toHaveLength(1);
    const q = r.dataQuality?.intraday?.find((x) => x.interval === '1h');
    expect(q).toBeDefined();
    expect(q!.counts).toMatchObject({ missing_bar: 1, incomplete: 1 });
    expect(q!.affectedTradeCount).toBe(1);
    expect(q!.affectedTrades[0]).toMatchObject({
      symbol: 'DEMO-A',
      issues: 2,
      kinds: expect.arrayContaining(['missing_bar', 'incomplete']),
    });
  });
});

function direct(bars: [string, Bar[]][]) {
  return {
    bracket: bracketProfile('frozen_stop'),
    initialCash: 100_000,
    maxVolumePct: 10,
    bars: new Map(bars),
    signals: (t: number) =>
      t === MON_10 ? [{ instrumentId: 'A', stop: new Decimal(99.25), rank: 0 }] : [],
  };
}
