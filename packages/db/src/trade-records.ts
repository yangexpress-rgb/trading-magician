import { shownPct } from '@tm/domain';
import type {
  OptionOrderDetail,
  OrderState,
  TradeFillRecord,
  TradeIntentRecord,
  TradeRecords,
  TradeRepriceRecord,
} from '@tm/domain';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Transaction } from './client';
import {
  brokerOrders,
  fills,
  instruments,
  orderEvents,
  orderIntents,
  strategyCycles,
  strategyRuntimes,
} from './schema';

/**
 * Options execution clarity (brief v0.1, N649): every record behind the
 * cycles' trade timelines and the strategy's broker record, read as stored:
 * each order record (sent or not) with its broker state, the re-price steps
 * on their timelines and the fills. Read only; `cycleTimelines` and
 * `sentOrders` in @tm/domain tell the story.
 */
/**
 * A failed check in words. The options checks of a set store their sentence
 * as the value; a single leg's spread check stores the figure alone, so its
 * sentence is written here the same way.
 */
function riskSentence(
  failed: { code: string; value?: string; limit?: string } | undefined,
  detail: OptionOrderDetail | null,
): string | null {
  if (!failed?.value) return null;
  if (/[a-z]/i.test(failed.value)) return failed.value;
  if (failed.code === 'option_spread_wide' && detail?.words)
    return `The order for the ${detail.words} wasn't sent because its spread was ${shownPct(failed.value)}% of the mid${failed.limit ? ` (the limit is ${shownPct(failed.limit)}%)` : ''}`;
  return null;
}

