import {
  addDays,
  isOptionLeg,
  isRequestableOptionSymbol,
  OPTIONS_DEFAULTS,
  optionsSettings,
  optionsTradingEnabled,
  regularSession,
  UnsupportedBarRequestError,
  type Bar,
  type ContractListEntry,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { BarSource, InstrumentRef, LoadedData } from './data';
import { simulate, type SimulationInput } from './engine';
import type { BacktestInputs } from './inputs';
import { optionDailyBars, OPTIONS_OPENING_VWAP_WARNING, type OptionsBacktestData } from './options';
import { processSeriesExpr, simulateProcess } from './process-engine';
import type { BacktestResult } from './results';

/**
 * Options back tests (options brief v0.2 §11, ADR 0123; moved here from the
 * worker for N814 so the Studio runs them the same way): the
 * contract list of each underlying, active and expired, and the daily trade
 * bars of the contracts the strategy actually picks. Picks need bars to be
 * judged point in time, so the run goes in passes: simulate, fetch the bars
 * of the contracts it asked for, simulate again, at most `MAX_PASSES` times.
 */

export interface OptionsHistory {
  contracts(q: {
    underlying: string;
    expirationGte: string;
    expirationLte: string;
    strikeGte?: number;
    strikeLte?: number;
  }): Promise<{ symbol: string; expiry: string; right: 'call' | 'put'; strike: number }[]>;
  bars(
    symbols: readonly string[],
    from: string,
    to: string,
  ): Promise<Map<string, { t: string; o: number; h: number; l: number; c: number; v: number }[]>>;
  /**
   * N664 (ADR 0183): each contract's trade VWAP over the first 30 minutes of
   * each session, by date. Fills use it when present.
   */
  openingVwap?(
    symbols: readonly string[],
    from: string,
    to: string,
  ): Promise<Map<string, Map<string, number>>>;
  /**
   * N927: each contract's 1-minute OPRA trade bars over New York days [from, to], in time order
   * (the Studio's store only; contracts outside the downloaded band have none).
   */
  minuteBars?(
    symbols: readonly string[],
    from: string,
    to: string,
  ): Promise<Map<string, OptionMinuteBar[]>>;
  /** N927: recorded quotes every 5 minutes (from Dec 28 2026), by contract, in slot order. */
  quotes?(
    symbols: readonly string[],
    from: string,
    to: string,
  ): Promise<Map<string, OptionSlotQuote[]>>;
}

/**
 * N928: the underlying's 5-minute bars over the run, split-adjusted only as its
 * daily series is, so a decision at the schedule time reads its price then.
 * None when the source can't serve them (the run then decides after the close).
 */
async function underlyingFives(
  input: {
    definition: StrategyDefinition;
    instruments: ReadonlyMap<string, InstrumentRef>;
    inputs: BacktestInputs;
  },
  source: BarSource,
  beforeLoad?: () => Promise<void>,
): Promise<{ bars: Bar[] } | { problem: string }> {
  const id = processSeriesExpr(input.definition)?.instrumentId;
  const ref = id ? input.instruments.get(id) : undefined;
  if (!id || !ref) return { problem: 'the strategy names no underlying series' };
  await beforeLoad?.();
  try {
    const series = await source.getBars({
      instrumentId: id,
      symbol: ref.symbol,
      assetClass: ref.assetClass,
      interval: '5m',
      from: input.inputs.from,
      to: input.inputs.to,
      adjustment: 'split_only',
      session: 'regular',
    });
    return series.bars.length ? { bars: series.bars } : { problem: 'none were held' };
  } catch (e) {
    // N941: say so on the run (it used to drop them silently, e.g. a run ending past the store's
    // 1-minute data, so its entries were decided after the close with no word).
    return { problem: e instanceof Error ? e.message : String(e) };
  }
}

/** N941: an intraday options run whose underlying's 5-minute bars could not be read. */
export const OPTIONS_INTRADAY_NO_UNDERLYING_CODE = 'options_intraday_no_underlying';
/** N941: an intraday options run where reading contracts' 1-minute bars failed. */
export const OPTIONS_INTRADAY_MINUTES_FAILED_CODE = 'options_intraday_minutes_failed';

/** N928: 1-minute option bars start here (Alpaca OPRA). */
export const OPTION_MINUTES_FROM = '2024-01-18';

/**
 * N928: intraday is the default (Yong 2026-12-28), with entries at the
 * strategy's own time; false would make daily the default again.
 */
export const INTRADAY_BY_DEFAULT = true;

/**
 * N928 (Yong 2026-12-28): an options process runs intraday when the history has
 * 1-minute bars (the Studio's store) and the run starts on or after they do,
 * unless the run asks for daily.
 */
export function intradayOn(
  history: Pick<OptionsHistory, 'minuteBars'>,
  inputs: { from: string },
  asked: boolean | undefined,
): boolean {
  if (!asked && !INTRADAY_BY_DEFAULT) return false;
  if (asked === false || !history.minuteBars) return false;
  return inputs.from >= OPTION_MINUTES_FROM;
}

/** One 1-minute option trade bar (N927). `t` is the bar's start (ISO). */
export interface OptionMinuteBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  vw: number | null;
}

