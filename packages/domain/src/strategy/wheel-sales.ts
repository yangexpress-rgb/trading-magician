import Decimal from 'decimal.js';
import { SAFETY_CLOSE_LABELS } from '../execution/safety-close';
import type { SaleCloseKind } from './process-run';

/**
 * A Wheel's sales and where its money came from (Wheel brief v0.5, G1, N407,
 * N408, ADR 0126), rebuilt from the run's own fills, oldest first.
 *
 * - Every sell-to-open order of a contract is one sale: its contracts and the
 *   premium taken in, net of fees.
 * - Closing buys take the oldest open sale of that contract first. Its fill
 *   kind says what became of it: `assignment` is an assigned put or a call
 *   called away, `expiry` expired worthless, a trade was bought back (a roll
 *   or a stop), with what it cost.
 * - A call called away realises the share leg: (strike − the shares' average
 *   cost just before) × shares. With the cost floor on it is never below 0.
 *
 * The attribution splits the run's result by source: put premium, call
 * premium, buy-backs and the share leg.
 *
 * An options process (ADR 0127, P2; N421) also buys to open: each such buy is
 * a long record of its block, closed by the sells after it, oldest first. A
 * long that reaches expiry (the standard 15:00 close, or settled at 0) has
 * expired; one sold before that, by a block exit or a flatten, was sold early.
 * Every record keeps the block that opened it and the order's attempt, and the
 * closes in order, so each unit's outcome can be read from it (§3, C3).
 */

export type WheelSaleStatus =
  'open' | 'expired' | 'assigned' | 'called_away' | 'bought_back' | 'sold' | 'superseded';

export interface WheelFill {
  intentId: string;
  instrumentId: string;
  direction: 'buy' | 'sell';
  /** The order's side: `sell_short` opens a sale of a contract. */
  side: string;
  quantity: Decimal.Value;
  price: Decimal.Value;
  fee: Decimal.Value;
  kind: 'trade' | 'expiry' | 'assignment' | 'exercise';
  at: string;
  multiplier: Decimal.Value;
  /** Set for a contract. */
  option?: { right: 'put' | 'call'; strike: string; expiry: string; underlyingId: string } | null;
  /** The order's phase: `entry` for a block's own order. */
  phase?: string | undefined;
  /** The order's planned leg: a process block's id. */
  plannedOrderId?: string | null | undefined;
  attempt?: number | null | undefined;
  /** Why a closing order was placed, e.g. "Rolled: …" (C3). */
  closeReason?: string | null | undefined;
}

export interface WheelSaleRecord {
  openIntentId: string;
  /** `long` for a contract a process bought to open. */
  side: 'short' | 'long';
  blockId: string | null;
  attempt: number | null;
  /** Per share, the average opening fill. */
  openPrice: string;
  /** What became of the contracts, in the order they closed (§3). */
  closes: { kind: SaleCloseKind; contracts: string }[];
  instrumentId: string;
  right: 'put' | 'call';
  strike: string;
  expiry: string;
  contracts: string;
  /** Contracts still open. */
  open: string;
  premium: string;
  openedAt: string;
  status: WheelSaleStatus;
  closedAt: string | null;
  closeCost: string;
  shareBasis: string | null;
  sharePl: string | null;
}

interface Building {
  rec: WheelSaleRecord;
  gross: Decimal;
  contracts: Decimal;
  open: Decimal;
  premium: Decimal;
  closeCost: Decimal;
  sharePl: Decimal | null;
  multiplier: Decimal;
}

const ZERO = new Decimal(0);
const cents = (d: Decimal) => d.toFixed(2);

const startsWith = (reason: string | null | undefined, label: string) =>
  (reason ?? '').startsWith(label);

/** What a close of a sold contract was (§3, C3). */
function shortClose(f: WheelFill): SaleCloseKind {
  if (f.kind === 'assignment' || f.kind === 'exercise') return 'assigned';
  if (f.kind === 'expiry') return 'expired';
  if (startsWith(f.closeReason, SAFETY_CLOSE_LABELS.rolled)) return 'rolled';
  return 'closedEarly';
}

