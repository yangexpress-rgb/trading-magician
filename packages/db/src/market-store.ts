import {
  MARKET_STORE_COVERAGE_KEEP,
  MarketStoreCoveragePush,
  type MarketStoreActivity,
  type MarketStoreDatasetCoverage,
  type MarketStorePriceCheck,
} from '@tm/domain';
import { and, desc, eq, ne, notInArray, sql } from 'drizzle-orm';
import { evaluateRules } from './alert-rules';
import type { Transaction } from './client';
import { marketStoreCoverage, researchCompanions } from './schema';

/**
 * The Mac Studio market-data store's coverage summaries (ADR 0223, spec rule
 * L4, N816): applied by the worker from the store's `market_store_coverage`
 * push, read by Admin › Market data store. Each pairing keeps its latest
 * summaries (MARKET_STORE_COVERAGE_KEEP); older ones are let go.
 */

/** Stores one summary as it arrived and trims the pairing's history. */
export async function applyMarketStoreCoverage(
  tx: Transaction,
  input: {
    connectionId: string;
    source: string;
    payload: unknown;
    receivedAt: Date;
    /** The producer, whose rule on the price check is judged (N849). */
    userId?: string;
  },
): Promise<Record<string, unknown>> {
  const summary = MarketStoreCoveragePush.parse(input.payload);
  const [row] = await tx
    .insert(marketStoreCoverage)
    .values({
      connectionId: input.connectionId,
      source: input.source,
      madeAt: new Date(summary.madeAt),
      receivedAt: input.receivedAt,
      storeVersion: summary.storeVersion,
      dataThrough: summary.dataThrough,
      payload: summary,
    })
    .returning({ id: marketStoreCoverage.id });
  // A running download reports every 15 minutes (N850): its newest report replaces the one before,
  // so a long one doesn't push the nightly summaries out of the history.
  if (summary.activity && row)
    await tx
      .delete(marketStoreCoverage)
      .where(
        and(
          eq(marketStoreCoverage.connectionId, input.connectionId),
          ne(marketStoreCoverage.id, row.id),
          sql`${marketStoreCoverage.payload}->'activity'->>'startedAt' = ${summary.activity.startedAt}`,
        ),
      );
  const keep = await tx
    .select({ id: marketStoreCoverage.id })
    .from(marketStoreCoverage)
    .where(eq(marketStoreCoverage.connectionId, input.connectionId))
    .orderBy(desc(marketStoreCoverage.receivedAt), desc(marketStoreCoverage.appliedAt))
    .limit(MARKET_STORE_COVERAGE_KEEP);
  const trimmed = await tx
    .delete(marketStoreCoverage)
    .where(
      and(
        eq(marketStoreCoverage.connectionId, input.connectionId),
        notInArray(
          marketStoreCoverage.id,
          keep.map((k) => k.id),
        ),
      ),
    )
    .returning({ id: marketStoreCoverage.id });
  const pricesRule = input.userId ? await judgePrices(tx, input.userId, summary) : undefined;
  return {
    coverage: row?.id,
    storeVersion: summary.storeVersion,
    datasets: summary.datasets.length,
    dataThrough: summary.dataThrough,
    ...(trimmed.length > 0 ? { trimmed: trimmed.length } : {}),
    ...(pricesRule ? { pricesRule } : {}),
  };
}

/** The store's fixed subject for its price rule: the role, not the computer. */
export const MARKET_STORE_SUBJECT = '00000000-0000-4000-8000-00000000c0a3';

/**
 * The admin's rule on the store's nightly price check (N849): one incident while any bar differs
 * from Alpaca's or a former index member's are another company's, one notice when all match again. A check that could not be made and knows of no
 * difference says nothing either way.
 */
async function judgePrices(
  tx: Transaction,
  userId: string,
  summary: MarketStoreCoveragePush,
): Promise<string | undefined> {
  const { prices } = summary;
  // A member's stay under another company's bars counts too (N879): asking by ticker, as the rest
  // of the check does, finds the same wrong bars on both sides.
  const stays = prices?.members?.differing ?? [];
  const differing = (prices?.differing ?? 0) + stays.reduce((a, s) => a + s.days, 0);
  const failed = prices?.failed ?? prices?.members?.failed ?? null;
  if (!prices || (failed !== null && differing === 0)) return undefined;
  const names = [
    ...new Set([
      ...stays.map((s) => `${s.symbol} (another company’s bars, or none, while an index member)`),
      ...prices.differences.map((d) => d.symbol),
    ]),
  ];
  const judged = await evaluateRules(
    tx,
    {
      userId,
      scope: 'system',
      subjectId: MARKET_STORE_SUBJECT,
      label: 'The market data store',
      link: '/admin/market-data-store',
      readings: { store_bars_differing: String(differing) },
      detail: names.length
        ? `Stocks: ${names.slice(0, 10).join(', ')}${names.length > 10 ? ` and ${names.length - 10} more` : ''}.`
        : `${(prices.daily.bars + (prices.fiveMinute?.bars ?? 0)).toLocaleString('en-US')} bars compared, all the same as Alpaca’s.`,
    },
    'market_store',
    new Date(),
    { onlySupplied: true },
  );
  return judged.map((j) => j.band).join(',') || undefined;
}

