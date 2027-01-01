'use client';

import {
  ApiError,
  type BrokerDifferenceDto,
  type PerformanceQuery,
  type PerformanceSummaryDto,
  type PerformanceTimeseriesDto,
  type PerformanceTradeDto,
  type PositionDto,
  type MachineStaysDto,
} from '@tm/contracts';
import {
  formatDateTime,
  STRATEGY_CATEGORIES,
  STRATEGY_CATEGORY_LABELS,
  type DisplayPreferences,
} from '@tm/domain';
import { Alert, Button, Card, ChartIcon, EmptyState, SelectField, TextField } from '@tm/ui';
import Link from 'next/link';
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { DatedChart } from '@/components/performance/dated-chart';
import { pctOf } from '@/lib/performance-chart';
import { Sheet } from '@/components/phone/sheet';
import { usePhone } from '@/lib/phone';
import { Signed, TileValue } from '@/components/signed';
import { apiClient } from '@/lib/api-client';
import { formatDay, formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import { AccountSplit } from './account-split';
import { subscribeLive } from '@/lib/live-events';
import {
  ASSET_CLASS_LABELS,
  assetChoices,
  describePositionDifference,
  filtersFromSearch,
  performanceSearch,
  performanceLayout,
  type PerformanceLayout,
  type PerformanceFilters,
} from '@/lib/performance-text';
import { AccountLabel, accountDots } from '@/components/accounts/account-label';
import { SeeStates } from '@/components/orders/cycle-counts';
import { CycleRecords } from '@/components/cycles/cycle-records';
import { LayoutList } from '@/components/list/layout-list';
import type { ListColumn } from '@/lib/list-table';
import { OptionsReviewStrip } from '@/components/cycles/options-review';
import { optionsReviews } from '@/lib/options-review';
import { StateTotals, StaysTable } from '@/components/strategy/machine-report';
import { PerformanceHeader } from '@/components/performance/performance-header';
import { Segmented } from '@/components/segmented';
import { todayIn } from '@/lib/execution-filters';
import {
  PERFORMANCE_RANGES,
  rangeDates,
  rangeOf,
  type PerformanceRange,
} from '@/lib/performance-ranges';
import { StrategyTypeTag } from '@/components/strategy/strategy-type';
import { sortByStrategyNumberDesc } from '@/lib/strategy-order';
import { ContributionCards } from '@/components/performance/contribution-cards';
import {
  CONTRIBUTION_VIEW_KEY,
  CONTRIBUTION_VIEW_PHONE_KEY,
  parseContributionView,
  type ContributionView,
} from '@/lib/contribution-view';
import { Ticker } from '@/components/ticker/ticker';

/**
 * The Performance tab (Design v1.0 §10, §15.3; ADR 0021): filters, headline
 * figures, equity and drawdown, contribution by strategy and asset, trades
 * with each leg's part, open positions, and data-quality notes. All figures
 * come from reconciled fills and stored valuations; amounts are USD.
 */

interface Data {
  summary: PerformanceSummaryDto;
  series: PerformanceTimeseriesDto;
  trades: PerformanceTradeDto[];
  positions: PositionDto[];
}

function toQuery(f: PerformanceFilters): PerformanceQuery {
  return {
    from: f.from,
    to: f.to,
    accountId: f.accountId,
    strategyId: f.strategyId,
    assetClass: f.assetClass as PerformanceQuery['assetClass'],
    type: f.type as PerformanceQuery['type'],
    mode: f.mode,
  };
}

function usePerformance(filters: PerformanceFilters) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const q = toQuery(filters);
    try {
      const [summary, series, trades, positions] = await Promise.all([
        apiClient.performance.summary(q),
        apiClient.performance.timeseries(q),
        apiClient.performance.trades(q),
        apiClient.positions.list(),
      ]);
      setData({ summary, series, trades: trades.trades, positions: positions.positions });
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Performance could not be loaded.');
    }
  }, [filters]);
  useEffect(() => {
    void load();
    // Valuations and fills announce themselves on the shared change stream.
    return subscribeLive({ onChange: () => void load() });
  }, [load]);
  return { data, error };
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  /** Beside the title, at the right (N548: Table / Cards). */
  action?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const heading = (
    <h2 id={id} className="section-title">
      {title}
    </h2>
  );
  return (
    <section aria-labelledby={id} className="space-y-2">
      {action ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {heading}
          {action}
        </div>
      ) : (
        heading
      )}
      {children}
    </section>
  );
}

/**
 * Contribution by strategy as a table or as cards (N548), remembered in this
 * browser, apart for a phone and a computer; a phone opens on cards.
 */
function useContributionView(phone: boolean) {
  const [saved, setSaved] = useState<string | null>(null);
  const key = phone ? CONTRIBUTION_VIEW_PHONE_KEY : CONTRIBUTION_VIEW_KEY;
  useEffect(() => {
    try {
      setSaved(window.localStorage.getItem(key));
    } catch {
      // Storage can be blocked; the default stays.
      setSaved(null);
    }
  }, [key]);
  const choose = (v: ContributionView) => {
    setSaved(v);
    try {
      window.localStorage.setItem(key, v);
    } catch {
      // The choice still applies on this page.
    }
  };
  return [parseContributionView(saved, phone), choose] as const;
}

