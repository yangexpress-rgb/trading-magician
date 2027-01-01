import type { SetupSchedule } from './schedule';

/**
 * The one registry of Patterns › Setup (N909, spec patterns_setup_tab_spec_v1 §2): every scheduled
 * job, every data set and every switch the system runs with, declared once. Whatever starts jobs on
 * the Mac Studio (the companion's job loop, its outlook clock, launchd) and on Railway (the worker's
 * loops, Railway's crons) is checked against this list in a test, so a job cannot exist without a
 * row. The page shows what the hosts report against these rows; nothing on it is typed by hand
 * except the plain names and lines here.
 */

export type SetupMachine = 'studio' | 'railway';

export const SETUP_JOB_GROUPS = [
  { id: 'market_data', label: 'Market data' },
  { id: 'index_outlook', label: 'Index outlook' },
  { id: 'pattern_lab', label: 'Pattern Lab' },
  { id: 'backtests', label: 'Back tests' },
  { id: 'checks', label: 'Checks and alerts' },
  { id: 'app', label: 'Trading and app upkeep' },
] as const;
export type SetupJobGroup = (typeof SETUP_JOB_GROUPS)[number]['id'];

/**
 * What starts the job, so the registry test can find it in code:
 * - `companion`: a job in the companion's job loop (companionJobs, or the back test loop), by name;
 * - `step`: a step the companion times inside one of its jobs (setup-report.ts), by name;
 * - `clock`: a task of the index outlook's clock on the Studio;
 * - `launchd`: a launchd job on the Studio, by label;
 * - `cron`: a Railway service run by Railway's cron (deploy/railway/<service>.json);
 * - `worker`: a loop Railway's worker starts in main.ts, by its start function;
 * - `alert`: an alert rule a loop evaluates (alert-rules.ts), by key.
 */
export type SetupJobSource =
  | { kind: 'companion'; job: string }
  | { kind: 'step'; step: string }
  | {
      kind: 'clock';
      task: 'preopen' | 'preclose' | 'close' | 'outcome' | 'files' | 'backup' | 'awake';
    }
  | { kind: 'launchd'; label: string }
  | { kind: 'cron'; service: string }
  | { kind: 'worker'; start: string }
  | { kind: 'alert'; rule: string };

export interface SetupJob {
  /** Stable id, shown only in a tooltip. */
  id: string;
  name: string;
  /** One plain line on what it does. */
  what: string;
  machine: SetupMachine;
  group: SetupJobGroup;
  schedule: SetupSchedule;
  source: SetupJobSource;
  /** Switched off on purpose in code, with the plain reason: the row shows Off. */
  off?: string;
}

const studio = (
  id: string,
  group: SetupJobGroup,
  name: string,
  what: string,
  schedule: SetupSchedule,
  source: SetupJobSource,
): SetupJob => ({ id, name, what, machine: 'studio', group, schedule, source });

const railway = (
  id: string,
  group: SetupJobGroup,
  name: string,
  what: string,
  schedule: SetupSchedule,
  source: SetupJobSource,
): SetupJob => ({ id, name, what, machine: 'railway', group, schedule, source });

