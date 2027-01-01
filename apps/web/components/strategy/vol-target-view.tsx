'use client';

import { ApiError, type StrategyDetailDto, type StrategyRunStateDto } from '@tm/contracts';
import {
  capitalOf,
  volTargetSummary,
  type StrategyDefinition,
  type StrategyStatus,
  type VolTargetDefinition,
} from '@tm/domain';
import { Alert, Button, Card, ModeBadge } from '@tm/ui';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  EditorContext,
  type AccountOption,
  type EditorContextValue,
  type InstrumentOption,
} from '@/components/strategy/editor-context';
import { useBacktests, type BacktestsState } from '@/components/strategy/backtest';
import {
  BackTestSection,
  backtestStanding,
  ExecutionSection,
  useValidation,
} from '@/components/strategy/lifecycle';
import { MiniInput, MiniSelect } from '@/components/strategy/fields';
import { InitialCapitalField } from '@/components/strategy/initial-capital-field';
import { InstrumentSelect } from '@/components/strategy/instrument-select';
import { PageSection } from '@/components/strategy/page-sections';
import { useRowVersion } from '@/components/strategy/row-version';
import { apiClient } from '@/lib/api-client';

/** A run's vol-target state as the page gets it (N994). */
export interface VolTargetRunView {
  runtimeId: string;
  accountName: string;
  /** The newest close's reading in one line, or null before the first pass. */
  latestLine: string | null;
  latestOn: string | null;
  /** The blend the run holds toward: the newest decision close's. */
  heldLine: string | null;
  heldOn: string | null;
  lastOutcome: { on: string; text: string } | null;
  rebalancing: boolean;
}

/** Short plain numbers: 15.6%, 70%, 1.6×. */
const pct = (v: string) => `${Number(Number(v).toFixed(1))}%`;

/** The one line for a back test's last reading (the same words as the run's status line). */
export function readingLine(
  def: VolTargetDefinition,
  r: {
    vol: string | null;
    leverage: string | null;
    basePct: string | null;
    leveragedPct: string | null;
    cashPct: string | null;
  },
  symbol: (id: string) => string,
): string {
  const a = def.allocation;
  if (r.vol === null || r.leverage === null)
    return `Target leverage not known yet: ${symbol(a.baseInstrumentId)} has too little history for a ${a.volWindow}-day volatility`;
  const share = (v: string | null, name: string) =>
    v !== null && Number(v) > 0 ? [`${pct(v)} ${name}`] : [];
  const parts = [
    ...share(r.basePct, symbol(a.baseInstrumentId)),
    ...share(r.leveragedPct, symbol(a.leveragedInstrumentId)),
    ...share(r.cashPct, 'cash'),
  ];
  return `Target leverage ${Number(Number(r.leverage).toFixed(2))}× (${a.volWindow}-day vol ${pct(r.vol)} vs ${Number(a.targetVolPct)}% target): ${parts.join(' / ')}`;
}

/**
 * A vol-target allocation's page (N994, ADR 0256): one plain line with the target leverage
 * and blend, the parameters in words, and the plumbing (fields, risk, rebalance records)
 * collapsed. Back test and Start are the usual sections.
 */
