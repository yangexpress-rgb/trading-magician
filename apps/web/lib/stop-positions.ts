import type { PositionDto } from '@tm/contracts';
import { parseOccSymbol } from '@tm/domain';

/**
 * What the Stop dialog says about the positions the run being stopped holds
 * (N828; Yong, Dec 24 2026, after S00387-ED was stopped holding a short SPY 686
 * put and the close choice went unseen). Each holding is named in plain words,
 * and the close choice is worded for what closing actually does: buy back a
 * short option, sell a long one.
 */
export interface StopHolding {
  key: string;
  /** "Short 1 × SPY 686P exp Dec 31, 2026", "Long 20 × AAPL". */
  text: string;
  accountName: string;
  /** A sold option: left open, it can still be assigned. */
  soldOption: boolean;
}

export interface StopPositions {
  holdings: StopHolding[];
  /** The close choice's own words: "Buy back to close", "Sell to close", … */
  closeLabel: string;
  /** More than one account among them: each line names its account. */
  severalAccounts: boolean;
  anySoldOption: boolean;
  /**
   * Any option: the broker takes options market orders only in market hours, so
   * a close asked for while shut waits for the next open (S00387 Dec 23 2026, N827).
   */
  anyOption: boolean;
}

const EXPIRY = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});

function strikeText(strike: number): string {
  return String(Number(strike.toFixed(3)));
}

/** One holding in words: "Short 1 × SPY 686P exp Dec 31, 2026". */
export function holdingText(symbol: string, quantity: string): string {
  const n = Number(quantity);
  const side = n < 0 ? 'Short' : 'Long';
  const count = String(Math.abs(n));
  const occ = parseOccSymbol(symbol);
  if (!occ) return `${side} ${count} × ${symbol}`;
  const expiry = EXPIRY.format(new Date(`${occ.expiry}T12:00:00Z`));
  return `${side} ${count} × ${occ.root} ${strikeText(occ.strike)}${
    occ.right === 'put' ? 'P' : 'C'
  } exp ${expiry}`;
}

/** The close choice in plain words, for what the holdings are. */
function closeLabelOf(held: readonly PositionDto[]): string {
  const shorts = held.filter((p) => Number(p.quantity) < 0);
  const options = held.filter((p) => parseOccSymbol(p.symbol) !== undefined);
  const one = held.length === 1;
  if (shorts.length === held.length) {
    const what = options.length === held.length ? 'Buy back to close' : 'Buy to cover';
    return one ? `${what} now` : `${what} all ${held.length} now`;
  }
  if (shorts.length === 0)
    return one ? 'Sell to close now' : `Sell all ${held.length} to close now`;
  return `Close all ${held.length} now: buy back the short ones, sell the long ones`;
}

/**
 * The open positions of the runs being stopped, or null when they hold
 * nothing (the dialog then stays as it always was).
 */
export function stopPositions(
  all: readonly PositionDto[],
  runtimeIds: readonly string[],
): StopPositions | null {
  const held = all.filter((p) => runtimeIds.includes(p.runtimeId) && Number(p.quantity) !== 0);
  if (held.length === 0) return null;
  const holdings = held.map((p) => ({
    key: `${p.runtimeId}:${p.instrumentId}`,
    text: holdingText(p.symbol, p.quantity),
    accountName: p.accountName,
    soldOption: Number(p.quantity) < 0 && parseOccSymbol(p.symbol) !== undefined,
  }));
  return {
    holdings,
    closeLabel: closeLabelOf(held),
    severalAccounts: new Set(held.map((p) => p.accountId)).size > 1,
    anySoldOption: holdings.some((h) => h.soldOption),
    anyOption: held.some((p) => parseOccSymbol(p.symbol) !== undefined),
  };
}
