import { TWO_DECIMALS, twoDecimalsPlain, pctNumber } from '../decimals';
import Decimal from 'decimal.js';

/**
 * Error & notification rules (brief v0.2; N605–N608, ADR 0159). A rule is data:
 * a Notification condition set and a Hard-error condition set over named
 * readings, each set's comparisons ANDed, with an optional "held for at least"
 * duration. This module is the pure part: whether a set matches, the band a
 * rule is in, and what one evaluation does to the rule's stored state.
 */

/**
 * The readings a rule can compare (§2). Each comes from one place in the app
 * (its source), which also decides when rules on it are evaluated: a rule is
 * judged when its source reports, on the readings that source supplies.
 */
export const RULE_READINGS = [
  'books_pct',
  'invested_pct',
  'reserved_pct',
  'shortfall_usd',
  'drift_found',
  'connection_down',
  'storage_pct',
  'ml_rows_drop_pct',
  'ml_host_silent_min',
  'alpaca_key_refused_pct',
  'store_bars_differing',
  'outlook_own_bars',
  'store_update_late',
  'sit_out_spread_days',
  'sit_out_iv_days',
  'rebalance_stuck',
  'rebalance_unfinished',
  'broker_silent',
  'broker_throttled',
  'prices_stale',
  'feeds_stopped',
  'daily_loss_reached',
  'drawdown_reached',
] as const;
export type RuleReading = (typeof RULE_READINGS)[number];

export type RuleScope = 'account' | 'run' | 'system';

/** Where a reading comes from, and so when a rule on it is evaluated (§5). */
export type ReadingSource =
  /** After each broker-figures poll, a run start or stop, an edit or a resolve. */
  | 'account_figures'
  /** At each final close the app compares with the broker. */
  | 'account_close'
  /** At each health check of a broker platform or data feed. */
  | 'connection_health'
  /** At the worker's storage check (system, admin only). */
  | 'storage'
  /** When the ML host's status arrives with a new feature-store build (system, admin only; N762). */
  | 'lab_status'
  /** Around each scheduled index-outlook run of a trading day (system, admin only; N810). */
  | 'lab_host'
  /** Each minute, from the worker's count of each Alpaca key's requests (system, admin only; N826). */
  | 'alpaca_traffic'
  /**
   * When the Mac Studio's market store reports its nightly price check, and each minute whether last
   * night's update has finished (system, admin only; N849, N892).
   */
  | 'market_store'
  /** When the index outlook's 09:10 numbers arrive (system, admin only; N894). */
  | 'outlook_run'
  /** At each options decision day of a run. */
  | 'run_options'
  /** At each rebalance step of a state-machine run. */
  | 'run_machine'
  /** Group 2 (N614): the run's own safety checks, every pass; judged in code. */
  | 'run_broker'
  | 'run_prices'
  /** Group 2 (N614): the account's feed chain and daily loss; judged in code. */
  | 'account_feeds'
  | 'account_loss';

export type ReadingUnit = 'pct' | 'usd' | 'days' | 'minutes' | 'bars' | 'flag';

export interface ReadingInfo {
  /** Short name, as in "85% invested". */
  name: string;
  unit: ReadingUnit;
  source: ReadingSource;
  /** The start of a comparison in words: "invested is", "books are". */
  lead: string;
  /** A flag reading's sentence when it is set ("the broker is not responding"). */
  whenSet?: string;
  /** "Over 0" in words, for a count that is 0 until a pass rule of its own fails (N929). */
  whenAny?: string;
  /** A flag reading's words for a value: set and not set. */
  shown?: [set: string, unset: string];
  /** Where the figure comes from, for the rule's advanced section. */
  detail: string;
}

