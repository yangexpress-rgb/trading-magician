import { companionHome, readStoreSettings, STORE_DB, storeHome } from './config';
import { connect, currentStoreVersion } from './db';
import { defaultDeps, instanceServer, resolveInstance, startInstance } from './instance';
import { makeLog } from './log';
import { createStoreHistory } from './read';

/**
 * The module the Local Companion loads for back tests on the Mac Studio (N817):
 * `tm-companion backtest-store <absolute path to this file>`. It opens the store's own
 * Postgres (starting it if it is not running) and hands back bars exactly as the worker's
 * back-test provider gives them, with the store version recorded beside "ran on".
 * Nothing here calls a vendor.
 */
export async function openBarStore() {
  const home = storeHome();
  const settings = await readStoreSettings(home);
  const inst = resolveInstance(settings);
  const deps = defaultDeps(companionHome(), makeLog(home, false));
  const server = await instanceServer(inst, deps);
  await startInstance(inst, deps);
  const sql = connect(server, STORE_DB);
  return {
    bars: createStoreHistory(sql, {
      rounding: { priceDecimals: settings.priceDecimals, roundVolume: settings.roundVolume },
      openingAuctions: true,
    }),
    version: () => currentStoreVersion(sql),
    close: async () => {
      await sql.end();
    },
  };
}
