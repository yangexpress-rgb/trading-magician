import { pricePath, type Day } from './days';
import { COSTS, DEFINITIONS, WINDOWS, type CostName, type WindowName } from './definitions';
import { maxDrawdown, mean, percentile, permuteWithin, rng, sd, tStat, thirds } from './stats';

/**
 * A2, "Beat the Market" (Zarattini, Aziz and Barbon 2024) on SPY at 1x, a replication (pure).
 *
 * σ at each time of day is the mean absolute move from the open at that minute over the 14
 * prior sessions (at least 10 must have it). The bands are max(open, previous close)·(1 + σ)
 * and min(open, previous close)·(1 − σ). At each check, 10:00 to 30 minutes before the close
 * every 30 minutes, a long is stopped under max(upper band, VWAP) and a short over min(lower
 * band, VWAP); then, if flat, a price over the upper band goes long and under the lower band
 * short. Fills are at the check's price, and every position is closed at the official close.
 */

export interface A2Day {
  date: string;
  window: WindowName;
  length: number;
  /** Minute marks of the checks, the price there and the position held after each check. */
  checks: number[];
  prices: number[];
  schedule: (-1 | 0 | 1)[];
  open: number;
  close: number;
  /** The previous session's VIX close, and the prior 14 sessions' daily close-to-close SD. */
  vix: number | null;
  dailySd: number | null;
}

const windowOf = (date: string): WindowName | null => {
  for (const w of WINDOWS) {
    const { from, to } = DEFINITIONS.windows[w];
    if (date >= from && date <= to) return w;
  }
  return null;
};

export const checkMarks = (length: number): number[] => {
  const { firstCheckMinutes, checkEveryMinutes, lastCheckBeforeClose } = DEFINITIONS.a2;
  const out: number[] = [];
  for (let j = firstCheckMinutes; j <= length - lastCheckBeforeClose; j += checkEveryMinutes)
    out.push(j);
  return out;
};

/** The day's VWAP at each minute mark: typical price × volume over the bars before it. */
function vwapPath(day: Day, path: Float64Array): Float64Array {
  const out = new Float64Array(day.length + 1);
  let pv = 0;
  let v = 0;
  let i = 0;
  for (let j = 0; j <= day.length; j++) {
    while (i < day.minutes.length && (day.minutes[i] as Day['minutes'][number]).t < j) {
      const m = day.minutes[i] as Day['minutes'][number];
      pv += ((m.h + m.l + m.c) / 3) * m.v;
      v += m.v;
      i++;
    }
    out[j] = v > 0 ? pv / v : (path[j] as number);
  }
  return out;
}

/** The rule's days: each window day's checks and the positions the rule holds after them. */
export function a2Days(
  days: ReadonlyMap<string, Day>,
  vix: ReadonlyMap<string, number>,
  sessions: readonly string[],
): { days: A2Day[]; skipped: { noDay: number; noPrevClose: number; shortLookback: number } } {
  const { lookbackSessions, minLookback, volSessions } = DEFINITIONS.a2;
  const out: A2Day[] = [];
  const skipped = { noDay: 0, noPrevClose: 0, shortLookback: 0 };
  const moves: Float64Array[] = [];
  const dailyReturns: number[] = [];
  let prevVix: number | null = null;
  for (const date of sessions) {
    const vixBefore = prevVix;
    prevVix = vix.get(date) ?? prevVix;
    const day = days.get(date);
    if (!day) {
      if (windowOf(date)) skipped.noDay++;
      continue;
    }
    const path = pricePath(day);
    const window = windowOf(date);
    const recent = dailyReturns.slice(-volSessions);
    if (window) {
      if (day.prevClose === null) skipped.noPrevClose++;
      else {
        const made = ruleDay(day, path, moves.slice(-lookbackSessions), minLookback);
        if (!made) skipped.shortLookback++;
        else
          out.push({
            date,
            window,
            length: day.length,
            ...made,
            open: day.open,
            close: day.close,
            vix: vixBefore,
            dailySd: recent.length === volSessions ? sd(recent) : null,
          });
      }
    }
    const move = new Float64Array(day.length + 1);
    for (let j = 0; j <= day.length; j++) move[j] = Math.abs((path[j] as number) / day.open - 1);
    moves.push(move);
    if (moves.length > lookbackSessions) moves.shift();
    if (day.prevClose !== null) dailyReturns.push(day.close / day.prevClose - 1);
  }
  return { days: out, skipped };
}

