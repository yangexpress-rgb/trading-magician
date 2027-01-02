/**
 * Pure arithmetic of the combined-account study: no imports, so the same code runs in a test
 * and in the page that reads the stored runs (only percentages leave it, N964).
 */

/** One point of a stored run's equity curve, as the app keeps it. */
export interface EquityPoint {
  time: string;
  equity: string;
  cash: string;
  grossExposure: string;
}

/** A run piece: its starting capital and its curve. */
export interface RunPiece {
  initialCapital: number;
  equity: readonly EquityPoint[];
}

/** One trading day of a strategy: its return that day, and its cash and exposure share at the close. */
export interface Day {
  date: string;
  ret: number;
  cashShare: number;
  exposureShare: number;
}

const NY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** The New York date of an instant. */
export const nyDate = (time: string) => NY.format(new Date(time));

/** The last point of each New York day, in date order. */
export function closesByDay(points: readonly EquityPoint[]) {
  const byDay = new Map<string, EquityPoint>();
  for (const p of [...points].sort((a, b) => a.time.localeCompare(b.time)))
    byDay.set(nyDate(p.time), p);
  return [...byDay].map(([date, p]) => ({
    date,
    equity: Number(p.equity),
    cash: Number(p.cash),
    gross: Number(p.grossExposure),
  }));
}

/**
 * Chains run pieces by return. Each piece's first day is measured against its starting
 * capital; a day that two pieces share keeps the later piece (the pieces should not overlap).
 * Days outside from..to are dropped.
 */
