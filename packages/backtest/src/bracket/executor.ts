import type { Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import type { BracketBook } from './book';
import { averageEntry, type BookFill, type FillAt } from './book';
import { LedgerError, type BracketCosts } from './ledger';
import { tickFor } from './sizing';

/**
 * N1005 (ADR 0266), Phase 3a-4: the exits of a bracket back test and the order they run in on
 * each bar (spec v0.3 sections 2, 3, 3.1, 5.1 and 7; D3, D5, requirements 1, 2 and 4;
 * clarifications B, C and E).
 *
 * Every position has a protective stop from the moment of its first fill, working on every bar
 * outside Check Exit (F1). It may also have a one-time profit-take, a trailing level that only
 * rises, and a liquidation that is due (the scheduled exit, set by 3a-5). Each bar runs in a
 * fixed order:
 *
 * 1. Known opening events: a due or carried liquidation, then a stop crossed at the open, then an
 *    entry marketable at the open (and its stop, if the open is already through it), then a
 *    profit-take marketable at the open.
 * 2. Unresolved events inside the bar: the stop before the profit-take (stop first); an intrabar
 *    entry, then its stop; an intrabar entry's profit-take waits for the next bar.
 * 3. The bar's end: the unfilled entry is canceled; a new trailing level applies from the next bar.
 *
 * All fills of a stock on a bar share one volume pool. A triggered stop that the pool can't fill
 * in full keeps liquidating from the next bar's open (clarification B): the trigger is final,
 * the profit-take is canceled and the trail stops moving.
 */

export type ExitReason = 'protective_stop' | 'trailing_stop' | 'profit_take' | 'scheduled_exit';

/** Bars where a fill relied on an ordering assumption, or on the volume pool (section 3). */
export interface ExecutionCounts {
  intrabarCollision: number;
  intrabarEntryStop: number;
  targetDeferred: number;
  /** A triggered stop the pool couldn't fill in full (clarification C). */
  volumeCapCarry: number;
  /** Bars a triggered or due liquidation was carried past, with its shares (clarification B). */
  liquidationCarry: number;
  liquidationCarryShares: number;
  /** A due scheduled exit whose bar was missing or incomplete (clarification D). */
  scheduledDelayed: number;
}

export interface ExecutorSettings {
  costs: BracketCosts;
  maxVolumePct: Decimal;
  minShares: number;
  profitTake?: { divisor: number; atR: Decimal } | undefined;
  /** Whether the rules have a trailing stop (it starts after the profit-take filled, D5). */
  trail: boolean;
}

interface Liquidation {
  reason: ExitReason;
  /** When it was triggered or fell due, for the delay in bars. */
  since: string;
  bars: number;
}

/** What a position's exits are doing. */
export interface PositionExits {
  instrumentId: string;
  /** The frozen stop S. */
  initialStop: Decimal;
  /** The level the stop works at on this bar: S, or a higher trailing level (never lower). */
  stop: Decimal;
  /** A trailing level computed after a bar, applied from the next (D6). */
  pendingStop?: Decimal | undefined;
  /** R₀ per share (average fill − S); undefined when R is unavailable (D3). */
  riskPerShare?: Decimal | undefined;
  profitTake?:
    | {
        target: Decimal;
        shares: Decimal;
        filled: Decimal;
        /** The first bar start it may fill on (requirement 1). */
        activeFrom: string;
      }
    | undefined;
  /** The profit-take filled completely: the trail may move (D5). */
  trailActive: boolean;
  liquidation?: Liquidation | undefined;
  /** Shares sold by reason, for the trade record. */
  sold: Map<ExitReason, Decimal>;
  closed: boolean;
}

const zero = () => new Decimal(0);

/** A fill price and the price before slippage (equal for a limit). */
interface Priced {
  price: Decimal;
  base: Decimal;
}

export class BracketExecutor {
  readonly exits = new Map<string, PositionExits>();
  readonly counts: ExecutionCounts = {
    intrabarCollision: 0,
    intrabarEntryStop: 0,
    targetDeferred: 0,
    volumeCapCarry: 0,
    liquidationCarry: 0,
    liquidationCarryShares: 0,
    scheduledDelayed: 0,
  };
  /** Closed positions' exit records, in the order they closed. */
  readonly closed: PositionExits[] = [];

  constructor(
    readonly book: BracketBook,
    private readonly settings: ExecutorSettings,
  ) {}

  /**
   * Marks a position's liquidation due (the scheduled exit, section 7): it sells at the next
   * bar's open, ahead of everything else on that bar. A liquidation already under way keeps its
   * reason.
   */
  liquidate(instrumentId: string, reason: ExitReason, at: string): void {
    const x = this.exits.get(instrumentId);
    if (!x || x.closed || x.liquidation) return;
    x.liquidation = { reason, since: at, bars: 0 };
    x.profitTake = undefined;
  }

  /**
   * D6: a trailing level computed from a completed bar. It applies from the next bar, only once
   * the profit-take has filled, never below the current stop, and never while liquidating.
   */
  raiseStop(instrumentId: string, level: Decimal): void {
    const x = this.exits.get(instrumentId);
    if (!x || x.closed || x.liquidation || !this.settings.trail || !x.trailActive) return;
    const floor = Decimal.max(x.pendingStop ?? x.stop, x.initialStop);
    if (level.gt(floor)) x.pendingStop = level;
  }

  /** The bar is missing for a stock: its entry expires (H1) and due liquidations wait. */
  missingBar(instrumentId: string, slotStart: number): void {
    this.book.missingBar(instrumentId, slotStart);
    const x = this.exits.get(instrumentId);
    if (x?.liquidation) {
      x.liquidation.bars += 1;
      if (x.liquidation.reason === 'scheduled_exit') this.counts.scheduledDelayed += 1;
    }
  }

  /** Runs one bar of one stock through the section 3 order. Returns the bar's fills. */
  bar(instrumentId: string, bar: Bar): BookFill[] {
    const before = this.book.fills.length;
    const held = this.exits.get(instrumentId);
    // A trailing level from the last bar applies now, never lowering the stop.
    if (held?.pendingStop && !held.closed) {
      if (held.pendingStop.gt(held.stop)) held.stop = held.pendingStop;
      held.pendingStop = undefined;
    }

    // 1. Known opening events.
    if (held && !held.closed) this.openingExits(held, bar);
    const entry = this.book.entryAtOpen(instrumentId, bar);
    if (entry) this.protectNewFill(instrumentId, bar, entry.at);
    const x = this.exits.get(instrumentId);
    if (x && !x.closed && entry && bar.open.lte(x.stop))
      this.trigger(x, bar, this.slipped(bar.open), 'open');
    if (x && !x.closed && !x.liquidation) this.profitAtOpen(x, bar);

    // 2. Unresolved events inside the bar.
    if (x && !x.closed && !x.liquidation) this.intrabarExits(x, bar);
    const late = this.book.entryIntrabar(instrumentId, bar);
    if (late) {
      const y = this.protectNewFill(instrumentId, bar, late.at);
      if (!y.closed && bar.low.lte(y.stop)) {
        this.counts.intrabarEntryStop += 1;
        this.trigger(y, bar, this.stopFill(y.stop, bar), 'intrabar');
      }
      if (!y.closed && !y.liquidation && y.profitTake && bar.high.gte(y.profitTake.target))
        this.counts.targetDeferred += 1;
    }

    // 3. The bar's end.
    this.book.endOfBar(instrumentId, bar);
    const z = this.exits.get(instrumentId);
    if (z && !z.closed) {
      z.profitTake = z.profitTake && this.resized(z);
      if (z.liquidation && this.book.sharesHeld(instrumentId).gt(0)) {
        this.counts.liquidationCarry += 1;
        this.counts.liquidationCarryShares += this.book.sharesHeld(instrumentId).toNumber();
      }
    }
    this.assertCovered(instrumentId);
    return this.book.fills.slice(before);
  }

  private openingExits(x: PositionExits, bar: Bar): void {
    // A due or carried liquidation sells at the open first (clarification E, precedence 1).
    if (x.liquidation) {
      if (x.liquidation.reason === 'scheduled_exit' && (bar.partsMissing ?? 0) > 0) {
        // D: an incomplete bar's open may not be the real opening price: wait for a complete one.
        x.liquidation.bars += 1;
        this.counts.scheduledDelayed += 1;
        // The stop still protects the shares meanwhile, as a stop.
        if (bar.low.lte(x.stop)) {
          x.liquidation = undefined;
          this.trigger(
            x,
            bar,
            this.stopFill(x.stop, bar),
            bar.open.lte(x.stop) ? 'open' : 'intrabar',
          );
        }
        return;
      }
      this.sell(x, bar, this.slipped(bar.open), x.liquidation.reason, 'open');
      return;
    }
    // A stop already crossed at the open (a gap stop): fills at the open less slippage.
    if (bar.open.lte(x.stop)) this.trigger(x, bar, this.slipped(bar.open), 'open');
  }

  private profitAtOpen(x: PositionExits, bar: Bar): void {
    const p = x.profitTake;
    if (!p || bar.start < p.activeFrom || !bar.open.gte(p.target)) return;
    // A limit sells at the open when the open is at or above it: never below the limit.
    this.sellProfit(x, bar, { price: bar.open, base: bar.open }, 'open');
  }

  private intrabarExits(x: PositionExits, bar: Bar): void {
    const p = x.profitTake;
    const targetHit = !!p && bar.start >= p.activeFrom && bar.high.gte(p.target);
    if (bar.low.lte(x.stop)) {
      // Stop first: the profit-take does not fill on a bar that also reached the stop.
      if (targetHit) this.counts.intrabarCollision += 1;
      this.trigger(x, bar, this.stopFill(x.stop, bar), 'intrabar');
      return;
    }
    if (targetHit && p) this.sellProfit(x, bar, { price: p.target, base: p.target }, 'intrabar');
  }

  /** A new entry fill: the position gets its stop at S at once, and its profit-take (D5). */
  private protectNewFill(instrumentId: string, bar: Bar, at: FillAt): PositionExits {
    const pos = this.book.positions.get(instrumentId);
    if (!pos) throw new LedgerError(`a fill on ${instrumentId} with no position`);
    let x = this.exits.get(instrumentId);
    if (!x || x.closed) {
      x = {
        instrumentId,
        initialStop: pos.stop,
        stop: pos.stop,
        trailActive: false,
        sold: new Map(),
        closed: false,
      };
      this.exits.set(instrumentId, x);
    }
    const avg = averageEntry(pos);
    const r = avg.minus(pos.stop);
    x.riskPerShare = r.gt(0) ? r : undefined;
    const pt = this.settings.profitTake;
    if (pt && x.riskPerShare && pos.bought.gte(this.settings.minShares)) {
      const raw = avg.plus(x.riskPerShare.times(pt.atR));
      const tick = tickFor(raw);
      const shares = pos.bought.div(pt.divisor).floor();
      if (shares.gt(0))
        x.profitTake = {
          // Rounded up to a tick, so the limit is never below entry + atR × R₀.
          target: raw.div(tick).ceil().times(tick),
          shares,
          filled: zero(),
          // Requirement 1: an intrabar fill's target starts on the next bar; an open fill's now.
          activeFrom: at === 'open' ? bar.start : bar.end,
        };
    } else x.profitTake = undefined;
    return x;
  }

  /** A stop is hit: it sells what the pool allows now, and the rest keeps liquidating. */
  private trigger(x: PositionExits, bar: Bar, price: Priced, at: FillAt): void {
    const reason: ExitReason = x.stop.gt(x.initialStop) ? 'trailing_stop' : 'protective_stop';
    x.liquidation ??= { reason, since: bar.start, bars: 0 };
    x.profitTake = undefined;
    this.sell(x, bar, price, x.liquidation.reason, at);
    if (!x.closed) this.counts.volumeCapCarry += 1;
  }

  private sellProfit(x: PositionExits, bar: Bar, price: Priced, at: FillAt): void {
    const p = x.profitTake;
    if (!p) return;
    const want = Decimal.min(p.shares.minus(p.filled), this.book.sharesHeld(x.instrumentId));
    const got = this.sellShares(x, bar, want, price, 'profit_take', at);
    p.filled = p.filled.plus(got);
    if (p.filled.gte(p.shares)) {
      x.profitTake = undefined;
      x.trailActive = true;
    }
  }

  private sell(x: PositionExits, bar: Bar, price: Priced, reason: ExitReason, at: FillAt): void {
    this.sellShares(x, bar, this.book.sharesHeld(x.instrumentId), price, reason, at);
  }

  private sellShares(
    x: PositionExits,
    bar: Bar,
    want: Decimal,
    price: Priced,
    reason: ExitReason,
    at: FillAt,
  ): Decimal {
    const got = this.book.takePool(x.instrumentId, bar, want);
    if (got.lte(0)) return got;
    this.book.sell(x.instrumentId, got, price.price, price.base, bar.start, reason, at);
    x.sold.set(reason, (x.sold.get(reason) ?? zero()).plus(got));
    if (this.book.sharesHeld(x.instrumentId).isZero()) {
      x.closed = true;
      x.liquidation = undefined;
      x.profitTake = undefined;
      this.exits.delete(x.instrumentId);
      this.closed.push(x);
      // Requirement 4: protection closed the position; the rest of its entry is canceled.
      this.book.cancelEntry(x.instrumentId, 'closed_by_protection');
    }
    return got;
  }

  /** The profit-take never covers more shares than are held (section 8). */
  private resized(x: PositionExits): PositionExits['profitTake'] {
    const p = x.profitTake;
    if (!p) return undefined;
    const held = this.book.sharesHeld(x.instrumentId);
    const open = p.shares.minus(p.filled);
    if (open.gt(held)) p.shares = p.filled.plus(held);
    return p.shares.gt(p.filled) ? p : undefined;
  }

  private assertCovered(instrumentId: string): void {
    const x = this.exits.get(instrumentId);
    if (!x?.profitTake) return;
    const open = x.profitTake.shares.minus(x.profitTake.filled);
    if (open.gt(this.book.sharesHeld(instrumentId)))
      throw new LedgerError(`${instrumentId}: exits cover ${open} with fewer held`);
  }

  /** A stop's fill: the stop, or the open if the bar gapped through it, less slippage. */
  private stopFill(stop: Decimal, bar: Bar): Priced {
    return this.slipped(Decimal.min(stop, bar.open));
  }

  /** A sale at `base` less the run's slippage: the price, and the base for attribution. */
  private slipped(base: Decimal): Priced {
    return {
      price: base.times(new Decimal(1).minus(this.settings.costs.slippageBps.div(10_000))),
      base,
    };
  }
}
