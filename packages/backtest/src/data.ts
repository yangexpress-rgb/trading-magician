import { bracketWarmupBars } from './bracket/features';
import {
  allOrders,
  addDays,
  BrokerUnavailableError,
  CONTEXT_INSTRUMENT_ID,
  contextInstruments,
  definitionSeries,
  getIndicator,
  isIndicatorOnlyClass,
  indexListingBySymbol,
  referencedInstruments,
  resolveIndicatorParams,
  scheduleBarMinutes,
  riskSeries,
  type Bar,
  type BarInterval,
  type FundamentalObservation,
  hasOptionLegs,
  type HistoricalDataProvider,
  type IndicatorExpr,
  type MarketExpr,
  type EventData,
  type MlPredictionData,
  type OptionSignal,
  type PriceAdjustment,
  type Session,
  type StrategyDefinition,
  UnsupportedBarRequestError,
} from '@tm/domain';
import type { BacktestInputs, BacktestInterval } from './inputs';

/** One bar series the run needs: an instrument at an interval, adjustment and session. */
export interface SeriesSpec {
  instrumentId: string;
  interval: BarInterval;
  adjustment: PriceAdjustment;
  session: Session;
}

export const seriesKey = (s: SeriesSpec) =>
  `${s.instrumentId}|${s.interval}|${s.adjustment}|${s.session}`;

export interface InstrumentRef {
  symbol: string;
  assetClass: string;
  lotSize: string;
  /** Whether the broker lends it for shorting; absent or null when unknown (v1.2 item 8). */
  shortable?: boolean | null;
  /**
   * The contract multiplier, only where it isn't 1 (an option contract: 100;
   * options brief v0.2 §5.7, ADR 0123). Absent for every stock and ETF.
   */
  multiplier?: string;
  /** An option contract's terms (ADR 0123): its underlying, right, strike and expiry. */
  option?: { underlyingId: string; right: 'call' | 'put'; strike: string; expiry: string };
}

/** Bars the engine runs on, keyed by `seriesKey`, plus where they came from. */
export interface LoadedData {
  series: Map<string, Bar[]>;
  dataVersions: string[];
  warnings: string[];
  /** N788: series left out of the run (a group member whose bars failed), with why. */
  leftOut?: { symbol: string; reason: string }[];
  /** Point-in-time company filings by instrument id (v1.2 item 6), when the strategy reads any. */
  fundamentals?: Map<string, FundamentalObservation[]>;
  /** End-of-day options signals by underlying id (options brief v2 §5.3), when the strategy reads any. */
  options?: Map<string, OptionSignal[]>;
  /** Earnings, deals and rates (free data feeds brief v1 §6), when the strategy reads any. */
  events?: EventData;
  /** Stored model scores by model key, then instrument id (ML brief v1 §8), when the strategy reads any. */
  ml?: MlPredictionData;
}

type SeriesExpr = MarketExpr | IndicatorExpr;

/**
 * Every series the rules read: market and indicator expressions in
 * conditions and order prices (a position value reads its interval's
 * close), what metrics and statistical functions read further back, and
 * "this instrument" expanded to every universe member or leg (v1.2).
 * `members` are a Selection group's resolved universe.
 */
export function seriesExprs(
  def: StrategyDefinition,
  members: readonly string[] = [],
): SeriesExpr[] {
  return definitionSeries(def, members);
}

/** Instruments a run trades or reads, "this instrument" resolved. */
export function strategyInstruments(
  def: StrategyDefinition,
  members: readonly string[] = [],
): string[] {
  const ids = new Set<string>([
    ...seriesExprs(def, members).map((e) => e.instrumentId),
    ...allOrders(def).map((o) => o.instrumentId),
    ...contextInstruments(def, members),
    ...referencedInstruments(def),
  ]);
  ids.delete(CONTEXT_INSTRUMENT_ID);
  return [...ids];
}