export function chain(pieces: readonly RunPiece[], from: string, to: string): Day[] {
  const out = new Map<string, Day>();
  for (const piece of pieces) {
    let prev = piece.initialCapital;
    for (const d of closesByDay(piece.equity)) {
      const ret = prev > 0 ? d.equity / prev - 1 : 0;
      prev = d.equity;
      if (d.date < from || d.date > to) continue;
      out.set(d.date, {
        date: d.date,
        ret,
        cashShare: d.equity > 0 ? d.cash / d.equity : 1,
        exposureShare: d.equity > 0 ? d.gross / d.equity : 0,
      });
    }
  }
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * A strategy's days on a calendar: a calendar day it has no point for earns nothing and keeps
 * the last cash and exposure shares (in cash before its first point).
 */
export function onCalendar(days: readonly Day[], calendar: readonly string[]): Day[] {
  const by = new Map(days.map((d) => [d.date, d]));
  let last: Day = { date: '', ret: 0, cashShare: 1, exposureShare: 0 };
  return calendar.map((date) => {
    const d = by.get(date);
    if (d) last = d;
    return d ?? { date, ret: 0, cashShare: last.cashShare, exposureShare: last.exposureShare };
  });
}

/** Daily T-bill rate by date: the month's yearly rate (in %) spread over 252 days. */
export type DailyRate = (date: string) => number;
export const monthlyRate =
  (rates: ReadonlyMap<string, number>): DailyRate =>
  (date) =>
    (rates.get(date.slice(0, 7)) ?? 0) / 100 / 252;

export interface SleeveOptions {
  /** Rebalance to the split on each year's first trading day (else the sleeves drift). */
  rebalanceYearly: boolean;
  /** Cost of the money moved in a rebalance, on the invested part of each sleeve. */
  costBps: number;
  /** Cash earns this rate; none = 0%. */
  cashRate?: DailyRate | undefined;
}

export interface SleeveResult {
  dates: string[];
  /** Account value each day, starting at 1 the day before the first date. */
  value: number[];
  /** Each sleeve's value each day. */
  sleeves: number[][];
  /** Each sleeve's profit each day (no transfers, no costs). */
  pnl: number[][];
  /** Share of the account invested, and in cash, each day. */
  invested: number[];
  cash: number[];
}

/**
 * Rule 1: separate sleeves. Each sleeve grows by its own strategy's daily return (plus
 * interest on its cash share of the day before, when asked). On a year's first day the
 * sleeves are set back to the split at the close before it, paying costBps on the money moved
 * out of or into each sleeve's invested part.
 */
export function sleeves(
  series: readonly (readonly Day[])[],
  weights: readonly number[],
  options: SleeveOptions,
): SleeveResult {
  const n = series[0]?.length ?? 0;
  const k = series.length;
  const dates = (series[0] ?? []).map((d) => d.date);
  const v = weights.map((w) => w);
  const out: SleeveResult = {
    dates,
    value: [],
    sleeves: weights.map(() => []),
    pnl: weights.map(() => []),
    invested: [],
    cash: [],
  };
  const prevShares = series.map(() => ({ cashShare: 1, exposureShare: 0 }));
  for (let t = 0; t < n; t++) {
    const date = dates[t] as string;
    if (
      t > 0 &&
      options.rebalanceYearly &&
      date.slice(0, 4) !== (dates[t - 1] as string).slice(0, 4)
    ) {
      const total = v.reduce((s, x) => s + x, 0);
      let cost = 0;
      for (let i = 0; i < k; i++) {
        const target = total * (weights[i] as number);
        cost +=
          Math.abs(target - (v[i] as number)) *
          (prevShares[i] as { exposureShare: number }).exposureShare;
      }
      cost *= options.costBps / 10_000;
      const after = total - cost;
      for (let i = 0; i < k; i++) v[i] = after * (weights[i] as number);
    }
    for (let i = 0; i < k; i++) {
      const d = (series[i] as readonly Day[])[t] as Day;
      const interest = options.cashRate
        ? (prevShares[i] as { cashShare: number }).cashShare * options.cashRate(date)
        : 0;
      const gain = (v[i] as number) * (d.ret + interest);
      v[i] = (v[i] as number) + gain;
      (out.pnl[i] as number[]).push(gain);
      (out.sleeves[i] as number[]).push(v[i] as number);
      prevShares[i] = { cashShare: d.cashShare, exposureShare: d.exposureShare };
    }
    const total = v.reduce((s, x) => s + x, 0);
    out.value.push(total);
    let inv = 0;
    let cash = 0;
    for (let i = 0; i < k; i++) {
      inv += (v[i] as number) * (prevShares[i] as { exposureShare: number }).exposureShare;
      cash += (v[i] as number) * (prevShares[i] as { cashShare: number }).cashShare;
    }
    out.invested.push(total > 0 ? inv / total : 0);
    out.cash.push(total > 0 ? cash / total : 0);
  }
  return out;
}

/** One strategy alone, as a value series starting at 1. */
export const alone = (days: readonly Day[], cashRate?: DailyRate) =>
  sleeves([days], [1], { rebalanceYearly: false, costBps: 0, cashRate });

export interface Drawdown {
  depth: number;
  peak: string;
  trough: string;
  recovered: string | null;
}

/** The worst peak-to-trough fall of daily values (the start counts as a peak of 1). */
export function worstDrawdown(dates: readonly string[], value: readonly number[]): Drawdown {
  let peak = 1;
  let peakAt = dates[0] ?? '';
  let worst: Drawdown = { depth: 0, peak: peakAt, trough: peakAt, recovered: null };
  let worstPeakValue = 1;
  value.forEach((x, t) => {
    if (x > peak) {
      peak = x;
      peakAt = dates[t] as string;
    }
    const depth = 1 - x / peak;
    if (depth > worst.depth) {
      worst = { depth, peak: peakAt, trough: dates[t] as string, recovered: null };
      worstPeakValue = peak;
    }
  });
  if (worst.depth > 0) {
    const from = dates.indexOf(worst.trough);
    for (let t = from + 1; t < value.length; t++)
      if ((value[t] as number) >= worstPeakValue) {
        worst.recovered = dates[t] as string;
        break;
      }
  }
  return worst;
}

/** Return for each calendar year (the first against the start value 1). */
export function yearly(dates: readonly string[], value: readonly number[]) {
  const out = new Map<string, number>();
  let base = 1;
  let year = dates[0]?.slice(0, 4);
  dates.forEach((d, t) => {
    const y = d.slice(0, 4);
    if (y !== year) {
      base = value[t - 1] as number;
      year = y;
    }
    out.set(y, (value[t] as number) / base - 1);
  });
  return out;
}

/** Return for each calendar month, in order. */
export function monthly(dates: readonly string[], value: readonly number[]) {
  const out = new Map<string, number>();
  let base = 1;
  let month = dates[0]?.slice(0, 7);
  dates.forEach((d, t) => {
    const m = d.slice(0, 7);
    if (m !== month) {
      base = value[t - 1] as number;
      month = m;
    }
    out.set(m, (value[t] as number) / base - 1);
  });
  return out;
}

/** Yearly compound return over the span from `from` to the last date. */
export function compound(from: string, dates: readonly string[], value: readonly number[]) {
  const last = dates.at(-1);
  const end = value.at(-1);
  if (!last || end === undefined) return 0;
  const years =
    (Date.parse(`${last}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) + 86_400_000) /
    (365.25 * 86_400_000);
  return end ** (1 / years) - 1;
}

export function correlation(a: readonly number[], b: readonly number[]) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return Number.NaN;
  const ma = a.slice(0, n).reduce((s, x) => s + x, 0) / n;
  const mb = b.slice(0, n).reduce((s, x) => s + x, 0) / n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    const da = (a[i] as number) - ma;
    const db = (b[i] as number) - mb;
    sab += da * db;
    saa += da * da;
    sbb += db * db;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : Number.NaN;
}

/**
 * Each sleeve's share of the account's loss over its worst drawdown: the sleeve's own profit
 * from the day after the peak to the trough, over the account's. Costs of a rebalance inside
 * the window are the remainder.
 */
export function drawdownShares(r: SleeveResult, dd: Drawdown) {
  const from = r.dates.indexOf(dd.peak) + 1;
  const to = r.dates.indexOf(dd.trough);
  const sums = r.pnl.map((p) => p.slice(from, to + 1).reduce((s, x) => s + x, 0));
  const total = sums.reduce((s, x) => s + x, 0);
  return { sleeves: sums.map((s) => (total !== 0 ? s / total : 0)), loss: total };
}

export const mean = (xs: readonly number[]) =>
  xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0;
