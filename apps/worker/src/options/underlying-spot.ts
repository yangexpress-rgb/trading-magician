import { AlpacaRequestError, type AlpacaClient } from '@tm/alpaca';
import type { LiveChainPriceFeed } from '@tm/domain';

/**
 * The underlying's current price for the live chain (option chain brief v0.2
 * D4, N564, ADR 0155). Alpaca's option chain carries no underlying price, so
 * the live chain used to be priced at the last close all day. This asks for
 * the stock's latest trade on Alpaca's real-time consolidated feed (`sip`,
 * Algo Trader Plus, N609, the same real-time footing as the OPRA chain); on a
 * plan that refuses it, the 15-minute delayed one (`delayed_sip`); and on a
 * plan that refuses that, the IEX feed. Each is labelled as such.
 */

export interface UnderlyingSpot {
  price: number;
  /** The trade's own time (UTC ISO). */
  time: string;
  feed: LiveChainPriceFeed;
}

export type UnderlyingSpotSource = (symbol: string) => Promise<UnderlyingSpot | undefined>;

interface LatestTrade {
  trade?: { p?: number | null; t?: string | null } | null;
}

async function latestTrade(
  client: AlpacaClient,
  symbol: string,
  feed: LiveChainPriceFeed,
): Promise<UnderlyingSpot | undefined> {
  const r = await client.data<LatestTrade>(
    `/v2/stocks/${encodeURIComponent(symbol)}/trades/latest`,
    { feed },
  );
  const p = r.trade?.p;
  const t = r.trade?.t;
  if (typeof p !== 'number' || !Number.isFinite(p) || !(p > 0) || !t || Number.isNaN(Date.parse(t)))
    return undefined;
  return { price: p, time: new Date(t).toISOString(), feed };
}

export function alpacaUnderlyingSpot(client: AlpacaClient): UnderlyingSpotSource {
  return async (symbol) => {
    for (const feed of ['sip', 'delayed_sip'] as const) {
      try {
        return await latestTrade(client, symbol, feed);
      } catch (e) {
        // 400/403/422: the key's plan doesn't serve this feed. Anything else is a real failure.
        if (!(e instanceof AlpacaRequestError) || ![400, 403, 422].includes(e.status)) throw e;
      }
    }
    return latestTrade(client, symbol, 'iex');
  };
}