/** What a close of a bought contract was: the standard expiry-day close counts as expired. */
function longClose(f: WheelFill): SaleCloseKind {
  if (f.kind !== 'trade') return 'expired';
  if (startsWith(f.closeReason, SAFETY_CLOSE_LABELS.closed_before_expiry)) return 'expired';
  if (startsWith(f.closeReason, SAFETY_CLOSE_LABELS.rolled)) return 'rolled';
  return 'closedEarly';
}

export function wheelSalesFromFills(input: readonly WheelFill[]): WheelSaleRecord[] {
  // At one instant contracts go first, so a call-away reads the shares' cost before they leave.
  const ordered = [...input].sort(
    (a, b) => Date.parse(a.at) - Date.parse(b.at) || Number(!a.option) - Number(!b.option),
  );
  const sales = new Map<string, Building>();
  const byContract = new Map<string, Building[]>();
  const shares = new Map<string, { qty: Decimal; cost: Decimal }>();

  for (const f of ordered) {
    const q = new Decimal(f.quantity);
    const p = new Decimal(f.price);
    const fee = new Decimal(f.fee);
    const m = new Decimal(f.multiplier);
    if (!f.option) {
      // The shares' average cost, long holdings only (a Wheel never shorts shares).
      const s = shares.get(f.instrumentId) ?? { qty: ZERO, cost: ZERO };
      if (f.direction === 'buy')
        shares.set(f.instrumentId, { qty: s.qty.plus(q), cost: s.cost.plus(q.times(p)) });
      else if (s.qty.gt(0)) {
        const left = Decimal.max(ZERO, s.qty.minus(q));
        shares.set(f.instrumentId, { qty: left, cost: s.cost.times(left).div(s.qty) });
      }
      continue;
    }
    const opensLong = f.direction === 'buy' && f.side === 'buy' && f.phase === 'entry';
    const opensShort = f.direction === 'sell' && f.side === 'sell_short';
    if (opensLong || opensShort) {
      const side = opensLong ? 'long' : 'short';
      let b = sales.get(f.intentId);
      if (!b) {
        b = {
          rec: {
            openIntentId: f.intentId,
            side,
            blockId: f.plannedOrderId ?? null,
            attempt: f.attempt ?? null,
            openPrice: '0',
            closes: [],
            instrumentId: f.instrumentId,
            right: f.option.right,
            strike: f.option.strike,
            expiry: f.option.expiry,
            contracts: '0',
            open: '0',
            premium: '0',
            openedAt: f.at,
            status: 'open',
            closedAt: null,
            closeCost: '0',
            shareBasis: null,
            sharePl: null,
          },
          gross: ZERO,
          contracts: ZERO,
          open: ZERO,
          premium: ZERO,
          closeCost: ZERO,
          sharePl: null,
          multiplier: m,
        };
        sales.set(f.intentId, b);
        const k = `${side}|${f.instrumentId}`;
        byContract.set(k, [...(byContract.get(k) ?? []), b]);
      }
      b.contracts = b.contracts.plus(q);
      b.open = b.open.plus(q);
      b.gross = b.gross.plus(q.times(p));
      // A purchase's premium is what it cost: negative.
      b.premium = opensLong
        ? b.premium.minus(q.times(p).times(m)).minus(fee)
        : b.premium.plus(q.times(p).times(m)).minus(fee);
      continue;
    }
    if (f.direction === 'sell') {
      // A closing sell of a bought contract: the oldest open purchase first.
      let left = q;
      let feeLeft = fee;
      for (const b of byContract.get(`long|${f.instrumentId}`) ?? []) {
        if (left.lte(0)) break;
        if (b.open.lte(0)) continue;
        const take = Decimal.min(left, b.open);
        b.open = b.open.minus(take);
        left = left.minus(take);
        const kind = longClose(f);
        b.rec.closes.push({ kind, contracts: take.toString() });
        b.rec.status = kind === 'expired' ? 'expired' : 'sold';
        // What the sale brought in, as a negative cost.
        b.closeCost = b.closeCost.minus(take.times(p).times(m)).plus(feeLeft);
        feeLeft = ZERO;
        if (b.open.lte(0)) b.rec.closedAt = f.at;
      }
      continue;
    }
    // A closing buy: the oldest open sale of the contract first.
    let left = q;
    let feeLeft = fee;
    for (const b of byContract.get(`short|${f.instrumentId}`) ?? []) {
      if (left.lte(0)) break;
      if (b.open.lte(0)) continue;
      const take = Decimal.min(left, b.open);
      b.open = b.open.minus(take);
      left = left.minus(take);
      b.rec.closes.push({ kind: shortClose(f), contracts: take.toString() });
      if (f.kind === 'assignment' || f.kind === 'exercise') {
        b.rec.status = f.option.right === 'call' ? 'called_away' : 'assigned';
        if (f.option.right === 'call') {
          const s = shares.get(f.option.underlyingId);
          const basis = s && s.qty.gt(0) ? s.cost.div(s.qty) : undefined;
          if (basis) {
            b.rec.shareBasis = basis.toFixed(4);
            const pl = new Decimal(f.option.strike).minus(basis).times(take).times(b.multiplier);
            b.sharePl = (b.sharePl ?? ZERO).plus(pl);
          }
        }
      } else if (f.kind === 'expiry') b.rec.status = 'expired';
      else {
        b.rec.status = 'bought_back';
        b.closeCost = b.closeCost.plus(take.times(p).times(m)).plus(feeLeft);
        feeLeft = ZERO;
      }
      if (b.open.lte(0)) b.rec.closedAt = f.at;
    }
  }

  return [...sales.values()].map((b) => ({
    ...b.rec,
    // Partly closed is still open.
    status: b.open.gt(0) ? 'open' : b.rec.status,
    closedAt: b.open.gt(0) ? null : b.rec.closedAt,
    contracts: b.contracts.toString(),
    open: b.open.toString(),
    openPrice: b.contracts.gt(0) ? b.gross.div(b.contracts).toString() : '0',
    premium: cents(b.premium),
    closeCost: cents(b.closeCost),
    sharePl: b.sharePl ? cents(b.sharePl) : null,
  }));
}

