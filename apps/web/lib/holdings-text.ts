import { TWO_DECIMALS } from '@tm/domain';
import { formatMoney } from './backtest-text';

/**
 * Words for what a run holds (Wheel brief v0.5 §11, N410, ADR 0126): one chip per
 * holding, "SPY ×100" or "SPY 743 put ×−1" (shorts negative), then the run's cash.
 * A run holding nothing reads "All cash · $X".
 */

export interface HoldingWords {
  short: string;
  quantity: string;
  coveringCalls?: number | undefined;
}

const MINUS = '−';

/** A signed quantity with a true minus sign and thousands separators. */
export function formatQuantity(quantity: string): string {
  const n = Number(quantity);
  const body = Math.abs(n).toLocaleString('en-US', TWO_DECIMALS);
  return n < 0 ? `${MINUS}${body}` : body;
}

export function holdingChip(h: HoldingWords): string {
  return `${h.short} ×${formatQuantity(h.quantity)}`;
}

export function cashChip(cash: string, holdings: readonly HoldingWords[]): string {
  return holdings.length === 0 ? `All cash · ${formatMoney(cash)}` : `Cash ${formatMoney(cash)}`;
}

/** "Covering 1 call" while shares cover a short call the run holds (N411). */
export function coveringText(calls: number): string | null {
  if (calls <= 0) return null;
  return `Covering ${calls} call${calls === 1 ? '' : 's'}`;
}

/** The whole line as text, for screen readers and tests. */
export function holdingsLine(holdings: readonly HoldingWords[], cash: string): string {
  return [...holdings.map(holdingChip), cashChip(cash, holdings)].join(' · ');
}