function ruleDay(
  day: Day,
  path: Float64Array,
  prior: readonly Float64Array[],
  minLookback: number,
): Pick<A2Day, 'checks' | 'prices' | 'schedule'> | null {
  const checks = checkMarks(day.length);
  const vwap = vwapPath(day, path);
  const up = Math.max(day.open, day.prevClose as number);
  const down = Math.min(day.open, day.prevClose as number);
  const prices: number[] = [];
  const schedule: (-1 | 0 | 1)[] = [];
  let pos: -1 | 0 | 1 = 0;
  for (const j of checks) {
    const have = prior.filter((m) => m.length > j).map((m) => m[j] as number);
    if (have.length < minLookback) return null;
    const sigma = mean(have);
    const ub = up * (1 + sigma);
    const lb = down * (1 - sigma);
    const p = path[j] as number;
    const vw = vwap[j] as number;
    if (pos === 1 && p < Math.max(ub, vw)) pos = 0;
    else if (pos === -1 && p > Math.min(lb, vw)) pos = 0;
    if (pos === 0) pos = p > ub ? 1 : p < lb ? -1 : 0;
    prices.push(p);
    schedule.push(pos);
  }
  return { checks, prices, schedule };
}

/**
 * A day's return when `schedule` is held on these prices: every change of position trades at
 * the check's price, a cost each side, and whatever is held is closed at `close`. Also counts
 * the entries (pure).
 */
export function applySchedule(
  prices: readonly number[],
  close: number,
  schedule: readonly number[],
  bps: number,
): { r: number; entries: number } {
  const c = bps / 1e4;
  let growth = 1;
  let pos = 0;
  let entry = 0;
  let entries = 0;
  const shut = (p: number) => {
    growth *= pos === 1 ? (p * (1 - c)) / entry : 1 + (entry - p * (1 + c)) / entry;
    pos = 0;
  };
  schedule.forEach((want, k) => {
    const p = prices[k] as number;
    if (want === pos) return;
    if (pos !== 0) shut(p);
    if (want !== 0) {
      pos = want;
      entry = want === 1 ? p * (1 + c) : p * (1 - c);
      entries++;
    }
  });
  if (pos !== 0) shut(close);
  return { r: growth - 1, entries };
}

export interface A2Figures {
  days: number;
  tradedDays: number;
  annualPct: number;
  volPct: number;
  sharpe: number;
  maxDrawdownPct: number;
  /** Share of traded days that gained, in percent. */
  hitPct: number;
  entriesPerDay: number;
  meanBps: number;
  t: number;
}

export function a2Figures(returns: readonly number[], entries: readonly number[]): A2Figures {
  const n = returns.length;
  const traded = entries
    .map((e, i) => (e > 0 ? (returns[i] as number) : null))
    .filter((x): x is number => x !== null);
  const growth = returns.reduce((e, r) => e * (1 + r), 1);
  const s = sd(returns);
  return {
    days: n,
    tradedDays: traded.length,
    annualPct: (growth ** (252 / n) - 1) * 100,
    volPct: s * Math.sqrt(252) * 100,
    sharpe: (mean(returns) / s) * Math.sqrt(252),
    maxDrawdownPct: maxDrawdown(returns) * 100,
    hitPct: traded.length ? (traded.filter((r) => r > 0).length / traded.length) * 100 : 0,
    entriesPerDay: mean(entries),
    meanBps: mean(returns) * 1e4,
    t: tStat(returns),
  };
}

