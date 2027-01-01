/**
 * Synthetic 3x study (owner's decisions, Jan 1 2027): every fixed number the study uses.
 *
 * Synthetic QQQ, TQQQ and SQQQ are built from the Nasdaq-100 price index (FRED NASDAQ100, held
 * in the store as NDX) with each fund's fee and, for the leveraged funds, financing at the
 * 3-month T-bill (FRED DTB3) plus a spread. Dividends are left out (the price index has none).
 * They are checked against the real funds from 2016, then S00123 and S00127 run on them as they
 * are over 2000-2015, by year, with the 1, 2 and 3 day delays. It uses none of the eight tries.
 *
 * The before-the-close estimate (fill at the deciding close) runs on the real bars of 2016-2021
 * and 2021-2026 and is ONE of the eight declared tries.
 */

export const DEFINITIONS = {
  version: 'synthetic-3x 1.0',
  ids: {
    QQQ: 'bc367798-51df-4d52-b890-6601fe18180d',
    TQQQ: '3139958a-11e2-4a84-9424-df5b172fbb2a',
    SQQQ: '637455c5-73ad-4f45-9315-944f38c8dbcc',
    VIX: '6dacc9f2-b3d7-42aa-b602-026ec1192743',
  },
  /** The funds: daily leverage on the index and yearly fee (the funds' own prospectus figures). */
  funds: {
    QQQ: { leverage: 1, feePct: 0.2 },
    TQQQ: { leverage: 3, feePct: 0.84 },
    SQQQ: { leverage: -3, feePct: 0.95 },
  },
  /** Synthetic series start here, so 200-day averages and all-time highs are warm by 2000. */
  syntheticFrom: '1990-01-02',
  history: { from: '2000-01-03', to: '2015-12-31' },
  /** The spread over DTB3 is fitted on these years only; the later years test it. */
  fit: { from: '2016-01-04', to: '2020-12-31', spreadsPct: { min: 0, max: 3, step: 0.05 } },
  check: { from: '2016-01-04', to: '2026-12-31' },
  /** Proposed before looking (thread, 09:49 NY Jan 1). */
  tolerance: { dailyCorrelation: 0.995, yearlyPts: { QQQ: 1.5, TQQQ: 4, SQQQ: 4 } },
  /** Slice 0's windows, so the runs line up with the app's stored back tests. */
  windows: {
    A: { from: '2016-03-31', to: '2021-03-31' },
    B: { from: '2021-12-23', to: '2026-12-23' },
  },
  delays: [0, 1, 2, 3],
  backtest: {
    initialCapital: '100000',
    slippageBps: '5',
    commissionPerShare: '0',
    commissionMin: '0',
    maxVolumePct: '10',
    borrowRatePct: '1',
    adjustment: 'split_and_dividend',
  },
  /** Synthetic bars carry this volume, so no order is ever cut by the volume limit. */
  syntheticVolume: '1000000000000',
  /** App back tests of S00123 and S00127 on the real bars, for the check (slice 0 report). */
  appRuns: {
    S00127: {
      A: { run: 'ed1cb87b', returnPct: 276.15, maxDrawdownPct: 62.2 },
      B: { run: 'b6513a04', returnPct: 633.91, maxDrawdownPct: 47.7 },
    },
    S00123: {
      A: { run: 'f4599dd2', returnPct: 475.56, maxDrawdownPct: 33.2 },
      // 6ab42157 gave 613.73% on an older store; rerun on store v59 (Jan 1 2027, 10:1x NY).
      B: { run: 'b100d75a', returnPct: 621.94, maxDrawdownPct: 35.01 },
    },
  },
  /** A study run matches the app's when its return and drawdown are this close, in points. */
  appMatchPts: { returnPct: 1, maxDrawdownPct: 0.5 },
  fred: {
    url: 'https://api.stlouisfed.org/fred/series/observations',
    series: 'DTB3',
    from: '1989-01-01',
  },
} as const;

export type FundName = keyof typeof DEFINITIONS.funds;
export const FUNDS = Object.keys(DEFINITIONS.funds) as FundName[];
export type WindowName = keyof typeof DEFINITIONS.windows;
