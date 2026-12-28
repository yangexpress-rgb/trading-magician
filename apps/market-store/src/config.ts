import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * Where the market store keeps its own files (ADR 0223): its settings (no
 * secrets), its logs and the LaunchAgent's output. One folder per computer
 * user, beside the companion's but never inside it, so the companion's
 * folder and commit are untouched. TM_MARKET_STORE_HOME overrides it (tests).
 *
 * The store's database lives in the store's OWN Postgres instance (its own
 * data folder, port and Keychain password: instance.ts), never in the
 * companion's server. From the companion's settings only the cloud address
 * and pairing token are read (the universe fetch), never copied here.
 */

export function storeHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const override = env.TM_MARKET_STORE_HOME?.trim();
  if (override) return override;
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Trading Magician Market Store');
  }
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'trading-magician-market-store');
}

/**
 * Whether this is a copy of the store for a trial (`TM_MARKET_STORE_TRIAL=1`): it reads what the
 * store reads and sends the app nothing, so the Market data store page keeps showing the real one.
 */
export const isTrialStore = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.TM_MARKET_STORE_TRIAL?.trim() === '1';

/**
 * Whether a daily backfill takes the companion's connection to the app: a whole one for the
 * universe, and one of single stocks to send its own price check, so that a repair ends the app's
 * alert (N929). A trial copy sends nothing and needs it for the universe only.
 */
export const backfillNeedsApp = (
  symbols: readonly string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean => !symbols?.length || !isTrialStore(env);

/** The companion's folder (apps/companion/src/paths.ts), read only. */
export function companionHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const override = env.TM_COMPANION_HOME?.trim();
  if (override) return override;
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Trading Magician Companion');
  }
  if (platform === 'win32') {
    return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Trading Magician Companion');
  }
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'trading-magician-companion');
}

export const logDir = (home: string) => join(home, 'logs');
export const settingsPath = (home: string) => join(home, 'settings.json');

/**
 * The parts of companion.json the store reads: the cloud address and the
 * pairing token, for the universe fetch. Other keys (the companion's database
 * login among them) are dropped unread.
 */
const CompanionSettings = z.object({
  apiBase: z.url(),
  token: z.string().startsWith('tma_'),
});
export type CompanionSettings = z.infer<typeof CompanionSettings>;

/** The store's database, in the store's own Postgres instance. */
export const STORE_DB = 'market_store';

export class SettingsError extends Error {
  override name = 'SettingsError';
}

export async function readCompanionSettings(companionDir: string): Promise<CompanionSettings> {
  let raw: string;
  try {
    raw = await readFile(join(companionDir, 'companion.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SettingsError(
        `The companion's settings were not found in ${companionDir}. Pair the companion first.`,
      );
    }
    throw error;
  }
  const parsed = CompanionSettings.safeParse(JSON.parse(raw));
  // Never echo the file: it holds the pairing token and the database password.
  if (!parsed.success) throw new SettingsError("The companion's settings file is not readable.");
  return parsed.data;
}

/** The store's own settings (no secrets). Every field has a default. */
export const StoreSettings = z.object({
  /**
   * The store's hard cap on Alpaca requests a minute: about 10% of the plan's
   * 10,000 (ADR 0223, decision 6), because Railway's worker shares the key.
   */
  requestsPerMinute: z.number().int().min(1).max(2_000).default(1_000),
  /** Requests that may go back to back before the cap paces them. */
  burst: z.number().int().min(1).max(500).default(50),
  /** The last export folder (`export`). */
  exportDir: z.string().min(1).optional(),
  /** Every folder ever exported to: the deletion drill lists and wipes the store's exports in each. */
  exportDirs: z.array(z.string().min(1)).default([]),
  /** The store's own Postgres data folder (default ~/tm-market-store-data/pg; `init --data-dir`). */
  dataDir: z.string().min(1).optional(),
  /** The store's own Postgres port, on 127.0.0.1 only (never the companion's 54329). */
  port: z.number().int().min(1024).max(65535).default(54332),
  /** First day of scope (b). */
  scopeFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .default('2016-01-04'),
  /**
   * How adjusted prices are rounded, to match Alpaca's own adjusted bars
   * (`compare` measures it once the key is in). null keeps full precision.
   */
  priceDecimals: z.number().int().min(0).max(10).nullable().default(4),
  /** Whether split-adjusted volume is rounded to whole shares. */
  roundVolume: z.boolean().default(true),
  /**
   * Where 5-minute bars are read from (N818): built from the stored 1-minute
   * bars, or Alpaca's own 5Min bars stored beside them (`backfill-minute
   * --series 5m`). `compare-5m --apply` sets it from what matches Alpaca.
   */
  fiveMinuteSource: z.enum(['aggregate', 'stored']).default('aggregate'),
  /** First day of 1-minute bars (scope (b), N818). */
  minuteFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .default('2016-01-04'),
  /** Units of the intraday and options backfills fetched side by side (all under the cap). */
  backfillConcurrency: z.number().int().min(1).max(16).default(4),
  /**
   * Recorded option quotes in market hours (N927, `record-quotes`): which underlyings, the strike
   * band around the last trade, the expiries, how often, and where the files go (default
   * ~/tm-market-store-data/option-quotes).
   */
  optionQuotes: z
    .object({
      underlyings: z
        .array(z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/))
        .min(1)
        .max(50)
        .default(['SPY', 'QQQ', 'IWM', 'XLF', 'XLE', 'ANT']),
      strikeBandPct: z.number().min(1).max(50).default(10),
      maxDays: z.number().int().min(0).max(400).default(60),
      everyMinutes: z.number().int().min(1).max(60).default(5),
      dir: z.string().min(1).optional(),
      /** Requests a minute the recorder may send (its own cap, inside the store's budget). */
      requestsPerMinute: z.number().int().min(1).max(1_000).default(200),
      /**
       * Skip the slots inside the outlook windows (N835). Off: the owner chose to record through
       * the pre-close window (Dec 28 2026); the recorder sends no request to the store's database.
       */
      skipOutlookWindows: z.boolean().default(false),
    })
    .prefault({}),
});
export type StoreSettings = z.infer<typeof StoreSettings>;

export async function readStoreSettings(home: string): Promise<StoreSettings> {
  let raw = '{}';
  try {
    raw = await readFile(settingsPath(home), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return StoreSettings.parse(JSON.parse(raw));
}

export async function writeStoreSettings(home: string, settings: StoreSettings): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);
  const path = settingsPath(home);
  await writeFile(`${path}.tmp`, `${JSON.stringify(StoreSettings.parse(settings), null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(`${path}.tmp`, path);
}

/** Every export folder the store has used, the last one included, once each. */
export function exportFolders(settings: StoreSettings): string[] {
  return [
    ...new Set([...settings.exportDirs, ...(settings.exportDir ? [settings.exportDir] : [])]),
  ];
}