/** Bars of history an expression needs before its first value. */
function lookbackBars(e: SeriesExpr): number {
  // One extra bar so "crosses" can compare with the previous value.
  const base = e.offset + 2;
  if (e.kind === 'market') return base;
  const spec = getIndicator(e.name);
  return spec ? base + spec.lookback(resolveIndicatorParams(spec, e.params)) : base;
}

/** Calendar days that hold at least `bars` bars of an interval, with a margin for holidays. */
function warmupDays(interval: BarInterval, bars: number): number {
  const tradingDays: Record<BarInterval, number> = {
    '1m': bars / 390,
    '5m': bars / 78,
    '15m': bars / 26,
    '30m': bars / 13,
    '1h': bars / 6.5,
    '4h': bars / 2,
    '1d': bars,
    '1w': bars * 5,
  };
  return Math.ceil((tradingDays[interval] ?? bars) * 1.5) + 7;
}

export interface SeriesPlan {
  spec: SeriesSpec;
  from: string;
  to: string;
  /** Bars the rules read back from the newest one (offsets and indicator warm-up). */
  bars?: number;
}

/**
 * Plans for a list of series read from `from` to `to`, each starting early
 * enough for its offset and indicator warm-up: for jobs that read registry
 * metrics without a strategy, such as the ML feature snapshots (ADR 0086).
 */
export function planExprs(exprs: readonly SeriesExpr[], from: string, to: string): SeriesPlan[] {
  const plans = new Map<string, { spec: SeriesSpec; bars: number }>();
  for (const e of exprs) {
    const spec = {
      instrumentId: e.instrumentId,
      interval: e.interval,
      adjustment: e.adjustment,
      session: e.session,
    };
    const key = seriesKey(spec);
    const bars = lookbackBars(e);
    const existing = plans.get(key);
    if (!existing || existing.bars < bars) plans.set(key, { spec, bars });
  }
  return [...plans.values()].map(({ spec, bars }) => ({
    spec,
    bars,
    from: addDays(from, -warmupDays(spec.interval, bars)),
    to,
  }));
}

/**
 * The bar series a run needs: one per distinct series in the rules, plus the
 * execution series (run interval and adjustment) for every instrument used,
 * each starting early enough to warm up its indicators.
 */
export function planSeries(
  def: StrategyDefinition,
  inputs: BacktestInputs,
  members: readonly string[] = [],
  /**
   * Indicator-only instruments (indices, v1.2 item 5): read by the rules at
   * their own interval, never traded, so they need no execution series.
   */
  watchOnly: ReadonlySet<string> = new Set(),
): SeriesPlan[] {
  const plans = new Map<string, { spec: SeriesSpec; bars: number }>();
  const need = (spec: SeriesSpec, bars: number) => {
    const key = seriesKey(spec);
    const existing = plans.get(key);
    if (!existing || existing.bars < bars) plans.set(key, { spec, bars });
  };
  const instruments = new Set<string>();
  // ATR sizing and ATR stops read daily bars on the fill price basis (v1.2 item 9).
  for (const e of [...seriesExprs(def, members), ...riskSeries(def, inputs.adjustment)]) {
    instruments.add(e.instrumentId);
    need(
      {
        instrumentId: e.instrumentId,
        interval: e.interval,
        adjustment: e.adjustment,
        session: e.session,
      },
      lookbackBars(e),
    );
  }
  for (const id of strategyInstruments(def, members)) instruments.add(id);
  // N1005: bracket execution reads ATR14, the EMA and the stop's low from the execution bars.
  const execBars = def.bracket ? bracketWarmupBars(def.bracket) : 2;
  for (const instrumentId of instruments) {
    if (watchOnly.has(instrumentId)) continue;
    need(
      {
        instrumentId,
        interval: inputs.interval,
        adjustment: inputs.adjustment,
        session: 'regular',
      },
      execBars,
    );
  }
  return [...plans.values()].map(({ spec, bars }) => ({
    spec,
    bars,
    from: addDays(inputs.from, -warmupDays(spec.interval, bars)),
    to: inputs.to,
  }));
}

/**
 * Instruments of a run that can only be watched (indices, v1.2 item 5), with
 * the age limit of those that have one (FNG, ADR 0140): older values read unknown.
 */