export const RULE_READING_TEXT: Record<RuleReading, ReadingInfo> = {
  books_pct: {
    name: 'books',
    unit: 'pct',
    source: 'account_figures',
    lead: 'books are',
    detail:
      "Books %: the current book equity (cash plus holdings, marked ones at their mark) of every active run on the account (running, paused or awaiting confirmation) as a share of the broker's equity.",
  },
  invested_pct: {
    name: 'invested',
    unit: 'pct',
    source: 'account_figures',
    lead: 'invested is',
    detail:
      "Invested %: the broker's long market value plus short market value as a share of its equity (the Accounts card's Exposure). Sold options count at their premium, so an account of sold puts reads lightly invested while most of its cash is spoken for.",
  },
  reserved_pct: {
    name: 'reserved',
    unit: 'pct',
    source: 'account_figures',
    lead: 'reserved is',
    detail:
      "Reserved %: the app's options reserve (open and staged) as a share of the broker's equity.",
  },
  shortfall_usd: {
    name: 'short of buying power',
    unit: 'usd',
    source: 'account_figures',
    lead: 'orders not yet sent are short of buying power by',
    detail:
      "Short of buying power: how much the account's Ready opening orders are more than the broker's buying power, or its options buying power after the app's reserve, whichever is more. Zero while the account is halted (its orders were canceled); unknown before the broker was first asked.",
  },
  drift_found: {
    name: 'drift at the close',
    unit: 'flag',
    source: 'account_close',
    lead: 'drift at the close is',
    whenSet: 'the account differs from the broker at the close',
    shown: ['differs from the broker at the close', 'agrees with the broker at the close'],
    detail:
      "Drift at the close: at each final close, the app's equity is off the broker's by more than $1.00, or a position's quantity differs, beyond what options valued at cost explain. Judged only on a final close.",
  },
  connection_down: {
    name: 'not responding',
    unit: 'flag',
    source: 'connection_health',
    lead: 'not responding is',
    whenSet: 'its health check fails',
    shown: ['not responding', 'responding'],
    detail:
      'Not responding: the latest health check of an active broker platform or data feed failed. A platform or feed checked for the first time, or turned off, is not judged.',
  },
  storage_pct: {
    name: 'storage used',
    unit: 'pct',
    source: 'storage',
    lead: 'database storage used is',
    detail:
      'Storage used: the fullest database (Core or Research) as a share of its volume, from the worker’s storage check.',
  },
  ml_rows_drop_pct: {
    name: 'ML feature rows dropped',
    unit: 'pct',
    source: 'lab_status',
    lead: 'the drop in ML feature rows is',
    detail:
      "ML feature rows dropped: how many fewer rows the ML feature store's newest day has than the session before, as a share of that day's rows, from the ML host's status (spec §11).",
  },
  ml_host_silent_min: {
    name: 'without a word from the ML host',
    unit: 'minutes',
    source: 'lab_host',
    lead: 'the time since the ML host last contacted the app is',
    detail:
      'Minutes since the ML host last contacted the app: any call from its Local Companion counts. It asks for work every 5 minutes, so a longer silence means that it is off, asleep, offline or not logged in.',
  },
  alpaca_key_refused_pct: {
    name: 'of requests refused for the key',
    unit: 'pct',
    source: 'alpaca_traffic',
    lead: 'the share of the key’s requests Alpaca refused is',
    detail:
      'Requests refused for the key: of the requests the app made with one Alpaca key in the last minute, the share Alpaca refused as unauthorised (401 or 403). A key regenerated at Alpaca, or deleted there, is refused on every request until the new key is saved in the app.',
  },
  store_bars_differing: {
    name: 'off Alpaca’s by more than the tolerance',
    unit: 'bars',
    source: 'market_store',
    lead: 'the store’s bars off Alpaca’s by more than the tolerance are',
    whenAny: 'under 99.99% of bars the same as Alpaca’s, or more than 5 bars off in one stock',
    detail:
      'Bars off Alpaca’s: in the check of the Mac Studio’s market store, the adjusted bars whose price or volume is off by more than the tolerance (a price by the larger of $0.01 and 0.1%, a volume by 1%). It is 0 while the check passes: at least 99.99% of bars the same and no stock with more than 5 that are not. An index member with another company’s bars always counts. Checked every night, and again after a repair.',
  },
  outlook_own_bars: {
    name: 'without the market store',
    unit: 'flag',
    source: 'outlook_run',
    lead: 'without the market store is',
    whenSet: 'the 9:10 outlook run could not use the market store',
    shown: ['on the companion’s own bars', 'on the market store'],
    detail:
      'Without the market store: the index outlook’s 9:10 run is set to read the Mac Studio’s market store and read the companion’s own daily bars instead, because the store’s update for the session before was not finished or the store could not be read.',
  },
  store_update_late: {
    name: 'market store update late',
    unit: 'flag',
    source: 'market_store',
    lead: 'the market store’s nightly update is',
    whenSet: 'the Mac Studio’s market store has not finished its nightly update',
    shown: ['not finished', 'finished'],
    detail:
      'Market store update late: set when it is past 6:00 AM New York on a trading day and the Mac Studio has not reported an update from the night before that holds the last session’s prices. An update that finished without telling the app counts as not finished.',
  },
  sit_out_spread_days: {
    name: 'days sat out as too wide',
    unit: 'days',
    source: 'run_options',
    lead: 'days sat out as too wide to trade are',
    detail:
      "Days sat out as too wide: the run's options decision days since it last sold, on which every strike near the target was too wide or its quote too old. Back to zero on a day it sells.",
  },
  sit_out_iv_days: {
    name: 'days sat out on the IV gate',
    unit: 'days',
    source: 'run_options',
    lead: 'days sat out on the IV percentile gate are',
    detail:
      "Days sat out on the IV gate: the run's options decision days since it last sold, on which the IV percentile was unknown or below its gate. Back to zero on a day it sells.",
  },
  rebalance_unfinished: {
    name: 'rebalance unfinished',
    unit: 'flag',
    source: 'run_machine',
    lead: 'rebalance unfinished is',
    whenSet: 'an attempt to move to a new state ended with holdings off target',
    shown: ['unfinished', 'finished or retrying'],
    detail:
      "Rebalance unfinished (N647): a state-machine run's attempt (round) at moving to a state ended with its orders done but holdings still off the target, so the run waits for its next attempt. Set from the first unfinished attempt; clears when the next attempt's orders are placed, the move finishes, or a newer switch supersedes it.",
  },
  rebalance_stuck: {
    name: 'rebalance stuck',
    unit: 'flag',
    source: 'run_machine',
    lead: 'rebalance stuck is',
    whenSet: 'a move between states did not finish within 5 trading days',
    shown: ['stuck', 'not stuck'],
    detail:
      "Rebalance stuck: a state-machine run's move to a new state did not finish within 5 trading days (the engine's own limit, shared with back tests), so holdings stay as they are until the next switch. Clears when a later move finishes or a newer one supersedes it.",
  },
  broker_silent: {
    name: 'broker silent',
    unit: 'flag',
    source: 'run_broker',
    lead: 'broker silent is',
    whenSet: 'the broker does not answer',
    shown: ['the broker is not answering', 'the broker answers'],
    detail:
      "Broker silent: the run's calls to the broker fail as unreachable. Checked on every pass of the run.",
  },
  broker_throttled: {
    name: 'throttled',
    unit: 'flag',
    source: 'run_broker',
    lead: 'throttled is',
    whenSet: 'Alpaca refuses requests as over the key’s limit',
    shown: ['Alpaca refuses requests as over the limit', 'Alpaca accepts requests'],
    detail:
      'Throttled: Alpaca answers "too many requests" for the run\'s key. Checked on every pass of the run.',
  },
  prices_stale: {
    name: 'prices stale',
    unit: 'flag',
    source: 'run_prices',
    lead: 'prices stale is',
    whenSet: 'a watched price is older than the strategy’s own stale-data setting',
    shown: ['a watched price is stale', 'prices are current'],
    detail:
      'Prices stale: a price the run\'s rules watch is older than the strategy\'s own "stale data" seconds (Execution settings) while the market is open. A quiet stock is not stale while the feed is live. The threshold is set on each strategy, not here (D5).',
  },
  feeds_stopped: {
    name: 'every feed stopped',
    unit: 'flag',
    source: 'account_feeds',
    lead: 'every feed stopped is',
    whenSet:
      'the account’s primary feed and every fallback send no current price (older than 60 s)',
    shown: ['every feed has stopped', 'a feed sends current prices'],
    detail:
      "Every feed stopped: the account's primary data feed and each fallback have no quote newer than 60 s. The 60 s is also what moves prices to a fallback (a built-in rule), so it is not set here.",
  },
  daily_loss_reached: {
    name: 'daily loss limit reached',
    unit: 'flag',
    source: 'account_loss',
    lead: 'daily loss reached is',
    whenSet: 'the day’s loss reaches the account’s own daily loss limit',
    shown: ['the daily loss limit is reached', 'within the daily loss limit'],
    detail:
      "Daily loss: the account's loss since the New York day began, against its own daily loss limit, set in Settings › Trading platforms and accounts (D5), not here.",
  },
  drawdown_reached: {
    name: 'maximum drawdown reached',
    unit: 'flag',
    source: 'account_loss',
    lead: 'maximum drawdown reached is',
    whenSet: 'the account’s fall from its high-water mark reaches its own maximum drawdown',
    shown: ['the maximum drawdown is reached', 'within the maximum drawdown'],
    detail:
      "Drawdown: the account's equity now against the highest it closed at, as a %, against its own maximum drawdown, set in Settings › Trading platforms and accounts (N781), not here.",
  },
};

