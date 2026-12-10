import { fetchDailyHistory, fetchSnapshots, type AlpacaClient } from '@tm/alpaca';
import type { EtfPriceRead, EtfPrices } from './job';

/**
 * SPY and QQQ for the live index estimates (N687, ADR 0190), on the app's
 * Alpaca key and its SIP feed (Algo Trader Plus): one snapshots request for
 * the latest quote and trade, and daily closes adjusted for splits and
 * dividends (`all`) for the ratio.
 */
export function alpacaEtfPrices(client: AlpacaClient): EtfPrices {
  return {
    async latest(symbols) {
      const { found, missed } = await fetchSnapshots(client, symbols);
      if (found.size === 0 && missed > 0) throw new Error('Alpaca snapshots failed');
      const out = new Map<string, EtfPriceRead>();
      for (const [symbol, snap] of found) {
        const tr = snap.latestTrade;
        const q = snap.latestQuote;
        out.set(symbol, {
          trade: tr && tr.p > 0 && tr.t ? { price: tr.p, time: tr.t } : null,
          quote: q && q.t ? { bid: q.bp, ask: q.ap, time: q.t } : null,
        });
      }
      return out;
    },
    async dailyCloses(symbols, from) {
      const { found, missed } = await fetchDailyHistory(client, symbols, from, {
        adjustment: 'all',
      });
      if (found.size === 0 && missed > 0) throw new Error('Alpaca daily bars failed');
      return new Map(
        [...found].map(([s, days]) => [s, days.map((d) => ({ date: d.date, close: d.close }))]),
      );
    },
  };
}
