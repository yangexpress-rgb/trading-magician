import type { AlpacaClient } from '@tm/alpaca';
import type { Logger } from 'pino';

/**
 * O-024 read-only probe (Yong, 2026-11-30): before the daily options
 * snapshot moves from CBOE to Alpaca's free indicative feed, report what
 * Alpaca's option chain actually holds for a few underlyings: how many
 * contracts and pages, whether quotes, daily volume and open interest are
 * filled in, and how old the quotes are. It reads only; nothing is stored.
 * Runs once at worker start when OPTIONS_PROBE_SYMBOLS is set.
 */

interface Bar {
  v?: number | null;
  t?: string | null;
}
interface Snapshot {
  latestQuote?: { bp?: number | null; ap?: number | null; t?: string | null } | null;
  latestTrade?: { p?: number | null; t?: string | null } | null;
  dailyBar?: Bar | null;
  prevDailyBar?: Bar | null;
  greeks?: Record<string, number | null> | null;
  impliedVolatility?: number | null;
}
interface Contract {
  symbol: string;
  open_interest?: string | null;
  open_interest_date?: string | null;
  close_price?: string | null;
  close_price_date?: string | null;
}

const MAX_PAGES = 60;

const range = (xs: (string | null | undefined)[]) => {
  const s = xs.filter((x): x is string => !!x).sort();
  return s.length ? { min: s[0], max: s[s.length - 1] } : null;
};
const tally = (xs: (string | null | undefined)[]) =>
  xs.reduce<Record<string, number>>(
    (m, x) => ((m[x ?? 'none'] = (m[x ?? 'none'] ?? 0) + 1), m),
    {},
  );

export async function probeUnderlying(client: AlpacaClient, symbol: string) {
  const snaps: [string, Snapshot][] = [];
  let pages = 0;
  let token: string | undefined;
  do {
    const r = await client.data<{
      snapshots?: Record<string, Snapshot> | null;
      next_page_token?: string | null;
    }>(`/v1beta1/options/snapshots/${encodeURIComponent(symbol)}`, {
      feed: 'indicative',
      limit: 1000,
      page_token: token,
    });
    pages++;
    snaps.push(...Object.entries(r.snapshots ?? {}));
    token = r.next_page_token ?? undefined;
  } while (token && pages < MAX_PAGES);

  const contracts: Contract[] = [];
  let contractPages = 0;
  let ctoken: string | undefined;
  do {
    const r = await client.trading<{
      option_contracts?: Contract[] | null;
      next_page_token?: string | null;
    }>('GET', '/v2/options/contracts', {
      query: {
        underlying_symbols: symbol,
        status: 'active',
        // The default window is only the next weekend; ask for every listed expiry.
        expiration_date_lte: '2030-12-31',
        limit: 10_000,
        page_token: ctoken,
      },
    });
    contractPages++;
    contracts.push(...(r.option_contracts ?? []));
    ctoken = r.next_page_token ?? undefined;
  } while (ctoken && contractPages < MAX_PAGES);

  const s = snaps.map(([, x]) => x);
  const withQuote = s.filter((x) => (x.latestQuote?.bp ?? 0) > 0 && (x.latestQuote?.ap ?? 0) > 0);
  const oi = contracts.map((c) => (c.open_interest == null ? null : Number(c.open_interest)));
  const sampleSym = snaps.find(([, x]) => (x.dailyBar?.v ?? 0) > 0)?.[0] ?? snaps[0]?.[0];
  const sample = sampleSym
    ? {
        symbol: sampleSym,
        snapshot: snaps.find(([k]) => k === sampleSym)?.[1],
        contract: contracts.find((c) => c.symbol === sampleSym) ?? null,
      }
    : null;
  return {
    symbol,
    chain: {
      contracts: snaps.length,
      pages,
      truncated: !!token,
      withBidAndAsk: withQuote.length,
      quoteTimes: range(s.map((x) => x.latestQuote?.t)),
      withDailyBar: s.filter((x) => x.dailyBar).length,
      withDailyVolumeAbove0: s.filter((x) => (x.dailyBar?.v ?? 0) > 0).length,
      dailyBarDates: range(s.map((x) => x.dailyBar?.t)),
      withPrevDailyBar: s.filter((x) => x.prevDailyBar).length,
      withPrevVolumeAbove0: s.filter((x) => (x.prevDailyBar?.v ?? 0) > 0).length,
      withGreeks: s.filter((x) => x.greeks).length,
      withIv: s.filter((x) => x.impliedVolatility != null).length,
    },
    contracts: {
      count: contracts.length,
      pages: contractPages,
      truncated: !!ctoken,
      withOpenInterest: oi.filter((x) => x != null).length,
      withOpenInterestAbove0: oi.filter((x) => x != null && x > 0).length,
      openInterestDates: tally(contracts.map((c) => c.open_interest_date)),
      totalOpenInterest: oi.reduce<number>((a, x) => a + (x ?? 0), 0),
      closePriceDates: tally(contracts.map((c) => c.close_price_date)),
      inChain: contracts.filter((c) => snaps.some(([k]) => k === c.symbol)).length,
    },
    sample,
  };
}

export async function runAlpacaOptionsProbe(
  client: AlpacaClient,
  symbols: readonly string[],
  logger: Pick<Logger, 'info' | 'warn'>,
) {
  for (const symbol of symbols) {
    try {
      const result = await probeUnderlying(client, symbol);
      logger.info({ probe: JSON.stringify(result) }, `options probe result ${symbol}`);
    } catch (e) {
      logger.warn(
        { symbol, err: { name: (e as Error).name, message: (e as Error).message } },
        'options probe failed',
      );
    }
  }
}