/** The readings a rule may use beside one it already uses: those from the same source. */
export function readingsLike(reading: RuleReading): RuleReading[] {
  const source = RULE_READING_TEXT[reading].source;
  return RULE_READINGS.filter((r) => RULE_READING_TEXT[r].source === source);
}

export const RULE_OPS = ['gt', 'gte', 'lt', 'lte'] as const;
export type RuleOp = (typeof RULE_OPS)[number];

export interface RuleCondition {
  reading: RuleReading;
  op: RuleOp;
  /** The threshold, in the reading's unit (percent for the % readings). */
  value: string;
}

export interface ConditionSet {
  conditions: RuleCondition[];
  /** The set matches only after holding continuously this long. */
  durationSec?: number | undefined;
}

export type RuleConsequence = 'hold_entries' | 'pause_runs';
export type RuleBand = 'none' | 'notification' | 'hard';
export type IncidentBand = Exclude<RuleBand, 'none'>;

export interface AlertRuleDefinition {
  notify: ConditionSet | null;
  hard: ConditionSet | null;
  consequence: RuleConsequence;
  autoClose: boolean;
}

/** Readings for one evaluation; a missing one is unknown. */
export type RuleReadings = Partial<Record<RuleReading, string>>;

/** A dismissed Notification re-arms after the band is None this many evaluations in a row (§5). */
export const REARM_EVALUATIONS = 2;