/** One recorded quote (N927) at a 5-minute slot (ISO). */
export interface OptionSlotQuote {
  slot: string;
  bid: number | null;
  ask: number | null;
  quoteAt: string | null;
}

/** Daily bars for `symbols`, opening at the first 30 minutes' VWAP when the history has it (N664). */
async function loadContractBars(
  history: OptionsHistory,
  fetchBars: OptionsHistory['bars'],
  symbols: readonly string[],
  from: string,
  to: string,
): Promise<Map<string, Bar[]>> {
  const sessionOf = (d: string) => regularSession(d);
  const got = await fetchBars(symbols, from, to);
  const early = history.openingVwap ? await history.openingVwap(symbols, from, to) : undefined;
  const out = new Map<string, Bar[]>();
  for (const s of symbols)
    out.set(
      s,
      optionDailyBars(got.get(s) ?? [], sessionOf, early ? (early.get(s) ?? new Map()) : undefined),
    );
  return out;
}

/** Adds the N664 label to a run whose options filled on the first 30 minutes' trades. */
function labelOpeningVwap(history: OptionsHistory, result: BacktestResult): BacktestResult {
  if (history.openingVwap)
    result.warnings.push({
      code: 'options_opening_vwap',
      message: OPTIONS_OPENING_VWAP_WARNING,
      count: 1,
    });
  return result;
}

/** Alpaca's option bars begin in February 2024 (options data brief v2 §5.2). */
export const OPTION_BARS_FROM = '2024-02-01';
export const MAX_PASSES = 5;

/** Why an options strategy can't be back tested with these inputs, or undefined. */
export function optionsBacktestProblem(
  def: StrategyDefinition,
  inputs: { interval: string; from: string },
  history: OptionsHistory | undefined,
  /** Whether options trading is on; the server's setting unless the work package carries it (N814). */
  enabled: boolean = optionsTradingEnabled(),
): string | undefined {
  if (!enabled) return 'Options trading is turned off on this server';
  if (inputs.interval !== '1d')
    return 'Options back tests run on daily bars: Alpaca keeps contract bars by the day';
  if (inputs.from < OPTION_BARS_FROM)
    return `Options back tests start on or after ${OPTION_BARS_FROM}, when Alpaca's contract bars begin`;
  if (!history) return 'This worker has no Alpaca key for options history';
  return undefined;
}

export const hasBacktestOptionLegs = (def: StrategyDefinition) =>
  [...def.entry.orders, ...def.exit.orders].some((o) => isOptionLeg(o));

/** The OCC root a standard contract of `underlying` carries (§5.3); adjusted ones differ. */
const standardRoot = (symbol: string, underlying: string) =>
  symbol.startsWith(underlying) && /^\d{6}[CP]\d{8}$/.test(symbol.slice(underlying.length));

/**
 * N639: contract bars without the symbols Alpaca's data endpoints refuse. An
 * adjusted contract whose root carries a digit (`1SPY250117P00370010`) would
 * fail the whole request and with it the run; it is left out instead (it gets
 * no bars, so it is never traded) and the run's warnings name it.
 */
