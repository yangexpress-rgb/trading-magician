import {
  addDays,
  isFormerCompany,
  isRequestableOptionSymbol,
  nyDate,
  PRICE_SOURCES,
  type OptionRight,
} from '@tm/domain';
import type { AlpacaClient } from './client';
import { withAlpacaRetries } from './market-data';

/**
 * Alpaca's option contracts and option bars (options data brief v2 §5.2):
 * the source of the history rebuild. Option bars are real trades back to
 * February 2024; the contracts list, including expired contracts, says which
 * symbols existed. Read only: the app never trades options.
 */

export interface AlpacaOptionContract {
  symbol: string;
  expiration_date: string;
  type: 'call' | 'put';
  strike_price: string;
  underlying_symbol: string;
  status?: string;
}

interface ContractsPage {
  option_contracts: AlpacaOptionContract[] | null;
  next_page_token?: string | null;
}

export interface OptionBar {
  /** Bar start (RFC 3339). */
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  /** Number of trades. */
  n: number;
  vw?: number;
}

interface OptionBarsPage {
  bars: Record<string, OptionBar[]> | null;
  next_page_token?: string | null;
}

export interface ContractQuery {
  underlying: string;
  expirationGte: string;
  expirationLte: string;
  strikeGte?: number | undefined;
  strikeLte?: number | undefined;
}

export interface OptionContractRef {
  symbol: string;
  expiry: string;
  right: OptionRight;
  strike: number;
}

const MAX_PAGES = 200;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The former companies whose ticker another company has now, by that ticker. */
const formerOf = PRICE_SOURCES.flatMap((s) => {
  const ticker = s.segments.at(-1)?.ticker;
  return isFormerCompany(s.symbol) && ticker && s.last
    ? [{ symbol: s.symbol, ticker, last: s.last }]
    : [];
});

/**
 * Alpaca lists contracts by ticker, so PARA's of 2024 are Paramount's, beside the stock price of the
 * company that has the ticker now. A former company's contracts end with its last day, and the
 * present one's begin after it (N924). Null when the days asked for hold none of the company's.
 */
export function ownContracts(query: ContractQuery): ContractQuery | null {
  const former = formerOf.find((f) => f.symbol === query.underlying);
  const before = formerOf.filter((f) => f.ticker === query.underlying);
  let { underlying, expirationGte, expirationLte } = query;
  if (former) {
    underlying = former.ticker;
    if (expirationLte > former.last) expirationLte = former.last;
  }
  for (const { last } of before) if (expirationGte <= last) expirationGte = addDays(last, 1);
  return expirationGte > expirationLte
    ? null
    : { ...query, underlying, expirationGte, expirationLte };
}

/** Active and expired contracts of an underlying between two expiries. */
export async function fetchOptionContracts(
  client: AlpacaClient,
  asked: ContractQuery,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<OptionContractRef[]> {
  const out: OptionContractRef[] = [];
  const query = ownContracts(asked);
  if (!query) return out;
  for (const status of ['inactive', 'active'] as const) {
    let token: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const pageToken = token;
      const result = await withAlpacaRetries(
        () =>
          client.trading<ContractsPage>('GET', '/v2/options/contracts', {
            query: {
              underlying_symbols: query.underlying,
              status,
              expiration_date_gte: query.expirationGte,
              expiration_date_lte: query.expirationLte,
              strike_price_gte: query.strikeGte,
              strike_price_lte: query.strikeLte,
              limit: 10_000,
              page_token: pageToken,
            },
          }),
        options.sleep ?? sleep,
      );
      for (const c of result.option_contracts ?? []) {
        const strike = Number(c.strike_price);
        if (!(strike > 0) || (c.type !== 'call' && c.type !== 'put')) continue;
        out.push({ symbol: c.symbol, expiry: c.expiration_date, right: c.type, strike });
      }
      if (!result.next_page_token) break;
      token = result.next_page_token;
    }
  }
  return out;
}

/** Daily bars of option contracts, up to 100 symbols a request, keyed by symbol. */
// N639: the symbols Alpaca's option data endpoints accept; defined in @tm/domain so the
// back tester's options history (N814) reads the same rule.
export { isRequestableOptionSymbol };

/** Only the symbols Alpaca's option data endpoints accept (N639). */
export const requestableOptionSymbols = (symbols: readonly string[]) =>
  symbols.filter(isRequestableOptionSymbol);

/** Daily bars of `symbols`; symbols Alpaca can't take (N639) come back with none. */
export async function fetchOptionBars(
  client: AlpacaClient,
  symbols: readonly string[],
  from: string,
  to: string,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<Map<string, OptionBar[]>> {
  const out = new Map<string, OptionBar[]>();
  symbols = requestableOptionSymbols(symbols);
  for (let i = 0; i < symbols.length; i += 100) {
    const batch = symbols.slice(i, i + 100);
    let token: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const pageToken = token;
      const result = await withAlpacaRetries(
        () =>
          client.data<OptionBarsPage>('/v1beta1/options/bars', {
            symbols: batch.join(','),
            timeframe: '1Day',
            start: `${from}T00:00:00Z`,
            end: `${to}T23:59:59Z`,
            limit: 10_000,
            sort: 'asc',
            page_token: pageToken,
          }),
        options.sleep ?? sleep,
      );
      for (const [symbol, bars] of Object.entries(result.bars ?? {})) {
        const list = out.get(symbol) ?? [];
        list.push(...bars);
        out.set(symbol, list);
      }
      if (!result.next_page_token) break;
      token = result.next_page_token;
    }
  }
  return out;
}

/** Minutes after the open whose trades price an options back-test fill (N664, ADR 0183). */
export const OPENING_WINDOW_MINUTES = 30;

/**
 * Each contract's volume-weighted trade price over the first 30 minutes of
 * each regular session (N664, ADR 0183), by New York date: Alpaca's 30-minute
 * OPRA bar that starts at the open, read for `vw` (its trades' VWAP). A day
 * whose first 30 minutes had no trade has no entry. History begins Feb 2024.
 */
export async function fetchOptionOpeningVwap(
  client: AlpacaClient,
  symbols: readonly string[],
  from: string,
  to: string,
  sessionOpen: (date: string) => string | undefined,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  symbols = requestableOptionSymbols(symbols);
  for (let i = 0; i < symbols.length; i += 100) {
    const batch = symbols.slice(i, i + 100);
    let token: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const pageToken = token;
      const result = await withAlpacaRetries(
        () =>
          client.data<OptionBarsPage>('/v1beta1/options/bars', {
            symbols: batch.join(','),
            timeframe: `${OPENING_WINDOW_MINUTES}Min`,
            start: `${from}T00:00:00Z`,
            end: `${to}T23:59:59Z`,
            limit: 10_000,
            sort: 'asc',
            page_token: pageToken,
          }),
        options.sleep ?? sleep,
      );
      for (const [symbol, bars] of Object.entries(result.bars ?? {})) {
        for (const b of bars) {
          const start = new Date(b.t).toISOString();
          const date = nyDate(new Date(b.t));
          if (sessionOpen(date) !== start) continue;
          const price = typeof b.vw === 'number' && b.vw > 0 ? b.vw : undefined;
          if (price === undefined || !(b.v > 0)) continue;
          const byDate = out.get(symbol) ?? new Map<string, number>();
          byDate.set(date, price);
          out.set(symbol, byDate);
        }
      }
      if (!result.next_page_token) break;
      token = result.next_page_token;
    }
  }
  return out;
}
