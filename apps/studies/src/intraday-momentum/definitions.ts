/**
 * Intraday momentum study (research named list v2, frozen by the owner at 11:26 NY Jan 1 2027,
 * Drive 132cXphotaAEBFDJNwyLpQfj8eKmP7Zj7; rules in section 3 of the review, Drive
 * 1_v0qmKRD8UFWcdRuw8MAe0Y3-oP5TqM7xC6emHv1YgI, with the list's section 2 changes): every fixed
 * number the study uses, declared before any real run.
 *
 * Tries: A1-SPY, A1-QQQ, A1-TLT (late-day momentum) and A2 (Zarattini, Aziz and Barbon's
 * "Beat the Market" on SPY at 1x, a replication only). The TQQQ line and the 4x line are
 * descriptions without a verdict. 2025 onward stays sealed.
 */

export const DEFINITIONS = {
  version: 'intraday-momentum 1.0',
  list: 'Drive 132cXphotaAEBFDJNwyLpQfj8eKmP7Zj7 (frozen 2027-01-01 11:26 NY)',
  /** The owner's one approved read: these funds' 1-minute and daily bars, and the VIX's closes. */
  symbols: ['SPY', 'QQQ', 'TLT', 'TQQQ'] as const,
  vix: { id: '6dacc9f2-b3d7-42aa-b602-026ec1192743', symbol: 'VIX' },
  load: {
    /** A2's 14-session lookback needs December 2015's minutes before the first window day. */
    minutesFrom: '2015-12-01',
    dailyFrom: '2015-11-02',
    to: '2024-12-31',
  },
  windows: {
    W1: { from: '2016-01-04', to: '2020-12-31' },
    W2: { from: '2021-01-04', to: '2024-12-31' },
  },
  sealedFrom: '2025-01-02',
  adjustment: 'split_and_dividend',
  /** Cost a side in basis points; the verdicts read the middle level. 5 is a reference line. */
  costsBps: { low: 0.5, middle: 1, high: 2, reference: 5 },
  a1: {
    /** The decision is this many minutes before the session's close (15:30, or 12:30 on half days). */
    minutesBeforeClose: 30,
    tries: [
      { name: 'A1-SPY', signal: 'SPY', trade: 'SPY' },
      { name: 'A1-QQQ', signal: 'QQQ', trade: 'QQQ' },
      { name: 'A1-TLT', signal: 'TLT', trade: 'TLT' },
    ],
    /** Declared in the list's 2.3: no verdict of its own, A1-QQQ's covers it. */
    descriptions: [{ name: 'A1-QQQ in TQQQ', signal: 'QQQ', trade: 'TQQQ', of: 'A1-QQQ' }],
  },
  a2: {
    symbol: 'SPY',
    /** Sessions behind each time of day's average move from the open. */
    lookbackSessions: 14,
    /** A time of day is read only when at least this many of those sessions have it. */
    minLookback: 10,
    firstCheckMinutes: 30,
    checkEveryMinutes: 30,
    /** The last check is this many minutes before the close (15:30, or 12:30 on half days). */
    lastCheckBeforeClose: 30,
    /** The 4x description line: 2% daily volatility target, leverage at most 4. */
    volTarget: 0.02,
    maxLeverage: 4,
    volSessions: 14,
  },
  control: { shuffles: 1000, percentile: 95, seed: 20270101 },
  /** Known-answer plant (review 5.5): the plant must be found, the no-effect copy must not. */
  plant: {
    /** A1 on real rows: the last half hours shuffled (no effect), then this much added on the signal's side. */
    a1Bps: 5,
    /**
     * A2 on synthetic SPY days over both windows' dates: minute moves with this SD; the planted
     * copy adds this drift a minute on the side of the day's move so far, the null copy none.
     */
    a2: { seed: 7, minuteSdBps: 5, gapSdBps: 30, driftBps: 0.5 },
    /**
     * Calibration: this many more nothing-planted copies a rule (other seeds); at most `maxAbove`
     * of them may come out above the control's 95th percentile (about 1 in 20 expected).
     */
    calibration: { copies: 20, maxAbove: 3 },
  },
} as const;

export type SymbolName = (typeof DEFINITIONS.symbols)[number];
export type WindowName = keyof typeof DEFINITIONS.windows;
export const WINDOWS = Object.keys(DEFINITIONS.windows) as WindowName[];
export type CostName = keyof typeof DEFINITIONS.costsBps;
export const COSTS = Object.keys(DEFINITIONS.costsBps) as CostName[];
