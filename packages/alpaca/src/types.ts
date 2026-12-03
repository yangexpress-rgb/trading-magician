/**
 * Alpaca's wire shapes (Trading API v2, Market Data API v2), as far as the
 * adapters read them. Numbers arrive as strings; timestamps are RFC 3339.
 * The recorded fixtures in `testing/recorded` hold full examples.
 */

export interface AlpacaAccount {
  id: string;
  account_number: string;
  status: string;
  currency: string;
  buying_power: string;
  cash: string;
  equity: string;
  pattern_day_trader: boolean;
  trading_blocked: boolean;
  account_blocked: boolean;
  shorting_enabled: boolean;
  multiplier: string;
  /** Day trades in the rolling five business days (pattern-day-trader rule). */
  daytrade_count?: number | undefined;
  /**
   * Options approval (ADR 0123): the level Alpaca approved, and the level in
   * force (the account holder can lower it). 0 none, 1 covered calls and
   * cash-secured puts, 2 + buying calls and puts, 3 + spreads.
   */
  options_approved_level?: number | undefined;
  options_trading_level?: number | undefined;
  options_buying_power?: string | undefined;
  /** Account monitoring (N467): the overnight figure, holdings and margin, as Alpaca reports them. */
  regt_buying_power?: string | undefined;
  daytrading_buying_power?: string | undefined;
  long_market_value?: string | undefined;
  short_market_value?: string | undefined;
  initial_margin?: string | undefined;
  maintenance_margin?: string | undefined;
  last_equity?: string | undefined;
  /** The session `last_equity` and positions' `lastday_price` belong to (O-013, ADR 0149). */
  balance_asof?: string | undefined;
  created_at: string;
}

export interface AlpacaAsset {
  id: string;
  class: string;
  exchange: string;
  symbol: string;
  name: string;
  status: string;
  tradable: boolean;
  marginable: boolean;
  shortable: boolean;
  easy_to_borrow: boolean;
  fractionable: boolean;
  attributes?: string[];
}

export type AlpacaOrderStatus =
  | 'new'
  | 'partially_filled'
  | 'filled'
  | 'done_for_day'
  | 'canceled'
  | 'expired'
  | 'replaced'
  | 'pending_cancel'
  | 'pending_replace'
  | 'accepted'
  | 'pending_new'
  | 'accepted_for_bidding'
  | 'stopped'
  | 'rejected'
  | 'suspended'
  | 'calculated';

export interface AlpacaOrder {
  id: string;
  client_order_id: string;
  created_at: string;
  updated_at: string;
  submitted_at: string;
  filled_at: string | null;
  expired_at: string | null;
  canceled_at: string | null;
  failed_at: string | null;
  replaced_at: string | null;
  /** The order that replaced this one (a re-price, ADR 0123). */
  replaced_by?: string | null;
  asset_id: string;
  symbol: string;
  asset_class: string;
  qty: string | null;
  filled_qty: string;
  filled_avg_price: string | null;
  order_class: string;
  order_type: string;
  type: string;
  side: 'buy' | 'sell';
  time_in_force: string;
  limit_price: string | null;
  stop_price: string | null;
  status: AlpacaOrderStatus;
  extended_hours: boolean;
  /** A multi-leg (`mleg`) options order's legs (ADR 0123 Phase O2), each an order of its own. */
  legs?: AlpacaOrderLeg[] | null;
  /** A leg's contracts per set. */
  ratio_qty?: string | null;
  position_intent?: string | null;
}

/** One leg of a multi-leg order: an order with its own id, symbol, side and fills. */
export type AlpacaOrderLeg = Omit<AlpacaOrder, 'legs'>;

export interface AlpacaFillActivity {
  id: string;
  activity_type: 'FILL';
  transaction_time: string;
  type: 'fill' | 'partial_fill';
  price: string;
  qty: string;
  side: string;
  symbol: string;
  leaves_qty: string;
  order_id: string;
  cum_qty: string;
  order_status: string;
}

export interface AlpacaPosition {
  asset_id: string;
  symbol: string;
  exchange: string;
  asset_class: string;
  qty: string;
  avg_entry_price: string;
  side: 'long' | 'short';
  market_value: string;
  cost_basis: string;
  current_price?: string | null | undefined;
  /** The last closed session's official close (O-013, ADR 0149). */
  lastday_price?: string | null | undefined;
}

/** A non-trade activity (O-013): the FEE ones carry the regulatory fees. */
export interface AlpacaNonTradeActivity {
  id: string;
  activity_type: string;
  date?: string | undefined;
  net_amount?: string | undefined;
  description?: string | undefined;
  status?: string | undefined;
}

export interface AlpacaTrade {
  t: string;
  x: string;
  p: number;
  s: number;
  c: string[];
  i: number;
  z: string;
}

export interface AlpacaQuote {
  t: string;
  ax: string;
  ap: number;
  as: number;
  bx: string;
  bp: number;
  bs: number;
  c: string[];
  z: string;
}

export interface AlpacaBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  n: number;
  vw: number;
}

export interface AlpacaSnapshot {
  latestTrade: AlpacaTrade | null;
  latestQuote: AlpacaQuote | null;
  minuteBar: AlpacaBar | null;
  dailyBar: AlpacaBar | null;
  prevDailyBar: AlpacaBar | null;
}

export interface AlpacaBarsPage {
  bars: Record<string, AlpacaBar[] | undefined>;
  next_page_token: string | null;
}

export interface AlpacaClock {
  timestamp: string;
  is_open: boolean;
  next_open: string;
  next_close: string;
}

/** An options contract as `/v2/options/contracts` lists it (ADR 0123). */
export interface AlpacaOptionContract {
  id?: string;
  symbol: string;
  name?: string;
  status?: string;
  tradable?: boolean;
  expiration_date: string;
  root_symbol?: string;
  underlying_symbol?: string;
  type: string;
  style?: string;
  strike_price: string;
  multiplier?: string;
  size?: string;
  deliverables?: { type?: string; symbol?: string; amount?: string }[] | null;
  /** As of `open_interest_date`; Alpaca sends it as a string. */
  open_interest?: string | number | null;
  open_interest_date?: string | null;
}

/** A latest options quote (`/v1beta1/options/quotes/latest`). */
export interface AlpacaOptionQuote {
  ap: number;
  as?: number;
  bp: number;
  bs?: number;
  t: string;
}
