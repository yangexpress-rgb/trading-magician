import {
  addDays,
  combineSeries,
  drawdowns,
  growthIndex,
  maxDrawdown,
  nyDate,
  sharpe,
  tradeStats,
  valuationSession,
  MIN_SHARPE_DAYS,
  STRATEGY_CATEGORIES,
  type Series,
  type StrategyCategory,
} from '@tm/domain';
import { and, eq, inArray, lte, type SQL } from 'drizzle-orm';
import Decimal from 'decimal.js';
import { runBookEquities } from './account-monitor';
import type { Transaction } from './client';
import { listCycleTrades, type CycleTrade } from './performance';
import {
  accountValuations,
  bookValuations,
  brokerConnections,
  fills,
  instruments,
  orderIntents,
  strategies,
  strategyRuntimes,
  strategyVersions,
  tradingAccounts,
} from './schema';
import type { CloseLine, PositionDifference } from './valuations';

/**
 * Performance views (Design v1.0 §10, §14.3; ADR 0021): summary, daily
 * series and trades for a set of filters. Series come from the stored daily
 * valuations (ADR 0020); trades from the ledger (ADR 0019). Ranges are NYSE
 * session dates, inclusive.
 */

export interface PerformanceFilter {
  from?: string | undefined;
  to?: string | undefined;
  accountIds?: readonly string[] | undefined;
  strategyIds?: readonly string[] | undefined;
  versionIds?: readonly string[] | undefined;
  instrumentIds?: readonly string[] | undefined;
  assetClasses?: readonly string[] | undefined;
  /** Strategies of these types only (N413), by the version each run trades. */
  categories?: readonly StrategyCategory[] | undefined;
  mode?: 'paper' | 'live' | undefined;
  /**
   * The NYSE session "today" means (N296): the session under way, or the last
   * one before it when the market has not opened. Tests set it; it defaults
   * to now. It ignores From and To.
   */
  today?: string | undefined;
}

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const money = (d: Decimal) => d.toDecimalPlaces(2).toFixed(2);
const pct = (d: Decimal) => d.times(HUNDRED).toDecimalPlaces(2).toFixed(2);

interface Scope {
  /** Nothing can match (live mode, or a filter that matches no instrument). */
  empty: boolean;
  filtered: boolean;
  accountIds?: string[] | undefined;
  runtimeIds?: string[] | undefined;
  instrumentIds?: string[] | undefined;
}

async function resolveScope(tx: Transaction, f: PerformanceFilter): Promise<Scope> {
  // Live trading does not exist yet: its view is empty, not an error.
  if (f.mode === 'live') return { empty: true, filtered: true };
  let instrumentIds = f.instrumentIds ? [...f.instrumentIds] : undefined;
  if (f.assetClasses) {
    const rows = await tx
      .select({ id: instruments.id })
      .from(instruments)
      .where(inArray(instruments.assetClass, f.assetClasses as never[]));
    const ofClass = new Set(rows.map((r) => r.id));
    instrumentIds = instrumentIds ? instrumentIds.filter((i) => ofClass.has(i)) : [...ofClass];
  }
  let runtimeIds: string[] | undefined;
  if (f.strategyIds || f.versionIds || f.categories) {
    const where: SQL[] = [];
    if (f.strategyIds) where.push(inArray(strategyRuntimes.strategyId, [...f.strategyIds]));
    if (f.versionIds) where.push(inArray(strategyRuntimes.versionId, [...f.versionIds]));
    // A run is of the type of the version it trades (O279).
    if (f.categories) where.push(inArray(strategyVersions.category, [...f.categories]));
    runtimeIds = (
      await tx
        .select({ id: strategyRuntimes.id })
        .from(strategyRuntimes)
        .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
        .where(and(...where))
    ).map((r) => r.id);
  }
  // With no account chosen, "all accounts" means the ones with an Account
  // button (N503): the account and its platform both on, as filterAccounts
  // decides. An account that cannot be chosen (the built-in demo account on a
  // deployment, a platform turned off) never adds to the combined figures.
  const accountIds = f.accountIds ? [...f.accountIds] : await selectableAccountIds(tx);
  return {
    empty: instrumentIds?.length === 0 || runtimeIds?.length === 0 || accountIds?.length === 0,
    filtered: Boolean(
      f.strategyIds || f.versionIds || f.instrumentIds || f.assetClasses || f.categories,
    ),
    accountIds,
    runtimeIds,
    instrumentIds,
  };
}

/** The accounts that get an Account button on Performance (N487, N503). */
async function selectableAccountIds(tx: Transaction): Promise<string[]> {
  const rows = await tx
    .select({ id: tradingAccounts.id })
    .from(tradingAccounts)
    .innerJoin(brokerConnections, eq(brokerConnections.id, tradingAccounts.brokerConnectionId))
    .where(and(eq(tradingAccounts.isActive, true), eq(brokerConnections.isActive, true)));
  return rows.map((r) => r.id);
}