export function skippingUnrequestable(history: OptionsHistory) {
  const skipped = new Set<string>();
  const bars: OptionsHistory['bars'] = async (symbols, from, to) => {
    const ok: string[] = [];
    for (const s of symbols) {
      if (isRequestableOptionSymbol(s)) ok.push(s);
      else skipped.add(s);
    }
    return ok.length > 0 ? history.bars(ok, from, to) : new Map();
  };
  return {
    bars,
    /** Adds the skip warning to `result`, when anything was skipped. */
    note(result: BacktestResult): BacktestResult {
      if (skipped.size === 0) return result;
      const list = [...skipped].sort();
      const shown = list.slice(0, 3).join(', ') + (list.length > 3 ? ', …' : '');
      result.warnings.push({
        code: 'option_symbol_skipped',
        message: `${list.length} adjusted option contract${list.length === 1 ? ' was' : 's were'} left out (${shown}): their symbols don't follow the standard pattern, so Alpaca has no bars for them and they were never traded`,
        count: list.length,
      });
      return result;
    },
  };
}

/** Each underlying's contracts over the run, wide enough for every leg's targets. */
export async function loadContractLists(
  def: StrategyDefinition,
  instruments: ReadonlyMap<string, { symbol: string }>,
  data: LoadedData,
  inputs: { from: string; to: string },
  history: OptionsHistory,
): Promise<Map<string, ContractListEntry[]>> {
  const out = new Map<string, ContractListEntry[]>();
  const legs = [...def.entry.orders, ...def.exit.orders].filter((o) => isOptionLeg(o));
  for (const id of new Set(legs.map((o) => o.instrumentId))) {
    const symbol = instruments.get(id)?.symbol;
    if (!symbol) continue;
    const specs = legs.flatMap((o) => (o.instrumentId === id && o.option ? [o.option] : []));
    const target = Math.max(...specs.map((o) => o.expiryRule.targetDte));
    const pct = Math.max(
      ...specs.map((o) =>
        o.strikeRule.type === 'moneynessPct'
          ? Math.abs(o.strikeRule.pct)
          : o.strikeRule.type === 'delta'
            ? 25
            : 0,
      ),
    );
    let lo: Decimal | undefined;
    let hi: Decimal | undefined;
    for (const [key, bars] of data.series) {
      if (!key.startsWith(`${id}|`)) continue;
      for (const b of bars) {
        lo = !lo || b.low.lt(lo) ? b.low : lo;
        hi = !hi || b.high.gt(hi) ? b.high : hi;
      }
    }
    if (!lo || !hi) continue;
    const band = new Decimal(pct + 25).div(100);
    const listed = await history.contracts({
      underlying: symbol,
      expirationGte: inputs.from,
      expirationLte: addDays(inputs.to, Math.min(730, Math.max(target * 2, target + 30))),
      strikeGte: Math.floor(lo.times(new Decimal(1).minus(band)).toNumber()),
      strikeLte: Math.ceil(hi.times(band.plus(1)).toNumber()),
    });
    out.set(
      id,
      listed.map((c) => ({
        symbol: c.symbol,
        expiry: c.expiry,
        right: c.right,
        strike: String(c.strike),
        multiplier: String(OPTIONS_DEFAULTS.standardMultiplier),
        standard: standardRoot(c.symbol, symbol),
      })),
    );
  }
  return out;
}

/**
 * Runs the simulation in passes until every contract it picks has its bars
 * (or `MAX_PASSES` is reached, which the result's warnings say).
 */
export async function simulateWithOptions(
  input: Omit<SimulationInput, 'optionsData' | 'onOptionBarsNeeded'>,
  contracts: Map<string, ContractListEntry[]>,
  history: OptionsHistory,
  /** The fill slippage; the server's setting unless the work package carries it (N814). */
  settings: { fillSlippagePct: string } = optionsSettings(),
): Promise<BacktestResult> {
  const bars = new Map<string, Bar[]>();
  const fetch = skippingUnrequestable(history);
  let result: BacktestResult | undefined;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const needed = new Set<string>();
    result = simulate({
      ...input,
      optionsData: {
        contracts,
        bars,
        slippagePct: settings.fillSlippagePct,
        openingVwap: !!history.openingVwap,
      },
      onOptionBarsNeeded: (s) => s.forEach((x) => needed.add(x)),
    } satisfies SimulationInput & { optionsData: OptionsBacktestData });
    const missing = [...needed].filter((s) => !bars.has(s));
    if (missing.length === 0) return labelOpeningVwap(history, fetch.note(result));
    const got = await loadContractBars(
      history,
      fetch.bars,
      missing,
      addDays(input.inputs.from, -7),
      input.inputs.to,
    );
    for (const [s, list] of got) bars.set(s, list);
  }
  if (!result) throw new UnsupportedBarRequestError('The options back test did not run');
  labelOpeningVwap(history, fetch.note(result));
  result.warnings.push({
    code: 'options_passes',
    message: `Contract bars were still being found after ${MAX_PASSES} passes; some options entries were skipped`,
    count: 1,
  });
  return result;
}

