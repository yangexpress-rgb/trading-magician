import {
  differencesInWords,
  formatDateTime,
  MARKET_STORE_COVERAGE_KEEP,
  MarketStoreCoveragePush,
  NYSE_ZONE,
  storeNightDue,
  type MarketStoreActivity,
  type MarketStoreDatasetCoverage,
  type MarketStorePriceCheck,
} from '@tm/domain';
import { and, desc, eq, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { evaluateRules } from './alert-rules';
import type { Database, Transaction } from './client';
import { sharedFeedOwner } from './feed-sharing';
import { alertRules, executionIncidents, marketStoreCoverage, researchCompanions } from './schema';
import { recordSetupChange } from './setup';
import { readStudioTimingRow } from './studio-timing';
import { withTenant } from './tenant';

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
  // N911: a new code commit on the store is an install, for Patterns › Setup's recent changes.
  const [before] = await tx
    .select({ commit: sql<string | null>`${marketStoreCoverage.payload}->>'storeCommit'` })
    .from(marketStoreCoverage)
    .where(eq(marketStoreCoverage.connectionId, input.connectionId))
    .orderBy(desc(marketStoreCoverage.receivedAt), desc(marketStoreCoverage.appliedAt))
    .limit(1);
  if (before?.commit && summary.storeCommit && before.commit !== summary.storeCommit)
    await recordSetupChange(tx, {
      at: summary.madeAt,
      kind: 'install',
      what: 'store',
      from: before.commit,
      to: summary.storeCommit,
    });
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
 * The admin's rule on the store's price check (N849): one incident while the check does not pass
 * T1 (N884: a check that passes sends no difference) or an index member's bars are another
 * company's, one notice when it passes again, which a repair's own check can bring (N929). A check
 * that could not be made and knows of no difference says nothing either way.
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
  const members = [
    ...new Set(
      stays.map((s) => `${s.symbol} (another company’s bars, or none, while an index member)`),
    ),
  ];
  const words = [
    ...(members.length
      ? [
          `Index members: ${members.slice(0, 10).join(', ')}${members.length > 10 ? ` and ${members.length - 10} more` : ''}.`,
        ]
      : []),
    ...[differencesInWords(prices.differences)].flatMap((w) => w ?? []),
  ].join(' ');
  const judged = await evaluateRules(
    tx,
    {
      userId,
      scope: 'system',
      subjectId: MARKET_STORE_SUBJECT,
      label: 'The market data store',
      link: '/admin/market-data-store',
      readings: { store_bars_differing: String(differing) },
      detail:
        words ||
        `${(prices.daily.bars + (prices.fiveMinute?.bars ?? 0)).toLocaleString('en-US')} bars compared; the check passes.`,
    },
    'market_store',
    new Date(),
    { onlySupplied: true },
  );
  return judged.map((j) => j.band).join(',') || undefined;
}

const nyTime = (at: Date) =>
  formatDateTime(
    at,
    { timeZone: NYSE_ZONE, locale: 'en-US' },
    { dateStyle: 'medium', timeStyle: 'short' },
  );

export interface StoreUpdateWatch {
  late: boolean;
  /** When the last finished nightly update made its price check. */
  finishedAt: string | null;
  dataThrough: string | null;
}

/**
 * Whether last night's update of the store has finished (N892), looked at each minute: from 6 AM
 * New York of a trading day the admin is told once if it has not, and once when it has.
 *
 * The sign is the price check's own time. Only a nightly update that ends well keeps one, near its
 * end; the store's day alone is no sign, since a download that ends after a broken update reports
 * the newest day it finds. Undefined while no store has reported a price check.
 */
export async function checkStoreUpdate(
  core: Database,
  now: Date,
): Promise<StoreUpdateWatch | undefined> {
  const owner = await core.transaction((tx) => sharedFeedOwner(tx));
  if (!owner) return undefined;
  return withTenant(core, { userId: owner }, async (tx) => {
    const [last] = await tx
      .select({
        checkedAt: sql<string | null>`${marketStoreCoverage.payload}->'prices'->>'checkedAt'`,
        dataThrough: marketStoreCoverage.dataThrough,
      })
      .from(marketStoreCoverage)
      .orderBy(desc(marketStoreCoverage.receivedAt), desc(marketStoreCoverage.appliedAt))
      .limit(1);
    if (!last?.checkedAt) return undefined;
    // N949: the owner may have moved the night's start, and the due time with it.
    const night = storeNightDue(now, (await readStudioTimingRow(tx)).timing);
    const finished = new Date(last.checkedAt);
    const late =
      finished.getTime() < Date.parse(night.from) || (last.dataThrough ?? '') < night.through;
    const seen = { late, finishedAt: last.checkedAt, dataThrough: last.dataThrough };
    if (!late) {
      // In time: only an incident already open is judged, to close it and say so.
      const [open] = await tx
        .select({ id: executionIncidents.id })
        .from(executionIncidents)
        .innerJoin(alertRules, eq(alertRules.id, executionIncidents.ruleId))
        .where(and(eq(alertRules.key, 'store_update_late'), isNull(executionIncidents.resolvedAt)))
        .limit(1);
      if (!open) return seen;
    }
    await evaluateRules(
      tx,
      {
        userId: owner,
        scope: 'system',
        subjectId: MARKET_STORE_SUBJECT,
        label: 'The market data store',
        link: '/admin/market-data-store',
        readings: { store_update_late: late ? '1' : '0' },
        detail:
          `Last finished update: ${nyTime(finished)} New York, ` +
          `prices through ${last.dataThrough ?? 'an unknown day'}` +
          `${late ? `; needed through ${night.through}` : ''}.`,
      },
      'market_store',
      now,
      { onlySupplied: true },
    );
    return seen;
  });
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
