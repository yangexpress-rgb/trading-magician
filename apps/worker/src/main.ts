import { randomUUID } from 'node:crypto';
import { AccountSyncGate } from './account-sync';
import { hostname } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { FAKE_ALPACA_DATA_URL, FAKE_ALPACA_TRADING_URL, FakeAlpaca } from '@tm/alpaca/testing';
import { FAKE_SEC_DATA_URL, FAKE_SEC_WWW_URL, FakeSec } from '@tm/sec/testing';
import { StripeBilling } from '@tm/billing';
import { createDb, isOptionsKeyAdmin, researchStore } from '@tm/db';
import { createDemoHistoryProvider, createDemoLiveFeed } from '@tm/market-data';
import { startMembershipSync } from './groups/membership-sync';
import { resolveBuiltinUniverse, resolveStockSymbols } from './universes';
import { backtestSlots, startBacktestLoops, type BacktestLoop } from './backtests';
import type { OptionsHistory } from './options-trading/backtest-data';
import { startBillingLoop, type BillingLoop } from './billing-sync';
import { loadWorkerEnv, patternSnapshotsOn, shiftedClock, shortInterestMode } from './env';
import { createHealthServer } from './health';
import { credentialPublicKeyPem, loadCredentialKey } from './credential-key';
import { startFeedCheckLoop, type FeedCheckLoop } from './feed-checks';
import { startHeartbeatLoop, type HeartbeatLoop } from './heartbeat';
import { createErrorReporter, createLogger } from './logger';
import {
  alpacaBrokerProvider,
  alpacaProvider,
  AlpacaStreams,
  type AlpacaProviderOptions,
} from './alpaca';
import { orderStatusLog } from './order-status-log';
import { runUncoveredProbe } from './options-trading/uncovered-probe';
import { startBrokerCheckLoop, type BrokerCheckLoop } from './broker-checks';
import { startInstrumentLookupLoop, type LookupLoop } from './instrument-lookups';
import { startPriceChartLoop, type PriceChartLoop } from './price-charts';
import { startStockScreenLoop, type StockScreenLoop } from './stock-screens';
import { startWatchQuoteLoop, type WatchQuoteLoop } from './watch-quotes';
import { startTrafficLog, type TrafficLog } from './traffic-log';
import { startCompanyReportLoop, type CompanyReportLoop } from './company-reports';
import { startNewsReportLoop, type NewsReportLoop } from './news-reports';
import { demoProvider, type FundamentalsRegistry, type ProviderRegistry } from './providers';
import { secProvider, type SecProviderOptions } from './sec';
import { fundamentalsLoader } from './fundamentals';
import { startMarketComparisonLoop, type MarketComparisonLoop } from './market-comparison';
import { createMemberHistory } from './routed-history';
import { customRestProvider } from './custom-rest';
import { cboeProvider } from './cboe';
import { fakeCboeFetch } from './cboe-fake';
import { fakeCustomTransport } from './custom-rest-fake';
import { createRuntimeCaches, startRuntimeLoop, type RuntimeLoop } from './runtime';
import { createOptionsLifecycle } from './options-trading/lifecycle';
import { startValuationLoop, type ValuationLoop } from './valuations';
import {
  AlpacaClient,
  createAlpacaHistory,
  fetchOptionBars,
  fetchOptionOpeningVwap,
  fetchOptionContracts,
  lookupAlpacaAsset,
} from '@tm/alpaca';
import { cboeOptionsSource } from './options/cboe-options';
import { fakeCboeOptionsFetch } from './options/cboe-options-fake';
import { alpacaChainSource } from './options/alpaca-chain';
import { alpacaUnderlyingSpot } from './options/underlying-spot';
import { optionsFeedProvider } from './options/feed';
import { resolveOptionsAlpacaKey, startAppKeyReload, type AppKeyHolder } from './options/app-key';
import { startLiveChainLoop, type LiveChainLoop } from './options/live-chain';
import { startOptionsLoop, type OptionsLoop } from './options/loop';
import { marketInputs } from './options/market-inputs';
import { alpacaStockVolumes } from './options/stock-volume';
import {
  FAKE_EVENTS_DATA_URL,
  FAKE_EVENTS_EFTS_URL,
  FAKE_EVENTS_WWW_URL,
  FakeEdgarEvents,
} from '@tm/sec/testing';
import { fetchTickers, SecClient } from '@tm/sec';
import {
  listOptionUniverse,
  priceRangeMembers,
  resolveFinraSymbol,
  saveRates,
  sharedFeedOwner,
  instrumentsBySymbol,
  companionMembership,
  shortInterestSymbols,
  recordInstall,
} from '@tm/db';
import { rateSeriesRefresher } from './events/rate-series';
import {
  FAKE_FINRA_API_URL,
  FAKE_FINRA_ID,
  FAKE_FINRA_SECRET,
  FAKE_FINRA_TOKEN_URL,
  FakeFinra,
} from './short-interest/fake';
import { finraClient } from './short-interest/finra';
import { startShortInterestLoop, type ShortInterestLoop } from './short-interest/job';
import { CNN_BROWSER_HEADERS, CNN_FNG_URL, cnnClient } from './sentiment/cnn';
import { FAKE_CNN_URL, FakeCnn } from './sentiment/fake';
import { startSentimentLoop, type SentimentLoop } from './sentiment/job';
import { startIndexLoop, type IndexLoop } from './indices/job';
import { runAlpacaProbe } from './alpaca-probe';
import { alpacaEtfPrices } from './indices/etf-prices';
import { startMarketListLoop, type MarketListLoop } from './market-lists/job';
import {
  startCorporateActionLoop,
  type CorporateActionLoop,
} from './market-lists/corporate-actions-job';
import {
  AVAILABLE_STOCK_GROUPS,
  EVENT_HISTORY_FROM,
  isStockGroupId,
  stockGroupSymbols,
  nyDate,
  regularSession,
  OPTION_SEED_SYMBOLS,
  optionsTradingEnabled,
  type BuiltinUniverse,
} from '@tm/domain';
import { finnhubCalendar, fmpCalendar, type CalendarSource } from './events/calendar';
import { adminCredentialField } from './events/keys';
import { earningsFeedProvider } from './events/feed';
import { startEventsLoop, type EventsLoop } from './events/loop';
import { startMlSnapshotLoop, type MlSnapshotLoop } from './ml/loop';
import { startCompanionInboxLoop, type CompanionInboxLoop } from './companion-inbox';
import { startEventPathLoop, type EventPathLoop } from './patterns/event-paths';
import { startCompanionFetchLoop, type CompanionFetchLoop } from './companion-fetch';
import { fetchLabSymbolBars, fetchSipPage } from './trackb-sip';
import { startPatternSnapshotLoop, type PatternSnapshotLoop } from './patterns/loop';
import { startLabHostWatchLoop, type LabHostWatchLoop } from './lab-host-watch';
import { startAlpacaKeyWatch } from './alpaca-key-watch';
import { startStorageLoop, type StorageLoop } from './storage';
import { startPriceRangeLoop, type PriceRangeLoop } from './price-ranges';
import { backtestRunner } from './runner-name';
import { claimForStudio } from './studio-backtests';
import { tradeStationBrokerProvider, TradeStationSessions } from './tradestation';
import { startSimChecklistLoop } from './sim-checklist';