export interface SeedRule {
  key: string;
  name: string;
  description: string;
  /** Earlier texts of `description`: a stored copy nobody edited shows today's (N929). */
  formerDescriptions?: readonly string[];
  scope: RuleScope;
  /** What it watches, in words, for the settings list. */
  watches: string;
  definition: AlertRuleDefinition;
  /** The inventory item it converts (step 0, Dec 5, 2026). */
  inventory: string;
  /** The notification kind its incidents send, so existing preferences still apply. */
  notificationKind: string;
  /** System rules belong to the platform admin only (§2). */
  adminOnly?: boolean;
  /** Sent as a second notification when its incident closes on its own (N810). */
  returnNotice?: string;
  /**
   * Group 2 (N614): judged by the code that acts on it (a pause and its
   * resume need the run's own pass), with the rule as data. `duration` lets a
   * person set the Hard set's "held for" time; nothing else is editable, and
   * it can't be turned off. Its resume terms are stated in words (D4).
   */
  codeDriven?: { editable: 'duration' | 'none'; resumeTerms: string | null };
}

/** The seed rule "Books over the account" with Yong's thresholds (§6). */
export const BOOKS_OVER_ACCOUNT = {
  key: 'books_over_account',
  name: 'Books over the account',
  description:
    "The strategies' books on an account are far more than the account holds while much of it is already invested, so their orders can ask for more than the broker will fill.",
  scope: 'account' as const,
  watches: 'Watches each of your broker accounts.',
  inventory: '1.1',
  notificationKind: 'account_alert',
  definition: {
    notify: {
      conditions: [
        { reading: 'invested_pct', op: 'gt', value: '50' },
        { reading: 'books_pct', op: 'gt', value: '200' },
      ],
    },
    hard: {
      conditions: [
        { reading: 'invested_pct', op: 'gt', value: '80' },
        { reading: 'books_pct', op: 'gt', value: '150' },
      ],
    },
    consequence: 'hold_entries',
    autoClose: false,
  } satisfies AlertRuleDefinition,
} satisfies SeedRule;

const notifyOnly = (reading: RuleReading, op: RuleOp, value: string): AlertRuleDefinition => ({
  notify: { conditions: [{ reading, op, value }] },
  hard: null,
  consequence: 'hold_entries',
  autoClose: true,
});

/**
 * Every seeded rule (§2): the seed rule and the group 1 conversions of the
 * approved inventory (step 5; N613). Each is inserted once per person with
 * these defaults; the person edits their own copy. Thresholds and words match
 * what the code did before, so converting changes no outcome.
 */
