import Decimal from 'decimal.js';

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
 */

export type WheelSaleStatus =
  'open' | 'expired' | 'assigned' | 'called_away' | 'bought_back' | 'superseded';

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
}

export interface WheelSaleRecord {
  openIntentId: string;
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
  contracts: Decimal;
  open: Decimal;
  premium: Decimal;
  closeCost: Decimal;
  sharePl: Decimal | null;
  multiplier: Decimal;
}

const ZERO = new Decimal(0);
const cents = (d: Decimal) => d.toFixed(2);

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
    if (f.direction === 'sell' && f.side === 'sell_short') {
      let b = sales.get(f.intentId);
      if (!b) {
        b = {
          rec: {
            openIntentId: f.intentId,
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
          contracts: ZERO,
          open: ZERO,
          premium: ZERO,
          closeCost: ZERO,
          sharePl: null,
          multiplier: m,
        };
        sales.set(f.intentId, b);
        byContract.set(f.instrumentId, [...(byContract.get(f.instrumentId) ?? []), b]);
      }
      b.contracts = b.contracts.plus(q);
      b.open = b.open.plus(q);
      b.premium = b.premium.plus(q.times(p).times(m)).minus(fee);
      continue;
    }
    if (f.direction !== 'buy') continue;
    // A closing buy: the oldest open sale of the contract first.
    let left = q;
    let feeLeft = fee;
    for (const b of byContract.get(f.instrumentId) ?? []) {
      if (left.lte(0)) break;
      if (b.open.lte(0)) continue;
      const take = Decimal.min(left, b.open);
      b.open = b.open.minus(take);
      left = left.minus(take);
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
  /** Put premium + call premium − buy-backs + share leg. */
  total: string;
  sales: number;
  assigned: number;
  calledAway: number;
  expired: number;
}

/** Where the run's realised result came from (N408). */
export function wheelAttribution(
  sales: readonly Pick<WheelSaleRecord, 'right' | 'premium' | 'closeCost' | 'sharePl' | 'status'>[],
): WheelAttribution {
  let put = ZERO;
  let call = ZERO;
  let buy = ZERO;
  let share = ZERO;
  for (const s of sales) {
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
    total: cents(put.plus(call).minus(buy).plus(share)),
    sales: sales.length,
    assigned: count('assigned'),
    calledAway: count('called_away'),
    expired: count('expired'),
  };
}