const env = loadWorkerEnv();
const reporter = createErrorReporter({
  dsn: env.SENTRY_DSN,
  service: 'worker',
  environment: env.SENTRY_ENVIRONMENT ?? env.RAILWAY_ENVIRONMENT_NAME ?? env.NODE_ENV,
  release: env.RAILWAY_GIT_COMMIT_SHA,
});
const logger = createLogger(env.LOG_LEVEL, { reporter });

// Report what would otherwise only crash the process, then crash as before
// so Railway restarts it (restartPolicyType ALWAYS).
const crash = (kind: string, reason: unknown) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  logger.fatal({ err, kind }, 'worker crashed');
  void reporter.flush().finally(() => process.exit(1));
};
process.on('uncaughtException', (error) => crash('uncaught exception', error));
process.on('unhandledRejection', (reason) => crash('unhandled rejection', reason));

let loop: BacktestLoop | undefined;
let marketComparison: MarketComparisonLoop | undefined;
let runtimes: RuntimeLoop | undefined;
let feedChecks: FeedCheckLoop | undefined;
let lookups: LookupLoop | undefined;
let charts: PriceChartLoop | undefined;
let screens: StockScreenLoop | undefined;
let watchQuotes: WatchQuoteLoop | undefined;
let trafficLog: TrafficLog | undefined;
let alpacaStreams: AlpacaStreams | undefined;
let appKeyReload: AppKeyHolder | undefined;
let marketLists: MarketListLoop | undefined;
let corporateActionsLoop: CorporateActionLoop | undefined;
let companies: CompanyReportLoop | undefined;
let news: NewsReportLoop | undefined;
let brokerChecks: BrokerCheckLoop | undefined;
let simChecklists: { stop: () => Promise<void> } | undefined;
let valuations: ValuationLoop | undefined;
let optionsLoop: OptionsLoop | undefined;
let liveChains: LiveChainLoop | undefined;
let eventsLoop: EventsLoop | undefined;
let shortInterest: ShortInterestLoop | undefined;
let sentiment: SentimentLoop | undefined;
let indexStrip: IndexLoop | undefined;
let membership: ReturnType<typeof startMembershipSync> | undefined;
let mlSnapshots: MlSnapshotLoop | undefined;
let companionInbox: CompanionInboxLoop | undefined;
let labHostWatch: LabHostWatchLoop | undefined;
let eventPaths: EventPathLoop | undefined;
let companionFetch: CompanionFetchLoop | undefined;
let patternSnapshots: PatternSnapshotLoop | undefined;
let priceRanges: PriceRangeLoop | undefined;
let billing: BillingLoop | undefined;
let heartbeat: HeartbeatLoop | undefined;
let fakeTicker: ReturnType<typeof setInterval> | undefined;
let closeDb: (() => Promise<void>) | undefined;
let closeResearchDb: (() => Promise<void>) | undefined;
let storage: StorageLoop | undefined;
const databaseUrl = env.DATABASE_WORKER_URL ?? env.DATABASE_APP_URL;
if (databaseUrl) {
  if (!env.DATABASE_WORKER_URL) {
    logger.warn('DATABASE_WORKER_URL is not set; stored provider credentials cannot be opened');
  }
  // Fails start-up if the KMS key cannot be read, rather than failing every provider call later.
  const credentialKey = await loadCredentialKey(env);
  if (credentialKey) {
    logger.info(
      {
        keyId: credentialKey.keyId,
        source: env.CREDENTIALS_KMS_KEY_ID ? 'aws-kms' : 'environment (development only)',
      },
      'credential key loaded',
    );
  }
  const handle = createDb(databaseUrl, { max: 6 });
  closeDb = handle.close;
  const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const now = env.PAPER_CLOCK_START ? shiftedClock(env.PAPER_CLOCK_START) : undefined;
  if (now) logger.warn({ start: env.PAPER_CLOCK_START }, 'paper runtimes use a shifted clock');
  const quotes = (clock: () => Date) => createDemoLiveFeed({ now: clock });
  const history = (clock: () => Date) => createDemoHistoryProvider({ now: clock });
  let alpacaOptions: AlpacaProviderOptions = {};
  if (env.ALPACA_FAKE) {
    const fake = new FakeAlpaca({ now: now ?? (() => new Date()) });
    alpacaOptions = {
      fetch: fake.fetch,
      fake: { tradingUrl: FAKE_ALPACA_TRADING_URL, dataUrl: FAKE_ALPACA_DATA_URL },
    };
    // The fake's simulated market works resting orders as time passes.
    fakeTicker = setInterval(() => void fake.tick().catch(() => undefined), 500);
    logger.warn('Alpaca calls go to a local fake');
  }
  // N660: live prices from Alpaca's stream for keys on a paid plan (not with the fake).
  if (env.ALPACA_STREAM === 'on' && !env.ALPACA_FAKE) {
    alpacaStreams = new AlpacaStreams({ logger });
    alpacaOptions = { ...alpacaOptions, streams: alpacaStreams };
  } else if (env.ALPACA_STREAM === 'off') {
    logger.warn('Alpaca stream switched off (ALPACA_STREAM=off): prices from REST only');
  }
  const customTransport = env.CUSTOM_REST_FAKE
    ? fakeCustomTransport({ now: now ?? (() => new Date()) })
    : undefined;
  if (customTransport) logger.warn('Custom REST feeds reach a local fake JSON API');
  const cboeFetch = env.CBOE_FAKE ? fakeCboeFetch(now ?? (() => new Date())) : undefined;
  const cboe = cboeProvider({
    fetch: cboeFetch,
    historyUrl: env.CBOE_HISTORY_URL,
    fredUrl: env.FRED_CSV_URL,
  });
  const providers: ProviderRegistry = {
    demo: demoProvider(quotes, history),
    alpaca: alpacaProvider(alpacaOptions),
    custom_rest: customRestProvider({ transport: customTransport }),
    cboe,
  };
  if (env.CBOE_FAKE) logger.warn('CBOE index history comes from a local fake');
  // N647: Alpaca's own order statuses, logged when they change.
  const brokers = {
    alpaca: alpacaBrokerProvider({ ...alpacaOptions, onOrderSeen: orderStatusLog(logger) }),
    // N957 (ADR 0240): SIM sign-in and account discovery; orders come with the SIM step.
    // N959 (ADR 0242): SIM orders; send records on the worker's own connection.
    tradestation: tradeStationBrokerProvider({ db: handle.db }),
  };
  const signIns = new TradeStationSessions({
    db: handle.db,
    privateKey: credentialKey,
    publicKeyPem: credentialPublicKeyPem(credentialKey, env.CREDENTIALS_PRIVATE_KEY),
  });
  let secOptions: SecProviderOptions = {};
  if (env.SEC_FAKE) {
    const fake = new FakeSec({ now: now ?? (() => new Date()) });
    secOptions = {
      fetch: fake.fetch,
      fake: { wwwUrl: FAKE_SEC_WWW_URL, dataUrl: FAKE_SEC_DATA_URL },
    };
    logger.warn('SEC EDGAR calls go to a local fake');
  }
  const fundamentals: FundamentalsRegistry = { sec: secProvider(secOptions) };
  const db = handle.db;
  // The Research Store (ADR 0115): its own database when configured. Only
  // research jobs use it; the paper runtime and order flow never do (A1).
  const researchHandle = env.RESEARCH_DATABASE_WORKER_URL
    ? createDb(env.RESEARCH_DATABASE_WORKER_URL, { max: 4 })
    : undefined;
  closeResearchDb = researchHandle?.close;
  const research = researchStore(db, researchHandle?.db);
  logger.info({ separate: research.separate }, 'research store');
  const companyFilings = fundamentalsLoader({
    db,
    fundamentals,
    privateKey: credentialKey,
    logger,
  });
  // Options history for options back tests (ADR 0123), set once the options data key is known.
  let optionsHistory: OptionsHistory | undefined;
  // The admin's Alpaca key, also used for the Track B study's SIP pages (N559).
  let sipClient: AlpacaClient | undefined;
  /** The same key, with bars by ticker: for former members the app has no listing for (N749). */
  let labClient: AlpacaClient | undefined;
  const slots = backtestSlots({
    requested: env.BACKTEST_CONCURRENCY,
    heapLimitBytes: getHeapStatistics().heap_size_limit,
    profile: process.env.DEPLOY_PROFILE,
  });
  logger.info(
    {
      requested: env.BACKTEST_CONCURRENCY,
      slots: slots.slots,
      reason: slots.reason,
      heapLimitMb: Math.round(getHeapStatistics().heap_size_limit / 1024 ** 2),
    },
    'back-test slots',
  );
  // N812: the name and commit each back test records as "ran on".
  const runner = backtestRunner(env);
  if (runner.named) logger.info({ ranOn: runner.name, commit: runner.commit }, 'back-test runner');
  else
    logger.warn(
      { ranOn: runner.name, commit: runner.commit },
      'RUNNER_NAME is not set: back tests record a fallback name',
    );
  loop = startBacktestLoops({
    slots: slots.slots,
    runner: { name: runner.name, commit: runner.commit },
    // N774: each run's heartbeat thread opens its own connection with this address.
    databaseUrl,
    optionsHistory: () => optionsHistory,
    db,
    research,
    provider: (userId, run) =>
      createMemberHistory({
        db,
        userId,
        now: () => new Date(),
        providers,
        privateKey: credentialKey,
        patient: true,
        background: run.background,
        // N663: at-the-open fills use the official opening auction price.
        openingAuctions: true,
      }),
    resolveUniverse: (userId, group, range) =>
      resolveBuiltinUniverse({
        db,
        userId,
        group,
        ...(range ? { range: { from: range.from, to: range.to } } : {}),
        ...(range?.historicalOnly ? { historicalOnly: true } : {}),
        providers,
        privateKey: credentialKey,
        now: () => new Date(),
      }),
    fundamentals: companyFilings,
    workerId,
    logger,
    pollMs: env.BACKTEST_POLL_MS,
  });
  logger.info({ workerId }, 'back-test queue started');
  // N883: each completed run against SPY, for runs of either runner.
  marketComparison = startMarketComparisonLoop({
    db,
    research,
    provider: (userId) =>
      createMemberHistory({
        db,
        userId,
        now: () => new Date(),
        providers,
        privateKey: credentialKey,
        patient: true,
        background: true,
        // The run's own opens (N663): a benchmark's window starts at the same auction.
        openingAuctions: true,
      }),
    logger,
  });
  runtimes = startRuntimeLoop({
    ...(now ? { now } : {}),
    db: handle.db,
    workerId,
    history,
    quotes,
    providers,
    brokers,
    privateKey: credentialKey,
    signIns,
    fundamentals: companyFilings,
    // Bars, group members and side data stay loaded between passes (ADR 0087).
    caches: createRuntimeCaches(
      (userId, group) =>
        resolveBuiltinUniverse({
          db: handle.db,
          userId,
          group,
          providers,
          privateKey: credentialKey,
          now: () => new Date(),
        }),
      logger,
    ),
    logger,
    pollMs: env.RUNTIME_POLL_MS,
    passEveryMs: env.RUNTIME_PASS_EVERY_MS,
    // One broker-account sync shared by the strategies on an account (N282).
    accountSync: new AccountSyncGate(env.RUNTIME_PASS_EVERY_MS),
    // Options trading (ADR 0123): nothing options-related runs unless the switch is on.
    ...(optionsTradingEnabled() ? { optionsLifecycle: createOptionsLifecycle({ logger }) } : {}),
  });
  logger.info(
    { optionsTrading: optionsTradingEnabled() },
    optionsTradingEnabled() ? 'options trading is ON (paper only)' : 'options trading is off',
  );
  logger.info({ workerId }, 'paper strategy runtimes started');
  feedChecks = startFeedCheckLoop({
    ...(now ? { now } : {}),
    db: handle.db,
    providers,
    fundamentals,
    options: {
      cboe_options: optionsFeedProvider(),
      // Calendar feeds report the worker's nightly fetch (ADR 0058).
      fmp: earningsFeedProvider('fmp'),
      finnhub: earningsFeedProvider('finnhub'),
    },
    privateKey: credentialKey,
    logger,
    customTransport,
    pollMs: env.FEED_CHECK_POLL_MS,
  });
  // The undefined-risk brief's one broker test (P0b, N561): off unless both are set.
  if (env.UNCOVERED_PROBE_ACCOUNT && env.UNCOVERED_PROBE_DATE) {
    const probeState = { done: false };
    const probeOptions = {
      db,
      brokers,
      privateKey: credentialKey,
      logger,
      accountId: env.UNCOVERED_PROBE_ACCOUNT,
      date: env.UNCOVERED_PROBE_DATE,
    };
    logger.info(
      { accountId: env.UNCOVERED_PROBE_ACCOUNT, date: env.UNCOVERED_PROBE_DATE },
      'uncovered probe armed',
    );
    let probing = false;
    const probeTimer = setInterval(() => {
      if (probing || probeState.done) return;
      probing = true;
      void runUncoveredProbe(probeOptions, probeState)
        .catch(() => undefined)
        .finally(() => {
          probing = false;
          if (probeState.done) clearInterval(probeTimer);
        });
    }, 30_000);
    probeTimer.unref();
  }
  brokerChecks = startBrokerCheckLoop({
    ...(now ? { now } : {}),
    db,
    brokers,
    privateKey: credentialKey,
    logger,
    signIns,
    pollMs: env.FEED_CHECK_POLL_MS,
  });
  // N965 (ADR 0246): the SIM test checklist, when an owner asks for it on a TradeStation SIM platform.
  simChecklists = startSimChecklistLoop({ db, privateKey: credentialKey, signIns, logger });
  valuations = startValuationLoop({
    ...(now ? { now } : {}),
    db,
    providers,
    brokers,
    privateKey: credentialKey,
    signIns,
    logger,
    pollMs: env.FEED_CHECK_POLL_MS,
    everySeconds: env.VALUATION_EVERY_SEC,
  });
  billing = startBillingLoop({
    db,
    provider: env.STRIPE_SECRET_KEY
      ? new StripeBilling({ secretKey: env.STRIPE_SECRET_KEY })
      : undefined,
    fakePrices: env.BILLING_FAKE,
    logger,
    pollMs: 60_000,
  });
  heartbeat = startHeartbeatLoop({ db, instance: workerId, logger, everyMs: env.HEARTBEAT_MS });
  // N911: a new commit on Railway is an install, for Patterns › Setup's recent changes.
  const railwayCommit = process.env.RAILWAY_GIT_COMMIT_SHA?.trim();
  if (railwayCommit)
    void db
      .transaction((tx) => recordInstall(tx, 'railway', railwayCommit.slice(0, 64), new Date()))
      .catch((err: unknown) => logger.warn({ err }, 'install not noted for Setup'));
  lookups = startInstrumentLookupLoop({
    db,
    providers,
    privateKey: credentialKey,
    logger,
    pollMs: env.FEED_CHECK_POLL_MS,
  });
  charts = startPriceChartLoop({
    db,
    providers,
    privateKey: credentialKey,
    logger,
    pollMs: env.BACKTEST_POLL_MS,
  });
  // Watch list prices (N292, ADR 0101), only while someone has their list open.
  // What the worker asks Alpaca for, once a minute.
  // N826: a key Alpaca refuses is told to the admin in the app, not only logged.
  const keyWatch = databaseUrl
    ? startAlpacaKeyWatch({
        core: db,
        logger,
        appKey: () => appKeyReload?.current().keyId.slice(-4),
      })
    : undefined;
  trafficLog = startTrafficLog({
    logger,
    streams: alpacaStreams,
    onKeys: keyWatch ? (keys) => keyWatch.minute(keys) : undefined,
  });
  watchQuotes = startWatchQuoteLoop({
    db,
    providers,
    privateKey: credentialKey,
    logger,
    pollMs: 1000,
  });
  screens = startStockScreenLoop({
    db,
    providers,
    fundamentals,
    filings: companyFilings,
    privateKey: credentialKey,
    logger,
    pollMs: env.BACKTEST_POLL_MS,
  });
  {
    // Options data (ADR 0047) is recorded once for every tenant, so the closes and
    // the history rebuild go through one key: the worker's own, or else a platform
    // admin's Alpaca paper feed (ADR 0050).
    const resolved = env.ALPACA_FAKE
      ? undefined
      : await resolveOptionsAlpacaKey({
          db,
          env: { keyId: env.OPTIONS_ALPACA_KEY_ID, secretKey: env.OPTIONS_ALPACA_SECRET_KEY },
          privateKey: credentialKey,
          logger,
        });
    // N826: the stored key is looked up again every minute, so a key replaced in the app is
    // used from the next request on, without a restart.
    if (resolved)
      appKeyReload = startAppKeyReload({
        initial: resolved,
        resolve: () =>
          resolveOptionsAlpacaKey({
            db,
            env: { keyId: env.OPTIONS_ALPACA_KEY_ID, secretKey: env.OPTIONS_ALPACA_SECRET_KEY },
            privateKey: credentialKey,
            logger,
          }),
        logger,
      });
    const reload = appKeyReload;
    const appKey = env.ALPACA_FAKE
      ? new FakeAlpaca({ now: () => new Date() }).credentials
      : reload
        ? () => reload.current()
        : undefined;
    if (resolved?.source === 'admin_feed')
      logger.info("options data uses the platform admin's Alpaca paper feed key");
    const alpacaClient = (byTicker: boolean) =>
      appKey &&
      new AlpacaClient({
        credentials: appKey,
        fetch: alpacaOptions.fetch,
        // The recording yields to strategies and screens on a shared key (ADR 0052);
        // the local fake has no limit to share.
        background: !alpacaOptions.fake,
        ...(alpacaOptions.fake
          ? {
              tradingUrl: alpacaOptions.fake.tradingUrl,
              dataUrl: alpacaOptions.fake.dataUrl,
              allowLocal: true,
            }
          : {}),
        byTicker,
      });
    const client = alpacaClient(false);
    sipClient = client;
    labClient = alpacaClient(true);
    // N665: Alpaca's most-active and movers lists, read with the app's key (not with the fake).
    if (appKey && !env.ALPACA_FAKE && env.MARKET_LISTS === 'on') {
      marketLists = startMarketListLoop({ db, credentials: appKey, logger });
      logger.info('market lists job started');
    }
    // N662: corporate actions on held symbols, once a New York day, with the app's key.
    if (appKey && !env.ALPACA_FAKE && env.CORPORATE_ACTIONS === 'on') {
      corporateActionsLoop = startCorporateActionLoop({ db, credentials: appKey, logger });
      logger.info('corporate actions job started');
    }
    if (client && optionsTradingEnabled())
      optionsHistory = {
        contracts: (q) => fetchOptionContracts(client, q),
        bars: (symbols, from, to) => fetchOptionBars(client, symbols, from, to),
        // N664: options back tests fill at the first 30 minutes' OPRA trade VWAP.
        openingVwap: (symbols, from, to) =>
          fetchOptionOpeningVwap(client, symbols, from, to, (d) => regularSession(d)?.open),
      };
    if (!appKey) {
      logger.warn(
        'No Alpaca key for options data (OPTIONS_ALPACA_KEY_ID unset and no admin Alpaca feed): option chains are stored, but signals wait for an Alpaca close and the history rebuild waits',
      );
    }
    const history = client ? createAlpacaHistory(client, { patient: true }) : undefined;
    // ADR 0134: Alpaca's indicative chains unless the tests' CBOE fake or the
    // local Alpaca fake is in use, or there is no key to ask with.
    const useAlpaca =
      env.OPTIONS_CHAIN_SOURCE === 'alpaca' &&
      client !== undefined &&
      !env.CBOE_OPTIONS_FAKE &&
      !env.ALPACA_FAKE;
    const chains = useAlpaca
      ? alpacaChainSource(client)
      : cboeOptionsSource({
          fetch: env.CBOE_OPTIONS_FAKE ? fakeCboeOptionsFetch(() => new Date()) : undefined,
          baseUrl: env.CBOE_OPTIONS_URL,
        });
    logger.info(
      { source: chains.source, feed: chains.feed },
      'option chains come from this source',
    );
    const inputs = marketInputs({
      history,
      fredUrl: env.FRED_CSV_URL,
      fixedRate: env.CBOE_OPTIONS_FAKE ? 0.04 : undefined,
      // The same DTB3 fetch fills rates_daily for back tests (ADR 0058).
      onRates: async (days) => {
        await saveRates(db, days, EVENT_HISTORY_FROM);
      },
    });
    // Research › Options asks for live chains whether or not the daily recording runs (ADR 0048).
    liveChains = startLiveChainLoop({
      db,
      chains,
      inputs,
      // N564 (brief v0.2 D4): Alpaca's chain has no underlying price, so ask for the stock's trade.
      spot: useAlpaca ? alpacaUnderlyingSpot(client) : undefined,
      logger,
    });
    if (env.OPTIONS_RECORDING === 'on') {
      optionsLoop = startOptionsLoop({
        db,
        // ADR 0134: on Alpaca's chains, the seed list plus every S&P 500 member.
        seedSymbols: useAlpaca
          ? [...new Set([...OPTION_SEED_SYMBOLS, ...stockGroupSymbols('sp500')])]
          : OPTION_SEED_SYMBOLS,
        research: research.db,
        logger,
        historyDays: env.OPTIONS_HISTORY_DAYS,
        chains,
        inputs,
        stockVolumes: client ? alpacaStockVolumes(client) : undefined,
        rebuild: client
          ? {
              contracts: (q) => fetchOptionContracts(client, q),
              bars: (symbols, from, to) => fetchOptionBars(client, symbols, from, to),
            }
          : undefined,
        lookup: client
          ? async (symbol) => {
              const found = await lookupAlpacaAsset(client, symbol);
              return (
                found && {
                  assetClass: found.assetClass,
                  symbol: found.symbol,
                  venue: found.venue,
                  displayName: found.displayName,
                  providerId: found.providerId,
                  shortable: found.shortable,
                }
              );
            }
          : undefined,
      });
      logger.info('options recording started');
    }
    if (env.CBOE_OPTIONS_FAKE) logger.warn('CBOE options files come from a local fake');
    if (env.EVENTS_RECORDING === 'on') {
      // Earnings, deals and rates (ADR 0058): one global recording, like options data.
      const warn = { warn: (obj: object, msg: string) => logger.warn(obj, msg) };
      const fake = env.EVENTS_FAKE ? new FakeEdgarEvents({ now: () => new Date() }) : undefined;
      const contact =
        env.SEC_CONTACT_EMAIL ??
        (fake
          ? 'events-fake@example.test'
          : await adminCredentialField({
              db,
              provider: 'sec',
              field: 'contactEmail',
              privateKey: credentialKey,
              logger: warn,
            }));
      let secClient: SecClient | undefined;
      try {
        secClient = contact
          ? new SecClient({
              credentials: { contactEmail: contact },
              ...(fake
                ? {
                    fetch: fake.fetch,
                    wwwUrl: FAKE_EVENTS_WWW_URL,
                    dataUrl: FAKE_EVENTS_DATA_URL,
                    eftsUrl: FAKE_EVENTS_EFTS_URL,
                    allowLocal: true,
                  }
                : {}),
            })
          : undefined;
      } catch {
        logger.warn('the SEC contact for event data is not an email address');
      }
      if (!secClient)
        logger.warn(
          'No SEC contact for earnings and deals (SEC_CONTACT_EMAIL unset and no admin SEC EDGAR feed): the EDGAR scans wait',
        );
      const keyFor = async (provider: 'fmp' | 'finnhub') =>
        (provider === 'fmp' ? env.FMP_API_KEY : env.FINNHUB_API_KEY) ??
        (await adminCredentialField({
          db,
          provider,
          field: 'apiKey',
          privateKey: credentialKey,
          logger: warn,
        }));
      const calendar = async (): Promise<CalendarSource[]> => {
        if (env.EARNINGS_CALENDAR_PROVIDER === 'none' || fake) return [];
        const order: ('fmp' | 'finnhub')[] =
          env.EARNINGS_CALENDAR_PROVIDER === 'finnhub' ? ['finnhub', 'fmp'] : ['fmp', 'finnhub'];
        const out: CalendarSource[] = [];
        for (const p of order) {
          const apiKey = await keyFor(p);
          if (apiKey) out.push(p === 'fmp' ? fmpCalendar({ apiKey }) : finnhubCalendar({ apiKey }));
        }
        if (out.length === 0)
          logger.info(
            'earnings calendar: EDGAR-only mode (no FMP or Finnhub key, or switched off)',
          );
        return out;
      };
      let tickerCache:
        { at: number; value: Promise<Awaited<ReturnType<typeof fetchTickers>>> } | undefined;
      eventsLoop = startEventsLoop({
        db,
        client: secClient,
        tickers: (c) => {
          if (!tickerCache || Date.now() - tickerCache.at > 12 * 3600_000) {
            const value = fetchTickers(c);
            tickerCache = { at: Date.now(), value };
            value.catch(() => (tickerCache = undefined));
          }
          return tickerCache.value;
        },
        calendar,
        // The deal targets' closes come from the same daily bars back tests read (N151).
        dealBars: history
          ? (symbol, from, to) =>
              inputs.dailyBars({ id: symbol, symbol, assetClass: 'stock' }, from, to, 'none')
          : undefined,
        refreshRates: (today) => inputs.riskFreeRate(today),
        // The regime series come from the same FRED route as DTB3 (N322).
        refreshRateSeries: env.CBOE_OPTIONS_FAKE
          ? undefined
          : rateSeriesRefresher({ db, fredUrl: env.FRED_CSV_URL, logger }).refresh,
        logger,
      });
      logger.info('event data recording started');
    }
  }
  // Storage upkeep (ADR 0115): retention trims, the research sweep, and the
  // 80% alert on each database's own volume (A3).
  storage = startStorageLoop({
    core: db,
    research,
    volumes: [
      ...(env.CORE_VOLUME_MB > 0
        ? [{ name: 'Core' as const, db, volumeMb: env.CORE_VOLUME_MB }]
        : []),
      ...(research.separate && env.RESEARCH_VOLUME_MB > 0
        ? [{ name: 'Research' as const, db: research.db, volumeMb: env.RESEARCH_VOLUME_MB }]
        : []),
    ],
    logger,
  });
  // The Local Companion's pushes (ADR 0117): nothing to do until one is paired.
  companionInbox = startCompanionInboxLoop({ core: db, research: research.db, logger });
  // Tells the admin when the ML host goes silent before a scheduled outlook run (N810).
  labHostWatch = startLabHostWatchLoop({ core: db, logger, ...(now ? { now } : {}) });
  // Each pattern occurrence's event-study path (N499), so pattern pages stop reading the factor store.
  eventPaths = startEventPathLoop({ research: research.db, logger });
  // Research jobs read bars patiently, on the feed's background budget.
  const researchHistory = (userId: string) =>
    createMemberHistory({
      db,
      userId,
      now: () => new Date(),
      providers,
      privateKey: credentialKey,
      patient: true,
      background: true,
    });
  // A model universe's members today, through the sharing admin's feeds.
  const mlMembers = async (universe: string) =>
    (
      await resolveBuiltinUniverse({
        db,
        userId: (await db.transaction((tx) => sharedFeedOwner(tx))) ?? '',
        group: universe as BuiltinUniverse,
        providers,
        privateKey: credentialKey,
        now: () => new Date(),
      })
    ).ids;
  // The factor store's members (ADR 0091): the snapshot groups' members today, everyone who was
  // an S&P 500 member since the store's first day (N324), and the options universe.
  const patternGroups = env.PATTERN_SNAPSHOT_GROUPS.split(',')
    .map((g) => g.trim())
    .filter((g): g is BuiltinUniverse => isStockGroupId(g));
  const patternMembers = async (userId: string) => {
    const ids = new Set<string>();
    for (const group of patternGroups)
      for (const id of (
        await resolveBuiltinUniverse({
          db,
          userId,
          group,
          providers,
          privateKey: credentialKey,
          now: () => new Date(),
        })
      ).ids)
        ids.add(id);
    // The list from before N880, like the rest of Pattern Lab until the owner adopts the new one.
    if (patternGroups.includes('sp500'))
      for (const p of await db.transaction((tx) => companionMembership(tx, 'held')))
        if (
          p.groupId === 'sp500' &&
          p.instrumentId &&
          (p.toDate === null || p.toDate > env.PATTERN_SNAPSHOT_FROM)
        )
          ids.add(p.instrumentId);
    for (const u of await listOptionUniverse(db)) ids.add(u.underlyingId);
    return [...ids];
  };
  const patternSessionMembers = async () =>
    (await listOptionUniverse(db)).map((u) => u.underlyingId);
  // The Local Companion's data requests (ADR 0118, 0119): nothing to do until one asks.
  companionFetch = startCompanionFetchLoop({
    db,
    research: research.db,
    // With the hand-kept corrections, as the market store has them (N953).
    history: researchHistory,
    fundamentals: companyFilings,
    members: mlMembers,
    releaseStalledScans: env.RESEARCH_MODE === 'companion',
    sip: sipClient
      ? (
          (c) => (req) =>
            fetchSipPage(c, req)
        )(sipClient)
      : undefined,
    labSymbolBars: labClient
      ? (
          (c) => (req) =>
            fetchLabSymbolBars(c, req)
        )(labClient)
      : undefined,
    // The owner's one-off check of what the Alpaca plan covers (outlook-model 4): GETs only.
    alpacaProbe: sipClient
      ? (
          (c) => (check?: 'first' | 'second') =>
            runAlpacaProbe(c, new Date(), check)
        )(sipClient)
      : undefined,
    isAdmin: (userId) => isOptionsKeyAdmin(db, userId),
    // N817: the Mac Studio's back tests, packaged from Core as the back-test loop does.
    studioBacktests: (connectionId, request) =>
      claimForStudio(
        {
          db,
          logger,
          resolveUniverse: (userId, group, range) =>
            resolveBuiltinUniverse({
              db,
              userId,
              group,
              ...(range ? { range: { from: range.from, to: range.to } } : {}),
              ...(range?.historicalOnly ? { historicalOnly: true } : {}),
              providers,
              privateKey: credentialKey,
              now: () => new Date(),
            }),
          fundamentals: companyFilings,
        },
        connectionId,
        request,
      ),
    // The Studio's store copies the index histories Railway's back tests read (N834).
    indexHistory: (providerId) => cboe.fullHistory(providerId, now?.() ?? new Date()),
    patternMembers: async () => {
      const owner = (await db.transaction((tx) => sharedFeedOwner(tx))) ?? '';
      return {
        members: await patternMembers(owner),
        sessionMembers: await patternSessionMembers(),
        from: env.PATTERN_SNAPSHOT_FROM,
      };
    },
    logger,
  });
  const companionResearch = env.RESEARCH_MODE === 'companion';
  if (companionResearch)
    logger.info(
      'research runs on the Local Companion (RESEARCH_MODE=companion): ML and pattern snapshot jobs off',
    );
  if (env.ML_SNAPSHOTS === 'on' && !companionResearch) {
    // ML feature snapshots and labels (ADR 0086), through the sharing admin's feeds.
    mlSnapshots = startMlSnapshotLoop({
      db,
      research: research.db,
      history: researchHistory,
      fundamentals: companyFilings,
      members: mlMembers,
      logger,
      pollMs: env.ML_SNAPSHOT_POLL_MS,
    });
    logger.info('ml snapshot job started');
  }
  if (patternSnapshotsOn(env) && !companionResearch) {
    // Pattern discovery's factor store (ADR 0091), through the sharing admin's feeds.
    patternSnapshots = startPatternSnapshotLoop({
      db,
      research: research.db,
      history: researchHistory,
      fundamentals: companyFilings,
      members: patternMembers,
      sessionMembers: patternSessionMembers,
      from: env.PATTERN_SNAPSHOT_FROM,
      logger,
      pollMs: env.PATTERN_SNAPSHOT_POLL_MS,
    });
    logger.info({ groups: patternGroups }, 'pattern snapshot job started');
  }
  // Point-in-time S&P 500 membership (data inputs part 2, item C, N324): the imported file,
  // stored and resolved through the sharing admin's feeds; back tests read members as of each day.
  if (env.GROUP_MEMBERSHIP_SYNC === 'on') {
    membership = startMembershipSync({
      db,
      research: research.db,
      // With research on the Local Companion the factor store lives there (N499).
      factorStore: !companionResearch,
      logger,
      now: () => new Date(),
      barsFrom: env.PATTERN_SNAPSHOT_FROM,
      resolve: async (symbols) => {
        const owner = await db.transaction((tx) => sharedFeedOwner(tx));
        if (!owner) return db.transaction((tx) => instrumentsBySymbol(tx, [...symbols]));
        return resolveStockSymbols(
          {
            db,
            userId: owner,
            providers,
            privateKey: credentialKey,
            now: () => new Date(),
            // Delisted former members too (N770), so back tests read their old bars.
            former: true,
          },
          symbols,
        );
      },
    });
  }
  // FINRA short interest (data inputs part 2, item B, N323): optional credential, like the
  // earnings calendar; without it the job logs "not configured" once and never starts.
  const shortFake = env.SHORT_INTEREST_FAKE ? new FakeFinra() : undefined;
  const shortMode = shortInterestMode(env);
  if (shortMode === 'off') {
    logger.info('short interest: switched off (SHORT_INTEREST_ENABLED=off)');
  } else if (shortMode === 'not_configured') {
    logger.info(
      'short interest: not configured (FINRA_CLIENT_ID and FINRA_CLIENT_SECRET unset); the job does nothing',
    );
  } else {
    shortInterest = startShortInterestLoop({
      db,
      client: finraClient(
        shortFake
          ? {
              clientId: FAKE_FINRA_ID,
              clientSecret: FAKE_FINRA_SECRET,
              apiUrl: FAKE_FINRA_API_URL,
              tokenUrl: FAKE_FINRA_TOKEN_URL,
              fetch: shortFake.fetch,
            }
          : {
              clientId: (env.FINRA_CLIENT_ID ?? '').trim(),
              clientSecret: (env.FINRA_CLIENT_SECRET ?? '').trim(),
              apiUrl: env.FINRA_API_URL,
              tokenUrl: env.FINRA_TOKEN_URL,
            },
      ),
      logger,
      // The coverage report's universe: the pattern snapshot groups' members (B4).
      members: async () => {
        const map = await db.transaction((tx) => shortInterestSymbols(tx));
        const ids = new Set<string>();
        for (const g of env.PATTERN_SNAPSHOT_GROUPS.split(',').map((x) => x.trim()))
          if (isStockGroupId(g))
            for (const symbol of stockGroupSymbols(g)) {
              const id = resolveFinraSymbol(map, symbol);
              if (id) ids.add(id);
            }
        return [...ids];
      },
    });
    logger.info('short interest job started');
  }
  // CNN's Fear & Greed Index (N498, ADR 0140): read again with browser-style headers by
  // the owner's permission of 2026-12-28 (N936, ADR 0218); FNG_POLL=off stops it.
  if (env.FNG_FAKE) {
    sentiment = startSentimentLoop({
      db,
      client: cnnClient({ url: FAKE_CNN_URL, fetch: new FakeCnn().fetch }),
      logger,
    });
    logger.info('fear & greed job started on the stand-in');
  } else if (env.FNG_POLL === 'on') {
    sentiment = startSentimentLoop({
      db,
      client: cnnClient({
        url: CNN_FNG_URL,
        fetch: (url, init) => fetch(url, init),
        headers: CNN_BROWSER_HEADERS,
      }),
      logger,
    });
    logger.info('fear & greed job started');
  } else {
    logger.info('fear & greed: FNG_POLL=off; stored days stay');
  }
  // The indices strip (ADR 0146): daily figures for SPX, NDX and the VIX, shared by
  // everyone. Live SPX/NDX estimates from SPY/QQQ on the app's key (N687);
  // INDEX_ESTIMATES=off, the fake or no key sends none.
  const estimates = env.INDEX_ESTIMATES === 'on' && !env.ALPACA_FAKE && !!sipClient;
  indexStrip = startIndexLoop({
    db,
    cboe,
    etfs: estimates && sipClient ? alpacaEtfPrices(sipClient) : undefined,
    logger,
  });
  logger.info({ estimates }, 'index strip job started');
  if (env.PRICE_RANGES === 'on') {
    // 52-week lows and highs (N290, ADR 0099), through the sharing admin's feeds.
    let groupsResolvedOn = '';
    priceRanges = startPriceRangeLoop({
      db,
      history: (userId) =>
        createMemberHistory({
          db,
          userId,
          now: () => new Date(),
          providers,
          privateKey: credentialKey,
          patient: true,
          background: true,
        }),
      members: async (userId) => {
        // Once a day, make sure every built-in group's members are registered.
        const today = nyDate(new Date());
        if (groupsResolvedOn !== today) {
          // Sector groups are S&P 500 members, already covered.
          for (const group of AVAILABLE_STOCK_GROUPS.filter((g) => g.kind !== 'sector'))
            await resolveBuiltinUniverse({
              db,
              userId,
              group: group.id as BuiltinUniverse,
              providers,
              privateKey: credentialKey,
              now: () => new Date(),
            });
          groupsResolvedOn = today;
        }
        return db.transaction((tx) => priceRangeMembers(tx));
      },
      logger,
      pollMs: env.PRICE_RANGE_POLL_MS,
    });
    logger.info('52-week range job started');
  }
  companies = startCompanyReportLoop({
    db,
    fundamentals,
    privateKey: credentialKey,
    logger,
    pollMs: env.BACKTEST_POLL_MS,
  });
  // News for the ticker pop-up (N659, ADR 0180).
  news = startNewsReportLoop({
    db,
    providers,
    privateKey: credentialKey,
    logger,
    pollMs: env.FEED_CHECK_POLL_MS,
  });
} else {
  logger.warn('No database URL is set; the worker runs no jobs');
}

