import { isIndicatorOnlyClass, nyDate, type BarRequest } from '@tm/domain';
import { companionHome, readStoreSettings, STORE_DB, storeHome } from './config';
import { openRunContext } from './context';
import { connect, currentStoreVersion } from './db';
import { earlierShares } from './earlier-share';
import { createIndexStoreHistory, withIndexHistory } from './index-history';
import { defaultDeps, instanceServer, resolveInstance, startInstance } from './instance';
import { makeLog } from './log';
import { fetchLacking } from './on-demand';
import type { OptionNeed } from './options-store';
import {
  createStoreHistory,
  createStoreOptionsHistory,
  readThroughOf,
  storeTransport,
} from './read';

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
  // N949: what a run started during an update goes without.
  let leftOut: string[] = [];
  let earlierShare: string[] = [];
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
      leftOut = [];
      earlierShare = [];
      const lacks = await fetchLacking(
        sql,
        () => openRunContext(settings, sql, log, true),
        requests,
        {
          fiveMinute: settings.fiveMinuteSource,
          optionNeeds,
          onFetched: (what) => fetched.push(what),
          onLeftOut: (symbols) => (leftOut = symbols),
        },
      );
      if (lacks) return lacks;
      // N902, N949: a ticker the run would read only an earlier share of is left out and named
      // (the owner: back tests stay on the Studio).
      // "KO 2020-01-02": the ticker and its present share's first day.
      earlierShare = (await earlierShares(sql, requests)).map((e) => `${e.symbol} ${e.first}`);
      return null;
    },
    optionsHistory: () => createStoreOptionsHistory(sql),
    /**
     * N916: one ticker's 1-minute bars as traded, oldest first, from `from` to `to` (New York
     * days, inclusive, give or take a day at each end), as the store holds them. Pattern Lab
     * builds its 1-minute discovery bars from these; the app's bar provider has no 1-minute bars.
     */
    minutes: async (symbol: string, from: string, to: string) => {
      const transport = storeTransport(sql, {
        rounding: { priceDecimals: settings.priceDecimals, roundVolume: settings.roundVolume },
        asOfVersion: () => pinned,
      });
      const end = new Date(Date.parse(`${to}T00:00:00Z`) + 2 * 86_400_000).toISOString();
      const out: { t: string; o: number; h: number; l: number; c: number; v: number }[] = [];
      let token: string | undefined;
      for (;;) {
        const page = await transport.data<{
          bars: Record<
            string,
            { t: string; o: number; h: number; l: number; c: number; v: number }[]
          >;
          next_page_token: string | null;
        }>('/v2/stocks/bars', {
          symbols: symbol,
          timeframe: '1Min',
          start: `${from}T00:00:00Z`,
          end,
          adjustment: 'raw',
          limit: 10_000,
          ...(token ? { page_token: token } : {}),
        });
        for (const b of page.bars[symbol] ?? [])
          out.push({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
        if (!page.next_page_token) return out;
        token = page.next_page_token;
      }
    },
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
        ...(leftOut.length ? { leftOut } : {}),
        ...(earlierShare.length ? { earlierShare } : {}),
      };
    },
    close: async () => {
      await sql.end();
    },
  };
}