function ContributionViewSwitch({
  view,
  onChoose,
}: {
  view: ContributionView;
  onChoose: (v: ContributionView) => void;
}) {
  return (
    <div role="group" aria-label="Show contribution by strategy as" className="flex gap-1">
      {(['table', 'cards'] as const).map((v) => (
        <Button
          key={v}
          size="sm"
          variant={view === v ? 'primary' : 'secondary'}
          aria-pressed={view === v}
          onClick={() => onChoose(v)}
        >
          {v === 'table' ? 'Table' : 'Cards'}
        </Button>
      ))}
    </div>
  );
}

/** A strategy's own S number in its own column (N284); a dash when it has none. */
function Charts({
  series,
  summary,
}: {
  series: PerformanceTimeseriesDto;
  summary: PerformanceSummaryDto;
}) {
  const points = series.points;
  if (points.length < 2) {
    return (
      <p className="text-sm text-ink-muted">
        Charts appear once there are valuations from two or more sessions.
      </p>
    );
  }
  const dates = points.map((p) => p.date);
  const pnl = points.map((p) => Number(p.pnl));
  const lastPnl = pnl.at(-1) ?? 0;
  const worstAt = points.reduce((w, p, i) => {
    const v = Number(series.filtered ? p.drawdown : (p.drawdownPct ?? 0));
    const best = Number(series.filtered ? points[w]?.drawdown : (points[w]?.drawdownPct ?? 0));
    return v > best ? i : w;
  }, 0);
  const worst = points[worstAt];
  const drawdown = points.map((p) => -Number(series.filtered ? p.drawdown : (p.drawdownPct ?? 0)));
  const deepest = (
    <>
      Deepest{' '}
      <Signed value={-Number(worst?.drawdown ?? 0)}>
        {series.filtered
          ? formatMoney(-Number(worst?.drawdown ?? 0))
          : `${formatPct(-Number(worst?.drawdownPct ?? 0))} (${formatMoney(-Number(worst?.drawdown ?? 0))})`}
      </Signed>{' '}
      <span className="text-ink-muted">on {formatDay(worst?.date ?? '')}</span>
    </>
  );
  const drawdownChart = (
    <DatedChart
      title="Drawdown"
      dates={dates}
      values={drawdown}
      reference={drawdown.map(() => 0)}
      format={series.filtered ? formatMoney : (v) => formatPct(v)}
      figure={deepest}
      summary={`Deepest drawdown ${series.filtered ? formatMoney(-(drawdown[worstAt] ?? 0)) : formatPct(-(drawdown[worstAt] ?? 0))} below the running peak, on ${formatDay(worst?.date ?? '')}`}
    />
  );

  if (series.filtered) {
    // Profit and loss for a strategy or a narrowed view, from zero (N521).
    const pctText = summary.returnOnPeakCapitalPct;
    return (
      <div className="grid gap-3 lg:grid-cols-2">
        <DatedChart
          title="Profit and loss"
          dates={dates}
          values={pnl}
          reference={pnl.map(() => 0)}
          referenceLabel="Break-even"
          format={formatMoney}
          figure={
            <Signed value={lastPnl}>
              {formatSignedMoney(lastPnl)}
              {pctText !== null && ` (${formatPct(pctText, true)} on peak capital)`}
            </Signed>
          }
          summary={`Profit and loss from ${formatMoney(pnl[0] ?? 0)} to ${formatMoney(lastPnl)} over ${points.length} sessions`}
        />
        {drawdownChart}
      </div>
    );
  }

  // Equity, with the money put in as the dashed line: the starting equity,
  // stepping up when an account joins (N521).
  const equity = points.map((p) => Number(p.equity ?? 0));
  const putIn = points.map((p, i) => (equity[i] ?? 0) - Number(p.pnl));
  const end = equity.at(-1) ?? 0;
  const base = putIn.at(-1) ?? 0;
  const pctEnd = pctOf(end - base, base);
  const stepped = putIn.some((v) => Math.abs(v - (putIn[0] ?? 0)) > 1);
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <DatedChart
        title="Equity"
        dates={dates}
        values={equity}
        reference={putIn}
        referenceLabel={
          stepped
            ? `Initial equity ${formatMoney(putIn[0] ?? 0)}, plus accounts added (${formatMoney(base)} in all)`
            : `Initial equity ${formatMoney(putIn[0] ?? 0)}`
        }
        format={formatMoney}
        figure={
          <>
            {formatMoney(end)}{' '}
            <Signed value={pctEnd}>
              ({formatSignedMoney(end - base)}
              {pctEnd !== null && `, ${formatPct(pctEnd, true)}`})
            </Signed>
          </>
        }
        summary={`Equity from ${formatMoney(equity[0] ?? 0)} to ${formatMoney(end)} over ${points.length} sessions; ${formatSignedMoney(end - base)} on ${formatMoney(base)} put in`}
      />
      {drawdownChart}
    </div>
  );
}

