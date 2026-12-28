import type { LiveChainExpiry, LiveChainSide, LiveChainStrike, LiveChainView } from './live';
import { bsmPrice, DAYS_PER_YEAR, usableQuote, type OptionRight } from './pricing';

/**
 * The two-sided option chain (option chain brief v0.2 §2–§3, N563, ADR 0155):
 * the figures each side of a strike shows, the strike window and where the
 * spot divider goes. Everything here is worked out from the saved live chain:
 * no figure is invented, and a missing input gives a dash (null), never zero.
 */

/**
 * Strike windows the tool offers (§2): strikes each side of the divider; 'usd12'
 * for strikes within $12 of the price (N618, ±$10 until
 * N723); null for all.
 */
export const CHAIN_STRIKE_WINDOWS = ['usd12', 6, 12, 24, null] as const;
export type ChainStrikeWindow = (typeof CHAIN_STRIKE_WINDOWS)[number];

/** How far from the price the 'usd12' window reaches, in dollars. */
export const CHAIN_DOLLAR_WINDOW = 12;

/**
 * The window the tool opens on when the address names none (N618, Yong
 * 2026-12-05; ±$12 since 2026-12-14, N723): ±$12 for an underlying over $200, ±6
 * strikes otherwise.
 */
export function defaultChainStrikeWindow(price: number | null | undefined): ChainStrikeWindow {
  return price != null && price > 200 ? 'usd12' : 6;
}

export type ChainSideChoice = 'calls' | 'puts' | 'both';

/** One side of one strike, rounded as §2 says (cents, delta 2 dp, Vol/OI 2 dp). */
export interface ChainSideFigures {
  /**
   * Whether the contract's own quote is usable (a bid above zero, an ask
   * above it, a spread of at most 40% of the mid); null on a chain saved
   * before quotes were kept (brief v0.2 step 0), when it is unknown.
   */
  usable: boolean | null;
  /** The feed's quote, dashed (null) where the no-usable-quote rule bites. */
  bid: number | null;
  ask: number | null;
  /** The app's Black–Scholes–Merton price at its computed IV, to the cent. */
  theo: number | null;
  /** Strike + theo for a call, strike − theo for a put, from the rounded theo. */
  breakeven: number | null;
  /** |strike − the price the chain is priced at|, to the cent. */
  distance: number;
  /** The app's computed values; dashed where the no-usable-quote rule bites. */
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  volume: number | null;
  openInterest: number | null;
  /** Volume ÷ open interest to 2 dp; null when open interest is zero or missing. */
  volOi: number | null;
  /** In the money against the priced-at price (a call below it, a put above it). */
  itm: boolean;
}

const cents = (v: number) => Math.round(v * 100) / 100;

/** The figures of one side of a strike; null when the chain has no such contract. */
export function chainSideFigures(
  view: Pick<LiveChainView, 'underlyingPrice' | 'riskFreeRate' | 'dividendYield'>,
  expiry: Pick<LiveChainExpiry, 'daysToExpiry'>,
  strike: Pick<LiveChainStrike, 'strike' | 'call' | 'put'>,
  right: OptionRight,
): ChainSideFigures | null {
  const side: LiveChainSide | null = strike[right];
  if (!side) return null;
  const S = view.underlyingPrice;
  const K = strike.strike;
  const usable =
    side.bid === undefined && side.ask === undefined ? null : usableQuote(side.bid, side.ask);
  // §3: no usable quote means dashes for the quote-derived figures, on every column.
  const model = usable !== false;
  const iv = model && side.iv != null && side.iv > 0 ? side.iv : null;
  const T = expiry.daysToExpiry / DAYS_PER_YEAR;
  // On expiry day T is 0: the app does not price 0-DTE contracts (§3), so no theo either.
  const theo =
    iv !== null && T > 0
      ? cents(bsmPrice(right, { S, K, T, r: view.riskFreeRate, q: view.dividendYield, sigma: iv }))
      : null;
  const oi = side.openInterest;
  return {
    usable,
    bid: usable ? (side.bid ?? null) : null,
    ask: usable ? (side.ask ?? null) : null,
    theo,
    breakeven: theo === null ? null : cents(right === 'call' ? K + theo : K - theo),
    distance: cents(Math.abs(K - S)),
    iv,
    delta: model && iv !== null ? side.delta : null,
    gamma: model && iv !== null ? side.gamma : null,
    volume: side.volume,
    openInterest: oi,
    volOi: oi != null && oi > 0 && side.volume != null ? cents(side.volume / oi) : null,
    itm: right === 'call' ? K < S : K > S,
  };
}

