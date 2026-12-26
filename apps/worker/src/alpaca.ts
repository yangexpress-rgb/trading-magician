import {
  AlpacaBroker,
  AlpacaStockStream,
  dataBucket,
  isRegularSessionOpen,
  sharedAlpacaBudget,
  withStream,
  type StreamLogger,
  type AlpacaBrokerOptions,
  AlpacaClient,
  type AlpacaRequestBudget,
  alpacaCapabilities,
  checkAlpacaData,
  discoverAlpacaAccount,
  createAlpacaHistory,
  fetchDailyHistory,
  fetchSnapshots,
  SCREEN_CONCURRENCY,
  SCREEN_PAID_CONCURRENCY,
  screenSource,
  screenUniverse,
  createAlpacaQuotes,
  listAlpacaAssets,
  listAlpacaInactiveAssets,
  fetchAlpacaNews,
  lookupAlpacaAsset,
  searchInstruments,
  type AlpacaSnapshot,
  type DiscoveredInstrument,
  type Fetch,
} from '@tm/alpaca';
import {
  addDays,
  liveTradingEnabled,
  nyDate,
  tradingDaysBetween,
  optionsTradingEnabled,
  priceSourceOf,
  regularSession,
  SCREEN_HISTORY_DAYS,
  type AccountCapabilities,
  type ScreenDay,
} from '@tm/domain';
import type { BrokerProvider } from './brokers';
import type {
  MarketDataProvider,
  ProviderContext,
  ScreenResult,
  WatchPriceResult,
} from './providers';

/**
 * Alpaca as a market-data provider (ADR 0017): the free IEX feed for prices
 * and bars, and symbol lookups, all signed with the feed's stored paper key.
 */
export interface AlpacaProviderOptions {
  fetch?: Fetch | undefined;
  /** Tests and E2E only: a local fake in place of Alpaca's hosts. */
  fake?: { tradingUrl: string; dataUrl: string } | undefined;
  /** Tests only: waits between throttled screen requests. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Tests only: a request budget of their own, e.g. on the test's clock. */
  budget?: AlpacaRequestBudget | undefined;
  /** N647: told of every order the broker adapter reads, for the status-change log. */
  onOrderSeen?: AlpacaBrokerOptions['onOrderSeen'];
  /** N660: live prices from Alpaca's stream for keys on a paid data plan; left out, REST only. */
  streams?: AlpacaStreams | undefined;
}

/** Market-data limit a minute above which a key is on a paid plan and gets the stream (ADR 0179). */
const PAID_DATA_LIMIT = 200;

/** N826: a key's stream is closed once no strategy has asked with the key for this long. */
export const STREAM_IDLE_MS = 5 * 60_000;

/**
 * One live stock stream per Alpaca key in this process (N660, ADR 0179).
 * Alpaca allows a key one stream connection, so every strategy on the key
 * shares it. A key gets one only once its replies have reported a market-data
 * limit above the free plan's 200 (ADR 0178): a free key is refused SIP on the
 * stream, so it stays on REST without trying.
 */
export class AlpacaStreams {
  private readonly streams = new Map<string, AlpacaStockStream>();
  /** N826: when a strategy last asked for each key's stream. */
  private readonly asked = new Map<string, number>();
  private readonly budget: AlpacaRequestBudget;
  constructor(
    private readonly options: {
      logger?: StreamLogger | undefined;
      budget?: AlpacaRequestBudget | undefined;
      /** Tests only: builds the stream (e.g. on a fake socket). */
      create?: ((keyId: string, secretKey: string) => AlpacaStockStream) | undefined;
      /** Tests only: the clock the idle close reads. */
      now?: (() => number) | undefined;
    } = {},
  ) {
    this.budget = options.budget ?? sharedAlpacaBudget;
  }

