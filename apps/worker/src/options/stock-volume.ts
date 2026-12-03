import { AlpacaRequestError, type AlpacaClient } from '@tm/alpaca';
import type { StockVolumeSource } from '@tm/db';
import { addDays, nyDate } from '@tm/domain';

/**
 * The stock's own daily volume for the options-volume capture (N555, ADR
 * 0151). The app's price feed is Alpaca's free IEX feed, whose volumes are
 * the IEX exchange's share only, so this asks for Alpaca's consolidated (SIP)
 * daily bar first, which the free plan serves once the bar is more than 15
 * minutes old. If Alpaca refuses SIP, it falls back to the IEX bar and says
 * so on every row: an IEX volume is never presented as the consolidated one.
 */

export interface StockVolume {
  volume: number;
  source: StockVolumeSource;
}

export type StockVolumes = (
  symbols: readonly string[],
  day: string,
) => Promise<Map<string, StockVolume>>;

/** Symbols per bars request. */
const BATCH = 100;

interface RawBar {
  t: string;
  v: number;
}

async function dailyVolumes(
  client: AlpacaClient,
  symbols: readonly string[],
  day: string,
  feed: 'sip' | 'iex',
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let at = 0; at < symbols.length; at += BATCH) {
    const batch = symbols.slice(at, at + BATCH);
    let token: string | undefined;
    let pages = 0;
    do {
      const r = await client.data<{
        bars?: Record<string, RawBar[] | null> | null;
        next_page_token?: string | null;
      }>('/v2/stocks/bars', {
        symbols: batch.join(','),
        timeframe: '1Day',
        // A daily bar is stamped at the day's New York midnight; this window holds only that bar.
        start: `${day}T00:00:00Z`,
        end: `${addDays(day, 1)}T00:00:00Z`,
        adjustment: 'raw',
        feed,
        limit: 10_000,
        page_token: token,
      });
      for (const [symbol, bars] of Object.entries(r.bars ?? {})) {
        for (const b of bars ?? []) {
          // Midday of the bar's stamp is safely inside its New York day.
          const date = nyDate(new Date(Date.parse(b.t) + 12 * 3600_000));
          if (date === day && typeof b.v === 'number' && Number.isFinite(b.v) && b.v >= 0)
            out.set(symbol, Math.round(b.v));
        }
      }
      token = r.next_page_token ?? undefined;
    } while (token && ++pages < 20);
  }
  return out;
}

export function alpacaStockVolumes(client: AlpacaClient): StockVolumes {
  return async (symbols, day) => {
    let volumes: Map<string, number>;
    let source: StockVolumeSource = 'alpaca_sip';
    try {
      volumes = await dailyVolumes(client, symbols, day, 'sip');
    } catch (e) {
      // 403/422: the key's plan doesn't serve SIP for this window. Anything else is a real failure.
      if (!(e instanceof AlpacaRequestError) || ![403, 422].includes(e.status)) throw e;
      volumes = await dailyVolumes(client, symbols, day, 'iex');
      source = 'alpaca_iex';
    }
    return new Map([...volumes].map(([s, volume]) => [s, { volume, source }]));
  };
}
