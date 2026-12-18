import { z } from 'zod';
import { twoDecimals, pctNumber } from '../decimals';
import { tradingDaysBetween } from '../market/calendar';

/**
 * Pattern Lab's daily summary (UI spec v1 §2, §3, §8; N791, ADR 0213): what the ML host
 * derived from its store for the latest completed session — the market regime numbers with
 * their last 60 sessions, and each strategy rule's signals and near misses. Only these small
 * derived numbers leave the Mac (ADR 0210): no prices. The host sends it beside its status
 * push; the app checks it on its own, so a fault here never hides the host's status.
 */

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const num = z.number().finite().nullable();

/** At most this many sessions in the regime series (spec §2: 60-day sparklines). */
export const ML_SUMMARY_SERIES_DAYS = 60;
/** Rows per rule: up to 10 signals and 5 near misses (spec §3), with room to spare. */
export const ML_SUMMARY_ROWS = 20;

export const ML_SUMMARY_RULES = ['cap_strict', 'cap_ndx', 'pullback_v3b'] as const;
export type MlSummaryRuleId = (typeof ML_SUMMARY_RULES)[number];

const series = z.array(num).max(ML_SUMMARY_SERIES_DAYS);

export const MlSummaryRegime = z.object({
  /** The sessions the series cover, oldest first; the last is the summary's day. */
  days: z.array(day).max(ML_SUMMARY_SERIES_DAYS),
  /** SPY close ÷ its 200-day average − 1. */
  spyVsSma200: series,
  /** SPY's return over the 20 sessions before the day (the day itself skipped). */
  spyRet20: series,
  /** SPY's return on the day. */
  spyRet1: series,
  /** VIX close. */
  vix: series,
  /** VIX ÷ its 20-day average. */
  vixVsMa20: series,
  /** Share of S&P 500 members above their 200-day average, 0..1. */
  breadth200: series,
});
export type MlSummaryRegime = z.infer<typeof MlSummaryRegime>;

export const MlSummaryRow = z.object({
  symbol: z.string().max(12),
  sector: z.string().max(60).nullable(),
  /** Every condition met: a signal. Otherwise a near miss (one condition short). */
  signal: z.boolean(),
  /** Conditions met, out of `of` (S00402's top-20% filter counts as one). */
  met: z.number().int().min(0).max(10),
  of: z.number().int().min(1).max(10),
  /** The condition ids that failed (near misses: exactly one). */
  missed: z.array(z.string().max(40)).max(10),
  /** Each missed condition's own value (older summaries have none). */
  missedValues: z.record(z.string().max(40), num).optional(),
  ret1: num,
  /** The 5 sessions before the day. */
  ret5: num,
  /** 60 sessions before the day (capitulation rules). */
  ret60: num,
  /** Close ÷ 200-day average − 1 (pullback rule). */
  maDist200: num,
  rsi2: num,
  relVolume: num,
  /** The strategy's ranking value (cap: 1-month return, ascending; pullback: 12-month return skipping a month, descending). */
  rankValue: num,
});
export type MlSummaryRow = z.infer<typeof MlSummaryRow>;

export const MlSummaryRule = z.object({
  rule: z.enum(ML_SUMMARY_RULES),
  /** Every stock meeting all conditions on the day (the table shows the top 10). */
  signals: z.number().int().min(0),
  /** Members the rule looked at. */
  members: z.number().int().min(0),
  rows: z.array(MlSummaryRow).max(ML_SUMMARY_ROWS),
});
export type MlSummaryRule = z.infer<typeof MlSummaryRule>;

export const LabMlSummary = z.object({
  version: z.literal(1),
  /** The session the numbers describe (the store's latest day). */
  asOf: day,
  /** The store's VIX was carried from the session before (the feed is a day late). */
  vixCarried: z.boolean().optional(),
  regime: MlSummaryRegime,
  rules: z.array(MlSummaryRule).max(ML_SUMMARY_RULES.length),
});
export type LabMlSummary = z.infer<typeof LabMlSummary>;

/** Older than this many trading days, a card shows a "stale" badge (spec rules). */
export const ML_SUMMARY_STALE_DAYS = 2;

export function mlSummaryStale(asOf: string, today: string): boolean {
  return tradingDaysBetween(asOf, today) > ML_SUMMARY_STALE_DAYS;
}

