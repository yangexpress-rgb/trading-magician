import { permanentRedirect } from 'next/navigation';
import { ordersRedirect } from '@/lib/execution-tabs';

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * Orders is now Execution (brief v0.3 §3.1). Stored notifications and bookmarks
 * still link here, so this redirect stays for good and keeps the link's filters.
 */
export default async function OldOrdersPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(await searchParams)) {
    for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) params.append(k, one);
  }
  permanentRedirect(ordersRedirect(params));
}
