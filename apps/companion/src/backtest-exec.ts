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
  /** N949: `waiting_update` while a run waits for the store's update to end for `symbols`. */
  stage: 'loading' | 'simulating' | 'saving' | 'waiting_update';
  done: number;
  total: number;
  symbols?: string[];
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
    const prepare = async () => {
      // N834: what the store lacks is fetched into it once, first; the run reads only the store.
      const lacks = await store.ensure?.(
        barRequests(pkg),
        optionUnderlyings(pkg).map((underlying) => ({ underlying, to: pkg.inputs.to })),
      );
      if (lacks) return { lacks: scrub(lacks).slice(0, 800) };
      return { version: await store.version() };
    };
    let ready = await prepare();
    // N949: a run that cannot go on without a symbol the store gets only once its update ends
    // waits for that, saying so on its page; its owner may cancel it meanwhile.
    for (let waited = 0; ; waited += UPDATE_POLL_MS) {
      if (ready.lacks || !ready.version?.leftOut?.length) break;
      if (!needsLeftOut(pkg, ready.version.leftOut)) break;
      if (waited >= UPDATE_WAIT_MAX_MS) return { ok: false, message: UPDATE_TOO_LONG };
      hooks.onProgress({
        stage: 'waiting_update',
        done: 0,
        total: 0,
        symbols: ready.version.leftOut.slice(0, 20),
      });
      if (!(await pause(UPDATE_POLL_MS, hooks.signal)))
        return { ok: false, message: 'The back test was stopped' };
      ready = await prepare();
      if (!ready.lacks && !ready.version?.leftOut?.length)
        hooks.onProgress({ stage: 'loading', done: 0, total: 0 });
    }
    if (ready.lacks) return { ok: false, message: ready.lacks };
    const version = ready.version;
    if (!version)
      return { ok: false, message: 'The Mac Studio market store has no finished version yet' };
    let last = 0;
    const ran = await runWorkPackage(
      pkg,
      {
        bars: leaveOut(store.bars, version.leftOut, version.earlierShare),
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
    // What the run read is recorded; what it left out is in its warnings.
    const recorded = { ...version };
    delete recorded.leftOut;
    delete recorded.earlierShare;
    return { ok: true, result: JSON.stringify(encodeValue(ran.result)), store: recorded };
  } catch (error) {
    return { ok: false, message: failureMessage(error) };
  }
}

/** N949: how often a run waiting for the store's update looks again, and for how long at most. */
export const UPDATE_POLL_MS = 60_000;
export const UPDATE_WAIT_MAX_MS = 4 * 60 * 60_000;
export const UPDATE_TOO_LONG =
  "The Mac Studio's market store was still being updated after 4 hours, and this run needs data it gets only then. Start it again later.";

/** Waits, unless the run is stopped first: false when it was. */
function pause(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Whether a run cannot go on without one of these symbols: any its plans name outright, as
 * opposed to a group's members, which are left out and named (N949).
 */
export function needsLeftOut(pkg: BacktestWorkPackage, leftOut: readonly string[]): boolean {
  const missing = new Set(leftOut);
  return barRequests(pkg, { required: true }).some((r) => missing.has(r.symbol));
}

/** N949: why a ticker whose present share began after the run's dates is left out. */
export const earlierShareText = (since: string) =>
  `only an earlier company traded under this ticker in the run's dates; the Mac Studio's market store holds the present one, which trades since ${since}`;

/** Why a symbol the store did not hold yet is left out of a run started during an update. */
export const LEFT_OUT_DURING_UPDATE =
  "the Mac Studio's market store was being updated and does not hold it yet; start the run again after the update, or leave it out";

/**
 * N949: the store's bars, where those it did not hold yet are refused in words for people: a
 * group's member is then left out and named in the result's warnings, and any other symbol stops
 * the run at once, before it simulates, saying so (`loadData`).
 */
export function leaveOut(
  bars: StudioBarStore['bars'],
  leftOut: readonly string[] | undefined,
  earlierShare: readonly string[] = [],
) {
  if (!leftOut?.length && !earlierShare.length) return bars;
  const missing = new Set(leftOut);
  // "KO 2020-01-02": the ticker and its present share's first day (N949).
  const earlier = new Map(earlierShare.map((e) => e.split(' ') as [string, string]));
  return {
    getBars: ((request: { symbol: string }, ...rest: unknown[]) => {
      if (missing.has(request.symbol))
        return Promise.reject(new UnsupportedBarRequestError(LEFT_OUT_DURING_UPDATE));
      const since = earlier.get(request.symbol);
      if (since) return Promise.reject(new UnsupportedBarRequestError(earlierShareText(since)));
      return (bars.getBars as (...a: unknown[]) => unknown)(request, ...rest);
    }) as StudioBarStore['bars']['getBars'],
  };
}

/** Every bar series the run will ask its store for, as `loadData` asks for it. */
function barRequests(pkg: BacktestWorkPackage, only: { required?: boolean } = {}): BarRequest[] {
  const members = new Set(pkg.members);
  return pkg.plans.flatMap((plan) => {
    // A group's members may be left out; the rest the run cannot go without (`loadData`).
    if (only.required && members.has(plan.spec.instrumentId)) return [];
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
