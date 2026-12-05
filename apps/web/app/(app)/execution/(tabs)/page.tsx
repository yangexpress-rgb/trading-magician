import { redirect } from 'next/navigation';
import { DEFAULT_TAB, executionPath } from '@/lib/execution-tabs';

type SearchParams = Record<string, string | string[] | undefined>;

/** /execution opens its default tab (brief O1), keeping any parameters. */
export default async function ExecutionHome({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(await searchParams)) {
    for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) params.append(k, one);
  }
  const qs = params.toString();
  redirect(executionPath(DEFAULT_TAB, qs ? `?${qs}` : ''));
}
