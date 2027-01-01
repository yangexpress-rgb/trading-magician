import { maxDrawdown, mean, percentile, rng, sd, tStat } from '../intraday-momentum/stats';
import { ORB, type CostName, type Reading, type WindowName, WINDOWS } from './definitions';
import { checksOf, inPlay, tradable, type Record } from './features';

/**
 * The portfolio, its controls and the verdict (pure). Each day takes the top 20 in-play names by
 * relative volume; each entered trade holds a 5% slot (1x in all); a slot with no fill stays cash.
 */

export type DayMap = ReadonlyMap<string, readonly Record[]>;

const costOf = (name: CostName, entry: number) =>
  name === 'paperCommission' ? ORB.paper.commissionPerShare / entry : ORB.costsBps[name] / 1e4;

/** The day's picks: in play, highest relative volume first, at most 20 (ties by symbol). */
export function picks(records: readonly Record[]): Record[] {
  return records
    .filter(inPlay)
    .sort((a, b) => (b.relVol as number) - (a.relVol as number) || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, ORB.top);
}

/** The day's return on 1x capital, from the picks given. */
export function dayReturn(chosen: readonly Record[], reading: Reading, cost: CostName): number {
  let r = 0;
  for (const p of chosen) {
    const t = p.trade;
    if (!t) continue;
    r += ORB.slot * (t.gross[reading] - 2 * costOf(cost, t.entry));
  }
  return r;
}

/** The paper's sizing (description line): 1% risk a trade to its stop, 4x at most in all. */
export function paperDayReturn(chosen: readonly Record[], reading: Reading): number {
  const entered = chosen.filter((p) => p.trade);
  const w = entered.map((p) => {
    const t = p.trade as NonNullable<Record['trade']>;
    return ORB.paper.riskPerTrade / (Math.abs(t.entry - t.stop) / t.entry);
  });
  const total = w.reduce((a, b) => a + b, 0);
  const scale = total > ORB.paper.maxLeverage ? ORB.paper.maxLeverage / total : 1;
  return entered.reduce((a, p, i) => {
    const t = p.trade as NonNullable<Record['trade']>;
    return a + (w[i] as number) * scale * (t.gross[reading] - 2 * costOf('verdict', t.entry));
  }, 0);
}

export interface SeriesStats {
  days: number;
  meanBps: number;
  t: number;
  sharpe: number;
  /** Compounded, a year. */
  annual: number;
  worstFall: number;
  /** Share of the summed return from the best five days (null when the sum is not above 0). */
  bestFiveShare: number | null;
}

export function statsOf(xs: readonly number[]): SeriesStats {
  const g = xs.reduce((a, r) => a * (1 + r), 1);
  const sum = xs.reduce((a, b) => a + b, 0);
  const best = [...xs]
    .sort((a, b) => b - a)
    .slice(0, 5)
    .reduce((a, b) => a + b, 0);
  return {
    days: xs.length,
    meanBps: mean(xs) * 1e4,
    t: tStat(xs),
    sharpe: (mean(xs) / sd(xs)) * Math.sqrt(252),
    annual: xs.length ? g ** (252 / xs.length) - 1 : NaN,
    worstFall: maxDrawdown(xs),
    bestFiveShare: sum > 0 ? best / sum : null,
  };
}

export interface TradeStats {
  trades: number;
  daysTraded: number;
  stoppedShare: number;
  sameMinuteShare: number;
  long: { trades: number; meanBps: number };
  short: { trades: number; meanBps: number };
}

function tradeStats(byDay: ReadonlyMap<string, Record[]>, reading: Reading): TradeStats {
  const all = [...byDay.values()].flat().filter((p) => p.trade);
  const net = (p: Record) =>
    ((p.trade as NonNullable<Record['trade']>).gross[reading] -
      2 * costOf('verdict', (p.trade as NonNullable<Record['trade']>).entry)) *
    1e4;
  const side = (s: 1 | -1) => {
    const xs = all.filter((p) => p.side === s).map(net);
    return { trades: xs.length, meanBps: mean(xs) };
  };
  return {
    trades: all.length,
    daysTraded: [...byDay.values()].filter((d) => d.some((p) => p.trade)).length,
    stoppedShare: all.filter((p) => p.trade?.stopped[reading]).length / all.length,
    sameMinuteShare: all.filter((p) => p.trade?.sameMinute).length / all.length,
    long: side(1),
    short: side(-1),
  };
}