/** A run's money now (N519), from its starting capital and its book; Execution shares it (N543). */
export function runFigures(
  run: { id: string; startingCapital: string } | undefined,
  money_: Map<string, { cash: Decimal; equity: Decimal; unpriced?: number }>,
) {
  if (!run) return null;
  const initial = new Decimal(run.startingCapital);
  const now = money_.get(run.id);
  const cash = now?.cash ?? initial;
  const equity = now?.equity ?? initial;
  return {
    initialEquity: money(initial),
    holdingsValue: money(equity.minus(cash)),
    cash: money(cash),
    equity: money(equity),
    // A holding with no price makes the gain unknown, never a false 0% (N738).
    changePct: initial.gt(0) && !(now?.unpriced ?? 0) ? pct(equity.div(initial).minus(1)) : null,
  };
}

interface BookRow {
  runtimeId: string;
  accountId: string;
  instrumentId: string;
  strategyId: string;
  strategyName: string;
  /** The strategy's own S number (ADR 0066); null if it has none. */
  strategyNumber: string | null;
  /** The type of the version the run trades (N413). */
  category: StrategyCategory;
  symbol: string;
  assetClass: string;
  sessionDate: string;
  asOf: Date;
  realized: Decimal;
  unrealized: Decimal;
  fees: Decimal;
  costBasis: Decimal;
  marketValue: Decimal;
  markStale: boolean;
}

async function loadBooks(tx: Transaction, scope: Scope, to: string | undefined) {
  if (scope.empty) return [];
  const where: SQL[] = [];
  if (scope.accountIds) where.push(inArray(bookValuations.accountId, scope.accountIds));
  if (scope.runtimeIds) where.push(inArray(bookValuations.runtimeId, scope.runtimeIds));
  if (scope.instrumentIds) where.push(inArray(bookValuations.instrumentId, scope.instrumentIds));
  if (to) where.push(lte(bookValuations.sessionDate, to));
  const rows = await tx
    .select({
      runtimeId: bookValuations.runtimeId,
      accountId: bookValuations.accountId,
      instrumentId: bookValuations.instrumentId,
      strategyId: strategyRuntimes.strategyId,
      strategyName: strategies.name,
      strategyNumber: strategies.labNumber,
      category: strategyVersions.category,
      symbol: instruments.symbol,
      assetClass: instruments.assetClass,
      sessionDate: bookValuations.sessionDate,
      asOf: bookValuations.asOf,
      realized: bookValuations.realized,
      unrealized: bookValuations.unrealized,
      fees: bookValuations.fees,
      openFees: bookValuations.openFees,
      costBasis: bookValuations.costBasis,
      marketValue: bookValuations.marketValue,
      markStale: bookValuations.markStale,
    })
    .from(bookValuations)
    .innerJoin(strategyRuntimes, eq(strategyRuntimes.id, bookValuations.runtimeId))
    .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .innerJoin(instruments, eq(instruments.id, bookValuations.instrumentId))
    .where(where.length > 0 ? and(...where) : undefined);
  return rows.map((r): BookRow => ({
    ...r,
    category: r.category === 'options' ? 'options' : 'stock_etf',
    realized: new Decimal(r.realized),
    // Fees already paid on open lots come off what they are worth now.
    unrealized: new Decimal(r.unrealized).minus(r.openFees),
    fees: new Decimal(r.fees).plus(r.openFees),
    costBasis: new Decimal(r.costBasis).abs(),
    marketValue: new Decimal(r.marketValue).abs(),
  }));
}

async function loadAccounts(tx: Transaction, scope: Scope, to: string | undefined) {
  if (scope.empty) return [];
  const where: SQL[] = [];
  if (scope.accountIds) where.push(inArray(accountValuations.accountId, scope.accountIds));
  if (to) where.push(lte(accountValuations.sessionDate, to));
  return tx
    .select({
      accountId: accountValuations.accountId,
      accountName: tradingAccounts.nickname,
      sessionDate: accountValuations.sessionDate,
      asOf: accountValuations.asOf,
      final: accountValuations.final,
      startingEquity: accountValuations.startingEquity,
      appEquity: accountValuations.appEquity,
      brokerEquity: accountValuations.brokerEquity,
      difference: accountValuations.difference,
      positionDifferences: accountValuations.positionDifferences,
      staleMarks: accountValuations.staleMarks,
      flagged: accountValuations.flagged,
      closeStatus: accountValuations.closeStatus,
      closeSource: accountValuations.closeSource,
      provisional: accountValuations.provisional,
      appCash: accountValuations.appCash,
      brokerCash: accountValuations.brokerCash,
      closeLines: accountValuations.closeLines,
    })
    .from(accountValuations)
    .innerJoin(tradingAccounts, eq(tradingAccounts.id, accountValuations.accountId))
    .where(where.length > 0 ? and(...where) : undefined)
    .orderBy(accountValuations.sessionDate);
}

type Keyed<T> = Map<string, { rows: T[] }>;
function groupBy<T>(rows: readonly T[], key: (r: T) => string): Keyed<T> {
  const out: Keyed<T> = new Map();
  for (const r of rows) {
    const k = key(r);
    const g = out.get(k) ?? { rows: [] };
    g.rows.push(r);
    out.set(k, g);
  }
  return out;
}

const bookKey = (b: BookRow) => `${b.runtimeId}|${b.accountId}|${b.instrumentId}`;

