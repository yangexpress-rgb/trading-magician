import { listLibraryQuery } from '@tm/contracts';
import {
  getCurrentConvention,
  listConventionVersions,
  listLibraryEntries,
  withTenant,
} from '@tm/db';
import {
  CATEGORY_LABELS,
  DATA_NEED_LABELS,
  DATA_NEEDS,
  DIRECTION_LABELS,
  LIBRARY_CATEGORIES,
  LIBRARY_DIRECTIONS,
  LIBRARY_MATURITIES,
  MATURITY_LABELS,
} from '@tm/domain';
import { buttonClasses, EmptyState, LibraryIcon } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ShareSelectedBar, ShareSelection } from '@/components/sharing/share-selection';
import { UrlFilterBar } from '@/components/filters/url-filter-bar';
import { BUILT_LABELS, codeMeaning, codeOption, versionsByLabel } from '@/lib/library-text';
import { isAdmin } from '@/lib/server/admin';
import { appDb } from '@/lib/server/db';
import { requireTenant } from '@/lib/server/session';
import { ToolbarSlotProvider } from '@/components/list/toolbar-slot';
import { TradingStrategyNav } from '@/components/trading/trading-strategy-nav';
import { LibraryTable, type TheoryRow } from './library-table';

export const metadata: Metadata = { title: 'Theory Library' };

type SearchParams = Record<string, string | string[] | undefined>;