export const SEED_RULES: readonly SeedRule[] = [
  BOOKS_OVER_ACCOUNT,
  {
    key: 'orders_over_buying_power',
    name: 'Orders not yet sent exceed buying power',
    description:
      "The account's Ready opening orders are more than the broker's buying power (or options buying power after the app's reserve), so the last of them may be refused. Nothing is held back.",
    scope: 'account',
    watches: 'Watches each of your broker accounts.',
    inventory: '1.2',
    notificationKind: 'account_alert',
    definition: notifyOnly('shortfall_usd', 'gt', '0'),
  },
  {
    key: 'exposure_over_2x',
    name: 'Exposure above 2× equity',
    description:
      "The account's long and short holdings together are more than twice its equity, past what Reg T allows overnight.",
    scope: 'account',
    watches: 'Watches each of your broker accounts.',
    inventory: '1.3',
    notificationKind: 'account_alert',
    definition: notifyOnly('invested_pct', 'gt', '200'),
  },
  {
    key: 'drift_at_close',
    name: 'Account differs from the broker at the close',
    description:
      "At a final close the app's equity or positions differ from the broker's beyond what options valued at cost explain. The broker's figures are the ones that count; the next close that agrees closes it.",
    scope: 'account',
    watches: 'Watches each of your broker accounts at each close.',
    inventory: '1.5',
    notificationKind: 'reconciliation_mismatch',
    definition: notifyOnly('drift_found', 'gte', '1'),
  },
  {
    key: 'storage_over_80',
    name: 'Database storage past 80%',
    description:
      'A database is filling its volume. Core holds trading; Research holds research jobs. Grow the volume in Railway before it fills.',
    scope: 'system',
    watches: 'Watches the app’s databases (admin only).',
    inventory: '1.6',
    notificationKind: 'storage_alert',
    adminOnly: true,
    definition: notifyOnly('storage_pct', 'gte', '80'),
  },
  {
    key: 'ml_rows_drop',
    name: 'ML feature store rows dropped',
    description:
      "The ML feature store's newest day has more than 5% fewer rows than the session before: members are missing bars or features. Look at Pattern Lab's checks before training on that day.",
    scope: 'system',
    watches: 'Watches the ML host’s feature store (admin only).',
    inventory: 'N762',
    notificationKind: 'lab_alert',
    adminOnly: true,
    definition: notifyOnly('ml_rows_drop_pct', 'gt', '5'),
  },
  {
    key: 'ml_host_silent',
    name: 'ML host not checking in',
    description:
      'The computer that makes the index outlook has stopped contacting the app close to a scheduled run, so that run will be late or missed. Check that it is on, online and logged in: after a restart its companion starts only once someone logs in.',
    scope: 'system',
    watches:
      'Watches the ML host on trading days, from 30 minutes before each scheduled index-outlook run (admin only).',
    inventory: 'N810',
    notificationKind: 'lab_alert',
    adminOnly: true,
    returnNotice: 'The ML host is checking in again',
    definition: notifyOnly('ml_host_silent_min', 'gt', '15'),
  },
  {
    key: 'alpaca_key_refused',
    name: 'Alpaca key refused',
    description:
      'Alpaca is refusing an Alpaca key the app uses, so whatever reads or trades with it fails: prices, bars, the screener, orders. This happens when the key is regenerated or deleted at Alpaca; save the new key on the platform or feed that holds it.',
    scope: 'system',
    watches: 'Watches every Alpaca key the worker uses, every minute (admin only).',
    inventory: 'N826',
    notificationKind: 'disconnect',
    adminOnly: true,
    returnNotice: 'Alpaca accepts the key again, or it is no longer used',
    definition: notifyOnly('alpaca_key_refused_pct', 'gt', '50'),
  },
  {
    key: 'store_bars_differ',
    name: 'Market store prices differ from Alpaca',
    description:
      'The check of the Mac Studio’s prices against Alpaca’s does not pass. The notification says why when the cause is known: after a dividend Alpaca re-adjusts a stock’s whole history, and the store follows with its next update. Back tests on the Studio on those stocks may differ from the same run on Railway until then. Admin › Market data store lists the stocks.',
    scope: 'system',
    watches:
      'Watches the Mac Studio’s market store, after its nightly update and after a repair (admin only).',
    inventory: 'N849',
    formerDescriptions: [
      'The nightly check found bars on the Mac Studio whose adjusted price or volume is not the one Alpaca gives. Back tests that ran there on those stocks may differ from the same run on Railway. Admin › Market data store lists the stocks.',
    ],
    notificationKind: 'lab_alert',
    adminOnly: true,
    returnNotice: 'The market store’s prices match Alpaca’s again',
    definition: notifyOnly('store_bars_differing', 'gt', '0'),
  },
  {
    key: 'outlook_own_bars',
    name: 'Outlook run without the market store',
    description:
      'The 9:10 index outlook used the companion’s own daily bars, because the market store’s update for the session before was not finished or the store could not be read. The numbers were made on time; the reason is below and in the run’s record.',
    scope: 'system',
    watches: 'Watches the index outlook’s 9:10 run, when its numbers arrive (admin only).',
    inventory: 'N894',
    notificationKind: 'lab_alert',
    adminOnly: true,
    returnNotice: 'The outlook run reads the market store again',
    definition: notifyOnly('outlook_own_bars', 'gte', '1'),
  },
  {
    key: 'store_update_late',
    name: 'Market store update not finished',
    description:
      'The Mac Studio had not finished the night’s update of its market store by 6:00 AM New York on a trading day, so it may lack the last session’s prices. What reads them there, such as the 9:10 AM index outlook and back tests, may use other prices or go without. It tries up to three times until 8:00 AM. Check that the Mac Studio is on, online and logged in; Admin › Market data store shows what it last reported.',
    scope: 'system',
    watches:
      'Watches the Mac Studio’s market store from 6:00 AM New York on trading days (admin only).',
    inventory: 'N892',
    notificationKind: 'lab_alert',
    adminOnly: true,
    returnNotice: 'The market store’s nightly update has finished',
    definition: notifyOnly('store_update_late', 'gte', '1'),
  },
  {
    key: 'options_sit_out_spread',
    name: 'Options sat out as too wide to trade',
    description:
      'An options run keeps sitting out because every strike near its target is too wide or too old to trade. It keeps running; a wider spread limit or another underlying may suit it better.',
    scope: 'run',
    watches: 'Watches each running options strategy.',
    inventory: '1.7',
    notificationKind: 'option_sit_outs',
    definition: notifyOnly('sit_out_spread_days', 'gte', '3'),
  },
  {
    key: 'options_sit_out_iv',
    name: 'Options sat out on the IV gate',
    description:
      "An options run keeps sitting out because its underlying's IV percentile is unknown or below the run's gate. It keeps running and opens once the reading is at or above the gate.",
    scope: 'run',
    watches: 'Watches each running options strategy.',
    inventory: '1.8',
    notificationKind: 'option_sit_outs',
    definition: notifyOnly('sit_out_iv_days', 'gte', '3'),
  },
  {
    key: 'connection_down',
    name: 'Broker platform or data feed not responding',
    description:
      'A broker platform or data feed you turned on failed its health check. Its strategies may pause on their own if the outage lasts.',
    scope: 'account',
    watches: 'Watches each of your broker platforms and data feeds.',
    inventory: '1.9',
    notificationKind: 'disconnect',
    definition: notifyOnly('connection_down', 'gte', '1'),
  },
  {
    key: 'rebalance_stuck',
    name: 'State-machine rebalance stuck',
    description:
      'A move between states did not finish within 5 trading days. Holdings stay as they are until the next switch.',
    scope: 'run',
    watches: 'Watches each running state-machine strategy.',
    inventory: '2.7',
    notificationKind: 'triggered',
    definition: notifyOnly('rebalance_stuck', 'gte', '1'),
  },
  {
    key: 'rebalance_unfinished',
    name: 'State-machine rebalance unfinished',
    description:
      'An attempt to move to a new state ended with holdings still off target (an order expired or filled only in part). Names the holding vs the target and when the next attempt runs. Opens on the first unfinished attempt.',
    scope: 'run',
    watches: 'Watches each running state-machine strategy.',
    inventory: 'N647',
    notificationKind: 'triggered',
    definition: notifyOnly('rebalance_unfinished', 'gte', '1'),
  },
];

