import { createHash } from 'node:crypto';
import type { BacktestResult, BacktestTrade } from '@tm/backtest';
import { nyDate, type StrategyDefinition } from '@tm/domain';
import Decimal from 'decimal.js';

/** What two runs of one strategy differ in, trade by trade (N880). */

export interface Trade {
  /** The day the engine decided to buy, and the company's ticker in the list on that day. */
  decided: string;
  ticker: string;
  status: string;
  entry: string;
  entryPrice: string;
  quantity: string;
  exit: string;
  exitPrice: string;
  exitReason: string;
  net: string;
  returnPct: string;
}

export function tradesOf(
  r: BacktestResult,
  ticker: (instrumentId: string, day: string) => string,
): Trade[] {
  const picks = new Map((r.cycles ?? []).map((c) => [c.cycle, c.pick]));
  return r.trades.map((t) => {
    const pick = picks.get(t.cycle);
    const buy = t.legs.find((l) => l.phase === 'entry');
    const sell = t.legs.find((l) => l.phase !== 'entry');
    const id = buy?.instrumentId ?? t.legs[0]?.instrumentId ?? '';
    const entry = t.entryTime ? nyDate(t.entryTime) : '';
    const decided = pick ? nyDate(pick.time) : entry;
    return {
      decided,
      ticker: ticker(id, decided),
      status: t.status,
      entry,
      entryPrice: buy?.averagePrice ?? '',
      quantity: buy?.quantity ?? '',
      exit: t.exitTime ? nyDate(t.exitTime) : '',
      exitPrice: sell?.averagePrice ?? '',
      exitReason: t.exitReason ?? '',
      net: t.netPnl,
      returnPct: t.returnPct ?? '',
    };
  });
}

/**
 * A strategy with every signal taken: each buy is worth the strategy's own largest order, and the
 * limits that stop later signals (exposure, active orders, the day's loss) are off. With capital
 * for every member at once, what is bought no longer depends on the order of fills.
 */
export function takingEverySignal(d: StrategyDefinition): StrategyDefinition {
  const largest = d.risk.maxOrderNotional;
  if (!largest) throw new Error('The strategy has no largest order');
  const {
    maxStrategyExposure: _e,
    maxStrategyExposureSet: _s,
    maxActiveOrders: _a,
    dailyLossLimit: _l,
    ...risk
  } = d.risk;
  void [_e, _s, _a, _l];
  return {
    ...d,
    risk,
    entry: {
      ...d.entry,
      orders: d.entry.orders.map((o) => ({
        ...o,
        quantity: { type: 'notional', value: largest, rounding: 'down' },
      })),
    },
  };
}

export interface TradeStats {
  /** Closed trades. */
  trades: number;
  winRatePct: string;
  averageReturnPct: string;
  medianReturnPct: string;
  /** The average's standard error, the trades decided in one month counted as one draw. */
  averageErrorPct: string;
  /** The same with the trades entered on one day as one draw, and the average over it. */
  dayErrorPct: string;
  dayT: string | null;
  /** Average net result of a trade, $. */
  expectancy: string;
  profitFactor: string | null;
}

/** What a run's closed trades made, one by one: nothing here depends on the size of the account. */
export function statsOf(
  trades: readonly Pick<BacktestTrade, 'status' | 'returnPct' | 'netPnl' | 'entryTime'>[],
): TradeStats | null {
  const closed = trades.flatMap((t) =>
    t.status === 'closed' && t.returnPct !== null && t.entryTime
      ? [
          {
            ret: new Decimal(t.returnPct),
            net: new Decimal(t.netPnl),
            day: nyDate(t.entryTime),
          },
        ]
      : [],
  );
  const n = closed.length;
  if (!n) return null;
  const zero = new Decimal(0);
  const sum = (v: readonly Decimal[]) => v.reduce((a, b) => a.plus(b), zero);
  const sorted = closed.map((t) => t.ret).sort((a, b) => a.comparedTo(b));
  const at = (i: number) => sorted[i] ?? zero;
  const mean = sum(sorted).div(n);
  // Trades that share a cluster are not independent: their deviations are added before squaring.
  const errorBy = (cluster: (day: string) => string) => {
    const by = new Map<string, Decimal>();
    for (const t of closed) {
      const key = cluster(t.day);
      by.set(key, (by.get(key) ?? zero).plus(t.ret.minus(mean)));
    }
    return sum([...by.values()].map((v) => v.times(v)))
      .sqrt()
      .div(n);
  };
  const byDay = errorBy((day) => day);
  const lost = sum(closed.filter((t) => t.net.lt(0)).map((t) => t.net)).abs();
  const won = sum(closed.filter((t) => t.net.gt(0)).map((t) => t.net));
  return {
    trades: n,
    winRatePct: new Decimal(closed.filter((t) => t.net.gt(0)).length).div(n).times(100).toFixed(2),
    averageReturnPct: mean.toFixed(3),
    medianReturnPct: at((n - 1) >> 1)
      .plus(at(n >> 1))
      .div(2)
      .toFixed(3),
    averageErrorPct: errorBy((day) => day.slice(0, 7)).toFixed(3),
    dayErrorPct: byDay.toFixed(3),
    dayT: byDay.gt(0) ? mean.div(byDay).toFixed(2) : null,
    expectancy: sum(closed.map((t) => t.net))
      .div(n)
      .toFixed(2),
    profitFactor: lost.gt(0) ? won.div(lost).toFixed(2) : null,
  };
}

