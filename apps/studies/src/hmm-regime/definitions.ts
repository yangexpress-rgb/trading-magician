import { createHash } from 'node:crypto';

/**
 * Frozen definitions of the HMM regime filter study (spec v1 as amended by v1.1). Every number
 * the study uses lives here and nowhere else: `definitionsHash()` is the sha256 of the canonical
 * JSON of DEFINITIONS, and the runner refuses stage 2 unless `frozen.json` holds that hash. A
 * change to any value after the freeze is a new version and a new trial.
 *
 * Spec v1: https://drive.google.com/file/d/1zyySDli3WFg_qEkRKoEPTsCIRupLTKPX/view
 * Amendment v1.1: https://drive.google.com/file/d/15CgzXvEFtHJpug2oB3lhv7N6cIg5cNvE/view
 */

/** The last day the study may read. Everything after it is sealed. */
export const LAST_DAY = '2024-12-31';
/** The first sealed day. */
export const SEALED_FROM = '2025-01-02';

export const DEFINITIONS = {
  version: 'hmm-regime 1.1',
  sample: {
    // v3b's 12-1 return reads the close 252 sessions back, and the store's stock bars start on
    // 2016-01-04, so 2017-01-03 is the first close it can decide on.
    from: '2017-01-03',
    to: LAST_DAY,
    sealedFrom: SEALED_FROM,
  },
  model: {
    // Rows: SPX sessions with a VIX close. A session without one is no row; the switch then keeps
    // its value.
    inputs: ['SPX 1-session log return (index close)', 'natural log of the VIX close'],
    trainFrom: '1990-01-02',
    states: 2,
    // Fitted beside it for description only: it can pass or fail nothing.
    describedStates: 3,
    standardise: 'mean and sample standard deviation (ddof 1) of the training window only',
    covariance: 'full, in standardised units',
    varianceFloor: 0.0001, // added to each diagonal term at every M-step, standardised units
    refit: 'first session of each calendar year, on rows through the prior session',
    firstFitYear: 2016, // 2016 only settles the switch before the sample starts
    starts: 20,
    seeds: 'mulberry32 seeded 1 to 20',
    start: {
      means: 'distinct random training rows',
      covariance: 'the training window covariance',
      stay: [0.8, 0.99], // each state's chance to stay, uniform in this range; the rest shared evenly
      initial: 'even',
    },
    stop: { maxIterations: 2000, gain: 0.0001 }, // total log likelihood gain of one EM step
    best: 'highest training log likelihood; a tie goes to the lower seed',
    stress: 'the state with the larger SPX return variance',
    probability:
      'filtered: forward pass from the first training row through session t with the parameters of the fit in force on t; never smoothed',
  },
  switch: { on: 0.7, off: 0.3, initial: 'calm before the first session of firstFitYear' },
  // The rule is checked at session t's close and fills at the next open; it reads the switch as it
  // stood after session t-1.
  lagSessions: 1,
  lookahead: {
    dates: 60,
    seed: 20261225,
    from: '2017-01-03',
    tolerance: 0, // p_stress and the switch must be identical on every session up to the cut
  },
  stage1: { minEntriesInStress: 30, minSpellsWithEntries: 5 },
  backtest: {
    engine: '@tm/backtest runWorkPackage, daily bars from the Mac Studio market store',
    strategy: 'S00402 version 6 (v3b)',
    strategyHash: 'd0045507198c409de3d0f863f3282638d6a3d81e6aaf1e028d8a600285812daf',
    initialCapital: '10000',
    slippageBps: '5',
    commissionPerShare: '0',
    commissionMin: '0',
    maxVolumePct: '10',
    borrowRatePct: '1',
    adjustment: 'split_and_dividend',
  },
  data: {
    members:
      'S&P 500 members on each day, from the store; a member without an app instrument is left out and counted',
    bars: "Alpaca's split- and dividend-adjusted daily bars as the store holds them, opening auctions included",
    // Tickers whose bars are not the S&P 500 member's (Alpaca serves the ticker's present owner).
    leftOut: ['PARA', 'STI'],
    // The same, for the memberships that ended by a day: CTRA was Contura Energy until 2021, while
    // the member (Cabot Oil & Gas, now Coterra) traded as COG.
    leftOutUntil: { CTRA: '2021-10-04' },
    // A ticker's bars are cut where it did not trade for more than this many sessions (the engine's
    // own long gap): what follows may be another company. Alpaca fills such a time with bars of no
    // volume, which count as no bars. Each membership keeps the part that holds most of its days,
    // and two memberships on different parts are two stocks.
    maxGapSessions: 20,
    // A close that moves by more than this factor in one session is a spin-off, merger or exchange
    // of shares the prices are not adjusted for. The membership goes on as a new stock from there,
    // so no return reads across it and no holding is carried through it.
    maxCloseMove: 3,
  },
  arms: {
    A: 'no market gate',
    B: "v3a's gate as stored in S00401: SPY close > SMA200",
    C: "v3b's gate (incumbent): SPY close >= 1.05 x SMA200",
    D: 'HMM only: not in stress at t-1',
    E: "v3b's gate and not in stress at t-1 (candidate)",
    F: "v3b's gate and VIX close < 25 at t-1",
  },
  vixGate: 25,
  placebo: {
    runs: 1000,
    fallbackRuns: 200, // when 1,000 engine runs are too slow
    // The switch values that the sample's decisions read, rotated by the same random number of
    // sessions, wrapping round; drawn without repeats, at least minShift from no shift both ways.
    minShift: 60,
    seed: 4021,
  },
  passRule: {
    drawdownCut: 0.2, // 1. E's maximum drawdown at least 20% smaller than C's (relative)
    profitKept: 0.9, // 2. E's net profit at least 90% of C's
    placeboPercentile: 0.95, // 3. E's net return / maximum drawdown at or above this quantile (nearest rank)
    beatsF: true, // 4. E's net return / maximum drawdown above F's
    context: ['A', 'B', 'D'],
  },
} as const;

/** JSON with sorted keys and no spaces, as the volume-profile study's freeze has it. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

export const sha256 = (text: string | Uint8Array) =>
  createHash('sha256').update(text).digest('hex');

export const definitionsHash = () => sha256(canonical(DEFINITIONS));
