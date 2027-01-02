import Decimal from 'decimal.js';
import type { BookFill, EntryOrder } from './book';
import { commissionFor, type BracketCosts } from './ledger';

/**
 * N1005 (ADR 0266), Phase 3a-5: realized R and the trade record of a bracket position (spec
 * v0.3 section 5, clarification A).
 *
 * Realized R = (actual exit proceeds − actual entry cost − explicit commissions and fees)
 *              ÷ (filled shares × R₀)
 *
 * The fill prices already include slippage, so slippage is never subtracted again: it is
 * reported separately, for attribution only.
 */

export type RUnavailable = 'gap_at_entry';

export interface BracketTrade {
  instrumentId: string;
  entryId: string;
  /** The frozen stop S, the maximum entry U, the shares placed and the shares filled. */
  stop: string;
  maxEntry: string;
  planned: string;
  filled: string;
  averageEntry: string;
  /** R₀ per share; null when R is unavailable. */
  riskPerShare: string | null;
  rUnavailable: RUnavailable | null;
  exits: { reason: string; shares: string; price: string; time: string }[];
  entryCost: string;
  exitProceeds: string;
  commissions: string;
  /** Slippage in the fill prices, reported apart (never charged again). */
  slippage: string;
  netPnl: string;
  realizedR: string | null;
  status: 'closed' | 'open';
}

/** The trade record of one position from its fills (entry first, then its sales). */
export function bracketTrade(
  entry: Pick<EntryOrder, 'id' | 'instrumentId' | 'stop' | 'maxEntry' | 'shares'>,
  fills: readonly BookFill[],
  costs: BracketCosts,
  open: boolean,
): BracketTrade {
  let bought = new Decimal(0);
  let cost = new Decimal(0);
  let sold = new Decimal(0);
  let proceeds = new Decimal(0);
  let fees = new Decimal(0);
  let slippage = new Decimal(0);
  const exits: BracketTrade['exits'] = [];
  for (const f of fills) {
    fees = fees.plus(commissionFor(f.shares, costs));
    slippage = slippage.plus(f.price.minus(f.base).abs().times(f.shares));
    if (f.side === 'buy') {
      bought = bought.plus(f.shares);
      cost = cost.plus(f.shares.times(f.price));
    } else {
      sold = sold.plus(f.shares);
      proceeds = proceeds.plus(f.shares.times(f.price));
      exits.push({
        reason: f.reason ?? 'exit',
        shares: f.shares.toString(),
        price: f.price.toString(),
        time: f.time,
      });
    }
  }
  const avg = bought.gt(0) ? cost.div(bought) : new Decimal(0);
  const r0 = avg.minus(entry.stop);
  const available = r0.gt(0);
  const net = proceeds.minus(cost.times(sold.div(Decimal.max(bought, 1)))).minus(fees);
  const realized =
    !open && available ? proceeds.minus(cost).minus(fees).div(bought.times(r0)) : undefined;
  return {
    instrumentId: entry.instrumentId,
    entryId: entry.id,
    stop: entry.stop.toString(),
    maxEntry: entry.maxEntry.toString(),
    planned: entry.shares.toString(),
    filled: bought.toString(),
    averageEntry: avg.toString(),
    riskPerShare: available ? r0.toString() : null,
    rUnavailable: available ? null : 'gap_at_entry',
    exits,
    entryCost: cost.toString(),
    exitProceeds: proceeds.toString(),
    commissions: fees.toString(),
    slippage: slippage.toString(),
    netPnl: (open ? net : proceeds.minus(cost).minus(fees)).toString(),
    realizedR: realized ? realized.toDecimalPlaces(6).toString() : null,
    status: open ? 'open' : 'closed',
  };
}

/** Section 5: the run's R statistics over closed trades with R available. */
export interface RStats {
  trades: number;
  withR: number;
  rUnavailable: number;
  meanR: string | null;
  medianR: string | null;
  /** The share of R trades at −1R or worse, in percent. */
  atOrBelowMinusOnePct: string | null;
  /** Counts by R band: below −2, −2 to −1, −1 to 0, 0 to 1, 1 to 2, 2 and above. */
  distribution: Record<string, number>;
}

const BANDS: [string, (r: Decimal) => boolean][] = [
  ['< -2', (r) => r.lt(-2)],
  ['-2 to -1', (r) => r.gte(-2) && r.lt(-1)],
  ['-1 to 0', (r) => r.gte(-1) && r.lt(0)],
  ['0 to 1', (r) => r.gte(0) && r.lt(1)],
  ['1 to 2', (r) => r.gte(1) && r.lt(2)],
  ['>= 2', (r) => r.gte(2)],
];

export function rStats(trades: readonly BracketTrade[]): RStats {
  const closed = trades.filter((t) => t.status === 'closed');
  const rs = closed
    .filter((t) => t.realizedR !== null)
    .map((t) => new Decimal(t.realizedR as string))
    .sort((a, b) => a.comparedTo(b));
  const distribution = Object.fromEntries(BANDS.map(([k, f]) => [k, rs.filter(f).length]));
  if (rs.length === 0)
    return {
      trades: closed.length,
      withR: 0,
      rUnavailable: closed.filter((t) => t.rUnavailable).length,
      meanR: null,
      medianR: null,
      atOrBelowMinusOnePct: null,
      distribution,
    };
  const sum = rs.reduce((a, b) => a.plus(b), new Decimal(0));
  const mid = Math.floor(rs.length / 2);
  const at = (i: number) => rs[i] ?? new Decimal(0);
  const median =
    rs.length % 2
      ? at(mid)
      : at(mid - 1)
          .plus(at(mid))
          .div(2);
  return {
    trades: closed.length,
    withR: rs.length,
    rUnavailable: closed.filter((t) => t.rUnavailable).length,
    meanR: sum.div(rs.length).toDecimalPlaces(6).toString(),
    medianR: median.toDecimalPlaces(6).toString(),
    atOrBelowMinusOnePct: new Decimal(rs.filter((r) => r.lte(-1)).length)
      .div(rs.length)
      .times(100)
      .toDecimalPlaces(2)
      .toString(),
    distribution,
  };
}