/** Every scheduled job. Order is the page's order inside each group. */
export const SETUP_JOBS: readonly SetupJob[] = [
  // Market data
  studio(
    'store.nightly',
    'market_data',
    'Nightly market-data update',
    "Fetches the last session's stock prices, splits and dividends into the Studio's market store and makes a new store version.",
    { kind: 'nightly' },
    { kind: 'launchd', label: 'com.tradingmagician.market-store' },
  ),
  studio(
    'store.price-check',
    'market_data',
    'Price check against Alpaca',
    "Compares a sample of the store's adjusted daily and 5-minute prices with Alpaca's, each night.",
    { kind: 'with', job: 'store.nightly', when: 'Every night, after the update' },
    { kind: 'launchd', label: 'com.tradingmagician.market-store' },
  ),
  studio(
    'store.night-options',
    'market_data',
    'Nightly options update',
    "Fetches the last session's option contracts and prices and copies Railway's recorded option chains, after the stock prices.",
    { kind: 'with', job: 'store.nightly', when: 'Every night, once the stock prices are in' },
    { kind: 'launchd', label: 'com.tradingmagician.market-store' },
  ),
  studio(
    'studio.reference',
    'market_data',
    'Instruments and index members',
    "Brings the app's instrument list and index member lists to the Studio.",
    { kind: 'every', minutes: 1440 },
    { kind: 'companion', job: 'reference' },
  ),
  railway(
    'railway.membership',
    'market_data',
    'Index member lists',
    'Keeps the S&P 500, Nasdaq-100 and other built-in member lists up to date.',
    { kind: 'always', seconds: 3600 },
    { kind: 'worker', start: 'startMembershipSync' },
  ),
  railway(
    'railway.corporate-actions',
    'market_data',
    'Splits and dividends',
    "Records splits and dividends from Alpaca for the app's prices.",
    { kind: 'always', seconds: 3600 },
    { kind: 'worker', start: 'startCorporateActionLoop' },
  ),
  railway(
    'railway.options',
    'market_data',
    'Options data recording',
    'Records option chains, closes and volumes once a day.',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startOptionsLoop' },
  ),
  railway(
    'railway.live-chains',
    'market_data',
    'Live option chains',
    'Keeps the option chains open on a page fresh.',
    { kind: 'always', seconds: 5 },
    { kind: 'worker', start: 'startLiveChainLoop' },
  ),
  railway(
    'railway.events',
    'market_data',
    'Earnings, deals and T-bill data',
    'Fetches earnings dates, company deals and T-bill rates.',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startEventsLoop' },
  ),
  railway(
    'railway.event-paths',
    'market_data',
    'Earnings price paths',
    'Works out how prices moved around each earnings date.',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startEventPathLoop' },
  ),
  railway(
    'railway.company-reports',
    'market_data',
    'Company financials',
    "Fetches companies' SEC filings.",
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startCompanyReportLoop' },
  ),
  railway(
    'railway.news',
    'market_data',
    'News',
    'Fetches company news asked for on a page.',
    { kind: 'always', seconds: 5 },
    { kind: 'worker', start: 'startNewsReportLoop' },
  ),
  railway(
    'railway.index-strip',
    'market_data',
    'Index strip',
    'Keeps SPX, NDX, VIX and the other indexes at the top of the page current.',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startIndexLoop' },
  ),
  railway(
    'railway.sentiment',
    'market_data',
    'Sentiment',
    'Fetches the Fear & Greed index and VIX for the Sentiment tab.',
    { kind: 'always', seconds: 3600 },
    { kind: 'worker', start: 'startSentimentLoop' },
  ),
  railway(
    'railway.short-interest',
    'market_data',
    'Short interest',
    "Fetches FINRA's short interest figures.",
    { kind: 'always', seconds: 3600 },
    { kind: 'worker', start: 'startShortInterestLoop' },
  ),
  railway(
    'railway.market-lists',
    'market_data',
    'Market lists',
    'Builds the market movers and other lists.',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startMarketListLoop' },
  ),
  railway(
    'railway.price-ranges',
    'market_data',
    'Price ranges',
    "Works out each stock's 50- and 200-day changes and ranges.",
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startPriceRangeLoop' },
  ),
  railway(
    'railway.lookups',
    'market_data',
    'Symbol look-ups',
    'Answers symbol searches that need the data feed.',
    { kind: 'always', seconds: 5 },
    { kind: 'worker', start: 'startInstrumentLookupLoop' },
  ),
  railway(
    'railway.charts',
    'market_data',
    'Price chart requests',
    'Fetches the bars a price chart asks for.',
    { kind: 'always', seconds: 5 },
    { kind: 'worker', start: 'startPriceChartLoop' },
  ),
  railway(
    'railway.screens',
    'market_data',
    'Stock screener requests',
    'Runs the stock screens asked for on a page.',
    { kind: 'always', seconds: 5 },
    { kind: 'worker', start: 'startStockScreenLoop' },
  ),
  railway(
    'railway.watch-quotes',
    'market_data',
    'Watched quotes',
    'Keeps the quotes shown on open pages live.',
    { kind: 'always', seconds: 1 },
    { kind: 'worker', start: 'startWatchQuoteLoop' },
  ),
  railway(
    'railway.companion-fetch',
    'market_data',
    'Data asked for by the Studio',
    'Fetches the bars and other data the Studio asks the app for.',
    { kind: 'always', seconds: 5 },
    { kind: 'worker', start: 'startCompanionFetchLoop' },
  ),

  // Index outlook
  studio(
    'outlook.preopen',
    'index_outlook',
    'Pre-open outlook',
    'Makes and freezes the day’s SPX and NDX outlook before the open.',
    { kind: 'session', anchor: 'open', offsetMin: -20, lateAfterMin: 20 },
    { kind: 'clock', task: 'preopen' },
  ),
  studio(
    'outlook.preclose',
    'index_outlook',
    'Overnight number (pre-close)',
    'Makes the overnight number for the next session shortly before the close.',
    { kind: 'session', anchor: 'close', offsetMin: -10, lateAfterMin: 10 },
    { kind: 'clock', task: 'preclose' },
  ),
  studio(
    'outlook.outcome',
    'index_outlook',
    'What the session did',
    'Records how SPX and NDX actually moved and scores the outlook against it.',
    { kind: 'session', anchor: 'close', offsetMin: 31, lateAfterMin: 120 },
    { kind: 'clock', task: 'outcome' },
  ),
  {
    // EVENING_LAST_SESSION in the outlook clock (reading 64).
    off: 'Stopped by the owner: the last one was made on Dec 24, 2026 at 9:30 PM, for the Dec 28 session.',
    ...studio(
      'outlook.evening',
      'index_outlook',
      'Evening snapshot',
      'Froze the evening reading for the next session.',
      { kind: 'daily', at: '21:30', days: 'trading', lateAfterMin: 30 },
      { kind: 'clock', task: 'close' },
    ),
  },
  studio(
    'outlook.files',
    'index_outlook',
    "Publishers' index files",
    'Fetches the official SPX, NDX, VIX and SKEW closes the next pre-open run reads, while one is missing.',
    {
      kind: 'note',
      when: 'Every 15 minutes while one is missing: 9:00 PM to 2:00 AM after a session, and 7:00 to 9:10 AM',
    },
    { kind: 'clock', task: 'files' },
  ),
  studio(
    'outlook.backup',
    'index_outlook',
    "Outlook record's backup",
    'Copies the outlook record to the backup folder whenever it has changed.',
    { kind: 'every', minutes: 5 },
    { kind: 'clock', task: 'backup' },
  ),
  studio(
    'outlook.awake',
    'index_outlook',
    'Keep the Mac awake',
    'Keeps the Studio from sleeping from before the open until the session is scored.',
    {
      kind: 'note',
      when: 'Trading days, 8:58 AM until the session is scored (9:45 PM at the latest)',
    },
    { kind: 'clock', task: 'awake' },
  ),

  // Pattern Lab
  studio(
    'studio.lab',
    'pattern_lab',
    'Pattern Lab data pass',
    "Brings Pattern Lab's new daily bars, then its features, ranks, labels and checks, and sends its status.",
    { kind: 'every', minutes: 10 },
    { kind: 'companion', job: 'lab' },
  ),
  studio(
    'studio.lab-copy',
    'pattern_lab',
    "Copy of the store's prices into Pattern Lab",
    "Copies the market store's daily bars over Pattern Lab's after each finished night update; the features are rebuilt in the same pass.",
    {
      kind: 'with',
      job: 'studio.lab',
      when: 'After each finished night update, in the Pattern Lab data pass',
    },
    { kind: 'step', step: 'lab-copy' },
  ),
  studio(
    'studio.lab-second-read',
    'pattern_lab',
    "Second read of the session's prices",
    "Reads the session's daily bars a second time, once after-hours trades are in, and replaces those that changed.",
    {
      kind: 'with',
      job: 'studio.lab',
      when: 'Trading days from 8:15 PM, in the Pattern Lab data pass',
    },
    { kind: 'step', step: 'lab' },
  ),
  studio(
    'studio.ml-features',
    'pattern_lab',
    'ML feature build',
    "Writes the ML feature store's files once every stock has caught up.",
    {
      kind: 'with',
      job: 'studio.lab',
      when: 'Once a day, in the Pattern Lab data pass when every stock is in',
    },
    { kind: 'step', step: 'ml-features' },
  ),
  studio(
    'studio.ml-backup',
    'pattern_lab',
    "ML feature files' backup",
    'Copies the ML feature files to the backup folder after each build.',
    { kind: 'with', job: 'studio.ml-features', when: 'After each ML feature build' },
    { kind: 'step', step: 'ml-backup' },
  ),
  studio(
    'studio.ml-summary',
    'pattern_lab',
    "Pattern Lab's daily summary",
    'Builds the regime and signal summary the Daily outlook tab shows.',
    { kind: 'with', job: 'studio.ml-features', when: 'After each ML feature build' },
    { kind: 'step', step: 'ml-summary' },
  ),
  studio(
    'studio.discovery',
    'pattern_lab',
    'Pick-up of discovery runs',
    'Asks the app for queued discovery runs and starts them, up to four side by side.',
    { kind: 'every', minutes: 5 },
    { kind: 'companion', job: 'lab-runs' },
  ),
  studio(
    'studio.intraday-refresh',
    'pattern_lab',
    'Nightly catch-up of hourly, 5-minute and 1-minute discovery bars',
    "After each night's copy of the daily bars, adds the new session to the hourly, 5-minute and 1-minute tables, lays out again the older years whose daily prices changed, and works their features out again (N938). Starts between 22:00 and 05:00 New York, clear of the outlook windows.",
    { kind: 'every', minutes: 15 },
    { kind: 'companion', job: 'lab-intraday' },
  ),
  studio(
    'studio.ml-snapshots',
    'pattern_lab',
    'ML snapshots and labels',
    'Builds the older ML signal snapshots and their labels.',
    { kind: 'every', minutes: 10 },
    { kind: 'companion', job: 'features' },
  ),
  studio(
    'studio.factors',
    'pattern_lab',
    'Pattern factor store',
    "Fills the older pattern scans' factor store and sends its coverage.",
    { kind: 'every', minutes: 10 },
    { kind: 'companion', job: 'factors' },
  ),
  studio(
    'studio.flow-fill',
    'pattern_lab',
    'Flow factors fill',
    'The one-time fill of the two flow factors (closed study); does nothing once full.',
    { kind: 'every', minutes: 5 },
    { kind: 'companion', job: 'flow-fill' },
  ),
  studio(
    'studio.mining',
    'pattern_lab',
    'Queued pattern scans',
    'Runs pattern scans queued in the app.',
    { kind: 'every', minutes: 5 },
    { kind: 'companion', job: 'mining' },
  ),
  studio(
    'studio.trainer',
    'pattern_lab',
    'ML model training',
    'Trains the ML signal models on the Studio and sends what is new.',
    { kind: 'every', minutes: 1440 },
    { kind: 'companion', job: 'ml' },
  ),
  railway(
    'railway.ml-trainer',
    'pattern_lab',
    'ML trainer on Railway',
    "Railway's own run of the ML trainer.",
    { kind: 'utc', at: '11:15', lateAfterMin: 120 },
    { kind: 'cron', service: 'ml-trainer' },
  ),
  railway(
    'railway.ml-snapshots',
    'pattern_lab',
    'ML snapshots (Railway)',
    'Takes the ML feature snapshots the cloud keeps.',
    { kind: 'always', seconds: 600 },
    { kind: 'worker', start: 'startMlSnapshotLoop' },
  ),
  railway(
    'railway.pattern-snapshots',
    'pattern_lab',
    'Pattern snapshots (Railway)',
    "Takes the pattern scans' daily snapshots the cloud keeps.",
    { kind: 'always', seconds: 600 },
    { kind: 'worker', start: 'startPatternSnapshotLoop' },
  ),
  railway(
    'railway.companion-inbox',
    'pattern_lab',
    'Results sent by the Studio',
    'Files what the Studio sends: statuses, discovery results, outlook numbers.',
    { kind: 'always', seconds: 5 },
    { kind: 'worker', start: 'startCompanionInboxLoop' },
  ),

  // Back tests
  studio(
    'studio.backtests',
    'backtests',
    'Pick-up of back tests',
    'Claims queued back tests for the Studio and runs them.',
    { kind: 'every', minutes: 1 / 3 },
    { kind: 'companion', job: 'backtests' },
  ),
  railway(
    'railway.backtests',
    'backtests',
    'Back test queue (Railway)',
    'Runs the back tests that go to Railway.',
    { kind: 'always', seconds: 5 },
    { kind: 'worker', start: 'startBacktestLoops' },
  ),
  railway(
    'railway.market-comparison',
    'backtests',
    'Back tests against SPY and QQQ',
    'Works out each finished back test against holding SPY and QQQ.',
    { kind: 'always', seconds: 5 },
    { kind: 'worker', start: 'startMarketComparisonLoop' },
  ),

  // Checks and alerts
  studio(
    'studio.checkin',
    'checks',
    'Host check-in',
    'The Studio says hello to the app and sends what it runs and holds.',
    { kind: 'every', minutes: 15 },
    { kind: 'companion', job: 'hello' },
  ),
  railway(
    'alert.ml-host-silent',
    'checks',
    'Alert: silent ML host',
    'Alerts when the Studio stops checking in close to a scheduled outlook run.',
    { kind: 'always', seconds: 60 },
    { kind: 'alert', rule: 'ml_host_silent' },
  ),
  railway(
    'alert.store-update-late',
    'checks',
    'Alert: store not finished by 6:00 AM',
    "Alerts when the market store's night update has not finished by 6:00 AM on a trading day.",
    { kind: 'daily', at: '06:00', days: 'trading', lateAfterMin: 15 },
    { kind: 'alert', rule: 'store_update_late' },
  ),
  railway(
    'alert.store-bars-differ',
    'checks',
    'Alert: prices differ from Alpaca',
    "Alerts when the nightly price check finds store prices that are not Alpaca's.",
    { kind: 'with', job: 'store.price-check', when: 'After each price check' },
    { kind: 'alert', rule: 'store_bars_differ' },
  ),
  railway(
    'alert.outlook-own-bars',
    'checks',
    'Alert: 9:10 run without the store',
    "Alerts when the pre-open run had to use the companion's own bars.",
    { kind: 'with', job: 'outlook.preopen', when: 'When the pre-open numbers arrive' },
    { kind: 'alert', rule: 'outlook_own_bars' },
  ),
  railway(
    'alert.ml-rows-drop',
    'checks',
    'Alert: ML feature rows dropped',
    'Alerts when a build of the ML feature files has far fewer rows than the day before.',
    { kind: 'with', job: 'studio.ml-features', when: 'When the Pattern Lab status arrives' },
    { kind: 'alert', rule: 'ml_rows_drop' },
  ),
  railway(
    'railway.host-watch',
    'checks',
    'Watch of the Studio and the store',
    'Looks every minute at whether the Studio checks in and the store finished its night; raises the two alerts above.',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startLabHostWatchLoop' },
  ),
  railway(
    'railway.heartbeat',
    'checks',
    'Worker heartbeat and clean-up',
    'Marks the worker alive and, once an hour, clears old limits, shares and logs.',
    { kind: 'always', seconds: 30 },
    { kind: 'worker', start: 'startHeartbeatLoop' },
  ),
  railway(
    'railway.feed-checks',
    'checks',
    'Price feed checks',
    'Checks that every price feed answers.',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startFeedCheckLoop' },
  ),
  railway(
    'railway.broker-checks',
    'checks',
    'Broker checks',
    'Checks that every broker connection answers.',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startBrokerCheckLoop' },
  ),
  railway(
    'railway.sim-checklist',
    'checks',
    'SIM test checklist',
    'Runs the TradeStation SIM checklist when its owner asks, in the regular session (N965).',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startSimChecklistLoop' },
  ),
  railway(
    'railway.storage',
    'checks',
    'Storage check',
    "Checks the database's size every 15 minutes and trims old rows once a day.",
    { kind: 'always', seconds: 900 },
    { kind: 'worker', start: 'startStorageLoop' },
  ),

  // Trading and app upkeep
  railway(
    'railway.runtimes',
    'app',
    'Paper strategies',
    'Runs every paper strategy: entries, exits and orders.',
    { kind: 'always', seconds: 5 },
    { kind: 'worker', start: 'startRuntimeLoop' },
  ),
  railway(
    'railway.valuations',
    'app',
    'Account values',
    "Records each paper account's value through the day.",
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startValuationLoop' },
  ),
  railway(
    'railway.billing',
    'app',
    'Billing sync',
    'Brings plan changes from Stripe (test mode).',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startBillingLoop' },
  ),
  railway(
    'railway.key-reload',
    'app',
    "Reload of the app's keys",
    'Picks up data-feed and broker keys saved in Settings.',
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startAppKeyReload' },
  ),
  railway(
    'railway.traffic-log',
    'app',
    'Request log',
    "Writes the data feeds' request counts once a minute.",
    { kind: 'always', seconds: 60 },
    { kind: 'worker', start: 'startTrafficLog' },
  ),
  railway(
    'railway.backup',
    'app',
    'Database backup',
    "Backs up the app's database (Railway's backup service).",
    { kind: 'utc', at: '07:30', lateAfterMin: 120 },
    { kind: 'cron', service: 'backup' },
  ),
];

