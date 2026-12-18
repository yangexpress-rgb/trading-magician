import {
  STRATEGY_CATEGORIES,
  type CycleNow,
  type OptionStory,
  type StrategyCategory,
  type WheelCampaigns,
} from '@tm/domain';
import { z } from 'zod';

/**
 * Performance from reconciled fills and stored valuations (Design v1.0 §10,
 * §14.3; ADRs 0019 to 0021). Money is USD, as strings to two places;
 * percentages are strings to two places; dates are NYSE session dates.
 */

export const PERFORMANCE_ASSET_CLASSES = [
  'stock',
  'etf',
  'option',
  'future',
  'forex',
  'crypto',
] as const;

const many = <T extends z.ZodType>(item: T) =>
  z
    .union([item, z.array(item)])
    .transform((v) => (Array.isArray(v) ? v : [v]) as z.output<T>[])
    .optional();

/** Filters shared by /performance/summary, /timeseries and /trades. Repeat a key for several. */
export const performanceQuery = z
  .object({
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    accountId: many(z.uuid()),
    strategyId: many(z.uuid()),
    versionId: many(z.uuid()),
    instrumentId: many(z.uuid()),
    assetClass: many(z.enum(PERFORMANCE_ASSET_CLASSES)),
    /** Strategy type, Options or Stock-ETF (N413). */
    type: many(z.enum(STRATEGY_CATEGORIES)),
    mode: z.enum(['paper', 'live']).default('paper'),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: 'The start date must be on or before the end date',
    path: ['to'],
  });
export type PerformanceQuery = z.input<typeof performanceQuery>;

export interface PositionDifferenceDto {
  instrumentId: string;
  symbol: string;
  app: string;
  broker: string;
}

export interface BrokerDifferenceDto {
  accountId: string;
  accountName: string;
  sessionDate: string;
  appEquity: string | null;
  brokerEquity: string | null;
  /** Broker less app; null when the broker reports no equity. */
  equityDifference: string | null;
  /** Holdings that differ: those the app did not trade are "outside the app". */
  positions: PositionDifferenceDto[];
  /**
   * True when the close differs; false when it is listed only because the
   * broker's official close restated it (a day that came back to $0.00).
   */
  flagged: boolean;
  /**
   * O-013 (ADR 0149): provisional from the 4:00 pm read until the broker's
   * official close makes it final (`official`); `provisional_kept` when the
   * official close was missed; `at_close` for a broker without one;
   * `caught_up` / `missed` when the 4:00 pm read itself was missed (N624).
   */
  closeStatus: 'provisional' | 'final';
  closeSource: 'official' | 'provisional_kept' | 'at_close' | 'caught_up' | 'missed' | null;
  /** At an official close: the 4:00 pm read it replaced. */
  provisional: {
    asOf: string;
    appEquity: string | null;
    brokerEquity: string | null;
    /** Broker less app at the 4:00 pm read. */
    difference: string | null;
  } | null;
  /** The split (N539, N540): each side's cash and the difference (broker less app). */
  cash: { app: string | null; broker: string | null; difference: string | null };
  /** Broker less app on holdings: the equity difference less the cash difference. */
  holdingsDifference: string | null;
  /** Per instrument, at an official close; empty before the new rule. */
  lines: CloseLineDto[];
}

export interface CloseLineDto {
  instrumentId: string;
  symbol: string;
  appQuantity: string;
  appPrice: string | null;
  appValue: string;
  brokerQuantity: string;
  brokerPrice: string | null;
  brokerValue: string;
  /** Broker less app. */
  valueDifference: string;
}