/**
 * The strikes shown and where the divider goes (§2): the divider sits
 * directly below the greatest strike at or under the price, so a strike equal
 * to the price is the at-the-money row above it. A window keeps that many
 * strikes each side of the divider; null keeps every strike in the chain
 * (already within 30% of the price).
 */
export function chainStrikeWindow<T extends { strike: number }>(
  strikes: readonly T[],
  price: number,
  window: number | 'usd12' | null,
): { rows: T[]; dividerAfter: number; atmStrike: number | null } {
  const sorted = [...strikes].sort((a, b) => a.strike - b.strike);
  const below = sorted.filter((s) => s.strike <= price);
  const above = sorted.filter((s) => s.strike > price);
  let keptBelow: T[];
  let keptAbove: T[];
  if (window === null) {
    keptBelow = below;
    keptAbove = above;
  } else if (window === 'usd12') {
    keptBelow = below.filter((s) => price - s.strike <= CHAIN_DOLLAR_WINDOW);
    keptAbove = above.filter((s) => s.strike - price <= CHAIN_DOLLAR_WINDOW);
  } else {
    keptBelow = below.slice(-window);
    keptAbove = above.slice(0, window);
  }
  const rows = [...keptBelow, ...keptAbove];
  const kept = keptBelow.length;
  const last = below.at(-1);
  return {
    rows,
    // The divider follows the row at this index; -1 puts it above the first row.
    dividerAfter: kept - 1,
    atmStrike: last && last.strike === price ? last.strike : null,
  };
}

/**
 * The Option chain's layout, a per-person display choice (N722, ADR 0200).
 * `standard` is the broker convention: calls left, puts right, strikes rising
 * down the page. `mirrored` puts puts left and calls right with strikes falling
 * down the page, so higher prices sit higher, like a price axis.
 */
export const CHAIN_LAYOUTS = ['standard', 'mirrored'] as const;
export type ChainLayout = (typeof CHAIN_LAYOUTS)[number];

export function asChainLayout(v: unknown): ChainLayout {
  return v === 'mirrored' ? 'mirrored' : 'standard';
}

/**
 * The window's rows in display order for a layout (N722). Mirrored only turns
 * the rows upside down; the spot divider moves with them, so it still sits
 * between the same two strikes (-1 still means above the first row shown).
 */
export function chainLayoutRows<T>(
  rows: readonly T[],
  dividerAfter: number,
  layout: ChainLayout,
): { rows: T[]; dividerAfter: number } {
  if (layout === 'standard') return { rows: [...rows], dividerAfter };
  return { rows: [...rows].reverse(), dividerAfter: rows.length - 2 - dividerAfter };
}

/** "December 4" for an expiry date (YYYY-MM-DD), in the chain's own calendar. */
export function expiryLabel(expiry: string): string {
  const [y, m, d] = expiry.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * N930: the plain line above the table when no contract on an expiry has open
 * interest (every side missing or zero), so an empty-looking chain is not
 * read as broken data. Null when any contract has open interest, or the
 * expiry has no contracts. Counts every strike of the expiry, not only the
 * window shown.
 */
export function noOpenInterestNote(expiry: Pick<LiveChainExpiry, 'strikes'>): string | null {
  const sides = expiry.strikes.flatMap((s) => [s.call, s.put]).filter((x) => x !== null);
  if (sides.length === 0) return null;
  if (sides.some((x) => x.openInterest != null && x.openInterest > 0)) return null;
  const known = sides.filter((x) => x.bid !== undefined || x.ask !== undefined);
  const quoted = known.filter((x) => usableQuote(x.bid, x.ask)).length;
  const quotes =
    known.length === 0
      ? ''
      : ` ${quoted} of ${known.length} contracts here have a usable quote right now.`;
  return (
    'No strike on this expiry has any open interest yet. That usually means the expiry was listed ' +
    'in the last session or two: open interest counts contracts still open after a session ' +
    'closes, so a new expiry shows none, and until it trades many strikes have no bid or ask, ' +
    `or very wide ones.${quotes}`
  );
}
