import { listStrategiesQuery } from '@tm/contracts';
import {
  eq,
  listStrategies,
  optionUnderlyingOptions,
  preferredLegAccountId,
  schema,
  type StrategySummary,
  type Transaction,
  withTenant,
} from '@tm/db';
import {
  type DisplayPreferences,
  formatDateTime,
  optionsTradingEnabled,
  DISPLAY_STATUS_LABELS,
  DISPLAY_STATUSES,
  STRATEGY_CATEGORIES,
  STRATEGY_CATEGORY_LABELS,
} from '@tm/domain';
import { Badge, EmptyState, LabIcon, ModeBadge, PageHeader, Table, Td, Th } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import {
  ShareCheckAll,
  ShareCheckbox,
  ShareSelectedBar,
  ShareSelection,
} from '@/components/sharing/share-selection';
import { GuideVideoCard } from '@/components/guide/guide-video-card';
import { UrlFilterBar } from '@/components/filters/url-filter-bar';
import { PAGE_SIZE, Pager, pageFrom } from '@/components/list/pager';
import { StrategyNameLink } from '@/components/strategy/strategy-name';
import { HoldingsLine } from '@/components/strategy/holdings-line';
import { StrategyTypeTag } from '@/components/strategy/strategy-type';
import { StrategyStatusBadge } from '@/components/strategy-status-badge';
import { PausedNote, RunStateBadge } from '@/components/strategy/run-state';
import { formatPct } from '@/lib/backtest-text';
import { isAdmin } from '@/lib/server/admin';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';
import { type CopySource, NewStrategyButton, type WheelChoices } from './new-strategy';
import { RowActions } from './row-actions';
import { TradingStrategyNav } from '@/components/trading/trading-strategy-nav';
import { Signed } from '@/components/signed';

export const metadata: Metadata = { title: 'Strategy Lab' };

