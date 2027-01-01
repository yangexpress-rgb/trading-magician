import {
  getStrategy,
  getStrategyVersion,
  listBacktests,
  listCloseDecisions,
  listCycleTrades,
  listStrategyEntryChecks,
  listProcessRuns,
  listTenantInstruments,
  listWheelSales,
  loadTradeRecords,
  cycleHeads,
  dryRunTwinReport,
  runRejectedToday,
  runDecisionStates,
  retainedRuns,
  runPositions,
  StrategyError,
  strategyIdByLabNumber,
  withTenant,
  type Transaction,
} from '@tm/db';
import {
  cycleTimelines,
  isLabNumber,
  nextWheelDecision,
  nyDate,
  openingOrderBySymbol,
  processBlocks,
  sentOrders,
  type StrategyDefinition,
} from '@tm/domain';
import { Badge, buttonClasses, PageHeader } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { DocumentTitle } from '@/components/document-title';
import {
  MachineCurrentState,
  MachineStateTimes,
  MachineTransitions,
} from '@/components/execution/machine-state';
import {
  BrokerOrders,
  SetPositions,
  TradeSummary,
  TradeTimelines,
  type SummaryRun,
  type TimelineCycle,
} from '@/components/execution/options-execution';
import { StrategyRunStatsCard } from '@/components/execution/strategy-run-stats';
import { EntryChecksSection } from '@/components/execution/entry-checks';
import { RejectedToday } from '@/components/execution/rejected-today';
import { RetainedPositions } from '@/components/execution/retained-positions';
import { DryRunTwin } from '@/components/execution/dry-run-twin';
import { RunStrip } from '@/components/execution/run-strip';
import { StrategyStatusBadge } from '@/components/strategy-status-badge';
import { PositionsSection, type PositionsRun } from '@/components/strategy/positions-section';
import { ProcessSection } from '@/components/strategy/process-section';
import { RunStateBadge } from '@/components/strategy/run-state';
import { StrategyTradesSection } from '@/components/strategy/trades-section';
import { StrategyTypeTag } from '@/components/strategy/strategy-type';
import { WheelSalesSection } from '@/components/strategy/wheel-sales-section';
import { executionPath } from '@/lib/execution-tabs';
import { exitShortWords, heldSets } from '@/lib/options-execution';
import { appDb } from '@/lib/server/db';
import { machineRunsOf } from '@/lib/server/machine-runs';
import { volTargetRunsOf } from '@/lib/server/vol-target-runs';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';
import { strategyRunStats } from '@/lib/strategy-run-stats';
import { strategyTitle } from '@/lib/strategy-title';

