import type { IndexQuotesAnswer } from '@tm/db';
import {
  CBOE_QUOTE_HEADERS,
  CBOE_QUOTE_URL,
  IndexQuoteShapeError,
  parseCboeQuote,
  stripListings,
  type IndexQuote,
} from '@tm/domain';
import type { Fetch } from '../cboe';

/**
 * One read of Cboe's delayed quote for an index (ADR 0146), with the
 * browser-like headers its CDN asks for. The strip's poll and the ML host's
 * after-close read (N795, ADR 0216) both come through here, so every request
 * to Cboe has one shape and one switch (`INDEX_QUOTES=off`).
 */
export async function readCboeQuote(
  fetchFn: Fetch,
  base: string,
  quoteId: string,
  timeoutMs = 15_000,
): Promise<IndexQuote> {
  const res = await fetchFn(`${base}/${quoteId}.json`, {
    headers: { ...CBOE_QUOTE_HEADERS },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok)
    throw new Error(
      res.status === 403
        ? 'Cboe refused the request (403, its bot check)'
        : `Cboe answered ${res.status}`,
    );
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new Error('Cboe answered with something that is not JSON');
  }
  return parseCboeQuote(json);
}

/** A failed quote read in a sentence the strip and the logs can show. */
export const quoteErrorText = (e: unknown): string =>
  e instanceof IndexQuoteShapeError
    ? `Cboe's quote changed shape: ${e.message}`
    : e instanceof Error && e.name === 'TimeoutError'
      ? 'Cboe could not be reached (timed out)'
      : (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 200);

export const quoteBase = (quoteUrl?: string) => (quoteUrl ?? CBOE_QUOTE_URL).replace(/\/+$/, '');

/** An answer is reused this long, so a host asking again and again costs Cboe nothing more. */
export const INDEX_QUOTES_REUSE_MS = 60_000;

export interface IndexQuotesReaderOptions {
  /** False: the kill switch (INDEX_QUOTES=off), no request at all. */
  quotes: boolean;
  fetch?: Fetch | undefined;
  quoteUrl?: string | undefined;
  now?: () => Date;
  timeoutMs?: number;
}

/**
 * The strip's three quotes read now, for the ML host's `index_quotes` request
 * (N795): three requests at most once a minute, whoever asks. An index whose
 * read fails carries the error; the others are still answered.
 */
export function indexQuotesReader(o: IndexQuotesReaderOptions): () => Promise<IndexQuotesAnswer> {
  const fetchFn: Fetch = o.fetch ?? ((url, init) => fetch(url, init));
  const base = quoteBase(o.quoteUrl);
  let last: { at: number; answer: Promise<IndexQuotesAnswer> } | undefined;
  const read = async (now: Date): Promise<IndexQuotesAnswer> => {
    const quotes: IndexQuotesAnswer['quotes'] = [];
    for (const listing of stripListings()) {
      if (!listing.cboeQuoteId) continue;
      try {
        const q = await readCboeQuote(fetchFn, base, listing.cboeQuoteId, o.timeoutMs);
        quotes.push({
          symbol: listing.symbol,
          last: q.last,
          prevClose: q.prevClose,
          lastTradeAt: q.lastTradeAt,
          error: null,
        });
      } catch (e) {
        quotes.push({
          symbol: listing.symbol,
          last: null,
          prevClose: null,
          lastTradeAt: null,
          error: quoteErrorText(e),
        });
      }
    }
    return { fetchedAt: now.toISOString(), quotes };
  };
  return async () => {
    if (!o.quotes) throw new Error('The index quotes are switched off (INDEX_QUOTES=off)');
    const now = (o.now ?? (() => new Date()))();
    if (last && now.getTime() - last.at < INDEX_QUOTES_REUSE_MS && now.getTime() >= last.at)
      return last.answer;
    last = { at: now.getTime(), answer: read(now) };
    return last.answer;
  };
}
