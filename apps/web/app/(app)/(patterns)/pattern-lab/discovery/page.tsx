import {
  COMPANION_CONNECTION_NAME,
  labHostCandidates,
  latestLabStatus,
  listCompanions,
  listLabRuns,
  sharedFeedOwner,
  withTenant,
} from '@tm/db';
import {
  formatDateTime,
  labDataLine,
  labDay,
  labFeatureLine,
  labHostState,
  labMlLine,
  labObjectiveLine,
  labRunTypeLine,
  LAB_RUN_STATUS_WORDS,
  type DisplayPreferences,
} from '@tm/domain';
import { Badge, Button, buttonClasses, Card, Table, Td, Th } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { hostLine, LabHostAlerts } from '@/components/patterns/lab-host-line';
import { PatternsNav } from '@/components/patterns/patterns-nav';
import { SetupLinks } from '@/components/patterns/setup-links';
import { readResearch } from '@/components/research/research-unavailable';
import { isAdmin } from '@/lib/server/admin';
import { appDb, researchFor } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';
import { ChooseHostButton } from '../choose-host';

export const metadata: Metadata = { title: 'Discovery' };
export const dynamic = 'force-dynamic';

const KIND_WORDS = { own: 'Per stock', rank: 'Rank across the universe', market: 'Market' };

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <Card aria-labelledby={`${id}-heading`} className="space-y-3">
      <h2 id={`${id}-heading`} className="section-title">
        {title}
      </h2>
      {children}
    </Card>
  );
}

/**
 * Patterns › Discovery (tabs spec v1, 2026-12-19; Pattern Lab requirements v0.1,
 * P0; N739–N741, ADR 0205): what the ML host holds, the discovery runs and the
 * Advanced block, read only from what the host last sent. Nothing on this page,
 * and nothing in trading, waits on the host.
 */