export interface WatchOnlyInstruments extends ReadonlySet<string> {
  readonly maxAgeTradingDays?: ReadonlyMap<string, number>;
}

export function watchOnlyInstruments(
  instruments: ReadonlyMap<string, InstrumentRef>,
): Set<string> & { maxAgeTradingDays: Map<string, number> } {
  const out = Object.assign(new Set<string>(), { maxAgeTradingDays: new Map<string, number>() });
  for (const [id, ref] of instruments) {
    if (!isIndicatorOnlyClass(ref.assetClass)) continue;
    out.add(id);
    const max = indexListingBySymbol(ref.symbol)?.maxAgeTradingDays;
    if (max !== undefined) out.maxAgeTradingDays.set(id, max);
  }
  return out;
}

/**
 * Bars for one instrument could not be loaded. The message names the symbol
 * and, for the errors whose text is meant for people (feed unreachable or
 * throttled, a feed's own refusal), why; it never carries a key.
 */
export class BarLoadError extends Error {
  constructor(
    readonly symbol: string,
    cause: unknown,
  ) {
    super(`Bars for ${symbol} could not be loaded: ${reasonOf(cause)}`);
    this.name = 'BarLoadError';
  }
}

/** Errors whose messages are written for people and never hold a secret. */
const PEOPLE_FACING = new Set([
  'AlpacaUnavailableError',
  'AlpacaRateLimitError',
  'AlpacaAuthError',
  'AlpacaRequestError',
  'CustomFetchError',
]);

function reasonOf(error: unknown): string {
  if (error instanceof BrokerUnavailableError || error instanceof UnsupportedBarRequestError)
    return error.message;
  if (error instanceof Error && PEOPLE_FACING.has(error.name)) return error.message;
  return 'the data feed failed unexpectedly';
}

/** Series a back test asks its feed for at once (N709, ADR 0196). */
export const LOAD_CONCURRENCY = 8;

/**
 * What a run needs from a bar feed (N814): the one call `loadData` makes. The
 * worker passes its provider; the Studio its local store.
 */
export type BarSource = Pick<HistoricalDataProvider, 'getBars'>;

