import type { MarketTradeRow } from './against-market';

/**
 * Strategy Tune slice 2a, "What if" (N1006, ADR 0267; design v3 §2). The owner states one
 * change as a copy of a strategy; both versions run once as whole runs over the same window,
 * and this scores the copy against the current version walk-forward: only the years after the
 * first fold's pick years count (v2 §5.1), with 2020 left out as well (v3 §1). It reads the
 * two runs' trades beside SPY and their equity, and gives percentages and counts only.
 *
 * With one declared change there is nothing to pick on the first years, so walk-forward here
 * means that those years are shown but not scored: the same years the search (2b) will pick on.
 */

/** The window both runs read: the first day of the store's bars to the last unsealed day. */
export const WHAT_IF_FROM = '2016-01-04';
export const WHAT_IF_TO = '2024-12-31';
/** The first scored year: 2016-2018 are the first fold's pick years (v2 §5.1). */
export const WHAT_IF_SCORED_FROM = 2019;
/** t at or beyond this is a difference (the same bar as MARKET_CLEAR_T). */
export const WHAT_IF_CLEAR_T = 2;
/** At t 2 with 80% power, the smallest difference a test can find is 2.8 spreads ÷ √draws. */
export const WHAT_IF_POWER_FACTOR = 2.8;
/** Fewer scored trades on either side, or fewer months with both, give no verdict. */
export const WHAT_IF_MIN_TRADES = 20;
export const WHAT_IF_MIN_MONTHS = 6;

export interface WhatIfEquityPoint {
  /** New York day. */
  day: string;
  equity: number;
}

export interface WhatIfRun {
  trades: readonly MarketTradeRow[];
  equity: readonly WhatIfEquityPoint[];
  initialCapital: number;
}

/** One version in one year, or over the scored years. */
export interface WhatIfFigures {
  trades: number;
  averageReturnPct: number | null;
  /** Trades less SPY over the same days, % a trade, and its t clustered by entry month. */
  vsSpyPct: number | null;
  vsSpyT: number | null;
  netReturnPct: number;
  /** Null where the years are not one stretch (without 2020). */
  maxDrawdownPct: number | null;
}

/** The copy less the current version, month by month where both entered a trade. */
export interface WhatIfDifference {
  months: number;
  /** Mean over those months of (copy's vs SPY − current's vs SPY), % a trade. */
  differencePct: number | null;
  t: number | null;
  /** The smallest improvement this comparison can show, % a trade (v3 §1, the floor). */
  detectablePct: number | null;
}

export interface WhatIfPart {
  base: WhatIfFigures;
  candidate: WhatIfFigures;
  difference: WhatIfDifference;
}

export interface WhatIfYear {
  year: string;
  scored: boolean;
  base: WhatIfFigures;
  candidate: WhatIfFigures;
}

export type WhatIfVerdict = 'better' | 'worse' | 'no_difference' | 'too_small_to_tell' | 'too_few';

export interface WhatIfScore {
  version: 1;
  from: string;
  to: string;
  scoredFrom: string;
  scoredTo: string;
  years: WhatIfYear[];
  scored: WhatIfPart;
  without2020: WhatIfPart;
  /** The current version's own edge over the scored years, % a trade. */
  edgePct: number | null;
  /** Whether the smallest detectable improvement is at most half that edge. */
  floorOk: boolean;
  verdict: WhatIfVerdict;
  /** Why the verdict is not "better", where it came close. */
  reasons: string[];
  sentence: string;
}

const round = (x: number, places = 2) => {
  const r = Number(x.toFixed(places));
  return r === 0 ? 0 : r;
};
const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / v.length;
const yearOf = (day: string) => Number(day.slice(0, 4));

/** The mean's t when trades entered in one month count as one draw (as clusteredT). */
function clustered(values: readonly number[], months: readonly string[]): number | null {
  const n = values.length;
  if (n < WHAT_IF_MIN_TRADES) return null;
  const m = mean(values);
  const sums = new Map<string, number>();
  values.forEach((v, i) =>
    sums.set(months[i] as string, (sums.get(months[i] as string) ?? 0) + v - m),
  );
  const g = sums.size;
  if (g < WHAT_IF_MIN_MONTHS) return null;
  const squares = [...sums.values()].reduce((a, s) => a + s * s, 0);
  const se = Math.sqrt((squares * g) / (g - 1)) / n;
  return se > 1e-12 ? round(m / se) : null;
}

