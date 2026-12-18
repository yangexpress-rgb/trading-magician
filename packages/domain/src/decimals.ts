/**
 * N776 (Yong, 2026-12-18): a shown number that has a fractional part always shows exactly
 * two decimals (+3.1% reads +3.10%); a whole number stays whole (12 shares, $1,000).
 * Values are rounded to two places first, so 2.999 shows as 3.
 */
export const TWO_DECIMALS = {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  trailingZeroDisplay: 'stripIfInteger',
} as const satisfies Intl.NumberFormatOptions;

/** "3.10", "1,234.50", "3": two decimals unless the value is whole, with thousands separators. */
export function twoDecimals(value: number, locale = 'en-US'): string {
  return value.toLocaleString(locale, TWO_DECIMALS);
}

/** Like twoDecimals but without thousands separators: "1234.50", "3". */
export function twoDecimalsPlain(value: number): string {
  const r = Math.round(value * 100) / 100;
  return Number.isInteger(r) ? String(r) : r.toFixed(2);
}

/** A stored decimal string or number as shown (twoDecimals), or the dash when there is none. */
export function shownDecimal(value: string | number | null | undefined, dash = '—'): string {
  if (value === null || value === undefined || value === '') return dash;
  const n = Number(value);
  return Number.isFinite(n) ? twoDecimals(n) : String(value);
}