export async function loadTradeRecords(
  tx: Transaction,
  runtimeIds: readonly string[],
): Promise<TradeRecords> {
  // By run, not by the cycle records: a cycle whose entry never filled has no
  // cycle record, but its orders and attempts still belong on the page (Yong, Dec 7).
  if (runtimeIds.length === 0) return { intents: [], reprices: [], fills: [] };
  const rows = await tx
    .select({
      id: orderIntents.id,
      cycleId: orderIntents.cycleId,
      runtimeId: orderIntents.runtimeId,
      createdAt: orderIntents.createdAt,
      submittedAt: brokerOrders.submittedAt,
      filledAt: brokerOrders.filledAt,
      terminalAt: brokerOrders.terminalAt,
      phase: orderIntents.phase,
      legLabel: orderIntents.legLabel,
      direction: orderIntents.direction,
      quantity: orderIntents.quantity,
      limitPrice: orderIntents.limitPrice,
      averagePrice: brokerOrders.averagePrice,
      filledQuantity: brokerOrders.filledQuantity,
      state: brokerOrders.state,
      reason: brokerOrders.reason,
      risk: orderIntents.risk,
      detail: orderIntents.optionDetail,
      groupId: orderIntents.orderGroupId,
      source: orderIntents.source,
      closeReason: orderIntents.closeReason,
      symbol: instruments.symbol,
      multiplier: instruments.multiplier,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(inArray(orderIntents.runtimeId, [...runtimeIds]))
    .orderBy(asc(orderIntents.createdAt));
  const intents = rows.map((r): TradeIntentRecord => {
    const risk = r.risk as {
      ok?: boolean;
      code?: string;
      checks?: { code: string; value?: string; limit?: string; passed: boolean }[];
    } | null;
    const failed = risk?.checks?.find((c) => !c.passed);
    return {
      id: r.id,
      cycleId: r.cycleId,
      runtimeId: r.runtimeId,
      createdAt: r.createdAt.toISOString(),
      submittedAt: r.submittedAt?.toISOString() ?? null,
      filledAt: r.filledAt?.toISOString() ?? null,
      terminalAt: r.terminalAt?.toISOString() ?? null,
      phase: r.phase as TradeIntentRecord['phase'],
      legLabel: r.legLabel,
      direction: r.direction as 'buy' | 'sell',
      quantity: r.quantity,
      limitPrice: r.limitPrice,
      averagePrice: r.averagePrice,
      filledQuantity: r.filledQuantity,
      state: r.state as OrderState,
      reason: r.reason,
      riskCode: risk?.ok === false ? (risk.code ?? failed?.code ?? null) : null,
      // A failed check's value is its sentence for the options checks; a bare figure for the others.
      riskText:
        risk?.ok === false ? riskSentence(failed, r.detail as OptionOrderDetail | null) : null,
      detail: (r.detail as OptionOrderDetail | null) ?? null,
      groupId: r.groupId,
      source: r.source,
      closeReason: r.closeReason,
      symbol: r.symbol,
      multiplier: r.multiplier,
    };
  });
  const ids = intents.map((i) => i.id);
  if (ids.length === 0) return { intents, reprices: [], fills: [] };
  const steps = await tx
    .select({
      intentId: orderEvents.intentId,
      at: orderEvents.receivedAt,
      payload: orderEvents.payload,
    })
    .from(orderEvents)
    .where(
      and(
        inArray(orderEvents.intentId, ids),
        sql`${orderEvents.payload} ->> 'kind' = 'option_reprice'`,
      ),
    )
    .orderBy(asc(orderEvents.seq));
  const reprices = steps.map((s): TradeRepriceRecord => {
    const p = s.payload as {
      step?: number;
      steps?: number;
      netLimit?: string;
      limitPrice?: string;
    };
    return {
      intentId: s.intentId,
      at: s.at.toISOString(),
      step: typeof p.step === 'number' ? p.step : null,
      steps: typeof p.steps === 'number' ? p.steps : null,
      netLimit: typeof p.netLimit === 'string' ? p.netLimit : null,
      limitPrice: typeof p.limitPrice === 'string' ? p.limitPrice : null,
    };
  });
  const fillRows = await tx
    .select({
      intentId: fills.intentId,
      price: fills.price,
      quantity: fills.quantity,
      kind: fills.kind,
      filledAt: fills.filledAt,
    })
    .from(fills)
    .where(inArray(fills.intentId, ids))
    .orderBy(asc(fills.filledAt));
  return {
    intents,
    reprices,
    fills: fillRows.map((f): TradeFillRecord => ({ ...f, filledAt: f.filledAt.toISOString() })),
  };
}

/** A process run's daily-decision bookkeeping, as its state stores it (for "Next decision"). */
export interface RunDecisionState {
  decidedOn?: string | undefined;
  retry?: { day: string; at: string } | undefined;
}

/** N649: each run's `decidedOn` and waiting retry, read from its stored state. */
export async function runDecisionStates(
  tx: Transaction,
  runtimeIds: readonly string[],
): Promise<Map<string, RunDecisionState>> {
  if (runtimeIds.length === 0) return new Map();
  const rows = await tx
    .select({ id: strategyRuntimes.id, state: strategyRuntimes.state })
    .from(strategyRuntimes)
    .where(inArray(strategyRuntimes.id, [...runtimeIds]));
  return new Map(
    rows.map((r) => {
      const w = (r.state as { wheel?: RunDecisionState } | null)?.wheel;
      return [r.id, { decidedOn: w?.decidedOn, retry: w?.retry }];
    }),
  );
}

/** A cycle's number and times, for cycles that have no cycle record yet (nothing filled). */
export interface CycleHead {
  seq: number;
  /** When its entry was first decided. */
  startedAt: string;
  /** When its position opened; null while nothing has filled. */
  positionOpenedAt: string | null;
  closedAt: string | null;
}

export async function cycleHeads(
  tx: Transaction,
  cycleIds: readonly string[],
): Promise<Map<string, CycleHead>> {
  if (cycleIds.length === 0) return new Map();
  const rows = await tx
    .select({
      id: strategyCycles.id,
      seq: strategyCycles.seq,
      entryTriggeredAt: strategyCycles.entryTriggeredAt,
      positionOpenedAt: strategyCycles.positionOpenedAt,
      closedAt: strategyCycles.closedAt,
    })
    .from(strategyCycles)
    .where(inArray(strategyCycles.id, [...new Set(cycleIds)]));
  return new Map(
    rows.map((r) => [
      r.id,
      {
        seq: r.seq,
        startedAt: r.entryTriggeredAt.toISOString(),
        positionOpenedAt: r.positionOpenedAt?.toISOString() ?? null,
        closedAt: r.closedAt?.toISOString() ?? null,
      },
    ]),
  );
}
