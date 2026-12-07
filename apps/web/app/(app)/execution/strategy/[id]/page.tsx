import {
  getStrategy,
  getStrategyVersion,
  listCloseDecisions,
  listCycleTrades,
  listProcessRuns,
  listTenantInstruments,
  listWheelSales,
  runPositions,
  StrategyError,
  strategyIdByLabNumber,
  withTenant,
  type Transaction,
} from '@tm/db';
import { isLabNumber, type StrategyDefinition } from '@tm/domain';
import { Badge, buttonClasses, PageHeader } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { AccountLabel } from '@/components/accounts/account-label';
import { DocumentTitle } from '@/components/document-title';
import {
  MachineCurrentState,
  MachineStateTimes,
  MachineTransitions,
} from '@/components/execution/machine-state';
import { StrategyRunStatsCard } from '@/components/execution/strategy-run-stats';
import { StrategyStatusBadge } from '@/components/strategy-status-badge';
import { PositionsSection, type PositionsRun } from '@/components/strategy/positions-section';
import { ProcessSection } from '@/components/strategy/process-section';
import { RunStateBadge } from '@/components/strategy/run-state';
import { StrategyTradesSection } from '@/components/strategy/trades-section';
import { StrategyTypeTag } from '@/components/strategy/strategy-type';
import { WheelSalesSection } from '@/components/strategy/wheel-sales-section';
import { executionPath } from '@/lib/execution-tabs';
import { appDb } from '@/lib/server/db';
import { machineRunsOf } from '@/lib/server/machine-runs';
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
    return {
      strategy,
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
      // A state machine's state, stays and transitions (N616), as Strategy Lab reads them.
      machineRuns: await machineRunsOf(tx, strategy),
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
    };
  }).catch((e: unknown) => {
    if (e instanceof StrategyError && e.code === 'not_found') notFound();
    throw e;
  });
  const { strategy, trades } = loaded;
  const stats = strategyRunStats(trades);
  const machine = strategy.form === 'state_machine' ? strategy.machine : null;
  const title = strategy.labNumber ? `${strategy.labNumber} ${strategy.name}` : strategy.name;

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
      {strategy.runs.length > 0 ? (
        <p className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <span className="text-ink-muted">
            {strategy.runs.length === 1 ? 'Running on' : 'Runs on'}
          </span>
          {strategy.runs.map((r) => (
            <span key={r.runtimeId} className="flex items-center gap-1.5">
              <AccountLabel name={r.accountName} mode={r.accountMode} oneLine />
              <Badge tone={r.status === 'paused' ? 'warn' : 'ok'}>
                {r.status === 'paused' ? 'Paused' : 'Running'}
              </Badge>
            </span>
          ))}
        </p>
      ) : (
        <p className="mb-4 text-sm text-ink-muted">Not running now.</p>
      )}
      {machine ? (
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
        <StrategyRunStatsCard stats={stats} />
      )}
      {loaded.positions.length > 0 ? (
        <PositionsSection runs={loaded.positions} prefs={prefs} title="Current position" fixed />
      ) : (
        <section aria-labelledby="positions-heading" className="mb-6">
          <h2 id="positions-heading" className="section-title">
            Current position
          </h2>
          <p className="mt-2 text-sm text-ink-muted">No run, so nothing held by this strategy.</p>
        </section>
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