function DataQuality({
  summary,
  when,
}: {
  summary: PerformanceSummaryDto;
  when: (iso: string | null) => string;
}) {
  const q = summary.dataQuality;
  const flaggedCount = q.differences.filter((d) => d.flagged).length;
  return (
    <Section title="Data quality and reconciliation">
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>
          {q.lastValuedAt
            ? `Valued from reconciled fills and the latest prices, last at ${when(q.lastValuedAt)}. Figures can lag a fill by a few minutes.`
            : 'No valuation yet: the account is valued every few minutes once it has activity.'}
        </li>
        {q.staleMarks > 0 && (
          <li>
            {q.staleMarks === 1
              ? '1 open holding is valued at a price more than a minute old.'
              : `${q.staleMarks} open holdings are valued at prices more than a minute old.`}
          </li>
        )}
        {summary.shortHistory && (
          <li>
            This range has {summary.sessions === 1 ? '1 session' : `${summary.sessions} sessions`}{' '}
            of history, so drawdown and the Sharpe ratio say little yet.
          </li>
        )}
        <li>
          Amounts are in US dollars. The broker&apos;s regulatory fees (SEC and CAT) are charged to
          the runs whose trades caused them.
        </li>
        <li>
          <Link href="/performance/methodology" className="underline">
            How these figures are calculated
          </Link>
        </li>
      </ul>
      {q.differences.length === 0 ? (
        <p className="text-sm">The app and the broker agreed at every close in this range.</p>
      ) : (
        <>
          {flaggedCount > 0 ? (
            <Alert>
              The broker&apos;s figures differ from the app&apos;s at{' '}
              {flaggedCount === 1 ? '1 close' : `${flaggedCount} closes`}. The broker&apos;s figures
              are the ones that count.
            </Alert>
          ) : (
            <p className="text-sm">
              The app and the broker agree at every close in this range. The closes below were
              restated from the broker&apos;s official close.
            </p>
          )}
          {/* On the column table with its own layouts (N596); header filters under `pd.`. */}
          <LayoutList
            listId="performance.differences"
            label="Differences with the broker"
            columns={differenceColumns}
            rows={q.differences}
            rowKey={(d) => `${d.accountId}-${d.sessionDate}`}
            addressPrefix="pd"
            phoneStack
          />
        </>
      )}
    </Section>
  );
}

/** How final a close's figures are (ADR 0149). */
function closeLabel(
  status: BrokerDifferenceDto['closeStatus'],
  source: BrokerDifferenceDto['closeSource'],
): string {
  if (status === 'provisional') return 'Provisional (4:00 pm read)';
  if (source === 'official') return 'Final (broker close)';
  if (source === 'provisional_kept') return 'Final (4:00 pm read kept)';
  if (source === 'caught_up') return 'Close missed: valued later at the day’s closing prices';
  if (source === 'missed') return 'Close missed: last valuation of the day kept';
  return 'Final';
}

/**
 * Where a close's difference comes from (N539, N540): cash, then each
 * holding at the app's price against the broker's close price. The lines and
 * the cash add up to the equity difference.
 */
function DifferenceSplitView({ d }: { d: BrokerDifferenceDto }) {
  if (!d.cash.app && d.lines.length === 0) return null;
  const restated = !d.flagged;
  return (
    <details className="mt-1 text-xs" open={restated}>
      <summary className="cursor-pointer underline">Where the difference comes from</summary>
      <table className="mt-1 w-full">
        <thead>
          <tr className="text-left">
            <th className="pr-2 font-medium">Item</th>
            <th className="pr-2 font-medium">App</th>
            <th className="pr-2 font-medium">Broker close</th>
            <th className="text-right font-medium">Broker less app</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td className="pr-2">Cash</td>
            <td className="pr-2">{d.cash.app ? formatMoney(d.cash.app) : '—'}</td>
            <td className="pr-2">{d.cash.broker ? formatMoney(d.cash.broker) : '—'}</td>
            <td className="whitespace-nowrap text-right">
              {d.cash.difference ? formatSignedMoney(d.cash.difference) : '—'}
            </td>
          </tr>
          {d.lines.map((l) => (
            <tr key={l.instrumentId}>
              <td className="pr-2">
                <Ticker symbol={l.symbol} />
              </td>
              <td className="pr-2">
                {l.appQuantity} × {l.appPrice ? formatMoney(l.appPrice) : '—'}
              </td>
              <td className="pr-2">
                {l.brokerQuantity} × {l.brokerPrice ? formatMoney(l.brokerPrice) : '—'}
              </td>
              <td className="whitespace-nowrap text-right">
                {formatSignedMoney(l.valueDifference)}
              </td>
            </tr>
          ))}
          <tr className="font-medium">
            <td className="pr-2" colSpan={3}>
              Total{restated ? ' (restated from the broker’s official close)' : ''}
            </td>
            <td className="whitespace-nowrap text-right">
              {d.equityDifference ? formatSignedMoney(d.equityDifference) : '—'}
            </td>
          </tr>
        </tbody>
      </table>
      {d.provisional && (
        <p className="mt-1">
          At the 4:00 pm read: app{' '}
          {d.provisional.appEquity ? formatMoney(d.provisional.appEquity) : '—'}, broker{' '}
          {d.provisional.brokerEquity ? formatMoney(d.provisional.brokerEquity) : '—'}
          {d.provisional.difference && <> ({formatSignedMoney(d.provisional.difference)})</>}.
        </p>
      )}
    </details>
  );
}

