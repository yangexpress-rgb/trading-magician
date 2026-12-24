import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Where the Mac Studio's back tests read their bars (N817, ADR 0223 decision 5: no vendor
 * call at run time): the Studio's market store, and nothing else. The store lives in its own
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
}

export interface StudioBarStore {
  /**
   * Bars as the worker's provider gives them (main's @tm/backtest `BarSource` over the store).
   * This companion never reads them: main's child process does (backtest-child.ts).
   */
  bars: unknown;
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
      // A store that numbers its versions gives a number; it is recorded as text.
      version: async () => {
        const v = (await store.version()) as { version: unknown; dataThrough: unknown } | null;
        if (!v) return null;
        return {
          version: String(v.version),
          dataThrough: typeof v.dataThrough === 'string' ? v.dataThrough.slice(0, 10) : null,
        };
      },
      close: () => store.close(),
    };
  };
}
