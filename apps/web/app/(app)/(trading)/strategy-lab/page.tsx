import { listStrategiesQuery } from '@tm/contracts';
import {
  eq,
  getCurrentConvention,
  listStrategies,
  loadStrategyRow,
  optionUnderlyingOptions,
  preferredLegAccountId,
  schema,
  type Transaction,
  withTenant,
} from '@tm/db';
import {
  optionsTradingEnabled,
  DISPLAY_STATUS_LABELS,
  DISPLAY_STATUSES,
  STRATEGY_CATEGORIES,
  STRATEGY_CATEGORY_LABELS,
} from '@tm/domain';
import { EmptyState, LabIcon } from '@tm/ui';
import type { Metadata } from 'next';
import { ShareSelectedBar, ShareSelection } from '@/components/sharing/share-selection';
import { GuideVideoCard } from '@/components/guide/guide-video-card';
import { UrlFilterBar } from '@/components/filters/url-filter-bar';
import { isAdmin } from '@/lib/server/admin';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';
import { type CopySource, NewStrategyButton, type WheelChoices } from './new-strategy';
import { BulkArchiveActions } from './bulk-archive';
import { StrategiesTable } from './strategies-table';
import { NumberLegend } from '@/components/strategy/number-legend';
import { ToolbarSlotProvider } from '@/components/list/toolbar-slot';
import { TradingStrategyNav } from '@/components/trading/trading-strategy-nav';

export const metadata: Metadata = { title: 'Strategy Lab' };

/** The most strategies the list reads at once; far above any account's count. */
const ALL_STRATEGIES = 2000;

const UPDATED_PRESETS = { '7d': 7, '30d': 30, '90d': 90 } as const;
type SearchParams = Record<string, string | string[] | undefined>;

export default async function StrategyLabPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const tenant = await requireTenant();
  const profile = await getProfile(tenant);
  const prefs = { timeZone: profile.timezone, locale: profile.locale };
  const raw = await searchParams;
  const one = (k: string) => (Array.isArray(raw[k]) ? raw[k][0] : raw[k]) || undefined;

  const parsed = listStrategiesQuery.safeParse({
    q: one('q'),
    status: one('status'),
    instrumentId: one('asset'),
    archived: one('archived'),
    shared: one('shared'),
    type: one('type'),
  });
  const q = parsed.success ? parsed.data : listStrategiesQuery.parse({});
  const updated = one('updated') as keyof typeof UPDATED_PRESETS | undefined;
  const days = updated ? UPDATED_PRESETS[updated] : undefined;
  const { items, total, instrumentOptions, copySources, wheel, convention } = await withTenant(
    appDb(),
    tenant,
    async (tx) => ({
      ...(await listStrategies(tx, {
        search: q.q,
        statuses: q.status,
        instrumentId: q.instrumentId,
        archived: q.archived,
        shared: q.shared,
        category: q.type,
        // Every strategy the bar keeps (N597): the table sorts, filters and pages them all.
        sort: 'number',
        direction: 'asc',
        updatedFrom: days ? new Date(Date.now() - days * 86_400_000) : undefined,
        limit: ALL_STRATEGIES,
      })),
      instrumentOptions: await tx
        .select({ id: schema.instruments.id, symbol: schema.instruments.symbol })
        .from(schema.instruments)
        .orderBy(schema.instruments.symbol),
      // Every strategy, archived included, is something a new one can be copied from.
      copySources: await copySourcesFor(tx, one('copy')),
      // A Wheel (ADR 0126) needs an underlying in the options recording and an account.
      wheel: optionsTradingEnabled() ? await wheelChoices(tx) : undefined,
      // The number legend's letters (N790); none in effect means no legend.
      convention: await getCurrentConvention(tx).catch(() => undefined),
    }),
  );
  const filtered = Boolean(
    q.q || q.status || q.instrumentId || q.type || days || q.archived !== 'exclude' || q.shared,
  );
  const admin = await isAdmin();

  return (
    <>
      <TradingStrategyNav
        heading
        actions={
          <NewStrategyButton
            sources={copySources}
            initialCopyFrom={one('copy')}
            wheel={wheel}
            volTarget={volTargetPair(instrumentOptions)}
          />
        }
      />

      {/* The new-user guide until it is dismissed or watched to the end (N248). */}
      {profile.guideVideoDoneAt === null && <GuideVideoCard isAdmin={admin} />}

      {/* Filters apply as they are picked; the rarer ones wait in the Filter menu (N195). */}
      {/* The list's Layout controls sit on the filter row (N602). */}
      <ToolbarSlotProvider>
        <div className="mb-4">
          <UrlFilterBar
            label="Filter strategies"
            search={{
              param: 'q',
              label: 'Search',
              placeholder: 'Name, number or tag',
              value: q.q ?? '',
            }}
            // The strategy's type, from its rules (N413), as one-click buttons before
            // Status (N445); all types when neither is pressed.
            toggles={[
              {
                kind: 'choice',
                key: 'type',
                label: 'Type',
                value: q.type ?? '',
                options: STRATEGY_CATEGORIES.map((c) => ({
                  value: c,
                  label: STRATEGY_CATEGORY_LABELS[c],
                })),
              },
            ]}
            filters={[
              {
                kind: 'choice',
                key: 'status',
                label: 'Status',
                pinned: true,
                value: q.status?.[0] ?? '',
                options: DISPLAY_STATUSES.map((s) => ({
                  value: s,
                  label: DISPLAY_STATUS_LABELS[s],
                })),
              },
              {
                kind: 'choice',
                key: 'asset',
                label: 'Asset',
                pinned: true,
                value: q.instrumentId ?? '',
                options: instrumentOptions.map((i) => ({ value: i.id, label: i.symbol })),
                searchable: true,
              },
              {
                kind: 'choice',
                key: 'updated',
                label: 'Updated',
                pinned: true,
                value: days ? (updated ?? '') : '',
                options: [
                  { value: '7d', label: 'Last 7 days' },
                  { value: '30d', label: 'Last 30 days' },
                  { value: '90d', label: 'Last 90 days' },
                ],
              },
              {
                kind: 'choice',
                key: 'archived',
                label: 'Archived',
                anyValue: 'exclude',
                value: q.archived,
                options: [
                  { value: 'only', label: 'Archived only' },
                  { value: 'include', label: 'Current and archived' },
                ],
              },
              {
                kind: 'choice',
                key: 'shared',
                label: 'Origin',
                value: q.shared ? '1' : '',
                options: [{ value: '1', label: 'Shared with me' }],
              },
            ]}
          />
        </div>

        {items.length === 0 ? (
          <EmptyState
            icon={<LabIcon />}
            title={filtered ? 'No strategies match' : 'No strategies yet'}
          >
            {filtered
              ? 'Try a different search or clear the filters.'
              : 'Create a strategy to start defining entry and exit rules.'}
          </EmptyState>
        ) : (
          <ShareSelection>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-3">
                <p className="text-sm text-ink-muted" aria-live="polite">
                  {total === 1 ? '1 strategy' : `${total} strategies`}
                </p>
                {/* What S00417-SD's letters mean, from the convention in effect (N790). */}
                {convention && (
                  <NumberLegend
                    assetClass={convention.tables.assetClass}
                    timeframe={convention.tables.timeframe}
                    example={items.find((i) => i.labNumber)?.labNumber}
                  />
                )}
              </div>
              {/* Bulk Archive and Restore beside Share selected (N727). */}
              <ShareSelectedBar
                isAdmin={admin}
                noun="strategies"
                hint="Tick strategies to share, archive or restore several at once."
              >
                <BulkArchiveActions archivedView={q.archived !== 'exclude'} />
              </ShareSelectedBar>
            </div>
            {/* On the column table with its own layouts (N597); the pager sits under it. */}
            <StrategiesTable items={items} prefs={prefs} admin={admin} />
          </ShareSelection>
        )}
      </ToolbarSlotProvider>
    </>
  );
}

