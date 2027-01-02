import { AUCTION_OPENS_WARNING, PRICE_ADJUSTMENTS, decimalString, shownPct } from '@tm/domain';
import { z } from 'zod';

/**
 * Back-test inputs (Design v1.0 §7.1). The defaults are the ones proposed for
 * §20 #5 and #6 on 2026-10-04; every one is editable on each run.
 */

export const BACKTEST_INTERVALS = ['1d', '1h', '5m', '1m'] as const;
export type BacktestInterval = (typeof BACKTEST_INTERVALS)[number];

/**
 * Longest range per run, in days (§20 #5). Sized first for Alpaca's free plan
 * (200 requests a minute, IEX history from mid-2020): five years of daily
 * bars, one of hourly, one month of 5-minute (N178, ADR 0063). On Algo Trader
 * Plus (SIP history from 2016, 10,000 requests a minute) they are eleven years
 * of daily bars (back to the feed's first day), three of hourly and six months
 * of 5-minute (N708, ADR 0196). The bar cap (`MAX_BACKTEST_BARS`) still
 * refuses a run too big for the worker's memory, whatever its range.
 */
export const MAX_RANGE_DAYS: Record<BacktestInterval, number> = {
  '1d': 11 * 366,
  '1h': 3 * 366,
  '5m': 184,
  // 1-minute runs (N945): one year, from the Studio's stored minutes or Alpaca's 1Min bars.
  '1m': 366,
};

/** Longest range each run interval allows, in words (N708). */
export const RANGE_LIMIT_WORDS: Record<BacktestInterval, string> = {
  '1d': '11 years',
  '1h': '3 years',
  '5m': '6 months',
  '1m': '1 year',
};

/** The longest look-back a new run opens with (N234): up to a year, a month for 5-minute bars. */
export const DEFAULT_LOOKBACK_MAX: Record<BacktestInterval, BacktestLookback> = {
  '1d': '1y',
  '1h': '1y',
  '5m': '1m',
  '1m': '1m',
};

/** How each run interval is named in text: "Daily bars", "a daily back test". */
export const BACKTEST_INTERVAL_NAMES: Record<BacktestInterval, string> = {
  '1d': 'Daily',
  '1h': 'Hourly',
  '5m': '5-minute',
  '1m': '1-minute',
};

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

/**
 * How far a run looks back from its end date (N234): the form picks an end
 * date (today by default) and one of these, and the run covers the period
 * before it. Months and years are calendar ones.
 */
/** N783: where a run's capital came from, in the order a run without an override looks. */
export const CAPITAL_SOURCES = [
  'override',
  'strategy',
  'allocation',
  'account',
  'default',
] as const;
export type CapitalSource = (typeof CAPITAL_SOURCES)[number];

export const BACKTEST_LOOKBACKS = [
  '1w',
  '2w',
  '1m',
  '3m',
  '6m',
  '1y',
  '2y',
  '3y',
  '5y',
  '10y',
] as const;
export type BacktestLookback = (typeof BACKTEST_LOOKBACKS)[number];

export const BACKTEST_LOOKBACK_NAMES: Record<BacktestLookback, string> = {
  '1w': '1 week',
  '2w': '2 weeks',
  '1m': '1 month',
  '3m': '3 months',
  '6m': '6 months',
  '1y': '1 year',
  '2y': '2 years',
  '3y': '3 years',
  '5y': '5 years',
  '10y': '10 years',
};

