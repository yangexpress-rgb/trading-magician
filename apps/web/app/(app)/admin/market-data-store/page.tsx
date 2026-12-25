import { marketStoreCoverageView } from '@tm/db';
import { formatDateTime } from '@tm/domain';
import { Badge, Card, EmptyState, Table, Td, Th } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import {
  CONTACT_LABEL,
  count,
  gapText,
  gapsText,
  isBehind,
  knownText,
  sourceText,
  studioContact,
} from '@/lib/market-store-text';
import { asAdmin, requireAdmin } from '@/lib/server/admin';
import { getProfile } from '@/lib/server/profile';

export const metadata: Metadata = { title: 'Market data store' };
export const dynamic = 'force-dynamic';

/**
 * Admin › Market data store (ADR 0223, spec rule L4, N816): read-only. What
 * the Mac Studio's local market-data store last reported about itself, per
 * dataset: symbols, first and last day, rows, gaps with a sample, its version
 * and data-through date, when it was updated and where the rows came from;
 * and when the Studio last contacted the app. The store sends this through
 * its companion pairing; nothing here reaches the Studio.
 */
export default async function MarketDataStorePage() {
  const tenant = await requireAdmin();
  const [view, profile] = await Promise.all([
    asAdmin((tx) => marketStoreCoverageView(tx)),
    getProfile(tenant),
  ]);
  const prefs = { timeZone: profile.timezone, locale: profile.locale };
  const when = (iso: string) => formatDateTime(iso, prefs);

  if (!view) {
    return (
      <EmptyState title="No store yet">
        The Mac Studio&apos;s market-data store has not reported. Once it runs, it sends a coverage
        summary after each nightly update through its companion pairing (
        <Link href="/settings/research-storage">Settings › Local research storage</Link>), and this
        page shows it.
      </EmptyState>
    );
  }

  const contact = studioContact(view.companion.seenAt, new Date());
  const { latest } = view;
  const withKnown = view.datasets.filter((d) => d.known && d.known.length > 0);
  return (
    <div className="space-y-6">
      <Card aria-labelledby="store-heading">
        <h2 id="store-heading" className="section-title">
          Market data store
        </h2>
        <p className="mt-1 mb-4 text-sm text-ink-muted">
          What the Mac Studio&apos;s local market-data store last reported. Back tests run there
          read only this store and record its version beside where they ran.
        </p>
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[12rem_1fr]">
          <dt className="text-ink-muted">Studio</dt>
          <dd className="text-content">
            <Badge tone={contact === 'online' ? 'ok' : 'warn'}>{CONTACT_LABEL[contact]}</Badge>{' '}
            {view.companion.seenAt
              ? `last contact ${when(view.companion.seenAt)}`
              : 'no hello recorded'}
            {view.companion.version && (
              <span className="text-ink-muted">
                {' '}
                · companion {view.companion.version} ({view.companion.platform})
              </span>
            )}
          </dd>
          <dt className="text-ink-muted">Store version</dt>
          <dd className="text-content">
            {latest.storeVersion}
            {latest.storeCommit && (
              <span className="text-ink-muted"> · commit {latest.storeCommit.slice(0, 8)}</span>
            )}
          </dd>
          <dt className="text-ink-muted">Data through</dt>
          <dd className="text-content">{latest.dataThrough ?? 'Not complete for any day yet'}</dd>
          <dt className="text-ink-muted">Summary</dt>
          <dd className="text-content">
            made {when(latest.madeAt)}, received {when(latest.receivedAt)}
          </dd>
        </dl>
      </Card>

      <Card aria-labelledby="datasets-heading">
        <h2 id="datasets-heading" className="mb-3 section-title">
          Datasets
        </h2>
        {view.datasets.length === 0 ? (
          <p className="text-sm text-ink-muted">The store reported no datasets yet.</p>
        ) : (
          <Table label="Market data store datasets" phoneStack>
            <thead>
              <tr>
                <Th>Dataset</Th>
                <Th>Source</Th>
                <Th numeric>Symbols</Th>
                <Th numeric>Rows</Th>
                <Th>First day</Th>
                <Th>Last day</Th>
                <Th>Data through</Th>
                <Th>Gaps</Th>
                <Th>Version</Th>
                <Th>Updated</Th>
              </tr>
            </thead>
            <tbody>
              {view.datasets.map((d) => (
                <tr key={d.id}>
                  <Td>
                    {d.label}
                    {d.fromOlder && (
                      <span className="block text-xs text-ink-muted">
                        from the summary of {when(d.reportedAt)}
                      </span>
                    )}
                    {d.note && <span className="block text-xs text-ink-muted">{d.note}</span>}
                  </Td>
                  <Td>{sourceText(d.vendor, d.feed)}</Td>
                  <Td numeric sortValue={d.symbols}>
                    {count(d.symbols)}
                  </Td>
                  <Td numeric sortValue={d.rows}>
                    {count(d.rows)}
                  </Td>
                  <Td>{d.firstDay ?? '—'}</Td>
                  <Td>{d.lastDay ?? '—'}</Td>
                  <Td>
                    {d.dataThrough ?? '—'}
                    {isBehind(d.dataThrough, latest.dataThrough) && (
                      <>
                        {' '}
                        <Badge tone="warn">Behind</Badge>
                      </>
                    )}
                  </Td>
                  <Td sortValue={d.gapCount}>
                    {d.gapSample.length > 0 ? (
                      <details>
                        <summary className="cursor-pointer">{gapsText(d.gapCount)}</summary>
                        <ul className="mt-1 text-xs text-ink-muted">
                          {d.gapSample.map((g, i) => (
                            <li key={`${g.symbol ?? '*'}-${g.from}-${i}`}>{gapText(g)}</li>
                          ))}
                        </ul>
                      </details>
                    ) : (
                      gapsText(d.gapCount)
                    )}
                  </Td>
                  <Td>{d.version ?? '—'}</Td>
                  <Td>{d.updatedAt ? when(d.updatedAt) : '—'}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {withKnown.map((d) => (
        <Card key={d.id} aria-labelledby={`known-${d.id}`}>
          <h2 id={`known-${d.id}`} className="section-title">
            Known events with no price
          </h2>
          <p className="mt-1 mb-3 text-sm text-ink-muted">
            {knownText(d)} Back tests are not affected: they read the adjusted bars as the vendor
            serves them.
          </p>
          <details>
            <summary className="cursor-pointer text-sm">Show the list</summary>
            <div className="mt-3">
              <Table label={`${d.label}: known events with no price`} phoneStack>
                <thead>
                  <tr>
                    <Th>Symbol</Th>
                    <Th>Ex-date</Th>
                    <Th>Event</Th>
                    <Th>Changes bars held</Th>
                    <Th>Why there is no price</Th>
                  </tr>
                </thead>
                <tbody>
                  {(d.known ?? []).map((k) => (
                    <tr key={`${k.symbol}-${k.day}`}>
                      <Td>{k.symbol}</Td>
                      <Td>{k.day}</Td>
                      <Td>{k.event}</Td>
                      <Td>{k.affectsBars ? 'Yes' : 'No'}</Td>
                      <Td>{k.reason}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          </details>
        </Card>
      ))}

      {view.history.length > 0 && (
        <Card aria-labelledby="history-heading">
          <details>
            <summary id="history-heading" className="cursor-pointer section-title">
              Earlier summaries
            </summary>
            <ul className="mt-3 space-y-1 text-sm">
              {view.history.map((h) => (
                <li key={h.id} className="text-content">
                  {when(h.receivedAt)} · {h.storeVersion} · data through {h.dataThrough ?? '—'} ·{' '}
                  {count(h.datasets)} {h.datasets === 1 ? 'dataset' : 'datasets'}
                </li>
              ))}
            </ul>
          </details>
        </Card>
      )}
    </div>
  );
}
