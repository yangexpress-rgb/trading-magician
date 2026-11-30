import 'server-only';
import { strategyTitleOf, withTenant } from '@tm/db';
import { strategyTitle } from '../strategy-title';
import { appDb } from './db';
import { requireTenant } from './session';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tab title of a strategy's page: "S00069-AD Name" (N444). */
export async function strategyPageTitle(id: string, suffix?: string): Promise<string> {
  if (!UUID.test(id)) return strategyTitle(null, suffix);
  const tenant = await requireTenant();
  const found = await withTenant(appDb(), tenant, (tx) => strategyTitleOf(tx, id));
  return strategyTitle(found, suffix);
}