/** What "A Wheel" in the New strategy dialog can start on; absent when none can. */
/**
 * Every strategy a new one can be copied from, archived included. "Make a copy"
 * (?copy=) is looked up by id too, so it opens on any strategy the tenant can
 * read, however far down the name order it falls.
 */
async function copySourcesFor(tx: Transaction, copyId: string | undefined) {
  const toSource = (s: {
    id: string;
    name: string;
    labNumber: string | null;
    description: string;
    archivedAt: Date | null;
  }): CopySource => ({
    id: s.id,
    name: s.name,
    labNumber: s.labNumber,
    description: s.description,
    archived: s.archivedAt !== null,
  });
  const sources = (
    await listStrategies(tx, {
      archived: 'include',
      sort: 'name',
      direction: 'asc',
      limit: ALL_STRATEGIES,
    })
  ).items.map(toSource);
  if (copyId && !sources.some((s) => s.id === copyId) && UUID.test(copyId)) {
    const row = await loadStrategyRow(tx, copyId).catch(() => undefined);
    if (row) sources.push(toSource(row));
  }
  return sources;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** N994: a new vol-target allocation starts on QQQ (1×) and TQQQ (3×) when both are known. */
function volTargetPair(list: readonly { id: string; symbol: string }[]) {
  const base = list.find((i) => i.symbol === 'QQQ');
  const leveraged = list.find((i) => i.symbol === 'TQQQ');
  return base && leveraged ? { baseId: base.id, leveragedId: leveraged.id } : undefined;
}

async function wheelChoices(tx: Transaction): Promise<WheelChoices | undefined> {
  const underlyings = (await optionUnderlyingOptions(tx))
    .filter((u) => u.kind === 'tradable')
    .map((u) => ({
      id: u.id,
      symbol: u.symbol,
      displayName: u.displayName,
      latestClose: u.latestClose ?? null,
    }));
  const accounts = await tx
    .select({ id: schema.tradingAccounts.id, nickname: schema.tradingAccounts.nickname })
    .from(schema.tradingAccounts)
    .where(eq(schema.tradingAccounts.isActive, true))
    .orderBy(schema.tradingAccounts.nickname);
  if (underlyings.length === 0 || accounts.length === 0) return undefined;
  return { underlyings, accounts, preferredAccountId: await preferredLegAccountId(tx) };
}
