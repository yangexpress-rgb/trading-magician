import { nyDate, tradingDays, type Bar, type BracketExecution } from '@tm/domain';
import { expectedSlots } from '../intraday-quality';
import Decimal from 'decimal.js';
import { BracketBook, type BookFill } from './book';
import { BracketExecutor, type ExecutionCounts } from './executor';
import { BracketLedger, bracketCosts } from './ledger';
import { scheduledExitDue } from './schedule';
import { bracketShares, maxEntryPrice, type SizingBind, type SizingProblem } from './sizing';
import { bracketTrade, rStats, type BracketTrade, type RStats } from './trades';

/**
 * N1005 (ADR 0266), Phase 3a-5: a bracket back test over hourly bars, from signals to trades.
 * It steps through the exchange calendar's hourly slots of every session of the run (9:30–10:00,
 * 10:00–11:00, …, to the close; 13:00 on an early close; none on a holiday), whatever bars the
 * stocks have, so a slot that every stock is missing still passes: a working entry expires on it
 * (H1, next bar only) and a due liquidation waits for the next bar that exists. On each slot:
 *
 * 1. cancels working entries of stocks that left the group (A8);
 * 2. runs each stock's bar through the executor, or tells it the bar is missing (H1, H2, M1);
 * 3. at the slot's close: checks the ledger (section 8), marks due scheduled exits (section 7,
 *    following Check Exit), asks for new trailing levels (D6, from the next bar), values the
 *    portfolio, and places the signals' entries in rank order, sized from that equity (D4).
 *
 * What decides a signal and its frozen stop, and the trailing level, is given by the caller
 * (`simulateBracket`, from the hourly features in features.ts). This file only executes. The same input always gives
 * the same output (H5).
 */

export interface BracketSignal {
  instrumentId: string;
  /** The frozen stop S for this entry. */
  stop: Decimal;
  /** Lower ranks are funded first (N764). */
  rank: number;
}

export interface BracketRunInput {
  bracket: BracketExecution;
  initialCash: Decimal.Value;
  /** The run's volume cap, in percent of a bar's volume. */
  maxVolumePct: Decimal.Value;
  /** Hourly bars by stock, in time order. */
  bars: ReadonlyMap<string, readonly Bar[]>;
  /**
   * The run's days. Their calendar slots are the clock; when absent, every trading day from the
   * first bar's day to the last bar's.
   */
  days?: readonly string[];
  /** The signals confirmed at a slot's close (epoch ms of the close). */
  /**
   * The signals confirmed at a slot's close (epoch ms of the close), in funding order. `canEnter`
   * says whether a stock may start a cycle now (not held, no working entry).
   */
  signals: (
    closeAt: number,
    canEnter: (instrumentId: string) => boolean,
  ) => readonly BracketSignal[];
  /** Check Exit: whether exits are decided at this close (F1); every close when absent. */
  checkExit?: (closeAt: number) => boolean;
  /** Whether a stock is in the point-in-time group on a day; always when absent. */
  inGroup?: (instrumentId: string, day: string) => boolean;
  /** A trailing level for a held stock from its bars so far; none when absent. Asked only after a complete bar of that stock. */
  trailLevel?: (instrumentId: string, barsSoFar: readonly Bar[]) => Decimal | undefined;
  maxOrderNotional?: Decimal.Value | undefined;
  maxExposure?: Decimal.Value | undefined;
}

export interface BracketDecision {
  time: string;
  instrumentId: string;
  outcome: 'placed' | 'cycle_open' | SizingProblem;
  shares: string;
  planned: string;
  binding: SizingBind | null;
  maxEntry: string;
  stop: string;
  equity: string;
}

export interface BracketRunResult {
  trades: BracketTrade[];
  stats: RStats;
  counts: ExecutionCounts;
  decisions: BracketDecision[];
  entries: { id: string; instrumentId: string; status: string; shares: string; filled: string }[];
  equity: {
    time: string;
    equity: string;
    totalCash: string;
    reservedCash: string;
    /** Held shares at their last close. */
    exposure: string;
  }[];
  /** Every fill, in order. */
  fills: readonly BookFill[];
  /** Bars on no calendar slot of the run (outside the session, or not on a slot's start): not traded. */
  offCalendarBars: number;
  /** Trailing levels not taken because the bar they came from was incomplete (partsMissing). */
  trailIncompleteSkipped: number;
  /** Slots a held stock had no bar in, so no trailing level was asked for. */
  trailMissingSkipped: number;
  /** What is still held when the bars run out, at its last close. */
  held: { instrumentId: string; shares: string; lastClose: string }[];
  totals: { commissions: string; slippage: string; finalEquity: string };
}