const AUTO_RESUME_TERMS =
  'Resumes on its own once the cause has been clear for 30 s, waiting 1, then 3, then 10 minutes between tries, at most 3 times a New York day; after that a person resumes it.';

/** Group 2 of the approved inventory (step 5; N614): the safety pauses, as rules judged in code. */
export const CODE_RULES: readonly SeedRule[] = [
  {
    key: 'broker_silent',
    name: 'Broker silent',
    description:
      "The broker stopped answering the run's calls. The run pauses because its orders and positions can't be checked; positions stay open.",
    scope: 'run',
    watches: 'Watches each running strategy, every pass.',
    inventory: '2.1',
    notificationKind: 'disconnect',
    codeDriven: { editable: 'duration', resumeTerms: AUTO_RESUME_TERMS },
    definition: {
      notify: null,
      hard: {
        conditions: [{ reading: 'broker_silent', op: 'gte', value: '1' }],
        durationSec: 60,
      },
      consequence: 'pause_runs',
      autoClose: true,
    },
  },
  {
    key: 'broker_throttled',
    name: 'Alpaca throttling',
    description:
      "Alpaca keeps refusing the key's requests as over its limit. The run pauses so it doesn't act on old answers; positions stay open.",
    scope: 'run',
    watches: 'Watches each running strategy, every pass.',
    inventory: '2.2',
    notificationKind: 'disconnect',
    codeDriven: { editable: 'duration', resumeTerms: AUTO_RESUME_TERMS },
    definition: {
      notify: null,
      hard: {
        conditions: [{ reading: 'broker_throttled', op: 'gte', value: '1' }],
        durationSec: 300,
      },
      consequence: 'pause_runs',
      autoClose: true,
    },
  },
  {
    key: 'prices_stale',
    name: 'Prices stale',
    description:
      "A price the run's rules watch is older than the strategy's own stale-data setting. Orders on it are refused meanwhile; nothing is paused yet.",
    scope: 'run',
    watches: 'Watches each running strategy, every pass.',
    inventory: '2.3',
    notificationKind: 'stale_data',
    codeDriven: {
      editable: 'none',
      resumeTerms: 'Closes on its own once prices have been current for 30 s.',
    },
    definition: {
      notify: { conditions: [{ reading: 'prices_stale', op: 'gte', value: '1' }] },
      hard: null,
      consequence: 'pause_runs',
      autoClose: true,
    },
  },
  {
    key: 'prices_lost',
    name: 'Live prices lost',
    description:
      "Prices the run's rules watch stayed stale past the strategy's own stale-data setting. The run pauses; positions stay open.",
    scope: 'run',
    watches: 'Watches each running strategy, every pass.',
    inventory: '2.4',
    notificationKind: 'disconnect',
    codeDriven: { editable: 'duration', resumeTerms: AUTO_RESUME_TERMS },
    definition: {
      notify: null,
      hard: {
        conditions: [{ reading: 'prices_stale', op: 'gte', value: '1' }],
        durationSec: 60,
      },
      consequence: 'pause_runs',
      autoClose: true,
    },
  },
  {
    key: 'account_feeds_stopped',
    name: 'Every feed for an account stopped',
    description:
      "The account's primary data feed and every fallback stopped sending current prices. Every running run on the account pauses; positions stay open.",
    scope: 'account',
    watches: 'Watches each of your broker accounts’ data feeds.',
    inventory: '2.5',
    notificationKind: 'disconnect',
    codeDriven: {
      editable: 'none',
      resumeTerms:
        'Closes once a feed sends current prices again; the paused runs stay paused until you resume them.',
    },
    definition: {
      notify: null,
      hard: { conditions: [{ reading: 'feeds_stopped', op: 'gte', value: '1' }] },
      consequence: 'pause_runs',
      autoClose: true,
    },
  },
  {
    key: 'account_daily_loss',
    name: 'Account daily loss limit',
    description:
      "The account's loss today reached its own daily loss limit. New entries on the account are held for the rest of the New York day; exits keep working and positions stay.",
    scope: 'account',
    watches: 'Watches each of your broker accounts with a daily loss limit.',
    inventory: '2.6',
    notificationKind: 'risk_pause',
    codeDriven: {
      editable: 'none',
      resumeTerms: 'The hold ends with the New York day; runs keep running and their exits work.',
    },
    definition: {
      notify: null,
      hard: { conditions: [{ reading: 'daily_loss_reached', op: 'gte', value: '1' }] },
      consequence: 'hold_entries',
      autoClose: false,
    },
  },
  {
    // N781 (spec Dec 18 P1-2): the account's own maximum drawdown from its high-water mark.
    key: 'account_drawdown',
    name: 'Account maximum drawdown',
    description:
      'The account fell from its high-water mark by its own maximum drawdown. New entries on the account are held until you release the hold; exits keep working and positions stay.',
    scope: 'account',
    watches: 'Watches each of your broker accounts with a maximum drawdown.',
    inventory: '2.6',
    notificationKind: 'risk_pause',
    codeDriven: {
      editable: 'none',
      resumeTerms:
        'Held until you release it in Settings › Trading platforms and accounts; runs keep running and their exits work.',
    },
    definition: {
      notify: null,
      hard: { conditions: [{ reading: 'drawdown_reached', op: 'gte', value: '1' }] },
      consequence: 'hold_entries',
      autoClose: false,
    },
  },
];

