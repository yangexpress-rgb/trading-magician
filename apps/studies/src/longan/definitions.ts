/**
 * Longan/Brooks mechanical core, v2 test, Track A (daily). Spec: Drive
 * 1qJEQH1zx3nFfOdFVKXkW528nROAfaUvV (Dec 30 2026); review and the owner's choice of a Studio study
 * script: Drive 1LyVZuFwor9bh0xZ5rEVZgP8-19s-tLqWMJdIsDKa7lM, card answered Dec 31 2026 04:34 UTC.
 *
 * Numbers marked INVENTED are the spec's own proxies: the method states none.
 */

export const RULES = {
  /** EMA on the traded bar (§3). His wording varies 20/21; the spec picks 20. */
  emaPeriod: 20,
  /** §3.3 strong leg: at least this many bars in a row whose low stays above the EMA. INVENTED. */
  legMinBars: 10,
  /** §3.3 the pullback must test the EMA: a low at or below EMA × this. INVENTED. */
  emaTestBand: 1.01,
  /** §3.3 (b): a close below EMA − this × ATR(atrPeriod) ends the setup. INVENTED. */
  atrPeriod: 14,
  sliceAtrs: 1,
  /** §3.3 (a): a strong bear bar closes in the bottom share of its range with at least this body. INVENTED. */
  bearCloseShare: 0.25,
  bearBodyShare: 0.6,
  /** §3.4 candidate signal bar: a bull bar closing in the top share of its range. INVENTED. */
  signalCloseShare: 0.5,
  /** One tick. */
  tick: 0.01,
  /** §3.2 regime gate: SPY and QQQ both below a falling EMA(21) (today < 5 bars ago) stops entries. */
  regimeEma: 21,
  regimeSlopeBars: 5,
  /** §3.2: no new entries after a VIX close at or above this. */
  vixMax: 30,
  /** §3.7: the share closed at the first target. */
  firstTargetShare: 1 / 3,
  /** §3.7 variant C: the first target at this many R. */
  targetR: 2,
} as const;

/** The pool (§3.1): the campaign chassis, S&P 500 ranked by 12-1 month return, top 20%. */
export const POOL_PERCENT = 20;

/** Every draft: which signals enter, and how a position leaves. */
export type EntryRule = 'H2' | 'H1orH2';
/**
 * - scale: 1/3 closes at the prior strong leg's high, the rest on the exit rules (§3.7).
 * - scale2R: as scale, the first target at entry + 2R (variant C).
 * - allAtSignal: everything on the exit rules only (Q2 fallback b).
 * - allAtTarget: everything at the leg-high target, or on the exit rules first (Q2 fallback a).
 */
export type ExitRule = 'scale' | 'scale2R' | 'allAtSignal' | 'allAtTarget';

export interface Draft {
  id: string;
  label: string;
  entry: EntryRule;
  exit: ExitRule;
  /** Chassis capital, $. */
  capital: number;
}

/** The campaign chassis' capital (the Granville rows) and one large enough to split a pick in thirds. */
export const CHASSIS_CAPITAL = 10_000;
export const SPLIT_CAPITAL = 100_000;

export const DRAFTS: readonly Draft[] = [
  {
    id: 'A1',
    label: 'H2 only, 1/3 at the leg high',
    entry: 'H2',
    exit: 'scale',
    capital: SPLIT_CAPITAL,
  },
  {
    id: 'A2',
    label: 'H1 or H2, 1/3 at the leg high',
    entry: 'H1orH2',
    exit: 'scale',
    capital: SPLIT_CAPITAL,
  },
  { id: 'A3', label: 'H2 only, 1/3 at 2R', entry: 'H2', exit: 'scale2R', capital: SPLIT_CAPITAL },
  {
    id: 'A1-sig',
    label: 'H2 only, all on the exit rules',
    entry: 'H2',
    exit: 'allAtSignal',
    capital: CHASSIS_CAPITAL,
  },
  {
    id: 'A1-tgt',
    label: 'H2 only, all at the leg high',
    entry: 'H2',
    exit: 'allAtTarget',
    capital: CHASSIS_CAPITAL,
  },
  {
    id: 'A2-sig',
    label: 'H1 or H2, all on the exit rules',
    entry: 'H1orH2',
    exit: 'allAtSignal',
    capital: CHASSIS_CAPITAL,
  },
  {
    id: 'A2-tgt',
    label: 'H1 or H2, all at the leg high',
    entry: 'H1orH2',
    exit: 'allAtTarget',
    capital: CHASSIS_CAPITAL,
  },
  {
    id: 'A1-sig-100k',
    label: 'A1-sig at $100,000 (capital bridge)',
    entry: 'H2',
    exit: 'allAtSignal',
    capital: SPLIT_CAPITAL,
  },
];

/** The campaign's calendar windows, as S00511's stored runs used them. */
export const WINDOWS = [
  { year: 2022, from: '2022-01-01', to: '2023-01-01' },
  { year: 2023, from: '2023-01-01', to: '2024-01-01' },
  { year: 2024, from: '2024-01-01', to: '2025-01-01' },
  { year: 2025, from: '2025-01-01', to: '2026-01-01' },
  { year: 2026, from: '2025-12-30', to: '2026-12-29' },
] as const;

/** The last day the study reads. */
export const LAST_DAY = '2026-12-29';
/** The first day the load asks for: 13 months of ranking and a 200-day average before 2022. */
export const FIRST_DAY = '2020-09-01';

/** S00511 version 2's stored runs (staging, Mac Studio, store v55), for the chassis check. */
export const S00511_RUNS = [
  {
    year: 2022,
    run: 'c3fe0beb-18d9-4c5e-9d6c-fbdd760d7b19',
    netReturnPct: -6.81,
    maxDrawdownPct: 18.42,
    trades: 105,
  },
  {
    year: 2023,
    run: 'ff39b66f-331b-4e72-ad06-ae96d9882c80',
    netReturnPct: 12.69,
    maxDrawdownPct: 8.49,
    trades: 84,
  },
  {
    year: 2024,
    run: '229cc7c5-f2ab-43ea-9664-02493556222d',
    netReturnPct: 5.05,
    maxDrawdownPct: 3.81,
    trades: 29,
  },
  {
    year: 2025,
    run: 'f7973133-3d63-4471-b33f-729d50e4fa77',
    netReturnPct: 10.34,
    maxDrawdownPct: 10.87,
    trades: 61,
  },
  {
    year: 2026,
    run: '720a94ef-f60c-4e6e-a671-437f758179e5',
    netReturnPct: 2.81,
    maxDrawdownPct: 15.91,
    trades: 56,
  },
] as const;

export const BACKTEST = {
  adjustment: 'split_and_dividend',
  slippageBps: '5',
  commissionPerShare: '0',
  commissionMin: '0',
  maxVolumePct: '10',
  borrowRatePct: '1',
} as const;