export function runBracket(input: BracketRunInput): BracketRunResult {
  const b = input.bracket;
  const costs = bracketCosts(b.costs);
  const ledger = new BracketLedger(input.initialCash, costs);
  const maxVolumePct = new Decimal(input.maxVolumePct);
  const book = new BracketBook(ledger, maxVolumePct);
  const ex = new BracketExecutor(book, {
    costs,
    maxVolumePct,
    minShares: b.entry.minShares,
    profitTake: b.protection.profitTake && {
      divisor: b.protection.profitTake.divisor,
      atR: new Decimal(b.protection.profitTake.atR),
    },
    trail: !!b.protection.trail,
  });
  const ratio = new Decimal(b.entry.maxEntryRatio);
  const riskPct = new Decimal(b.sizing.riskPct);
  const maxOrder = input.maxOrderNotional ? new Decimal(input.maxOrderNotional) : undefined;
  const maxExposure = input.maxExposure ? new Decimal(input.maxExposure) : undefined;

  // The clock: the calendar's hourly slots of the run's days, not the bars that happen to exist.
  const days =
    input.days ??
    (() => {
      let first: string | undefined;
      let last: string | undefined;
      for (const bars of input.bars.values())
        for (const bar of bars) {
          const day = nyDate(bar.start);
          if (!first || day < first) first = day;
          if (!last || day > last) last = day;
        }
      return first && last ? tradingDays(first, last) : [];
    })();
  const slots: [number, number][] = days.flatMap((day) => expectedSlots(day, '1h'));
  const slotEnd = new Map(slots);
  const byStart = new Map<number, Map<string, Bar>>();
  let offCalendarBars = 0;
  for (const [id, bars] of [...input.bars].sort(([a], [z]) => a.localeCompare(z)))
    for (const bar of bars) {
      const t = Date.parse(bar.start);
      if (!slotEnd.has(t)) {
        offCalendarBars += 1;
        continue;
      }
      let m = byStart.get(t);
      if (!m) byStart.set(t, (m = new Map()));
      m.set(id, bar);
    }
  let trailIncompleteSkipped = 0;
  let trailMissingSkipped = 0;
  const stocks = [...input.bars.keys()].sort();
  const lastClose = new Map<string, Decimal>();
  const seen = new Map<string, Bar[]>();
  const openedDay = new Map<string, string>();
  const decisions: BracketDecision[] = [];
  const equity: BracketRunResult['equity'] = [];
  let seq = 0;

  for (const [start, end] of slots) {
    const here = byStart.get(start) ?? new Map<string, Bar>();
    const day = nyDate(new Date(start).toISOString());
    // 1. A stock that left the group loses its working entry before it can fill (A8).
    if (input.inGroup)
      for (const id of stocks)
        if (book.workingEntry(id) && !input.inGroup(id, day)) book.cancelEntry(id, 'left_group');
    // 2. Each stock's bar, or its absence.
    const closeAt = end;
    for (const id of stocks) {
      const bar = here.get(id);
      if (!bar) {
        ex.missingBar(id, start);
        continue;
      }
      const heldBefore = book.positions.has(id);
      ex.bar(id, bar);
      if (!heldBefore && book.positions.has(id)) openedDay.set(id, nyDate(bar.start));
      lastClose.set(id, bar.close);
      push(seen, id, bar);
    }
    // 3. The slot's close.
    ledger.check();
    const checking = input.checkExit ? input.checkExit(closeAt) : true;
    for (const [id] of book.positions) {
      const entryDay = openedDay.get(id);
      if (checking && entryDay && scheduledExitDue(entryDay, closeAt, b.scheduledExit.sessions))
        ex.liquidate(id, 'scheduled_exit', new Date(closeAt).toISOString());
      // A trailing level comes only from this slot's own bar, and never from an incomplete one.
      const bar = here.get(id);
      if (!input.trailLevel) continue;
      if (!bar) {
        trailMissingSkipped += 1;
        continue;
      }
      if ((bar.partsMissing ?? 0) > 0) {
        trailIncompleteSkipped += 1;
        continue;
      }
      const level = input.trailLevel(id, seen.get(id) ?? []);
      if (level) ex.raiseStop(id, level);
    }
    const value = ledger.equity((id) => lastClose.get(id));
    // A slot no stock has a bar in moves no price: no equity point is made up for it.
    if (here.size > 0)
      equity.push({
        time: new Date(closeAt).toISOString(),
        equity: value.toString(),
        totalCash: ledger.totalCash.toString(),
        reservedCash: ledger.reservedCash.toString(),
        exposure: heldValue(book, lastClose).toString(),
      });
    const picks = [...input.signals(closeAt, (id) => book.canEnter(id))].sort(
      (a, z) => a.rank - z.rank || a.instrumentId.localeCompare(z.instrumentId),
    );
    for (const s of picks) {
      const maxEntry = maxEntryPrice(s.stop, ratio);
      const base = {
        time: new Date(closeAt).toISOString(),
        instrumentId: s.instrumentId,
        maxEntry: maxEntry.toString(),
        stop: s.stop.toString(),
        equity: value.toString(),
      };
      if (!book.canEnter(s.instrumentId)) {
        decisions.push({
          ...base,
          outcome: 'cycle_open',
          shares: '0',
          planned: '0',
          binding: null,
        });
        continue;
      }
      const used = exposureUsed(book, lastClose);
      const size = bracketShares({
        equity: value,
        maxEntry,
        stop: s.stop,
        riskPct,
        minShares: b.entry.minShares,
        available: ledger.availableCash,
        costs,
        maxOrderNotional: maxOrder,
        maxExposure,
        exposureUsed: used,
      });
      decisions.push({
        ...base,
        outcome: size.problem ?? 'placed',
        shares: size.shares.toString(),
        planned: size.planned.toString(),
        binding: size.problem === 'no_risk' ? null : size.binding,
      });
      if (size.problem) continue;
      seq += 1;
      book.place({
        id: `e${seq}`,
        instrumentId: s.instrumentId,
        stop: s.stop,
        maxEntry,
        shares: size.shares,
        placedAt: closeAt,
      });
    }
  }

  // Entries still working when the bars run out have no bar to work on (H1).
  for (const id of stocks) book.missingBar(id, Number.MAX_SAFE_INTEGER);
  const entries = [...book.ended];
  const fillsBy = new Map<string, BookFill[]>();
  for (const f of book.fills) push(fillsBy, f.orderId, f);
  const trades = entries
    .filter((e) => e.filled.gt(0))
    .map((e) =>
      bracketTrade(
        e,
        fillsBy.get(e.id) ?? [],
        costs,
        book.positions.get(e.instrumentId)?.entryId === e.id,
      ),
    );
  const final = equity.at(-1)?.equity ?? new Decimal(input.initialCash).toString();
  return {
    trades,
    stats: rStats(trades),
    counts: { ...ex.counts },
    decisions,
    entries: entries.map((e) => ({
      id: e.id,
      instrumentId: e.instrumentId,
      status: e.status,
      shares: e.shares.toString(),
      filled: e.filled.toString(),
    })),
    equity,
    fills: book.fills,
    offCalendarBars,
    trailIncompleteSkipped,
    trailMissingSkipped,
    held: [...book.positions.values()]
      .filter((p) => p.shares.gt(0))
      .map((p) => ({
        instrumentId: p.instrumentId,
        shares: p.shares.toString(),
        lastClose: (lastClose.get(p.instrumentId) ?? new Decimal(0)).toString(),
      })),
    totals: {
      commissions: ledger.commissions.toString(),
      slippage: ledger.slippage.toString(),
      finalEquity: final,
    },
  };
}

function heldValue(book: BracketBook, closes: ReadonlyMap<string, Decimal>): Decimal {
  let v = new Decimal(0);
  for (const [id, p] of book.positions) v = v.plus(p.shares.times(closes.get(id) ?? 0));
  return v;
}

/** Held positions at their last close plus every working entry's reservation, for the exposure cap. */
function exposureUsed(book: BracketBook, closes: ReadonlyMap<string, Decimal>): Decimal {
  let used = new Decimal(0);
  for (const [id, p] of book.positions) used = used.plus(p.shares.times(closes.get(id) ?? 0));
  for (const id of closes.keys()) {
    const e = book.workingEntry(id);
    if (e) used = used.plus(e.shares.minus(e.filled).times(e.maxEntry));
  }
  return used;
}

function push<T>(m: Map<string, T[]>, key: string, value: T): void {
  const list = m.get(key);
  if (list) list.push(value);
  else m.set(key, [value]);
}