export interface MarketStoreDatasetView extends MarketStoreDatasetCoverage {
  /** When the summary this dataset's line comes from arrived. */
  reportedAt: string;
  /** Whether the line comes from an older summary than the latest (the latest left it out). */
  fromOlder: boolean;
}

export interface MarketStoreCoverageView {
  latest: {
    id: string;
    connectionId: string;
    source: string;
    madeAt: string;
    receivedAt: string;
    storeVersion: string;
    storeCommit: string | null;
    dataThrough: string | null;
    /** The last nightly price check, once there is one (N849). */
    prices: MarketStorePriceCheck | null;
    /** The download that was running as this arrived (N850). */
    activity: MarketStoreActivity | null;
  };
  /** The latest line per dataset, from the latest summary or, if it left one out, an older one. */
  datasets: MarketStoreDatasetView[];
  /** Earlier summaries, newest first. */
  history: {
    id: string;
    receivedAt: string;
    storeVersion: string;
    dataThrough: string | null;
    datasets: number;
  }[];
  /** The store's companion: its last hello (null when it never said one). */
  companion: { seenAt: string | null; version: string | null; platform: string | null };
}

/**
 * What Admin › Market data store shows: the newest summary, the latest line
 * per dataset and a short history. Null while no store has reported. Read as
 * the signed-in admin (row-level security lets only an admin read summaries).
 */
export async function marketStoreCoverageView(
  tx: Transaction,
  historyLimit = 14,
): Promise<MarketStoreCoverageView | null> {
  const rows = await tx
    .select()
    .from(marketStoreCoverage)
    .orderBy(desc(marketStoreCoverage.receivedAt), desc(marketStoreCoverage.appliedAt))
    .limit(MARKET_STORE_COVERAGE_KEEP);
  const newest = rows[0];
  if (!newest) return null;
  // One store at a time: the pairing that reported last.
  const mine = rows.filter((r) => r.connectionId === newest.connectionId);
  const seen = new Set<string>();
  const datasets: MarketStoreDatasetView[] = [];
  for (const r of mine) {
    const payload = MarketStoreCoveragePush.safeParse(r.payload);
    if (!payload.success) continue;
    for (const d of payload.data.datasets) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      datasets.push({ ...d, reportedAt: r.receivedAt.toISOString(), fromOlder: r !== newest });
    }
  }
  const latestPayload = MarketStoreCoveragePush.safeParse(newest.payload);
  const [companion] = await tx
    .select({
      seenAt: researchCompanions.seenAt,
      version: researchCompanions.version,
      platform: researchCompanions.platform,
    })
    .from(researchCompanions)
    .where(eq(researchCompanions.connectionId, newest.connectionId));
  return {
    latest: {
      id: newest.id,
      connectionId: newest.connectionId,
      source: newest.source,
      madeAt: newest.madeAt.toISOString(),
      receivedAt: newest.receivedAt.toISOString(),
      storeVersion: newest.storeVersion,
      storeCommit: latestPayload.success ? (latestPayload.data.storeCommit ?? null) : null,
      dataThrough: newest.dataThrough,
      prices: latestPayload.success ? (latestPayload.data.prices ?? null) : null,
      activity: latestPayload.success ? (latestPayload.data.activity ?? null) : null,
    },
    datasets,
    history: mine.slice(1, historyLimit + 1).map((r) => ({
      id: r.id,
      receivedAt: r.receivedAt.toISOString(),
      storeVersion: r.storeVersion,
      dataThrough: r.dataThrough,
      datasets: Array.isArray((r.payload as { datasets?: unknown }).datasets)
        ? (r.payload as { datasets: unknown[] }).datasets.length
        : 0,
    })),
    companion: {
      seenAt: companion?.seenAt.toISOString() ?? null,
      version: companion?.version ?? null,
      platform: companion?.platform ?? null,
    },
  };
}

/** Whether any summary is stored (for tests and the worker's log). */
export async function marketStoreCoverageCount(tx: Transaction): Promise<number> {
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(marketStoreCoverage);
  return row?.n ?? 0;
}