const inWindow = (date: string, w: WindowName) =>
  date >= ORB.windows[w].from && date <= ORB.windows[w].to;

export interface Part {
  costs: Record_<CostName, SeriesStats>;
  paper: SeriesStats;
  trades: TradeStats;
}
type Record_<K extends string, V> = { [k in K]: V };

export interface Outcome {
  reading: Reading;
  windows: Record_<WindowName, Part>;
  pooled: Part;
  years: { year: string; stats: SeriesStats; trades: number }[];
}

/** Every line for one reading, on the trading days given (every day counts, a day without picks as 0). */
export function outcome(days: DayMap, tradingDays: readonly string[], reading: Reading): Outcome {
  const chosen = new Map(tradingDays.map((d) => [d, picks(days.get(d) ?? [])]));
  const part = (keep: (d: string) => boolean): Part => {
    const ds = tradingDays.filter(keep);
    const sub = new Map(ds.map((d) => [d, chosen.get(d) as Record[]]));
    const costs = {} as Record_<CostName, SeriesStats>;
    for (const c of ['verdict', 'low', 'high', 'paperCommission'] as CostName[])
      costs[c] = statsOf(ds.map((d) => dayReturn(sub.get(d) as Record[], reading, c)));
    return {
      costs,
      paper: statsOf(ds.map((d) => paperDayReturn(sub.get(d) as Record[], reading))),
      trades: tradeStats(sub, reading),
    };
  };
  const windows = {} as Record_<WindowName, Part>;
  for (const w of WINDOWS) windows[w] = part((d) => inWindow(d, w));
  const years = [...new Set(tradingDays.map((d) => d.slice(0, 4)))].map((year) => {
    const ds = tradingDays.filter((d) => d.startsWith(year));
    return {
      year,
      stats: statsOf(ds.map((d) => dayReturn(chosen.get(d) as Record[], reading, 'verdict'))),
      trades: ds.reduce((a, d) => a + (chosen.get(d) as Record[]).filter((p) => p.trade).length, 0),
    };
  });
  return { reading, windows, pooled: part(() => true), years };
}

export interface Control {
  draws: number;
  centreBps: number;
  p95Bps: number;
}

/** Side flips by whole day: each day's trades all keep or all change side, at random. */
export function flipControl(
  days: DayMap,
  tradingDays: readonly string[],
  reading: Reading,
  draws: number = ORB.control.flips,
  seed: number = ORB.control.seed,
): Control {
  const gross: number[] = [];
  const cost: number[] = [];
  for (const d of tradingDays) {
    const chosen = picks(days.get(d) ?? []);
    gross.push(dayReturn(chosen, reading, 'verdict') + costDay(chosen));
    cost.push(costDay(chosen));
  }
  const rand = rng(seed);
  const means: number[] = [];
  for (let k = 0; k < draws; k++) {
    let s = 0;
    for (let i = 0; i < gross.length; i++)
      s += (rand() < 0.5 ? -1 : 1) * (gross[i] as number) - (cost[i] as number);
    means.push(s / gross.length);
  }
  return summary(means);
}

const costDay = (chosen: readonly Record[]) =>
  chosen.reduce((a, p) => a + (p.trade ? ORB.slot * 2 * costOf('verdict', p.trade.entry) : 0), 0);

