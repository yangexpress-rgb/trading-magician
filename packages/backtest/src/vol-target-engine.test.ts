import {
  createVolTargetDefinition,
  isPeriodEnd,
  sampleStdDev,
  tradingDays,
  volTargetDecision,
  volTargetWeights,
  type Bar,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { seriesKey, type InstrumentRef, type LoadedData } from './data';
import { DEFAULT_BACKTEST_INPUTS, type BacktestInputs } from './inputs';
import { MarketView } from './market';
import {
  planVolTargetSeries,
  simulateVolTarget,
  VOL_TARGET_ENGINE_VERSION,
} from './vol-target-engine';

/**
 * The vol-target back test (N994): the brief's weight solution, the realized volatility read
 * at the close, the weekly cadence, the start from the close before the first day, and the
 * engine against an independent close-to-close reference on gapless synthetic prices.
 */

const QQQ = '00000000-0000-4000-8000-00000000b001';
const TQQQ = '00000000-0000-4000-8000-00000000b002';
const key = (instrumentId: string) =>
  seriesKey({ instrumentId, interval: '1d', adjustment: 'split_and_dividend', session: 'regular' });
const instruments = new Map<string, InstrumentRef>([
  [QQQ, { symbol: 'QQQ', assetClass: 'etf', lotSize: '1' }],
  [TQQQ, { symbol: 'TQQQ', assetClass: 'etf', lotSize: '1' }],
]);

/** A seeded walk whose volatility changes regime, so leverage crosses 1× both ways. */
function walk(dates: readonly string[]): { qqq: number[]; tqqq: number[] } {
  let seed = 7;
  const rand = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  const qqq = [100];
  const tqqq = [50];
  for (let i = 1; i < dates.length; i++) {
    const sigma = Math.floor(i / 60) % 2 === 0 ? 0.006 : 0.025;
    const r = (rand() - 0.5) * 2 * sigma * Math.sqrt(3) + 0.0004;
    qqq.push((qqq[i - 1] as number) * (1 + r));
    tqqq.push((tqqq[i - 1] as number) * (1 + 3 * r - 0.0001));
  }
  return { qqq, tqqq };
}

/** Gapless bars: each open is the previous close, so close-to-close and open fills agree. */
function bars(dates: readonly string[], closes: readonly number[]): Bar[] {
  return dates.map((d, i) => {
    const open = i === 0 ? (closes[0] as number) : (closes[i - 1] as number);
    const close = closes[i] as number;
    return {
      start: `${d}T14:30:00.000Z`,
      end: `${d}T21:00:00.000Z`,
      open: new Decimal(open),
      high: new Decimal(Math.max(open, close)),
      low: new Decimal(Math.min(open, close)),
      close: new Decimal(close),
      volume: new Decimal(1e12),
    };
  });
}

const dates = tradingDays('2021-06-01', '2022-12-30');
const px = walk(dates);
const loaded: LoadedData = {
  series: new Map([
    [key(QQQ), bars(dates, px.qqq)],
    [key(TQQQ), bars(dates, px.tqqq)],
  ]),
  dataVersions: ['test'],
  warnings: [],
};
const inputs = (extra: Partial<BacktestInputs> = {}): BacktestInputs => ({
  ...DEFAULT_BACKTEST_INPUTS,
  from: '2022-01-01',
  to: '2022-12-31',
  slippageBps: '0',
  initialCapital: '1000000000',
  ...extra,
});

/**
 * The offline method: weights set at decision closes, shares held between them, no costs; as in
 * the app, an instrument whose change is under 0.5% of equity is left as it is.
 */
function reference(cadence: 'weekly' | 'daily', from: string, to: string): number {
  const def = createVolTargetDefinition(QQQ, TQQQ, { cadence });
  const view = new MarketView(loaded.series);
  let book: { q: number; t: number; cash: number } | undefined;
  let held: ReturnType<typeof volTargetDecision> | undefined;
  let equity = 1;
  for (let i = 0; i < dates.length; i++) {
    const d = dates[i] as string;
    if (d > to) break;
    view.advance(Date.parse(`${d}T21:00:00.000Z`));
    const q = px.qqq[i] as number;
    const t = px.tqqq[i] as number;
    if (book) equity = book.cash + book.q * q + book.t * t;
    const dec = volTargetDecision(def, view, d);
    if (dec.decisionDay && dec.weights) held = dec;
    const next = dates[i + 1];
    const isStart = !book && next !== undefined && next >= from;
    if ((isStart || (book && dec.decisionDay)) && held?.weights) {
      const w = held.weights;
      const keep = (target: number, now: number, price: number) =>
        Math.abs(equity * target - now * price) < 0.005 * equity ? now : (equity * target) / price;
      const nq = keep(w.base.toNumber(), book?.q ?? 0, q);
      const nt = keep(w.leveraged.toNumber(), book?.t ?? 0, t);
      book = { q: nq, t: nt, cash: equity - nq * q - nt * t };
    }
  }
  return equity - 1;
}

describe('vol-target weights (brief, "Blend")', () => {
  it('holds L in the 1× and the rest cash up to 1×, then blends toward the 3×', () => {
    const w = (l: string, cap = '3') => volTargetWeights(new Decimal(l), new Decimal(cap));
    expect(w('0.6')).toMatchObject({ base: new Decimal('0.6'), leveraged: new Decimal(0) });
    expect(w('0.6').cash.toString()).toBe('0.4');
    const b = w('1.6');
    expect(b.base.toString()).toBe('0.7');
    expect(b.leveraged.toString()).toBe('0.3');
    expect(b.base.plus(b.leveraged.times(3)).toString()).toBe('1.6');
    expect(w('5').leverage.toString()).toBe('3');
    expect(w('5').leveraged.toString()).toBe('1');
    expect(w('2.5', '2').leverage.toString()).toBe('2');
    expect(w('-1').leverage.toString()).toBe('0');
    expect(w('1.5', '1').leveraged.toString()).toBe('0');
  });
});

describe('vol-target decision', () => {
  it('reads the sample standard deviation of the last 21 daily returns × √252 at the close', () => {
    const def = createVolTargetDefinition(QQQ, TQQQ);
    const view = new MarketView(loaded.series);
    const i = 300;
    view.advance(Date.parse(`${dates[i]}T21:00:00.000Z`));
    const rets: Decimal[] = [];
    for (let k = i - 20; k <= i; k++)
      rets.push(new Decimal(px.qqq[k] as number).div(px.qqq[k - 1] as number).minus(1));
    const want = (sampleStdDev(rets) as Decimal).times(Math.sqrt(252));
    const d = volTargetDecision(def, view, dates[i] as string);
    expect(d.vol?.toNumber()).toBeCloseTo(want.toNumber(), 10);
    expect(d.weights?.leverage.toNumber()).toBeCloseTo(Math.min(3, 0.25 / want.toNumber()), 10);
  });
});

describe('vol-target engine', () => {
  const def = createVolTargetDefinition(QQQ, TQQQ);

  it('loads bars early enough for the decision close before the first day', () => {
    const plans = planVolTargetSeries(def, inputs());
    const qqq = plans.find((p) => p.spec.instrumentId === QQQ);
    expect(qqq && qqq.from <= '2021-11-20').toBe(true);
    expect(plans.every((p) => p.from <= '2021-12-10')).toBe(true);
  });

  it('decides weekly on the last trading day of each week and starts from the close before', () => {
    const r = simulateVolTarget({ definition: def, instruments, inputs: inputs(), data: loaded });
    expect(r.engineVersion).toBe(VOL_TARGET_ENGINE_VERSION);
    const recs = r.volTarget?.rebalances ?? [];
    expect(recs[0]?.kind).toBe('start');
    expect(recs[0]?.on).toBe('2021-12-31');
    for (const rec of recs.slice(1)) expect(isPeriodEnd('weekly', rec.on)).toBe(true);
    // The first fills are at the first day's open.
    expect(r.fills[0]?.time.slice(0, 10)).toBe('2022-01-03');
    expect(r.volTarget?.averageLeverage).not.toBeNull();
  });

  it('matches the close-to-close reference on gapless prices, weekly and daily', () => {
    for (const cadence of ['weekly', 'daily'] as const) {
      const d = createVolTargetDefinition(QQQ, TQQQ, { cadence });
      const r = simulateVolTarget({ definition: d, instruments, inputs: inputs(), data: loaded });
      const got = Number(r.metrics.netReturnPct) / 100;
      const want = reference(cadence, '2022-01-01', '2022-12-31');
      expect(Math.abs(got - want)).toBeLessThan(0.00002);
    }
  });

  it('charges the run slippage on the traded value only', () => {
    const free = simulateVolTarget({
      definition: def,
      instruments,
      inputs: inputs(),
      data: loaded,
    });
    const paid = simulateVolTarget({
      definition: def,
      instruments,
      inputs: inputs({ slippageBps: '5' }),
      data: loaded,
    });
    expect(Number(paid.metrics.netReturnPct)).toBeLessThan(Number(free.metrics.netReturnPct));
  });

  it('skips a decision inside the band', () => {
    const banded = createVolTargetDefinition(QQQ, TQQQ, { bandPct: '20' });
    const r = simulateVolTarget({
      definition: banded,
      instruments,
      inputs: inputs(),
      data: loaded,
    });
    expect(r.volTarget?.rebalances.some((x) => x.outcome === 'within_band')).toBe(true);
  });
});