export default async function DiscoveryPage() {
  const tenant = await requireTenant();
  const now = new Date();
  const [profile, admin, hosts, companions, runs, read] = await Promise.all([
    getProfile(tenant),
    isAdmin(),
    withTenant(appDb(), tenant, async (tx) => labHostCandidates(tx, await sharedFeedOwner(tx))),
    withTenant(appDb(), tenant, (tx) => listCompanions(tx)),
    withTenant(appDb(), tenant, (tx) => listLabRuns(tx)),
    readResearch(() => researchFor(tenant)((tx) => latestLabStatus(tx))),
  ]);
  const prefs: DisplayPreferences = { timeZone: profile.timezone, locale: profile.locale };
  const unreachable = read === undefined;
  const latest = read ?? undefined;
  const host = hosts.find((h) => h.chosen);
  // The person's own names for their computers (N809); others see the platform alone.
  const nameOf = (id: string) => {
    const name = companions.find((c) => c.connection.id === id)?.connection.name;
    return name && name !== COMPANION_CONNECTION_NAME ? name : null;
  };
  const state = labHostState(host ? new Date(host.seenAt) : null, now);
  const line = hostLine(state, host, latest, now, prefs);
  const s = latest?.status;
  const discovery = runs.filter((r) => !r.benchmarkOf);
  const benchmarks = runs.filter((r) => r.benchmarkOf);
  const canRun = admin && state === 'online';
  const runReason = !admin
    ? 'Only admins can start discovery runs for now.'
    : state !== 'online'
      ? 'Needs the ML host to be online.'
      : 'The ML host picks a new run up within five minutes.';

  return (
    <div className="space-y-4">
      {/* Patterns › Discovery: the tabs are the heading (N484, N755). */}
      <div>
        <PatternsNav heading />
        <p className="-mt-2 text-sm text-ink-muted">
          Set an objective and the ML host searches price history for patterns that meet it.
          Everything here runs on the research computer; trading never waits on it.
        </p>
      </div>

      <LabHostAlerts state={state} line={line} unreachable={unreachable} />
      {/* N911: the Setup rows this tab depends on. */}
      {admin && (
        <SetupLinks
          jobs={['studio.discovery', 'studio.lab']}
          data={['lab.bars', 'lab.features', 'lab.labels']}
        />
      )}

      <Section id="lab-data" title="Data">
        {s ? (
          <details className="text-sm" data-testid="lab-data-lines">
            <summary className="cursor-pointer">
              {labDataLine(s)} <span className="text-ink-muted">Details</span>
            </summary>
            <ul className="mt-2 space-y-1">
              <li>{labFeatureLine(s)}</li>
              {s.mlStore && <li data-testid="lab-ml-line">{labMlLine(s.mlStore)}</li>}
              <li className="text-ink-muted">
                Report made {formatDateTime(latest.madeAt, prefs)}; more under Advanced.
              </li>
            </ul>
          </details>
        ) : (
          <p className="text-sm text-ink-muted">
            Nothing yet. The ML host reports what it holds once it has downloaded its first prices.
          </p>
        )}
      </Section>

      <Section id="lab-runs" title="Discovery runs">
        {/* The button sits above the list, so a long list needs no scrolling (N907). */}
        <div className="flex flex-wrap items-center gap-3">
          {canRun ? (
            <Link href="/pattern-lab/new" className={buttonClasses('primary')}>
              New discovery run
            </Link>
          ) : (
            <Button variant="primary" disabled aria-describedby="lab-run-reason">
              New discovery run
            </Button>
          )}
          <span id="lab-run-reason" className="text-sm text-ink-muted">
            {runReason}
          </span>
        </div>
        {discovery.length === 0 ? (
          <p className="text-sm text-ink-muted">
            No runs yet. A run takes one objective, such as &ldquo;stocks that gain 6% before they
            lose 4% within 10 sessions&rdquo;, and the ML host searches the feature library for what
            came before it.
          </p>
        ) : (
          <Table label="Discovery runs" sortable={false}>
            <thead>
              <tr>
                <Th>Run</Th>
                <Th>Type</Th>
                <Th>Objective</Th>
                <Th>Requested</Th>
                <Th>Status</Th>
              </tr>
            </thead>
            <tbody data-testid="lab-runs">
              {discovery.map((r) => (
                <tr key={r.id}>
                  <Td>
                    <Link href={`/pattern-lab/runs/${r.runNo}`} className="underline">
                      Run {r.runNo}
                    </Link>
                  </Td>
                  <Td>{labRunTypeLine(r.objective)}</Td>
                  <Td>{labObjectiveLine(r.objective)}</Td>
                  <Td>{formatDateTime(r.requestedAt, prefs)}</Td>
                  <Td>{LAB_RUN_STATUS_WORDS[r.status]}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>

      {benchmarks.length > 0 && (
        <Section id="lab-benchmarks" title="Benchmarks">
          <p className="text-sm text-ink-muted">
            Finished runs repeated to time and check the ML host. They are not discovery attempts.
          </p>
          <Table label="Benchmarks" sortable={false}>
            <thead>
              <tr>
                <Th>Run</Th>
                <Th>Repeats</Th>
                <Th>Requested</Th>
                <Th>Status</Th>
              </tr>
            </thead>
            <tbody data-testid="lab-benchmarks">
              {benchmarks.map((r) => (
                <tr key={r.id}>
                  <Td>
                    <Link href={`/pattern-lab/runs/${r.runNo}`} className="underline">
                      Run {r.runNo}
                    </Link>
                  </Td>
                  <Td>Run {r.benchmarkOf?.runNo}</Td>
                  <Td>{formatDateTime(r.requestedAt, prefs)}</Td>
                  <Td>{LAB_RUN_STATUS_WORDS[r.status]}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Section>
      )}

      <details className="rounded-lg border border-line bg-surface p-4" data-testid="lab-advanced">
        <summary className="cursor-pointer text-sm font-semibold">Advanced</summary>
        <div className="mt-4 space-y-6 text-sm">
          <section aria-labelledby="lab-hosts-heading" className="space-y-2">
            <h3 id="lab-hosts-heading" className="font-semibold">
              ML host
            </h3>
            {hosts.length === 0 ? (
              <p className="text-ink-muted">
                No Local Companion is paired. Pair one in{' '}
                <Link href="/settings/research-storage" className="underline">
                  Settings › Local research storage
                </Link>
                .
              </p>
            ) : (
              <Table label="Paired computers" sortable={false}>
                <thead>
                  <tr>
                    <Th>Computer</Th>
                    <Th>Companion</Th>
                    <Th>Last check-in</Th>
                    <Th>Last push</Th>
                    <Th>Role</Th>
                  </tr>
                </thead>
                <tbody>
                  {hosts.map((h) => (
                    <tr key={h.connectionId}>
                      <Td>
                        {nameOf(h.connectionId) ?? 'Unnamed computer'} ({h.platform})
                      </Td>
                      <Td>{h.version}</Td>
                      <Td>{formatDateTime(h.seenAt, prefs)}</Td>
                      <Td>{h.lastPushAt ? formatDateTime(h.lastPushAt, prefs) : '—'}</Td>
                      <Td>
                        {h.chosen ? (
                          <Badge tone="info">ML host</Badge>
                        ) : admin ? (
                          <ChooseHostButton connectionId={h.connectionId} />
                        ) : (
                          '—'
                        )}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
            <p className="text-ink-muted">
              The ML host checks in every 15 minutes and reads offline after 35 minutes without one.
              Only the ML host&rsquo;s results are accepted; moving it to another computer is one
              click here.
            </p>
          </section>

          {s && latest && (
            <>
              <section aria-labelledby="lab-lake-heading" className="space-y-2">
                <h3 id="lab-lake-heading" className="font-semibold">
                  Data lake
                </h3>
                <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
                  <dt className="text-ink-muted">Universe</dt>
                  <dd>
                    {s.universe.label} since {labDay(s.universe.from)}: {s.universe.symbols} symbols
                    were members, {s.universe.resolved} matched to a listing, {s.universe.priced}{' '}
                    priced
                  </dd>
                  <dt className="text-ink-muted">Daily bars</dt>
                  <dd>
                    {s.bars.rows.toLocaleString('en-US')} rows for {s.bars.symbols} symbols
                    {s.bars.firstDay && s.bars.lastDay
                      ? `, ${labDay(s.bars.firstDay)} to ${labDay(s.bars.lastDay)}`
                      : ''}
                    ; should reach {labDay(s.bars.expectedLastDay)}
                    {s.bars.behind > 0 ? `; ${s.bars.behind} members behind` : ''}
                  </dd>
                  <dt className="text-ink-muted">Features</dt>
                  <dd>
                    {s.features.rows.toLocaleString('en-US')} rows × {s.features.columns} columns,
                    library v{s.libraryVersion}
                  </dd>
                  <dt className="text-ink-muted">Market context</dt>
                  <dd>
                    {s.market
                      .map((m) => `${m.symbol} to ${m.lastDay ? labDay(m.lastDay) : 'none'}`)
                      .join(', ')}
                  </dd>
                  <dt className="text-ink-muted">Disk</dt>
                  <dd>
                    {s.host.dataBytes == null
                      ? 'unknown'
                      : `${(s.host.dataBytes / 1e9).toFixed(2)} GB on the host`}
                  </dd>
                  <dt className="text-ink-muted">Report</dt>
                  <dd>
                    made {formatDateTime(latest.madeAt, prefs)}, received{' '}
                    {formatDateTime(latest.receivedAt, prefs)} (artifact {latest.id.slice(0, 8)},{' '}
                    {latest.source})
                  </dd>
                </dl>
                {s.universe.unpriced.length > 0 && (
                  <p>
                    <span className="text-ink-muted">No prices: </span>
                    {s.universe.unpriced.join(', ')}
                  </p>
                )}
                {s.bars.gaps.length > 0 && (
                  <p>
                    <span className="text-ink-muted">Missing sessions while a member: </span>
                    {s.bars.gaps.map((g) => `${g.symbol} (${g.missing})`).join(', ')}
                  </p>
                )}
              </section>

              <section aria-labelledby="lab-checks-heading" className="space-y-2">
                <h3 id="lab-checks-heading" className="font-semibold">
                  Data checks
                </h3>
                <ul className="space-y-1" data-testid="lab-checks">
                  {s.checks.map((c) => (
                    <li key={c.id}>
                      <Badge tone={c.passed ? 'ok' : 'danger'}>
                        {c.passed ? 'Passed' : 'Failed'}
                      </Badge>{' '}
                      <span className="font-medium">{c.label}</span>{' '}
                      <span className="text-ink-muted">{c.detail}</span>
                    </li>
                  ))}
                </ul>
              </section>

              {s.mlStore && (
                <section aria-labelledby="lab-ml-heading" className="space-y-2">
                  <h3 id="lab-ml-heading" className="font-semibold">
                    ML feature store
                  </h3>
                  <p className="text-ink-muted">
                    Last build {formatDateTime(s.mlStore.ranAt, prefs)}
                    {s.mlStore.seconds !== null && `, ${s.mlStore.seconds} s`}
                    {s.mlStore.rowsLastDay !== null &&
                      `; ${s.mlStore.rowsLastDay.toLocaleString('en-US')} rows on ${s.mlStore.through}`}
                    {s.mlStore.rowsDayBefore !== null &&
                      `, ${s.mlStore.rowsDayBefore.toLocaleString('en-US')} the session before`}
                    .
                    {s.mlStore.carriedDays.length > 0 &&
                      ` Market context carried from the session before on ${s.mlStore.carriedDays.join(', ')} (a late feed; written again once it arrives).`}
                  </p>
                  {s.mlStore.error && <p className="text-ink-muted">{s.mlStore.error}</p>}
                  {s.mlStore.nan.length > 0 && (
                    <p className="text-ink-muted" data-testid="lab-ml-nan">
                      Most missing on the last day:{' '}
                      {s.mlStore.nan
                        .filter((n) => n.share > 0)
                        .slice(0, 12)
                        .map((n) => `${n.column} ${(n.share * 100).toFixed(2)}%`)
                        .join(', ') || 'none'}
                      .
                    </p>
                  )}
                </section>
              )}

              <section aria-labelledby="lab-families-heading" className="space-y-2">
                <h3 id="lab-families-heading" className="font-semibold">
                  Feature families
                </h3>
                <Table label="Feature families">
                  <thead>
                    <tr>
                      <Th>Family</Th>
                      <Th>Kind</Th>
                      <Th numeric>Columns</Th>
                      <Th numeric>Same as an app measure</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.features.families.map((f) => (
                      <tr key={f.id}>
                        <Td>{f.label}</Td>
                        <Td>{KIND_WORDS[f.kind]}</Td>
                        <Td numeric>{f.columns}</Td>
                        <Td numeric>{f.app}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </section>
            </>
          )}
        </div>
      </details>
    </div>
  );
}