export interface PerformanceSummaryDto {
  currency: 'USD';
  from: string | null;
  to: string | null;
  /** True when a strategy, version, instrument or asset class narrows the view: no account equity then. */
  filtered: boolean;
  equity: {
    start: string | null;
    end: string | null;
    /** Daily time-weighted. */
    returnPct: string | null;
    maxDrawdownPct: string | null;
    sharpe: string | null;
    /** What the brokers report for the same accounts at their latest valuation, when all do; it counts. */
    brokerEnd: string | null;
  };
  /** Sessions in the range with a valuation; under 20 makes drawdown and Sharpe weak. */
  sessions: number;
  shortHistory: boolean;
  /** Gross is before fees; net after. */
  pnl: { net: string; gross: string; realized: string; unrealized: string; fees: string };
  /** What is held at the last session in range, and as a share of equity (account view only). */
  exposure: { gross: string; pctOfEquity: string | null };
  /** The value of every fill in range, and as a share of average equity (account view only). */
  turnover: { traded: string; pctOfEquity: string | null };
  /** Most capital at work on any day, and net over it. */
  peakCapital: string;
  returnOnPeakCapitalPct: string | null;
  trades: {
    count: number;
    open: number;
    closed: number;
    wins: number;
    losses: number;
    winRatePct: string | null;
    profitFactor: string | null;
    averageNet: string | null;
    averageWin: string | null;
    averageLoss: string | null;
    best: string | null;
    worst: string | null;
  };
  /** One row per strategy and account it ran on (N309): "this strategy, on this account". */
  byStrategy: {
    strategyId: string;
    strategyName: string;
    /** The strategy's own S number (ADR 0066); null if it has none. */
    strategyNumber: string | null;
    accountId: string;
    accountName: string;
    accountMode: 'paper' | 'live';
    net: string;
    closedTrades: number;
    /** A state machine's row: Closed trades reads "See States" (brief v0.2 §3.5). */
    machine: boolean;
    peakCapital: string;
    returnOnPeakCapitalPct: string | null;
    /** P/L over today's NYSE session, and its % of the capital at work then (N296). */
    todayPnl: string;
    todayPct: string | null;
    /** The type of the version the run trades (N413). */
    category: StrategyCategory;
    /** The latest run on this account, now (N519); null when it has none. */
    run: {
      initialEquity: string;
      holdingsValue: string;
      cash: string;
      equity: string;
      changePct: string | null;
    } | null;
  }[];
  byAsset: { instrumentId: string; symbol: string; assetClass: string; net: string }[];
  /** Net P/L by strategy type, for the rows in view (N413). */
  byType: { category: StrategyCategory; net: string; strategies: number }[];
  /**
   * N779 (spec Dec 18 P1-1): each account's P/L over the range as its strategies'
   * sum plus what no strategy accounts for (total = strategies + notAssigned, to
   * the cent). `broker` basis when the broker reported equity at both ends.
   * Empty when a strategy, instrument, version or type filter is on.
   */
  portfolio: {
    accountId: string;
    accountName: string;
    accountMode: 'paper' | 'live';
    sessionDate: string;
    basis: 'broker' | 'app';
    total: string;
    strategies: string;
    notAssigned: string;
  }[];
  /**
   * Today's results (N296): the current NYSE session, or the last one before
   * the open, whatever From and To say; the other filters apply. The % is the
   * account's time-weighted change in equity, or, in a narrowed view, P/L over
   * the capital at work that session.
   */
  today: { sessionDate: string; pnl: string; pct: string | null };
  /** Asset classes this person has traded, from the instrument store: the filter's choices (v1.2 item 10). */
  assetClasses: string[];
  dataQuality: {
    lastValuedAt: string | null;
    /** Open holdings valued at a stale or missing price at the last valuation. */
    staleMarks: number;
    differences: BrokerDifferenceDto[];
  };
}

export interface PerformancePointDto {
  date: string;
  /** Account equity; null when the view is filtered. */
  equity: string | null;
  /** Profit or loss since the start of the range. */
  pnl: string;
  /** Below the running peak: of equity when there is equity, else of P&L in dollars. */
  drawdown: string;
  drawdownPct: string | null;
  final: boolean;
}

export interface PerformanceTimeseriesDto {
  currency: 'USD';
  filtered: boolean;
  points: PerformancePointDto[];
}

export interface PerformanceTradeLegDto {
  legLabel: string;
  accountId: string;
  accountName: string;
  instrumentId: string;
  symbol: string;
  side: 'long' | 'short';
  opened: string;
  closed: string;
  averageOpen: string;
  averageClose: string | null;
  /** Opening fills' value (price × quantity × multiplier), before fees. */
  cost: string;
  /** Closing fills' value; null while none of it has closed. */
  proceeds: string | null;
  /** Realised on what the leg closed; null while none of it has. */
  gross: string | null;
  fees: string | null;
  net: string | null;
}

