import { maxDrawdown, nyDate, sharpe, tradeStats } from '@tm/domain';
import Decimal from 'decimal.js';
import type {
  BacktestMetrics,
  BacktestTrade,
  EquityPoint,
  PerTradeMetrics,
  StoppedPosition,
} from './results';

const HUNDRED = new Decimal(100);

export interface MetricsInput {
  initial: Decimal;
  equity: readonly EquityPoint[];
  trades: readonly BacktestTrade[];
  orders: number;
  fills: number;
  commission: Decimal;
  slippage: Decimal;
  borrow: Decimal;
  /** ADR 0217: holdings closed at their last price because their bars stop. */
  stoppedPositions?: readonly StoppedPosition[];
}

const pct = (d: Decimal) => d.times(HUNDRED).toDecimalPlaces(2).toString();

/** The formulas are shared with paper and live results (ADR 0021). */
export { maxDrawdown, sharpe };

/** Equity at each session's last point, in time order. */
export function dailyCloses(equity: readonly EquityPoint[]): Decimal[] {
  const byDay = new Map<string, Decimal>();
  for (const p of equity) byDay.set(nyDate(p.time), new Decimal(p.equity));
  return [...byDay.values()];
}

export function computeMetrics(m: MetricsInput): BacktestMetrics {
  const last = m.equity.at(-1);
  const final = last ? new Decimal(last.equity) : m.initial;
  const costs = m.commission.plus(m.slippage).plus(m.borrow);
  const closes = dailyCloses(m.equity);
  const closed = m.trades.filter((t) => t.status === 'closed');
  const stats = tradeStats(closed.map((t) => new Decimal(t.netPnl)));
  const exposures = m.equity
    .map((p) => ({ gross: new Decimal(p.grossExposure), equity: new Decimal(p.equity) }))
    .filter((p) => p.equity.gt(0))
    .map((p) => p.gross.div(p.equity));
  const avgExposure =
    exposures.length > 0
      ? exposures.reduce((a, e) => a.plus(e), new Decimal(0)).div(exposures.length)
      : new Decimal(0);
  const s = sharpe(closes, m.initial);
  const stopped = m.stoppedPositions ?? [];
  const atZero = stopped.reduce((left, p) => left.minus(p.value), final);
  return {
    initialCapital: m.initial.toDecimalPlaces(2).toString(),
    finalEquity: final.toDecimalPlaces(2).toString(),
    netReturnPct: pct(final.minus(m.initial).div(m.initial)),
    grossReturnPct: pct(final.plus(costs).minus(m.initial).div(m.initial)),
    maxDrawdownPct: pct(
      maxDrawdown(
        m.equity.map((p) => new Decimal(p.equity)),
        m.initial,
      ),
    ),
    winRatePct: stats.winRate ? pct(stats.winRate) : null,
    profitFactor: stats.profitFactor ? stats.profitFactor.toDecimalPlaces(2).toString() : null,
    sharpe: s ? s.toDecimalPlaces(2).toString() : null,
    cycles: m.trades.filter((t) => t.status !== 'aborted').length,
    closedCycles: closed.length,
    orders: m.orders,
    fills: m.fills,
    commission: m.commission.toDecimalPlaces(2).toString(),
    slippage: m.slippage.toDecimalPlaces(2).toString(),
    borrow: m.borrow.toDecimalPlaces(2).toString(),
    averageExposurePct: pct(avgExposure),
    perTrade: perTradeMetrics(closed),
    ...(stopped.length > 0
      ? {
          stoppedBars: {
            positions: [...stopped],
            finalEquityAtZero: atZero.toDecimalPlaces(2).toString(),
            netReturnPctAtZero: pct(atZero.minus(m.initial).div(m.initial)),
          },
        }
      : {}),
  };
}

/** The warning for holdings closed because their bars stop: each stock with its last bar day. */
export function stoppedBarsText(stopped: readonly StoppedPosition[]): string {
  const days = new Map(stopped.map((p) => [`${p.symbol} (${p.lastDay})`, p]));
  return (
    'Closed at the last price because the bars stop, for more than 20 sessions or for good: ' +
    `${[...days.keys()].join(', ')}. A takeover pays about that price, a failed company nothing, ` +
    'so the result is also given with these shares at zero'
  );
}

const DAY_MS = 86_400_000;

/** N783 (spec Dec 18 P1-4): the per-trade figures of a run's closed trades. */
export function perTradeMetrics(closed: readonly BacktestTrade[]): PerTradeMetrics {
  const n = closed.length;
  if (n === 0)
    return {
      trades: 0,
      averageReturnPct: null,
      expectancy: null,
      expectancyPct: null,
      medianHoldDays: null,
    };
  const zero = new Decimal(0);
  const returns = closed.flatMap((t) => (t.returnPct === null ? [] : [new Decimal(t.returnPct)]));
  const total = closed.reduce((a, t) => a.plus(t.netPnl), zero);
  let valueSum = zero;
  let valuedNet = zero;
  for (const t of closed) {
    if (t.entryValue === undefined || !new Decimal(t.entryValue).gt(0)) continue;
    valueSum = valueSum.plus(t.entryValue);
    valuedNet = valuedNet.plus(t.netPnl);
  }
  const holds = closed
    .flatMap((t) =>
      t.entryTime && t.exitTime
        ? [(Date.parse(t.exitTime) - Date.parse(t.entryTime)) / DAY_MS]
        : [],
    )
    .sort((a, b) => a - b);
  return {
    trades: n,
    averageReturnPct:
      returns.length > 0
        ? returns
            .reduce((a, b) => a.plus(b), zero)
            .div(returns.length)
            .toDecimalPlaces(2)
            .toString()
        : null,
    expectancy: total.div(n).toDecimalPlaces(2).toString(),
    expectancyPct: valueSum.gt(0) ? pct(valuedNet.div(valueSum)) : null,
    medianHoldDays: median(holds),
  };
}

/** The middle of sorted numbers (the mean of the two middle ones), 2 decimals; null when empty. */
function median(sorted: readonly number[]): string | null {
  const mid = sorted.length >> 1;
  const at = (i: number) => sorted[i] ?? 0;
  if (sorted.length === 0) return null;
  const m = sorted.length % 2 === 1 ? at(mid) : (at(mid - 1) + at(mid)) / 2;
  return new Decimal(m).toDecimalPlaces(2).toString();
}