export function PerformanceView({
  prefs,
  initialFilters,
  accounts,
  strategies,
}: {
  prefs: DisplayPreferences;
  initialFilters: PerformanceFilters;
  accounts: { id: string; name: string; mode: 'paper' | 'live'; on: boolean }[];
  strategies: {
    id: string;
    name: string;
    labNumber: string | null;
    /** A state machine (ADR 0124 P3b): its view reports by state stay. */
    machine?: boolean;
  }[];
}) {
  const [filters, setFilters] = useState<PerformanceFilters>(initialFilters);
  const phone = usePhone();
  const [contributionView, chooseContributionView] = useContributionView(phone);
  const [pickedRange, setPickedRange] = useState<PerformanceRange>();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const { data, error } = usePerformance(filters);
  const set = (patch: Partial<PerformanceFilters>) => setFilters((f) => ({ ...f, ...patch }));

  useEffect(() => {
    const search = performanceSearch(filters);
    if (window.location.search === search) return;
    window.history.replaceState(null, '', `${window.location.pathname}${search}`);
  }, [filters]);

  // Back and Forward step between views opened from a strategy row (N297).
  useEffect(() => {
    const onPop = () => {
      const params = new URLSearchParams(window.location.search);
      setFilters(filtersFromSearch((k) => params.get(k) ?? undefined));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  /** Double-click (or Enter on) a strategy row: that strategy's own view, as a new address (N297). */
  const openStrategy = (strategyId: string) => {
    if (filters.strategyId === strategyId) return;
    const next: PerformanceFilters = { ...filters, strategyId };
    window.history.pushState(null, '', `${window.location.pathname}${performanceSearch(next)}`);
    setFilters(next);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const when = (iso: string | null) =>
    iso
      ? formatDateTime(iso, prefs, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })
      : '—';
  // Quick date ranges (N491) count back from today in the profile's time zone.
  const today = todayIn(prefs.timeZone);
  const chosen = strategies.find((s) => s.id === filters.strategyId);
  const machine = chosen?.machine === true;
  const summary = data?.summary;
  const positions = (data?.positions ?? []).filter(
    (p) =>
      (!filters.accountId || p.accountId === filters.accountId) &&
      (!filters.strategyId || p.strategyId === filters.strategyId) &&
      // The type filter (N413, T4) scopes open positions as it scopes every other section.
      (!filters.type || p.category === filters.type),
  );
  const nothing =
    summary &&
    summary.trades.count === 0 &&
    summary.byStrategy.length === 0 &&
    positions.length === 0 &&
    !summary.filtered &&
    !filters.from &&
    !filters.to &&
    !filters.accountId &&
    filters.mode === 'paper';

  const filterForm = (
    <form
      aria-label="Performance filters"
      className="grid-fields gap-3"
      onSubmit={(e) => e.preventDefault()}
    >
      <TextField
        label="From"
        name="from"
        type="date"
        value={filters.from ?? ''}
        onChange={(e) => set({ from: e.target.value || undefined })}
      />
      <TextField
        label="To"
        name="to"
        type="date"
        value={filters.to ?? ''}
        onChange={(e) => set({ to: e.target.value || undefined })}
      />
      <SelectField
        label="Strategy"
        name="strategy"
        value={filters.strategyId ?? ''}
        onChange={(e) => set({ strategyId: e.target.value || undefined })}
      >
        <option value="">All strategies</option>
        {sortByStrategyNumberDesc(strategies).map((s) => (
          <option key={s.id} value={s.id}>
            {s.labNumber ? `${s.labNumber} ${s.name}` : s.name}
          </option>
        ))}
      </SelectField>
      <SelectField
        label="Type"
        name="type"
        value={filters.type ?? ''}
        onChange={(e) => set({ type: e.target.value || undefined })}
      >
        <option value="">All</option>
        {STRATEGY_CATEGORIES.map((c) => (
          <option key={c} value={c}>
            {STRATEGY_CATEGORY_LABELS[c]}
          </option>
        ))}
      </SelectField>
      <SelectField
        label="Asset class"
        name="class"
        value={filters.assetClass ?? ''}
        onChange={(e) => set({ assetClass: e.target.value || undefined })}
      >
        <option value="">All asset classes</option>
        {assetChoices(data?.summary.assetClasses, filters.assetClass).map((c) => (
          <option key={c} value={c}>
            {ASSET_CLASS_LABELS[c] ?? c}
          </option>
        ))}
      </SelectField>
      <SelectField
        label="Mode"
        name="mode"
        value={filters.mode}
        onChange={(e) => set({ mode: e.target.value === 'live' ? 'live' : 'paper' })}
      >
        <option value="paper">Paper</option>
        <option value="live">Live</option>
      </SelectField>
    </form>
  );

  return (
    <div className="space-y-6">
      {/* The title, account buttons (N473) and the Results / Accounts tabs (N483). */}
      <PerformanceHeader
        tab="results"
        accounts={accounts}
        mode={filters.mode}
        accountId={filters.accountId}
        onAccountChange={(accountId) => set({ accountId })}
        dates={
          <Segmented
            label="Date range"
            showLabel={false}
            value={rangeOf(filters, today, pickedRange)}
            options={PERFORMANCE_RANGES.map((r) => ({
              value: r.id,
              label: r.label,
              title: r.title,
            }))}
            onChange={(range) => {
              setPickedRange(range);
              set(rangeDates(range, today));
            }}
            phoneFull
          />
        }
      />
      {phone ? (
        <div data-phone>
          <Button aria-haspopup="dialog" onClick={() => setFiltersOpen(true)}>
            Filters
          </Button>
          <Sheet open={filtersOpen} onClose={() => setFiltersOpen(false)} title="Filters">
            {filterForm}
            <Button variant="primary" className="mt-4 w-full" onClick={() => setFiltersOpen(false)}>
              Show results
            </Button>
          </Sheet>
        </div>
      ) : (
        filterForm
      )}

      {error && <Alert>{error}</Alert>}
      {filters.mode === 'live' && (
        <p className="text-sm">Live trading is not available yet, so there are no live results.</p>
      )}

      {!data || !summary ? (
        !error && <p className="text-sm">Loading performance…</p>
      ) : nothing ? (
        <EmptyState icon={<ChartIcon />} title="Nothing to measure yet">
          Performance is calculated from filled orders. Once a paper strategy has traded, its
          results will show here.
        </EmptyState>
      ) : (
        <>
          <Card aria-label="Headline figures">
            <HeadlineFigures layout={performanceLayout(summary, machine)} />
          </Card>

          {machine && chosen && <MachineStaysCard strategyId={chosen.id} />}

          <Charts series={data.series} summary={summary} />

          {/* Full width, one under the other (N518): no Contribution by type list. */}
          {/* One column of minmax(0, 1fr): a wide table scrolls inside its frame, not the page. */}
          <div className="grid grid-cols-1 gap-6">
            <Section
              title="Contribution by strategy"
              action={
                summary.byStrategy.length > 0 && (
                  <ContributionViewSwitch
                    view={contributionView}
                    onChoose={chooseContributionView}
                  />
                )
              }
            >
              {summary.byStrategy.length === 0 ? (
                <p className="text-sm text-ink-muted">No strategy results in this view.</p>
              ) : contributionView === 'cards' ? (
                <ContributionCards
                  rows={summary.byStrategy}
                  currentStrategyId={filters.strategyId}
                  onOpen={openStrategy}
                />
              ) : (
                // On the column table with its own layouts (N596); filters under `ps.`.
                <LayoutList
                  listId="performance.by-strategy"
                  label="Contribution by strategy"
                  columns={STRATEGY_CONTRIBUTION_COLUMNS}
                  rows={summary.byStrategy}
                  rowKey={(s) => `${s.strategyId}-${s.accountId}`}
                  addressPrefix="ps"
                  phoneStack
                  rowProps={(s) =>
                    filters.strategyId === s.strategyId
                      ? {}
                      : {
                          tabIndex: 0,
                          title: "Double-click to see this strategy's performance",
                          'aria-label': `${s.strategyNumber ? `${s.strategyNumber} ` : ''}${s.strategyName}: double-click or press Enter to see its performance`,
                          className:
                            'cursor-pointer select-none hover:bg-surface-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent',
                          onDoubleClick: () => openStrategy(s.strategyId),
                          onKeyDown: (e) => {
                            if (e.key === 'Enter' && e.target === e.currentTarget) {
                              openStrategy(s.strategyId);
                            }
                          },
                        }
                  }
                />
              )}
              <AccountSplit rows={summary.portfolio} />
              {summary.byStrategy.length > 1 && (
                <p className="text-xs text-ink-muted">
                  {contributionView === 'cards' && phone
                    ? 'Tap Show its performance to see a strategy on its own.'
                    : 'Double-click a strategy to see its own performance.'}{' '}
                  Today is the NYSE session of {formatDay(summary.today.sessionDate)}.
                </p>
              )}
            </Section>
            <Section title="Contribution by asset">
              {summary.byAsset.length === 0 ? (
                <p className="text-sm text-ink-muted">No asset results in this view.</p>
              ) : (
                <LayoutList
                  listId="performance.by-asset"
                  label="Contribution by asset"
                  columns={ASSET_CONTRIBUTION_COLUMNS}
                  rows={summary.byAsset}
                  rowKey={(a) => a.instrumentId}
                  addressPrefix="pa"
                  phoneStack
                />
              )}
            </Section>
          </div>

          <Section title="Trades">
            {data.trades.length === 0 ? (
              <p className="text-sm text-ink-muted">No trades in this view.</p>
            ) : (
              <>
                {/* §4.5: each options strategy's review strip, over the records listed. */}
                {optionsReviews(data.trades).map((r) => (
                  <OptionsReviewStrip key={r.strategyId} review={r} named />
                ))}
                {/* Its own layouts, apart from Execution › Cycles (N596). */}
                <CycleRecords
                  trades={data.trades}
                  when={when}
                  prefs={prefs}
                  label="Trades"
                  columnTools
                  rememberAs="performance.trades"
                  layoutList="performance.trades"
                />
              </>
            )}
            <p className="text-xs text-ink-muted">
              One trade is one strategy cycle, Entry to Exit, with each leg&apos;s part. Realized
              results only; open lots count once they close. Held counts NYSE trading days,
              including the day it opened.
            </p>
          </Section>

          <Section title="Positions held">
            {positions.length === 0 ? (
              <p className="text-sm text-ink-muted">Nothing held.</p>
            ) : (
              <LayoutList
                listId="performance.positions"
                label="Positions held"
                columns={OPEN_POSITION_COLUMNS}
                rows={positions}
                rowKey={(p) => `${p.runtimeId}-${p.instrumentId}`}
                addressPrefix="pp"
                phoneStack
              />
            )}
          </Section>

          <DataQuality summary={summary} when={when} />
        </>
      )}
    </div>
  );
}

/**
 * The headline figures in little space (N302): a strip of the numbers checked
 * first, then Returns / Risk / Trading as label and value lists, each value's
 * detail in grey beside it.
 */
export function HeadlineFigures({ layout }: { layout: PerformanceLayout }) {
  return (
    <div className="space-y-3">
      <dl
        className={`grid grid-cols-2 gap-px overflow-hidden rounded-md border border-line bg-line ${
          // As many columns as figures, so no empty cell is left (N517).
          layout.headline.length <= 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-4'
        }`}
      >
        {layout.headline.map((t) => (
          <div key={t.label} className="bg-surface px-3 py-2">
            <dt className="text-xs text-ink-muted">{t.label}</dt>
            <dd className="text-lg text-content-strong">
              <TileValue tile={t} />
            </dd>
            {t.detail && <dd className="text-xs text-ink-muted">{t.detail}</dd>}
          </div>
        ))}
      </dl>
      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-3">
        {layout.groups.map((g) => (
          <section key={g.title} aria-label={g.title}>
            <h3 className="text-xs font-semibold tracking-wide text-ink-muted uppercase">
              {g.title}
            </h3>
            <dl className="text-sm">
              {g.tiles.map((t) => (
                <div
                  key={t.label}
                  className="flex items-baseline justify-between gap-3 border-b border-line py-1 last:border-b-0"
                >
                  <dt className="text-ink">{t.label}</dt>
                  <dd className="flex flex-wrap items-baseline justify-end gap-x-1.5 text-right">
                    <span className="text-content-strong">
                      <TileValue tile={t} />
                    </span>
                    {t.detail && <span className="text-xs text-ink-muted">{t.detail}</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </div>
  );
}

/** A state machine's stays on paper, run by run (state-machine brief v1.4 §2.6, ADR 0124 P3b). */
function MachineStaysCard({ strategyId }: { strategyId: string }) {
  const [data, setData] = useState<MachineStaysDto | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    apiClient.strategies.machineStays(strategyId).then(
      (d) => !cancelled && setData(d),
      () => !cancelled && setFailed(true),
    );
    return () => {
      cancelled = true;
    };
  }, [strategyId]);
  const name = (id: string | null) =>
    id === null ? '' : (data?.states.find((s) => s.id === id)?.name ?? id);
  return (
    <Card aria-labelledby="machine-stays-heading">
      <h2 id="machine-stays-heading" className="section-title">
        States
      </h2>
      <p className="mt-1 text-sm text-ink-muted">
        A state machine is measured by its stays: days and P/L in each state since Start. Win rate
        and other cycle figures do not apply.
      </p>
      {failed ? (
        <Alert>Could not load the states.</Alert>
      ) : !data ? (
        <p className="mt-2 text-sm">Loading the states…</p>
      ) : data.runs.length === 0 ? (
        <p className="mt-2 text-sm">No run has started trading yet.</p>
      ) : (
        data.runs.map((r) => (
          <div key={r.runtimeId} className="mt-3 space-y-3">
            <h3 className="text-sm font-semibold">{r.accountName}</h3>
            <StateTotals stays={r.stays} name={name} />
            <details>
              <summary className="cursor-pointer text-sm">Every stay</summary>
              <div className="mt-2">
                <StaysTable stays={r.stays} name={name} />
              </div>
            </details>
          </div>
        ))
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Performance lists on the column table (list layouts rollout, N596)

type StrategyContribution = PerformanceSummaryDto['byStrategy'][number];
type AssetContribution = PerformanceSummaryDto['byAsset'][number];
const numOrNull = (v: string | null | undefined) =>
  v === null || v === undefined ? null : Number(v);

const STRATEGY_CONTRIBUTION_COLUMNS: ListColumn<StrategyContribution>[] = [
  {
    id: 'number',
    label: 'Number',
    cellClassName: 'whitespace-nowrap font-mono text-xs',
    sortValue: (s) => s.strategyNumber ?? '',
    filter: { kind: 'values', value: (s) => s.strategyNumber },
    cell: (s) => s.strategyNumber ?? '—',
  },
  {
    // One line, cut with "..." (N520); the full name on hover.
    id: 'strategy',
    label: 'Strategy',
    width: 192,
    cellClassName: 'font-medium',
    sortValue: (s) => s.strategyName,
    filter: { kind: 'values', value: (s) => s.strategyName },
    cell: (s) => <span title={s.strategyName}>{s.strategyName}</span>,
  },
  {
    id: 'type',
    label: 'Type',
    sortValue: (s) => s.category,
    filter: {
      kind: 'values',
      value: (s) => s.category,
      label: (v) => STRATEGY_CATEGORY_LABELS[v as StrategyContribution['category']] ?? v,
    },
    cell: (s) => <StrategyTypeTag category={s.category} />,
  },
  {
    id: 'account',
    label: 'Account',
    cellClassName: 'whitespace-nowrap text-xs',
    sortValue: (s) => s.accountName,
    filter: { kind: 'values', value: (s) => s.accountName },
    cell: (s) => <span title={s.accountName}>{accountDots(s.accountName)}</span>,
  },
  ...(
    [
      ['initialEquity', 'Initial equity'],
      ['holdingsValue', 'Holdings'],
      ['cash', 'Cash'],
      ['equity', 'Equity'],
    ] as const
  ).map(([key, label]): ListColumn<StrategyContribution> => ({
    id: key,
    label,
    numeric: true,
    sortValue: (s) => numOrNull(s.run?.[key]),
    filter: { kind: 'number', value: (s) => numOrNull(s.run?.[key]) },
    cell: (s) => (s.run ? formatMoney(s.run[key]) : '—'),
  })),
  {
    id: 'change',
    label: 'Change',
    numeric: true,
    sortValue: (s) => numOrNull(s.run?.changePct),
    filter: { kind: 'number', value: (s) => numOrNull(s.run?.changePct), pnl: true },
    cell: (s) => (
      <Signed value={s.run?.changePct ?? null}>{formatPct(s.run?.changePct ?? null, true)}</Signed>
    ),
  },
  {
    id: 'closedTrades',
    label: 'Closed trades',
    numeric: true,
    sortValue: (s) => (s.machine ? null : s.closedTrades),
    filter: { kind: 'number', value: (s) => (s.machine ? null : s.closedTrades) },
    cell: (s) => (s.machine ? <SeeStates strategyId={s.strategyId} short /> : s.closedTrades),
  },
  {
    id: 'today',
    label: 'Today',
    numeric: true,
    sortValue: (s) => numOrNull(s.todayPnl),
    filter: { kind: 'number', value: (s) => numOrNull(s.todayPnl), pnl: true },
    cell: (s) => (
      <>
        <Signed value={s.todayPnl}>{formatSignedMoney(s.todayPnl)}</Signed>
        <div className="text-xs">
          <Signed value={s.todayPct}>{formatPct(s.todayPct, true)}</Signed>
        </div>
      </>
    ),
  },
  {
    id: 'net',
    label: 'Net P/L',
    numeric: true,
    sortValue: (s) => numOrNull(s.net),
    filter: { kind: 'number', value: (s) => numOrNull(s.net), pnl: true },
    cell: (s) => <Signed value={s.net}>{formatSignedMoney(s.net)}</Signed>,
  },
  {
    id: 'returnOnPeak',
    label: 'Return on peak capital',
    numeric: true,
    sortValue: (s) => numOrNull(s.returnOnPeakCapitalPct),
    filter: { kind: 'number', value: (s) => numOrNull(s.returnOnPeakCapitalPct), pnl: true },
    cell: (s) => (
      <>
        <Signed value={s.returnOnPeakCapitalPct}>
          {formatPct(s.returnOnPeakCapitalPct, true)}
        </Signed>
        <div className="text-xs text-ink-muted">of {formatMoney(s.peakCapital)}</div>
      </>
    ),
  },
];

const ASSET_CONTRIBUTION_COLUMNS: ListColumn<AssetContribution>[] = [
  {
    id: 'instrument',
    label: 'Instrument',
    cellClassName: 'font-medium',
    sortValue: (a) => a.symbol,
    filter: { kind: 'values', value: (a) => a.symbol },
    cell: (a) => a.symbol,
  },
  {
    id: 'assetClass',
    label: 'Asset class',
    sortValue: (a) => ASSET_CLASS_LABELS[a.assetClass] ?? a.assetClass,
    filter: { kind: 'values', value: (a) => ASSET_CLASS_LABELS[a.assetClass] ?? a.assetClass },
    cell: (a) => ASSET_CLASS_LABELS[a.assetClass] ?? a.assetClass,
  },
  {
    id: 'net',
    label: 'Net P/L',
    numeric: true,
    sortValue: (a) => Number(a.net),
    filter: { kind: 'number', value: (a) => Number(a.net), pnl: true },
    cell: (a) => <Signed value={a.net}>{formatSignedMoney(a.net)}</Signed>,
  },
];

const RUN_STATUS_TEXT: Record<PositionDto['runtimeStatus'], string> = {
  running: 'Running',
  paused: 'Paused',
  stopped: 'Stopped',
};

const OPEN_POSITION_COLUMNS: ListColumn<PositionDto>[] = [
  {
    id: 'number',
    label: 'Number',
    cellClassName: 'whitespace-nowrap font-mono text-xs',
    sortValue: (p) => p.strategyNumber ?? '',
    filter: { kind: 'values', value: (p) => p.strategyNumber },
    cell: (p) => p.strategyNumber ?? '—',
  },
  {
    id: 'strategy',
    label: 'Strategy',
    cellClassName: 'font-medium',
    sortValue: (p) => p.strategyName,
    filter: { kind: 'values', value: (p) => p.strategyName },
    cell: (p) => p.strategyName,
  },
  {
    id: 'instrument',
    label: 'Instrument',
    sortValue: (p) => p.symbol,
    filter: { kind: 'values', value: (p) => p.symbol },
    cell: (p) => p.symbol,
  },
  {
    id: 'account',
    label: 'Account',
    sortValue: (p) => p.accountName,
    filter: { kind: 'values', value: (p) => p.accountName },
    cell: (p) => <AccountLabel name={p.accountName} mode={p.accountMode} />,
  },
  {
    id: 'quantity',
    label: 'Quantity',
    numeric: true,
    sortValue: (p) => Number(p.quantity),
    filter: { kind: 'number', value: (p) => Number(p.quantity) },
    cell: (p) => p.quantity,
  },
  {
    id: 'averageCost',
    label: 'Average cost',
    numeric: true,
    sortValue: (p) => numOrNull(p.averageCost),
    filter: { kind: 'number', value: (p) => numOrNull(p.averageCost) },
    cell: (p) => (p.averageCost ? formatMoney(p.averageCost) : '—'),
  },
  {
    id: 'status',
    label: 'Strategy status',
    sortValue: (p) => RUN_STATUS_TEXT[p.runtimeStatus],
    filter: { kind: 'values', value: (p) => RUN_STATUS_TEXT[p.runtimeStatus] },
    cell: (p) => RUN_STATUS_TEXT[p.runtimeStatus],
  },
];

const differenceColumns: ListColumn<BrokerDifferenceDto>[] = [
  {
    id: 'close',
    label: 'Close',
    cellClassName: 'whitespace-nowrap text-content',
    sortValue: (d) => d.sessionDate,
    filter: { kind: 'date', value: (d) => d.sessionDate },
    cell: (d) => (
      <>
        {formatDay(d.sessionDate)}
        <div className="text-xs">{closeLabel(d.closeStatus, d.closeSource)}</div>
      </>
    ),
  },
  {
    id: 'account',
    label: 'Account',
    sortValue: (d) => d.accountName,
    filter: { kind: 'values', value: (d) => d.accountName },
    cell: (d) => d.accountName,
  },
  {
    id: 'appEquity',
    label: 'App equity',
    numeric: true,
    sortValue: (d) => numOrNull(d.appEquity),
    filter: { kind: 'number', value: (d) => numOrNull(d.appEquity) },
    cell: (d) => (d.appEquity ? formatMoney(d.appEquity) : '—'),
  },
  {
    id: 'brokerEquity',
    label: 'Broker equity',
    numeric: true,
    sortValue: (d) => numOrNull(d.brokerEquity),
    filter: { kind: 'number', value: (d) => numOrNull(d.brokerEquity) },
    cell: (d) => (
      <>
        {d.brokerEquity ? formatMoney(d.brokerEquity) : 'Not reported'}
        {d.equityDifference && (!d.flagged || Math.abs(Number(d.equityDifference)) > 1) && (
          <div className="text-xs">{formatSignedMoney(d.equityDifference)} against the app</div>
        )}
      </>
    ),
  },
  {
    id: 'holdings',
    label: 'Holdings',
    sortValue: (d) => d.positions.length,
    filter: {
      kind: 'values',
      value: (d) => (d.positions.length === 0 ? 'Agree' : 'Differ'),
    },
    cell: (d) => (
      <>
        {d.positions.length === 0 ? (
          'Agree'
        ) : (
          <ul>
            {d.positions.map((p) => (
              <li key={p.instrumentId}>{describePositionDifference(p)}</li>
            ))}
          </ul>
        )}
        <DifferenceSplitView d={d} />
      </>
    ),
  },
];
