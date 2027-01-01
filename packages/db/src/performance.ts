import {
  type CycleNow,
  type OptionStory,
  type WheelCampaigns,
  buildLedger,
  cycleResults,
  isTradingDay,
  MACHINE_FORM,
  nyDate,
  VOL_TARGET_FORM,
  tradingDaysBetween,
  type CycleEnding,
  type ClosedLot,
  type Ledger,
  type LedgerFill,
  type LotSide,
  type OpenLot,
} from '@tm/domain';
import { and, eq, inArray, lt, sql, type SQL } from 'drizzle-orm';
import Decimal from 'decimal.js';
import { fillFeeWithBrokerFees } from './broker-fees';
import { cycleEndings } from './cycle-endings';
import { cycleOptionStories } from './cycle-options';
import { cycleNows } from './cycle-now';
import { campaignsByCycle } from './wheel-sales';
import type { Transaction } from './client';
import {
  fills,
  instruments,
  orderIntents,
  strategies,
  strategyCycles,
  strategyRuntimes,
  strategyVersions,
  tradingAccounts,
} from './schema';

/**
 * Performance from reconciled fills (Design v1.0 §10; ADR 0019). Every fill
 * the app holds is matched first in, first out within its book (one per
 * strategy runtime, account and instrument); results are grouped by the
 * strategy cycle that opened each lot.
 */

export interface LedgerScope {
  strategyIds?: readonly string[] | undefined;
  /** One run's books only (N409). */
  runtimeIds?: readonly string[] | undefined;
  accountIds?: readonly string[] | undefined;
  instrumentIds?: readonly string[] | undefined;
  mode?: 'paper' | 'live' | undefined;
  /** Only fills before this instant: a session's close, valued after it (O-013, ADR 0149). */
  filledBefore?: Date | undefined;
}

export interface FillContext {
  strategyId: string;
  versionId: string;
  mode: 'paper' | 'live';
  symbol: string;
  assetClass: string;
}

/**
 * Loads every fill in scope with what the ledger needs. Scope narrows whole
 * books only, never by date, so lots always match against their full history.
 */
export async function loadLedger(
  tx: Transaction,
  scope: LedgerScope = {},
): Promise<{ ledger: Ledger; context: Map<string, FillContext> }> {
  const where: SQL[] = [];
  if (scope.strategyIds) where.push(inArray(orderIntents.strategyId, [...scope.strategyIds]));
  if (scope.runtimeIds) where.push(inArray(orderIntents.runtimeId, [...scope.runtimeIds]));
  if (scope.accountIds) where.push(inArray(orderIntents.accountId, [...scope.accountIds]));
  if (scope.instrumentIds) where.push(inArray(orderIntents.instrumentId, [...scope.instrumentIds]));
  if (scope.mode) where.push(eq(orderIntents.mode, scope.mode));
  if (scope.filledBefore) where.push(lt(fills.filledAt, scope.filledBefore));
  const empty =
    scope.strategyIds?.length === 0 ||
    scope.runtimeIds?.length === 0 ||
    scope.accountIds?.length === 0 ||
    scope.instrumentIds?.length === 0;
  const rows = empty
    ? []
    : await tx
        .select({
          id: fills.id,
          quantity: fills.quantity,
          price: fills.price,
          // The broker's fees charged to the fill count with its own (N541).
          fee: fillFeeWithBrokerFees,
          filledAt: fills.filledAt,
          runtimeId: orderIntents.runtimeId,
          accountId: orderIntents.accountId,
          instrumentId: orderIntents.instrumentId,
          cycleId: orderIntents.cycleId,
          legLabel: orderIntents.legLabel,
          direction: orderIntents.direction,
          strategyId: orderIntents.strategyId,
          versionId: orderIntents.versionId,
          mode: orderIntents.mode,
          multiplier: instruments.multiplier,
          symbol: instruments.symbol,
          assetClass: instruments.assetClass,
        })
        .from(fills)
        .innerJoin(orderIntents, eq(orderIntents.id, fills.intentId))
        .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
        .where(where.length > 0 ? and(...where) : undefined);

  const context = new Map<string, FillContext>();
  const ledgerFills: LedgerFill[] = rows.map((r) => {
    context.set(r.id, {
      strategyId: r.strategyId,
      versionId: r.versionId,
      mode: r.mode,
      symbol: r.symbol,
      assetClass: r.assetClass,
    });
    return {
      id: r.id,
      runtimeId: r.runtimeId,
      accountId: r.accountId,
      instrumentId: r.instrumentId,
      cycleId: r.cycleId,
      legLabel: r.legLabel,
      direction: r.direction === 'sell' ? 'sell' : 'buy',
      quantity: new Decimal(r.quantity),
      price: new Decimal(r.price),
      fee: new Decimal(r.fee),
      multiplier: new Decimal(r.multiplier),
      filledAt: r.filledAt,
    };
  });
  return { ledger: buildLedger(ledgerFills), context };
}