const server = createHealthServer(loop ? 'backtests+runtimes' : 'none');
server.listen(env.WORKER_HEALTH_PORT, () => {
  logger.info({ port: env.WORKER_HEALTH_PORT }, 'worker health endpoint listening');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    logger.info({ signal }, 'worker shutting down');
    // Log the last part-minute of Alpaca traffic before the process goes.
    trafficLog?.flush();
    trafficLog?.stop();
    alpacaStreams?.stop();
    appKeyReload?.stop();
    // Finish the current run (or give up its lease to lapse), then exit.
    void (async () => {
      await Promise.all([
        loop?.stop(),
        marketComparison?.stop(),
        runtimes?.stop(),
        feedChecks?.stop(),
        lookups?.stop(),
        charts?.stop(),
        screens?.stop(),
        watchQuotes?.stop(),
        companies?.stop(),
        news?.stop(),
        brokerChecks?.stop(),
        simChecklists?.stop(),
        valuations?.stop(),
        optionsLoop?.stop(),
        liveChains?.stop(),
        eventsLoop?.stop(),
        shortInterest?.stop(),
        sentiment?.stop(),
        indexStrip?.stop(),
        marketLists?.stop(),
        corporateActionsLoop?.stop(),
        membership?.stop(),
        mlSnapshots?.stop(),
        companionInbox?.stop(),
        labHostWatch?.stop(),
        eventPaths?.stop(),
        companionFetch?.stop(),
        patternSnapshots?.stop(),
        priceRanges?.stop(),
        billing?.stop(),
        heartbeat?.stop(),
        storage?.stop(),
      ]);
      clearInterval(fakeTicker);
      await Promise.all([closeDb?.(), closeResearchDb?.(), reporter.flush()]);
      server.close(() => process.exit(0));
    })();
  });
}
