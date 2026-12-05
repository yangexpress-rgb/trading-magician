import { orderValuesQuery, type OrderValuesResponse } from '@tm/contracts';
import { listOrderValues } from '@tm/db';
import { api, readQuery } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/**
 * One Orders column's values with how many orders have each, over every order
 * the other filters keep (list layouts brief v0.2 §5, N594): the header filter
 * offers values that exist only on later pages too.
 */
export const GET = api(async (request, { tx }) => {
  const { tz, type, column, ...filters } = readQuery(request, orderValuesQuery);
  const values = await tx((t) =>
    listOrderValues(t, { ...filters, category: type, timeZone: tz }, column),
  );
  return Response.json({ values } satisfies OrderValuesResponse);
});
