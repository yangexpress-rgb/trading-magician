import type { AlpacaClient } from '@tm/alpaca';
import type { FetchRequest, TrackbSipAnswer } from '@tm/db';

/**
 * One page of Alpaca's consolidated (SIP) tape for the Track B study (brief
 * v0.2 §2, N559, ADR 0153), asked for by the admin's Local Companion. The rows
 * are passed on exactly as Alpaca delivered them; the companion stores and
 * checks them. The free plan serves SIP history older than 15 minutes, so the
 * study only ever asks for completed days.
 */
export async function fetchSipPage(
  client: Pick<AlpacaClient, 'data'>,
  req: FetchRequest<'trackb_sip'>,
): Promise<TrackbSipAnswer> {
  if (req.stream === 'bars') {
    const r = await client.data<{
      bars?: Record<string, unknown[] | null> | null;
      next_page_token?: string | null;
    }>('/v2/stocks/bars', {
      symbols: req.symbol,
      timeframe: '1Day',
      start: req.start,
      end: req.end,
      adjustment: 'raw',
      feed: 'sip',
      limit: 10_000,
      page_token: req.pageToken,
    });
    return { rows: JSON.stringify(r.bars?.[req.symbol] ?? []), next: r.next_page_token ?? null };
  }
  const r = await client.data<{
    trades?: unknown[] | null;
    quotes?: unknown[] | null;
    next_page_token?: string | null;
  }>(`/v2/stocks/${req.symbol}/${req.stream}`, {
    start: req.start,
    end: req.end,
    feed: 'sip',
    limit: 10_000,
    sort: 'asc',
    page_token: req.pageToken,
  });
  return { rows: JSON.stringify(r[req.stream] ?? []), next: r.next_page_token ?? null };
}
