import type { Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import type { BracketLedger } from './ledger';
import { LedgerError } from './ledger';

/**
 * N1005 (ADR 0266), Phase 3a-3: the entry lifecycle of a bracket back test (spec v0.3
 * section 1, D1, D2, requirement 3). One buy limit at U per signal, working on the next
 * eligible bar only. What the bar's volume pool can't fill is canceled at that bar's end and
 * its reservation released. Every filled share opens (or adds to) the stock's position.
 *
 * The volume pool belongs to the book, one per stock per bar (clarification C), so the
 * protective exits of 3a-4 draw on the same shares and never reuse them.
 */

/** How an entry order ended. */
export type EntryEnd =
  | 'filled'
  /** Part filled; the rest was canceled at the bar's end (D1, D2). */
  | 'partial'
  /** Nothing filled on its bar: U not reached, or the pool was empty (A3, L3). */
  | 'expired'
  /** Its only eligible bar is missing (H1). */
  | 'no_bar'
  /** The stock left the point-in-time group before the fill (A8). */
  | 'left_group'
  /** Protection closed the position while the rest still worked (requirement 4, B6). */
  | 'closed_by_protection';

/** When a fill happened inside its bar: at the open (a known event) or later (timing unknown). */
export type FillAt = 'open' | 'intrabar';

export interface BookFill {
  orderId: string;
  instrumentId: string;
  time: string;
  side: 'buy' | 'sell';
  shares: Decimal;
  price: Decimal;
  /** The price before slippage (equal to `price` for a limit), for attribution. */
  base: Decimal;
  at: FillAt;
  /** Why a sale was made (3a-4, 3a-5). */
  reason?: string;
}

export interface EntryOrder {
  id: string;
  instrumentId: string;
  /** The frozen stop S and the maximum entry U. */
  stop: Decimal;
  maxEntry: Decimal;
  shares: Decimal;
  filled: Decimal;
  /** Epoch ms of the confirmation close: the order works on the first bar starting at or after it. */
  placedAt: number;
  /** The bar it works on, once seen. */
  barStart?: string;
  status: 'working' | EntryEnd;
}

/** A stock's open position, from its entry fills. */
export interface BookPosition {
  instrumentId: string;
  entryId: string;
  shares: Decimal;
  /** Shares bought over the position's life and their cost, for the average entry. */
  bought: Decimal;
  cost: Decimal;
  stop: Decimal;
  /** Shares sold and their proceeds before commission. */
  sold: Decimal;
  proceeds: Decimal;
  /** Whether the first fill was at the open of its bar (a known event, section 3 step 3). */
  firstAt: FillAt;
  openedAt: string;
}

export class BracketBook {
  private readonly entries = new Map<string, EntryOrder>();
  private readonly pools = new Map<string, Decimal>();
  readonly positions = new Map<string, BookPosition>();
  readonly fills: BookFill[] = [];
  /** Every order's final state, in the order they ended. */
  readonly ended: EntryOrder[] = [];
  /** Positions closed, in order. */
  readonly closedPositions: BookPosition[] = [];

  constructor(
    readonly ledger: BracketLedger,
    private readonly maxVolumePct: Decimal,
  ) {}

  /** The entry still working on a stock, if any. */
  workingEntry(instrumentId: string): EntryOrder | undefined {
    for (const e of this.entries.values()) if (e.instrumentId === instrumentId) return e;
    return undefined;
  }

  /** Whether a new confirmation may place an entry: not while one works or the stock is held. */
  canEnter(instrumentId: string): boolean {
    return !this.workingEntry(instrumentId) && !this.positions.has(instrumentId);
  }

  /** Places a buy limit at U for `shares` and reserves for it (O2). */
  place(x: {
    id: string;
    instrumentId: string;
    stop: Decimal;
    maxEntry: Decimal;
    shares: Decimal;
    placedAt: number;
  }): EntryOrder {
    if (!this.canEnter(x.instrumentId))
      throw new LedgerError(`a second entry on ${x.instrumentId} while one works or is held`);
    this.ledger.reserve(x.id, x.instrumentId, x.shares, x.maxEntry);
    const order: EntryOrder = { ...x, filled: new Decimal(0), status: 'working' };
    this.entries.set(x.id, order);
    return order;
  }

  /**
   * Shares still free in this stock's volume pool on this bar: the volume cap, rounded down,
   * less every fill of the stock on the bar so far, buys and sells alike (clarification C).
   */
  poolLeft(instrumentId: string, bar: Bar): Decimal {
    const key = `${instrumentId}@${bar.start}`;
    let left = this.pools.get(key);
    if (left === undefined) {
      left = bar.volume.times(this.maxVolumePct).div(100).floor();
      this.pools.set(key, left);
    }
    return left;
  }

  /** Takes up to `wanted` shares from the bar's pool; returns what it got. */
  takePool(instrumentId: string, bar: Bar, wanted: Decimal): Decimal {
    const left = this.poolLeft(instrumentId, bar);
    const got = Decimal.min(left, wanted);
    this.pools.set(`${instrumentId}@${bar.start}`, left.minus(got));
    return got;
  }

  /**
   * Section 3, step 1: an entry marketable at the open fills there first (a known event).
   * Returns the fill, if any. Call before anything unresolved in the bar.
   */
  entryAtOpen(instrumentId: string, bar: Bar): BookFill | undefined {
    const e = this.entryFor(instrumentId, bar);
    if (!e || !bar.open.lte(e.maxEntry)) return undefined;
    return this.fillEntry(e, bar, bar.open, 'open');
  }

  /**
   * Section 3, step 3: an entry the bar trades down through after the open fills at U (timing
   * inside the bar unknown). Only when it did not fill at the open.
   */
  entryIntrabar(instrumentId: string, bar: Bar): BookFill | undefined {
    const e = this.entryFor(instrumentId, bar);
    if (!e || e.filled.gt(0) || bar.open.lte(e.maxEntry) || !bar.low.lte(e.maxEntry))
      return undefined;
    return this.fillEntry(e, bar, e.maxEntry, 'intrabar');
  }

  /** At the bar's end (D1): what is left of the entry that worked on it is canceled. */
  endOfBar(instrumentId: string, bar: Bar): void {
    const e = this.workingEntry(instrumentId);
    if (!e || e.barStart !== bar.start) return;
    this.end(e, e.filled.gt(0) ? 'partial' : 'expired');
  }

  /**
   * H1: the stock has no bar where its entry should work (the slot ending at `slotEnd`). The
   * entry expires unfilled: it never carries into a later bar.
   */
  missingBar(instrumentId: string, slotStart: number): void {
    const e = this.workingEntry(instrumentId);
    if (e && !e.barStart && e.placedAt <= slotStart) this.end(e, 'no_bar');
  }

  /** Cancels a stock's working entry: it left the group (A8) or protection closed it (B6). */
  cancelEntry(instrumentId: string, reason: 'left_group' | 'closed_by_protection'): void {
    const e = this.workingEntry(instrumentId);
    if (e) this.end(e, e.filled.gt(0) && reason === 'left_group' ? 'partial' : reason);
  }

  /** Shares held of a stock. */
  sharesHeld(instrumentId: string): Decimal {
    return this.positions.get(instrumentId)?.shares ?? new Decimal(0);
  }

  /**
   * A sale of held shares (3a-4's exits), through the ledger. `base` is the price before
   * slippage, for attribution. The position ends when no shares are left.
   */
  sell(
    instrumentId: string,
    shares: Decimal,
    price: Decimal,
    base: Decimal,
    time: string,
    reason: string,
    at: FillAt,
  ): BookFill {
    const p = this.positions.get(instrumentId);
    if (!p || shares.lte(0) || shares.gt(p.shares))
      throw new LedgerError(`sale of ${shares} ${instrumentId} with ${p?.shares ?? 0} held`);
    this.ledger.sell(instrumentId, shares, price, base);
    p.shares = p.shares.minus(shares);
    p.sold = p.sold.plus(shares);
    p.proceeds = p.proceeds.plus(shares.times(price));
    const fill: BookFill = {
      orderId: p.entryId,
      instrumentId,
      time,
      side: 'sell',
      shares,
      price,
      base,
      at,
      reason,
    };
    this.fills.push(fill);
    if (p.shares.isZero()) {
      this.positions.delete(instrumentId);
      this.closedPositions.push(p);
    }
    return fill;
  }

  private entryFor(instrumentId: string, bar: Bar): EntryOrder | undefined {
    const e = this.workingEntry(instrumentId);
    if (!e) return undefined;
    const start = Date.parse(bar.start);
    if (start < e.placedAt) return undefined;
    if (e.barStart === undefined) e.barStart = bar.start;
    // D1: the next eligible bar only.
    return e.barStart === bar.start ? e : undefined;
  }

  private fillEntry(e: EntryOrder, bar: Bar, price: Decimal, at: FillAt): BookFill | undefined {
    const shares = this.takePool(e.instrumentId, bar, e.shares.minus(e.filled));
    if (shares.lte(0)) return undefined;
    this.ledger.buy(e.id, shares, price);
    e.filled = e.filled.plus(shares);
    const fill: BookFill = {
      orderId: e.id,
      instrumentId: e.instrumentId,
      time: bar.start,
      side: 'buy',
      shares,
      price,
      base: price,
      at,
    };
    this.fills.push(fill);
    const p = this.positions.get(e.instrumentId);
    if (p) {
      p.shares = p.shares.plus(shares);
      p.bought = p.bought.plus(shares);
      p.cost = p.cost.plus(shares.times(price));
    } else
      this.positions.set(e.instrumentId, {
        instrumentId: e.instrumentId,
        entryId: e.id,
        shares,
        bought: shares,
        cost: shares.times(price),
        stop: e.stop,
        sold: new Decimal(0),
        proceeds: new Decimal(0),
        firstAt: at,
        openedAt: bar.start,
      });
    if (e.filled.eq(e.shares)) this.end(e, 'filled');
    return fill;
  }

  private end(e: EntryOrder, status: EntryEnd): void {
    e.status = status;
    this.entries.delete(e.id);
    this.ledger.release(e.id, status);
    this.ended.push(e);
  }
}

/** The average entry fill of a position (section 5: R₀ = average fill − S). */
export function averageEntry(p: Pick<BookPosition, 'bought' | 'cost'>): Decimal {
  return p.cost.div(p.bought);
}