/**
 * An options process's back test (ADR 0132, N447): the process engine asks
 * for each contract's bars as it picks it, and they are fetched then, so a
 * long run of sequential picks needs no passes.
 */
export async function simulateProcessWithOptions(
  input: {
    definition: StrategyDefinition;
    instruments: ReadonlyMap<string, InstrumentRef>;
    inputs: BacktestInputs;
    data: LoadedData;
  },
  contracts: Map<string, ContractListEntry[]>,
  history: OptionsHistory,
  /** Runs before each fetch, so a long run can keep its lease (ADR 0132). */
  beforeLoad?: () => Promise<void>,
  /** The fill slippage; the server's setting unless the work package carries it (N814). */
  settings: { fillSlippagePct: string; intraday?: boolean } = optionsSettings(),
  /** N928: the run's bar source, for the underlying's 5-minute bars on an intraday run. */
  barSource?: BarSource,
): Promise<BacktestResult> {
  const bars = new Map<string, Bar[]>();
  const fetch = skippingUnrequestable(history);
  const minuteBars = history.minuteBars?.bind(history);
  const intraday = intradayOn(
    history,
    input.inputs,
    input.inputs.optionsTiming ? input.inputs.optionsTiming === 'intraday' : settings.intraday,
  );
  const minutes = new Map<string, OptionMinuteBar[]>();
  const fives =
    intraday && minuteBars && barSource
      ? await underlyingFives(input, barSource, beforeLoad)
      : undefined;
  const underlying = fives && 'bars' in fives ? fives.bars : undefined;
  let minutesFailed: string | undefined;
  const result = await simulateProcess({
    ...(intraday && minuteBars
      ? {
          intraday: {
            minutes,
            loadMinutes: async (symbols: readonly string[], from: string, to: string) => {
              await beforeLoad?.();
              // A store without the 1-minute table (before migration 7) runs daily, with the warning.
              const got = await minuteBars(symbols, from, to).catch((e: unknown) => {
                minutesFailed ??= e instanceof Error ? e.message : String(e);
                return new Map<string, OptionMinuteBar[]>();
              });
              for (const s of symbols) {
                const list = got.get(s) ?? [];
                const had = minutes.get(s);
                minutes.set(s, had ? [...had, ...list] : list);
              }
            },
            ...(underlying?.length ? { underlying } : {}),
          },
        }
      : {}),
    ...input,
    contracts,
    bars,
    slippagePct: settings.fillSlippagePct,
    openingVwap: !!history.openingVwap,
    loadBars: async (symbols) => {
      await beforeLoad?.();
      const got = await loadContractBars(
        history,
        fetch.bars,
        symbols,
        addDays(input.inputs.from, -7),
        input.inputs.to,
      );
      for (const [s, list] of got) bars.set(s, list);
    },
  });
  if (fives && 'problem' in fives)
    result.warnings.push({
      code: OPTIONS_INTRADAY_NO_UNDERLYING_CODE,
      message: `Intraday (1-minute): the underlying's 5-minute prices could not be read (${fives.problem}), so the entries were decided after the close as on a daily run`,
      count: 1,
    });
  if (minutesFailed)
    result.warnings.push({
      code: OPTIONS_INTRADAY_MINUTES_FAILED_CODE,
      message: `Intraday (1-minute): reading option 1-minute bars failed (${minutesFailed}), so the exits of those contracts were checked on daily closes`,
      count: 1,
    });
  return labelOpeningVwap(history, fetch.note(result));
}
