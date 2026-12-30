import {
  BarLoadError,
  decodeWorkPackage,
  encodeValue,
  ENGINE_FAILURE_TEXT,
  needsOptionsHistory,
  optionUnderlyings,
  runWorkPackage,
  type BacktestWorkPackage,
} from '@tm/backtest';
import { UnsupportedBarRequestError, type BarRequest } from '@tm/domain';
import type { StudioBarStore, StudioStoreVersion } from './backtest-store';

/**
 * One back test on the Mac Studio (N817): the work package the cloud built from Core, run
 * through the same `runWorkPackage` as Railway's worker, with bars from the Studio's market
 * store only. A run with option legs reads its contracts and their bars there too (N846); a
 * store too old to have them refuses it with that reason.
 */

export type StudioProgress = {
  stage: 'loading' | 'simulating' | 'saving';
  done: number;
  total: number;
};

export type ExecOutcome =
  | {
      ok: true;
      /** The result as `encodeValue` writes it, as JSON text: nothing is lost on the way. */
      result: string;
      /** The store version read just before the bars. */
      store: StudioStoreVersion;
    }
  | { ok: false; message: string };

/** Runs one back test; `signal` stops it (the child process is killed instead, normally). */
export type BacktestExecutor = (
  packageText: string,
  hooks: { onProgress: (p: StudioProgress) => void; signal: AbortSignal },
) => Promise<ExecOutcome>;

export const OPTIONS_NOT_ON_STUDIO =
  "The Mac Studio's market store is too old to run options back tests";

/** What a run needs of the store. */
type ExecStore = Pick<StudioBarStore, 'bars' | 'version' | 'ensure' | 'optionsHistory'>;

/** A simulation step is reported at most this often. */
const STEP_EVERY_MS = 5_000;

// The same words Railway's worker stores (apps/worker/src/backtests.ts userMessage), so a run
// fails the same way wherever it ran.
const GENERIC_FAILURE = `${ENGINE_FAILURE_TEXT} Try again, or change the dates.`;

/** Drops URLs, connection strings and long token-like runs from an error's text. */
export function scrub(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]')
    .replace(/\b[A-Za-z0-9_\-+/=]{24,}\b/g, '[hidden]')
    .replace(/\s+/g, ' ')
    .trim();
}

/** What a failed run tells the person, as the worker words it. */
export function failureMessage(error: unknown): string {
  if (error instanceof UnsupportedBarRequestError || error instanceof BarLoadError)
    return error.message.slice(0, 500);
  if (error instanceof Error && error.message.startsWith('The strategy uses')) return error.message;
  if (error instanceof Error && error.message) {
    const text = scrub(error.message).slice(0, 300);
    return `${GENERIC_FAILURE} Reason: ${error.name && error.name !== 'Error' ? `${error.name}: ` : ''}${text}`;
  }
  return GENERIC_FAILURE;
}

/** Runs a package against a store, in this process. The child process calls this too. */
export async function executeWorkPackage(
  packageText: string,
  store: ExecStore,
  hooks: { onProgress: (p: StudioProgress) => void; signal?: AbortSignal },
  now: () => number = Date.now,
): Promise<ExecOutcome> {
  try {
    const pkg = decodeWorkPackage(packageText);
    if (needsOptionsHistory(pkg) && !store.optionsHistory)
      return { ok: false, message: OPTIONS_NOT_ON_STUDIO };
    hooks.onProgress({ stage: 'loading', done: 0, total: 0 });
    // N834: what the store lacks is fetched into it once, first; the run reads only the store.
    const lacks = await store.ensure?.(
      barRequests(pkg),
      optionUnderlyings(pkg).map((underlying) => ({ underlying, to: pkg.inputs.to })),
    );
    if (lacks) return { ok: false, message: scrub(lacks).slice(0, 800) };
    const version = await store.version();
    if (!version)
      return { ok: false, message: 'The Mac Studio market store has no finished version yet' };
    let last = 0;
    const ran = await runWorkPackage(
      pkg,
      {
        bars: leaveOut(store.bars, version.leftOut),
        optionsHistory: () => store.optionsHistory?.(),
      },
      {
        onBarsProgress: async () => {
          if (hooks.signal?.aborted) throw new Error('The back test was stopped');
        },
        beforeSimulate: async () => (hooks.signal?.aborted ? 'canceled' : 'go'),
        beforeOptionsLoad: () => async () => {
          if (hooks.signal?.aborted) throw new Error('The back test was stopped');
        },
        onSimulating: () => hooks.onProgress({ stage: 'simulating', done: 0, total: 0 }),
        onProgress: (done, total) => {
          const t = now();
          if (t - last < STEP_EVERY_MS && done < total) return;
          last = t;
          hooks.onProgress({ stage: 'simulating', done, total });
        },
      },
    );
    if (ran.status !== 'done') return { ok: false, message: 'The back test was stopped' };
    const { leftOut: _, ...recorded } = version;
    return { ok: true, result: JSON.stringify(encodeValue(ran.result)), store: recorded };
  } catch (error) {
    return { ok: false, message: failureMessage(error) };
  }
}

/** Why a symbol the store did not hold yet is left out of a run started during an update. */
export const LEFT_OUT_DURING_UPDATE =
  "the Mac Studio's market store was being updated and does not hold it yet; start the run again after the update, or leave it out";

/**
 * N949: the store's bars, where those it did not hold yet are refused in words for people: a
 * group's member is then left out and named in the result's warnings, and any other symbol stops
 * the run at once, before it simulates, saying so (`loadData`).
 */
export function leaveOut(bars: StudioBarStore['bars'], leftOut: readonly string[] | undefined) {
  if (!leftOut?.length) return bars;
  const missing = new Set(leftOut);
  return {
    getBars: ((request: { symbol: string }, ...rest: unknown[]) => {
      if (missing.has(request.symbol))
        return Promise.reject(new UnsupportedBarRequestError(LEFT_OUT_DURING_UPDATE));
      return (bars.getBars as (...a: unknown[]) => unknown)(request, ...rest);
    }) as StudioBarStore['bars']['getBars'],
  };
}

/** Every bar series the run will ask its store for, as `loadData` asks for it. */
function barRequests(pkg: BacktestWorkPackage): BarRequest[] {
  return pkg.plans.flatMap((plan) => {
    const instrument = pkg.instruments.get(plan.spec.instrumentId);
    if (!instrument) return [];
    const { symbol, assetClass } = instrument;
    return [{ ...plan.spec, symbol, assetClass, from: plan.from, to: plan.to }];
  });
}

/** The executor for tests and for a store already open in this process. */
export function inProcessExecutor(store: ExecStore): BacktestExecutor {
  return (packageText, hooks) => executeWorkPackage(packageText, store, hooks);
}
