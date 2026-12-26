import type { BacktestFill, BacktestInputs, BacktestMetrics, BacktestTrade } from '@tm/backtest';
import type { StoredMarketComparison } from '@tm/backtest';
import { parseAnyDefinition } from '@tm/domain';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { listBacktestTrades } from './backtests';
import type { Database, Transaction } from './client';
import type { ResearchTx } from './research';
import { backtestRuns, strategyVersions } from './schema';

/**
 * Completed back tests against the market (N883, ADR 0224). `completeRun` marks a run due, on
 * whichever runner it ran; the worker claims it here, computes the comparison from what the run
 * stored, and saves it beside the run. Nothing the run recorded changes.
 */

/** A failed attempt is tried again after ten minutes, five times in all. */
export const MARKET_COMPARISON_ATTEMPTS = 5;

/** Claims the run that has waited longest, across tenants; null when none is due. */
export async function claimMarketComparison(
  db: Database,
): Promise<{ runId: string; userId: string } | null> {
  const rows = await db.execute<{ claimed_id: string; claimed_user: string }>(
    sql`select * from claim_market_comparison(${MARKET_COMPARISON_ATTEMPTS})`,
  );
  const row = rows[0];
  return row ? { runId: row.claimed_id, userId: row.claimed_user } : null;
}

export interface MarketComparisonWork {
  inputs: BacktestInputs;
  metrics: BacktestMetrics;
  trades: BacktestTrade[];
  fills: BacktestFill[];
  /** When the version the run tested was created. */
  versionAt: Date;
  options: boolean;
  /** The strategy picks from the Nasdaq-100. */
  nasdaqMembers: boolean;
}

/** What a claimed run stored that the comparison reads; null if the run is gone. */
export async function loadMarketComparisonWork(
  tx: Transaction,
  runId: string,
  research?: ResearchTx,
): Promise<MarketComparisonWork | null> {
  const [row] = await tx
    .select({
      inputs: backtestRuns.inputs,
      metrics: backtestRuns.summary,
      fills: sql<BacktestFill[] | null>`${backtestRuns.result} -> 'fills'`,
      options: backtestRuns.optionsLegs,
      definition: strategyVersions.definition,
      versionAt: strategyVersions.createdAt,
    })
    .from(backtestRuns)
    .innerJoin(strategyVersions, eq(strategyVersions.id, backtestRuns.versionId))
    .where(and(eq(backtestRuns.id, runId), eq(backtestRuns.status, 'completed')));
  if (!row) return null;
  const parsed = parseAnyDefinition(row.definition);
  const trade = parsed.form === 'state_machine' ? undefined : parsed.definition.trade;
  const stored = await listBacktestTrades(tx, runId, research);
  return {
    inputs: row.inputs as BacktestInputs,
    metrics: row.metrics as BacktestMetrics,
    trades: stored.map((t) => ({
      ...t,
      entryTime: t.entryTime ? new Date(t.entryTime).toISOString() : null,
      exitTime: t.exitTime ? new Date(t.exitTime).toISOString() : null,
    })) as BacktestTrade[],
    fills: row.fills ?? [],
    versionAt: row.versionAt,
    options: row.options,
    nasdaqMembers:
      trade?.kind === 'group' && trade.universe.type === 'builtin' && trade.universe.id === 'ndx',
  };
}

/** Saves a claimed run's comparison; the run is not due again. */
export async function saveMarketComparison(
  tx: Transaction,
  runId: string,
  comparison: StoredMarketComparison,
): Promise<void> {
  await tx
    .update(backtestRuns)
    .set({ vsMarket: comparison, vsMarketDue: null })
    .where(and(eq(backtestRuns.id, runId), isNotNull(backtestRuns.vsMarketDue)));
}