/** Adds up a measure across books, day by day, each carried forward on days it missed. */
function bookSeries(books: readonly BookRow[], measure: (b: BookRow) => Decimal) {
  const series: Series[] = [...groupBy(books, bookKey).values()].map((g) => ({
    start: ZERO,
    points: new Map(g.rows.map((r) => [r.sessionDate, measure(r)])),
  }));
  return new Map(combineSeries(series).map((p) => [p.date, p.value]));
}

const pnlOf = (b: BookRow) => b.realized.plus(b.unrealized);

/** The value on the last date before `from` (the base a range is measured from). */
function before(series: ReadonlyMap<string, Decimal>, from: string | undefined): Decimal {
  if (!from) return ZERO;
  let base = ZERO;
  for (const [date, v] of [...series].sort(([a], [b]) => a.localeCompare(b))) {
    if (date >= from) break;
    base = v;
  }
  return base;
}

function lastIn(series: ReadonlyMap<string, Decimal>): Decimal {
  const dates = [...series.keys()].sort();
  const last = dates.at(-1);
  return last ? (series.get(last) ?? ZERO) : ZERO;
}

const inRange = (date: string, f: PerformanceFilter) =>
  (!f.from || date >= f.from) && (!f.to || date <= f.to);

/** Account equity over time, as one series with new accounts counted as money brought in. */
function equitySeries(accounts: Awaited<ReturnType<typeof loadAccounts>>) {
  const series: Series[] = [];
  const finals = new Map<string, boolean>();
  for (const g of groupBy(accounts, (a) => a.accountId).values()) {
    const valued = g.rows.filter((r) => r.appEquity !== null);
    const first = valued[0];
    if (!first) continue;
    series.push({
      start: new Decimal(first.startingEquity ?? first.appEquity ?? 0),
      points: new Map(valued.map((r) => [r.sessionDate, new Decimal(r.appEquity ?? 0)])),
    });
  }
  for (const a of accounts)
    finals.set(a.sessionDate, (finals.get(a.sessionDate) ?? true) && a.final);
  const combined = combineSeries(series);
  const index = growthIndex(combined.map((p) => ({ equity: p.value, flow: p.flow })));
  // The index leaves out days before anything was invested; line it up with the dates.
  const offset = combined.length - index.length;
  return combined.map((p, i) => ({
    ...p,
    index: i >= offset ? (index[i - offset] ?? null) : null,
    final: finals.get(p.date) ?? false,
  }));
}

export interface PerformancePoint {
  date: string;
  equity: string | null;
  pnl: string;
  drawdown: string;
  drawdownPct: string | null;
  final: boolean;
}

export async function performanceTimeseries(
  tx: Transaction,
  f: PerformanceFilter,
): Promise<{ currency: 'USD'; filtered: boolean; points: PerformancePoint[] }> {
  const scope = await resolveScope(tx, f);
  const books = await loadBooks(tx, scope, f.to);
  const pnl = bookSeries(books, pnlOf);
  const base = before(pnl, f.from);

  if (!scope.filtered) {
    const equity = equitySeries(await loadAccounts(tx, scope, f.to)).filter((p) =>
      inRange(p.date, f),
    );
    let peak = ZERO;
    let peakIndex: Decimal | null = null;
    return {
      currency: 'USD',
      filtered: false,
      points: equity.map((p) => {
        if (p.value.gt(peak)) peak = p.value;
        if (p.index && (!peakIndex || p.index.gt(peakIndex))) peakIndex = p.index;
        const dd = p.index && peakIndex ? new Decimal(1).minus(p.index.div(peakIndex)) : null;
        return {
          date: p.date,
          equity: money(p.value),
          pnl: money(carried(pnl, p.date).minus(base)),
          drawdown: money(peak.minus(p.value)),
          drawdownPct: dd ? pct(dd) : null,
          final: p.final,
        };
      }),
    };
  }

  const dates = [...pnl.keys()].sort().filter((d) => inRange(d, f));
  const values = dates.map((d) => (pnl.get(d) ?? ZERO).minus(base));
  const dd = drawdowns(values);
  const finals = new Set(
    (await loadAccounts(tx, scope, f.to)).filter((a) => a.final).map((a) => a.sessionDate),
  );
  return {
    currency: 'USD',
    filtered: true,
    points: dates.map((date, i) => ({
      date,
      equity: null,
      pnl: money(values[i] ?? ZERO),
      drawdown: money(dd[i] ?? ZERO),
      drawdownPct: null,
      final: finals.has(date),
    })),
  };
}

function carried(series: ReadonlyMap<string, Decimal>, date: string): Decimal {
  return series.get(date) ?? before(series, addDays(date, 1));
}

export async function performanceTrades(
  tx: Transaction,
  f: PerformanceFilter,
): Promise<{ currency: 'USD'; trades: CycleTrade[] }> {
  return { currency: 'USD', trades: await tradesFor(tx, f, await resolveScope(tx, f)) };
}

async function tradesFor(tx: Transaction, f: PerformanceFilter, scope: Scope) {
  if (scope.empty) return [];
  const trades = await listCycleTrades(tx, {
    accountIds: scope.accountIds,
    instrumentIds: scope.instrumentIds,
    strategyIds: f.strategyIds,
    versionIds: f.versionIds,
    // The type filter narrows to the runs of that type (N413).
    runtimeIds: f.categories ? scope.runtimeIds : undefined,
    mode: f.mode,
  });
  // A trade belongs to the session it closed in, or, while open, the one it opened in.
  return trades.filter((t) => inRange(nyDate(t.closedAt ?? t.openedAt), f));
}

