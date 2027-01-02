import Decimal from 'decimal.js';

/**
 * N1005 (ADR 0266), Phase 3a-2: the cash ledger of a bracket back test (spec v0.3 sections 4,
 * 4.1 and 8). It keeps total, reserved and available cash apart, holds a reservation for each
 * working entry's unfilled shares, and checks itself after every event: a broken check throws,
 * and the run fails. It is never a warning.
 */

/** The run's costs (pinned by the rules, O1). */
export interface BracketCosts {
  commissionPerShare: Decimal;
  commissionMin: Decimal;
  slippageBps: Decimal;
}

export function bracketCosts(c: {
  commissionPerShare: string;
  commissionMin: string;
  slippageBps: string;
}): BracketCosts {
  return {
    commissionPerShare: new Decimal(c.commissionPerShare),
    commissionMin: new Decimal(c.commissionMin),
    slippageBps: new Decimal(c.slippageBps),
  };
}

/**
 * The commission on one fill of `shares`: the engine's rule (shares × per share, at least the
 * minimum), and nothing when both are zero. Never rounded, so many small partial fills add up
 * exactly (S4: 33 + 67 shares at $0.0035 = $0.1155 + $0.2345 = $0.35).
 */
export function commissionFor(shares: Decimal, costs: BracketCosts): Decimal {
  if (shares.lte(0)) return new Decimal(0);
  if (costs.commissionPerShare.isZero() && costs.commissionMin.isZero()) return new Decimal(0);
  return Decimal.max(shares.times(costs.commissionPerShare), costs.commissionMin);
}

/**
 * O2: what a working entry of `shares` at the maximum entry price U holds back:
 * shares × U + the commission allowance + shares × U × slippageBps ÷ 10,000.
 * An allowance, never a charge: costs come only from the simulated fills.
 */
export function reservationFor(shares: Decimal, maxEntry: Decimal, costs: BracketCosts): Decimal {
  if (shares.lte(0)) return new Decimal(0);
  const notional = shares.times(maxEntry);
  return notional
    .plus(commissionFor(shares, costs))
    .plus(notional.times(costs.slippageBps).div(10_000));
}

export class LedgerError extends Error {
  constructor(message: string) {
    super(`Ledger check failed: ${message}. Nothing was reported.`);
    this.name = 'LedgerError';
  }
}

interface Reservation {
  instrumentId: string;
  maxEntry: Decimal;
  /** Shares still unfilled and working. */
  open: Decimal;
  amount: Decimal;
}

interface Holding {
  shares: Decimal;
  /** Shares bought and sold over the position's life, for the share check. */
  bought: Decimal;
  sold: Decimal;
}

/** One ledger event, kept for the run's report and for the tests. */
export type LedgerEvent =
  | { kind: 'reserve'; orderId: string; shares: string; amount: string }
  | {
      kind: 'buy';
      orderId: string;
      shares: string;
      price: string;
      commission: string;
      slippage: string;
    }
  | {
      kind: 'sell';
      instrumentId: string;
      shares: string;
      price: string;
      commission: string;
      slippage: string;
    }
  | { kind: 'release'; orderId: string; shares: string; amount: string; reason: string };

export class BracketLedger {
  private cash: Decimal;
  private readonly start: Decimal;
  private bought = new Decimal(0);
  private sold = new Decimal(0);
  private fees = new Decimal(0);
  private slippageTotal = new Decimal(0);
  private readonly reservations = new Map<string, Reservation>();
  private readonly holdings = new Map<string, Holding>();
  readonly events: LedgerEvent[] = [];

  constructor(
    initialCash: Decimal.Value,
    private readonly costs: BracketCosts,
  ) {
    // The schema refuses these settings too; this keeps a hand-built call from failing later.
    if (!costs.commissionMin.isZero())
      throw new LedgerError(
        `a minimum commission per fill (${costs.commissionMin}) isn't supported: each partial ` +
          'fill would owe it again, which the reservation for the open shares cannot cover',
      );
    this.start = new Decimal(initialCash);
    this.cash = this.start;
  }

  /** Total cash: after every fill's actual cost or proceeds. */
  get totalCash(): Decimal {
    return this.cash;
  }

  /** The sum of the open reservations: part of total cash, never added to it. */
  get reservedCash(): Decimal {
    let r = new Decimal(0);
    for (const x of this.reservations.values()) r = r.plus(x.amount);
    return r;
  }

  /** Total cash less reserved cash: what sizing and new reservations may use. */
  get availableCash(): Decimal {
    return this.cash.minus(this.reservedCash);
  }

  /** Explicit commissions and fees charged so far. */
  get commissions(): Decimal {
    return this.fees;
  }

  /** Modelled slippage in the fill prices, for attribution only (never charged again). */
  get slippage(): Decimal {
    return this.slippageTotal;
  }

  sharesHeld(instrumentId: string): Decimal {
    return this.holdings.get(instrumentId)?.shares ?? new Decimal(0);
  }

  reservation(orderId: string): Decimal {
    return this.reservations.get(orderId)?.amount ?? new Decimal(0);
  }

  /** Equity: total cash plus held shares at `closes`. Reserved cash is inside total cash. */
  equity(closes: (instrumentId: string) => Decimal | undefined): Decimal {
    let e = this.cash;
    for (const [id, h] of this.holdings) {
      if (h.shares.isZero()) continue;
      const c = closes(id);
      if (c === undefined) throw new LedgerError(`no close to value ${id}`);
      e = e.plus(h.shares.times(c));
    }
    return e;
  }

