import { loadIndexSnapshots } from '@tm/db';
import { stripListings, stripRow } from '@tm/domain';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/**
 * The indices strip's SPX, NDX and VIX rows (N524, N687), for the strip's own
 * refresh, the phone Home block and the desktop sidebar banner (N688). Read
 * from the worker's stored snapshots, never fetched here; clients ask every 5
 * seconds.
 */
export const GET = api(async (_request, { tx }) => {
  const now = new Date();
  const rows = await tx(async (t) => {
    const bySymbol = new Map((await loadIndexSnapshots(t)).map((r) => [r.symbol, r.snapshot]));
    return stripListings().map((l) => stripRow(l, bySymbol.get(l.symbol) ?? null, now));
  });
  return Response.json(
    { rows, at: now.toISOString() },
    { headers: { 'cache-control': 'no-store' } },
  );
});
