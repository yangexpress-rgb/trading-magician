import type { Metadata } from 'next';
import { demoDataEnabled, getScanState, sentimentCoverage, withTenant } from '@tm/db';
import { FeedsView } from '@/components/integrations/feeds-view';
import { PlatformFeeds } from '@/components/integrations/platform-feeds';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Data feeds' };
export const dynamic = 'force-dynamic';

export default async function DataFeedsPage() {
  const tenant = await requireTenant();
  const profile = await getProfile(tenant);
  const prefs = { timeZone: profile.timezone, locale: profile.locale };
  // Series the app stores once for everyone (ADR 0140): health only, nothing to set up.
  const fng = await withTenant(appDb(), tenant, async (tx) => ({
    poll: await getScanState(tx, 'fng_poll'),
    backfill: await getScanState(tx, 'fng_backfill'),
    cover: await sentimentCoverage(tx),
  }));
  return (
    <>
      <FeedsView prefs={prefs} demoData={demoDataEnabled()} />
      <PlatformFeeds
        prefs={prefs}
        fng={{
          lastOkAt: (fng.poll?.lastOkAt ?? fng.backfill?.lastOkAt)?.toISOString() ?? null,
          lastError: fng.poll?.status === 'failed' ? (fng.poll.lastError ?? 'unknown error') : null,
          first: fng.cover.first,
          last: fng.cover.last,
          days: fng.cover.days,
        }}
      />
    </>
  );
}