/** Fetches every planned series from the provider. */
export async function loadData(
  provider: BarSource,
  plans: readonly SeriesPlan[],
  instruments: ReadonlyMap<string, InstrumentRef>,
  /** Called after each series, e.g. to keep a queue lease while hundreds load. */
  onProgress?: () => Promise<void>,
  /**
   * Instruments that may be left out when their bars fail, such as a
   * Selection group's members: the run goes on without them and says so.
   * Any other instrument's failure stops the run, naming it.
   */
  optional: ReadonlySet<string> = new Set(),
  /** Series asked for at once (N709). */
  concurrency: number = LOAD_CONCURRENCY,
): Promise<LoadedData> {
  const series = new Map<string, Bar[]>();
  const versions = new Set<string>();
  const warnings = new Set<string>();
  /** Each series warning with the symbols that gave it; one every series gave is shown once. */
  const bySeries = new Map<string, string[]>();
  let loaded = 0;
  const leftOut = new Map<string, string>();
  type Loaded = Awaited<ReturnType<HistoricalDataProvider['getBars']>>;
  // Series load a few at a time (N709, ADR 0196): on a paid Alpaca plan the key
  // allows far more than one request at a time, and an S&P 500 run spent most
  // of its loading time waiting on one reply after another. Results are kept
  // in plan order, so the run reads exactly as when they loaded one by one.
  const results: (Loaded | undefined)[] = new Array(plans.length);
  let next = 0;
  let failure: unknown;
  const work = async () => {
    for (let i = next++; i < plans.length && failure === undefined; i = next++) {
      const plan = plans[i] as SeriesPlan;
      const instrument = instruments.get(plan.spec.instrumentId);
      if (!instrument) {
        failure ??= new Error('The strategy uses an instrument that no longer exists');
        return;
      }
      if (leftOut.has(plan.spec.instrumentId)) continue;
      try {
        results[i] = await provider.getBars({
          ...plan.spec,
          symbol: instrument.symbol,
          assetClass: instrument.assetClass,
          from: plan.from,
          to: plan.to,
        });
      } catch (error) {
        if (!optional.has(plan.spec.instrumentId)) {
          failure ??= new BarLoadError(instrument.symbol, error);
          return;
        }
        if (!leftOut.has(plan.spec.instrumentId))
          leftOut.set(plan.spec.instrumentId, `${instrument.symbol} (${reasonOf(error)})`);
      }
      await onProgress?.();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, plans.length)) }, work));
  if (failure !== undefined) throw failure;
  plans.forEach((plan, i) => {
    const result = results[i];
    if (!result || leftOut.has(plan.spec.instrumentId)) return;
    const instrument = instruments.get(plan.spec.instrumentId) as InstrumentRef;
    series.set(seriesKey(plan.spec), result.bars);
    versions.add(result.dataVersion);
    loaded++;
    for (const w of result.warnings)
      bySeries.set(w, [...(bySeries.get(w) ?? []), instrument.symbol]);
  });
  for (const [w, symbols] of bySeries) {
    if (loaded > 1 && symbols.length === loaded) warnings.add(w);
    else for (const s of new Set(symbols)) warnings.add(`${s}: ${w}`);
  }
  if (leftOut.size > 0) {
    const list = [...leftOut.values()];
    warnings.add(
      `${list.length} ${list.length === 1 ? 'member was' : 'members were'} left out because ${list.length === 1 ? 'its' : 'their'} bars could not be loaded: ${list.slice(0, 5).join('; ')}${list.length > 5 ? '…' : ''}`.slice(
        0,
        500,
      ),
    );
  }
  return {
    series,
    dataVersions: [...versions].sort(),
    warnings: [...warnings],
    ...(leftOut.size > 0
      ? {
          leftOut: [...leftOut.values()].map((v) => {
            const at = v.indexOf(' (');
            return at < 0
              ? { symbol: v, reason: 'its bars could not be loaded' }
              : { symbol: v.slice(0, at), reason: v.slice(at + 2, -1) };
          }),
        }
      : {}),
  };
}

/** Minutes in each bar size, to compare them. */
const INTERVAL_MINUTES: Record<BarInterval, number> = {
  '1m': 1,
  '5m': 5,
  '15m': 15,
  '30m': 30,
  '1h': 60,
  '4h': 240,
  '1d': 1440,
  '1w': 10_080,
};

/**
 * The run interval that matches the rules (N179, ADR 0063): conditions on
 * 1-minute bars, or a 1-minute check cadence, run on 1-minute bars (N945, ADR 0238);
 * other bars shorter than an hour run on 5-minute bars, on hourly or 4-hour bars
 * hourly, otherwise daily; a picked bar cadence for Entry (N184) counts as a
 * condition on bars of its size. `finest` is the shortest bar size any condition,
 * indicator or order price reads, or undefined when none reads bars.
 *
 * A strategy with an options leg always runs on daily bars (N446): Alpaca keeps
 * option contract bars by the day, so an intraday Check Entry or Check Exit
 * (the Wheel and options process default is the 1st 30-minute bar) is tested
 * at each day's close, with a note on the run. Paper runs keep the set time.
 */
