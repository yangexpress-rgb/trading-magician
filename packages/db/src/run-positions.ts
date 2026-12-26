import {
  contractInWords,
  valueBooks,
  type BookValue,
  type Mark,
  type OptionRight,
} from '@tm/domain';
import { and, desc, eq, inArray } from 'drizzle-orm';
import Decimal from 'decimal.js';
import { fillFeeWithBrokerFees } from './broker-fees';
import type { Transaction } from './client';
import { loadLedger } from './performance';
import { lastCloseAttempts, type CloseAttempt } from './order-views';
import { latestMarks, positionPrice } from './latest-marks';
import {
  bookValuations,
  fills,
  instruments,
  orderIntents,
  strategyRuntimes,
  tradingAccounts,
} from './schema';

/**
 * What a run holds, in plain sight (Wheel brief v0.5 §11, N409 to N411, ADR 0126),
 * for every strategy type.
 *
 * - The holdings line (N410): each holding in words with its signed quantity,
 *   and the run's cash, straight from its own fills. No prices are needed.
 * - The Positions section (N409): the same holdings with their average cost,
 *   the latest mark, market value, unrealized P/L and share of equity. Marks
 *   are the ones the latest valuation stored for this run (`book_valuation`),
 *   the figures Performance reads, so the section foots to Performance's P/L
 *   on the same marks to the cent (O278). A holding with no mark is flagged
 *   and left out of the total, never valued at zero (the incomplete-equity
 *   rule of `equityLimits`).
 * - Covering (N411): shares that cover a short call the run holds on them
 *   carry "Covering N calls" while the call is open.
 *
 * Cash is the run's starting capital (N400) plus every fill's cash flow:
 * quantity × price × multiplier, less fees, the same sum as the runtime's book.
 */

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);

export interface HoldingContract {
  underlying: string;
  strike: string;
  right: OptionRight;
  expiry: string;
}

export interface RunHolding {
  instrumentId: string;
  symbol: string;
  assetClass: string;
  /** Short words for a chip: "SPY", or "SPY 743 put". */
  short: string;
  /** Full words: "SPY", or "SPY 743 put, expiring Nov 30 2026". */
  words: string;
  /** Signed: negative is short. */
  quantity: string;
  /** Shares a contract (100 for a standard option); 1 for stocks and ETFs. */
  multiplier: string;
  option: HoldingContract | null;
  /** Short calls this holding of shares covers while they are open (N411); 0 otherwise. */
  coveringCalls: number;
}

export interface RunHoldings {
  runtimeId: string;
  holdings: RunHolding[];
  /** Starting capital plus the run's fills' cash flows, in dollars. */
  cash: string;
}

interface InstrumentRow {
  id: string;
  symbol: string;
  assetClass: string;
  multiplier: string;
  underlyingId: string | null;
  strike: string | null;
  expiry: string | null;
  optionRight: OptionRight | null;
}

async function instrumentRows(tx: Transaction, ids: readonly string[]) {
  const byId = new Map<string, InstrumentRow>();
  if (ids.length === 0) return byId;
  const rows = await tx
    .select({
      id: instruments.id,
      symbol: instruments.symbol,
      assetClass: instruments.assetClass,
      multiplier: instruments.multiplier,
      underlyingId: instruments.underlyingId,
      strike: instruments.strike,
      expiry: instruments.expiry,
      optionRight: instruments.optionRight,
    })
    .from(instruments)
    .where(inArray(instruments.id, [...ids]));
  for (const r of rows) byId.set(r.id, r as InstrumentRow);
  // Options name their underlying.
  const missing = rows.flatMap((r) =>
    r.underlyingId && !byId.has(r.underlyingId) ? [r.underlyingId] : [],
  );
  if (missing.length > 0) for (const [id, r] of await instrumentRows(tx, missing)) byId.set(id, r);
  return byId;
}

function describe(ref: InstrumentRow | undefined, byId: Map<string, InstrumentRow>) {
  if (!ref) return { short: 'Unknown instrument', words: 'Unknown instrument', option: null };
  if (ref.assetClass === 'option' && ref.strike && ref.expiry && ref.optionRight) {
    const underlying = (ref.underlyingId && byId.get(ref.underlyingId)?.symbol) ?? ref.symbol;
    const option: HoldingContract = {
      underlying,
      strike: new Decimal(ref.strike).toString(),
      right: ref.optionRight,
      expiry: ref.expiry,
    };
    return {
      short: `${underlying} ${option.strike} ${option.right}`,
      words: contractInWords(option),
      option,
    };
  }
  return { short: ref.symbol, words: ref.symbol, option: null };
}