export type SetupDataWhere = 'store' | 'lab' | 'studio' | 'railway' | 'backup';

export const SETUP_DATA_WHERE: Record<SetupDataWhere, string> = {
  store: 'Mac Studio (market store)',
  lab: 'Mac Studio (Pattern Lab)',
  studio: 'Mac Studio',
  railway: 'Railway',
  backup: 'Backup',
};

export type SetupUse = 'backtests' | 'outlook' | 'discovery' | 'ml';

export const SETUP_USE_LABEL: Record<SetupUse, string> = {
  backtests: 'Back tests',
  outlook: 'Daily outlook',
  discovery: 'Discovery',
  ml: 'ML',
};

/**
 * Where a data set's figures come from:
 * - `store`: a dataset of the market store's nightly coverage summary, by its id;
 * - `lab`: a part of Pattern Lab's status (bars, features, ranks, labels, ML files);
 * - `report`: the Studio's check-in report, by its id (setup-report.ts);
 * - `outlook`: the outlook record the app holds;
 * - `none`: nothing reports it yet (the page says so).
 */
export type SetupDataSource =
  | { kind: 'store'; dataset: string }
  | { kind: 'lab'; part: 'bars' | 'features' | 'ranks' | 'labels' | 'ml_files' }
  | { kind: 'report'; id: string }
  | { kind: 'outlook' }
  | { kind: 'none'; why: string };

