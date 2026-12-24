import { companionHome, readStoreSettings, STORE_DB, storeHome } from './config';
import { connect, currentStoreVersion } from './db';
import { defaultDeps, instanceServer, resolveInstance, startInstance } from './instance';
import { makeLog } from './log';
import { createStoreHistory, createStoreOptionsHistory } from './read';

/**
 * The module the Local Companion loads for back tests on the Mac Studio (N817):
 * `tm-companion backtest-store <absolute path to this file>`. It opens the store's own
 * Postgres (starting it if it is not running) and hands back bars exactly as the worker's
 * back-test provider gives them, with the store version recorded beside "ran on".
 * Nothing here calls a vendor.
 *
 * `bars` serves daily, 5-minute (from the stored 1-minute bars, or Alpaca's stored 5Min bars
 * per the store's `fiveMinuteSource`) and, through the transport, 1-minute bars (N818).
 * `optionsHistory` is the options history Railway's back tests use, over the store; the
 * companion does not read it yet (option-leg runs stay on Railway until enabled there).
 */
export async function openBarStore() {
  const home = storeHome();
  const settings = await readStoreSettings(home);
  const inst = resolveInstance(settings);
  const deps = defaultDeps(companionHome(), makeLog(home, false));
  const server = await instanceServer(inst, deps);
  await startInstance(inst, deps);
  const sql = connect(server, STORE_DB);
  // N825: the runner asks for the version just before the bars and records it with the run;
  // the bars are then read as they stood in that version, so the run can be read again later
  // even after Alpaca re-adjusts a series, and a nightly update writing meanwhile is not seen.
  let pinned: number | null = null;
  return {
    bars: createStoreHistory(sql, {
      rounding: { priceDecimals: settings.priceDecimals, roundVolume: settings.roundVolume },
      fiveMinute: settings.fiveMinuteSource,
      openingAuctions: true,
      asOfVersion: () => pinned,
    }),
    optionsHistory: () => createStoreOptionsHistory(sql),
    version: async () => {
      const v = await currentStoreVersion(sql);
      pinned = v?.version ?? null;
      return v;
    },
    close: async () => {
      await sql.end();
    },
  };
}