/** The Strategy Library catalogue (ADR 0051): every registered strategy, built or not. */
export default async function LibraryPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const tenant = await requireTenant();
  const raw = await searchParams;
  const one = (k: string) => (Array.isArray(raw[k]) ? raw[k][0] : raw[k]) || undefined;
  const parsed = listLibraryQuery.safeParse({
    q: one('q'),
    asset: one('asset'),
    timeframe: one('timeframe'),
    category: one('category'),
    built: one('built'),
    side: one('side'),
    maturity: one('maturity'),
    data: one('data'),
    status: one('status'),
    mine: one('mine'),
    // Headers sort on the page now (N597); the list comes in number order.
    sort: 'number',
    direction: 'asc',
  });
  const q = parsed.success ? parsed.data : listLibraryQuery.parse({});

  const {
    items: listed,
    total,
    current,
    versions,
  } = await withTenant(appDb(), tenant, async (tx) => ({
    ...(await listLibraryEntries(tx, {
      search: q.q,
      assetClassCode: q.asset,
      timeframeCode: q.timeframe,
      category: q.category,
      built: q.built,
      side: q.side,
      maturity: q.maturity,
      dataNeed: q.data,
      status: q.status,
      mine: q.mine,
      viewerId: tenant.userId,
      sort: q.sort,
      direction: q.direction,
    })),
    current: await getCurrentConvention(tx),
    versions: await listConventionVersions(tx),
  }));
  const tables = versionsByLabel(versions);
  const assetText = (e: (typeof listed)[number]) => {
    const t = tables.get(e.conventionVersion);
    return t ? codeMeaning(t.assetClass, e.assetClassCode) : e.assetClassCode;
  };
  const timeframeText = (e: (typeof listed)[number]) => {
    const t = tables.get(e.conventionVersion);
    return t ? codeMeaning(t.timeframe, e.timeframeCode) : e.timeframeCode;
  };
  const admin = await isAdmin();
  const items: TheoryRow[] = listed.map((e) => ({
    id: e.id,
    number: e.registrationNumber,
    sequenceNo: e.sequenceNo,
    name: e.name,
    shortDescription: e.shortDescription,
    asset: assetText(e),
    timeframe: timeframeText(e),
    category: CATEGORY_LABELS[e.category],
    maturity: MATURITY_LABELS[e.maturity],
    maturityRank: LIBRARY_MATURITIES.indexOf(e.maturity),
    built: e.builtStatus === 'built',
    builtLabel: BUILT_LABELS[e.builtStatus],
    retired: e.status === 'retired',
  }));
  const filtered = Boolean(
    q.q ||
    q.asset ||
    q.timeframe ||
    q.category ||
    q.built ||
    q.side ||
    q.maturity ||
    q.data ||
    q.mine ||
    q.status !== 'all',
  );

  return (
    <>
      <TradingStrategyNav
        heading
        actions={
          <Link href="/library/new" className={buttonClasses('primary')}>
            Register a theory
          </Link>
        }
      />

      {/* Filters apply as they are picked; most wait in the Filter menu (N195). */}
      {/* The list's Layout controls sit on the filter row (N602). */}
      <ToolbarSlotProvider>
        <div className="mb-4">
          <UrlFilterBar
            label="Filter the library"
            search={{
              param: 'q',
              label: 'Search',
              placeholder: 'Number, name or tag',
              value: q.q ?? '',
            }}
            filters={[
              {
                kind: 'choice',
                key: 'asset',
                label: 'Asset class',
                pinned: true,
                value: q.asset ?? '',
                options: current.tables.assetClass.map((c) => ({
                  value: c.code,
                  label: codeOption(c),
                })),
              },
              {
                kind: 'choice',
                key: 'timeframe',
                label: 'Timeframe',
                pinned: true,
                value: q.timeframe ?? '',
                options: current.tables.timeframe.map((c) => ({
                  value: c.code,
                  label: codeOption(c),
                })),
              },
              {
                kind: 'choice',
                key: 'category',
                label: 'Category',
                pinned: true,
                value: q.category ?? '',
                options: LIBRARY_CATEGORIES.map((c) => ({ value: c, label: CATEGORY_LABELS[c] })),
              },
              {
                kind: 'choice',
                key: 'built',
                label: 'Built',
                pinned: true,
                value: q.built ?? '',
                options: [
                  { value: 'built', label: 'Built' },
                  { value: 'not_built', label: 'Not built' },
                ],
              },
              {
                kind: 'choice',
                key: 'side',
                label: 'Direction',
                value: q.side ?? '',
                options: LIBRARY_DIRECTIONS.map((d) => ({ value: d, label: DIRECTION_LABELS[d] })),
              },
              {
                kind: 'choice',
                key: 'maturity',
                label: 'Maturity',
                value: q.maturity ?? '',
                options: LIBRARY_MATURITIES.map((m) => ({ value: m, label: MATURITY_LABELS[m] })),
              },
              {
                kind: 'choice',
                key: 'data',
                label: 'Data needs',
                value: q.data ?? '',
                options: DATA_NEEDS.map((d) => ({ value: d, label: DATA_NEED_LABELS[d] })),
              },
              {
                kind: 'choice',
                key: 'status',
                label: 'Status',
                anyValue: 'all',
                value: q.status,
                options: [
                  { value: 'registered', label: 'Registered' },
                  { value: 'retired', label: 'Retired' },
                ],
              },
              {
                kind: 'choice',
                key: 'mine',
                label: 'Whose',
                value: q.mine ?? '',
                options: [
                  { value: 'registered', label: 'Registered by me' },
                  { value: 'shared', label: 'Shared with me' },
                ],
              },
            ]}
          />
        </div>

        {items.length === 0 ? (
          <EmptyState
            icon={<LibraryIcon />}
            title={filtered ? 'No entries match' : 'No entries yet'}
          >
            {filtered
              ? 'Try a different search or clear the filters.'
              : 'Register a theory to start the library.'}
          </EmptyState>
        ) : (
          <ShareSelection>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-ink-muted" aria-live="polite">
                {total === 1 ? '1 entry' : `${total} entries`}
              </p>
              <ShareSelectedBar isAdmin={admin} noun="theories" />
            </div>
            <LibraryTable rows={items} />
          </ShareSelection>
        )}
      </ToolbarSlotProvider>
    </>
  );
}