/** Shares cover a short call on them: min(whole lots held, short calls open) (§3, N411). */
function coveringCalls(
  instrumentId: string,
  quantity: Decimal,
  held: ReadonlyMap<string, Decimal>,
  byId: Map<string, InstrumentRow>,
): number {
  if (!quantity.gt(0)) return 0;
  let shortCalls = ZERO;
  for (const [id, q] of held) {
    const ref = byId.get(id);
    if (!q.lt(0) || ref?.assetClass !== 'option' || ref.optionRight !== 'call') continue;
    if (ref.underlyingId !== instrumentId) continue;
    shortCalls = shortCalls.plus(q.abs().times(new Decimal(ref.multiplier).div(HUNDRED)));
  }
  const lots = quantity.div(HUNDRED).floor();
  return Decimal.min(lots, shortCalls.floor()).toNumber();
}

/** Each run's holdings and cash, from its own fills (N410). Runs without fills hold only cash. */
export async function runHoldings(
  tx: Transaction,
  runtimeIds: readonly string[],
): Promise<Map<string, RunHoldings>> {
  const out = new Map<string, RunHoldings>();
  if (runtimeIds.length === 0) return out;
  const runs = await tx
    .select({ id: strategyRuntimes.id, startingCapital: strategyRuntimes.startingCapital })
    .from(strategyRuntimes)
    .where(inArray(strategyRuntimes.id, [...runtimeIds]));
  const rows = await tx
    .select({
      runtimeId: orderIntents.runtimeId,
      instrumentId: orderIntents.instrumentId,
      direction: orderIntents.direction,
      quantity: fills.quantity,
      price: fills.price,
      fee: fillFeeWithBrokerFees,
      multiplier: instruments.multiplier,
    })
    .from(fills)
    .innerJoin(orderIntents, eq(orderIntents.id, fills.intentId))
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(inArray(orderIntents.runtimeId, [...runtimeIds]));
  const cash = new Map<string, Decimal>(runs.map((r) => [r.id, new Decimal(r.startingCapital)]));
  const held = new Map<string, Map<string, Decimal>>();
  for (const r of rows) {
    const sign = r.direction === 'buy' ? 1 : -1;
    const q = new Decimal(r.quantity);
    const flow = q.times(r.price).times(r.multiplier).times(-sign).minus(r.fee);
    cash.set(r.runtimeId, (cash.get(r.runtimeId) ?? ZERO).plus(flow));
    const m = held.get(r.runtimeId) ?? new Map<string, Decimal>();
    m.set(r.instrumentId, (m.get(r.instrumentId) ?? ZERO).plus(q.times(sign)));
    held.set(r.runtimeId, m);
  }
  const byId = await instrumentRows(tx, [
    ...new Set([...held.values()].flatMap((m) => [...m.keys()])),
  ]);
  for (const r of runs) {
    const m = held.get(r.id) ?? new Map<string, Decimal>();
    for (const [id, q] of m) if (q.isZero()) m.delete(id);
    const holdings = [...m].map(([id, q]): RunHolding => {
      const ref = byId.get(id);
      return {
        instrumentId: id,
        symbol: ref?.symbol ?? id,
        assetClass: ref?.assetClass ?? 'stock',
        multiplier: ref?.multiplier ?? '1',
        ...describe(ref, byId),
        quantity: q.toString(),
        coveringCalls: coveringCalls(id, q, m, byId),
      };
    });
    out.set(r.id, {
      runtimeId: r.id,
      holdings: sortHoldings(holdings),
      cash: money(cash.get(r.id)),
    });
  }
  return out;
}

/** Shares and ETFs first, then options by underlying, expiry and strike. */
function sortHoldings<T extends { option: HoldingContract | null; symbol: string }>(h: T[]): T[] {
  return [...h].sort((a, b) => {
    if (!a.option !== !b.option) return a.option ? 1 : -1;
    if (a.option && b.option)
      return (
        a.option.underlying.localeCompare(b.option.underlying) ||
        a.option.expiry.localeCompare(b.option.expiry) ||
        new Decimal(a.option.strike).cmp(b.option.strike)
      );
    return a.symbol.localeCompare(b.symbol);
  });
}