export interface SetupDataset {
  id: string;
  name: string;
  where: SetupDataWhere;
  /** The job that updates it (a row of SETUP_JOBS), or null when nothing does (frozen). */
  updatedBy: string | null;
  usedBy: readonly SetupUse[];
  /** Never rewritten once made: shown as FROZEN_MARK. */
  frozen?: boolean;
  /** A standing line about the data set, shown when its host says nothing more. */
  note?: string;
  source: SetupDataSource;
  /** Whether its last day should reach the last closed session (a "behind" mark otherwise). */
  daily?: boolean;
}

/** The owner's words for a data set that is never rewritten (Dec 27, 2026). */
export const FROZEN_MARK = 'Never rewritten; changes are new versions.';

export const SETUP_DATASETS: readonly SetupDataset[] = [
  {
    id: 'store.daily',
    name: 'Daily prices',
    where: 'store',
    updatedBy: 'store.nightly',
    usedBy: ['backtests', 'outlook', 'discovery'],
    source: { kind: 'store', dataset: 'daily_bars' },
    daily: true,
  },
  {
    id: 'store.minute',
    name: '1-minute prices',
    where: 'store',
    updatedBy: 'store.nightly',
    usedBy: ['backtests'],
    source: { kind: 'store', dataset: 'minute_bars' },
    daily: true,
  },
  {
    id: 'store.options',
    name: 'Options daily prices',
    where: 'store',
    updatedBy: 'store.night-options',
    usedBy: ['backtests'],
    source: { kind: 'store', dataset: 'option_daily_bars' },
    daily: true,
  },
  {
    id: 'store.actions',
    name: 'Splits and dividends',
    where: 'store',
    updatedBy: 'store.nightly',
    usedBy: ['backtests', 'outlook', 'discovery'],
    source: { kind: 'store', dataset: 'corporate_actions' },
  },
  {
    id: 'store.factors',
    name: 'Adjustment factors',
    where: 'store',
    updatedBy: 'store.nightly',
    usedBy: ['backtests', 'outlook', 'discovery'],
    source: { kind: 'store', dataset: 'adjustment_factors' },
  },
  {
    id: 'store.indexes',
    name: 'Index and VIX histories',
    where: 'store',
    updatedBy: 'store.nightly',
    usedBy: ['outlook', 'backtests'],
    source: { kind: 'store', dataset: 'index_history' },
    daily: true,
  },
  {
    id: 'lab.bars',
    name: "Pattern Lab's daily prices",
    where: 'lab',
    updatedBy: 'studio.lab',
    usedBy: ['outlook', 'discovery', 'ml'],
    source: { kind: 'lab', part: 'bars' },
    daily: true,
  },
  {
    id: 'lab.features',
    name: "Pattern Lab's features",
    where: 'lab',
    updatedBy: 'studio.lab',
    usedBy: ['discovery', 'ml'],
    source: { kind: 'lab', part: 'features' },
    daily: true,
  },
  {
    id: 'lab.ranks',
    name: "Pattern Lab's ranks",
    where: 'lab',
    updatedBy: 'studio.lab',
    usedBy: ['discovery', 'ml'],
    source: { kind: 'lab', part: 'ranks' },
    daily: true,
  },
  {
    id: 'lab.labels',
    name: "Pattern Lab's labels",
    where: 'lab',
    updatedBy: 'studio.lab',
    usedBy: ['discovery', 'ml'],
    source: { kind: 'lab', part: 'labels' },
  },
  {
    id: 'lab.ml-files',
    name: 'ML feature store ml_v1',
    where: 'lab',
    updatedBy: 'studio.ml-features',
    usedBy: ['ml', 'discovery'],
    source: { kind: 'lab', part: 'ml_files' },
    daily: true,
    note: 'Not frozen: a changed value is written over under the same name ml_v1, and the value before is kept as a revision in lab.ml_feature_prior.',
  },
  {
    id: 'outlook.features-v1',
    name: "Index outlook's feature table, version 1 (outlook-features 1)",
    where: 'studio',
    updatedBy: null,
    usedBy: ['outlook'],
    frozen: true,
    source: { kind: 'report', id: 'outlook_features_v1' },
  },
  {
    id: 'outlook.features-v2',
    name: "Index outlook's feature table, version 2 (outlook-features 2)",
    where: 'studio',
    updatedBy: null,
    usedBy: ['outlook'],
    frozen: true,
    source: { kind: 'report', id: 'outlook_features_v2' },
  },
  {
    id: 'outlook.corrected-1',
    name: "Index outlook's corrected inputs, corrected-1 (table, fits, baselines)",
    where: 'studio',
    updatedBy: null,
    usedBy: ['outlook'],
    frozen: true,
    source: { kind: 'report', id: 'outlook_corrected_1' },
  },
  {
    id: 'outlook.fit',
    name: "Outlook's fit in force",
    where: 'studio',
    updatedBy: null,
    usedBy: ['outlook'],
    frozen: true,
    source: { kind: 'report', id: 'outlook_fit' },
  },
  {
    id: 'outlook.record',
    name: "Outlook's record",
    where: 'railway',
    updatedBy: 'outlook.preopen',
    usedBy: ['outlook'],
    source: { kind: 'outlook' },
  },
  {
    id: 'backup.outlook',
    name: "Outlook record's backup",
    where: 'backup',
    updatedBy: 'outlook.backup',
    usedBy: ['outlook'],
    source: { kind: 'report', id: 'outlook_backup' },
  },
  {
    id: 'backup.ml',
    name: "ML feature files' backup",
    where: 'backup',
    updatedBy: 'studio.ml-backup',
    usedBy: ['ml'],
    source: { kind: 'report', id: 'ml_backup' },
  },
  {
    id: 'backup.store',
    name: "Market store's backup",
    where: 'backup',
    updatedBy: null,
    usedBy: ['backtests'],
    source: { kind: 'none', why: 'The market store reports no backup of its own.' },
  },
  {
    id: 'backup.railway',
    name: "App database's backup",
    where: 'backup',
    updatedBy: 'railway.backup',
    usedBy: [],
    source: { kind: 'none', why: "Railway's backup service does not report to the app yet." },
  },
];