export function VolTargetView({
  strategyId,
  strategyName,
  tags,
  status,
  run,
  runs,
  volTarget,
  carrier,
  volTargetRuns,
  instruments: initialInstruments,
  accounts,
  timeZone,
  baseCurrency,
  history,
  initialRowVersion,
}: {
  initialRowVersion: number;
  strategyId: string;
  strategyName: string;
  tags?: readonly string[] | undefined;
  status: StrategyStatus;
  run: StrategyRunStateDto | null;
  runs: readonly StrategyRunStateDto[];
  volTarget: VolTargetDefinition;
  carrier: StrategyDefinition;
  volTargetRuns: readonly VolTargetRunView[];
  instruments: readonly InstrumentOption[];
  accounts: readonly AccountOption[];
  timeZone: string;
  baseCurrency: string;
  history: ReactNode;
}) {
  const router = useRouter();
  const [rowVersion, setRowVersion] = useRowVersion(initialRowVersion);
  const { state: validation } = useValidation(strategyId, rowVersion);
  const backtests = useBacktests(strategyId);
  const { latestText, draftTested } = backtestStanding(backtests, validation, false);
  const [instruments, setInstruments] = useState<readonly InstrumentOption[]>(initialInstruments);
  const addInstrument = useCallback(
    (found: InstrumentOption) =>
      setInstruments((list) =>
        list.some((i) => i.id === found.id)
          ? list
          : [...list, found].sort((a, b) => a.symbol.localeCompare(b.symbol)),
      ),
    [],
  );
  const editable = status !== 'actively_executing';
  const [draft, setDraft] = useState<VolTargetDefinition>(volTarget);
  const [base, setBase] = useState<VolTargetDefinition>(volTarget);
  const dirty = JSON.stringify(draft) !== JSON.stringify(base);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const serverIssues = useMemo(() => {
    const m = new Map<string, string>();
    if (validation.kind === 'ready')
      for (const issue of [...validation.result.errors, ...validation.result.warnings]) {
        const k = issue.path.filter((p): p is string | number => typeof p !== 'symbol').join('.');
        if (!m.has(k)) m.set(k, issue.message);
      }
    return m;
  }, [validation]);
  const issueAt = (path: readonly (string | number)[]) =>
    dirty ? undefined : serverIssues.get(path.join('.'));
  const symbols = useMemo(() => new Map(instruments.map((i) => [i.id, i.symbol])), [instruments]);
  const symbol = (id: string) => symbols.get(id) ?? '?';

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const saveDefinition = async (next: VolTargetDefinition) => {
    setSaving(true);
    setError(null);
    try {
      const detail = await apiClient.strategies.update(strategyId, {
        rowVersion,
        definition: next as never,
      });
      setBase(next);
      setDraft(next);
      setRowVersion(detail.rowVersion);
      router.refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save. Try again.');
    } finally {
      setSaving(false);
    }
  };

  const set = (fn: (d: VolTargetDefinition) => void) =>
    setDraft((d) => {
      const next = structuredClone(d);
      fn(next);
      return next;
    });
  const a = draft.allocation;

  const ctx: EditorContextValue = useMemo(
    () => ({
      instruments,
      addInstrument,
      accounts,
      timeZone,
      baseCurrency,
      issueAt: () => undefined,
      editable,
      slotMode: 'none',
      universeClasses: [],
    }),
    [instruments, addInstrument, accounts, timeZone, baseCurrency, editable],
  );

  const running = volTargetRuns.find((r) => r.latestLine);
  const lastReading = latestReading(backtests);

  return (
    <EditorContext.Provider value={ctx}>
      <div className="space-y-10">
        <PageSection
          id="strategy"
          description="A vol-target allocation: leverage = target volatility ÷ the base's realized volatility, held as a blend of the 1× and 3× instruments, the rest in cash."
        >
          <Card aria-labelledby="voltarget-now-heading">
            <h2 id="voltarget-now-heading" className="section-title">
              Target leverage now
            </h2>
            {running ? (
              <p className="mt-1 text-base text-content">
                {running.latestLine}
                <span className="text-sm text-ink-muted"> (close of {running.latestOn})</span>
              </p>
            ) : lastReading ? (
              <p className="mt-1 text-base text-content">
                {readingLine(volTarget, lastReading, symbol)}
                <span className="text-sm text-ink-muted">
                  {' '}
                  (close of {lastReading.on}, from the latest back test)
                </span>
              </p>
            ) : (
              <p className="mt-1 text-sm text-ink-muted">
                Known after the first back test or the first close on paper.
              </p>
            )}
            <ul className="mt-3 space-y-1 text-sm text-content">
              {volTargetSummary(volTarget, symbol).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </Card>

          <details className="rounded-lg border border-line p-3" open={dirty || undefined}>
            <summary className="cursor-pointer text-base font-semibold">Parameters</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <InstrumentSelect
                id="vt-base"
                label="1× instrument (its volatility sets the leverage)"
                value={a.baseInstrumentId}
                tradableOnly
                allowContext={false}
                error={issueAt(['allocation', 'baseInstrumentId'])}
                onChange={(id) => set((d) => void (d.allocation.baseInstrumentId = id))}
              />
              <InstrumentSelect
                id="vt-leveraged"
                label="3× instrument"
                value={a.leveragedInstrumentId}
                tradableOnly
                allowContext={false}
                error={issueAt(['allocation', 'leveragedInstrumentId'])}
                onChange={(id) => set((d) => void (d.allocation.leveragedInstrumentId = id))}
              />
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <MiniInput
                id="vt-target"
                label="Target volatility, %"
                inputMode="decimal"
                value={a.targetVolPct}
                disabled={!editable}
                error={issueAt(['allocation', 'targetVolPct'])}
                onChange={(e) =>
                  set((d) => void (d.allocation.targetVolPct = e.target.value.trim()))
                }
              />
              <MiniInput
                id="vt-window"
                label="Volatility window, trading days"
                inputMode="numeric"
                value={String(a.volWindow)}
                disabled={!editable}
                error={issueAt(['allocation', 'volWindow'])}
                onChange={(e) =>
                  set(
                    (d) => void (d.allocation.volWindow = Number.parseInt(e.target.value, 10) || 0),
                  )
                }
              />
              <MiniInput
                id="vt-cap"
                label="Leverage cap, × (at most 3)"
                inputMode="decimal"
                value={a.maxLeverage}
                disabled={!editable}
                error={issueAt(['allocation', 'maxLeverage'])}
                onChange={(e) =>
                  set((d) => void (d.allocation.maxLeverage = e.target.value.trim()))
                }
              />
              <MiniSelect
                id="vt-cadence"
                label="Rebalance"
                value={a.cadence}
                disabled={!editable}
                onChange={(e) =>
                  set((d) => void (d.allocation.cadence = e.target.value as 'weekly' | 'daily'))
                }
              >
                <option value="weekly">Weekly (the week&apos;s last close)</option>
                <option value="daily">Daily (every close)</option>
              </MiniSelect>
              <MiniInput
                id="vt-band"
                label="Band, points (0 = always rebalance)"
                inputMode="decimal"
                value={a.bandPct}
                disabled={!editable}
                error={issueAt(['allocation', 'bandPct'])}
                onChange={(e) => set((d) => void (d.allocation.bandPct = e.target.value.trim()))}
              />
            </div>
            <div className="mt-3">
              <InitialCapitalField
                capital={capitalOf(draft)}
                editable={editable}
                running={!editable}
                machine
                onCommit={(capital) => set((d) => void (d.initialCapital = capital))}
                onSaveRunning={
                  editable
                    ? undefined
                    : (capital) => saveDefinition({ ...base, initialCapital: capital })
                }
                error={issueAt(['initialCapital'])}
              />
            </div>
            <details className="mt-3 rounded-md border border-line p-2">
              <summary className="cursor-pointer text-sm font-semibold">Risk and execution</summary>
              <div className="mt-2 grid gap-3 sm:grid-cols-3">
                {(
                  [
                    ['maxOrderPctEquity', 'Largest order, % of equity'],
                    ['maxStrategyPctEquity', 'Largest holding, % of equity'],
                    ['priceCollarPct', 'Price collar, %'],
                    ['maxDrawdownPct', 'Pause at drawdown, %'],
                    ['dailyLossLimit', 'Daily loss limit, $'],
                  ] as const
                ).map(([field, label]) => (
                  <MiniInput
                    key={field}
                    id={`vt-risk-${field}`}
                    label={label}
                    inputMode="decimal"
                    value={draft.risk[field] ?? ''}
                    placeholder="Not set"
                    disabled={!editable}
                    error={issueAt(['risk', field])}
                    onChange={(e) =>
                      set((d) => {
                        const v = e.target.value.trim();
                        d.risk = Object.fromEntries(
                          Object.entries({ ...d.risk, [field]: v }).filter(([, x]) => x !== ''),
                        ) as VolTargetDefinition['risk'];
                      })
                    }
                  />
                ))}
              </div>
            </details>
            {editable && (
              <div className="mt-3 flex items-center gap-2">
                <Button disabled={!dirty || saving} onClick={() => saveDefinition(draft)}>
                  {saving ? 'Saving…' : 'Save'}
                </Button>
                {dirty && (
                  <Button variant="ghost" onClick={() => setDraft(base)}>
                    Discard changes
                  </Button>
                )}
              </div>
            )}
            {!editable && (
              <p className="mt-2 text-sm text-ink-muted">
                Stop the strategy to change its parameters.
              </p>
            )}
            {error && (
              <div className="mt-2">
                <Alert>{error}</Alert>
              </div>
            )}
          </details>
        </PageSection>
        <PageSection
          id="back-test"
          description="Replays the blend over daily bars: decided at each close, filled at the next open. Results are estimates, not guarantees."
        >
          <BackTestSection
            backtests={backtests}
            dirty={dirty}
            validation={validation}
            latestText={latestText}
            draftTested={draftTested}
            definition={carrier}
            instruments={instruments}
            volTarget={volTarget}
          />
          <VolTargetBacktestCard backtests={backtests} def={volTarget} symbol={symbol} />
        </PageSection>
        <PageSection
          id="execution"
          badge={<ModeBadge mode="paper" />}
          description="Start rebalances to the newest decision close's blend at the next open; after that, at each decision close."
        >
          {volTargetRuns.map((r) => (
            <Card key={r.runtimeId} aria-label={`Run on ${r.accountName}`}>
              <h3 className="text-base font-semibold">On {r.accountName}</h3>
              <p className="mt-1 text-content">{r.latestLine ?? 'Waiting for the first close.'}</p>
              <details className="mt-2 text-sm">
                <summary className="cursor-pointer text-ink-muted">Details</summary>
                <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                  <dt className="text-ink-muted">Newest close read</dt>
                  <dd>{r.latestOn ?? '—'}</dd>
                  <dt className="text-ink-muted">Holding toward</dt>
                  <dd>{r.heldLine ? `${r.heldLine} (decided ${r.heldOn})` : '—'}</dd>
                  <dt className="text-ink-muted">Last decision</dt>
                  <dd>{r.lastOutcome ? `${r.lastOutcome.on}: ${r.lastOutcome.text}` : '—'}</dd>
                  <dt className="text-ink-muted">Rebalance in progress</dt>
                  <dd>{r.rebalancing ? 'Yes' : 'No'}</dd>
                </dl>
              </details>
            </Card>
          ))}
          <ExecutionSection
            strategyId={strategyId}
            strategyName={strategyName}
            tags={tags}
            status={status}
            run={run}
            runs={runs}
            rowVersion={rowVersion}
            dirty={dirty}
            definition={carrier}
            volTarget={volTarget}
            validation={validation}
            latestText={latestText}
            draftTested={draftTested}
            onChanged={(detail: StrategyDetailDto) => {
              setRowVersion(detail.rowVersion);
              router.refresh();
            }}
            history={history}
          />
        </PageSection>
      </div>
    </EditorContext.Provider>
  );
}

function latestReading(backtests: BacktestsState) {
  const r = backtests.selected?.run.result?.volTarget?.lastReading;
  return r ?? null;
}

/** The selected back test's rebalances, collapsed (the plumbing). */
function VolTargetBacktestCard({
  backtests,
  def,
  symbol,
}: {
  backtests: BacktestsState;
  def: VolTargetDefinition;
  symbol: (id: string) => string;
}) {
  const report = backtests.selected?.run.result?.volTarget;
  if (!report) return null;
  const base = symbol(def.allocation.baseInstrumentId);
  const lev = symbol(def.allocation.leveragedInstrumentId);
  const outcome: Record<string, string> = {
    orders: 'Traded',
    on_target: 'On target',
    within_band: 'Within the band',
    no_price: 'No price',
  };
  return (
    <Card aria-labelledby="voltarget-bt-heading">
      <h2 id="voltarget-bt-heading" className="section-title">
        Leverage over the run
      </h2>
      <p className="text-sm text-content">
        Average target leverage{' '}
        {report.averageLeverage ? `${Number(Number(report.averageLeverage).toFixed(2))}×` : '—'};{' '}
        {report.rebalances.length} decision closes ({report.cadence}), {report.traded} traded.
      </p>
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer text-ink-muted">Each decision close</summary>
        <div className="mt-2 max-h-96 overflow-auto">
          <table className="w-full text-left tabular-nums">
            <thead>
              <tr className="text-ink-muted">
                <th className="pr-3">Close</th>
                <th className="pr-3">Vol</th>
                <th className="pr-3">Leverage</th>
                <th className="pr-3">{base}</th>
                <th className="pr-3">{lev}</th>
                <th className="pr-3">Cash</th>
                <th className="pr-3">Outcome</th>
                <th>Orders</th>
              </tr>
            </thead>
            <tbody>
              {report.rebalances.map((r) => (
                <tr key={r.index}>
                  <td className="pr-3">
                    {r.on}
                    {r.kind === 'start' ? ' (start)' : ''}
                  </td>
                  <td className="pr-3">{r.vol ? pct(r.vol) : '—'}</td>
                  <td className="pr-3">{Number(Number(r.leverage).toFixed(2))}×</td>
                  <td className="pr-3">{pct(r.basePct)}</td>
                  <td className="pr-3">{pct(r.leveragedPct)}</td>
                  <td className="pr-3">{pct(r.cashPct)}</td>
                  <td className="pr-3">{outcome[r.outcome] ?? r.outcome}</td>
                  <td>{r.orders}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </Card>
  );
}
