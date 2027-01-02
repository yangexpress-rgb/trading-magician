import {
  isOptionLeg,
  UnsupportedBarRequestError,
  type EventData,
  type FundamentalObservation,
  type MachineDefinition,
  type VolTargetDefinition,
  type MembershipSpan,
  type MlPredictionData,
  type OptionSignal,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import {
  dataCoverage,
  loadData,
  type BarSource,
  type InstrumentRef,
  type LoadedData,
  type SeriesPlan,
} from './data';
import { simulate } from './engine';
import type { BacktestInputs } from './inputs';
import { simulateMachine } from './machine-engine';
import { simulateVolTarget } from './vol-target-engine';
import {
  hasBacktestOptionLegs,
  loadContractLists,
  optionsBacktestProblem,
  simulateProcessWithOptions,
  simulateWithOptions,
  type OptionsHistory,
} from './options-history';
import { dataQuality } from './provenance';
import { sealedYearsProblem, sealLoadedData } from './sealed';
import { traceRemovals } from './trace-removals';
import { bracketCapabilityProblem } from './bracket/capability';
import type { BacktestResult, MembershipCoverage } from './results';

/**
 * One back-test code path (N814, ADR 0223 B). A run is split in two: what it
 * gathers from Core before any bar is read (the work package), and what it
 * does with the bars (`runWorkPackage`). The Railway worker builds the
 * package from Core and hands it its provider; the Studio reads the same
 * package as JSON and hands it bars from its local store. Both then load,
 * simulate and summarise in exactly the same order, so the same package and
 * the same bars give the same result to the cent and trade for trade.
 */

export const WORK_PACKAGE_VERSION = 1 as const;

/** Everything a run reads except its bars and option contracts. */
export interface BacktestWorkPackage {
  version: typeof WORK_PACKAGE_VERSION;
  runId: string;
  inputs: BacktestInputs;
  /** The pinned rules; for a state machine, its carrier (the machine is in `machine`). */
  definition: StrategyDefinition;
  /** A state machine's run (ADR 0124 P3b). */
  machine?: MachineDefinition;
  /** A vol-target allocation's run (N994); `definition` is then its carrier. */
  volTarget?: VolTargetDefinition;
  /** Every instrument the run trades or reads, in the order the worker gathered them. */
  instruments: Map<string, InstrumentRef>;
  /** A Selection group's members, resolved and picked (N235); empty otherwise. */
  members: string[];
  /** Point-in-time members (N324): each member's spans in the group. */
  memberSpans?: Map<string, MembershipSpan[]>;
  /** Whose members a group run tests, before pricing (O208). */
  membership?: Omit<MembershipCoverage, 'priceable'>;
  /** The bar series to load, in load order. */
  plans: SeriesPlan[];
  /** Universe warnings, added after the bars' own. */
  universeWarnings: string[];
  /** Company filings by instrument (v1.2 item 6), when the rules read any. */
  fundamentals?: Map<string, FundamentalObservation[]>;
  /** Options signals by underlying (options brief v2 §5.3), when the rules read any. */
  options?: Map<string, OptionSignal[]>;
  /** Earnings, deals and rates (free data feeds brief v1 §6), when the rules read any. */
  events?: EventData;
  /** Stored model scores (ML brief v1 §8), when the rules read any. */
  ml?: MlPredictionData;
  /** Warnings from those reads (filings, model scores), added after the coverage warnings. */
  readWarnings: string[];
  /**
   * A data problem those reads found (a missing feed, a named stock without
   * signals). It fails the run once the bars are loaded and covered, as it
   * did when the reads came after the bars, so the first problem named stays
   * the same.
   */
  problem?: string;
  /**
   * For a strategy whose legs trade options (ADR 0123, 0132): the server's
   * options settings when the package was built. The run then needs an
   * options history to list contracts and fetch their bars.
   */
  optionsSettings?: { enabled: boolean; fillSlippagePct: string };
}

/** Whether the run lists option contracts and fetches their bars as it simulates. */
export const needsOptionsHistory = (
  pkg: Pick<BacktestWorkPackage, 'definition' | 'machine' | 'volTarget'>,
) => !pkg.machine && !pkg.volTarget && hasBacktestOptionLegs(pkg.definition);

/** The symbols whose option contracts the run lists and trades (N846); none without option legs. */
export function optionUnderlyings(
  pkg: Pick<BacktestWorkPackage, 'definition' | 'machine' | 'volTarget' | 'instruments'>,
): string[] {
  if (!needsOptionsHistory(pkg)) return [];
  const { entry, exit } = pkg.definition;
  const legs = [...entry.orders, ...exit.orders].filter((o) => isOptionLeg(o));
  return [
    ...new Set(legs.flatMap((o) => pkg.instruments.get(o.instrumentId)?.symbol ?? [])),
  ].sort();
}

/** Where a run's bars, and an options run's contracts, come from. */
export interface WorkPackageSources {
  bars: BarSource;
  /** Read when the run reaches its options legs, after the lease is renewed. */
  optionsHistory?: () => OptionsHistory | undefined;
}

/** The caller's side of a run: its lease, cancel checks, progress and stage log. */
export interface WorkPackageHooks {
  /** Starts a stage of the run's log; the returned function ends it with its counts. */
  stage?: (name: string) => (counts?: Record<string, unknown>) => void;
  /** After each bar series, so hundreds of members can load under one lease. */
  onBarsProgress?: () => Promise<void>;
  /**
   * Just before the simulation: renews the lease for it, and says whether the
   * run goes on, was lost, or was canceled.
   */
  beforeSimulate?: (kind: 'strategy' | 'machine') => Promise<'go' | 'lost' | 'canceled'>;
  /** The simulation starts (a strategy's, not a machine's). */
  onSimulating?: () => void;
  /** Called on each step of a strategy's simulation (N774). Must be cheap. */
  onProgress?: (done: number, total: number) => void;
  /**
   * For an options process, made as its simulation starts: runs before each
   * contract fetch and may throw to stop the run (ADR 0132).
   */
  beforeOptionsLoad?: () => () => Promise<void>;
}

export type WorkPackageOutcome =
  { status: 'done'; result: BacktestResult; data: LoadedData } | { status: 'lost' | 'canceled' };

const noStage = () => () => undefined;

/**
 * Loads the package's bars from `sources`, checks they cover the run, adds
 * what the package gathered, and simulates: the result is ready for
 * `completeRun`. Data problems throw `UnsupportedBarRequestError` (or the
 * feed's `BarLoadError`) with the same text the worker has always stored.
 */
export async function runWorkPackage(
  pkg: BacktestWorkPackage,
  sources: WorkPackageSources,
  hooks: WorkPackageHooks = {},
): Promise<WorkPackageOutcome> {
  const stage = hooks.stage ?? noStage;
  const { inputs, instruments, plans, members } = pkg;
  const kind = pkg.machine || pkg.volTarget ? 'machine' : 'strategy';
  // N1000: checked again where the package runs, before a single bar is loaded.
  const sealed =
    kind === 'strategy' ? sealedYearsProblem(pkg.definition, inputs, plans) : undefined;
  if (sealed) throw new UnsupportedBarRequestError(sealed);
  // N1005: bracket execution runs only once every part its rules need is built.
  const unbuilt = kind === 'strategy' ? bracketCapabilityProblem(pkg.definition) : undefined;
  if (unbuilt) throw new UnsupportedBarRequestError(unbuilt);

  let done = stage('load_bars');
  // A member whose bars fail is left out with a warning, not the whole run.
  const data = await loadData(
    sources.bars,
    plans,
    instruments,
    hooks.onBarsProgress,
    new Set(members),
  );
  done(
    pkg.machine || pkg.volTarget
      ? { seriesLoaded: data.series.size }
      : {
          seriesLoaded: data.series.size,
          barsLoaded: [...data.series.values()].reduce((n, b) => n + b.length, 0),
        },
  );
  data.warnings.push(...pkg.universeWarnings);
  // No bars in the run's dates means nothing to trade on: say so, not "0%" (N456).
  const coverage = dataCoverage(data, plans, instruments, inputs.from, inputs.to);
  if (coverage.problem) throw new UnsupportedBarRequestError(coverage.problem);
  data.warnings.push(...coverage.warnings);
  if (pkg.problem !== undefined) throw new UnsupportedBarRequestError(pkg.problem);
  if (pkg.fundamentals) data.fundamentals = pkg.fundamentals;
  if (pkg.options) data.options = pkg.options;
  if (pkg.events) data.events = pkg.events;
  if (pkg.ml) data.ml = pkg.ml;
  // N1000: nothing dated in a sealed research family's days reaches the simulation.
  if (kind === 'strategy') sealLoadedData(pkg.definition, data);
  data.warnings.push(...pkg.readWarnings);

  const go = hooks.beforeSimulate ? await hooks.beforeSimulate(kind) : 'go';
  if (go !== 'go') return { status: go };

  if (pkg.volTarget) {
    done = stage('simulate');
    const result = simulateVolTarget({ definition: pkg.volTarget, instruments, inputs, data });
    result.dataQuality = dataQuality(
      data,
      plans,
      (id) => instruments.get(id)?.symbol,
      inputs.to,
      result.trades,
    );
    done({ steps: result.equity.length, rebalances: result.volTarget?.traded ?? 0 });
    return { status: 'done', result, data };
  }

  if (pkg.machine) {
    done = stage('simulate');
    const result = simulateMachine({ definition: pkg.machine, instruments, inputs, data });
    result.dataQuality = dataQuality(
      data,
      plans,
      (id) => instruments.get(id)?.symbol,
      inputs.to,
      result.trades,
    );
    done({ steps: result.equity.length, transitions: result.machine?.transitions.length ?? 0 });
    return { status: 'done', result, data };
  }

  const definition = pkg.definition;
  // Options legs (ADR 0123): contracts point in time, read before the simulation.
  let options:
    | {
        history: OptionsHistory;
        contracts: Awaited<ReturnType<typeof loadContractLists>>;
        settings: { fillSlippagePct: string };
      }
    | undefined;
  if (needsOptionsHistory(pkg)) {
    const settings = pkg.optionsSettings;
    if (!settings)
      throw new UnsupportedBarRequestError(
        'This back test has options legs but its work package has no options settings',
      );
    const history = sources.optionsHistory?.();
    const problem = optionsBacktestProblem(definition, inputs, history, settings.enabled);
    if (problem || !history) throw new UnsupportedBarRequestError(problem ?? '');
    done = stage('load_option_contracts');
    const contracts = await loadContractLists(definition, instruments, data, inputs, history);
    done({ underlyings: contracts.size });
    options = { history, contracts, settings };
  }

  done = stage('simulate');
  hooks.onSimulating?.();
  const simulation = {
    definition,
    instruments,
    inputs,
    data,
    members,
    ...(pkg.memberSpans ? { memberSpans: pkg.memberSpans } : {}),
    ...(hooks.onProgress ? { onProgress: hooks.onProgress } : {}),
  };
  const result = options
    ? definition.process
      ? await simulateProcessWithOptions(
          simulation,
          options.contracts,
          options.history,
          hooks.beforeOptionsLoad?.(),
          options.settings,
          sources.bars,
        )
      : await simulateWithOptions(simulation, options.contracts, options.history, options.settings)
    : simulate(simulation);
  // Strategy Tune 1c (N998): a traced group run also runs once per Entry comparison taken out.
  if (result.groupTrace && !options) {
    const cut = stage('condition_removals');
    result.traceRemovals = traceRemovals(simulation);
    cut({ runs: result.traceRemovals.filter((r) => !r.skipped).length });
  }
  if (pkg.membership) result.membership = { ...pkg.membership, priceable: priced(members, data) };
  // N788 (spec Dec 18 P2-9): what the data was missing, for the Data quality section.
  result.dataQuality = dataQuality(
    data,
    plans,
    (id) => instruments.get(id)?.symbol,
    inputs.to,
    result.trades,
  );
  done({
    steps: result.equity.length,
    instruments: members.length || instruments.size,
    cycles: result.metrics.cycles,
    trades: result.trades.length,
  });
  return { status: 'done', result, data };
}

/** How many of the members the run loaded any price bars for (O208). */
function priced(members: readonly string[], data: LoadedData): number {
  const withBars = new Set<string>();
  for (const [key, bars] of data.series)
    if (bars.length > 0) withBars.add(key.slice(0, key.indexOf('|')));
  return members.filter((id) => withBars.has(id)).length;
}

// ---------------------------------------------------------------------------
// JSON: the package as the Studio receives it
// ---------------------------------------------------------------------------

/**
 * Encodes a value for JSON with nothing lost: Maps (in their order), Sets,
 * Dates and Decimals are tagged, and so are the numbers JSON can't carry
 * (NaN, the infinities and -0) and `undefined` in an array. An object whose
 * own keys start with `$` is wrapped so it is never read as a tag.
 */
export function encodeValue(value: unknown): unknown {
  if (value === undefined) return { $undefined: true };
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { $number: 'NaN' };
    if (value === Infinity) return { $number: 'Infinity' };
    if (value === -Infinity) return { $number: '-Infinity' };
    if (Object.is(value, -0)) return { $number: '-0' };
    return value;
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol')
    throw new TypeError(`A work package can't carry a ${typeof value}`);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map)
    return { $map: [...value].map(([k, v]) => [encodeValue(k), encodeValue(v)]) };
  if (value instanceof Set) return { $set: [...value].map(encodeValue) };
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Decimal.isDecimal(value)) return { $decimal: (value as Decimal).toString() };
  if (Array.isArray(value)) return value.map(encodeValue);
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null)
    throw new TypeError(`A work package can't carry a ${value.constructor?.name ?? 'class'} value`);
  const out: Record<string, unknown> = {};
  let tagged = false;
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (k.startsWith('$')) tagged = true;
    out[k] = encodeValue(v);
  }
  return tagged ? { $object: out } : out;
}