/** Twenty names drawn at random each day from those that pass the filters, relative volume unread. */
export function randomControl(
  days: DayMap,
  tradingDays: readonly string[],
  reading: Reading,
  draws: number = ORB.control.randomDraws,
  seed: number = ORB.control.seed + 1,
): Control {
  const pools = tradingDays.map((d) => (days.get(d) ?? []).filter(tradable));
  const rand = rng(seed);
  const means: number[] = [];
  for (let k = 0; k < draws; k++) {
    let s = 0;
    for (const pool of pools) {
      const idx = pool.map((_, i) => i);
      const take = Math.min(ORB.top, idx.length);
      for (let i = 0; i < take; i++) {
        const j = i + Math.floor(rand() * (idx.length - i));
        [idx[i], idx[j]] = [idx[j] as number, idx[i] as number];
      }
      s += dayReturn(
        idx.slice(0, take).map((i) => pool[i] as Record),
        reading,
        'verdict',
      );
    }
    means.push(s / pools.length);
  }
  return summary(means);
}

function summary(means: number[]): Control {
  return {
    draws: means.length,
    centreBps: percentile(means, 50) * 1e4,
    p95Bps: percentile(means, ORB.control.percentile) * 1e4,
  };
}

export interface Verdict {
  label: 'holds' | 'does not hold' | 'not settled on minute bars';
  pooledBps: number;
  positive: boolean;
  aboveFlip: boolean;
  aboveRandom: boolean;
  sameSignWindows: boolean;
  /** The other reading's pooled mean at the verdict cost. */
  otherBps: number;
}

/** The declared verdict: cautious reading, 5 bps a side, pooled and in each window. */
export function verdictOf(
  cautious: Outcome,
  other: Outcome,
  flip: Control,
  random: Control,
): Verdict {
  const pooledBps = cautious.pooled.costs.verdict.meanBps;
  const w = WINDOWS.map((x) => Math.sign(cautious.windows[x].costs.verdict.meanBps));
  const v = {
    pooledBps,
    positive: pooledBps > 0,
    aboveFlip: pooledBps > flip.p95Bps,
    aboveRandom: pooledBps > random.p95Bps,
    sameSignWindows: w.every((s) => s !== 0 && s === w[0]),
    otherBps: other.pooled.costs.verdict.meanBps,
  };
  const settled = Math.sign(pooledBps) === Math.sign(v.otherBps);
  const holds = v.positive && v.aboveFlip && v.aboveRandom && v.sameSignWindows;
  return {
    ...v,
    label: !settled ? 'not settled on minute bars' : holds ? 'holds' : 'does not hold',
  };
}

export interface Drops {
  year: string;
  memberDays: number;
  noRecord: number;
  failOpen: number;
  failAvgVolume: number;
  failAtr: number;
  failHistory: number;
  pass: number;
  doji: number;
  inPlay: number;
}

/** By year: how many member-days each filter drops (a day can fail more than one). */
export function dropsByYear(days: DayMap, missing: readonly { date: string }[]): Drops[] {
  const by = new Map<string, Drops>();
  const row = (year: string) => {
    let r = by.get(year);
    if (!r) {
      r = {
        year,
        memberDays: 0,
        noRecord: 0,
        failOpen: 0,
        failAvgVolume: 0,
        failAtr: 0,
        failHistory: 0,
        pass: 0,
        doji: 0,
        inPlay: 0,
      };
      by.set(year, r);
    }
    return r;
  };
  for (const m of missing) {
    const r = row(m.date.slice(0, 4));
    r.memberDays++;
    r.noRecord++;
  }
  for (const [date, recs] of days) {
    const r = row(date.slice(0, 4));
    for (const x of recs) {
      r.memberDays++;
      const c = checksOf(x);
      if (!c.open) r.failOpen++;
      if (!c.avgVolume) r.failAvgVolume++;
      if (!c.atr) r.failAtr++;
      if (!c.history) r.failHistory++;
      if (c.open && c.avgVolume && c.atr && c.history) {
        r.pass++;
        if (x.side === 0) r.doji++;
        if (inPlay(x)) r.inPlay++;
      }
    }
  }
  return [...by.values()].sort((a, b) => (a.year < b.year ? -1 : 1));
}
