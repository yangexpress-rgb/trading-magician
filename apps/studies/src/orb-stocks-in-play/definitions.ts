/**
 * Opening-range breakout on "stocks in play" (E1 of the research list v2; rules note v0.2,
 * Google Doc 1C69w_PVoU6Z-RDfQyOHUhAKNJsD9t1N7xb_yUcWpIQs, agreed by the owner at 14:09 NY
 * Jan 1 2027): every fixed number the study uses, declared before any real run.
 *
 * Source: Zarattini, Barbon and Aziz, "A Profitable Day Trading Strategy for the U.S. Equity
 * Market" (SFI 24-98), the 5-minute version with the top 20 by relative volume. Here on the
 * point-in-time S&P 500 members, 2016-2024. 2025 onward stays sealed. One try.
 */

export const ORB = {
  version: 'orb-stocks-in-play 1.0',
  note: 'Google Doc 1C69w_PVoU6Z-RDfQyOHUhAKNJsD9t1N7xb_yUcWpIQs (v0.2, agreed 2027-01-01 14:09 NY)',
  group: 'sp500',
  /** Split-adjusted only: the filters are dollar thresholds, and returns within a day are the same. */
  adjustment: 'split_only',
  load: {
    from: '2016-01-04',
    to: '2024-12-31',
    /** Calendar days read before a member's first day, for the 14-day averages. */
    dailyLeadDays: 45,
    minuteLeadDays: 35,
    /** Symbols read at once, each on its own read-only connection. */
    atOnce: 6,
  },
  windows: {
    W1: { from: '2016-01-04', to: '2020-12-31' },
    W2: { from: '2021-01-04', to: '2024-12-31' },
  },
  sealedFrom: '2025-01-02',
  /** The opening range: the first five 1-minute bars (9:30-9:35). */
  orMinutes: 5,
  /** Days behind the relative volume, the average volume and the ATR. */
  lookback: 14,
  minRelVol: 1,
  top: 20,
  filters: { minOpen: 5, minAvgVolume: 1_000_000, minAtr: 0.5 },
  /** The stop: this share of the 14-day ATR from the entry price. */
  stopAtr: 0.1,
  /** Main line (owner: 1x): 20 equal slots. */
  slot: 1 / 20,
  /** The paper's sizing, a description line only: 1% risk a trade, 4x at most in all. */
  paper: { riskPerTrade: 0.01, maxLeverage: 4, commissionPerShare: 0.0035 },
  /** Cost a side in basis points. The verdict reads `verdict`; the others are shown. */
  costsBps: { verdict: 5, low: 2, high: 10 },
  control: {
    /** Side flips by whole day. */
    flips: 1000,
    /** Random 20 names each day from those that pass the filters (relative volume not used). */
    randomDraws: 200,
    percentile: 95,
    seed: 20270101,
  },
  /** Coverage: more than this share of member-days missing in a year is said before any result. */
  coverageMaxMissing: 0.02,
  /** Member-days kept with their minutes for the independent recomputation (about 1 in this many). */
  sampleEvery: 5000,
  handCheck: 5,
  /** Known answer on synthetic names: planted breakouts close this far in the trade's favour. */
  plant: {
    seed: 11,
    names: 100,
    planted: 10,
    days: 250,
    minuteSdBps: 5,
    gapSdBps: 30,
    driftBps: 20,
    /** The planted copy must come within this of driftBps; the other within 3 standard errors of 0. */
    toleranceBps: 3,
    calibration: { copies: 20, maxAbove: 3 },
  },
} as const;

export type WindowName = keyof typeof ORB.windows;
export const WINDOWS = Object.keys(ORB.windows) as WindowName[];
export type CostName = keyof typeof ORB.costsBps | 'paperCommission';
export const COSTS: CostName[] = ['verdict', 'low', 'high', 'paperCommission'];
export type Reading = 'cautious' | 'other';