/** Net return and deepest fall over the days kept, from the equity before the first of them. */
function stretch(
  run: WhatIfRun,
  keep: (year: number) => boolean,
): { netReturnPct: number; maxDrawdownPct: number } {
  let start = run.initialCapital;
  let last: number | null = null;
  let peak = 0;
  let deepest = 0;
  for (const p of run.equity) {
    if (!keep(yearOf(p.day))) {
      if (last === null) start = p.equity;
      continue;
    }
    if (last === null) peak = start;
    last = p.equity;
    peak = Math.max(peak, p.equity);
    deepest = Math.max(deepest, peak > 0 ? 1 - p.equity / peak : 0);
  }
  if (last === null || start <= 0) return { netReturnPct: 0, maxDrawdownPct: 0 };
  return { netReturnPct: round((last / start - 1) * 100), maxDrawdownPct: round(deepest * 100) };
}

/** Each year's return chained over the years kept, where they are not one stretch. */
function chained(run: WhatIfRun, years: readonly number[]): number {
  return round(
    (years.reduce((v, y) => v * (1 + stretch(run, (x) => x === y).netReturnPct / 100), 1) - 1) *
      100,
  );
}

function figures(
  run: WhatIfRun,
  keep: (year: number) => boolean,
  contiguous: boolean,
  years: readonly number[],
): WhatIfFigures {
  const rows = run.trades.filter((t) => keep(yearOf(t.day)));
  const diffs = rows.map((r) => r.returnPct - r.spyPct);
  const whole = stretch(run, keep);
  return {
    trades: rows.length,
    averageReturnPct: rows.length ? round(mean(rows.map((r) => r.returnPct))) : null,
    vsSpyPct: rows.length ? round(mean(diffs), 4) : null,
    vsSpyT: clustered(
      diffs,
      rows.map((r) => r.day.slice(0, 7)),
    ),
    netReturnPct: contiguous ? whole.netReturnPct : chained(run, years),
    maxDrawdownPct: contiguous ? whole.maxDrawdownPct : null,
  };
}

function monthly(run: WhatIfRun, keep: (year: number) => boolean): Map<string, number> {
  const sums = new Map<string, { s: number; n: number }>();
  for (const r of run.trades) {
    if (!keep(yearOf(r.day))) continue;
    const k = r.day.slice(0, 7);
    const m = sums.get(k) ?? { s: 0, n: 0 };
    m.s += r.returnPct - r.spyPct;
    m.n += 1;
    sums.set(k, m);
  }
  return new Map([...sums].map(([k, m]) => [k, m.s / m.n]));
}

function difference(base: WhatIfRun, candidate: WhatIfRun, keep: (y: number) => boolean) {
  const b = monthly(base, keep);
  const c = monthly(candidate, keep);
  const d = [...b].flatMap(([k, v]) => (c.has(k) ? [(c.get(k) as number) - v] : []));
  const months = d.length;
  if (months < 2) return { months, differencePct: null, t: null, detectablePct: null };
  const m = mean(d);
  const sd = Math.sqrt(d.reduce((a, x) => a + (x - m) ** 2, 0) / (months - 1));
  const se = sd / Math.sqrt(months);
  return {
    months,
    differencePct: round(m, 4),
    t: months >= WHAT_IF_MIN_MONTHS && se > 1e-12 ? round(m / se) : null,
    detectablePct: round(WHAT_IF_POWER_FACTOR * se, 4),
  };
}

function part(base: WhatIfRun, candidate: WhatIfRun, years: readonly number[]): WhatIfPart {
  const set = new Set(years);
  const keep = (y: number) => set.has(y);
  const contiguous = years.every((y, i) => i === 0 || y === (years[i - 1] as number) + 1);
  return {
    base: figures(base, keep, contiguous, years),
    candidate: figures(candidate, keep, contiguous, years),
    difference: difference(base, candidate, keep),
  };
}

