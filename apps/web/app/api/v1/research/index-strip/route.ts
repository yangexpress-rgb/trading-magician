import { loadIndexSnapshots, loadSentimentDays } from '@tm/db';
import { addDays, fngStripRow, nyDate, stripListings, stripRow } from '@tm/domain';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/**
 * The indices strip's SPX, NDX, VIX and Fear & Greed rows (N524, N552, N687),
 * for the strip's own refresh, the phone Home block and the desktop sidebar
 * banner (N688, N689). Read from the worker's stored snapshots and the stored
 * F&G days, never fetched here; clients ask every 5 seconds.
 */
export const GET = api(async (_request, { tx }) => {
  const now = new Date();
  const rows = await tx(async (t) => {
    const bySymbol = new Map((await loadIndexSnapshots(t)).map((r) => [r.symbol, r.snapshot]));
    const today = nyDate(now);
    // A year and a bit, so F&G's 52-week range matches the strip's (N552).
    const days = await loadSentimentDays(t, addDays(today, -400), today);
    const fng = fngStripRow(days.map((d) => [d.date, Number(d.score)] as [string, number]));
    return [...stripListings().map((l) => stripRow(l, bySymbol.get(l.symbol) ?? null, now)), fng];
  });
  return Response.json(
    { rows, at: now.toISOString() },
    { headers: { 'cache-control': 'no-store' } },
  );
});
