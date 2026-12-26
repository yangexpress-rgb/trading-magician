import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAlpacaVendor } from './alpaca';
import { CloudClient } from './cloud';
import { companionHome, isTrialStore, readCompanionSettings, type StoreSettings } from './config';
import type { Sql } from './db';
import { readAlpacaKey } from './keychain';
import { realClock, TokenBucket } from './rate-limit';
import { gitCommit, type RunContext } from './run';
import { WindowGuard } from './windows';

/** What a fetch into the store runs with: the vendor under its cap and window guard, the cloud. */

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

export async function openVendor(
  settings: StoreSettings,
  log: (line: string) => void,
  guarded: boolean,
) {
  const credentials = await readAlpacaKey();
  const bucket = new TokenBucket(settings.requestsPerMinute, settings.burst);
  const guard = new WindowGuard(realClock, log, guarded);
  return createAlpacaVendor({ credentials, bucket, guard, clock: realClock, log });
}

export async function openRunContext(
  settings: StoreSettings,
  sql: Sql,
  log: (line: string) => void,
  withUniverse: boolean,
): Promise<RunContext> {
  // The companion's settings give the cloud address and pairing token (the universe and the
  // core_mirror fetches) only.
  const companion = withUniverse ? await readCompanionSettings(companionHome()) : null;
  const vendor = await openVendor(settings, log, true);
  // The copies from Railway keep out of the outlook windows too (N835).
  const quiet = new WindowGuard(realClock, log);
  const cloud = companion ? new CloudClient(companion.apiBase, companion.token) : null;
  return {
    sql,
    vendor,
    intraday: vendor,
    options: vendor,
    universe: cloud,
    chains: cloud,
    indices: cloud,
    coverage: isTrialStore() ? null : cloud,
    quiet: () => quiet.clear(),
    now: () => new Date(),
    log,
    scopeFrom: settings.scopeFrom,
    read: {
      rounding: { priceDecimals: settings.priceDecimals, roundVolume: settings.roundVolume },
      fiveMinute: settings.fiveMinuteSource,
    },
    minuteFrom: settings.minuteFrom,
    concurrency: settings.backfillConcurrency,
    commit: await gitCommit(APP_DIR),
  };
}
