import { z } from 'zod';
import file from './tolerances.json' with { type: 'json' };

/**
 * Comparisons pass on a tolerance, not on an exact match (N884, ADR 0225; the owner's decision of
 * 2026-12-26, comparison_tolerance_spec_v1). Every number lives in `tolerances.json` beside this
 * file, so a tolerance is changed in one place: the market store's commands and the app read it
 * here, Pattern Lab's Python reads the same file (`apps/ml-trainer/lab/tolerances.py`).
 *
 * Within tolerance a gate passes and work goes on (one line in the log). Outside it, it stops as
 * before. What stays exact is listed in `exact` (spec section 4).
 */
export const Tolerances = z.object({
  spec: z.string(),
  t1: z.object({
    about: z.string(),
    priceAbs: z.number().min(0),
    priceRel: z.number().min(0),
    volumeRel: z.number().min(0),
    oneSideDaysPerYear: z.number().int().min(0),
    barsSameShare: z.number().min(0).max(1),
    barsOffPerStock: z.number().int().min(0),
    membershipDaysPerYear: z.number().int().min(0),
  }),
  t2: z.object({
    about: z.string(),
    equityRel: z.number().min(0),
    drawdownPoints: z.number().min(0),
    tradesOffShare: z.number().min(0).max(1),
    tradesOffAlways: z.number().int().min(0),
  }),
  t3: z.object({
    about: z.string(),
    probabilityPoints: z.number().min(0),
    probabilitySide: z.number(),
    discoverySameShare: z.number().min(0).max(1),
    discoverySharedTrades: z.number().min(0).max(1),
    /** A discovery run across a change of bars (N896): shares of feature values and labels the same. */
    discoveryChangedFeatureShare: z.number().min(0).max(1),
    discoveryChangedLabelShare: z.number().min(0).max(1),
    featureRel: z.number().min(0),
    featureAbs: z.number().min(0),
    scoreAbs: z.number().min(0),
  }),
  drift: z.object({ about: z.string(), nights: z.number().int().min(1), multiple: z.number() }),
  exact: z.array(z.string()),
});
export type Tolerances = z.infer<typeof Tolerances>;

export const TOLERANCES: Tolerances = Tolerances.parse(file);

const pct = (x: number) => `${+(x * 100).toPrecision(6)}%`;

/** The tolerances a report used, in one line per class. */
export function tolerancesText(cls: 't1' | 't2' | 't3', t: Tolerances = TOLERANCES): string {
  if (cls === 't1')
    return (
      `T1: a price within the larger of $${t.t1.priceAbs} and ${pct(t.t1.priceRel)}, a volume within ` +
      `${pct(t.t1.volumeRel)}, at most ${t.t1.oneSideDaysPerYear} days a year held by one side only; ` +
      `passes with at least ${pct(t.t1.barsSameShare)} of bars the same and no stock with more than ` +
      `${t.t1.barsOffPerStock} that are not.`
    );
  if (cls === 't2')
    return (
      `T2: final equity within ${pct(t.t2.equityRel)}, maximum drawdown within ${t.t2.drawdownPoints} ` +
      `percentage point, at most ${pct(t.t2.tradesOffShare)} of trades differing (${t.t2.tradesOffAlways} always allowed).`
    );
  return (
    `T3: a probability within ${t.t3.probabilityPoints} points and on the same side of ${t.t3.probabilitySide}%, ` +
    `a discovery run with at least ${pct(t.t3.discoverySameShare)} of trials and labels equal ` +
    `(across a change of bars: ${pct(t.t3.discoveryChangedFeatureShare)} of feature values and ${pct(t.t3.discoveryChangedLabelShare)} of labels, and the same rules), a feature within ` +
    `${pct(t.t3.featureRel)} or ${t.t3.featureAbs} near zero, a model score within ${t.t3.scoreAbs}.`
  );
}

// ---------- T1: prices and volumes ----------

/** Two prices the same within T1: the larger of $0.01 and 0.1% of the larger price. */
export function samePrice(a: number, b: number, t: Tolerances = TOLERANCES): boolean {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const allowed = Math.max(t.t1.priceAbs, t.t1.priceRel * Math.max(Math.abs(a), Math.abs(b)));
  return Math.abs(a - b) <= allowed + 1e-12;
}

/** Two volumes the same within T1 (1% of the larger). */
export function sameVolume(a: number, b: number, t: Tolerances = TOLERANCES): boolean {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= t.t1.volumeRel * Math.max(Math.abs(a), Math.abs(b)) + 1e-9;
}

/**
 * Whether a stock's days held by one side only stay within T1: at most `oneSideDaysPerYear` in any
 * calendar year. `days` are YYYY-MM-DD (or ISO times) of the bars only one side has.
 */
export function oneSideWithin(
  days: readonly string[],
  t: Tolerances = TOLERANCES,
  perYear = t.t1.oneSideDaysPerYear,
): boolean {
  const byYear = new Map<string, Set<string>>();
  for (const d of days) {
    const set = byYear.get(d.slice(0, 4)) ?? new Set();
    byYear.set(d.slice(0, 4), set.add(d.slice(0, 10)));
  }
  return [...byYear.values()].every((s) => s.size <= perYear);
}

