import type { AlpacaClient } from '@tm/alpaca';
import type { FetchRequest, LabSymbolBarsAnswer, TrackbSipAnswer } from '@tm/db';
import { zonedWallTimeToIso } from '@tm/domain';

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

/**
 * Daily bars by ticker for Pattern Lab's own bar store (P1, N745): the ML
 * host asks for symbols the app's instrument list no longer carries (former
 * S&P 500 members that were delisted), so it can test whether Alpaca still
 * holds their history. The rows are passed on as Alpaca delivered them;
 * pages are followed to the end. A symbol Alpaca has nothing for comes back
 * as an empty array.
 */
export async function fetchLabSymbolBars(
  client: Pick<AlpacaClient, 'data'>,
  req: FetchRequest<'lab_symbol_bars'>,
): Promise<LabSymbolBarsAnswer> {
  const out: Record<string, unknown[]> = Object.fromEntries(req.symbols.map((s) => [s, []]));
  const { start, end } = labBarsSpan(req);
  let page: string | undefined;
  for (let i = 0; i < 200; i += 1) {
    const r = await client.data<{
      bars?: Record<string, unknown[] | null> | null;
      next_page_token?: string | null;
    }>('/v2/stocks/bars', {
      symbols: req.symbols.join(','),
      timeframe: req.timeframe ?? '1Day',
      start,
      end,
      adjustment: req.adjustment,
      feed: 'sip',
      limit: 10_000,
      page_token: page,
    });
    for (const [symbol, rows] of Object.entries(r.bars ?? {}))
      if (symbol in out && rows) (out[symbol] as unknown[]).push(...rows);
    page = r.next_page_token ?? undefined;
    if (!page) break;
  }
  return {
    bars: Object.fromEntries(Object.entries(out).map(([s, rows]) => [s, JSON.stringify(rows)])),
  };
}

/**
 * The UTC span a lab_symbol_bars request covers: whole days for daily bars;
 * for minute bars, `from` to `to` New York time on the one day. Alpaca's end
 * is inclusive of bars starting before it, so 09:05 returns the 09:00 bar
 * (ending 09:05) as the last 5-minute bar.
 */
export function labBarsSpan(req: FetchRequest<'lab_symbol_bars'>): { start: string; end: string } {
  if (!req.timeframe || req.timeframe === '1Day' || !req.from || !req.to)
    return { start: `${req.start}T00:00:00Z`, end: `${req.end}T23:59:59Z` };
  const at = (hhmm: string) => {
    const iso = zonedWallTimeToIso(`${req.start}T${hhmm}:00`, 'America/New_York');
    if (!iso) throw new Error(`No New York time ${req.start} ${hhmm}`);
    return new Date(iso).toISOString().replace('.000Z', 'Z');
  };
  // Alpaca counts a bar inside [start, end] by its start time: stop one second before `to`.
  const end = new Date(Date.parse(at(req.to)) - 1000).toISOString().replace('.000Z', 'Z');
  return { start: at(req.from), end };
}
