import { isIndicatorOnlyClass, nyDate, type BarRequest } from '@tm/domain';
import { companionHome, readStoreSettings, STORE_DB, storeHome } from './config';
import { openRunContext } from './context';
import { connect, currentStoreVersion } from './db';
import { earlierShareLacks } from './earlier-share';
import { createIndexStoreHistory, withIndexHistory } from './index-history';
import { defaultDeps, instanceServer, resolveInstance, startInstance } from './instance';
import { makeLog } from './log';
import { fetchLacking } from './on-demand';
import type { OptionNeed } from './options-store';
import { createStoreHistory, createStoreOptionsHistory, readThroughOf } from './read';

/**
 * The module the Local Companion loads for back tests on the Mac Studio (N817):
 * `tm-companion backtest-store <absolute path to this file>`. It opens the store's own
 * Postgres (starting it if it is not running) and hands back bars exactly as the worker's
 * back-test provider gives them, with the store version recorded beside "ran on".
 * The bars come from the store alone; `ensure`, called before a run, fills it with what the
 * run needs and it lacks (N834).
 *
 * `bars` serves daily, hourly (built from the stored 1-minute bars, N844), 5-minute (built the
 * same way, or Alpaca's stored 5Min bars per the store's `fiveMinuteSource`) and, through the transport, 1-minute bars (N818).
 * `optionsHistory` is the options history Railway's back tests use, over the store: contracts,
 * their daily bars and the first 30 minutes' VWAP (N846).
 */
export async function openBarStore() {
  const home = storeHome();
  const settings = await readStoreSettings(home);
  const inst = resolveInstance(settings);
  const log = makeLog(home, false);
  const deps = defaultDeps(companionHome(), log);
  const server = await instanceServer(inst, deps);
  await startInstance(inst, deps);
  const sql = connect(server, STORE_DB);
  // N825: the runner asks for the version just before the bars and records it with the run;
  // the bars are then read as they stood in that version, so the run can be read again later
  // even after Alpaca re-adjusts a series, and a nightly update writing meanwhile is not seen.
  let pinned: number | null = null;
  let asked: string[] = [];
  let fetched: string[] = [];
  const stocks = createStoreHistory(sql, {
    rounding: { priceDecimals: settings.priceDecimals, roundVolume: settings.roundVolume },
    fiveMinute: settings.fiveMinuteSource,
    openingAuctions: true,
    asOfVersion: () => pinned,
  });
  return {
    // N834: indices (VIX…) come from the histories copied from Railway, everything else from the
    // Alpaca bars, as Railway's routes split them.
    bars: withIndexHistory(stocks, createIndexStoreHistory(sql, { asOfVersion: () => pinned })),
    /**
     * N834: fetches what a run will ask for and the store lacks (a symbol, a series), before the
     * run asks for the version and reads. Null when everything was held. `optionNeeds` are the
     * underlyings whose option contracts the run trades, and its last day (N846).
     */
    ensure: async (requests: readonly BarRequest[], optionNeeds: readonly OptionNeed[] = []) => {
      asked = [
        ...new Set(
          requests.filter((r) => !isIndicatorOnlyClass(r.assetClass)).map((r) => r.symbol),
        ),
      ];
      fetched = [];
      const lacks = await fetchLacking(
        sql,
        () => openRunContext(settings, sql, log, true),
        requests,
        {
          fiveMinute: settings.fiveMinuteSource,
          optionNeeds,
          onFetched: (what) => fetched.push(what),
        },
      );
      // N898: a run that ends before a ticker's present share began is Railway's.
      return lacks ?? earlierShareLacks(sql, requests);
    },
    optionsHistory: () => createStoreOptionsHistory(sql),
    version: async () => {
      const v = await currentStoreVersion(sql);
      pinned = v?.version ?? null;
      if (!v) return v;
      // N836: the day the run's own stocks were read through, once `ensure` named them.
      const own = await readThroughOf(sql, asked, nyDate(new Date()));
      return {
        ...v,
        dataThrough: own ?? v.dataThrough,
        // What this run's own fetch brought, with the days, recorded on the run.
        ...(fetched.length ? { fetched: fetched.join('; ') } : {}),
      };
    },
    close: async () => {
      await sql.end();
    },
  };
}
