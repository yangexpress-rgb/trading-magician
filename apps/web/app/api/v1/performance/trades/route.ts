import { performanceTrades, touchOrderPriceView } from '@tm/db';
import { api } from '@/lib/server/api';
import { readPerformanceFilter } from '@/lib/server/performance';

export const dynamic = 'force-dynamic';

export const GET = api(async (request, { tx, userId }) => {
  const filter = readPerformanceFilter(request);
  return Response.json(
    await tx(async (t) => {
      // N675: cycles are open on screen: keep their options' underlyings priced
      // for the ladder, as Orders keeps its instruments priced (N330).
      await touchOrderPriceView(t, userId);
      return performanceTrades(t, filter);
    }),
  );
});