export interface PortfolioAccount {
  accountId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  /** The last session the account was valued in the range. */
  sessionDate: string;
  /** `broker`: the broker's equity at both ends; `app`: the app's own valuation. */
  basis: 'broker' | 'app';
  /** The account's P/L over the range: equity change less deposits and corrections. */
  total: string;
  /** The sum of its strategy rows' Net. */
  strategies: string;
  /** total − strategies: what no strategy's books account for. */
  notAssigned: string;
}

export interface PerformanceSummary {
  currency: 'USD';
  from: string | null;
  to: string | null;
  filtered: boolean;
  equity: {
    start: string | null;
    end: string | null;
    returnPct: string | null;
    maxDrawdownPct: string | null;
    sharpe: string | null;
    /** What the brokers report for the same accounts at their latest valuation, when all do. */
    brokerEnd: string | null;
  };
  sessions: number;
  shortHistory: boolean;
  pnl: { net: string; gross: string; realized: string; unrealized: string; fees: string };
  peakCapital: string;
  returnOnPeakCapitalPct: string | null;
  exposure: { gross: string; pctOfEquity: string | null };
  turnover: { traded: string; pctOfEquity: string | null };
  trades: {
    count: number;
    open: number;
    closed: number;
    wins: number;
    losses: number;
    winRatePct: string | null;
    profitFactor: string | null;
    averageNet: string | null;
    averageWin: string | null;
    averageLoss: string | null;
    best: string | null;
    worst: string | null;
  };
  /** One row per strategy and account it ran on (N309): "this strategy, on this account". */
  byStrategy: {
    strategyId: string;
    strategyName: string;
    strategyNumber: string | null;
    accountId: string;
    accountName: string;
    accountMode: 'paper' | 'live';
    net: string;
    closedTrades: number;
    /** A state machine's row: Closed trades reads "See States" (brief v0.2 §3.5). */
    machine: boolean;
    peakCapital: string;
    returnOnPeakCapitalPct: string | null;
    /** P/L over today's session and its % (N296). */
    todayPnl: string;
    todayPct: string | null;
    /** The type of the version the run trades (N413). */
    category: StrategyCategory;
    /**
     * The latest run of this strategy on this account (N519), now: the capital
     * it started with in Execution, what its holdings are worth (marked, else
     * at cost), its cash, their sum, and the % change from the start.
     */
    run: {
      initialEquity: string;
      holdingsValue: string;
      cash: string;
      equity: string;
      changePct: string | null;
    } | null;
  }[];
  byAsset: { instrumentId: string; symbol: string; assetClass: string; net: string }[];
  /** Net P/L by strategy type, for the rows in view (N413). */
  byType: { category: StrategyCategory; net: string; strategies: number }[];
  /**
   * N778 (spec Dec 18 P1-1): each account's P/L over the range split into its
   * strategies' P/L and what no strategy accounts for, so the lines add up to the
   * account's to the cent. Measured on the broker's equity when the broker
   * reported it at both ends of the range, else on the app's; empty when filtered
   * by strategy, instrument, version or type (the account total is then not in view).
   */
  portfolio: PortfolioAccount[];
  /**
   * Today's results (N296): P/L over the current NYSE session (or the last
   * one before the open), whatever From and To say; the other filters apply.
   */
  today: TodayFigures;
  /**
   * Asset classes of every instrument this person's books hold or held, from
   * the instrument store, whatever the filters: the Asset class filter's
   * choices (v1.2 item 10).
   */
  assetClasses: string[];
  dataQuality: {
    lastValuedAt: string | null;
    staleMarks: number;
    differences: ({
      accountId: string;
      accountName: string;
      sessionDate: string;
      appEquity: string | null;
      brokerEquity: string | null;
      equityDifference: string | null;
      positions: PositionDifference[];
      /** False for a close listed only because the official close restated it. */
      flagged: boolean;
    } & DifferenceSplit)[];
  };
}

/**
 * How a close's difference splits (O-013, N539, N540; ADR 0149): the cash
 * difference, and per instrument each side's quantity, price and value. A
 * close made final from the broker's official close has the per-instrument
 * lines; an older one only the cash part and the rest as one holdings figure.
 */
export interface DifferenceSplit {
  closeStatus: 'provisional' | 'final';
  closeSource: 'official' | 'provisional_kept' | 'at_close' | 'caught_up' | 'missed' | null;
  /** At an official close, the 4:00 pm read it replaced. */
  provisional: {
    asOf: string;
    appEquity: string | null;
    brokerEquity: string | null;
    difference: string | null;
  } | null;
  cash: { app: string | null; broker: string | null; difference: string | null };
  /** Broker less app on holdings: the equity difference less the cash difference. */
  holdingsDifference: string | null;
  lines: CloseLine[];
}