/** The first day of a run that ends on `to` and looks back `lookback`. */
export function lookbackStart(to: string, lookback: BacktestLookback): string {
  const [y, m, d] = to.split('-').map(Number) as [number, number, number];
  const amount = Number(lookback.slice(0, -1));
  const unit = lookback.slice(-1);
  if (unit === 'w') {
    const t = Date.UTC(y, m - 1, d) - amount * 7 * 86_400_000;
    return new Date(t).toISOString().slice(0, 10);
  }
  const months = unit === 'y' ? amount * 12 : amount;
  const target = new Date(Date.UTC(y, m - 1 - months, 1));
  // The same day of the month, or the month's last day (Mar 31 → Feb 28).
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

/** Whether a look-back fits the longest range a run interval allows. */
export function lookbackFits(
  to: string,
  lookback: BacktestLookback,
  interval: BacktestInterval,
): boolean {
  const days = (Date.parse(to) - Date.parse(lookbackStart(to, lookback))) / 86_400_000;
  return days <= MAX_RANGE_DAYS[interval];
}

/** A stock or ETF symbol as typed for a run's instruments (N235). */
/**
 * The first day Alpaca's feed has bars for (N456): runs over earlier dates
 * have nothing to trade on, so the form says so. The consolidated SIP feed
 * (N609) has history from the start of 2016; the free IEX feed had it only
 * from 2020-07-27.
 */
export const ALPACA_FIRST_DAY = '2016-01-04';

export const BACKTEST_SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
/** Most instruments a run can be narrowed to (N235): the whole S&P 500 fits. */
export const MAX_BACKTEST_SYMBOLS = 600;
const nonNegative = decimalString.refine((v) => Number(v) >= 0, 'Must be zero or more');

export const backtestInputsSchema = z
  .object({
    from: date,
    to: date,
    /** The period the form picked, kept to describe the run (N234); from/to are what run. */
    lookback: z.enum(BACKTEST_LOOKBACKS).optional(),
    /**
     * The strategy's own bar size (N233, ADR 0082): the server sets it from
     * the rules, whatever a request sends.
     */
    interval: z.enum(BACKTEST_INTERVALS),
    /**
     * Only these members of a group are tested (N235); absent tests the whole
     * group. Symbols, upper case.
     */
    symbols: z
      .array(z.string().regex(BACKTEST_SYMBOL, 'Use a symbol such as AAPL'))
      .min(1, 'Pick at least one instrument')
      .max(MAX_BACKTEST_SYMBOLS, `At most ${MAX_BACKTEST_SYMBOLS} instruments`)
      .optional(),
    initialCapital: decimalString.refine((v) => Number(v) >= 100, 'Start with at least 100'),
    /**
     * N783 (spec Dec 18 P1-4): where the capital came from. `override` is one sent for this run
     * only; otherwise the strategy's initial capital, its allocation on its account (the running
     * run's starting capital), the account's equity, or the $10,000 default. Absent on runs made
     * before it existed (they used the strategy's own, or the default).
     */
    capitalSource: z.enum(CAPITAL_SOURCES).optional(),
    /** Price basis for fills and valuation. Conditions keep their own adjustment. */
    adjustment: z.enum(PRICE_ADJUSTMENTS),
    slippageBps: nonNegative.refine((v) => Number(v) <= 500, 'At most 500 basis points'),
    commissionPerShare: nonNegative,
    commissionMin: nonNegative,
    /** Largest share of a bar's volume one order may take; the rest fills on later bars. */
    maxVolumePct: decimalString.refine((v) => Number(v) > 0 && Number(v) <= 100, '0–100'),
    /** Annual cost of borrowing shares sold short, charged daily on their value. */
    borrowRatePct: nonNegative.refine((v) => Number(v) <= 100, 'At most 100%'),
    /**
     * N928: when an options process checks its exits. Absent = intraday
     * (1-minute) where the Studio's store has 1-minute bars for the run, else daily.
     */
    optionsTiming: z.enum(['daily', 'intraday']).optional(),
    /**
     * N997 (ADR 0258, Strategy Tune 1a): keep a session-by-session trace. Only a rules run of
     * one traded asset on daily bars is traced; other runs ignore it.
     */
    trace: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.from > v.to) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'End date must be after the start' });
    }
    // The longest range depends on the strategy's own bars (N233), so the
    // server checks it once it has set them (`fitInputs`, ADR 0082).
  });
export type BacktestInputs = z.infer<typeof backtestInputsSchema>;

export const DEFAULT_BACKTEST_INPUTS: Omit<BacktestInputs, 'from' | 'to'> = {
  interval: '1d',
  initialCapital: '100000',
  adjustment: 'split_and_dividend',
  slippageBps: '5',
  commissionPerShare: '0',
  commissionMin: '0',
  maxVolumePct: '10',
  borrowRatePct: '1',
};