const money = (d: Decimal | undefined) => (d ?? ZERO).toDecimalPlaces(2).toFixed(2);

export interface PositionLine extends RunHolding {
  /** Average cost per share or per contract share, from the run's own fills. */
  averageCost: string | null;
  /** The latest mark the valuation stored; null when it has none (`unmarked`). */
  mark: string | null;
  markAt: string | null;
  markStale: boolean;
  /** No current price: shown flagged and left out of the total (P4). */
  unmarked: boolean;
  /** Priced from the broker's last position report, not the valuation (N513). */
  brokerPriced: boolean;
  /** Signed: a short holding is a liability, so its value is negative. */
  marketValue: string | null;
  unrealized: string | null;
  unrealizedPct: string | null;
  /** Its market value as a % of the run's equity; null when either is unknown. */
  pctOfEquity: string | null;
}

export interface RunPositions {
  runtimeId: string;
  startingCapital: string;
  lines: PositionLine[];
  cash: string;
  /** Cash plus the market value of every marked holding. */
  equity: string;
  /** Cash and marked holdings less the starting capital: Performance's P/L for this run (O278). */
  pnl: string;
  /** Holdings left out of the total for want of a price. */
  unmarked: number;
  /** Holdings priced from the broker's report; Performance does not count these yet. */
  brokerPriced: number;
  /** When the marks are from: the run's latest valuation; null before its first. */
  asOf: string | null;
}

/** The Positions section of one run (N409). */
export async function runPositions(tx: Transaction, runtimeId: string): Promise<RunPositions> {
  const [run] = await tx
    .select({
      startingCapital: strategyRuntimes.startingCapital,
      brokerPositions: tradingAccounts.brokerPositions,
      brokerPositionsAt: tradingAccounts.brokerPositionsAt,
    })
    .from(strategyRuntimes)
    .leftJoin(tradingAccounts, eq(tradingAccounts.id, strategyRuntimes.accountId))
    .where(eq(strategyRuntimes.id, runtimeId));
  const startingCapital = new Decimal(run?.startingCapital ?? 0);
  const summary = (await runHoldings(tx, [runtimeId])).get(runtimeId);
  const cash = new Decimal(summary?.cash ?? startingCapital);

  // The latest stored mark of each instrument the run holds, as Performance has it.
  const valued = await tx
    .selectDistinctOn([bookValuations.instrumentId], {
      instrumentId: bookValuations.instrumentId,
      mark: bookValuations.mark,
      markAt: bookValuations.markAt,
      markStale: bookValuations.markStale,
      asOf: bookValuations.asOf,
    })
    .from(bookValuations)
    .where(eq(bookValuations.runtimeId, runtimeId))
    .orderBy(
      bookValuations.instrumentId,
      desc(bookValuations.sessionDate),
      desc(bookValuations.asOf),
    );
  const marks = new Map<string, Mark>();
  let asOf: Date | null = null;
  for (const v of valued) {
    if (!asOf || v.asOf > asOf) asOf = v.asOf;
    if (v.mark === null) continue;
    marks.set(v.instrumentId, {
      price: new Decimal(v.mark),
      at: v.markAt ?? v.asOf,
      stale: v.markStale,
    });
  }

  // Each holding's price as Execution › Positions reads it (N513, N650): the
  // instrument's newest mark while current, else the broker's own price from
  // its last report, else the old mark flagged stale. One price per holding.
  const brokerPriced = new Set<string>();
  const held = await latestMarks(
    tx,
    (summary?.holdings ?? []).map((h) => h.instrumentId),
  );
  for (const h of summary?.holdings ?? []) {
    const price = positionPrice(held.get(h.instrumentId), run, h.instrumentId);
    if (!price) continue;
    marks.set(h.instrumentId, { price: price.price, at: price.at, stale: price.stale });
    if (price.broker) brokerPriced.add(h.instrumentId);
  }

  const { ledger } = await loadLedger(tx, { runtimeIds: [runtimeId] });
  const books = new Map<string, BookValue>(
    valueBooks(ledger, marks).map((b) => [b.instrumentId, b]),
  );
  const markedValue = (summary?.holdings ?? []).reduce((s, h) => {
    const b = books.get(h.instrumentId);
    return b?.mark ? s.plus(b.marketValue) : s;
  }, ZERO);
  const equity = cash.plus(markedValue);
  const lines = (summary?.holdings ?? []).map((h): PositionLine => {
    const b = books.get(h.instrumentId);
    const q = new Decimal(h.quantity);
    const marked = Boolean(b?.mark) && b !== undefined && !b.quantity.isZero();
    const mv = marked && b ? b.marketValue : null;
    const cost = b?.costBasis.abs();
    const per = b && !b.quantity.isZero() ? b.quantity.times(h.multiplier) : undefined;
    return {
      ...h,
      averageCost:
        b && per && !per.isZero() ? b.costBasis.div(per).toDecimalPlaces(4).toString() : null,
      mark: marked && b?.mark ? b.mark.price.toString() : null,
      markAt: marked && b?.mark ? b.mark.at.toISOString() : null,
      markStale: (marked && b?.mark?.stale) || false,
      unmarked: !marked,
      brokerPriced: marked && brokerPriced.has(h.instrumentId),
      marketValue: mv ? money(mv) : null,
      unrealized: marked && b ? money(b.unrealized) : null,
      unrealizedPct:
        marked && b && cost && cost.gt(0)
          ? b.unrealized.div(cost).times(HUNDRED).toDecimalPlaces(2).toFixed(2)
          : null,
      pctOfEquity:
        mv && equity.gt(0) ? mv.div(equity).times(HUNDRED).toDecimalPlaces(2).toFixed(2) : null,
      quantity: q.toString(),
    };
  });
  return {
    runtimeId,
    startingCapital: money(startingCapital),
    lines,
    cash: money(cash),
    equity: money(equity),
    pnl: money(equity.minus(startingCapital)),
    unmarked: lines.filter((l) => l.unmarked).length,
    brokerPriced: lines.filter((l) => l.brokerPriced).length,
    asOf: asOf ? asOf.toISOString() : null,
  };
}