const pct = (x: number, places = 2) =>
  `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(places)}%`;

/** Scores a copy against the current version on the same window (both whole runs). */
export function scoreWhatIf(
  base: WhatIfRun,
  candidate: WhatIfRun,
  window: { from: string; to: string } = { from: WHAT_IF_FROM, to: WHAT_IF_TO },
): WhatIfScore {
  const first = yearOf(window.from);
  const lastYear = yearOf(window.to);
  const all = Array.from({ length: lastYear - first + 1 }, (_, i) => first + i);
  const scoredYears = all.filter((y) => y >= WHAT_IF_SCORED_FROM);
  const scored = part(base, candidate, scoredYears);
  const without2020 = part(
    base,
    candidate,
    scoredYears.filter((y) => y !== 2020),
  );
  const edge = scored.base.vsSpyPct;
  const detectable = scored.difference.detectablePct;
  const floorOk = edge !== null && edge > 0 && detectable !== null && detectable <= edge / 2;
  const d = scored.difference;
  const reasons: string[] = [];
  let verdict: WhatIfVerdict;
  if (
    scored.base.trades < WHAT_IF_MIN_TRADES ||
    scored.candidate.trades < WHAT_IF_MIN_TRADES ||
    d.months < WHAT_IF_MIN_MONTHS ||
    d.differencePct === null
  )
    verdict = 'too_few';
  else if (d.differencePct < 0 && d.t !== null && d.t <= -WHAT_IF_CLEAR_T) verdict = 'worse';
  else {
    if (!(d.differencePct > 0 && d.t !== null && d.t >= WHAT_IF_CLEAR_T))
      reasons.push('not better by a clear margin (t below 2)');
    const ddB = scored.base.maxDrawdownPct ?? 0;
    const ddC = scored.candidate.maxDrawdownPct ?? 0;
    if (ddC > ddB)
      reasons.push(`worst drawdown deeper (${ddC.toFixed(2)}% against ${ddB.toFixed(2)}%)`);
    if (!((without2020.difference.differencePct ?? 0) > 0)) reasons.push('not better without 2020');
    verdict = reasons.length === 0 ? 'better' : floorOk ? 'no_difference' : 'too_small_to_tell';
  }
  const span = `${scoredYears[0]}-${scoredYears.at(-1)}`;
  const diffText =
    d.differencePct === null
      ? ''
      : `${pct(d.differencePct)} a trade against SPY (t ${d.t === null ? 'n/a' : d.t.toFixed(1)}, ${d.months} months with trades in both)`;
  const floorText =
    detectable === null
      ? ''
      : ` This comparison can only show an improvement of ${pct(detectable).replace('+', '')} a trade or more.`;
  const sentence = {
    better: `The copy beats the current version on the scored years ${span} by ${diffText}, with a worst drawdown no deeper, and without 2020 too.`,
    worse: `The copy is worse than the current version on the scored years ${span}: ${diffText}.`,
    no_difference: `The copy does not beat the current version on the scored years ${span}: ${diffText}; ${reasons.join('; ')}.`,
    too_small_to_tell: `The copy does not beat the current version on the scored years ${span}: ${diffText}.${floorText} That is more than half the current version's own edge${edge === null ? '' : ` (${pct(edge)} a trade)`}, so a smaller real change could not be seen.`,
    too_few: `Too few trades to score on ${span}: ${scored.base.trades} for the current version, ${scored.candidate.trades} for the copy, ${d.months} months with both.`,
  }[verdict];
  return {
    version: 1,
    from: window.from,
    to: window.to,
    scoredFrom: `${scoredYears[0]}-01-01`,
    scoredTo: window.to,
    years: all.map((y) => ({
      year: String(y),
      scored: y >= WHAT_IF_SCORED_FROM,
      base: figures(base, (x) => x === y, true, [y]),
      candidate: figures(candidate, (x) => x === y, true, [y]),
    })),
    scored,
    without2020,
    edgePct: edge,
    floorOk,
    verdict,
    reasons,
    sentence,
  };
}