/** The largest fall of the equity curve from an earlier high, in dollars, and the most invested. */
export function dropOf(equity: BacktestResult['equity']) {
  let peak = new Decimal(equity[0]?.equity ?? 0);
  let drop = new Decimal(0);
  let invested = new Decimal(0);
  for (const p of equity) {
    peak = Decimal.max(peak, p.equity);
    drop = Decimal.max(drop, peak.minus(p.equity));
    invested = Decimal.max(invested, p.grossExposure);
  }
  return { largestDrop: drop.toFixed(2), mostInvested: invested.toFixed(2) };
}

export interface TradeChange {
  change: 'disappears' | 'appears' | 'changes';
  before: Trade | null;
  after: Trade | null;
}

const FIELDS = [
  'status',
  'entry',
  'entryPrice',
  'quantity',
  'exit',
  'exitPrice',
  'exitReason',
  'net',
] as const;

/** Trades matched by the day they were decided on and the ticker the index's list has for it. */
export function changesOf(before: readonly Trade[], after: readonly Trade[]): TradeChange[] {
  const key = (t: Trade) => `${t.decided}|${t.ticker}`;
  const left = new Map<string, Trade[]>();
  for (const t of after) left.set(key(t), [...(left.get(key(t)) ?? []), t]);
  const out: TradeChange[] = [];
  for (const b of before) {
    const a = left.get(key(b))?.shift();
    if (!a) out.push({ change: 'disappears', before: b, after: null });
    else if (FIELDS.some((f) => a[f] !== b[f]))
      out.push({ change: 'changes', before: b, after: a });
  }
  for (const list of left.values())
    for (const a of list) out.push({ change: 'appears', before: null, after: a });
  const at = (c: TradeChange) => key((c.before ?? c.after) as Trade);
  return out.sort((x, y) => (at(x) < at(y) ? -1 : at(x) > at(y) ? 1 : 0));
}

/** Every trade of a run, before and after, with what it returned. */
export const tradesCsv = (
  runs: readonly { name: string; side: string; trades: readonly Trade[] }[],
) =>
  `${[
    `run,side,decided,ticker,${FIELDS.join(',')},return_pct`,
    ...runs.flatMap(({ name, side, trades }) =>
      trades.map((t) =>
        [name, side, t.decided, t.ticker, ...FIELDS.map((f) => t[f]), t.returnPct].join(','),
      ),
    ),
  ].join('\n')}\n`;

const HEADING = `run,change,decided,ticker,${FIELDS.map((f) => `${f}_before`).join(',')},${FIELDS.map((f) => `${f}_after`).join(',')}`;

export const changesCsv = (runs: readonly { name: string; changes: readonly TradeChange[] }[]) =>
  `${[
    HEADING,
    ...runs.flatMap(({ name, changes }) =>
      changes.map((c) => {
        const t = (c.before ?? c.after) as Trade;
        const side = (x: Trade | null) => FIELDS.map((f) => x?.[f] ?? '');
        return [name, c.change, t.decided, t.ticker, ...side(c.before), ...side(c.after)].join(',');
      }),
    ),
  ].join('\n')}\n`;

/** A value as Postgres writes it as jsonb text: keys by length, then by bytes. */
export function jsonbText(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(jsonbText).join(', ')}]`;
  if (v && typeof v === 'object') {
    const entries = Object.entries(v).sort(([a], [b]) => {
      const [x, y] = [Buffer.from(a), Buffer.from(b)];
      return x.length - y.length || Buffer.compare(x, y);
    });
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}: ${jsonbText(x)}`).join(', ')}}`;
  }
  return JSON.stringify(v);
}

/** The first 8 characters of a part of a result's md5, as the app's database gives it. */
export const partHash = (v: unknown) =>
  createHash('md5')
    .update(jsonbText(JSON.parse(JSON.stringify(v))))
    .digest('hex')
    .slice(0, 8);
