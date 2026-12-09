import { parseOccSymbol } from '@tm/domain';

const TICKER = /^[A-Z][A-Z0-9.]{0,9}$/;

/**
 * The ticker a symbol's pop-up opens on (N659): the symbol itself for a stock,
 * ETF or index, the underlying for an option contract (XLF270108P00055000 →
 * XLF). Null for what has no company, chart or news: demo instruments and
 * text that is not a ticker.
 */
export function tickerOf(symbol: string | null | undefined): string | null {
  const s = (symbol ?? '').trim().toUpperCase();
  if (!s || s.startsWith('DEMO-')) return null;
  const occ = parseOccSymbol(s);
  const root = (occ ? occ.root : s).replace(/[/-]/g, '.');
  return TICKER.test(root) ? root : null;
}