/** The rule's strategy, plain name and conditions in words (spec §3). */
export const ML_SUMMARY_RULE_INFO: Record<
  MlSummaryRuleId,
  {
    strategy: string;
    title: string;
    universe: string;
    ranking: string;
    conditions: Record<string, string>;
    /** Which of the 60-day return / 200-day distance columns the rule uses (spec §3). */
    trend: 'ret60' | 'maDist200' | null;
  }
> = {
  cap_strict: {
    strategy: 'S00429',
    title: 'S00429 capitulation',
    universe: 'S&P 500',
    ranking: '1-month return, lowest first',
    trend: 'ret60',
    conditions: {
      rev_ret_1: '1-day return ≤ −5%',
      rev_ret_5_1: 'prior 5-day return ≤ −3%',
      mkt_spy_ret_20_1: 'SPY prior 20-day return ≤ −3.5%',
      rev_ret_60_1: 'prior 60-day return ≤ −14%',
      mkt_spy_ret_1: 'SPY down on the day',
    },
  },
  cap_ndx: {
    strategy: 'S00431',
    title: 'S00431 capitulation',
    universe: 'Nasdaq-100',
    ranking: '1-month return, lowest first',
    trend: null,
    conditions: {
      rev_ret_1: '1-day return ≤ −5%',
      rev_ret_5_1: 'prior 5-day return ≤ −3%',
      mkt_spy_ret_20_1: 'SPY prior 20-day return ≤ −3.5%',
      mkt_spy_ret_1: 'SPY down on the day',
    },
  },
  pullback_v3b: {
    strategy: 'S00402',
    title: 'S00402 pullback',
    universe: 'S&P 500, top 20% by 12-month return',
    ranking: '12-month return skipping the last month, highest first',
    trend: 'maDist200',
    conditions: {
      mkt_spy_ma_dist_200: 'SPY ≥ 1.05 × its 200-day average',
      mom_ma_dist_200: 'close ≥ 1.20 × its 200-day average',
      rev_rsi_2: 'RSI(2) < 10',
      rev_ma_dist_5: 'close ≤ 0.97 × its 5-day average',
      top_20pct: 'in the top 20% by 12-month return',
    },
  },
};

/**
 * A failed condition in words with its value (Yong, 2026-12-18): "SPY not down on the day
 * (+3.29%)". `kind` says how the value reads: a return or distance in %, a multiple of an
 * average, or a plain number.
 */
export const ML_SUMMARY_FAILED: Record<string, { text: string; kind: 'pct' | 'ratio' | 'number' }> =
  {
    rev_ret_1: { text: '1-day return above −5%', kind: 'pct' },
    rev_ret_5_1: { text: 'prior 5-day return above −3%', kind: 'pct' },
    mkt_spy_ret_20_1: { text: 'SPY prior 20-day return above −3.5%', kind: 'pct' },
    rev_ret_60_1: { text: 'prior 60-day return above −14%', kind: 'pct' },
    mkt_spy_ret_1: { text: 'SPY not down on the day', kind: 'pct' },
    mkt_spy_ma_dist_200: { text: 'SPY below 1.05 × its 200-day average', kind: 'ratio' },
    mom_ma_dist_200: { text: 'close below 1.20 × its 200-day average', kind: 'ratio' },
    rev_rsi_2: { text: 'RSI(2) not below 10', kind: 'number' },
    rev_ma_dist_5: { text: 'close above 0.97 × its 5-day average', kind: 'ratio' },
    top_20pct: { text: 'not in the top 20% by 12-month return', kind: 'pct' },
  };

/** Values the regime holds for market conditions, for summaries made before missedValues. */
const REGIME_VALUE: Record<string, keyof MlSummaryRegime> = {
  mkt_spy_ret_1: 'spyRet1',
  mkt_spy_ret_20_1: 'spyRet20',
  mkt_spy_ma_dist_200: 'spyVsSma200',
};
const ROW_VALUE: Record<string, keyof MlSummaryRow> = {
  rev_ret_1: 'ret1',
  rev_ret_5_1: 'ret5',
  rev_ret_60_1: 'ret60',
  mom_ma_dist_200: 'maDist200',
  rev_rsi_2: 'rsi2',
};

/** "SPY not down on the day (+3.29%)": the failed condition and its value, when known. */
export function missedText(id: string, row: MlSummaryRow, regime: MlSummaryRegime): string {
  const f = ML_SUMMARY_FAILED[id];
  if (!f) return id;
  let v: number | null | undefined = row.missedValues?.[id];
  if (v === undefined) {
    const rk = REGIME_VALUE[id];
    const ck = ROW_VALUE[id];
    v = rk ? last(regime[rk] as (number | null)[]) : ck ? (row[ck] as number | null) : null;
  }
  if (v === null || v === undefined || !Number.isFinite(v)) return f.text;
  const shown =
    f.kind === 'pct' ? pctText(v) : f.kind === 'ratio' ? `${ratioText(1 + v)} ×` : ratioText(v);
  return `${f.text} (${shown})`;
}