export interface WheelAttribution {
  putPremium: string;
  callPremium: string;
  /** Paid to buy contracts back: a cost, so 0 or more. */
  buyBacks: string;
  /** Realised on call-aways. */
  shareLeg: string;
  /** A process's bought contracts: what they brought in less what they cost (N421). */
  longLegs: string;
  /** Put premium + call premium − buy-backs + share leg + long legs. */
  total: string;
  sales: number;
  assigned: number;
  calledAway: number;
  expired: number;
}

/** Where the run's realised result came from (N408). */
export function wheelAttribution(
  sales: readonly (Pick<
    WheelSaleRecord,
    'right' | 'premium' | 'closeCost' | 'sharePl' | 'status'
  > & {
    side?: WheelSaleRecord['side'] | undefined;
  })[],
): WheelAttribution {
  let put = ZERO;
  let call = ZERO;
  let buy = ZERO;
  let share = ZERO;
  let long = ZERO;
  for (const s of sales) {
    if (s.side === 'long') {
      long = long.plus(s.premium).minus(s.closeCost);
      continue;
    }
    if (s.right === 'put') put = put.plus(s.premium);
    else call = call.plus(s.premium);
    buy = buy.plus(s.closeCost);
    if (s.sharePl) share = share.plus(s.sharePl);
  }
  const count = (st: WheelSaleStatus) => sales.filter((s) => s.status === st).length;
  return {
    putPremium: cents(put),
    callPremium: cents(call),
    buyBacks: cents(buy),
    shareLeg: cents(share),
    longLegs: cents(long),
    total: cents(put.plus(call).minus(buy).plus(share).plus(long)),
    sales: sales.length,
    assigned: count('assigned'),
    calledAway: count('called_away'),
    expired: count('expired'),
  };
}