const UPDATED_PRESETS = { '7d': 7, '30d': 30, '90d': 90 } as const;
const SORTS = {
  updated: 'Recently updated',
  created: 'Recently created',
  number: 'Number',
  theory: 'Theory',
  name: 'Name',
  type: 'Type',
  status: 'Status',
  assets: 'Assets',
  version: 'Version',
  account: 'Account',
  backtest: 'Latest back test',
} as const;
type SortKey = keyof typeof SORTS;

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
    sort: one('sort'),
    // Strategy number ascending by default (N188); name and numbers sort A to Z first.
    direction:
      one('dir') ??
      (['name', 'number', 'theory', 'type', undefined].includes(one('sort')) ? 'asc' : 'desc'),
  });
  const q = parsed.success ? parsed.data : listStrategiesQuery.parse({});
  const updated = one('updated') as keyof typeof UPDATED_PRESETS | undefined;
  const days = updated ? UPDATED_PRESETS[updated] : undefined;
  // Pages of 50 (N399); filters and sorting start again from page 1.
  const page = pageFrom(one('page'));
  const pageHref = (n: number) => {
    const params = new URLSearchParams();
    for (const k of [
      'q',
      'status',
      'asset',
      'type',
      'updated',
      'archived',
      'shared',
      'sort',
      'dir',
    ]) {
      const v = one(k);
      if (v) params.set(k, v);
    }
    if (n > 1) params.set('page', String(n));
    const qs = params.toString();
    return qs ? `/strategy-lab?${qs}` : '/strategy-lab';
  };

  const { items, total, instrumentOptions, copySources, wheel } = await withTenant(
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
        sort: q.sort,
        direction: q.direction,
        updatedFrom: days ? new Date(Date.now() - days * 86_400_000) : undefined,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      })),
      instrumentOptions: await tx
        .select({ id: schema.instruments.id, symbol: schema.instruments.symbol })
        .from(schema.instruments)
        .orderBy(schema.instruments.symbol),
      // Every strategy, archived included, is something a new one can be copied from.
      copySources: (
        await listStrategies(tx, {
          archived: 'include',
          sort: 'name',
          direction: 'asc',
          limit: 200,
        })
      ).items.map((s): CopySource => ({
        id: s.id,
        name: s.name,
        labNumber: s.labNumber,
        description: s.description,
        archived: s.archivedAt !== null,
      })),
      // A Wheel (ADR 0126) needs an underlying in the options recording and an account.
      wheel: optionsTradingEnabled() ? await wheelChoices(tx) : undefined,
    }),
  );
  // A page past the end (the list shrank, or an old link) goes back to the first.
  if (items.length === 0 && page > 1) redirect(pageHref(1));
  const filtered = Boolean(
    q.q || q.status || q.instrumentId || q.type || days || q.archived !== 'exclude' || q.shared,
  );
  const admin = await isAdmin();
  // Any numbered strategy can be shared, with or without a theory (ADR 0072).
  const shareItem = (s: StrategySummary) =>
    s.labNumber
      ? {
          source: { kind: 'lab' as const, strategyId: s.id },
          label: `${s.labNumber} ${s.name}`,
        }
      : null;
  const shareable = items.map(shareItem).filter((i) => i !== null);

  // Column headers sort the list (N167): the first click sorts ascending, the
  // next descending. Filters stay as they are.
  const sortHref = (key: SortKey) => {
    const params = new URLSearchParams();
    for (const k of ['q', 'status', 'asset', 'type', 'updated', 'archived', 'shared']) {
      const v = one(k);
      if (v) params.set(k, v);
    }
    params.set('sort', key);
    params.set('dir', q.sort === key && q.direction === 'asc' ? 'desc' : 'asc');
    return `/strategy-lab?${params.toString()}`;
  };
  const header = (key: SortKey, label: string, numeric = false, title?: string) => {
    const active = q.sort === key;
    return (
      <Th
        numeric={numeric}
        sort={active ? (q.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      >
        <Link
          href={sortHref(key)}
          title={title}
          className={`inline-flex items-center gap-1 no-underline hover:text-ink ${active ? 'text-ink' : 'text-ink-muted'}`}
        >
          {label}
          <span aria-hidden="true" className={active ? '' : 'opacity-30'}>
            {active && q.direction === 'asc' ? '▲' : '▼'}
          </span>
          <span className="sr-only">
            {active && q.direction === 'asc' ? ', sort descending' : ', sort ascending'}
          </span>
        </Link>
      </Th>
    );
  };

  return (
    <>
      <PageHeader
        title="Trading Strategy"
        description="Define entry and exit rules across any mix of assets, test them, then run them on paper."
        actions={
          <NewStrategyButton sources={copySources} initialCopyFrom={one('copy')} wheel={wheel} />
        }
      />
      <TradingStrategyNav />

      {/* The new-user guide until it is dismissed or watched to the end (N248). */}
      {profile.guideVideoDoneAt === null && <GuideVideoCard />}

      {/* Filters apply as they are picked; the rarer ones wait in the Filter menu (N195). */}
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
              options: DISPLAY_STATUSES.map((s) => ({ value: s, label: DISPLAY_STATUS_LABELS[s] })),
            },
            {
              kind: 'choice',
              key: 'asset',
              label: 'Asset',
              pinned: true,
              value: q.instrumentId ?? '',
              options: instrumentOptions.map((i) => ({ value: i.id, label: i.symbol })),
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
          trailing={[
            {
              kind: 'choice',
              key: 'sort',
              label: 'Sort',
              setting: true,
              anyValue: 'number',
              value: q.sort,
              options: Object.entries(SORTS).map(([value, label]) => ({ value, label })),
            },
          ]}
          keepOnClear={['sort', 'dir']}
          resets={{ sort: ['dir'] }}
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
            {/* N399: the pager sits above the list in place of the plain count. */}
            {total > PAGE_SIZE ? (
              <Pager
                page={page}
                total={total}
                noun="strategies"
                hrefFor={pageHref}
                className="flex-1"
              />
            ) : (
              <p className="text-sm text-ink-muted" aria-live="polite">
                {total === 1 ? '1 strategy' : `${total} strategies`}
              </p>
            )}
            <ShareSelectedBar isAdmin={admin} noun="strategies" />
          </div>
          <Table label="Strategies">
            <thead>
              <tr>
                <Th sortable={false}>
                  <ShareCheckAll items={shareable} noun="strategies" />
                </Th>
                {header('number', 'Number')}
                {header('theory', 'Theory')}
                {header('name', 'Name')}
                {header('type', 'Type')}
                {header('status', 'Status')}
                {header('assets', 'Assets')}
                {header('version', 'Version')}
                {header('account', 'Account')}
                {header('backtest', 'Latest back test', true)}
                {/* The time zone is in the tooltip, so the column fits (N399). */}
                {header('updated', 'Updated', false, `Times in ${prefs.timeZone}`)}
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => {
                const item = shareItem(s);
                return (
                  <tr key={s.id}>
                    <Td>{item && <ShareCheckbox item={item} />}</Td>
                    {/* Its own Lab number (ADR 0065, ADR 0068); never editable. */}
                    <Td className="whitespace-nowrap font-mono text-xs">
                      {s.labNumber ? (
                        <Link href={`/strategy-lab/${s.id}`}>{s.labNumber}</Link>
                      ) : (
                        <span className="text-ink-muted">—</span>
                      )}
                    </Td>
                    {/* The theory it refers to; blank when it refers to none (ADR 0072). */}
                    <Td className="whitespace-nowrap font-mono text-xs">
                      {s.theoryNumber && (
                        <Link
                          href={`/library/${s.theoryNumber}`}
                          aria-label={`Theory ${s.theoryNumber}`}
                        >
                          {s.theoryNumber}
                        </Link>
                      )}
                    </Td>
                    {/* Wide enough that names wrap onto two lines, not five (N399). */}
                    <Td className="min-w-56">
                      {/* A click opens it; a double-click renames it (N190). */}
                      <StrategyNameLink
                        strategyId={s.id}
                        name={s.name}
                        rowVersion={s.rowVersion}
                        href={`/strategy-lab/${s.id}`}
                        className="font-medium"
                      />
                      {s.archivedAt && (
                        <Badge tone="neutral" className="ml-2">
                          Archived
                        </Badge>
                      )}
                      {s.shared && (
                        <Badge tone="info" icon={false} className="ml-2">
                          Shared
                        </Badge>
                      )}
                      {s.tags.length > 0 && (
                        <p className="mt-0.5 text-xs text-ink-muted">{s.tags.join(' · ')}</p>
                      )}
                      {/* What each running or paused run holds (N410). */}
                      {s.runs.map(
                        (r) =>
                          r.holdings && (
                            <HoldingsLine
                              key={r.runtimeId}
                              holdings={r.holdings}
                              account={
                                s.runs.length > 1
                                  ? { name: r.accountName, mode: r.accountMode }
                                  : undefined
                              }
                            />
                          ),
                      )}
                    </Td>
                    {/* Its type, from its rules (N413), in a column of its own (N414). */}
                    <Td className="whitespace-nowrap">
                      <StrategyTypeTag category={s.category} />
                    </Td>
                    <Td>
                      {/* A paused run shows here too, with its reason (N286). */}
                      <span className="inline-flex flex-wrap gap-1">
                        <StrategyStatusBadge status={s.displayStatus} />
                        <RunStateBadge run={s.run} />
                      </span>
                      <PausedNote strategyId={s.id} run={s.run} />
                      {s.runs.length > 1 && (
                        <p className="mt-1 text-xs text-ink-muted">
                          Runs on {s.runs.length} accounts
                        </p>
                      )}
                    </Td>
                    <Td className="text-xs">
                      {s.instruments.length ? s.instruments.map((i) => i.symbol).join(', ') : '—'}
                    </Td>
                    <Td>{s.currentVersionNo ? `v${s.currentVersionNo}` : 'Draft'}</Td>
                    <Td>{s.accountMode ? <ModeBadge mode={s.accountMode} /> : '—'}</Td>
                    <Td numeric>
                      <LatestBacktest run={s.latestBacktest} prefs={prefs} />
                    </Td>
                    <Td className="whitespace-nowrap text-content">
                      {formatDateTime(s.updatedAt, prefs)}
                    </Td>
                    <Td className="text-right">
                      <RowActions
                        strategy={{
                          id: s.id,
                          name: s.name,
                          status: s.status,
                          archived: s.archivedAt !== null,
                          rowVersion: s.rowVersion,
                          labNumber: s.labNumber,
                        }}
                        isAdmin={admin}
                      />
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </ShareSelection>
      )}
    </>
  );
}

const RUN_LABELS = {
  queued: 'Queued',
  running: 'Running',
  failed: 'Failed',
  canceled: 'Canceled',
} as const;

function LatestBacktest({
  run,
  prefs,
}: {
  run: StrategySummary['latestBacktest'];
  prefs: DisplayPreferences;
}) {
  if (!run) return <span className="text-ink-muted">Not run</span>;
  if (run.status !== 'completed') {
    return <span className="text-ink-muted">{RUN_LABELS[run.status]}</span>;
  }
  return (
    <>
      <Signed value={run.netReturnPct} className="text-content">
        {formatPct(run.netReturnPct, true)}
      </Signed>
      {run.finishedAt && (
        <p className="mt-0.5 whitespace-nowrap text-xs text-ink-muted">
          {formatDateTime(run.finishedAt, prefs)}
        </p>
      )}
    </>
  );
}

/** What "A Wheel" in the New strategy dialog can start on; absent when none can. */
async function wheelChoices(tx: Transaction): Promise<WheelChoices | undefined> {
  const underlyings = (await optionUnderlyingOptions(tx))
    .filter((u) => u.kind === 'tradable')
    .map((u) => ({ id: u.id, symbol: u.symbol, latestClose: u.latestClose ?? null }));
  const accounts = await tx
    .select({ id: schema.tradingAccounts.id, nickname: schema.tradingAccounts.nickname })
    .from(schema.tradingAccounts)
    .where(eq(schema.tradingAccounts.isActive, true))
    .orderBy(schema.tradingAccounts.nickname);
  if (underlyings.length === 0 || accounts.length === 0) return undefined;
  return { underlyings, accounts, preferredAccountId: await preferredLegAccountId(tx) };
}