function differenceSplit(a: {
  final: boolean;
  closeStatus: string | null;
  closeSource: string | null;
  provisional: unknown;
  appCash: string | null;
  brokerCash: string | null;
  difference: string | null;
  closeLines: unknown;
}): DifferenceSplit {
  const cashDifference =
    a.appCash !== null && a.brokerCash !== null ? new Decimal(a.brokerCash).minus(a.appCash) : null;
  const p = a.provisional as {
    asOf?: string;
    appEquity?: string | null;
    brokerEquity?: string | null;
    difference?: string | null;
  } | null;
  const m = (v: string | null | undefined) =>
    v === null || v === undefined ? null : money(new Decimal(v));
  return {
    closeStatus: a.final ? 'final' : 'provisional',
    closeSource:
      a.closeSource === 'official' ||
      a.closeSource === 'provisional_kept' ||
      a.closeSource === 'at_close' ||
      a.closeSource === 'caught_up' ||
      a.closeSource === 'missed'
        ? a.closeSource
        : null,
    provisional: p?.asOf
      ? {
          asOf: p.asOf,
          appEquity: m(p.appEquity),
          brokerEquity: m(p.brokerEquity),
          difference: m(p.difference),
        }
      : null,
    cash: {
      app: m(a.appCash),
      broker: m(a.brokerCash),
      difference: cashDifference ? money(cashDifference) : null,
    },
    holdingsDifference:
      cashDifference && a.difference !== null
        ? money(new Decimal(a.difference).minus(cashDifference))
        : null,
    lines: Array.isArray(a.closeLines) ? (a.closeLines as CloseLine[]) : [],
  };
}

/** Net over the range and the most capital at work, for a set of books. */
function bookTotals(books: readonly BookRow[], f: PerformanceFilter) {
  const measure = (m: (b: BookRow) => Decimal) => {
    const s = bookSeries(books, m);
    const sliced = new Map([...s].filter(([d]) => !f.to || d <= f.to));
    return lastIn(sliced).minus(before(s, f.from));
  };
  const capital = bookSeries(books, (b) => b.costBasis);
  const peak = [...capital]
    .filter(([d]) => inRange(d, f))
    .reduce((m, [, v]) => Decimal.max(m, v), ZERO);
  return {
    net: measure(pnlOf),
    realized: measure((b) => b.realized),
    unrealized: measure((b) => b.unrealized),
    fees: measure((b) => b.fees),
    peak,
  };
}

/** The value of every fill in scope and range: quantity times price times multiplier. */
async function tradedNotional(tx: Transaction, f: PerformanceFilter, scope: Scope) {
  if (scope.empty) return ZERO;
  const where: SQL[] = [];
  if (scope.accountIds) where.push(inArray(orderIntents.accountId, scope.accountIds));
  if (scope.runtimeIds) where.push(inArray(orderIntents.runtimeId, scope.runtimeIds));
  if (scope.instrumentIds) where.push(inArray(orderIntents.instrumentId, scope.instrumentIds));
  const rows = await tx
    .select({
      quantity: fills.quantity,
      price: fills.price,
      multiplier: instruments.multiplier,
      filledAt: fills.filledAt,
    })
    .from(fills)
    .innerJoin(orderIntents, eq(orderIntents.id, fills.intentId))
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(where.length > 0 ? and(...where) : undefined);
  return rows
    .filter((r) => inRange(nyDate(r.filledAt), f))
    .reduce((a, r) => a.plus(new Decimal(r.quantity).times(r.price).times(r.multiplier)), ZERO);
}

export interface TodayFigures {
  /** The NYSE session date measured. */
  sessionDate: string;
  /** Profit or loss over that session: its close (or latest valuation) less the close before. */
  pnl: string;
  /**
   * As a %: the account's time-weighted change in equity on that session, or,
   * for a strategy or a narrowed view, the P/L over the capital at work that
   * session. Null when there is nothing to measure it against.
   */
  pct: string | null;
}

/** P/L over one session, and the capital at work in it, for a set of books (N296). */
function sessionChange(books: readonly BookRow[], trades: readonly CycleTrade[], day: string) {
  const pnl = bookSeries(books, pnlOf);
  const change = carried(pnl, day).minus(before(pnl, day));
  const cost = bookSeries(books, (b) => b.costBasis);
  // Capital at work: held at the prior close, held now, or used by a trade opened or closed today.
  const capital = trades
    .filter((t) => nyDate(t.openedAt) === day || (t.closedAt && nyDate(t.closedAt) === day))
    .reduce(
      (m, t) => Decimal.max(m, new Decimal(t.capital)),
      Decimal.max(before(cost, day), cost.get(day) ?? ZERO),
    );
  return { change, pct: returnOn(change, capital) };
}

const returnOn = (net: Decimal, capital: Decimal) => (capital.gt(0) ? pct(net.div(capital)) : null);

