import {
  evaluateCondition,
  exitScheduleOf,
  groupStandingsView,
  hasComparisons,
  newRuntimeTriggerState,
  nyDate,
  rankUniverse,
  readsThisInstrument,
  scheduledPeriod,
  scheduleOf,
  selectionCount,
  selectionOf,
  slotModeOf,
  spanCovers,
  stepTrigger,
  tradingDays,
  withContext,
  type Bar,
  type BracketExecution,
  type Selection,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { seriesKey, strategyInstruments, watchOnlyInstruments } from '../data';
import { describeAssumptions, usedAuctionOpens } from '../inputs';
import { MarketView } from '../market';
import { computeMetrics } from '../metrics';
import {
  ENGINE_VERSION,
  SHARPE_METHOD,
  type BacktestFill,
  type BacktestResult,
  type BacktestTrade,
  type EquityPoint,
} from '../results';
import type { SimulationInput } from '../engine';
import { BracketFeatures, eligibleHourly } from './features';
import { commissionFor, bracketCosts } from './ledger';
import { runBracket, type BracketRunResult, type BracketSignal } from './run';
import type { BracketTrade, RStats } from './trades';

/**
 * N1005 (ADR 0266), Phase 3a-5: a bracket strategy's back test. `simulate` hands a definition
 * with `bracket` here, so Start, Mass Test, Railway and the Studio all run it the same way.
 *
 * The strategy's own rules still decide WHAT to buy and WHEN: Check Entry, What to trade (a
 * Selection group ranked point in time, or one instrument), Enter when and its trigger. The
 * bracket decides HOW: the frozen stop and U from the confirmation bar, risk sizing, the entry at
 * U on the next bar only, protection outside Check Exit, the profit-take and trail, and the
 * session-20 exit (which follows Check Exit, G3). Nothing here changes a strategy without
 * `bracket`.
 */

/** What a bracket run adds to its result, for the report and the checks. */
export interface BracketRunReport {
  profile: 'frozen_stop' | 'scale_out_trail' | 'custom';
  costs: BracketExecution['costs'];
  stats: RStats;
  counts: BracketRunResult['counts'];
  /** Signals and what became of them. */
  signals: {
    confirmed: number;
    placed: number;
    cycleOpen: number;
    noStop: number;
    /** Signals whose confirmation bar was incomplete (partsMissing): no entry from them. */
    incompleteConfirmation: number;
    /** 3b-1: the `lowBars` window was not on consecutive complete calendar slots. */
    lowWindow: number;
    /** 3b-1: the 14-slot ATR window had more defects than `BRACKET_ATR_WINDOW_MAX_DEFECTS`. */
    atrWindow: number;
    /** 3b-2: qualifying candidates already held or with a working entry (took no slot). */
    heldOrPending: number;
    /** 3b-2: qualifying candidates ranked below the count at that close. */
    rankedOut: number;
    noRisk: number;
    belowMinimumShares: number;
  };
  /** Bars on no calendar slot of the run, which were not traded. */
  offCalendarBars: number;
  /** Trailing levels not taken because their bar was incomplete. */
  trailIncompleteSkipped: number;
  /** Slots a held stock with a trail had no bar in: no trailing level from them. */
  trailMissingSkipped: number;
  /** 3b-1: hourly observations left out of the indicators, by reason (warm-up included). */
  indicatorLeftOut: { incomplete: number; offCalendar: number };
  /** How the entries ended, by final state. */
  entries: Record<string, number>;
  trades: BracketTrade[];
  /**
   * Section 8: money in = money out. gross − commissions − slippage = net, and the net of every
   * trade plus what is held at its last close = final equity − initial capital, to 1e-8 dollars.
   * A difference fails the run.
   */
  reconciliation: {
    grossPnl: string;
    commissions: string;
    slippage: string;
    netPnl: string;
    heldValue: string;
    finalEquityLessInitial: string;
    /**
     * 3b-3: the portfolio view. Realized = sale proceeds − the sold shares' average cost − all
     * commissions; unrealized = held shares at their last close − their average cost. Realized +
     * unrealized = net. Cash = initial − entry costs + sale proceeds − commissions, equal to the
     * ledger's cash, and cash + holdings = final equity.
     */
    realizedPnl: string;
    unrealizedPnl: string;
    cash: string;
    holdingsValue: string;
    finalEquity: string;
  };
}

export const BRACKET_ASSUMPTIONS = [
  'Bracket execution (N1005): one buy limit at U = frozen stop ÷ the entry ratio, rounded down to the tick, working on the next hourly bar only; what does not fill on that bar is canceled',
  'The frozen stop is the lowest low of the bars ending with the confirmation bar minus a multiple of the hourly Wilder ATR14, fixed at the confirmation close',
  'Shares are sized so a fall from U to the stop loses the risk % of equity marked to market at the confirmation close, within the cash left after open reservations and the order and exposure limits',
  'The protective stop works on every bar, whatever Check Exit says; on a bar that touches both the stop and the profit target, the stop comes first',
  'A scheduled liquidation is decided at the close of the bar ending one hour before the close of the holding session named by the rules (following Check Exit), and sells at the open of the bar starting one hour before the close (15:00 on a regular day, 12:00 on a 13:00 early close); if that bar is missing it sells at the next bar that exists',
  'The clock is the exchange calendar’s hourly slots (9:30–10:00, then clock hours to the close), not the bars that exist: an entry whose next slot has no bar expires unfilled, and a signal or a trailing level never comes from an incomplete bar',
  'Fills share one volume pool per stock per bar, at the run’s volume cap; a stop that fills in part keeps selling from the next bar',
  'Realized R = (exit proceeds − entry cost − commissions) ÷ (filled shares × (average entry − frozen stop)); slippage is in the prices and reported apart',
];

/**
 * 3b-2 (Yong, 2 Jan 2027, 15:03): how many qualifying candidates a Selection takes at a close. A
 * fixed count is that count; a percentage is floor(qualifying × % ÷ 100), at least 1 when any
 * qualify, and 0 when none do. "Qualifying" means every check passed, Enter when included. This
 * is separate from the position and capital limits, which apply afterwards.
 */
export function bracketSelectionCount(
  selection: Pick<Selection, 'count'>,
  qualifying: number,
): number {
  if (qualifying <= 0) return 0;
  return selectionCount(selection as Selection, qualifying);
}

export function bracketProfileName(b: BracketExecution): BracketRunReport['profile'] {
  const p = b.protection;
  if (!p.profitTake && !p.trail) return 'frozen_stop';
  if (p.profitTake && p.trail) return 'scale_out_trail';
  return 'custom';
}

export function simulateBracket(input: SimulationInput): BacktestResult {
  const { definition: def, instruments, inputs, data, members = [], memberSpans } = input;
  const bracket = def.bracket;
  if (!bracket) throw new Error('simulateBracket needs a definition with bracket execution');
  if (inputs.interval !== '1h')
    throw new Error(
      `Bracket execution runs on hourly bars; this run's bars are ${inputs.interval}`,
    );
  const warnings = new Map<string, { message: string; count: number }>();
  const warn = (code: string, message: string, n = 1) => {
    const w = warnings.get(code);
    if (w) w.count += n;
    else warnings.set(code, { message, count: n });
  };
  for (const w of data.warnings) warn(`data:${w}`, w);

  const watchOnly = watchOnlyInstruments(instruments);
  // 3b-1: the rules read the same eligible hourly observations as the features: a regular-session
  // hourly bar that is off the calendar or incomplete is left out of every hourly series, so no
  // Enter when comparison, ranking or indicator can see it. Other bar sizes are as loaded.
  const viewSeries = new Map<string, Bar[]>();
  for (const [key, bars] of data.series)
    viewSeries.set(
      key,
      key.includes('|1h|') && key.endsWith('|regular') ? eligibleHourly(bars) : bars,
    );
  const view = new MarketView(
    viewSeries,
    watchOnly,
    data.fundamentals,
    data.options,
    data.events,
    data.ml,
  );
  const symbol = (id: string) => instruments.get(id)?.symbol ?? '?';
  const execKey = (instrumentId: string) =>
    seriesKey({
      instrumentId,
      interval: inputs.interval,
      adjustment: inputs.adjustment,
      session: 'regular',
    });

  // Each traded stock's execution bars: all of them (warm-up too) for the features, the run's
  // days for the execution.
  const traded = strategyInstruments(def, members).filter((id) => !watchOnly.has(id));
  const features = new Map<string, BracketFeatures>();
  const runBars = new Map<string, Bar[]>();
  /** Each stock's bars as loaded, by end, to say why a confirmation bar was left out. */
  const loadedByEnd = new Map<string, Map<number, Bar>>();
  for (const id of traded) {
    const all = data.series.get(execKey(id)) ?? [];
    if (all.length === 0) continue;
    features.set(id, new BracketFeatures(all, bracket));
    loadedByEnd.set(id, new Map(all.map((b) => [Date.parse(b.end), b])));
    const inRun = all.filter((b) => {
      const day = nyDate(b.start);
      return day >= inputs.from && day <= inputs.to;
    });
    if (inRun.length > 0) runBars.set(id, inRun);
  }
  if (runBars.size === 0) warn('no_bars', 'There are no bars in the selected dates');

  const mode = slotModeOf(def);
  const schedule = scheduleOf(def);
  const exitSchedule = exitScheduleOf(def);
  const selection = selectionOf(def);
  const perCandidate = mode === 'selection' && readsThisInstrument(def.entry.condition);
  const single = mode === 'none' ? def.entry.orders[0]?.instrumentId : undefined;
  const trigger = newRuntimeTriggerState();
  const options = { beforeOpenAtClose: true };
  let lastPeriod: string | undefined;
  let lastExitPeriod: string | undefined;
  let viewAt = Number.NEGATIVE_INFINITY;
  const advance = (t: number) => {
    if (t > viewAt) view.advance((viewAt = t));
  };
  const membersOnDay = (day: string): readonly string[] =>
    memberSpans
      ? members.filter((id) => memberSpans.get(id)?.some((s) => spanCovers(s, day)) === true)
      : members;
  let confirmed = 0;
  let noStop = 0;
  let incompleteConfirmation = 0;
  let lowWindow = 0;
  /** 3b-2: qualifying candidates that took no slot, by reason. */
  const qualification = { heldOrPending: 0, rankedOut: 0 };
  let atrWindow = 0;

  /** Whether a stock's data allow a new entry at this close: its frozen stop, or why not. */
  type Qualified =
    { stop: Decimal } | { skip: 'incomplete' | 'low_window' | 'atr_window' | 'no_stop' };
  const qualify = (id: string, closeAt: number): Qualified => {
    if ((loadedByEnd.get(id)?.get(closeAt)?.partsMissing ?? 0) > 0) return { skip: 'incomplete' };
    const f = features.get(id);
    const e = f ? f.entryStop(closeAt) : { skip: 'no_bar' as const };
    if ('stop' in e) return e;
    return { skip: e.skip === 'low_window' || e.skip === 'atr_window' ? e.skip : 'no_stop' };
  };
  const countSkip = (q: Qualified) => {
    if ('stop' in q) return;
    if (q.skip === 'incomplete') incompleteConfirmation += 1;
    else if (q.skip === 'low_window') lowWindow += 1;
    else if (q.skip === 'atr_window') atrWindow += 1;
    else noStop += 1;
  };

  const signals = (closeAt: number, canEnter: (id: string) => boolean): BracketSignal[] => {
    advance(closeAt);
    const period = scheduledPeriod(schedule, closeAt, lastPeriod, closeAt, options);
    if (period === undefined) return [];
    lastPeriod = period;
    const out: BracketSignal[] = [];
    if (mode === 'selection' && selection) {
      // 3b-2 (Yong, 2 Jan 14:51): point-in-time members -> data and strategy eligibility ->
      // Enter when -> rank the qualifying -> take the best, so a well-ranked stock that fails
      // Enter when, lacks data, or is already held or pending never takes a slot.
      const today = membersOnDay(nyDate(new Date(closeAt - 1).toISOString()));
      const sview = groupStandingsView(def, today, view);
      if (
        !perCandidate &&
        hasComparisons(def.entry.condition) &&
        evaluateCondition(def.entry.condition, sview) !== true
      )
        return [];
      const ranking = rankUniverse(selection, today, sview, symbol);
      // Ranked in order; ties by symbol, then instrument id (deterministic whatever the input order).
      const ranked = ranking.rows
        .filter((row) => row.rank !== null)
        .sort(
          (a, z) => (a.rank ?? 0) - (z.rank ?? 0) || a.instrumentId.localeCompare(z.instrumentId),
        );
      const checked = ranked.map((row) => ({
        id: row.instrumentId,
        q: qualify(row.instrumentId, closeAt),
      }));
      // Qualifying: Enter when true, the data allow an entry, and no cycle is open.
      const qualifying: { id: string; stop: Decimal }[] = [];
      for (const { id, q } of checked) {
        const wants =
          !perCandidate || evaluateCondition(def.entry.condition, withContext(sview, id)) === true;
        if (!wants) continue;
        confirmed += 1;
        if (!('stop' in q)) countSkip(q);
        else if (!canEnter(id)) qualification.heldOrPending += 1;
        else qualifying.push({ id, stop: q.stop });
      }
      // The count: fixed, or a percentage of the qualifying candidates, at least 1 (Yong's
      // decision of 2 Jan, 15:02: "Candidates with a signal").
      const count = bracketSelectionCount(selection, qualifying.length);
      qualifying.forEach(({ id, stop }, i) => {
        if (i < count) out.push({ instrumentId: id, stop, rank: i });
        else qualification.rankedOut += 1;
      });
      return out;
    }
    if (single) {
      const truth = hasComparisons(def.entry.condition)
        ? evaluateCondition(def.entry.condition, view)
        : true;
      if (stepTrigger(trigger.entryTrigger, truth, closeAt, def.entry.trigger)) {
        confirmed += 1;
        const q = qualify(single, closeAt);
        if ('stop' in q) out.push({ instrumentId: single, stop: q.stop, rank: 0 });
        else countSkip(q);
      }
    }
    return out;
  };

  const run = runBracket({
    bracket,
    initialCash: inputs.initialCapital,
    maxVolumePct: inputs.maxVolumePct,
    bars: runBars,
    days: tradingDays(inputs.from, inputs.to),
    signals,
    checkExit: (closeAt) => {
      if (!exitSchedule) return true;
      const p = scheduledPeriod(exitSchedule, closeAt, lastExitPeriod, closeAt, options);
      if (p !== undefined) lastExitPeriod = p;
      return p !== undefined;
    },
    ...(memberSpans
      ? {
          inGroup: (id: string, day: string) =>
            memberSpans.get(id)?.some((s) => spanCovers(s, day)) === true,
        }
      : {}),
    trailLevel: (id, seen) => {
      const last = seen.at(-1);
      return last ? features.get(id)?.trailLevel(Date.parse(last.end)) : undefined;
    },
    maxOrderNotional: def.risk.maxOrderNotional,
    maxExposure: def.risk.maxStrategyExposure,
  });
  if (noStop > 0)
    warn(
      'bracket_no_stop',
      'Signals skipped: the stock had no bar at the confirmation close, or too few bars for ATR14',
      noStop,
    );
  if (lowWindow > 0)
    warn(
      'bracket_low_window',
      `Signals skipped: the ${bracket.protection.initial.lowBars}-bar low window was not on consecutive complete calendar slots`,
      lowWindow,
    );
  if (atrWindow > 0)
    warn(
      'bracket_atr_window',
      'Signals skipped: the 14-slot ATR window had more missing or left-out slots than allowed',
      atrWindow,
    );
  let leftOutIncomplete = 0;
  let leftOutOffCalendar = 0;
  for (const f of features.values()) {
    leftOutIncomplete += f.leftOut.incomplete;
    leftOutOffCalendar += f.leftOut.offCalendar;
  }
  if (incompleteConfirmation > 0)
    warn(
      'bracket_incomplete_confirmation',
      'Signals skipped: the confirmation bar was missing part of its hour',
      incompleteConfirmation,
    );
  if (run.offCalendarBars > 0)
    warn(
      'bracket_off_calendar',
      'Bars outside the exchange calendar’s hourly slots were not traded',
      run.offCalendarBars,
    );
  return bracketResult(
    def,
    input,
    run,
    {
      confirmed,
      noStop,
      incompleteConfirmation,
      lowWindow,
      atrWindow,
      leftOut: { incomplete: leftOutIncomplete, offCalendar: leftOutOffCalendar },
      qualification,
    },
    warnings,
    symbol,
  );
}

function bracketResult(
  def: StrategyDefinition,
  input: SimulationInput,
  run: BracketRunResult,
  sig: {
    confirmed: number;
    noStop: number;
    incompleteConfirmation: number;
    lowWindow: number;
    atrWindow: number;
    leftOut: { incomplete: number; offCalendar: number };
    qualification: { heldOrPending: number; rankedOut: number };
  },
  warnings: Map<string, { message: string; count: number }>,
  symbol: (id: string) => string,
): BacktestResult {
  const bracket = def.bracket as BracketExecution;
  const { inputs, data } = input;
  const costs = bracketCosts(bracket.costs);
  const initial = new Decimal(inputs.initialCapital);
  const legId = def.entry.orders[0]?.id ?? 'entry';
  const cycleOf = new Map(run.entries.map((e, i) => [e.id, i + 1]));

  const fills: BacktestFill[] = [];
  const trades: BacktestTrade[] = [];
  let gross = new Decimal(0);
  let net = new Decimal(0);
  let heldValue = new Decimal(0);
  let realized = new Decimal(0);
  let unrealized = new Decimal(0);
  let cashFlow = new Decimal(0);
  const heldBy = new Map(run.held.map((h) => [h.instrumentId, h]));
  for (const t of run.trades) {
    const cycle = cycleOf.get(t.entryId) ?? 0;
    const held = t.status === 'open' ? heldBy.get(t.instrumentId) : undefined;
    const heldShares = new Decimal(held?.shares ?? 0);
    const value = heldShares.times(held?.lastClose ?? 0);
    heldValue = heldValue.plus(value);
    // Money in and out of this trade, with what is held valued at its last close.
    const tradeNet = new Decimal(t.exitProceeds)
      .plus(value)
      .minus(t.entryCost)
      .minus(t.commissions);
    const tradeGross = tradeNet.plus(t.commissions).plus(t.slippage);
    gross = gross.plus(tradeGross);
    net = net.plus(tradeNet);
    const avg = new Decimal(t.averageEntry);
    const sold = new Decimal(t.filled).minus(heldShares);
    realized = realized.plus(
      new Decimal(t.exitProceeds).minus(sold.times(avg)).minus(t.commissions),
    );
    unrealized = unrealized.plus(value.minus(heldShares.times(avg)));
    cashFlow = cashFlow.plus(t.exitProceeds).minus(t.entryCost).minus(t.commissions);
    trades.push({
      cycle,
      status: t.status,
      entryTime: null,
      exitTime: t.status === 'closed' ? (t.exits.at(-1)?.time ?? null) : null,
      legs: [
        {
          legId,
          legLabel: 'Bracket entry',
          phase: 'entry',
          instrumentId: t.instrumentId,
          symbol: symbol(t.instrumentId),
          side: 'buy',
          quantity: t.filled,
          averagePrice: t.averageEntry,
        },
      ],
      grossPnl: tradeGross.toDecimalPlaces(2).toString(),
      costs: new Decimal(t.commissions).plus(t.slippage).toDecimalPlaces(2).toString(),
      netPnl: tradeNet.toDecimalPlaces(2).toString(),
      returnPct: new Decimal(t.entryCost).gt(0)
        ? tradeNet.div(t.entryCost).times(100).toDecimalPlaces(2).toString()
        : null,
      entryValue: new Decimal(t.entryCost).toDecimalPlaces(2).toString(),
      direction: 'long',
    });
  }
  // The fills, from the trades' own records (entry first, then each sale).
  for (const t of run.trades) {
    const cycle = cycleOf.get(t.entryId) ?? 0;
    const entryFill = run.fills.filter((f) => f.orderId === t.entryId);
    for (const f of entryFill)
      fills.push({
        time: f.time,
        cycle,
        legId: f.side === 'buy' ? legId : `bracket_${f.reason ?? 'exit'}`,
        legLabel: f.side === 'buy' ? 'Bracket entry' : `Bracket ${f.reason ?? 'exit'}`,
        phase: f.side === 'buy' ? 'entry' : 'exit',
        instrumentId: f.instrumentId,
        symbol: symbol(f.instrumentId),
        side: f.side,
        quantity: f.shares.toString(),
        price: f.price.toString(),
        commission: commissionFor(f.shares, costs).toString(),
        slippage: new Decimal(f.price).minus(f.base).abs().times(f.shares).toString(),
      });
    const first = entryFill.find((f) => f.side === 'buy');
    const trade = trades.find((x) => x.cycle === cycle);
    if (trade && first) trade.entryTime = first.time;
  }
  fills.sort((a, b) => a.time.localeCompare(b.time) || a.cycle - b.cycle);

  const equity: EquityPoint[] = run.equity.map((p) => ({
    time: p.time,
    equity: new Decimal(p.equity).toDecimalPlaces(2).toString(),
    cash: new Decimal(p.totalCash).toDecimalPlaces(2).toString(),
    grossExposure: new Decimal(p.exposure).toDecimalPlaces(2).toString(),
    netExposure: new Decimal(p.exposure).toDecimalPlaces(2).toString(),
  }));
  const final = new Decimal(run.totals.finalEquity);
  const commissions = new Decimal(run.totals.commissions);
  const slippage = new Decimal(run.totals.slippage);
  // Section 8: the trades' money adds up to the ledger's, exactly.
  // Compared to 1e-8 dollars: the ledger and the trade records add the same amounts in another
  // order, and Decimal keeps 20 significant digits.
  const moved = final.minus(initial);
  const same = (a: Decimal, b: Decimal) => a.minus(b).abs().lt('1e-8');
  const cash = initial.plus(cashFlow);
  const ledgerCash = new Decimal(run.equity.at(-1)?.totalCash ?? initial);
  if (
    !same(net, moved) ||
    !same(gross.minus(commissions).minus(slippage), net) ||
    !same(realized.plus(unrealized), net) ||
    !same(cash, ledgerCash) ||
    !same(cash.plus(heldValue), final)
  )
    throw new Error(
      `Bracket reconciliation failed: trades net ${net}, equity moved ${moved}, gross ${gross}, ` +
        `commissions ${commissions}, slippage ${slippage}, realized ${realized}, unrealized ` +
        `${unrealized}, cash ${cash} against the ledger's ${ledgerCash}. Nothing was reported.`,
    );

  const entries: Record<string, number> = {};
  for (const e of run.entries) entries[e.status] = (entries[e.status] ?? 0) + 1;
  const outcome = (o: string) => run.decisions.filter((d) => d.outcome === o).length;
  const report: BracketRunReport = {
    profile: bracketProfileName(bracket),
    costs: { ...bracket.costs },
    stats: run.stats,
    counts: run.counts,
    signals: {
      confirmed: sig.confirmed,
      placed: outcome('placed'),
      cycleOpen: outcome('cycle_open'),
      noStop: sig.noStop,
      incompleteConfirmation: sig.incompleteConfirmation,
      lowWindow: sig.lowWindow,
      atrWindow: sig.atrWindow,
      heldOrPending: sig.qualification.heldOrPending,
      rankedOut: sig.qualification.rankedOut,
      noRisk: outcome('no_risk'),
      belowMinimumShares: outcome('below_minimum_shares'),
    },
    offCalendarBars: run.offCalendarBars,
    trailIncompleteSkipped: run.trailIncompleteSkipped,
    trailMissingSkipped: run.trailMissingSkipped,
    indicatorLeftOut: sig.leftOut,
    entries,
    trades: run.trades,
    reconciliation: {
      grossPnl: gross.toString(),
      commissions: commissions.toString(),
      slippage: slippage.toString(),
      netPnl: net.toString(),
      heldValue: heldValue.toString(),
      finalEquityLessInitial: moved.toString(),
      realizedPnl: realized.toString(),
      unrealizedPnl: unrealized.toString(),
      cash: cash.toString(),
      holdingsValue: heldValue.toString(),
      finalEquity: final.toString(),
    },
  };
  const unavailable = run.stats.rUnavailable;
  if (unavailable > 0)
    warnings.set('bracket_r_unavailable', {
      message:
        'Trades entered at or below their frozen stop (a gap at entry): money kept, R unavailable, left out of the R statistics',
      count: unavailable,
    });
  const traded = [...new Set(run.trades.map((t) => t.instrumentId))];
  return {
    engineVersion: ENGINE_VERSION,
    dataVersions: data.dataVersions,
    assumptions: [
      ...describeAssumptions(inputs, { auctionOpens: usedAuctionOpens(data.warnings) }),
      ...BRACKET_ASSUMPTIONS,
    ],
    sharpeMethod: SHARPE_METHOD,
    metrics: computeMetrics({
      initial,
      equity,
      trades,
      orders: run.entries.length,
      fills: fills.length,
      commission: commissions,
      slippage,
      borrow: new Decimal(0),
    }),
    equity,
    trades,
    fills,
    contributions: [],
    warnings: [...warnings].map(([code, w]) => ({ code, ...w })),
    symbols: Object.fromEntries(traded.map((id) => [id, symbol(id)])),
    bracket: report,
  };
}