export const seedRuleFor = (key: string): SeedRule | undefined =>
  SEED_RULES.find((r) => r.key === key) ?? CODE_RULES.find((r) => r.key === key);

/** Every rule a person is seeded with: the engine's and those judged in code. */
export const ALL_SEED_RULES: readonly SeedRule[] = [...SEED_RULES, ...CODE_RULES];

function compare(value: Decimal, op: RuleOp, threshold: Decimal): boolean {
  switch (op) {
    case 'gt':
      return value.gt(threshold);
    case 'gte':
      return value.gte(threshold);
    case 'lt':
      return value.lt(threshold);
    case 'lte':
      return value.lte(threshold);
  }
}

/** Whether every comparison holds now; undefined when a reading it needs is unknown. */
export function setMatchesNow(
  set: ConditionSet | null,
  readings: RuleReadings,
): boolean | undefined {
  if (!set || set.conditions.length === 0) return false;
  let all = true;
  for (const c of set.conditions) {
    const v = readings[c.reading];
    if (v === undefined) return undefined;
    if (!compare(new Decimal(v), c.op, new Decimal(c.value))) all = false;
  }
  return all;
}

/** The readings a rule needs, both sets together. */
export function readingsUsed(def: AlertRuleDefinition): RuleReading[] {
  const out = new Set<RuleReading>();
  for (const s of [def.notify, def.hard]) for (const c of s?.conditions ?? []) out.add(c.reading);
  return [...out];
}

/** What the engine stores per rule and subject (§3). */
export interface RuleState {
  band: RuleBand;
  /** Since when each set has matched without a break, epoch ms. */
  notifySince?: number | undefined;
  hardSince?: number | undefined;
  /** A person dismissed the Notification; it re-arms after None twice in a row. */
  dismissed: boolean;
  noneStreak: number;
  /** The rule's incident still open for this subject, with its band. */
  open?: { incidentId: string; band: IncidentBand } | undefined;
  /** The last incident, so a dismissed one can re-open in place when it escalates. */
  lastIncidentId?: string | undefined;
}

export type RuleAction =
  | { kind: 'none' }
  | { kind: 'open'; band: IncidentBand }
  | { kind: 'reopen'; incidentId: string; band: 'hard' }
  | { kind: 'escalate'; incidentId: string }
  | { kind: 'auto_close'; incidentId: string };

export type RuleStep =
  | { kind: 'skip'; missing: RuleReading[] }
  | { kind: 'judged'; band: RuleBand; state: RuleState; action: RuleAction };

/**
 * One evaluation (§5). Unknown readings change nothing. A Hard error never
 * closes on its own unless the rule auto-closes; a Notification a person
 * dismissed stays quiet until the band has been None twice in a row, but a
 * crossing into the Hard set re-opens it as a Hard error at once.
 */
export function ruleStep(
  def: AlertRuleDefinition,
  state: RuleState,
  readings: RuleReadings,
  now: number,
): RuleStep {
  const missing = readingsUsed(def).filter((r) => readings[r] === undefined);
  if (missing.length > 0) return { kind: 'skip', missing };
  const n = setMatchesNow(def.notify, readings) === true;
  const h = setMatchesNow(def.hard, readings) === true;
  const notifySince = n ? (state.notifySince ?? now) : undefined;
  const hardSince = h ? (state.hardSince ?? now) : undefined;
  const held = (since: number | undefined, set: ConditionSet | null) =>
    since !== undefined && now - since >= (set?.durationSec ?? 0) * 1000;
  const band: RuleBand = held(hardSince, def.hard)
    ? 'hard'
    : held(notifySince, def.notify)
      ? 'notification'
      : 'none';
  const noneStreak = band === 'none' ? state.noneStreak + 1 : 0;
  const dismissed = state.dismissed && noneStreak < REARM_EVALUATIONS;
  const next: RuleState = { ...state, band, notifySince, hardSince, noneStreak, dismissed };

  let action: RuleAction = { kind: 'none' };
  const open = state.open;
  if (open) {
    if (open.band === 'notification' && band === 'hard') {
      action = { kind: 'escalate', incidentId: open.incidentId };
      next.open = { incidentId: open.incidentId, band: 'hard' };
    } else if (band === 'none' && def.autoClose) {
      action = { kind: 'auto_close', incidentId: open.incidentId };
      next.open = undefined;
    }
  } else if (band === 'hard') {
    // Escalation beats dismissal: a dismissed Notification re-opens as a Hard error.
    action =
      state.dismissed && state.lastIncidentId
        ? { kind: 'reopen', incidentId: state.lastIncidentId, band: 'hard' }
        : { kind: 'open', band: 'hard' };
    next.dismissed = false;
  } else if (band === 'notification' && !dismissed) {
    action = { kind: 'open', band: 'notification' };
  }
  return { kind: 'judged', band, state: next, action };
}