/**
 * Switches in force (§3.4). `source` says who reports the value: the app's own setting, the code
 * (a constant every deploy carries) or the Studio's check-in report.
 */
export interface SetupSwitch {
  id: string;
  name: string;
  /** The choices, by value, with a plain label each. */
  choices: readonly { value: string; label: string }[];
  source: { kind: 'app'; setting: string } | { kind: 'code' } | { kind: 'report' };
}

export const SETUP_SWITCHES: readonly SetupSwitch[] = [
  {
    id: 'backtests.runs_on',
    name: 'Back tests run on',
    choices: [
      { value: 'studio', label: 'Mac Studio' },
      { value: 'railway', label: 'Railway' },
    ],
    source: { kind: 'app', setting: 'backtest_runs_on' },
  },
  {
    id: 'backtests.studio_bars',
    name: 'Bar sizes the Studio serves to back tests',
    choices: [
      { value: '1d, 1h, 5m', label: 'Daily, hourly and 5-minute' },
      { value: '1d', label: 'Daily only' },
    ],
    source: { kind: 'code' },
  },
  {
    id: 'backtests.minutes_from',
    name: 'First day of minute history for back tests',
    choices: [],
    source: { kind: 'code' },
  },
  {
    id: 'backtests.options_on_studio',
    name: 'Back tests with options run on the Studio',
    choices: [
      { value: 'yes', label: 'Yes' },
      { value: 'no', label: 'Only when pinned' },
    ],
    source: { kind: 'code' },
  },
  {
    id: 'outlook.fit',
    name: 'Which fit the outlook uses',
    choices: [
      { value: 'corrected-1', label: 'Corrected inputs (corrected-1)' },
      { value: 'stored', label: 'The stored inputs' },
    ],
    source: { kind: 'report' },
  },
  {
    id: 'outlook.bars',
    name: 'Where the outlook runs read prices',
    choices: [
      { value: 'market_store', label: 'Market store' },
      { value: 'lab', label: "Pattern Lab's own prices" },
    ],
    source: { kind: 'report' },
  },
  {
    id: 'research.bars',
    name: 'Where ML and research readers read prices',
    choices: [
      { value: 'market_store', label: 'Market store' },
      { value: 'lab', label: "Pattern Lab's own prices" },
    ],
    source: { kind: 'report' },
  },
  {
    id: 'lab.copy',
    name: "Pattern Lab's prices copied from the store",
    choices: [
      { value: 'on', label: 'On' },
      { value: 'off', label: "Off (Pattern Lab's own downloads)" },
    ],
    source: { kind: 'report' },
  },
  {
    id: 'lab.members',
    name: "Pattern Lab's member list",
    choices: [
      { value: 'held', label: 'The held list' },
      { value: 'corrected', label: 'The corrected list' },
    ],
    source: { kind: 'report' },
  },
  {
    id: 'studio.discovery_slots',
    name: 'Discovery runs side by side',
    choices: [],
    source: { kind: 'report' },
  },
  {
    id: 'studio.backtest_slots',
    name: 'Back tests side by side on the Studio',
    choices: [],
    source: { kind: 'report' },
  },
];

/** Rules that affect when jobs run, in plain lines (§3.2), with where each is set in code. */
export const SETUP_RULES: readonly string[] = [
  'Back tests on the Studio are held around the outlook runs on trading days: none starts from 8:20 to 9:30 AM or from 3:00 to 4:51 PM New York (12:00 to 1:51 PM on half days), and one still running at 8:40 AM or 3:20 PM goes back to the queue.',
  "The copy of the store's prices into Pattern Lab waits outside the outlook's windows, since those runs read the same prices.",
  "When the store's night update is not finished, or the store cannot be read, the 9:10 AM run uses Pattern Lab's own prices, says so in its record and raises an alert.",
  'No merge to main between 9:25 AM and 4:05 PM New York on a trading day: a merge restarts the worker that runs the paper strategies.',
];

export const setupJob = (id: string) => SETUP_JOBS.find((j) => j.id === id);
