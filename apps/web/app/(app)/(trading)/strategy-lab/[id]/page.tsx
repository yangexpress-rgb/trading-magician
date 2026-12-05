import {
  eq,
  getStrategy,
  getStrategyVersion,
  listCycleTrades,
  listProcessRuns,
  listMlModels,
  listTransitions,
  machineRunState,
  machineStays,
  listTenantInstruments,
  listWheelSales,
  loadOptionSignals,
  optionUnderlyingOptions,
  pilotOf,
  preferredLegAccountId,
  runPositions,
  schema,
  StrategyError,
  strategyIdByLabNumber,
  withTenant,
  type StrategyRunState,
  type Transaction,
} from '@tm/db';
import type { StrategyRunStateDto } from '@tm/contracts';
import {
  addDays,
  formatDateTime,
  isLabNumber,
  ivGateUnderlying,
  nyDate,
  signalAt,
  optionsTradingEnabled,
  STATUS_LABELS,
  tradingDaysBetween,
  type StrategyDefinition,
} from '@tm/domain';
import { Badge, buttonClasses, Card, ModeBadge, PageHeader } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ShareButton } from '@/components/sharing/share-button';
import { SharedBy } from '@/components/sharing/shared-by';
import { RowVersionProvider } from '@/components/strategy/row-version';
import { StrategyNameHeading } from '@/components/strategy/strategy-name';
import { StrategyTheoryLine } from '@/components/strategy/strategy-theory';
import { StrategyStatusBadge } from '@/components/strategy-status-badge';
import { RunStateBadge } from '@/components/strategy/run-state';
import { DocumentTitle } from '@/components/document-title';
import { isAdmin } from '@/lib/server/admin';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';
import { MachineView, type MachineRunView } from '@/components/strategy/machine-view';
import { PositionsSection, type PositionsRun } from '@/components/strategy/positions-section';
import { ProcessSection } from '@/components/strategy/process-section';
import { IvGateCard } from '@/components/strategy/iv-gate-card';
import { WheelSalesSection } from '@/components/strategy/wheel-sales-section';
import { StrategyTradesSection } from '@/components/strategy/trades-section';
import { StrategyTypeTag } from '@/components/strategy/strategy-type';
import { strategyTitle } from '@/lib/strategy-title';
import { StrategyEditor } from './strategy-editor';