/** What T1's check of a whole comparison found. */
export interface PriceGate {
  passed: boolean;
  /** Bars compared, and those not the same within T1. */
  bars: number;
  off: number;
  /** Share of bars the same within T1. */
  sameShare: number;
  /** Stocks with more than `barsOffPerStock` bars that are not the same, most first. */
  stocksOver: { symbol: string; bars: number }[];
  /** One line for the log: the tolerances, counts and the worst stock. */
  line: string;
}

/**
 * T1's pass rule over a whole comparison: at least 99.99% of the bars compared the same, and no
 * stock with more than 5 that are not (the second line catches a fault like LLL's: 2,354 bars of
 * one stock at 1/15 of the price were 0.03% of all bars).
 */
export function priceGate(
  bars: number,
  offByStock: ReadonlyMap<string, number>,
  t: Tolerances = TOLERANCES,
): PriceGate {
  const off = [...offByStock.values()].reduce((a, b) => a + b, 0);
  const sameShare = bars > 0 ? (bars - off) / bars : 1;
  const stocksOver = [...offByStock]
    .filter(([, n]) => n > t.t1.barsOffPerStock)
    .map(([symbol, n]) => ({ symbol, bars: n }))
    .sort((a, b) => b.bars - a.bars || (a.symbol < b.symbol ? -1 : 1));
  const passed = sameShare >= t.t1.barsSameShare && stocksOver.length === 0;
  const worst = [...offByStock].sort((a, b) => b[1] - a[1])[0];
  const line =
    `${passed ? 'PASSES' : 'STOPS'} on T1: ${off} of ${bars} bars not the same within tolerance ` +
    `(${pct(sameShare)} the same, at least ${pct(t.t1.barsSameShare)} asked)` +
    (stocksOver.length
      ? `; over ${t.t1.barsOffPerStock} bars in ${stocksOver
          .slice(0, 10)
          .map((s) => `${s.symbol} (${s.bars})`)
          .join(', ')}${stocksOver.length > 10 ? ` and ${stocksOver.length - 10} more` : ''}`
      : worst
        ? `; most in one stock: ${worst[0]} (${worst[1]})`
        : '') +
    '.';
  return { passed, bars, off, sameShare, stocksOver, line };
}

// ---------- T2: a back test run two ways ----------

/** One trade as the pair is compared on: stock, entry day, exit day, shares, fill prices. */
export interface PairTrade {
  symbol: string;
  entryDay: string | null;
  exitDay: string | null;
  shares: number;
  entryPrice?: number | null;
  exitPrice?: number | null;
}

export interface PairSide {
  id?: string;
  finalEquity: number;
  /** Maximum drawdown in percent (12.5 = 12.5%), as a positive or negative number. */
  maxDrawdownPct: number;
  trades: readonly PairTrade[];
}

export interface PairResult {
  passed: boolean;
  exact: boolean;
  equity: { a: number; b: number; rel: number; passed: boolean };
  drawdown: { a: number; b: number; points: number; passed: boolean };
  trades: { a: number; b: number; differing: number; allowed: number; passed: boolean };
  line: string;
}

const tradeKey = (x: PairTrade) => `${x.symbol}|${x.entryDay ?? ''}|${x.exitDay ?? ''}|${x.shares}`;

/**
 * T2: final equity within 1%, maximum drawdown within 1 percentage point, and at most 2% of the
 * trades differing (one always allowed). A trade differs when its stock, entry day, exit day or
 * shares differ; fill prices within T1 count as the same.
 */