export function matchingBacktestInterval(def: StrategyDefinition): {
  interval: BacktestInterval;
  finest: BarInterval | undefined;
} {
  let finest: BarInterval | undefined;
  // "This instrument" stands for itself, so a Selection group's rules count before its universe is known.
  for (const e of seriesExprs(def, [CONTEXT_INSTRUMENT_ID])) {
    if (!finest || INTERVAL_MINUTES[e.interval] < INTERVAL_MINUTES[finest]) finest = e.interval;
  }
  let minutes = finest ? INTERVAL_MINUTES[finest] : INTERVAL_MINUTES['1d'];
  // A picked bar cadence for Entry asks for bars at least that fine (N184).
  // Checks after the open (N226) ask for bars as fine as that first bar.
  const cadence = scheduleBarMinutes(def.entry.schedule);
  if (cadence !== undefined) minutes = Math.min(minutes, cadence);
  // So does a picked bar cadence for Exit (ADR 0073).
  const exitCadence = scheduleBarMinutes(def.exit.schedule);
  if (exitCadence !== undefined) minutes = Math.min(minutes, exitCadence);
  if (hasOptionLegs(def)) return { interval: '1d', finest };
  // 1-minute runs (N945): when a rule reads 1-minute bars, or a check is set to every
  // 1-minute bar on a strategy that trades named instruments. A group checked every
  // minute but reading no 1-minute bars keeps 5-minute steps, as before, with the note.
  if (minutes < 5 && (finest === '1m' || def.trade.kind !== 'group'))
    return { interval: '1m', finest };
  return { interval: minutes < 60 ? '5m' : minutes < 1440 ? '1h' : '1d', finest };
}

/** Whether a run interval steps more coarsely than the rules' finest bars. */
export function coarserThan(run: BacktestInterval, rules: BarInterval): boolean {
  return INTERVAL_MINUTES[run] > INTERVAL_MINUTES[rules];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** `2020-07-27` as "Jul 27, 2020". */
const showDate = (day: string) => {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return `${MONTHS[m - 1]} ${d}, ${y}`;
};

/**
 * Whether the loaded bars reach the run's dates (N456). A run whose
 * dates no loaded bar falls in has nothing to trade on, so it must fail
 * with a reason rather than "complete" at 0%; a series that starts well
 * after the first day only covers part of the run, which is said too.
 * A feed's history has a first day (Alpaca's SIP bars start in 2016;
 * its free IEX bars started 2020-07-27), and nothing else tells the person.
 */
export function dataCoverage(
  data: Pick<LoadedData, 'series'>,
  plans: readonly SeriesPlan[],
  instruments: ReadonlyMap<string, Pick<InstrumentRef, 'symbol'>>,
  from: string,
  to: string,
): { problem?: string; warnings: string[] } {
  const firsts = new Map<string, string>();
  let inRun = false;
  for (const plan of plans) {
    const bars = data.series.get(seriesKey(plan.spec));
    if (!bars) continue;
    const symbol = instruments.get(plan.spec.instrumentId)?.symbol ?? plan.spec.instrumentId;
    const first = bars[0]?.start.slice(0, 10);
    const known = firsts.get(symbol);
    if (first && (!known || first < known)) firsts.set(symbol, first);
    if (!inRun && bars.some((b) => b.start.slice(0, 10) >= from && b.start.slice(0, 10) <= to))
      inRun = true;
  }
  const period = `${showDate(from)} to ${showDate(to)}`;
  if (!inRun) {
    const starts = [...firsts.entries()].filter(([, f]) => f > to);
    const earliest = starts.map(([, f]) => f).sort()[0];
    const named = starts
      .slice(0, 5)
      .map(([s, f]) => `${s} from ${showDate(f)}`)
      .join(', ');
    return {
      problem: earliest
        ? `No price data covers ${period}. The data feed has bars for ${named}${starts.length > 5 ? '…' : ''}; pick dates after ${showDate(earliest)}.`
        : `No price data covers ${period}: the data feed returned no bars for these dates.`,
      warnings: [],
    };
  }
  // A week's slack for weekends and holidays at the start.
  const late = addDays(from, 7);
  const lateStarts = [...firsts.entries()].filter(([, f]) => f > late);
  if (lateStarts.length === 0) return { warnings: [] };
  if (lateStarts.length <= 3)
    return {
      warnings: lateStarts.map(
        ([s, f]) =>
          `${s}: the data feed's bars start on ${showDate(f)}, after the start date, so the test covers ${s} only from then`,
      ),
    };
  const named = lateStarts
    .slice(0, 5)
    .map(([s, f]) => `${s} (${showDate(f)})`)
    .join(', ');
  return {
    warnings: [
      `${lateStarts.length} symbols have bars only from after the start date, so the test covers them only from then: ${named}…`,
    ],
  };
}