// A fixed title arrives with the first paint, so the page is never without
// one; DocumentTitle then puts the S number and name on the tab (N444, N461).
export const metadata: Metadata = { title: 'Strategy' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function StrategyPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const tenant = await requireTenant();
  // A Lab number (ADR 0065) opens the strategy's canonical URL.
  if (!UUID.test(id)) {
    const number = decodeURIComponent(id);
    if (!isLabNumber(number)) notFound();
    const found = await withTenant(appDb(), tenant, (tx) => strategyIdByLabNumber(tx, number));
    if (!found) notFound();
    redirect(`/strategy-lab/${found}`);
  }
  const profile = await getProfile(tenant);
  const prefs = { timeZone: profile.timezone, locale: profile.locale };
  const loaded = await withTenant(appDb(), tenant, async (tx) => {
    const strategy = await getStrategy(tx, id);
    // Every live cycle across the strategy's runs, one record each (brief v0.2 §3.3).
    const trades = await listCycleTrades(tx, { strategyIds: [strategy.id] });
    // A process's stopped runs keep their Sales section (§4.4): the runs its records name.
    const active = new Set(strategy.runs.map((r) => r.runtimeId));
    const stoppedRuns = strategy.definition.process
      ? [
          ...new Map(
            trades.filter((t) => !active.has(t.runtimeId)).map((t) => [t.runtimeId, t]),
          ).values(),
        ].map((t): StoppedSalesRun => ({
          runtimeId: t.runtimeId,
          accountName: t.legs[0]?.accountName ?? '',
          accountMode: t.mode,
          versionNo: t.versionNo,
          startedAt: t.runStartedAt,
        }))
      : [];
    const salesRunIds = [...active, ...stoppedRuns.map((r) => r.runtimeId)];
    return {
      strategy,
      machineRuns: await machineRunsOf(tx, strategy),
      // What each started run holds (N409), for every strategy type.
      positions: await Promise.all(
        strategy.runs.map(async (r): Promise<PositionsRun> => ({
          runtimeId: r.runtimeId,
          accountName: r.accountName,
          accountMode: r.accountMode,
          status: r.status,
          positions: await runPositions(tx, r.runtimeId),
        })),
      ),
      trades,
      stoppedRuns,
      // A Wheel's sales and attribution (N407, N408), for running and stopped runs alike.
      wheelSales: strategy.definition.process ? await listWheelSales(tx, salesRunIds) : new Map(),
      // Each process run's units, blocks and moves (§6, P3, N429).
      processRuns: strategy.definition.process
        ? await listProcessRuns(
            tx,
            strategy.runs.map((r) => r.runtimeId),
          )
        : new Map(),
      runDefinitions: strategy.definition.process
        ? await runDefinitionsOf(tx, strategy, stoppedRuns)
        : new Map<string, StrategyDefinition>(),
      instruments: await listTenantInstruments(tx),
      optionUnderlyings: await optionUnderlyingOptions(tx),
      mlModels: await listMlModels(tx),
      accounts: await tx
        .select({
          id: schema.tradingAccounts.id,
          nickname: schema.tradingAccounts.nickname,
          mode: schema.tradingAccounts.mode,
          maxExposure: schema.tradingAccounts.maxExposure,
          dailyLossLimit: schema.tradingAccounts.dailyLossLimit,
          pilotMaxOrder: schema.tradingAccounts.pilotMaxOrder,
          pilotMaxExposure: schema.tradingAccounts.pilotMaxExposure,
          pilotEndedAt: schema.tradingAccounts.pilotEndedAt,
          brokerEquity: schema.tradingAccounts.brokerEquity,
          brokerDayTrades: schema.tradingAccounts.brokerDayTrades,
          brokerMargin: schema.tradingAccounts.brokerMargin,
        })
        .from(schema.tradingAccounts)
        .where(eq(schema.tradingAccounts.isActive, true))
        .orderBy(schema.tradingAccounts.nickname),
      preferredAccountId: await preferredLegAccountId(tx),
      // P2 (N566): the IV gate's reading now, the one the next decision would use.
      ivGate: await (async () => {
        const id = ivGateUnderlying(strategy.definition);
        if (!id) return undefined;
        const list = (await loadOptionSignals(tx, [id], addDays(nyDate(new Date()), -14))).get(id);
        return { id, signal: signalAt(list, Date.now(), (ms) => nyDate(new Date(ms))) };
      })(),
    };
  }).catch((e: unknown) => {
    if (e instanceof StrategyError && e.code === 'not_found') notFound();
    throw e;
  });
  // Recorded options underlyings (options brief v2 §6) are offered only by the options picker.
  const { strategy, instruments, optionUnderlyings, mlModels } = loaded;
  // New legs start on the Alpaca paper account when there is one (pickLegAccount).
  const accounts = loaded.accounts.map(
    ({ pilotMaxOrder, pilotMaxExposure, pilotEndedAt, ...a }) => ({
      ...a,
      pilot: pilotOf({ mode: a.mode, pilotMaxOrder, pilotMaxExposure, pilotEndedAt }),
      isDefault: a.id === loaded.preferredAccountId,
    }),
  );

  // Moved from the side column into the Execution section (N176).
  const versionsCard = (
    <Card aria-labelledby="versions-heading">
      <h2 id="versions-heading" className="section-title">
        Versions and status history
      </h2>
      {strategy.versions.length === 0 ? (
        <p className="mt-1 text-sm text-ink-muted">
          Draft only. A version is saved when the strategy starts.
        </p>
      ) : (
        <ul className="mt-2 space-y-1 text-sm">
          {strategy.versions.map((v) => (
            <li key={v.id}>
              <Link href={`/strategy-lab/${strategy.id}/versions/${v.versionNo}`}>
                Version {v.versionNo}
              </Link>
              {v.id === strategy.currentVersion?.id && ' (current)'}
              {v.capitalChange && ' · initial capital changed'} ·{' '}
              {formatDateTime(v.createdAt, prefs)}
            </li>
          ))}
        </ul>
      )}
      {strategy.hasUnpublishedChanges && strategy.currentVersion && (
        <p className="mt-2 text-sm text-ink-muted">
          The draft has changes since the current version.
        </p>
      )}
      {strategy.statusHistory.length > 0 && (
        <>
          <h3 className="mt-4 text-sm font-semibold">Status history</h3>
          <ul className="mt-1 space-y-1 text-sm">
            {strategy.statusHistory.map((h) => (
              <li key={`${h.changedAt.toISOString()}-${h.toStatus}`}>
                {STATUS_LABELS[h.fromStatus]} → {STATUS_LABELS[h.toStatus]}
                {h.versionNo !== null && h.toStatus === 'actively_executing'
                  ? ` (version ${h.versionNo})`
                  : ''}{' '}
                · {formatDateTime(h.changedAt, prefs)}
                {h.reason && <span className="block text-ink-muted">{h.reason}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );

  return (
    <RowVersionProvider initial={strategy.rowVersion}>
      <DocumentTitle title={strategyTitle(strategy)} />
      <p className="mb-2 text-sm">
        <Link href="/strategy-lab">← All strategies</Link>
      </p>
      <PageHeader
        // Its S number, then its name (N444); double-click the name to rename it (N190).
        title={
          <StrategyNameHeading
            strategyId={strategy.id}
            number={strategy.labNumber}
            name={strategy.name}
            initialRowVersion={strategy.rowVersion}
          />
        }
        // The theory it refers to, under its name; double-click to change it (N191).
        subtitle={
          <StrategyTheoryLine
            strategyId={strategy.id}
            library={strategy.library}
            initialRowVersion={strategy.rowVersion}
            editable={strategy.status !== 'actively_executing'}
          />
        }
        description={strategy.description || undefined}
        actions={
          <>
            {strategy.currentVersion && <Badge>Version {strategy.currentVersion.versionNo}</Badge>}
            <StrategyStatusBadge status={strategy.displayStatus} />
            <RunStateBadge run={strategy.run} />
            {/* Its type, from its rules (N413). */}
            <StrategyTypeTag category={strategy.category} />
            <ModeBadge mode="paper" />
            <Link
              href={`/strategy-lab?copy=${strategy.id}`}
              className={buttonClasses('secondary', 'sm')}
            >
              Make a copy
            </Link>
            {/* Sharing shares the strategy, never its optional theory (ADR 0056, 0072). */}
            {strategy.labNumber && (
              <ShareButton
                source={{ kind: 'lab', strategyId: strategy.id }}
                label={`${strategy.labNumber} ${strategy.name}`}
                isAdmin={await isAdmin()}
                size="sm"
              />
            )}
          </>
        }
      />
      {strategy.sharedBy && (
        <div className="-mt-4 mb-4">
          <SharedBy sharedBy={strategy.sharedBy} prefs={prefs} />
        </div>
      )}
      <PositionsSection runs={loaded.positions} prefs={prefs} />
      <ProcessSection
        runs={strategy.runs.flatMap((r) => {
          const process = loaded.processRuns.get(r.runtimeId);
          const definition = loaded.runDefinitions.get(r.runtimeId);
          return process && definition?.process
            ? [
                {
                  runtimeId: r.runtimeId,
                  accountName: r.accountName,
                  accountMode: r.accountMode,
                  definition,
                  process,
                },
              ]
            : [];
        })}
        prefs={prefs}
      />
      {loaded.ivGate && (
        <IvGateCard
          definition={strategy.definition}
          signal={loaded.ivGate.signal}
          symbol={instruments.find((i) => i.id === loaded.ivGate?.id)?.symbol ?? 'the underlying'}
        />
      )}
      <WheelSalesSection
        runs={[
          ...strategy.runs.map((r) => ({ ...r, startedAt: undefined })),
          ...loaded.stoppedRuns,
        ].flatMap((r) => {
          const sales = loaded.wheelSales.get(r.runtimeId);
          return sales
            ? [
                {
                  runtimeId: r.runtimeId,
                  accountName: r.accountName,
                  accountMode: r.accountMode,
                  sales,
                  definition: loaded.runDefinitions.get(r.runtimeId),
                  stoppedFrom: r.startedAt,
                },
              ]
            : [];
        })}
        prefs={prefs}
      />
      <StrategyTradesSection strategyId={strategy.id} trades={loaded.trades} prefs={prefs} />
      {strategy.form === 'state_machine' && strategy.machine ? (
        <MachineView
          strategyId={strategy.id}
          strategyName={
            strategy.labNumber ? `${strategy.labNumber} ${strategy.name}` : strategy.name
          }
          status={strategy.status}
          run={strategy.run && runDto(strategy.run)}
          runs={strategy.runs.map(runDto)}
          machine={strategy.machine}
          carrier={strategy.definition}
          machineRuns={loaded.machineRuns}
          instruments={instruments}
          accounts={accounts}
          timeZone={profile.timezone}
          baseCurrency={profile.baseCurrency}
          history={versionsCard}
          initialRowVersion={strategy.rowVersion}
        />
      ) : (
        <StrategyEditor
          strategyId={strategy.id}
          strategyName={
            strategy.labNumber ? `${strategy.labNumber} ${strategy.name}` : strategy.name
          }
          status={strategy.status}
          run={strategy.run && runDto(strategy.run)}
          runs={strategy.runs.map(runDto)}
          initialDefinition={strategy.definition}
          initialRowVersion={strategy.rowVersion}
          instruments={instruments}
          optionsTrading={optionsTradingEnabled()}
          optionUnderlyings={optionUnderlyings.map((u) => ({
            id: u.id,
            symbol: u.symbol,
            latestAsOf: u.latestAsOf,
            latestClose: u.latestClose ?? null,
          }))}
          mlModels={mlModels}
          accounts={accounts}
          timeZone={profile.timezone}
          baseCurrency={profile.baseCurrency}
          history={versionsCard}
        />
      )}
    </RowVersionProvider>
  );
}

/** A run as the client gets it: dates as ISO text (N308). */
function runDto(r: StrategyRunState): StrategyRunStateDto {
  return { ...r, startedAt: r.startedAt.toISOString() };
}

/**
 * The definition each run is pinned to (a run keeps its version's blocks
 * while the draft changes), or the strategy's own when it has no version.
 */
/** A stopped run of a process, named by its cycle records (§4.4). */
interface StoppedSalesRun {
  runtimeId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  versionNo: number | null;
  startedAt: string;
}

async function runDefinitionsOf(
  tx: Transaction,
  strategy: Awaited<ReturnType<typeof getStrategy>>,
  stopped: readonly StoppedSalesRun[] = [],
): Promise<Map<string, StrategyDefinition>> {
  const out = new Map<string, StrategyDefinition>();
  const byVersion = new Map<number, StrategyDefinition>();
  for (const r of [...strategy.runs, ...stopped]) {
    let def = strategy.definition;
    if (r.versionNo !== null) {
      const known = byVersion.get(r.versionNo);
      def =
        known ??
        (await getStrategyVersion(tx, strategy.id, r.versionNo)
          .then((v) => v.definition)
          .catch(() => strategy.definition));
      byVersion.set(r.versionNo, def);
    }
    out.set(r.runtimeId, def);
  }
  return out;
}

/** Each run's machine state and transitions, for a state machine (ADR 0124 P3a). */
async function machineRunsOf(
  tx: Transaction,
  strategy: Awaited<ReturnType<typeof getStrategy>>,
): Promise<MachineRunView[]> {
  if (strategy.form !== 'state_machine') return [];
  const out: MachineRunView[] = [];
  for (const r of strategy.runs) {
    const m = await machineRunState(tx, r.runtimeId);
    // A state machine's own transitions (an options process writes kind `process`).
    const transitions = (await listTransitions(tx, r.runtimeId)).flatMap((t) =>
      t.kind === 'process' ? [] : [{ ...t, kind: t.kind }],
    );
    const last = m?.switches.at(-1);
    const since = m?.confirmedAt ? (last?.on ?? m.start.on) : (m?.proposal?.since ?? null);
    const stays = await machineStays(tx, r.runtimeId, nyDate(new Date()));
    out.push({
      runtimeId: r.runtimeId,
      accountName: r.accountName,
      currentStateId: m?.confirmedAt
        ? (last?.toStateId ?? m.start.stateId)
        : (m?.proposal?.stateId ?? null),
      since,
      daysInState:
        since && m?.lastDecidedOn ? tradingDaysBetween(since, m.lastDecidedOn) + 1 : null,
      lastDecidedOn: m?.lastDecidedOn ?? null,
      confirmed: m?.confirmedAt !== undefined,
      proposal: m?.proposal
        ? {
            ...m.proposal,
            legs: m.proposal.legs.map(({ symbol, side, quantity }) => ({ symbol, side, quantity })),
          }
        : null,
      transitions: transitions.map((t) => ({
        seq: t.seq,
        kind: t.kind,
        decidedOn: t.decidedOn,
        fromStateId: t.fromStateId,
        toStateId: t.toStateId,
        rowId: t.rowId,
        why: t.why as MachineRunView['transitions'][number]['why'],
        entered: t.entered as MachineRunView['transitions'][number]['entered'],
        outcome: t.outcome,
        rounds: t.rounds,
        completedOn: t.completedOn,
      })),
      stays: stays.map((x) => ({ ...x, returnPct: null })),
    });
  }
  return out;
}