export const metadata: Metadata = { title: 'Strategy execution' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One strategy's execution page (N615), opened from its number in Execution ›
 * Strategies: what its runs hold now, its results (cycles, win rate, net P/L),
 * an options process's units and sales, and every cycle across its runs. The
 * Strategy Lab page keeps the rules, back tests and the Start/Stop controls;
 * these moved here from it.
 */
export default async function StrategyExecutionPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const tenant = await requireTenant();
  // A Lab number (ADR 0065) opens the canonical URL, as on the Lab page.
  if (!UUID.test(id)) {
    const number = decodeURIComponent(id);
    if (!isLabNumber(number)) notFound();
    const found = await withTenant(appDb(), tenant, (tx) => strategyIdByLabNumber(tx, number));
    if (!found) notFound();
    redirect(`/execution/strategy/${found}`);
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
    // N649: every record behind the trade timeline and the broker record (process strategies),
    // by run, so a cycle with no filled entry keeps its orders and story (Yong, Dec 7).
    const tradeRecords = strategy.definition.process
      ? await loadTradeRecords(tx, [
          ...new Set([...strategy.runs.map((r) => r.runtimeId), ...trades.map((t) => t.runtimeId)]),
        ])
      : null;
    // N780: the latest completed back test of the version the strategy runs now.
    const runningVersion = strategy.runs[0]?.versionNo ?? null;
    const latestBacktest =
      runningVersion === null
        ? null
        : ((await listBacktests(tx, strategy.id, 50)).find(
            (r) => r.status === 'completed' && r.metrics && r.versionNo === runningVersion,
          ) ?? null);
    // N963: each live dry run's comparison with its paper twin.
    const twins = (
      await Promise.all(strategy.runs.map((r) => dryRunTwinReport(tx, r.runtimeId, new Date())))
    ).filter((r) => r !== undefined);
    return {
      strategy,
      twins,
      backtest:
        latestBacktest?.metrics && runningVersion !== null
          ? {
              runId: latestBacktest.id,
              versionNo: runningVersion,
              finishedAt: latestBacktest.finishedAt?.toISOString() ?? null,
              metrics: latestBacktest.metrics,
            }
          : null,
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
      // N725: stopped runs that kept their holdings (Stop with "Close positions" unticked).
      retained: await retainedRuns(tx, strategy.id),
      trades,
      stoppedRuns,
      // A Wheel's sales and attribution (N407, N408), for running and stopped runs alike.
      wheelSales: strategy.definition.process
        ? await listWheelSales(tx, salesRunIds, prefs)
        : new Map(),
      // Each process run's units, blocks and moves (§6, P3, N429).
      processRuns: strategy.definition.process
        ? await listProcessRuns(
            tx,
            strategy.runs.map((r) => r.runtimeId),
          )
        : new Map(),
      // A state machine's state, stays and transitions (N616), as Strategy Lab reads them.
      machineRuns: await machineRunsOf(tx, strategy),
      // N994: a vol-target run's newest reading, in its one plain line.
      volTargetRuns: await volTargetRunsOf(tx, strategy),
      // Each close's rows and readings (N619), newest first.
      closes:
        strategy.form === 'state_machine'
          ? Object.fromEntries(
              await Promise.all(
                strategy.runs.map(
                  async (r) => [r.runtimeId, await listCloseDecisions(tx, r.runtimeId)] as const,
                ),
              ),
            )
          : {},
      symbols:
        strategy.form === 'state_machine'
          ? (await listTenantInstruments(tx)).map((i) => [i.id, i.symbol] as const)
          : [],
      runDefinitions: strategy.definition.process
        ? await runDefinitionsOf(tx, strategy, stoppedRuns)
        : new Map<string, StrategyDefinition>(),
      // N649: what Execution › Strategies counts as rejected today, for each running run.
      rejectedToday:
        strategy.form === 'state_machine'
          ? new Map<string, number>()
          : await runRejectedToday(
              tx,
              strategy.runs.map((r) => r.runtimeId),
            ),
      // N750 (O-054): every close's Entry check, also those that entered nothing.
      entryChecks:
        strategy.form === 'state_machine' || strategy.definition.process
          ? null
          : await listStrategyEntryChecks(tx, strategy.id),
      tradeRecords,
      cycleHeads: await cycleHeads(tx, tradeRecords?.intents.map((i) => i.cycleId) ?? []),
      decisionStates: strategy.definition.process
        ? await runDecisionStates(
            tx,
            strategy.runs.map((r) => r.runtimeId),
          )
        : new Map(),
    };
  }).catch((e: unknown) => {
    if (e instanceof StrategyError && e.code === 'not_found') notFound();
    throw e;
  });
  const { strategy, trades, twins } = loaded;
  const stats = strategyRunStats(trades);
  const machine = strategy.form === 'state_machine' ? strategy.machine : null;
  const title = strategy.labNumber ? `${strategy.labNumber} ${strategy.name}` : strategy.name;
  const options = processView(loaded);

  return (
    <>
      <DocumentTitle title={strategyTitle(strategy)} />
      <p className="mb-2 text-sm">
        <Link href={executionPath('strategies')}>← Execution strategies</Link>
      </p>
      <PageHeader
        title={title}
        subtitle={
          <span className="text-sm text-ink-muted">
            Execution: what it holds, how its cycles went.{' '}
            <Link href={`/strategy-lab/${strategy.id}`} className="underline">
              Rules, back tests and Start/Stop in Strategy Lab
            </Link>
          </span>
        }
        actions={
          <>
            {strategy.currentVersion && <Badge>Version {strategy.currentVersion.versionNo}</Badge>}
            <StrategyStatusBadge status={strategy.displayStatus} />
            <RunStateBadge run={strategy.run} />
            <StrategyTypeTag category={strategy.category} />
            <Link
              href={executionPath('orders', `?strategy=${strategy.id}`)}
              className={buttonClasses('secondary', 'sm')}
            >
              Orders
            </Link>
            <Link
              href={`/performance?strategy=${strategy.id}`}
              className={buttonClasses('secondary', 'sm')}
            >
              Performance
            </Link>
          </>
        }
      />
      {/* N666: each active run with its own Stop execution, above the fold. */}
      <RunStrip
        strategyId={strategy.id}
        rowVersion={strategy.rowVersion}
        displayStatus={strategy.displayStatus}
        wheel={strategy.definition.process !== undefined}
        runs={strategy.runs.map((r) => ({
          runtimeId: r.runtimeId,
          accountName: r.accountName,
          accountMode: r.accountMode,
          status: r.status,
          awaitingConfirmation: r.awaitingConfirmation,
          startedAt: r.startedAt.toISOString(),
          pausedByYouAt: r.pausedByYouAt?.toISOString() ?? null,
          pauseReason: r.pauseReason,
          autoResumes: !!r.autoResume && r.autoResume.kind !== 'gave_up',
        }))}
      />
      {twins.map((r) => (
        <DryRunTwin key={r.runtimeId} report={r} />
      ))}
      {loaded.volTargetRuns.length > 0 && (
        <section aria-labelledby="voltarget-now-heading" className="mb-6">
          <h2 id="voltarget-now-heading" className="section-title">
            Target leverage now
          </h2>
          <ul className="mt-2 space-y-1 text-content">
            {loaded.volTargetRuns.map((r) => (
              <li key={r.runtimeId}>
                {r.latestLine ?? 'Waiting for the first close.'}
                <span className="text-sm text-ink-muted">
                  {' '}
                  ({r.accountName}
                  {r.latestOn ? `, close of ${r.latestOn}` : ''}
                  {r.rebalancing ? ', rebalancing' : ''})
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!machine && (
        <RejectedToday
          runs={strategy.runs.map((r) => ({
            runtimeId: r.runtimeId,
            rejectedToday: loaded.rejectedToday.get(r.runtimeId) ?? 0,
          }))}
          strategyName={strategy.name}
          strategyNumber={strategy.labNumber ?? null}
          prefs={prefs}
        />
      )}
      {options ? (
        // N649: an options process reads answer first (options execution clarity brief v0.1).
        <>
          <TradeSummary runs={options.summary} prefs={prefs} />
          {/* "Nothing held" only when no stopped run kept anything either (N725). */}
          {(options.summary.length > 0 || loaded.retained.length === 0) && (
            <SetPositions runs={options.summary} prefs={prefs} />
          )}
          <RetainedPositions runs={loaded.retained} strategyId={strategy.id} prefs={prefs} />
          <TradeTimelines cycles={options.cycles} prefs={prefs} />
          <BrokerOrders orders={options.orders} strategyId={strategy.id} prefs={prefs} />
          <StrategyRunStatsCard stats={stats} backtest={loaded.backtest} strategyId={strategy.id} />
        </>
      ) : machine ? (
        // A state machine: its state and stays in place of cycle results (N616).
        loaded.machineRuns.length > 0 ? (
          <>
            <MachineCurrentState
              runs={loaded.machineRuns}
              machine={machine}
              symbols={loaded.symbols}
              closes={loaded.closes}
              prefs={prefs}
            />
            <MachineStateTimes
              runs={loaded.machineRuns}
              machine={machine}
              symbols={loaded.symbols}
            />
          </>
        ) : (
          <section aria-labelledby="current-state-heading" className="mb-6">
            <h2 id="current-state-heading" className="section-title">
              Current state
            </h2>
            <p className="mt-2 text-sm text-ink-muted">
              Not running, so no state now. Its stays show while it runs.
            </p>
          </section>
        )
      ) : (
        <StrategyRunStatsCard stats={stats} backtest={loaded.backtest} strategyId={strategy.id} />
      )}
      {options ? null : loaded.positions.length > 0 ? (
        <PositionsSection runs={loaded.positions} prefs={prefs} title="Current position" fixed />
      ) : loaded.retained.length > 0 ? null : (
        <section aria-labelledby="positions-heading" className="mb-6">
          <h2 id="positions-heading" className="section-title">
            Current position
          </h2>
          <p className="mt-2 text-sm text-ink-muted">No run, so nothing held by this strategy.</p>
        </section>
      )}
      {!options && (
        <RetainedPositions runs={loaded.retained} strategyId={strategy.id} prefs={prefs} />
      )}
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
      {!options && (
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
      )}
      {trades.length > 0 ? (
        <StrategyTradesSection
          strategyId={strategy.id}
          trades={trades}
          prefs={prefs}
          title="Cycles"
          fixed
        />
      ) : (
        <section aria-labelledby="trades-heading" className="mb-6">
          <h2 id="trades-heading" className="section-title">
            Cycles
          </h2>
          <p className="mt-2 text-sm text-ink-muted">No cycles yet.</p>
        </section>
      )}
      {loaded.entryChecks && (
        <EntryChecksSection
          checks={loaded.entryChecks.checks}
          more={loaded.entryChecks.more}
          prefs={prefs}
        />
      )}
      {machine && (
        <MachineTransitions
          runs={loaded.machineRuns}
          machine={machine}
          symbols={loaded.symbols}
          prefs={prefs}
        />
      )}
    </>
  );
}

type Loaded = {
  strategy: Awaited<ReturnType<typeof getStrategy>>;
  trades: Awaited<ReturnType<typeof listCycleTrades>>;
  positions: PositionsRun[];
  processRuns: Awaited<ReturnType<typeof listProcessRuns>>;
  runDefinitions: Map<string, StrategyDefinition>;
  tradeRecords: Awaited<ReturnType<typeof loadTradeRecords>> | null;
  cycleHeads: Awaited<ReturnType<typeof cycleHeads>>;
  rejectedToday: Map<string, number>;
  decisionStates: Awaited<ReturnType<typeof runDecisionStates>>;
  wheelSales: Awaited<ReturnType<typeof listWheelSales>>;
};

/**
 * N649 (options execution clarity brief v0.1 §3): an options process's four
 * layers from stored records. Null for any other strategy, whose page is
 * unchanged (§7.5).
 */
function processView(loaded: Loaded) {
  const { strategy, trades, tradeRecords: records } = loaded;
  if (!strategy.definition.process || !records) return null;
  const structures = new Map(
    trades.flatMap((t) => (t.option ? [[t.cycleId, t.option.structure] as const] : [])),
  );
  const orders = sentOrders(records, structures);
  const openedBy = openingOrderBySymbol(records);
  // The max loss each opening order stored at pricing, and the net it was worked on (P0 item 2).
  const pricing = new Map<
    string,
    { maxLoss: string | null; net: string | null; width: string | null }
  >();
  for (const r of records.intents) {
    if (r.submittedAt === null || r.phase !== 'entry') continue;
    const key = r.groupId ?? `${r.cycleId}:${r.createdAt}`;
    const maxLoss = r.detail?.combo?.maxLoss ?? r.detail?.sold?.maxLoss ?? null;
    if (maxLoss && !pricing.has(key))
      pricing.set(key, {
        maxLoss,
        net: r.detail?.combo?.netLimit ?? null,
        width: r.detail?.net?.width ?? null,
      });
  }
  const now = Date.now();
  const today = nyDate(new Date(now));
  const summary: SummaryRun[] = loaded.positions.map((p) => {
    const def = loaded.runDefinitions.get(p.runtimeId) ?? strategy.definition;
    const process = loaded.processRuns.get(p.runtimeId);
    const blocks = processBlocks(def);
    const onBlocks = new Set((process?.tracks ?? []).filter((t) => !t.ended).map((t) => t.blockId));
    const closesOn = [
      ...new Set(
        blocks
          .filter((b) => onBlocks.size === 0 || onBlocks.has(b.block.id))
          .flatMap((b) => (b.block.exits ?? []).map(exitShortWords)),
      ),
    ];
    const state = loaded.decisionStates.get(p.runtimeId);
    const next = nextWheelDecision(def.entry?.schedule, now, state?.decidedOn, state?.retry);
    const last = loaded.wheelSales.get(p.runtimeId)?.last;
    return {
      runtimeId: p.runtimeId,
      accountName: p.accountName,
      accountMode: p.accountMode,
      status: p.status,
      sets: heldSets({ lines: p.positions.lines, orders, openedBy, pricing, today }),
      closesOn,
      nextDecision: next ?? null,
      cash: p.positions.cash,
      equity: p.positions.equity,
      pnl: p.positions.pnl,
      unmarked: p.positions.unmarked,
      brokerPriced: p.positions.brokerPriced,
      lastDecision: last?.line ?? null,
    };
  });
  const bySeq = new Map(trades.map((t) => [t.cycleId, t]));
  const cycles = cycleTimelines(records, structures)
    .flatMap((timeline): TimelineCycle[] => {
      const t = bySeq.get(timeline.cycleId);
      if (t)
        return [
          {
            timeline,
            seq: t.seq,
            openedAt: t.openedAt,
            closedAt: t.closedAt,
            net: t.net,
            entered: true,
          },
        ];
      // No cycle record: its entry hasn't filled, but its story still shows (Yong, Dec 7).
      const head = loaded.cycleHeads.get(timeline.cycleId);
      const first = timeline.events[0]?.at;
      if (!head && !first) return [];
      return [
        {
          timeline,
          seq: head?.seq ?? 0,
          openedAt: head?.startedAt ?? first ?? '',
          closedAt: head?.closedAt ?? null,
          net: null,
          entered: false,
        },
      ];
    })
    .sort((a, b) => latestAt(b).localeCompare(latestAt(a)));
  return { summary, orders, cycles };
}

/** A cycle's latest event, so the cycle that moved most recently reads first. */
function latestAt(c: TimelineCycle): string {
  return c.timeline.events.at(-1)?.at ?? c.openedAt;
}

/** A stopped run of a process, named by its cycle records (§4.4). */
interface StoppedSalesRun {
  runtimeId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  versionNo: number | null;
  startedAt: string;
}

/**
 * The definition each run is pinned to (a run keeps its version's blocks
 * while the draft changes), or the strategy's own when it has no version.
 */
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