/** Whether a Hard error's conditions still hold on these readings (resolve refusal, §5). */
export function hardStillHolds(def: AlertRuleDefinition, readings: RuleReadings): boolean {
  return setMatchesNow(def.hard, readings) === true;
}

const OP_TEXT: Record<RuleOp, string> = {
  gt: 'over',
  gte: 'at least',
  lt: 'under',
  lte: 'at most',
};

const num = (v: string) => new Decimal(v).toDecimalPlaces(2);
const usd = (v: string) => `$${num(v).toNumber().toLocaleString('en-US', TWO_DECIMALS)}`;

/** A threshold or reading in its unit: "80%", "$1,200", "3 days". */
export function readingValueText(reading: RuleReading, v: string): string {
  switch (RULE_READING_TEXT[reading].unit) {
    case 'pct':
      return `${pctNumber(Number(v))}%`;
    case 'usd':
      return usd(v);
    case 'days': {
      const n = twoDecimalsPlain(num(v).toNumber());
      return `${n} ${n === '1' ? 'day' : 'days'}`;
    }
    case 'minutes':
      return `${Math.floor(Number(v)).toLocaleString('en-US')} min`;
    case 'bars': {
      const n = Math.floor(Number(v));
      return `${n.toLocaleString('en-US')} ${n === 1 ? 'bar' : 'bars'}`;
    }
    case 'flag':
      return new Decimal(v).gte(1) ? 'yes' : 'no';
  }
}

/** A flag condition in words: true when 1 meets it and 0 does not, and the reverse. */
function flagText(c: RuleCondition, info: ReadingInfo): string {
  const t = new Decimal(c.value);
  const one = compare(new Decimal(1), c.op, t);
  const zero = compare(new Decimal(0), c.op, t);
  if (one && !zero) return info.whenSet ?? `${info.name}`;
  if (zero && !one) return `not: ${info.whenSet ?? info.name}`;
  return `${info.lead} ${OP_TEXT[c.op]} ${c.value}`;
}

function conditionText(c: RuleCondition): string {
  const info = RULE_READING_TEXT[c.reading];
  if (info.unit === 'flag') return flagText(c, info);
  if (info.whenAny && c.op === 'gt' && new Decimal(c.value).isZero()) return info.whenAny;
  return `${info.lead} ${OP_TEXT[c.op]} ${readingValueText(c.reading, c.value)}`;
}

/** "invested is over 80% and books are over 150%" (§3, plain language). */
export function conditionSetText(set: ConditionSet | null): string | null {
  if (!set || set.conditions.length === 0) return null;
  const words = set.conditions.map(conditionText).join(' and ');
  const d = set.durationSec ?? 0;
  return d > 0 ? `${words} for at least ${durationWords(d)}` : words;
}

function durationWords(sec: number): string {
  if (sec % 3600 === 0) return `${sec / 3600} h`;
  if (sec % 60 === 0) return `${sec / 60} min`;
  return `${sec} s`;
}

function shownReading(r: RuleReading, v: string): string {
  const info = RULE_READING_TEXT[r];
  switch (info.unit) {
    case 'pct':
      return `${readingValueText(r, v)} ${info.name}`;
    case 'usd':
    case 'minutes':
    case 'bars':
      return `${readingValueText(r, v)} ${info.name}`;
    case 'days':
      return `${readingValueText(r, v)} ${info.name.replace(/^days /, '')}`;
    case 'flag':
      return info.shown
        ? info.shown[new Decimal(v).gte(1) ? 0 : 1]
        : `${info.name}: ${readingValueText(r, v)}`;
  }
}

/** "85% invested and 160% books" for the readings a rule uses. */
export function readingsText(def: AlertRuleDefinition, readings: RuleReadings): string {
  return readingsUsed(def)
    .map((r) =>
      readings[r] === undefined
        ? `${RULE_READING_TEXT[r].name} unknown`
        : shownReading(r, readings[r]),
    )
    .join(' and ');
}

/**
 * How old broker figures may be before a reading from them is unknown (§2):
 * two poll intervals, 10 minutes in the regular session and 30 outside it.
 */
export function brokerFiguresStaleAfterMs(inSession: boolean): number {
  return inSession ? 10 * 60_000 : 30 * 60_000;
}