/** A stopped run that still holds something from its own fills (N725). */
export interface RetainedRun {
  runtimeId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  startedAt: string;
  stoppedAt: string | null;
  positions: RunPositions;
  /** N827: the latest close asked for per instrument id, with its outcome. */
  closes: Record<string, CloseAttempt>;
}

/**
 * The strategy's stopped runs that still hold something (N725). A Stop with
 * "Close positions" unticked leaves the run's holdings at the broker; they
 * stay attributed to the run through its own fills, as Execution › Positions
 * reads them. Nothing manages them: the worker skips a stopped run's planners.
 * Display only: this reads, it never changes a run.
 */
export async function retainedRuns(tx: Transaction, strategyId: string): Promise<RetainedRun[]> {
  const stopped = await tx
    .select({
      id: strategyRuntimes.id,
      accountName: tradingAccounts.nickname,
      accountMode: tradingAccounts.mode,
      startedAt: strategyRuntimes.startedAt,
      stoppedAt: strategyRuntimes.stoppedAt,
    })
    .from(strategyRuntimes)
    .leftJoin(tradingAccounts, eq(tradingAccounts.id, strategyRuntimes.accountId))
    .where(and(eq(strategyRuntimes.strategyId, strategyId), eq(strategyRuntimes.status, 'stopped')))
    .orderBy(desc(strategyRuntimes.stoppedAt));
  if (stopped.length === 0) return [];
  const held = await runHoldings(
    tx,
    stopped.map((r) => r.id),
  );
  const closes = await lastCloseAttempts(
    tx,
    stopped.map((r) => r.id),
  );
  const out: RetainedRun[] = [];
  for (const r of stopped) {
    if ((held.get(r.id)?.holdings.length ?? 0) === 0) continue;
    out.push({
      runtimeId: r.id,
      accountName: r.accountName ?? 'Unknown account',
      accountMode: r.accountMode ?? 'paper',
      startedAt: r.startedAt.toISOString(),
      stoppedAt: r.stoppedAt ? r.stoppedAt.toISOString() : null,
      positions: await runPositions(tx, r.id),
      closes: Object.fromEntries(
        [...closes]
          .filter(([k]) => k.startsWith(`${r.id}:`))
          .map(([k, v]) => [k.slice(r.id.length + 1), v]),
      ),
    });
  }
  return out;
}