/** The inverse of `encodeValue`. */
export function decodeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeValue);
  if (value === null || typeof value !== 'object') return value;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1) {
    const [tag] = keys as [string];
    const v = o[tag];
    switch (tag) {
      case '$undefined':
        return undefined;
      case '$number':
        return Number(v);
      case '$map':
        return new Map(
          (v as [unknown, unknown][]).map(([k, x]) => [decodeValue(k), decodeValue(x)]),
        );
      case '$set':
        return new Set((v as unknown[]).map(decodeValue));
      case '$date':
        return new Date(v as string);
      case '$decimal':
        return new Decimal(v as string);
      case '$object':
        return decodePlain(v as Record<string, unknown>);
    }
  }
  return decodePlain(o);
}

function decodePlain(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) out[k] = decodeValue(v);
  return out;
}

/** The package as JSON text, for the Studio's outbound fetch. */
export function encodeWorkPackage(pkg: BacktestWorkPackage): string {
  return JSON.stringify(encodeValue(pkg));
}

/** A package from `encodeWorkPackage`; refuses another version rather than guess. */
export function decodeWorkPackage(text: string): BacktestWorkPackage {
  const pkg = decodeValue(JSON.parse(text)) as BacktestWorkPackage;
  if (!pkg || typeof pkg !== 'object' || pkg.version !== WORK_PACKAGE_VERSION)
    throw new TypeError(
      `This work package is version ${String((pkg as { version?: unknown } | null)?.version)}; this runner reads version ${WORK_PACKAGE_VERSION}`,
    );
  if (!(pkg.instruments instanceof Map) || !Array.isArray(pkg.plans) || !pkg.runId)
    throw new TypeError('This work package is missing its instruments, plans or run id');
  return pkg;
}
