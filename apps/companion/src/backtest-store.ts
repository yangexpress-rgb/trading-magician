import type { BarSource, OptionsHistory } from '@tm/backtest';
import type { BarRequest } from '@tm/domain';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Where the Mac Studio's back tests read their bars (N817, ADR 0223 decision 5: a run reads
 * no vendor): the Studio's market store, and nothing else. What a run needs and the store
 * lacks, the store fetches for itself before the run starts (N834). The store lives in its own
 * program (apps/market-store) with its own Postgres; the companion does not build against it.
 * It loads, at run time, a module the owner names (`tm-companion backtest-store <path>`, or
 * TM_STUDIO_BAR_STORE), which exports `openBarStore()` returning a `StudioBarStore`. Without
 * one the companion claims no back test.
 */

/** The store's version and its last day, recorded beside "ran on". */
export interface StudioStoreVersion {
  version: string;
  /** YYYY-MM-DD; null when the store does not say. */
  dataThrough: string | null;
  /** N836: what `ensure` read for this run, with the days; absent when it held everything. */
  fetched?: string | null;
  /** N949: symbols the store did not hold yet when the run started during an update. */
  leftOut?: string[];
  /** N949: tickers the run would read only an earlier share of, with the present share's start. */
  earlierShare?: string[];
}

/** An underlying whose option contracts a run trades, and the run's last day (N846). */
export interface OptionNeed {
  underlying: string;
  to: string;
}

export interface StudioBarStore {
  /** Bars as the worker's provider gives them (a HistoricalDataProvider over the store). */
  bars: BarSource;
  /**
   * Fetches into the store, once, what these requests need and it lacks, before the run reads
   * (N834): null when it then holds everything, else why the run cannot go on. An options run
   * also names the underlyings whose contracts it trades (N846).
   */
  ensure?(
    requests: readonly BarRequest[],
    optionNeeds?: readonly OptionNeed[],
  ): Promise<string | null>;
  /**
   * One ticker's 1-minute bars as traded, oldest first (N916, Pattern Lab's 1-minute discovery
   * bars); absent in an older store.
   */
  minutes?(
    symbol: string,
    from: string,
    to: string,
  ): Promise<{ t: string; o: number; h: number; l: number; c: number; v: number }[]>;
  /** Option contracts and their bars from the store alone (N846); absent in an older store. */
  optionsHistory?(): OptionsHistory;
  /** The newest finished store version, or null when the store has none yet. */
  version(): Promise<StudioStoreVersion | null>;
  close(): Promise<void>;
}

export type OpenBarStore = () => Promise<StudioBarStore>;

/** The environment name that overrides the configured module. */
export const BAR_STORE_ENV = 'TM_STUDIO_BAR_STORE';

/** The configured store module's path, or undefined when none is set. */
export function barStoreModule(
  configured: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const path = env[BAR_STORE_ENV]?.trim() || configured?.trim();
  return path || undefined;
}

export class BarStoreModuleError extends Error {
  override name = 'BarStoreModuleError';
}

/** Loads `openBarStore` from the module at `path` (an absolute file path). */
export async function loadBarStore(path: string): Promise<OpenBarStore> {
  if (!isAbsolute(path))
    throw new BarStoreModuleError(`The market store module must be an absolute path: ${path}`);
  const mod = (await import(pathToFileURL(path).href)) as { openBarStore?: unknown };
  if (typeof mod.openBarStore !== 'function')
    throw new BarStoreModuleError(`${path} does not export openBarStore()`);
  const open = mod.openBarStore as () => Promise<StudioBarStore>;
  return async () => {
    const store = await open();
    return {
      bars: store.bars,
      ...(store.ensure ? { ensure: store.ensure.bind(store) } : {}),
      ...(store.optionsHistory ? { optionsHistory: store.optionsHistory.bind(store) } : {}),
      ...(store.minutes ? { minutes: store.minutes.bind(store) } : {}),
      // A store that numbers its versions gives a number; it is recorded as text.
      version: async () => {
        const v = (await store.version()) as {
          version: unknown;
          dataThrough: unknown;
          fetched?: unknown;
          leftOut?: unknown;
          earlierShare?: unknown;
        } | null;
        if (!v) return null;
        return {
          version: String(v.version),
          dataThrough: typeof v.dataThrough === 'string' ? v.dataThrough.slice(0, 10) : null,
          ...(typeof v.fetched === 'string' ? { fetched: v.fetched.slice(0, 500) } : {}),
          ...(Array.isArray(v.leftOut) && v.leftOut.length
            ? { leftOut: v.leftOut.filter((x) => typeof x === 'string').slice(0, 500) as string[] }
            : {}),
          ...(Array.isArray(v.earlierShare) && v.earlierShare.length
            ? {
                earlierShare: v.earlierShare
                  .filter((x) => typeof x === 'string')
                  .slice(0, 500) as string[],
              }
            : {}),
        };
      },
      close: () => store.close(),
    };
  };
}