export async function performanceSummary(
  tx: Transaction,
  f: PerformanceFilter,
): Promise<PerformanceSummary> {
  const scope = await resolveScope(tx, f);
  const books = await loadBooks(tx, scope, f.to);
  const accounts = await loadAccounts(tx, scope, f.to);
  const trades = await tradesFor(tx, f, scope);
  // State machines are measured by their stays, not by cycles (brief v0.2 §3.5).
  const cycleTrades = trades.filter((t) => !t.machine);
  const closed = cycleTrades.filter((t) => t.closedAt !== null);
  const totals = bookTotals(books, f);
  const capitalOf = (ts: readonly CycleTrade[]) =>
    ts.reduce((m, t) => Decimal.max(m, new Decimal(t.capital)), ZERO);
  const peakCapital = Decimal.max(totals.peak, capitalOf(trades));

  // Account equity, measured on the growth index so new accounts are not gains.
  let equity: PerformanceSummary['equity'] = {
    start: null,
    end: null,
    returnPct: null,
    maxDrawdownPct: null,
    sharpe: null,
    brokerEnd: null,
  };
  const series = equitySeries(accounts);
  const ranged = series.filter((p) => inRange(p.date, f));
  if (!scope.filtered && ranged.length > 0) {
    const from = f.from;
    const prior = from ? series.filter((p) => p.date < from).at(-1) : undefined;
    const closes = ranged.flatMap((p) => (p.index ? [p.index] : []));
    const baseIndex = prior?.index ?? new Decimal(1);
    const startEquity = prior ? prior.value : (ranged[0]?.flow ?? ZERO);
    const end = ranged[ranged.length - 1] as (typeof ranged)[number];
    const s = sharpe(closes, baseIndex);
    equity = {
      start: money(startEquity),
      end: money(end.value),
      returnPct: end.index ? pct(end.index.div(baseIndex).minus(1)) : null,
      maxDrawdownPct: closes.length > 0 ? pct(maxDrawdown(closes, baseIndex)) : null,
      sharpe: s ? s.toDecimalPlaces(2).toFixed(2) : null,
      brokerEnd: null,
    };
  }
  // Exposure: what is held at the last session in range. Turnover: what was traded in it.
  const exposureSeries = bookSeries(books, (b) => b.marketValue);
  const grossExposure = lastIn(new Map([...exposureSeries].filter(([d]) => inRange(d, f))));
  const traded = await tradedNotional(tx, f, scope);
  const endEquity = scope.filtered || ranged.length === 0 ? null : (ranged.at(-1)?.value ?? null);
  const averageEquity =
    scope.filtered || ranged.length === 0
      ? null
      : ranged.reduce((a, p) => a.plus(p.value), ZERO).div(ranged.length);

  const sessions = new Set(
    (scope.filtered ? books.map((b) => b.sessionDate) : accounts.map((a) => a.sessionDate)).filter(
      (d) => inRange(d, f),
    ),
  ).size;

  // Today (N296): measured on every valuation to now, whatever the range says.
  const today = f.today ?? valuationSession(new Date()).date;
  const allBooks = f.to ? await loadBooks(tx, scope, undefined) : books;
  const todayTrades = scope.empty
    ? []
    : (
        await listCycleTrades(tx, {
          accountIds: scope.accountIds,
          instrumentIds: scope.instrumentIds,
          strategyIds: f.strategyIds,
          versionIds: f.versionIds,
          mode: f.mode,
        })
      ).filter(
        (t) =>
          nyDate(t.openedAt) === today || (t.closedAt !== null && nyDate(t.closedAt) === today),
      );
  const todayAll = sessionChange(allBooks, todayTrades, today);
  let todayPct = todayAll.pct;
  if (!scope.filtered) {
    const all = f.to ? equitySeries(await loadAccounts(tx, scope, undefined)) : series;
    const at = all.findIndex((p) => p.date === today);
    const now = all[at];
    const prior = at > 0 ? all[at - 1] : undefined;
    todayPct =
      now?.index && (prior?.index || at === 0)
        ? pct(now.index.div(prior?.index ?? new Decimal(1)).minus(1))
        : null;
  }
  // A strategy on two accounts is two rows: one per account, never a blend (N309).
  const runAccount = new Map(allBooks.map((b) => [b.runtimeId, b.accountId]));
  const tradeAccount = (tr: CycleTrade) =>
    runAccount.get(tr.runtimeId) ?? tr.legs[0]?.accountId ?? '';
  const strategyKey = (strategyId: string, accountId: string) => `${strategyId}|${accountId}`;
  const todayByStrategy = new Map(
    [...groupBy(allBooks, (b) => strategyKey(b.strategyId, b.accountId)).entries()].map(
      ([key, g]) => [
        key,
        sessionChange(
          g.rows,
          todayTrades.filter((t) => strategyKey(t.strategyId, tradeAccount(t)) === key),
          today,
        ),
      ],
    ),
  );
  const accountRows = await tx
    .select({ id: tradingAccounts.id, name: tradingAccounts.nickname, mode: tradingAccounts.mode })
    .from(tradingAccounts);
  const accountInfo = new Map(accountRows.map((a) => [a.id, a]));

  // Each row's latest run, valued now (N519): what it started with and what it holds.
  const runIds = [...new Set(books.map((b) => b.runtimeId))];
  const runRows =
    runIds.length === 0
      ? []
      : await tx
          .select({
            id: strategyRuntimes.id,
            strategyId: strategyRuntimes.strategyId,
            startedAt: strategyRuntimes.startedAt,
            startingCapital: strategyRuntimes.startingCapital,
          })
          .from(strategyRuntimes)
          .where(inArray(strategyRuntimes.id, runIds));
  // The account a run's books are on (a stopped run may no longer name one).
  const bookAccount = new Map(books.map((b) => [b.runtimeId, b.accountId]));
  const latestRun = new Map<string, (typeof runRows)[number]>();
  for (const r of runRows) {
    const key = `${r.strategyId}|${bookAccount.get(r.id) ?? ''}`;
    const seen = latestRun.get(key);
    if (!seen || r.startedAt > seen.startedAt) latestRun.set(key, r);
  }
  const runMoney = await runBookEquities(tx, [...latestRun.values()]);

  const stats = tradeStats(closed.map((t) => new Decimal(t.net ?? 0)));
  const byStrategy = [
    ...groupBy(books, (b) => strategyKey(b.strategyId, b.accountId)).entries(),
  ].map(([key, g]) => {
    const t = bookTotals(g.rows, f);
    const first = g.rows[0];
    const id = first?.strategyId ?? '';
    const accountId = first?.accountId ?? '';
    const own = trades.filter((tr) => strategyKey(tr.strategyId, tradeAccount(tr)) === key);
    const peak = Decimal.max(t.peak, capitalOf(own));
    return {
      strategyId: id,
      strategyName: first?.strategyName ?? '',
      strategyNumber: first?.strategyNumber ?? null,
      category: first?.category ?? 'stock_etf',
      accountId,
      accountName: accountInfo.get(accountId)?.name ?? 'Removed account',
      accountMode: accountInfo.get(accountId)?.mode ?? 'paper',
      net: money(t.net),
      closedTrades: own.filter((tr) => tr.closedAt !== null && !tr.machine).length,
      machine: own.length > 0 && own.every((tr) => tr.machine),
      peakCapital: money(peak),
      returnOnPeakCapitalPct: returnOn(t.net, peak),
      todayPnl: money(todayByStrategy.get(key)?.change ?? ZERO),
      todayPct: todayByStrategy.get(key)?.pct ?? null,
      run: runFigures(latestRun.get(key), runMoney),
    };
  });
  const assetClasses = (
    await tx
      .selectDistinct({ assetClass: instruments.assetClass })
      .from(bookValuations)
      .innerJoin(instruments, eq(instruments.id, bookValuations.instrumentId))
  )
    .map((r) => r.assetClass as string)
    .sort();
  // Grouped by type (N413): totals of the rows in view, so they follow every filter.
  const byType = STRATEGY_CATEGORIES.flatMap((category) => {
    const rows = books.filter((b) => b.category === category);
    if (rows.length === 0) return [];
    return [
      {
        category,
        net: money(bookTotals(rows, f).net),
        strategies: new Set(rows.map((b) => b.strategyId)).size,
      },
    ];
  });
  // N778: each account's P/L beside its strategies', with what is left over.
  const portfolio: PortfolioAccount[] = scope.filtered
    ? []
    : [...groupBy(accounts, (a) => a.accountId).entries()].flatMap(([accountId, g]) => {
        const valued = g.rows.filter((r) => r.appEquity !== null && r.startingEquity !== null);
        const end = valued.filter((r) => inRange(r.sessionDate, f)).at(-1);
        if (!end) return [];
        const from = f.from;
        const prior = from ? valued.filter((r) => r.sessionDate < from).at(-1) : undefined;
        const broker = end.brokerEquity !== null && (!prior || prior.brokerEquity !== null);
        // Gain over starting equity (which carries deposits and corrections, N542).
        const gain = (r: (typeof valued)[number]) =>
          new Decimal((broker ? r.brokerEquity : r.appEquity) ?? 0).minus(r.startingEquity ?? 0);
        // To the cent first, so the three lines add up exactly as shown.
        const total = new Decimal(money(gain(end).minus(prior ? gain(prior) : ZERO)));
        const strategies = byStrategy
          .filter((row) => row.accountId === accountId)
          .reduce((sum, row) => sum.plus(row.net), ZERO);
        return [
          {
            accountId,
            accountName: end.accountName,
            accountMode: accountInfo.get(accountId)?.mode ?? 'paper',
            sessionDate: end.sessionDate,
            basis: broker ? 'broker' : 'app',
            total: money(total),
            strategies: money(strategies),
            notAssigned: money(total.minus(strategies)),
          } satisfies PortfolioAccount,
        ];
      });
  const byAsset = [...groupBy(books, (b) => b.instrumentId).entries()].map(([id, g]) => ({
    instrumentId: id,
    symbol: g.rows[0]?.symbol ?? '?',
    assetClass: g.rows[0]?.assetClass ?? '',
    net: money(bookTotals(g.rows, f).net),
  }));

  // Data quality: the latest valuation of each account in range, and every flagged close.
  const inScope = accounts.filter((a) => inRange(a.sessionDate, f));
  const latest = [...groupBy(inScope, (a) => a.accountId).values()].flatMap((g) =>
    g.rows.slice(-1),
  );
  if (!scope.filtered && latest.length > 0 && latest.every((a) => a.brokerEquity !== null)) {
    equity.brokerEnd = money(latest.reduce((t, a) => t.plus(a.brokerEquity ?? 0), ZERO));
  }
  const lastValuedAt = latest.reduce<Date | null>((m, a) => (!m || a.asOf > m ? a.asOf : m), null);
  // A close the broker's official close restated (ADR 0149) is listed too, even
  // when it now agrees, so a day that came back to $0.00 shows how.
  const restated = (a: (typeof inScope)[number]) => {
    const p = a.provisional as { difference?: string | null } | null;
    return (
      a.closeSource === 'official' &&
      p?.difference !== null &&
      p?.difference !== undefined &&
      !new Decimal(p.difference).isZero()
    );
  };
  // A missed close (N624) is listed too, so a day closed late is never silent.
  const missedClose = (a: (typeof inScope)[number]) =>
    a.closeSource === 'caught_up' || a.closeSource === 'missed';
  const differences = inScope
    .filter((a) => a.flagged || restated(a) || missedClose(a))
    .reverse()
    .map((a) => ({
      accountId: a.accountId,
      accountName: a.accountName,
      sessionDate: a.sessionDate,
      appEquity: a.appEquity === null ? null : money(new Decimal(a.appEquity)),
      brokerEquity: a.brokerEquity === null ? null : money(new Decimal(a.brokerEquity)),
      equityDifference: a.difference === null ? null : money(new Decimal(a.difference)),
      positions: a.positionDifferences as PositionDifference[],
      flagged: a.flagged,
      ...differenceSplit(a),
    }));

  return {
    currency: 'USD',
    from: f.from ?? null,
    to: f.to ?? null,
    filtered: scope.filtered,
    equity,
    sessions,
    shortHistory: sessions < MIN_SHARPE_DAYS,
    pnl: {
      net: money(totals.net),
      gross: money(totals.net.plus(totals.fees)),
      realized: money(totals.realized),
      unrealized: money(totals.unrealized),
      fees: money(totals.fees),
    },
    peakCapital: money(peakCapital),
    returnOnPeakCapitalPct: returnOn(totals.net, peakCapital),
    exposure: {
      gross: money(grossExposure),
      pctOfEquity: endEquity?.gt(0) ? pct(grossExposure.div(endEquity)) : null,
    },
    turnover: {
      traded: money(traded),
      pctOfEquity: averageEquity?.gt(0) ? pct(traded.div(averageEquity)) : null,
    },
    trades: {
      count: cycleTrades.length,
      open: cycleTrades.length - closed.length,
      closed: closed.length,
      wins: stats.wins,
      losses: stats.losses,
      winRatePct: stats.winRate ? pct(stats.winRate) : null,
      profitFactor: stats.profitFactor ? stats.profitFactor.toDecimalPlaces(2).toFixed(2) : null,
      averageNet: stats.averageNet ? money(stats.averageNet) : null,
      averageWin: stats.averageWin ? money(stats.averageWin) : null,
      averageLoss: stats.averageLoss ? money(stats.averageLoss) : null,
      best: stats.best ? money(stats.best) : null,
      worst: stats.worst ? money(stats.worst) : null,
    },
    byStrategy: byStrategy.sort((a, b) => new Decimal(b.net).cmp(a.net)),
    byAsset: byAsset.sort((a, b) => new Decimal(b.net).cmp(a.net)),
    byType,
    portfolio,
    today: { sessionDate: today, pnl: money(todayAll.change), pct: todayPct },
    assetClasses,
    dataQuality: {
      lastValuedAt: lastValuedAt?.toISOString() ?? null,
      staleMarks: latest.reduce((n, a) => n + a.staleMarks, 0),
      differences,
    },
  };
}