export interface TradeLeg {
  legLabel: string;
  accountId: string;
  accountName: string;
  instrumentId: string;
  symbol: string;
  side: LotSide;
  opened: string;
  closed: string;
  averageOpen: string;
  averageClose: string | null;
  /** What the leg's opening fills came to (price × quantity × multiplier), before fees. */
  cost: string;
  /** What its closing fills came to; null while none of it has closed. */
  proceeds: string | null;
  /** Realised on what this leg closed; null while none of it has (brief v0.2 §2.6). */
  gross: string | null;
  fees: string | null;
  net: string | null;
}

export interface CycleTrade {
  cycleId: string;
  seq: number;
  strategyId: string;
  strategyName: string;
  /** The strategy's own S number (ADR 0066); null if it has none. */
  strategyNumber: string | null;
  versionNo: number;
  runtimeId: string;
  /** When the run that holds the cycle started, to name the run (brief v0.2 §3.3). */
  runStartedAt: string;
  mode: 'paper' | 'live';
  openedAt: string;
  /** Null while any of its lots is open. */
  closedAt: string | null;
  /**
   * A state machine's cycle (ADR 0124): a transition, measured by the run's
   * stays, so it stays out of cycle counts and win rate (brief v0.2 §3.5).
   */
  machine: boolean;
  /**
   * Realised P/L: the whole cycle once closed; while open, only what it has
   * closed so far, and null when it has closed nothing (brief v0.2 §2.6).
   */
  gross: string | null;
  fees: string | null;
  net: string | null;
  /** Cost of everything the cycle opened. */
  capital: string;
  /** Net as a percentage of capital, to two places; null without capital or while open. */
  returnPct: string | null;
  /**
   * NYSE trading days from the first entry fill to the last close (or today
   * while open), counting the day it opened (the N221 convention).
   */
  daysHeld: number;
  /** How it ended, from stored evidence (brief v0.2 §3.2); null while open. */
  ending: CycleEnding | null;
  /** An options cycle's trade story (brief v0.2 §4.1); null for a stock-only cycle. */
  option: OptionStory | null;
  /** A process (Wheel-type) cycle's campaigns (§4.4); null for any other cycle. */
  campaigns: WheelCampaigns | null;
  /** Where an open cycle stands now (N675): NOW, open P/L, RETURN, ladder; null once closed. */
  now: CycleNow | null;
  legs: TradeLeg[];
}

const money = (d: Decimal) => d.toDecimalPlaces(2).toFixed(2);
const qty = (d: Decimal) => d.toDecimalPlaces(8).toString();
const price = (d: Decimal) => d.toDecimalPlaces(4).toString();