/** The assumptions shown beside every result (§7.3). */
/** Whether a run's bars opened at the official opening auction (N663): its data warnings say so. */
export const usedAuctionOpens = (warnings: readonly string[]) =>
  warnings.some((w) => w === AUCTION_OPENS_WARNING || w.endsWith(`: ${AUCTION_OPENS_WARNING}`));

/**
 * The no-leverage rule as the engine enforces it (N728): checked when an order
 * is decided, counting opening orders not yet filled, and again at the fill.
 */
export const NO_LEVERAGE_ASSUMPTION =
  'No leverage: an opening order is rejected when what is held, plus opening orders decided but not yet filled, plus this order would exceed the strategy equity; at the fill it is cut to the equity left after what is held';
/** The sentence before N728, for comparing older results. */
export const NO_LEVERAGE_ASSUMPTION_BEFORE_N728 =
  'Orders that would take gross exposure above account equity are rejected (no leverage)';

export function describeAssumptions(
  inputs: BacktestInputs,
  notes: { auctionOpens?: boolean } = {},
): string[] {
  const commission =
    Number(inputs.commissionPerShare) === 0 && Number(inputs.commissionMin) === 0
      ? 'No commission'
      : `Commission ${inputs.commissionPerShare} per share, at least ${inputs.commissionMin} per fill`;
  return [
    `${BACKTEST_INTERVAL_NAMES[inputs.interval]} bars from ${inputs.from} to ${inputs.to}, starting with ${inputs.initialCapital}`,
    ...(inputs.symbols
      ? [
          `Only ${inputs.symbols.length === 1 ? 'this member' : `these ${inputs.symbols.length} members`} of the group: ${inputs.symbols.slice(0, 20).join(', ')}${inputs.symbols.length > 20 ? '…' : ''}`,
        ]
      : []),
    'Conditions are checked when each bar closes, using only bars that have closed',
    'Orders decided while the market is closed wait for the next regular session',
    notes.auctionOpens
      ? `Market orders fill at the next bar's open with ${inputs.slippageBps} bps of slippage; each day's first open is the official opening auction price (SIP auctions), or the first trade on a day without one; stops fill at the stop or a worse open, with the same slippage`
      : `Market orders fill at the next bar's open with ${inputs.slippageBps} bps of slippage; stops fill at the stop or a worse open, with the same slippage`,
    'Limit orders fill at the limit, or at a better open, once a later bar trades through it',
    'Bars do not show whether the high or the low came first, so a bar that reaches both a stop and a limit is resolved by these rules',
    `Each fill takes at most ${shownPct(inputs.maxVolumePct)}% of a bar's volume; the rest stays working`,
    commission,
    `Short positions pay ${shownPct(inputs.borrowRatePct)}% a year in borrow cost; borrow is always available`,
    NO_LEVERAGE_ASSUMPTION,
    `Fills and valuation use ${inputs.adjustment === 'none' ? 'unadjusted' : inputs.adjustment === 'split_only' ? 'split-adjusted' : 'split- and dividend-adjusted'} prices`,
    'An Entry condition that is already true when the test starts must turn false before it can fire',
    'Results are estimates, not guarantees',
  ];
}

/** The costs a bracket strategy pins (N1005). */
type BracketCosts = Pick<BacktestInputs, 'commissionPerShare' | 'commissionMin' | 'slippageBps'>;

/**
 * N1005 (ADR 0266, O1): a strategy with bracket execution runs at the costs its rules pin, not
 * the back test's own commission and slippage settings, so a change to the app's defaults can't
 * move the research baseline. Other strategies' inputs come back unchanged (the same object).
 */
export function pinnedBracketInputs<T extends BacktestInputs>(
  def: { bracket?: { costs: BracketCosts } | undefined } | undefined,
  inputs: T,
): T {
  const costs = def?.bracket?.costs;
  if (!costs) return inputs;
  return {
    ...inputs,
    commissionPerShare: costs.commissionPerShare,
    commissionMin: costs.commissionMin,
    slippageBps: costs.slippageBps,
  };
}