export interface PerformanceTradeDto {
  cycleId: string;
  seq: number;
  strategyId: string;
  strategyName: string;
  strategyNumber: string | null;
  versionNo: number;
  runtimeId: string;
  /** When the run that holds it started (the Run column). */
  runStartedAt: string;
  mode: 'paper' | 'live';
  openedAt: string;
  closedAt: string | null;
  /** A state machine's cycle: out of cycle counts and win rate (cycle-records brief v0.2 §3.5). */
  machine: boolean;
  /** Realised: the whole cycle once closed, what it closed so far while open, null if nothing (§2.6). */
  gross: string | null;
  fees: string | null;
  net: string | null;
  capital: string;
  returnPct: string | null;
  /** NYSE trading days held, counting the day it opened (N221). */
  daysHeld: number;
  /** How it ended, from stored evidence (cycle-records brief v0.2 §3.2); null while open. */
  ending: CycleEndingDto | null;
  /**
   * An options cycle's trade story (cycle-records brief v0.2 §4.1): structure,
   * DTE at entry, credit or debit from the fills, max loss at order time and
   * the §4.3 snapshots. Null for a stock-only cycle.
   */
  option: OptionStory | null;
  /** A process (Wheel-type) cycle's campaigns (§4.4); null for any other cycle. */
  campaigns: WheelCampaigns | null;
  /**
   * Where an open cycle stands now (N675, Cycles live-data brief v0.1): NOW in
   * ENTRY PRICE units, value, open P/L, RETURN and the price ladder, from one
   * source per cycle (its stored exit check, or Positions prices). Null once closed.
   */
  now: CycleNow | null;
  legs: PerformanceTradeLegDto[];
}

export interface CycleEndingDto {
  code: string;
  /** A few words, e.g. "Trailing stop (whole strategy)" or "Not recorded". */
  label: string;
  /** The stored sentence behind it, when there is one. */
  detail: string | null;
}

export interface PerformanceTradesDto {
  currency: 'USD';
  trades: PerformanceTradeDto[];
}

// ---------------------------------------------------------------------------
// Accounts section (account monitoring brief v0.2; N467–N469, ADR 0139)

export interface AccountBrokerFiguresDto {
  cash: string | null;
  equity: string | null;
  /** What the broker will accept now: its open orders already taken out. */
  buyingPower: string | null;
  optionsBuyingPower: string | null;
  /** The overnight (Reg T) figure. */
  regtBuyingPower: string | null;
  longMarketValue: string | null;
  shortMarketValue: string | null;
  initialMargin: string | null;
  maintenanceMargin: string | null;
  lastEquity: string | null;
  asOf: string | null;
}

export interface StagedGroupDto {
  strategyId: string;
  label: string;
  orders: number;
  total: string;
}

export interface StagedSetDto {
  orders: number;
  total: string;
  byStrategy: StagedGroupDto[];
}

export interface UntrackedOrderDto {
  symbol: string;
  side: 'buy' | 'sell';
  quantity: string;
  limitPrice: string | null;
  submittedAt: string;
  held: string | null;
}

export interface AccountRunBookDto {
  runtimeId: string;
  strategyId: string;
  label: string;
  status: 'running' | 'paused' | 'awaiting_confirmation';
  startingCapital: string;
  cash: string;
  equity: string;
  pctOfAccount: string | null;
}

export interface ReservationDto {
  strategyId: string;
  label: string;
  kind: 'open' | 'staged';
  words: string;
  reserve: string | null;
}

export interface AccountAlertDto {
  id: string;
  kind: string;
  summary: string;
  openedAt: string;
  /** A rule alert's band and its rule's name in details (N605). */
  band?: 'notification' | 'hard' | null;
  details?: Record<string, unknown>;
}

/** One position on an account's holdings list (N514). */
export interface AccountHoldingRowDto {
  instrumentId: string | null;
  symbol: string;
  words: string;
  assetClass: 'equity' | 'option';
  /** Signed: negative is short. The broker's when it has reported, else the app's. */
  quantity: string;
  brokerQuantity: string | null;
  appQuantity: string;
  averageCost: string | null;
  price: string | null;
  priceAt: string | null;
  value: string | null;
  /** Value less what was paid (N515), and as a % of it; null without a price or cost. */
  unrealized: string | null;
  unrealizedPct: string | null;
  pctOfEquity: string | null;
  differs: boolean;
}

/** What an account holds (N514): cash against invested, then each position. */
export interface AccountHoldingsDto {
  source: 'broker' | 'app';
  asOf: string | null;
  equity: string | null;
  cash: string | null;
  long: string;
  short: string;
  cashPct: string | null;
  longPct: string | null;
  shortPct: string | null;
  rows: AccountHoldingRowDto[];
  differences: number;
  unpriced: number;
}

