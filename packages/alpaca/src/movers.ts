import type { AlpacaClient } from './client';

/**
 * Alpaca's screener lists (N661, ADR 0181): the most active stocks of the day
 * by volume and by trade count, and the top gainers and losers, from the
 * consolidated (SIP) tape. Alpaca builds them; the app only reads them.
 */

export type MarketListKind = 'most_active_volume' | 'most_active_trades' | 'gainers' | 'losers';

export const MARKET_LIST_KINDS: readonly MarketListKind[] = [
  'most_active_volume',
  'most_active_trades',
  'gainers',
  'losers',
];

export interface MarketListRow {
  symbol: string;
  /** Last price (movers only). */
  price?: number;
  /** Change since the previous close, dollars and percent (movers only). */
  change?: number;
  percentChange?: number;
  /** Shares traded and trades today (most actives only). */
  volume?: number;
  trades?: number;
}

export interface MarketList {
  kind: MarketListKind;
  rows: MarketListRow[];
  /** When Alpaca last updated the list, ISO time. */
  lastUpdated: string | null;
}

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function row(r: Record<string, unknown>): MarketListRow | undefined {
  const symbol = str(r.symbol);
  if (!symbol) return undefined;
  const out: MarketListRow = { symbol };
  const set = (k: keyof MarketListRow, v: number | undefined) => {
    if (v !== undefined) (out as unknown as Record<string, number>)[k] = v;
  };
  set('price', num(r.price));
  set('change', num(r.change));
  set('percentChange', num(r.percent_change));
  set('volume', num(r.volume));
  set('trades', num(r.trade_count));
  return out;
}

const rows = (list: unknown): MarketListRow[] =>
  Array.isArray(list)
    ? list.flatMap((r) =>
        r && typeof r === 'object' ? (row(r as Record<string, unknown>) ?? []) : [],
      )
    : [];

/** The day's most active stocks, by shares traded or by number of trades (up to 100). */
export async function fetchMostActives(
  client: Pick<AlpacaClient, 'data'>,
  by: 'volume' | 'trades',
  top = 50,
): Promise<MarketList> {
  const r = await client.data<{ most_actives?: unknown; last_updated?: unknown }>(
    '/v1beta1/screener/stocks/most-actives',
    { by, top: Math.min(100, Math.max(1, top)) },
  );
  return {
    kind: by === 'volume' ? 'most_active_volume' : 'most_active_trades',
    rows: rows(r.most_actives),
    lastUpdated: str(r.last_updated) ?? null,
  };
}

/** The day's top gainers and losers by percent change (up to 50 each). */
export async function fetchMovers(
  client: Pick<AlpacaClient, 'data'>,
  top = 50,
): Promise<[MarketList, MarketList]> {
  const r = await client.data<{ gainers?: unknown; losers?: unknown; last_updated?: unknown }>(
    '/v1beta1/screener/stocks/movers',
    { top: Math.min(50, Math.max(1, top)) },
  );
  const lastUpdated = str(r.last_updated) ?? null;
  return [
    { kind: 'gainers', rows: rows(r.gainers), lastUpdated },
    { kind: 'losers', rows: rows(r.losers), lastUpdated },
  ];
}