export interface RegimeGate {
  id: string;
  label: string;
  /** null when a number it needs is missing. */
  on: boolean | null;
}

const last = (xs: readonly (number | null)[]): number | null =>
  xs.length ? (xs[xs.length - 1] ?? null) : null;

/** The gate lights under the regime tiles (spec §2), from the summary's latest numbers. */
export function regimeGates(r: MlSummaryRegime): RegimeGate[] {
  const spy = last(r.spyVsSma200);
  const vix = last(r.vix);
  const ret20 = last(r.spyRet20);
  const ret1 = last(r.spyRet1);
  const both = (a: number | null, b: number | null, f: (a: number, b: number) => boolean) =>
    a === null || b === null ? null : f(a, b);
  return [
    {
      id: 's00181',
      label: 'S00181 filter: SPY ≥ 1.02 × 200-day average and VIX ≤ 30',
      on: both(spy, vix, (s, v) => s >= 0.02 && v <= 30),
    },
    {
      id: 'capitulation',
      label: 'Capitulation market conditions: SPY prior 20-day ≤ −3.5% and SPY down today',
      on: both(ret20, ret1, (a, b) => a <= -0.035 && b < 0),
    },
    {
      id: 'pullback',
      label: 'Pullback market condition: SPY ≥ 1.05 × 200-day average',
      on: spy === null ? null : spy >= 0.05,
    },
  ];
}

export interface RegimeTile {
  id: string;
  label: string;
  value: number | null;
  /** Change from the session before (same unit as value). */
  change: number | null;
  unit: 'pct' | 'number' | 'ratio';
  series: (number | null)[];
  /** A second line under the value. */
  note?: string;
}

/** The four regime tiles (spec §2). */
export function regimeTiles(r: MlSummaryRegime): RegimeTile[] {
  const tile = (
    id: string,
    label: string,
    xs: (number | null)[],
    unit: RegimeTile['unit'],
    note?: string,
  ): RegimeTile => {
    const v = last(xs);
    const prev = xs.length > 1 ? (xs[xs.length - 2] ?? null) : null;
    return {
      id,
      label,
      value: v,
      change: v === null || prev === null ? null : v - prev,
      unit,
      series: xs,
      ...(note ? { note } : {}),
    };
  };
  const spy = last(r.spyVsSma200);
  const vs102 = spy === null ? null : (1 + spy) / 1.02 - 1;
  const vixMa = last(r.vixVsMa20);
  return [
    tile(
      'spy200',
      'SPY vs its 200-day average',
      r.spyVsSma200,
      'pct',
      vs102 === null ? undefined : `${pctText(vs102)} vs 1.02 × 200-day average`,
    ),
    tile(
      'vix',
      'VIX close',
      r.vix,
      'number',
      vixMa === null ? undefined : `${ratioText(vixMa)} × its 20-day average`,
    ),
    tile('breadth', 'S&P 500 members above their 200-day average', r.breadth200, 'pct'),
    tile('spy20', 'SPY 20-day return (prior 20 sessions)', r.spyRet20, 'pct'),
  ];
}

/** Percent with exactly two decimals and a sign (Yong's two-decimals rule, N777). */
export function pctText(x: number | null): string {
  if (x === null || !Number.isFinite(x)) return '—';
  const v = Math.round(x * 10_000) / 100;
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${pctNumber(Math.abs(v))}%`;
}

export function ratioText(x: number | null): string {
  if (x === null || !Number.isFinite(x)) return '—';
  return twoDecimals(x);
}

/**
 * How many of the day's signals the live strategy could fund (spec §3), given what its open
 * positions are worth: each pick needs up to $2,000 of the $10,000 exposure cap. The real
 * fill is whole shares at the next open, so this is "about".
 */
export function fundableSignals(
  signals: number,
  openExposure: number,
  options: { cap?: number; perPick?: number } = {},
): number {
  const cap = options.cap ?? 10_000;
  const per = options.perPick ?? 2_000;
  const room = Math.max(0, cap - openExposure);
  return Math.min(signals, Math.floor(room / per + 1e-9));
}