/** One run's results over today's session (N327), realized and unrealized apart. */
export interface RuntimeToday {
  /** Realized plus unrealized change over the session, in dollars. */
  pnl: string;
  realized: string;
  unrealized: string;
  /** The P/L over the capital at work that session; null with nothing at work. */
  pct: string | null;
}

/**
 * Today's return for each run (N327): the change in its books' realized and
 * unrealized P/L since the close before `today`, measured exactly as the
 * Performance Today column measures a strategy (N296), so the two agree.
 * Runs with no books get zero and no %.
 */
export async function runtimeTodayFigures(
  tx: Transaction,
  runtimeIds: readonly string[],
  today: string = valuationSession(new Date()).date,
): Promise<Map<string, RuntimeToday>> {
  const out = new Map<string, RuntimeToday>();
  if (runtimeIds.length === 0) return out;
  const books = await loadBooks(
    tx,
    { empty: false, filtered: true, runtimeIds: [...runtimeIds] },
    undefined,
  );
  if (books.length === 0) return out;
  const strategyIds = [...new Set(books.map((b) => b.strategyId))];
  const wanted = new Set(runtimeIds);
  const trades = (await listCycleTrades(tx, { strategyIds })).filter(
    (t) =>
      wanted.has(t.runtimeId) &&
      (nyDate(t.openedAt) === today || (t.closedAt !== null && nyDate(t.closedAt) === today)),
  );
  for (const [runtimeId, g] of groupBy(books, (b) => b.runtimeId)) {
    const { change, pct: p } = sessionChange(
      g.rows,
      trades.filter((t) => t.runtimeId === runtimeId),
      today,
    );
    const part = (m: (b: BookRow) => Decimal) => {
      const s = bookSeries(g.rows, m);
      return carried(s, today).minus(before(s, today));
    };
    out.set(runtimeId, {
      pnl: money(change),
      realized: money(part((b) => b.realized)),
      unrealized: money(part((b) => b.unrealized)),
      pct: p,
    });
  }
  return out;
}
