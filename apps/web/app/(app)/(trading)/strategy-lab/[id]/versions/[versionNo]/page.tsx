import { getStrategy, getStrategyVersion, schema, StrategyError, withTenant } from '@tm/db';
import { formatDateTime } from '@tm/domain';
import { Badge, Card, PageHeader } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DocumentTitle } from '@/components/document-title';
import { VersionSummary } from '@/components/strategy/version-summary';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { strategyTitle } from '@/lib/strategy-title';
import { requireTenant } from '@/lib/server/session';

// A fixed title arrives with the first paint, so the page is never without
// one; DocumentTitle then puts the S number, name and version on the tab
// (N444, N461).
export const metadata: Metadata = { title: 'Strategy version' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function VersionPage({
  params,
}: {
  params: Promise<{ id: string; versionNo: string }>;
}) {
  const { id, versionNo } = await params;
  const n = Number(versionNo);
  if (!UUID.test(id) || !/^\d{1,9}$/.test(versionNo) || n < 1) notFound();
  const tenant = await requireTenant();
  const profile = await getProfile(tenant);
  const { strategy, version, instruments, accounts } = await withTenant(
    appDb(),
    tenant,
    async (tx) => ({
      strategy: await getStrategy(tx, id),
      version: await getStrategyVersion(tx, id, n),
      instruments: await tx
        .select({ id: schema.instruments.id, symbol: schema.instruments.symbol })
        .from(schema.instruments),
      accounts: await tx
        .select({ id: schema.tradingAccounts.id, nickname: schema.tradingAccounts.nickname })
        .from(schema.tradingAccounts),
    }),
  ).catch((e: unknown) => {
    if (e instanceof StrategyError && e.code === 'not_found') notFound();
    throw e;
  });

  const isCurrent = strategy.currentVersion?.id === version.id;
  const matchesDraft = strategy.definitionHash === version.definitionHash;
  const started = strategy.statusHistory.filter(
    (h) => h.toStatus === 'actively_executing' && h.versionNo === version.versionNo,
  );

  const label = strategy.labNumber ? `${strategy.labNumber} ${strategy.name}` : strategy.name;

  return (
    <>
      <DocumentTitle title={strategyTitle(strategy, `version ${version.versionNo}`)} />
      <p className="mb-2 text-sm">
        <Link href={`/strategy-lab/${strategy.id}`}>← Back to {label}</Link>
      </p>
      <PageHeader
        title={`${label} · version ${version.versionNo}`}
        description={`Saved ${formatDateTime(version.createdAt, {
          timeZone: profile.timezone,
          locale: profile.locale,
        })}. Saved versions can't be changed.`}
        actions={
          <>
            {isCurrent && <Badge tone="info">Current version</Badge>}
            <Badge tone={matchesDraft ? 'ok' : 'warn'}>
              {matchesDraft ? 'Same as the draft' : 'Differs from the draft'}
            </Badge>
          </>
        }
      />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0">
          <VersionSummary
            definition={version.definition}
            symbols={new Map(instruments.map((i) => [i.id, i.symbol]))}
            accounts={new Map(accounts.map((a) => [a.id, a.nickname]))}
            baseCurrency={profile.baseCurrency}
          />
        </div>
        <aside>
          <Card aria-labelledby="version-runs-heading">
            <h2 id="version-runs-heading" className="section-title">
              Started with this version
            </h2>
            {started.length === 0 ? (
              <p className="mt-1 text-sm text-ink-muted">Never started.</p>
            ) : (
              <ul className="mt-2 space-y-2 text-sm">
                {started.map((h) => (
                  <li key={h.changedAt.toISOString()}>
                    {formatDateTime(h.changedAt, {
                      timeZone: profile.timezone,
                      locale: profile.locale,
                    })}
                    {h.acknowledgedWarnings.length > 0 && (
                      <span className="block text-ink-muted">
                        Acknowledged {h.acknowledgedWarnings.length}{' '}
                        {h.acknowledgedWarnings.length === 1 ? 'warning' : 'warnings'}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </aside>
      </div>
    </>
  );
}