/** One trade per strategy cycle, newest first, with each leg's part (§10.2). */
export async function listCycleTrades(
  tx: Transaction,
  scope: LedgerScope & {
    /** Trades closed (or, while open, opened) on or after `from` and before `to`. */
    from?: Date | undefined;
    to?: Date | undefined;
    versionIds?: readonly string[] | undefined;
  } = {},
): Promise<CycleTrade[]> {
  const { ledger } = await loadLedger(tx, scope);
  const results = cycleResults(ledger).filter((c) => {
    const when = c.closedAt ?? c.openedAt;
    return (!scope.from || when >= scope.from) && (!scope.to || when < scope.to);
  });
  if (results.length === 0) return [];

  const cycleRows = await tx
    .select({
      id: strategyCycles.id,
      seq: strategyCycles.seq,
      runtimeId: strategyCycles.runtimeId,
      strategyId: strategyRuntimes.strategyId,
      versionId: strategyRuntimes.versionId,
      mode: strategyRuntimes.mode,
      strategyName: strategies.name,
      strategyNumber: strategies.labNumber,
      versionNo: strategyVersions.versionNo,
      runStartedAt: strategyRuntimes.startedAt,
      form: sql<string | null>`${strategyVersions.definition} ->> 'form'`,
    })
    .from(strategyCycles)
    .innerJoin(strategyRuntimes, eq(strategyRuntimes.id, strategyCycles.runtimeId))
    .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .where(
      inArray(
        strategyCycles.id,
        results.map((r) => r.cycleId),
      ),
    );
  const cycles = new Map(cycleRows.map((c) => [c.id, c]));
  const names = await lookupNames(tx, results);

  // Each closed cycle's last closing fill, for its ending (§3.2), and each
  // leg's closing proceeds (§3.1).
  const lastClose = new Map<string, ClosedLot>();
  const proceeds = new Map<string, Decimal>();
  const wanted = new Set(results.map((r) => r.cycleId));
  for (const lot of ledger.closed) {
    if (!wanted.has(lot.cycleId)) continue;
    const prev = lastClose.get(lot.cycleId);
    if (!prev || lot.closedAt >= prev.closedAt) lastClose.set(lot.cycleId, lot);
    const key = legKey(lot);
    proceeds.set(
      key,
      (proceeds.get(key) ?? new Decimal(0)).plus(
        lot.closePrice.times(lot.quantity).times(lot.multiplier),
      ),
    );
  }
  const endings = await cycleEndings(
    tx,
    results.flatMap((r) => {
      const lot = r.closedAt ? lastClose.get(r.cycleId) : undefined;
      return lot ? [{ cycleId: r.cycleId, closeFillId: lot.closeFillId }] : [];
    }),
  );
  const stories = await cycleOptionStories(tx, results, ledger);
  const nows = await cycleNows(tx, results, ledger);
  const campaigns = await campaignsByCycle(
    tx,
    results.map((r) => r.cycleId),
  );
  const today = nyDate(new Date());

  return results
    .flatMap((r): CycleTrade[] => {
      const c = cycles.get(r.cycleId);
      if (!c) return [];
      if (scope.versionIds && !scope.versionIds.includes(c.versionId)) return [];
      const realised = r.closedAt !== null || r.legs.some((l) => !l.closed.isZero());
      return [
        {
          cycleId: r.cycleId,
          seq: c.seq,
          strategyId: c.strategyId,
          strategyName: c.strategyName,
          strategyNumber: c.strategyNumber,
          versionNo: c.versionNo,
          runtimeId: r.runtimeId,
          mode: c.mode,
          runStartedAt: c.runStartedAt.toISOString(),
          openedAt: r.openedAt.toISOString(),
          closedAt: r.closedAt?.toISOString() ?? null,
          // A state machine or a vol-target allocation trades rebalances, not round-trip cycles.
          machine: c.form === MACHINE_FORM || c.form === VOL_TARGET_FORM,
          gross: realised ? money(r.gross) : null,
          fees: realised ? money(r.fees) : null,
          net: realised ? money(r.net) : null,
          capital: money(r.capital),
          returnPct:
            r.closedAt === null || r.capital.isZero()
              ? null
              : r.net.div(r.capital).times(100).toFixed(2),
          daysHeld: daysHeld(nyDate(r.openedAt), r.closedAt ? nyDate(r.closedAt) : today),
          ending: r.closedAt ? (endings.get(r.cycleId) ?? null) : null,
          option: stories.get(r.cycleId) ?? null,
          campaigns: campaigns.get(r.cycleId) ?? null,
          now: r.closedAt ? null : (nows.get(r.cycleId) ?? null),
          legs: r.legs.map((l) => ({
            legLabel: l.legLabel,
            accountId: l.accountId,
            accountName: names.accounts.get(l.accountId) ?? 'Removed account',
            instrumentId: l.instrumentId,
            symbol: names.symbols.get(l.instrumentId) ?? '?',
            side: l.side,
            opened: qty(l.opened),
            closed: qty(l.closed),
            averageOpen: price(l.averageOpen),
            averageClose: l.averageClose ? price(l.averageClose) : null,
            cost: money(
              l.averageOpen.times(l.opened).times(names.multipliers.get(l.instrumentId) ?? 1),
            ),
            proceeds: l.closed.isZero()
              ? null
              : money(proceeds.get(legKey({ ...l, cycleId: r.cycleId })) ?? new Decimal(0)),
            gross: l.closed.isZero() ? null : money(l.gross),
            fees: l.closed.isZero() ? null : money(l.fees),
            net: l.closed.isZero() ? null : money(l.net),
          })),
        },
      ];
    })
    .sort((a, b) => (b.closedAt ?? b.openedAt).localeCompare(a.closedAt ?? a.openedAt));
}

/** A leg's book within its cycle, as `cycleResults` groups them. */
const legKey = (l: {
  cycleId: string;
  legLabel: string;
  accountId: string;
  instrumentId: string;
  side: LotSide;
}) => `${l.cycleId}|${l.legLabel}|${l.accountId}|${l.instrumentId}|${l.side}`;

/** NYSE trading days from `from` to `to`, counting `from` when it is a trading day (N221). */
function daysHeld(from: string, to: string): number {
  if (to < from) return 0;
  return tradingDaysBetween(from, to) + (isTradingDay(from) ? 1 : 0);
}

async function lookupNames(
  tx: Transaction,
  results: { legs: { accountId: string; instrumentId: string }[] }[],
) {
  const accountIds = [...new Set(results.flatMap((r) => r.legs.map((l) => l.accountId)))];
  const instrumentIds = [...new Set(results.flatMap((r) => r.legs.map((l) => l.instrumentId)))];
  const accounts =
    accountIds.length === 0
      ? []
      : await tx
          .select({ id: tradingAccounts.id, name: tradingAccounts.nickname })
          .from(tradingAccounts)
          .where(inArray(tradingAccounts.id, accountIds));
  const symbols =
    instrumentIds.length === 0
      ? []
      : await tx
          .select({
            id: instruments.id,
            symbol: instruments.symbol,
            multiplier: instruments.multiplier,
          })
          .from(instruments)
          .where(inArray(instruments.id, instrumentIds));
  return {
    accounts: new Map(accounts.map((a) => [a.id, a.name])),
    symbols: new Map(symbols.map((s) => [s.id, s.symbol])),
    multipliers: new Map(symbols.map((s) => [s.id, new Decimal(s.multiplier)])),
  };
}

export type { ClosedLot, OpenLot };