  /** The key's stream, opened on first use, or undefined while the key is not on a paid plan. */
  for(keyId: string, secretKey: string): AlpacaStockStream | undefined {
    this.asked.set(keyId, this.now());
    const existing = this.streams.get(keyId);
    if (existing) return existing;
    const limit = this.budget.reportedLimit(dataBucket(keyId));
    if (limit === undefined || limit <= PAID_DATA_LIMIT) return undefined;
    const stream =
      this.options.create?.(keyId, secretKey) ??
      new AlpacaStockStream({
        keyId,
        secretKey,
        logger: this.options.logger,
        sessionOpen: (ms) => isRegularSessionOpen(new Date(ms)),
      });
    this.streams.set(keyId, stream);
    return stream;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * N826: closes the stream of a key no strategy has asked with for `STREAM_IDLE_MS`. A key
   * replaced in the app (regenerated at Alpaca) is no longer asked with, but its open stream
   * would hold the account's one stream connection, and the new key's stream would be refused
   * ("connection limit exceeded") until the worker restarted.
   */
  closeIdle(): string[] {
    const closed: string[] = [];
    const cutoff = this.now() - STREAM_IDLE_MS;
    for (const [keyId, stream] of this.streams) {
      if ((this.asked.get(keyId) ?? 0) >= cutoff) continue;
      stream.stop();
      this.streams.delete(keyId);
      this.asked.delete(keyId);
      closed.push(keyId.slice(-4));
      this.options.logger?.info(
        { key: keyId.slice(-4) },
        'Alpaca stream closed: no strategy has asked with this key for 5 minutes',
      );
    }
    return closed;
  }

  /** Each stream's messages since the last call (key shown by its last four characters). */
  drain() {
    const out = [...this.streams].map(([key, s]) => ({ key: key.slice(-4), ...s.drainCounts() }));
    // Once a minute (the traffic log drains then), after counting what the stream received.
    this.closeIdle();
    return out;
  }

  stop(): void {
    for (const s of this.streams.values()) s.stop();
    this.streams.clear();
  }
}

function clientFactory(options: AlpacaProviderOptions) {
  return (
    ctx: Pick<ProviderContext, 'credential' | 'background' | 'byTicker'> & {
      environment?: 'paper' | 'live' | undefined;
      /** The options share of the key's budget (ADR 0123). */
      optionsQuotes?: boolean | undefined;
    },
  ) => {
    const fields = ctx.credential?.fields;
    if (ctx.credential?.provider !== 'alpaca' || !fields?.keyId || !fields.secretKey) {
      throw new Error('No Alpaca key is stored for this feed');
    }
    return new AlpacaClient({
      credentials: { keyId: fields.keyId, secretKey: fields.secretKey },
      fetch: options.fetch,
      background: ctx.background ?? false,
      byTicker: ctx.byTicker ?? false,
      optionsQuotes: ctx.optionsQuotes ?? false,
      ...(options.budget ? { budget: options.budget } : {}),
      // A live account's host only while the server's flag is on (ADR 0109).
      environment: ctx.environment ?? 'paper',
      liveEnabled: liveTradingEnabled(),
      ...(options.fake
        ? { tradingUrl: options.fake.tradingUrl, dataUrl: options.fake.dataUrl, allowLocal: true }
        : {}),
    });
  };
}

/**
 * Screen requests in flight at once for a key (N709, ADR 0196): more once its
 * replies have reported a paid market-data plan, the free plan's 3 otherwise.
 */
export function screenConcurrency(budget: AlpacaRequestBudget, keyId: string): number {
  const limit = budget.reportedLimit(dataBucket(keyId));
  return limit !== undefined && limit > PAID_DATA_LIMIT
    ? SCREEN_PAID_CONCURRENCY
    : SCREEN_CONCURRENCY;
}

/** Alpaca's list of assets changes a few times a day at most. */
export const ASSET_LIST_TTL_MS = 6 * 60 * 60 * 1000;
/** The screener's month of daily bars is asked for again at most this often within a day. */
export const SCREEN_HISTORY_TTL_MS = 2 * 60 * 60 * 1000;

/** Where a former member with no asset record left looks for bars: the SIP history's first day. */
const FORMER_BARS_FROM = '2016-01-04';
/** A former member known only by its bars has no exchange on record; any US venue route serves it. */
const FORMER_VENUE = 'US';

const toListing = (found: DiscoveredInstrument) => ({
  assetClass: found.assetClass,
  symbol: found.symbol,
  venue: found.venue,
  displayName: found.displayName,
  providerId: found.providerId,
  shortable: found.shortable,
});

export function alpacaProvider(options: AlpacaProviderOptions = {}): MarketDataProvider {
  const clientFor = clientFactory(options);
  // The asset list is public reference data, the same for every account, so one
  // copy serves every tenant; each search still needs the tenant's own working key.
  let assets: { at: number; list: Promise<DiscoveredInstrument[]> } | undefined;
  const assetList = (client: AlpacaClient, nowMs: number) => {
    if (!assets || nowMs - assets.at > ASSET_LIST_TTL_MS) {
      const list = listAlpacaAssets(client);
      assets = { at: nowMs, list };
      // A failed download is not kept, so the next search tries again.
      list.catch(() => {
        if (assets?.list === list) assets = undefined;
      });
    }
    return assets.list;
  };
  let inactive: { at: number; list: Promise<DiscoveredInstrument[]> } | undefined;
  const inactiveList = (client: AlpacaClient, nowMs: number) => {
    if (!inactive || nowMs - inactive.at > ASSET_LIST_TTL_MS) {
      const list = listAlpacaInactiveAssets(client);
      inactive = { at: nowMs, list };
      list.catch(() => {
        if (inactive?.list === list) inactive = undefined;
      });
    }
    return inactive.list;
  };
  // A month of daily bars for the screener changes once a day; the latest two
  // sessions come fresh with every screen's snapshots. Kept per key and per
  // symbol, so the S&P 500 screen fills part of what the whole market needs.
  const histories = new Map<string, { date: string; at: number; bars: Map<string, ScreenDay[]> }>();
  const historyFor = async (
    client: AlpacaClient,
    keyId: string,
    symbols: string[],
    now: Date,
  ): Promise<{ bars: Map<string, ScreenDay[]>; missed: number }> => {
    const today = nyDate(now);
    const nowMs = now.getTime();
    let entry = histories.get(keyId);
    if (!entry || entry.date !== today || nowMs - entry.at > SCREEN_HISTORY_TTL_MS) {
      entry = { date: today, at: nowMs, bars: new Map() };
      histories.set(keyId, entry);
    }
    const cached = entry.bars;
    const wanted = symbols.filter((s) => !cached.has(s));
    if (wanted.length === 0) return { bars: cached, missed: 0 };
    const fetched = await fetchDailyHistory(client, wanted, addDays(today, -SCREEN_HISTORY_DAYS), {
      sleep: options.sleep,
      concurrency: screenConcurrency(options.budget ?? sharedAlpacaBudget, keyId),
    });
    for (const s of wanted) {
      // A symbol Alpaca has no bars for is remembered as having none.
      const days = fetched.found.get(s);
      if (days || fetched.missed === 0) cached.set(s, days ?? []);
    }
    return { bars: cached, missed: fetched.missed };
  };
  return {
    needsCredential: true,
    quotes: (ctx) => {
      const rest = createAlpacaQuotes(clientFor(ctx), { now: ctx.now });
      const fields = ctx.credential?.fields;
      // Background work (recording, back tests) keeps to REST; the stream is for live prices.
      const stream =
        options.streams && !ctx.background && fields?.keyId && fields.secretKey
          ? options.streams.for(fields.keyId, fields.secretKey)
          : undefined;
      return stream
        ? withStream(rest, stream, { now: ctx.now, marketOpen: isRegularSessionOpen })
        : rest;
    },
    history: (ctx) =>
      createAlpacaHistory(clientFor(ctx), {
        now: ctx.now,
        patient: ctx.patient ?? false,
        openingAuctions: ctx.openingAuctions ?? false,
      }),
    check: (ctx) => checkAlpacaData(clientFor(ctx)),
    lookup: async (ctx, symbol) => {
      const found = await lookupAlpacaAsset(clientFor(ctx), symbol);
      return found ? toListing(found) : undefined;
    },
    listings: async (ctx, symbols) => {
      const wanted = new Set(symbols);
      const list = await assetList(clientFor(ctx), ctx.now().getTime());
      return list.filter((a) => wanted.has(a.symbol)).map(toListing);
    },
    formerListings: async (ctx, symbols) => {
      const client = clientFor(ctx);
      const nowMs = ctx.now().getTime();
      // A symbol that trades today belongs to today's company, never to a former member.
      const active = new Set((await assetList(client, nowMs)).map((a) => a.symbol));
      const wanted = new Set(symbols.filter((s) => !active.has(s)));
      if (wanted.size === 0) return [];
      const listed = (await inactiveList(client, nowMs))
        .filter((a) => wanted.has(a.symbol))
        .map(toListing);
      // Alpaca drops the asset record of some delisted stocks but still serves their old
      // bars by symbol (ATVI, SGEN, SPLK...). Those register from the bars alone (N773).
      const left = [...wanted].filter((s) => !listed.some((l) => l.symbol === s)).sort();
      if (left.length === 0) return listed;
      const fetched = await fetchDailyHistory(client, left, FORMER_BARS_FROM, {
        sleep: options.sleep,
      });
      for (const symbol of left) {
        if ((fetched.found.get(symbol)?.length ?? 0) === 0) continue;
        listed.push({
          assetClass: 'stock' as const,
          symbol,
          venue: FORMER_VENUE,
          // A company whose ticker is another's now has its name on record here (N880).
          displayName: priceSourceOf(symbol)?.name ?? symbol,
          providerId: symbol,
          shortable: false,
        });
      }
      return listed;
    },
    search: async (ctx, query) => {
      const list = await assetList(clientFor(ctx), ctx.now().getTime());
      return searchInstruments(list, query).map(toListing);
    },
    news: (ctx, symbol) => fetchAlpacaNews(clientFor(ctx), symbol),
    watch: async (ctx, symbols) => {
      const snaps = await fetchSnapshots(clientFor(ctx), symbols, { sleep: options.sleep });
      const now = ctx.now();
      const out: WatchPriceResult[] = [];
      for (const [symbol, snap] of snaps.found) {
        const price = watchPriceOf(snap, now);
        if (price) out.push({ symbol, ...price, daily: false, source: 'alpaca-iex' });
      }
      return out;
    },
    screen: async (ctx, request): Promise<ScreenResult> => {
      const client = clientFor(ctx);
      const now = ctx.now();
      const listed = screenUniverse(await assetList(client, now.getTime()));
      const only = request?.symbols;
      const universe = only ? listed.filter((a) => only.has(a.symbol)) : listed;
      const symbols = universe.map((a) => a.symbol);
      const keyId = ctx.credential?.fields.keyId ?? '';
      const [history, snaps] = await Promise.all([
        historyFor(client, keyId, symbols, now),
        fetchSnapshots(client, symbols, {
          sleep: options.sleep,
          concurrency: screenConcurrency(options.budget ?? sharedAlpacaBudget, keyId),
        }),
      ]);
      const warnings: string[] = [];
      const missed = Math.max(history.missed, snaps.missed);
      if (missed > 0) {
        warnings.unshift(
          `Alpaca did not answer for about ${missed.toLocaleString('en-US')} of ${symbols.length.toLocaleString('en-US')} stocks; their values are blank. Refresh to try again.`,
        );
      }
      return {
        sources: universe.map((a) =>
          screenSource(a, history.bars.get(a.symbol) ?? [], snaps.found.get(a.symbol)),
        ),
        warnings,
      };
    },
  };
}

/** Alpaca as a trading platform: one account per key, paper or live (ADR 0018, ADR 0109). */
export function alpacaBrokerProvider(options: AlpacaProviderOptions = {}): BrokerProvider {
  const clientFor = clientFactory(options);
  const { onOrderSeen } = options;
  return {
    needsCredential: true,
    async discover(ctx) {
      const found = await discoverAlpacaAccount(clientFor(ctx));
      if (found.tradingBlocked) throw new Error('Alpaca has blocked trading on this account.');
      const caps = found.capabilities;
      const capabilities: AccountCapabilities = {
        assetClasses: found.assetClasses,
        orderTypes: [...caps.orderTypes],
        timeInForce: [...caps.timeInForce],
        sides: caps.shortSelling ? ['buy', 'sell', 'sell_short', 'buy_to_cover'] : ['buy', 'sell'],
        extendedHours: caps.extendedHours,
        shortSelling: caps.shortSelling,
        fractionalQuantity: caps.fractionalQuantities,
        atomicMultiLeg: caps.atomicMultiLeg,
        coverage: 'us',
      };
      return [
        {
          externalId: found.externalId,
          displayId: found.displayId,
          currency: found.currency,
          nickname: `Alpaca ${found.environment} ${found.displayId}`,
          capabilities,
        },
      ];
    },
    adapter(ctx, account, instrumentIdFor) {
      // Options (ADR 0123): on paper accounts only, and only while the server's switch is on.
      const options = optionsTradingEnabled() && ctx.environment === 'paper';
      return new AlpacaBroker({
        client: clientFor(ctx),
        capabilities: {
          ...alpacaCapabilities({ shorting_enabled: account.capabilities.shortSelling }),
          // Combos go as one multi-leg order; Alpaca itself refuses them below level 3 (O2).
          ...(options ? { options: true, optionCombos: true } : {}),
        },
        instrumentIdFor,
        onOrderSeen,
        ...(options ? { optionsClient: clientFor({ ...ctx, optionsQuotes: true }) } : {}),
      });
    },
  };
}

/** The bar's close when it is from the session just before `day`; else null. */
const closeBefore = (day: string, bar: AlpacaSnapshot['prevDailyBar'] | undefined) =>
  bar && tradingDaysBetween(nyDate(bar.t), day) === 1 ? bar.c : null;

/**
 * A snapshot as a watch list price (N292), split by session (N298).
 *
 * `last` is the regular session's price: the latest trade while the market is
 * open, else the latest regular close (the daily bar, which Alpaca builds from
 * regular-hours trades). It is measured from the close before it. A trade
 * made after that close (after hours, or the next morning before the open)
 * is kept apart as `extLast`, which the page shows only when asked.
 *
 * The close before must be from the session just before. Alpaca's previous
 * bar can be far older (a halt), or another company's (a reused ticker);
 * then there is none, and the change stays empty.
 */
export function watchPriceOf(
  snap: AlpacaSnapshot,
  now: Date,
):
  | {
      last: number;
      prevClose: number | null;
      priceAt: Date;
      extLast: number | null;
      extAt: Date | null;
    }
  | undefined {
  const trade = snap.latestTrade;
  const quote = snap.latestQuote;
  const mid = quote && quote.bp > 0 && quote.ap > 0 ? (quote.bp + quote.ap) / 2 : undefined;
  const price = trade && trade.p > 0 ? trade.p : mid;
  const stamp = trade && trade.p > 0 ? trade.t : quote?.t;
  const at = price && stamp ? new Date(stamp) : undefined;
  const daily = snap.dailyBar && snap.dailyBar.c > 0 ? snap.dailyBar : null;

  const session = at ? regularSession(nyDate(at)) : undefined;
  const inRegular =
    !!at &&
    !!session &&
    at.getTime() >= Date.parse(session.open) &&
    at.getTime() < Date.parse(session.close);

  if (price && at && (inRegular || !daily)) {
    // A regular-hours trade (or no daily bar to fall back on).
    let day = nyDate(at);
    if (!inRegular) {
      day = nyDate(now);
      for (let i = 0; i < 10 && !regularSession(day); i++) day = addDays(day, -1);
    }
    const barDay = daily && nyDate(daily.t);
    const prevClose =
      barDay && barDay >= day ? closeBefore(barDay, snap.prevDailyBar) : closeBefore(day, daily);
    return { last: price, prevClose, priceAt: at, extLast: null, extAt: null };
  }
  if (!daily) return undefined;
  const closedOn = regularSession(nyDate(daily.t));
  const closeAt = closedOn ? new Date(closedOn.close) : new Date(daily.t);
  const ext = price && at && at.getTime() > closeAt.getTime();
  return {
    last: daily.c,
    prevClose: closeBefore(nyDate(daily.t), snap.prevDailyBar),
    priceAt: closeAt,
    extLast: ext ? price : null,
    extAt: ext ? at : null,
  };
}