export function compareBacktestPair(
  a: PairSide,
  b: PairSide,
  t: Tolerances = TOLERANCES,
): PairResult {
  const rel =
    a.finalEquity === b.finalEquity
      ? 0
      : Math.abs(a.finalEquity - b.finalEquity) /
        Math.max(Math.abs(a.finalEquity), Math.abs(b.finalEquity));
  const points = Math.abs(Math.abs(a.maxDrawdownPct) - Math.abs(b.maxDrawdownPct));
  // Pair trades by key; a pair whose fill prices differ beyond T1 also differs.
  const pool = new Map<string, PairTrade[]>();
  for (const x of b.trades) pool.set(tradeKey(x), [...(pool.get(tradeKey(x)) ?? []), x]);
  let matched = 0;
  let exactTrades = true;
  for (const x of a.trades) {
    const list = pool.get(tradeKey(x));
    const k = list?.findIndex(
      (y) =>
        (x.entryPrice == null ||
          y.entryPrice == null ||
          samePrice(x.entryPrice, y.entryPrice, t)) &&
        (x.exitPrice == null || y.exitPrice == null || samePrice(x.exitPrice, y.exitPrice, t)),
    );
    if (list && k !== undefined && k >= 0) {
      const [y] = list.splice(k, 1);
      if (y && (y.entryPrice !== x.entryPrice || y.exitPrice !== x.exitPrice)) exactTrades = false;
      matched += 1;
    }
  }
  const most = Math.max(a.trades.length, b.trades.length);
  // A trade changed shows on both sides: it counts once (the larger side's unmatched trades).
  const differing = Math.max(a.trades.length - matched, b.trades.length - matched);
  const allowed = Math.max(t.t2.tradesOffAlways, Math.floor(t.t2.tradesOffShare * most + 1e-9));
  const r = {
    equity: { a: a.finalEquity, b: b.finalEquity, rel, passed: rel <= t.t2.equityRel + 1e-12 },
    drawdown: {
      a: a.maxDrawdownPct,
      b: b.maxDrawdownPct,
      points,
      passed: points <= t.t2.drawdownPoints + 1e-12,
    },
    trades: {
      a: a.trades.length,
      b: b.trades.length,
      differing,
      allowed,
      passed: differing <= allowed,
    },
  };
  const passed = r.equity.passed && r.drawdown.passed && r.trades.passed;
  const exact = rel === 0 && points === 0 && differing === 0 && exactTrades;
  const line =
    `${passed ? 'PASSES' : 'STOPS'} on T2${a.id && b.id ? ` (${a.id} against ${b.id})` : ''}: ` +
    `final equity ${a.finalEquity} and ${b.finalEquity} (${pct(rel)} apart), maximum drawdown ` +
    `${a.maxDrawdownPct}% and ${b.maxDrawdownPct}% (${+points.toFixed(4)} points), ` +
    `${differing} of ${most} trades differ (${allowed} allowed); exact: ${exact ? 'yes' : 'no'}.`;
  return { passed, exact, ...r, line };
}

// ---------- T3: model, discovery and outlook reruns ----------

/** Two probabilities (0 to 1) within 0.5 points and on the same side of 50%. */
export function sameProbability(a: number, b: number, t: Tolerances = TOLERANCES): boolean {
  if (a === b) return true;
  const side = t.t3.probabilitySide / 100;
  const sameSide = (a > side && b > side) || (a < side && b < side) || (a === side && b === side);
  return sameSide && Math.abs(a - b) * 100 <= t.t3.probabilityPoints + 1e-9;
}

/** Two feature values within 0.1%, or within 0.000001 near zero. */
export function sameFeature(a: number, b: number, t: Tolerances = TOLERANCES): boolean {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return true;
  const d = Math.abs(a - b);
  return d <= t.t3.featureAbs || d <= t.t3.featureRel * Math.max(Math.abs(a), Math.abs(b));
}

/** Two model scores (AUC, accuracy) within 0.005. */
export function sameScore(a: number, b: number, t: Tolerances = TOLERANCES): boolean {
  return Math.abs(a - b) <= t.t3.scoreAbs + 1e-12;
}

/** Whether a count within tolerance tonight is drift: above `multiple` × the average of the nights before. */
export function driftNote(
  tonight: number,
  before: readonly number[],
  t: Tolerances = TOLERANCES,
): string | null {
  const last = before.slice(-t.drift.nights);
  if (!last.length) return null;
  const average = last.reduce((a, b) => a + b, 0) / last.length;
  if (tonight <= t.drift.multiple * average || tonight === 0) return null;
  return (
    `Drift: ${tonight} bars within tolerance tonight, more than ${t.drift.multiple} times the ` +
    `average of the ${last.length} nights before (${+average.toFixed(1)}). A note, not a stop.`
  );
}

/** A back test as the app's `get_backtest` gives it (all cycles), as one side of a T2 pair. */
export interface BacktestRecord {
  id?: string;
  metrics?: { finalEquity?: string | number; maxDrawdownPct?: string | number } | null;
  cycles?: {
    items?: readonly {
      status?: string;
      entryTime?: string | null;
      exitTime?: string | null;
      legs?: readonly {
        symbol?: string;
        quantity?: string | number;
        entryPrice?: string | number | null;
        exitPrice?: string | number | null;
      }[];
    }[];
  } | null;
}

const numOrNull = (x: string | number | null | undefined) =>
  x === null || x === undefined || x === '' ? null : Number(x);

/** One side of a T2 pair from a back test record: a trade per leg of each filled cycle. */
export function pairSideFrom(run: BacktestRecord): PairSide {
  const trades: PairTrade[] = [];
  for (const c of run.cycles?.items ?? [])
    for (const l of c.legs ?? [])
      trades.push({
        symbol: l.symbol ?? '',
        entryDay: c.entryTime?.slice(0, 10) ?? null,
        exitDay: c.exitTime?.slice(0, 10) ?? null,
        shares: Number(l.quantity ?? 0),
        entryPrice: numOrNull(l.entryPrice),
        exitPrice: numOrNull(l.exitPrice),
      });
  return {
    ...(run.id ? { id: run.id } : {}),
    finalEquity: Number(run.metrics?.finalEquity ?? NaN),
    maxDrawdownPct: Number(run.metrics?.maxDrawdownPct ?? NaN),
    trades,
  };
}