  /** Reserves a working entry's full planned shares at U (O2). Refused beyond available cash. */
  reserve(orderId: string, instrumentId: string, shares: Decimal, maxEntry: Decimal): Decimal {
    if (this.reservations.has(orderId)) throw new LedgerError(`order ${orderId} reserved twice`);
    const amount = reservationFor(shares, maxEntry, this.costs);
    if (amount.gt(this.availableCash))
      throw new LedgerError(
        `order ${orderId} needs ${amount} but only ${this.availableCash} is available`,
      );
    this.reservations.set(orderId, { instrumentId, maxEntry, open: shares, amount });
    this.events.push({
      kind: 'reserve',
      orderId,
      shares: shares.toString(),
      amount: amount.toString(),
    });
    this.check();
    return amount;
  }

  /**
   * A fill of a reserved entry. The filled shares' part of the reservation is released and the
   * fill's actual cost is debited; the unfilled shares keep theirs (requirement 3). `base` is the
   * price before slippage, so the slippage in the fill can be reported (it is not charged again).
   */
  buy(orderId: string, shares: Decimal, price: Decimal, base: Decimal = price): void {
    const r = this.reservations.get(orderId);
    if (!r) throw new LedgerError(`fill for unreserved order ${orderId}`);
    if (shares.lte(0) || shares.gt(r.open))
      throw new LedgerError(`order ${orderId} fills ${shares} of ${r.open} open`);
    if (price.gt(r.maxEntry))
      throw new LedgerError(`order ${orderId} filled at ${price} above its limit ${r.maxEntry}`);
    const commission = commissionFor(shares, this.costs);
    const cost = shares.times(price).plus(commission);
    r.open = r.open.minus(shares);
    r.amount = reservationFor(r.open, r.maxEntry, this.costs);
    this.cash = this.cash.minus(cost);
    this.bought = this.bought.plus(shares.times(price));
    this.fees = this.fees.plus(commission);
    const slip = price.minus(base).times(shares).abs();
    this.slippageTotal = this.slippageTotal.plus(slip);
    const h = this.holding(r.instrumentId);
    h.shares = h.shares.plus(shares);
    h.bought = h.bought.plus(shares);
    this.events.push({
      kind: 'buy',
      orderId,
      shares: shares.toString(),
      price: price.toString(),
      commission: commission.toString(),
      slippage: slip.toString(),
    });
    if (r.open.isZero()) this.reservations.delete(orderId);
    this.check();
  }

  /** Releases what is left of an entry's reservation: at expiry, cancel or the position closing. */
  release(orderId: string, reason: string): Decimal {
    const r = this.reservations.get(orderId);
    if (!r) return new Decimal(0);
    this.reservations.delete(orderId);
    this.events.push({
      kind: 'release',
      orderId,
      shares: r.open.toString(),
      amount: r.amount.toString(),
      reason,
    });
    this.check();
    return r.amount;
  }

  /** A sale of held shares; never more than are held. */
  sell(instrumentId: string, shares: Decimal, price: Decimal, base: Decimal = price): Decimal {
    const h = this.holdings.get(instrumentId);
    if (!h || shares.lte(0) || shares.gt(h.shares))
      throw new LedgerError(`sale of ${shares} ${instrumentId} with ${h?.shares ?? 0} held`);
    const commission = commissionFor(shares, this.costs);
    const proceeds = shares.times(price);
    this.cash = this.cash.plus(proceeds).minus(commission);
    this.sold = this.sold.plus(proceeds);
    this.fees = this.fees.plus(commission);
    const slip = base.minus(price).times(shares).abs();
    this.slippageTotal = this.slippageTotal.plus(slip);
    h.shares = h.shares.minus(shares);
    h.sold = h.sold.plus(shares);
    this.events.push({
      kind: 'sell',
      instrumentId,
      shares: shares.toString(),
      price: price.toString(),
      commission: commission.toString(),
      slippage: slip.toString(),
    });
    this.check();
    return proceeds.minus(commission);
  }

  /** Whether any reservation is still open, for the run's end. */
  get openReservations(): number {
    return this.reservations.size;
  }

  /**
   * Section 8 / clarification F, run after every event and at each bar's end:
   * total cash = start − buys + sales − fees; 0 ≤ reserved ≤ total cash;
   * shares bought = shares sold + shares held, for every stock.
   */
  check(): void {
    const expected = this.start.minus(this.bought).plus(this.sold).minus(this.fees);
    if (!expected.eq(this.cash)) throw new LedgerError(`cash ${this.cash} is not ${expected}`);
    const reserved = this.reservedCash;
    if (reserved.isNegative()) throw new LedgerError(`reserved cash ${reserved} is negative`);
    if (reserved.gt(this.cash))
      throw new LedgerError(`reserved ${reserved} is more than cash ${this.cash}`);
    for (const [id, h] of this.holdings) {
      if (h.shares.isNegative()) throw new LedgerError(`${id} holds ${h.shares} shares`);
      if (!h.bought.eq(h.sold.plus(h.shares)))
        throw new LedgerError(`${id}: ${h.bought} bought is not ${h.sold} sold + ${h.shares} held`);
    }
    for (const [id, r] of this.reservations)
      if (r.open.lte(0))
        throw new LedgerError(`order ${id} keeps a reservation with no shares open`);
  }

  private holding(instrumentId: string): Holding {
    let h = this.holdings.get(instrumentId);
    if (!h) {
      h = { shares: new Decimal(0), bought: new Decimal(0), sold: new Decimal(0) };
      this.holdings.set(instrumentId, h);
    }
    return h;
  }
}
