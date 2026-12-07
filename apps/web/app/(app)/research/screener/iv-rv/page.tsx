import { getOptionScreenRun, listOptionScreenRuns } from '@tm/db';
import { IV_RV_SCREEN_ID } from '@tm/domain';
import { Card } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { IvRvScreenView } from '@/components/research/iv-rv-screen';
import { ResearchNav } from '@/components/research/research-nav';
import { readResearch, ResearchUnavailable } from '@/components/research/research-unavailable';
import { researchFor } from '@/lib/server/db';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'IV/RV screen · Quantitative Research' };
export const dynamic = 'force-dynamic';

/**
 * The IV/RV premium-selling screen (brief v0.1, N644, ADR 0172): the worker's
 * stored daily scans, newest first; `?date=` opens an earlier day. A research
 * page: the production profile answers 404 for everything under /research.
 */
export default async function IvRvScreenPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const raw = Array.isArray(params.date) ? params.date[0] : params.date;
  const date = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : undefined;
  const tenant = await requireTenant();
  const found = await readResearch(() =>
    researchFor(tenant)(async (tx) => ({
      days: await listOptionScreenRuns(tx, IV_RV_SCREEN_ID),
      run: await getOptionScreenRun(tx, IV_RV_SCREEN_ID, date),
    })),
  );
  if (!found)
    return (
      <>
        <ResearchNav />
        <ResearchUnavailable />
      </>
    );
  return (
    <>
      <ResearchNav />
      {found.run ? (
        <IvRvScreenView output={found.run.output} madeAt={found.run.madeAt} days={found.days} />
      ) : (
        <Card>
          <div className="space-y-2">
            <h1 className="section-title">IV/RV premium-selling screen</h1>
            <p className="max-w-prose text-sm text-prose">
              {date
                ? `No scan is stored for ${date}.`
                : 'No scan is stored yet. The worker scans each trading day at 20:30 New York, after the evening options recording.'}
            </p>
            <Link href="/research/screener" className="text-sm text-accent hover:underline">
              Back to the stock screener
            </Link>
          </div>
        </Card>
      )}
    </>
  );
}