export interface AccountMonitorCardDto {
  accountId: string;
  nickname: string;
  maskedExternalId: string;
  mode: 'paper' | 'live';
  halt: {
    kind: 'kill_switch' | 'daily_loss' | 'drawdown';
    since: string;
    reason: string | null;
  } | null;
  maxExposure: string | null;
  broker: AccountBrokerFiguresDto;
  holdings: AccountHoldingsDto;
  exposure: { multiple: string | null; level: 'cash' | 'margin' | 'warn' };
  staged: {
    readyOpening: StagedSetDto;
    workingOpening: StagedSetDto;
    closing: StagedSetDto;
    scheduled: number;
    untracked: {
      count: number;
      held: string;
      unpriced: number;
      orders: UntrackedOrderDto[];
      asOf: string;
    } | null;
  };
  coverage: {
    verdict: 'covered' | 'short' | 'unknown';
    headroom: string | null;
    optionsHeadroom: string | null;
    shortBy: string;
    readyOptionsReserve: string;
    tail: { strategyId: string; label: string }[];
  };
  books: { runs: AccountRunBookDto[]; total: string; ratio: string | null };
  reservations: { items: ReservationDto[]; total: string; cashAfter: string | null };
  reconciliation: {
    sessionDate: string;
    appEquity: string | null;
    brokerEquity: string | null;
    difference: string | null;
    positionsDiffer: number;
    explainedByOptions: string | null;
    flagged: boolean;
    asOf: string;
    /** Provisional from the 4:00 pm read until the broker's official close (ADR 0149). */
    closeStatus: 'provisional' | 'final';
    closeSource: string | null;
    /** The app's account-level cash and the broker's at that close (N540). */
    appCash: string | null;
    brokerCash: string | null;
  } | null;
  /** The broker's fees recorded on the account, newest first, with totals (N541). */
  fees: {
    /** Every recorded fee: the rows add up to `total`. */
    fees: BrokerFeeDto[];
    /** Charged to the runs that traded. */
    charged: string;
    /** For days the app did not trade: outside the app, charged to no run. */
    outside: string;
    /** Charged ones recorded late (the O-013 catch-up). */
    caughtUp: string;
    /** charged + outside. */
    total: string;
    /** What each run was charged, and how much of it was a catch-up. */
    byRun: (BrokerFeeChargeDto & { caughtUp: string })[];
  };
  /**
   * The app's own cash on the account at its latest valuation (N540): starting
   * figure and corrections, plus realized P/L, less fees and the cost of what
   * is held. Set beside the broker's cash.
   */
  appCash: { value: string; asOf: string } | null;
  /** Recorded corrections to the starting figure (N542). */
  adjustments: AccountAdjustmentDto[];
  /** The account's own gain (N689), from the broker's equity now. */
  gain: AccountGainDto;
  alerts: AccountAlertDto[];
}

/** A gain in dollars and as a percent of its base ("1.23" is 1.23%). */
export interface AccountGainFigureDto {
  amount: string;
  pct: string | null;
}

/**
 * The account's gain (N689): `total` against the starting figure with its
 * corrections, since the app's first valuation of the account (`since`, a NY
 * session date); `today` against the broker's equity at the last close.
 */
export interface AccountGainDto {
  total: (AccountGainFigureDto & { base: string; since: string | null }) | null;
  today: (AccountGainFigureDto & { base: string }) | null;
}

export interface BrokerFeeDto {
  id: string;
  tradeDate: string;
  kind: string;
  amount: string;
  description: string;
  attributed: boolean;
  catchUp: boolean;
  bookedAt: string;
  runs: number;
  /** What each run was charged; adds up to the fee when it is charged to runs. */
  charges: BrokerFeeChargeDto[];
}

export interface BrokerFeeChargeDto {
  runtimeId: string;
  label: string;
  amount: string;
}

export interface AccountAdjustmentDto {
  id: string;
  effectiveDate: string;
  amount: string;
  label: string;
  recordedAt: string;
}

/** Records a correction to an account's starting figure (N542). */
export const accountAdjustmentInput = z.object({
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amount: z.string().regex(/^-?\d{1,6}(\.\d{1,2})?$/),
  label: z.string().trim().min(3).max(300),
});
export type AccountAdjustmentInput = z.infer<typeof accountAdjustmentInput>;

export interface BuiltInPaperLineDto {
  accountId: string;
  nickname: string;
  runs: number;
  books: string;
  staged: string;
}

export interface AccountMonitorDto {
  cards: AccountMonitorCardDto[];
  builtIn: BuiltInPaperLineDto[];
}

/** The Accounts section's filters (N468): the Performance account and mode filters only. */
export const accountMonitorQuery = z.object({
  accountId: z.uuid().optional(),
  mode: z.enum(['paper', 'live']).default('paper'),
});

export type AccountMonitorQuery = {
  accountId?: string | undefined;
  mode?: 'paper' | 'live' | undefined;
};