/** The 4x line: each day's return times min(4, 2% ÷ the prior 14 sessions' daily SD). */
export const leverageOf = (d: A2Day) =>
  d.dailySd && d.dailySd > 0
    ? Math.min(DEFINITIONS.a2.maxLeverage, DEFINITIONS.a2.volTarget / d.dailySd)
    : 1;

export interface A2Control {
  shuffles: number;
  centreBps: number;
  p95Bps: number;
}

/**
 * The control (review 3, A2): whole days' position schedules are moved among days of the same
 * year, VIX third and session length, and held on the other day's prices, 1,000 times. The
 * figure is the mean day's return at the middle cost, pooled.
 */
export function a2Control(
  days: readonly A2Day[],
  seed: number = DEFINITIONS.control.seed,
): A2Control {
  const third = thirds(days.map((d) => d.vix));
  const groups = days.map((d, i) => `${d.date.slice(0, 4)}|${third[i]}|${d.length}`);
  const rand = rng(seed + 2);
  const bps = DEFINITIONS.costsBps.middle;
  const copies: number[] = [];
  for (let s = 0; s < DEFINITIONS.control.shuffles; s++) {
    const p = permuteWithin(groups, rand);
    let sum = 0;
    days.forEach((d, i) => {
      const from = days[p[i] as number] as A2Day;
      sum += applySchedule(d.prices, d.close, from.schedule, bps).r;
    });
    copies.push((sum / days.length) * 1e4);
  }
  return {
    shuffles: copies.length,
    centreBps: mean(copies),
    p95Bps: percentile(copies, DEFINITIONS.control.percentile),
  };
}

export interface A2Result {
  symbol: string;
  skipped: ReturnType<typeof a2Days>['skipped'];
  /** 1x, by window and pooled, at each cost level. */
  windows: Record<WindowName, Record<CostName, A2Figures>>;
  pooled: Record<CostName, A2Figures>;
  /** The 4x vol-target description line (no verdict), at each cost level. */
  levered: {
    windows: Record<WindowName, Record<CostName, A2Figures>>;
    meanLeverage: number;
  };
  control: A2Control;
  /** A replication: whether it reproduces on our data (review 3's pass rule), not a test. */
  reproduces: { yes: boolean; reasons: string[] };
}

export function runA2(made: ReturnType<typeof a2Days>): A2Result {
  const { days } = made;
  const at = (list: readonly A2Day[], bps: number, lev: boolean) => {
    const r: number[] = [];
    const e: number[] = [];
    for (const d of list) {
      const x = applySchedule(d.prices, d.close, d.schedule, bps);
      r.push(lev ? x.r * leverageOf(d) : x.r);
      e.push(x.entries);
    }
    return a2Figures(r, e);
  };
  const byCost = (list: readonly A2Day[], lev: boolean) =>
    Object.fromEntries(COSTS.map((c) => [c, at(list, DEFINITIONS.costsBps[c], lev)])) as Record<
      CostName,
      A2Figures
    >;
  const inWindow = (w: WindowName) => days.filter((d) => d.window === w);
  const windows = Object.fromEntries(WINDOWS.map((w) => [w, byCost(inWindow(w), false)])) as Record<
    WindowName,
    Record<CostName, A2Figures>
  >;
  const pooled = byCost(days, false);
  const control = a2Control(days);
  const reasons: string[] = [];
  for (const w of WINDOWS)
    if (!(windows[w].middle.meanBps > 0)) reasons.push(`${w} is not above 0 at the middle cost`);
  if (!(pooled.middle.meanBps > control.p95Bps))
    reasons.push("pooled mean is not above the control's 95th percentile");
  return {
    symbol: DEFINITIONS.a2.symbol,
    skipped: made.skipped,
    windows,
    pooled,
    levered: {
      windows: Object.fromEntries(WINDOWS.map((w) => [w, byCost(inWindow(w), true)])) as Record<
        WindowName,
        Record<CostName, A2Figures>
      >,
      meanLeverage: mean(days.map(leverageOf)),
    },
    control,
    reproduces: { yes: reasons.length === 0, reasons },
  };
}
