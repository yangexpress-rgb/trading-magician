import {
  checkPreTradeRisk,
  type OrderState,
  type PhaseName,
  type PlannedOrder,
  type StrategyCategory,
  type StrategyDefinition,
  type MachineDefinition,
  isProcess,
  MACHINE_FORM,
  liveTradingEnabled,
  runAwaitsConfirmation,
  nyDate,
  valuationSession,
  type OptionOrderDetail,
  type RunSurfaceDetail,
  type ReferenceDetail,
  CONTEXT_INSTRUMENT_ID,
  walkExpressions,
  type ConditionNode,
} from '@tm/domain';
import {
  explainFromValues,
  isTriggerExplain,
  type ExplainAnchor,
  type TriggerExplain,
} from '@tm/domain/trigger-explain';
import Decimal from 'decimal.js';
import { and, asc, count, desc, eq, inArray, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { accountFeedChains, fallbackInUse } from './account-feeds';
import { haltText, runtimeAccountHalt } from './account-risk';
import { personActor, recordAudit } from './audit';
import { assertCanResume } from './entitlements';
import {
  listOpenIncidents,
  listRecentlyClosedFeedIncidents,
  type ClosedIncidentRow,
  type IncidentRow,
} from './incidents';
import type { Transaction } from './client';
import { idempotencyKey, OrderError, recordOrderIntent } from './orders';
import { LIVE_OFF_TEXT } from './live-gate';
import { runBookEquities } from './account-monitor';
import { latestMarks, positionPrice as priceOf } from './latest-marks';
import { runFigures, runtimeTodayFigures, type RuntimeToday } from './performance-views';
import { runStateLine } from './run-state-line';
import { enteredOf, type TransitionEntered, type TransitionOutcome } from './machine-runs';
import {
  cycleOutcomes,
  returnPctOf,
  runCycleFigures,
  type CycleOutcome,
  type RunCycleFigures,
} from './cycle-outcomes';
import {
  lockPaperBroker,
  pauseRuntimeByHand,
  requestCancel,
  resumeRuntime,
  runtimeMode,
  setKillSwitch,
  WORKING_STATES,
  type RuntimeState,
} from './runtime';
import {
  brokerOrders,
  executionControls,
  fills,
  instruments,
  orderEvents,
  orderIntents,
  orderPriceViews,
  scheduledActions,
  strategies,
  strategyCycles,
  strategyRuntimes,
  strategyTransitions,
  strategyVersions,
  tradingAccounts,
  triggerEvents,
  watchQuotes,
} from './schema';

/**
 * What the Orders tab reads and the few actions a person can take on orders
 * (Design v1.0 §8.1, §8.3, §14.3, §15.2). Every manual action is recorded with
 * `source: 'user'`, so it stays distinguishable from what strategies did.
 */

export const ORDER_VIEWS = ['all', 'working', 'filled', 'closed', 'scheduled'] as const;
export type OrderView = (typeof ORDER_VIEWS)[number];

const VIEW_STATES: Record<Exclude<OrderView, 'all' | 'scheduled'>, OrderState[]> = {
  working: ['planned', 'scheduled', 'pending_risk', ...WORKING_STATES],
  filled: ['filled'],
  closed: ['canceled', 'rejected', 'expired', 'failed'],
};

export interface OrderFilters {
  view?: OrderView | undefined;
  strategyId?: string | undefined;
  runtimeId?: string | undefined;
  cycleId?: string | undefined;
  phase?: 'entry' | 'exit' | 'flatten' | undefined;
  instrumentId?: string | undefined;
  accountId?: string | undefined;
  /** Orders of strategies of this type only (N413), by the version that placed each. */
  category?: StrategyCategory | undefined;
  /** Calendar dates (YYYY-MM-DD) in `timeZone`, inclusive. */
  from?: string | undefined;
  to?: string | undefined;
  /** Created at or after this instant (ISO), a rolling window rather than calendar days (N502). */
  since?: string | undefined;
  timeZone?: string | undefined;
  limit?: number | undefined;
  /** Orders to skip, newest first, for numbered pages (N399). */
  offset?: number | undefined;
  /** The column the whole list is sorted by before paging; newest submitted first without one. */
  sort?: OrderSort | undefined;
  dir?: 'asc' | 'desc' | undefined;
  /** The second sort, for ties in the first (N592). */
  sort2?: OrderSort | undefined;
  dir2?: 'asc' | 'desc' | undefined;
  /** Header filters on the Orders columns, over every order (N594). */
  cf?: Partial<Record<OrderSort, OrderColumnFilter>> | undefined;
  /**
   * N649: attempts refused before anything reached the broker (risk-check
   * refusals, quote refusals, options deferrals) are not orders, so the list
   * leaves them out. True keeps them, for callers that tell the decision story.
   */
  includeUnsent?: boolean | undefined;
}

/**
 * N649 (options execution clarity brief v0.1 §3 Layer 4): an attempt refused
 * before it was sent. A rejected record the broker never got (no submit time)
 * is a decision event, not an order.
 */
export const refusedBeforeSending = sql`(${brokerOrders.state} = 'rejected' and ${brokerOrders.submittedAt} is null)`;

/** A header filter on one Orders column (contracts `orderColumnFilter`). */
export type OrderColumnFilter =
  | { kind: 'values'; values: string[] }
  | {
      kind: 'number';
      values?: number[] | undefined;
      min?: number | undefined;
      max?: number | undefined;
      sign?: 'gains' | 'losses' | undefined;
    }
  | {
      kind: 'date';
      from?: string | undefined;
      to?: string | undefined;
      blank?: boolean | undefined;
    };

/** Columns the Orders list sorts by on the server (contracts ORDER_SORTS). */
export type OrderSort =
  | 'order'
  | 'number'
  | 'phase'
  | 'instrument'
  | 'side'
  | 'filled'
  | 'type'
  | 'status'
  | 'submitted'
  | 'filledAt'
  | 'entryPrice'
  | 'exitPrice'
  | 'account'
  | 'mode';

const submittedOrCreated = sql`coalesce(${brokerOrders.submittedAt}, ${orderIntents.createdAt})`;

/**
 * What each sortable Orders column sorts by, as the table shows it: an entry
 * leg's fill is its Entry price, any other leg's fill its Exit price; text
 * case-blind. Rows without a value go last either way, as in the page sort.
 */
const ORDER_SORT_EXPR: Record<OrderSort, SQL | AnyColumn> = {
  order: sql`lower(${orderIntents.legLabel})`,
  number: sql`coalesce(${strategies.labNumber}, lower(${strategies.name}))`,
  phase: orderIntents.phase,
  instrument: instruments.symbol,
  side: orderIntents.side,
  filled: brokerOrders.filledQuantity,
  type: orderIntents.orderType,
  status: brokerOrders.state,
  submitted: submittedOrCreated,
  filledAt: brokerOrders.filledAt,
  entryPrice: sql`case when ${orderIntents.phase} = 'entry' then ${brokerOrders.averagePrice} end`,
  exitPrice: sql`case when ${orderIntents.phase} <> 'entry' then ${brokerOrders.averagePrice} end`,
  account: sql`lower(${tradingAccounts.nickname})`,
  mode: orderIntents.mode,
};

/** The ORDER BY for a list sorted by `sort` (then `sort2`), then newest submitted first. */
function orderSortBy(f: OrderFilters): SQL[] {
  const newest = [desc(submittedOrCreated), desc(orderIntents.createdAt), desc(orderIntents.id)];
  const by = (sort: OrderSort, dir: 'asc' | 'desc' | undefined) => {
    const expr = ORDER_SORT_EXPR[sort];
    return dir === 'desc' ? sql`${expr} desc nulls last` : sql`${expr} asc nulls last`;
  };
  if (!f.sort) return newest;
  const second = f.sort2 && f.sort2 !== f.sort ? [by(f.sort2, f.dir2)] : [];
  return [by(f.sort, f.dir), ...second, ...newest];
}

/**
 * How each Orders column filters on the server (N594): its raw value (the
 * browser shows labels), as the column shows it. Dates are by day in the
 * viewer's zone.
 */
const ORDER_FILTER: Record<
  OrderSort,
  { kind: 'values' | 'number' | 'date'; expr: SQL | AnyColumn }
> = {
  order: { kind: 'values', expr: orderIntents.legLabel },
  number: { kind: 'values', expr: strategies.labNumber },
  phase: { kind: 'values', expr: orderIntents.phase },
  instrument: { kind: 'values', expr: instruments.symbol },
  side: { kind: 'values', expr: orderIntents.side },
  filled: { kind: 'number', expr: brokerOrders.filledQuantity },
  type: { kind: 'values', expr: orderIntents.orderType },
  status: { kind: 'values', expr: brokerOrders.state },
  submitted: { kind: 'date', expr: submittedOrCreated },
  filledAt: { kind: 'date', expr: brokerOrders.filledAt },
  entryPrice: { kind: 'number', expr: ORDER_SORT_EXPR.entryPrice },
  exitPrice: { kind: 'number', expr: ORDER_SORT_EXPR.exitPrice },
  account: { kind: 'values', expr: tradingAccounts.nickname },
  mode: { kind: 'values', expr: orderIntents.mode },
};

/** The WHERE parts for the header filters, leaving out column `except` (for its own values). */
function columnConditions(f: OrderFilters, except?: OrderSort): SQL[] {
  const zone = f.timeZone ?? 'UTC';
  const out: SQL[] = [];
  for (const [col, filter] of Object.entries(f.cf ?? {}) as [OrderSort, OrderColumnFilter][]) {
    if (col === except || !filter) continue;
    const spec = ORDER_FILTER[col];
    const expr = spec.expr;
    if (filter.kind === 'values' && spec.kind !== 'date') {
      const text = sql`(${expr})::text`;
      const named = filter.values.filter((v) => v !== '');
      const parts: SQL[] = [];
      if (named.length > 0) {
        parts.push(
          sql`${text} in (${sql.join(
            named.map((v) => sql`${v}`),
            sql`, `,
          )})`,
        );
      }
      if (filter.values.includes('')) parts.push(sql`${expr} is null`);
      if (parts.length > 0) out.push(sql`(${sql.join(parts, sql` or `)})`);
    } else if (filter.kind === 'number' && spec.kind === 'number') {
      const n = sql`(${expr})::numeric`;
      if (filter.values && filter.values.length > 0) {
        out.push(
          sql`${n} in (${sql.join(
            filter.values.map((v) => sql`${v}::numeric`),
            sql`, `,
          )})`,
        );
      }
      if (filter.min !== undefined) out.push(sql`${n} >= ${filter.min}::numeric`);
      if (filter.max !== undefined) out.push(sql`${n} <= ${filter.max}::numeric`);
      if (filter.sign === 'gains') out.push(sql`${n} > 0`);
      if (filter.sign === 'losses') out.push(sql`${n} < 0`);
    } else if (filter.kind === 'date' && spec.kind === 'date') {
      if (filter.blank) {
        out.push(sql`${expr} is null`);
        continue;
      }
      const day = sql`((${expr}) at time zone ${zone})::date`;
      if (filter.from) out.push(sql`${day} >= ${filter.from}::date`);
      if (filter.to) out.push(sql`${day} <= ${filter.to}::date`);
    }
  }
  return out;
}

/** Most values a column's filter lists (N594). */
export const ORDER_VALUES_LIMIT = 500;

/**
 * One Orders column's values over every order the other filters keep (N594),
 * with how many orders have each: what its header filter offers, including
 * values that exist only on later pages.
 */
export async function listOrderValues(
  tx: Transaction,
  f: OrderFilters,
  column: OrderSort,
): Promise<{ value: string; count: number }[]> {
  const spec = ORDER_FILTER[column];
  const value =
    spec.kind === 'date'
      ? sql<string | null>`(((${spec.expr}) at time zone ${f.timeZone ?? 'UTC'})::date)::text`
      : spec.kind === 'number'
        ? sql<string | null>`((${spec.expr})::numeric)::text`
        : sql<string | null>`(${spec.expr})::text`;
  const where = [...intentConditions(f), ...columnConditions(f, column)];
  const view = f.view ?? 'all';
  if (view !== 'all' && view !== 'scheduled') {
    where.push(inArray(brokerOrders.state, VIEW_STATES[view]));
  }
  const rows = await tx
    .select({ value, n: count() })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .leftJoin(strategies, eq(strategies.id, orderIntents.strategyId))
    .leftJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .leftJoin(tradingAccounts, eq(tradingAccounts.id, orderIntents.accountId))
    .where(and(...where))
    .groupBy(value)
    .orderBy(sql`1 asc nulls first`)
    .limit(ORDER_VALUES_LIMIT);
  return rows.map((r) => ({ value: r.value ?? '', count: r.n }));
}

export interface OrderRow {
  id: string;
  mode: 'paper' | 'live';
  source: 'strategy' | 'user' | 'system';
  /** Why a safety close was placed (N306); null for other orders and earlier safety closes. */
  closeReason: string | null;
  option?: OrderOptionView | null;
  strategyId: string;
  strategyName: string;
  /** The strategy's own S number (ADR 0066); null if it has none or was deleted. */
  strategyNumber: string | null;
  runtimeId: string;
  cycleId: string;
  cycleSeq: number;
  phase: 'entry' | 'exit' | 'flatten';
  legLabel: string;
  instrumentId: string;
  symbol: string;
  side: string;
  quantity: string;
  orderType: string;
  limitPrice: string | null;
  stopPrice: string | null;
  timeInForce: string;
  state: OrderState;
  filledQuantity: string;
  averagePrice: string | null;
  /**
   * The instrument's latest price (N330), from the prices the worker keeps
   * while Orders is open (after-hours trade when newer); null when none.
   */
  lastPrice: number | null;
  lastPriceAt: string | null;
  accountId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  reason: string | null;
  cancelRequested: boolean;
  createdAt: string;
  submittedAt: string | null;
  filledAt: string | null;
  terminalAt: string | null;
}

/** A leg waiting for its timing rule (§6.8); it has no order yet. */
export interface ScheduledRow {
  id: string;
  strategyId: string;
  strategyName: string;
  /** The strategy's own S number (ADR 0066); null if it has none or was deleted. */
  strategyNumber: string | null;
  runtimeId: string;
  cycleId: string;
  cycleSeq: number;
  phase: 'entry' | 'exit' | 'flatten';
  legId: string | null;
  legLabel: string;
  symbol: string | null;
  side: string | null;
  dueAt: string;
}

/**
 * Orders by view, plus `rejected` alone (mobile cockpit §3): `closed` lumps
 * canceled, rejected, expired and failed together.
 */
export type OrderCounts = Record<OrderView, number> & { rejected: number };

export interface OrderList {
  orders: OrderRow[];
  scheduled: ScheduledRow[];
  counts: OrderCounts;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function rangeConditions(f: OrderFilters, column: AnyColumn) {
  const zone = f.timeZone ?? 'UTC';
  const out: SQL[] = [];
  if (f.from) out.push(sql`${column} >= (${f.from}::date)::timestamp at time zone ${zone}`);
  if (f.to) {
    out.push(sql`${column} < ((${f.to}::date + 1)::timestamp at time zone ${zone})`);
  }
  if (f.since) out.push(sql`${column} >= ${f.since}::timestamptz`);
  return out;
}

function intentConditions(f: OrderFilters): SQL[] {
  const out: SQL[] = [];
  if (f.strategyId) out.push(eq(orderIntents.strategyId, f.strategyId));
  if (f.runtimeId) out.push(eq(orderIntents.runtimeId, f.runtimeId));
  if (f.cycleId) out.push(eq(orderIntents.cycleId, f.cycleId));
  if (f.phase) out.push(eq(orderIntents.phase, f.phase));
  if (f.instrumentId) out.push(eq(orderIntents.instrumentId, f.instrumentId));
  if (f.accountId) out.push(eq(orderIntents.accountId, f.accountId));
  if (f.category)
    out.push(
      sql`exists (select 1 from ${strategyVersions} where ${strategyVersions.id} = ${orderIntents.versionId} and ${strategyVersions.category} = ${f.category})`,
    );
  out.push(...rangeConditions(f, orderIntents.createdAt));
  if (!f.includeUnsent) out.push(sql`not ${refusedBeforeSending}`);
  return out;
}

const orderColumns = {
  id: orderIntents.id,
  mode: orderIntents.mode,
  source: orderIntents.source,
  closeReason: orderIntents.closeReason,
  optionDetail: orderIntents.optionDetail,
  strategyId: orderIntents.strategyId,
  strategyName: strategies.name,
  strategyNumber: strategies.labNumber,
  runtimeId: orderIntents.runtimeId,
  cycleId: orderIntents.cycleId,
  cycleSeq: strategyCycles.seq,
  phase: orderIntents.phase,
  legLabel: orderIntents.legLabel,
  instrumentId: orderIntents.instrumentId,
  symbol: instruments.symbol,
  side: orderIntents.side,
  quantity: orderIntents.quantity,
  orderType: orderIntents.orderType,
  limitPrice: orderIntents.limitPrice,
  stopPrice: orderIntents.stopPrice,
  timeInForce: orderIntents.timeInForce,
  state: brokerOrders.state,
  filledQuantity: brokerOrders.filledQuantity,
  averagePrice: brokerOrders.averagePrice,
  accountId: orderIntents.accountId,
  accountName: tradingAccounts.nickname,
  accountMode: tradingAccounts.mode,
  reason: brokerOrders.reason,
  cancelRequestedAt: brokerOrders.cancelRequestedAt,
  createdAt: orderIntents.createdAt,
  submittedAt: brokerOrders.submittedAt,
  filledAt: brokerOrders.filledAt,
  terminalAt: brokerOrders.terminalAt,
};

type RawOrder = {
  [K in keyof typeof orderColumns]: (typeof orderColumns)[K]['_']['data'] | null;
};

function toOrderRow(r: RawOrder): OrderRow {
  return {
    id: r.id as string,
    mode: r.mode as OrderRow['mode'],
    source: r.source as OrderRow['source'],
    closeReason: r.closeReason ?? null,
    option: optionView(r.optionDetail),
    strategyId: r.strategyId as string,
    strategyName: r.strategyName ?? 'Deleted strategy',
    strategyNumber: r.strategyNumber ?? null,
    runtimeId: r.runtimeId as string,
    cycleId: r.cycleId as string,
    cycleSeq: r.cycleSeq ?? 0,
    phase: r.phase as OrderRow['phase'],
    legLabel: r.legLabel as string,
    instrumentId: r.instrumentId as string,
    symbol: r.symbol ?? '?',
    side: r.side as string,
    quantity: r.quantity as string,
    orderType: r.orderType as string,
    limitPrice: r.limitPrice,
    stopPrice: r.stopPrice,
    timeInForce: r.timeInForce as string,
    state: r.state as OrderState,
    filledQuantity: r.filledQuantity ?? '0',
    averagePrice: r.averagePrice,
    lastPrice: null,
    lastPriceAt: null,
    accountId: r.accountId as string,
    accountName: r.accountName ?? 'Unknown account',
    accountMode: r.accountMode ?? 'paper',
    reason: r.reason,
    cancelRequested: r.cancelRequestedAt !== null,
    createdAt: (r.createdAt as Date).toISOString(),
    submittedAt: iso(r.submittedAt),
    filledAt: iso(r.filledAt),
    terminalAt: iso(r.terminalAt),
  };
}

function orderQuery(tx: Transaction) {
  return tx
    .select(orderColumns)
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .innerJoin(strategyCycles, eq(strategyCycles.id, orderIntents.cycleId))
    .leftJoin(strategies, eq(strategies.id, orderIntents.strategyId))
    .leftJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .leftJoin(tradingAccounts, eq(tradingAccounts.id, orderIntents.accountId));
}

/**
 * The planned leg an order came from. State-machine strategies have no
 * entry/exit legs (their rebalance orders carry `seq:instrument` ids), so a
 * definition without the phase gives none rather than throwing (O-026).
 */
function legOf(definition: unknown, phase: string, legId: string | null) {
  const def = definition as Partial<StrategyDefinition> | null;
  if (!def || !legId || (phase !== 'entry' && phase !== 'exit')) return undefined;
  return def[phase]?.orders?.find((o) => o.id === legId);
}

async function listScheduled(tx: Transaction, f: OrderFilters): Promise<ScheduledRow[]> {
  const where: SQL[] = [
    eq(scheduledActions.status, 'pending'),
    eq(scheduledActions.kind, 'submit_leg'),
  ];
  if (f.strategyId) where.push(eq(strategyRuntimes.strategyId, f.strategyId));
  if (f.runtimeId) where.push(eq(scheduledActions.runtimeId, f.runtimeId));
  if (f.cycleId) where.push(eq(scheduledActions.cycleId, f.cycleId));
  if (f.phase) where.push(eq(scheduledActions.phase, f.phase));
  // Every leg of a run goes to the run's account (N308).
  if (f.accountId) where.push(eq(strategyRuntimes.accountId, f.accountId));
  if (f.category) where.push(eq(strategyVersions.category, f.category));
  // The instrument is filtered below, once the leg is known.
  where.push(...rangeConditions(f, scheduledActions.createdAt));
  const rows = await tx
    .select({
      id: scheduledActions.id,
      strategyId: strategyRuntimes.strategyId,
      strategyName: strategies.name,
      strategyNumber: strategies.labNumber,
      runtimeId: scheduledActions.runtimeId,
      cycleId: scheduledActions.cycleId,
      cycleSeq: strategyCycles.seq,
      phase: scheduledActions.phase,
      legId: scheduledActions.legId,
      dueAt: scheduledActions.dueAt,
      definition: strategyVersions.definition,
    })
    .from(scheduledActions)
    .innerJoin(strategyRuntimes, eq(strategyRuntimes.id, scheduledActions.runtimeId))
    .innerJoin(strategyCycles, eq(strategyCycles.id, scheduledActions.cycleId))
    .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .leftJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .where(and(...where))
    .orderBy(asc(scheduledActions.dueAt))
    .limit(f.limit ?? 200);

  const legs = rows.map((r) => legOf(r.definition, r.phase, r.legId));
  const ids = [...new Set(legs.flatMap((l) => (l ? [l.instrumentId] : [])))];
  const symbols = new Map(
    ids.length === 0
      ? []
      : (
          await tx
            .select({ id: instruments.id, symbol: instruments.symbol })
            .from(instruments)
            .where(inArray(instruments.id, ids))
        ).map((i) => [i.id, i.symbol]),
  );
  return rows.flatMap((r, i) => {
    const leg = legs[i];
    if (f.instrumentId && leg?.instrumentId !== f.instrumentId) return [];
    return [
      {
        id: r.id,
        strategyId: r.strategyId,
        strategyName: r.strategyName ?? 'Deleted strategy',
        strategyNumber: r.strategyNumber ?? null,
        runtimeId: r.runtimeId,
        cycleId: r.cycleId,
        cycleSeq: r.cycleSeq,
        phase: r.phase as ScheduledRow['phase'],
        legId: r.legId,
        legLabel: leg?.legLabel ?? r.legId ?? 'Leg',
        symbol: leg ? (symbols.get(leg.instrumentId) ?? null) : null,
        side: leg?.side ?? null,
        dueAt: r.dueAt.toISOString(),
      },
    ];
  });
}

/** Orders newest first, the legs still waiting on timing, and counts per view (§8.3, §15.2). */
/** Adds each order's instrument's latest stored price (N330). */
async function withLastPrices(tx: Transaction, rows: OrderRow[]): Promise<OrderRow[]> {
  if (rows.length === 0) return rows;
  const quotes = await tx
    .select({
      symbol: watchQuotes.symbol,
      last: watchQuotes.last,
      priceAt: watchQuotes.priceAt,
      extLast: watchQuotes.extLast,
      extAt: watchQuotes.extAt,
    })
    .from(watchQuotes)
    .where(inArray(watchQuotes.symbol, [...new Set(rows.map((r) => r.symbol))]));
  const bySymbol = new Map(
    quotes.map((q) => {
      const ext = q.extLast !== null && q.extAt !== null && q.extAt > q.priceAt;
      return [
        q.symbol,
        ext
          ? { price: q.extLast as number, at: (q.extAt as Date).toISOString() }
          : { price: q.last, at: q.priceAt.toISOString() },
      ];
    }),
  );
  return rows.map((r) => {
    const q = bySymbol.get(r.symbol);
    return q ? { ...r, lastPrice: q.price, lastPriceAt: q.at } : r;
  });
}

/**
 * Marks Orders as open now (N330), at most every 10 seconds: while it is,
 * the worker also prices the instruments of this person's orders.
 */
export async function touchOrderPriceView(tx: Transaction, userId: string): Promise<void> {
  await tx
    .insert(orderPriceViews)
    .values({ userId })
    .onConflictDoUpdate({
      target: orderPriceViews.userId,
      set: { viewedAt: sql`now()` },
      setWhere: sql`${orderPriceViews.viewedAt} < now() - interval '10 seconds'`,
    });
}

export async function listOrders(tx: Transaction, f: OrderFilters = {}): Promise<OrderList> {
  // Header filters narrow the orders and their counts (so the pages follow), not scheduled legs.
  const base = [...intentConditions(f), ...columnConditions(f)];
  const view = f.view ?? 'all';

  const scheduled = await listScheduled(tx, f);
  const grouped = await tx
    .select({ state: brokerOrders.state, n: count() })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .leftJoin(strategies, eq(strategies.id, orderIntents.strategyId))
    .leftJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .leftJoin(tradingAccounts, eq(tradingAccounts.id, orderIntents.accountId))
    .where(and(...base))
    .groupBy(brokerOrders.state);
  const counts: OrderCounts = {
    all: 0,
    working: 0,
    filled: 0,
    closed: 0,
    scheduled: 0,
    rejected: 0,
  };
  for (const g of grouped) {
    counts.all += g.n;
    if (g.state === 'rejected') counts.rejected += g.n;
    for (const v of ['working', 'filled', 'closed'] as const) {
      if (VIEW_STATES[v].includes(g.state)) counts[v] += g.n;
    }
  }
  counts.scheduled = scheduled.length;

  let orders: OrderRow[] = [];
  if (view !== 'scheduled') {
    const where = [...base];
    if (view !== 'all') where.push(inArray(brokerOrders.state, VIEW_STATES[view]));
    const rows = await orderQuery(tx)
      .where(and(...where))
      // Newest submitted first (N513): page 1 starts at the latest order, on the
      // desktop table and the phone cards alike. A leg not yet sent sorts by when it was made.
      // A chosen column sorts the whole list here, so every page follows it.
      .orderBy(...orderSortBy(f))
      .limit(f.limit ?? 200)
      .offset(f.offset ?? 0);
    orders = await withLastPrices(tx, rows.map(toOrderRow));
  }
  return { orders, scheduled: view === 'all' || view === 'scheduled' ? scheduled : [], counts };
}

export interface OrderTimelineItem {
  seq: number;
  source: string;
  fromState: OrderState | null;
  toState: OrderState | null;
  kind: string;
  detail: Record<string, unknown>;
  providerAt: string | null;
  receivedAt: string;
}

export interface OrderDetail extends OrderRow {
  versionId: string;
  versionNo: number | null;
  attempt: number;
  idempotencyKey: string;
  brokerOrderId: string | null;
  rawStatus: string | null;
  eligibleAt: string;
  referencePrice: string;
  /** N743 (ADR 0207): when the reference is a session close, which one, and the last trade beside it. */
  referenceDetail: ReferenceDetail | null;
  extendedHours: boolean;
  fees: string;
  risk: unknown;
  /** The planned order and phase rule the order came from (§8.3 "source rule"). */
  sourceRule: {
    plannedOrder: PlannedOrder | null;
    condition: StrategyDefinition['entry']['condition'] | null;
    trigger: StrategyDefinition['entry']['trigger'] | null;
  };
  triggerEvent: {
    id: string;
    result: string;
    qualified: boolean;
    dataTime: string;
    evaluatedAt: string;
    values: unknown;
    /**
     * Why it came out as it did (N742): the explanation stored at evaluation,
     * or for older events the stored values joined against the order's
     * version by expression id. Null when neither can be made.
     */
    explain: TriggerExplain | null;
    /** Whether `explain` was stored at evaluation (false: rebuilt from the values). */
    explainStored: boolean;
  } | null;
  fills: { id: string; quantity: string; price: string; fee: string; filledAt: string }[];
  timeline: OrderTimelineItem[];
  /**
   * State-machine orders only (N523, ADR 0147): the stored decision the order
   * came from, read from its transition record, and the machine of the
   * order's own version to name its rows and states. Null for other orders.
   */
  decision: OrderDecision | null;
}

export interface OrderDecision {
  machine: MachineDefinition;
  /** Null when no transition record carries the order's cycle. */
  transition: {
    seq: number;
    kind: 'start' | 'switch' | 'process';
    decidedOn: string;
    fromStateId: string | null;
    toStateId: string;
    rowId: string | null;
    why: unknown[];
    entered: TransitionEntered | null;
    outcome: TransitionOutcome;
    rounds: number;
    completedOn: string | null;
  } | null;
}

/**
 * The decision behind a state-machine order (N523, ADR 0147): the transition
 * whose cycle the order belongs to, as stored. Nothing is recomputed.
 */
async function orderDecision(
  tx: Transaction,
  order: OrderRow,
  definition: unknown,
): Promise<OrderDecision | null> {
  const machine = definition as Partial<MachineDefinition> | null;
  if (machine?.form !== MACHINE_FORM || order.source !== 'strategy' || order.phase === 'flatten')
    return null;
  const [t] = await tx
    .select()
    .from(strategyTransitions)
    .where(
      and(
        eq(strategyTransitions.runtimeId, order.runtimeId),
        eq(strategyTransitions.cycleId, order.cycleId),
      ),
    );
  return {
    machine: machine as MachineDefinition,
    transition: t
      ? {
          seq: t.seq,
          kind: t.kind as 'start' | 'switch' | 'process',
          decidedOn: t.decidedOn,
          fromStateId: t.fromStateId,
          toStateId: t.toStateId,
          rowId: t.rowId,
          why: Array.isArray(t.why) ? (t.why as unknown[]) : [],
          entered: enteredOf(t),
          outcome: t.outcome as TransitionOutcome,
          rounds: t.rounds,
          completedOn: t.completedOn,
        }
      : null,
  };
}

/** The stored explanation for this order's instrument: a selection run keeps one per member. */
function storedExplain(detail: unknown, instrumentId: string): TriggerExplain | null {
  if (!isTriggerExplain(detail)) return null;
  const by = (detail as { byInstrument?: Record<string, unknown> }).byInstrument;
  const own = by?.[instrumentId];
  return isTriggerExplain(own) ? own : detail;
}

/**
 * N742: why the order's trigger event came out as it did. Events stored
 * before N742 hold only {expression id: value}: they are joined against the
 * order's version, and an exit's holding numbers are taken from its cycle
 * when the event is the one that closed the cycle (its closes stop moving
 * then) and from the cycle's Entry fills.
 */
async function triggerExplainOf(
  tx: Transaction,
  order: OrderRow,
  trigger: typeof triggerEvents.$inferSelect,
  condition: ConditionNode | null,
): Promise<{ explain: TriggerExplain | null; explainStored: boolean }> {
  const stored = storedExplain(trigger.detail, order.instrumentId);
  if (stored) return { explain: stored, explainStored: true };
  const values = trigger.values;
  if (!condition || typeof values !== 'object' || values === null || 'kind' in values)
    return { explain: null, explainStored: false };
  const ids = new Set<string>();
  for (const e of walkExpressions(condition))
    if ('instrumentId' in e && e.instrumentId !== CONTEXT_INSTRUMENT_ID) ids.add(e.instrumentId);
  const names = new Map<string, string>([[order.instrumentId, order.symbol]]);
  if (ids.size > 0)
    for (const r of await tx
      .select({ id: instruments.id, symbol: instruments.symbol })
      .from(instruments)
      .where(inArray(instruments.id, [...ids])))
      names.set(r.id, r.symbol);
  const anchors = order.phase === 'exit' ? await exitAnchors(tx, order, trigger) : [];
  const truth = trigger.result === 'true' ? true : trigger.result === 'false' ? false : null;
  return {
    explain: explainFromValues(
      condition,
      values as Record<string, unknown>,
      (id) => names.get(id),
      truth,
      {
        contextInstrumentId: order.instrumentId,
        anchors,
      },
    ),
    explainStored: false,
  };
}

/** The holding numbers an old exit check read, where the cycle still holds them (N742). */
async function exitAnchors(
  tx: Transaction,
  order: OrderRow,
  trigger: typeof triggerEvents.$inferSelect,
): Promise<ExplainAnchor[]> {
  const [cycle] = await tx
    .select({ state: strategyCycles.state, exitTriggerEventId: strategyCycles.exitTriggerEventId })
    .from(strategyCycles)
    .where(eq(strategyCycles.id, order.cycleId));
  if (!cycle) return [];
  const entryFills = await tx
    .select({
      instrumentId: orderIntents.instrumentId,
      side: orderIntents.side,
      quantity: fills.quantity,
      price: fills.price,
      filledAt: fills.filledAt,
    })
    .from(fills)
    .innerJoin(orderIntents, eq(orderIntents.id, fills.intentId))
    .where(and(eq(orderIntents.cycleId, order.cycleId), eq(orderIntents.phase, 'entry')));
  const state = (cycle.state ?? {}) as {
    peaks?: Record<string, { peak: string; close: string; at?: number }>;
    daysHeld?: number;
  };
  // The cycle's kept closes and days held are those of its last check while
  // open: the check that closed it, and only that one, can borrow them.
  const decided = cycle.exitTriggerEventId === trigger.id;
  const byInstrument = new Map<string, typeof entryFills>();
  for (const f of entryFills)
    byInstrument.set(f.instrumentId, [...(byInstrument.get(f.instrumentId) ?? []), f]);
  const out: ExplainAnchor[] = [];
  for (const [id, rows] of byInstrument) {
    let qty = new Decimal(0);
    let cost = new Decimal(0);
    for (const r of rows) {
      qty = qty.plus(r.quantity);
      cost = cost.plus(new Decimal(r.quantity).times(r.price));
    }
    if (qty.isZero()) continue;
    const short = rows[0]?.side === 'sell_short';
    const first = Math.min(...rows.map((r) => r.filledAt.getTime()));
    const k = decided ? state.peaks?.[id] : undefined;
    out.push({
      instrumentId: id,
      symbol: id === order.instrumentId ? order.symbol : '?',
      side: short ? 'short' : 'long',
      quantity: (short ? qty.negated() : qty).toString(),
      entryPrice: cost.div(qty).toString(),
      entryAt: new Date(first).toISOString(),
      ...(k ? { bestClose: k.peak, close: k.close } : {}),
      ...(k?.at !== undefined ? { closeAt: new Date(k.at).toISOString() } : {}),
      ...(decided && state.daysHeld !== undefined ? { daysHeld: state.daysHeld } : {}),
    });
  }
  return out;
}

export async function getOrderDetail(tx: Transaction, intentId: string): Promise<OrderDetail> {
  const [row] = await orderQuery(tx).where(eq(orderIntents.id, intentId));
  if (!row) throw new OrderError('not_found', 'Order not found');
  const [extra] = await tx
    .select({
      versionId: orderIntents.versionId,
      versionNo: strategyVersions.versionNo,
      definition: strategyVersions.definition,
      attempt: orderIntents.attempt,
      idempotencyKey: orderIntents.idempotencyKey,
      plannedOrderId: orderIntents.plannedOrderId,
      triggerEventId: orderIntents.triggerEventId,
      brokerOrderId: brokerOrders.brokerOrderId,
      rawStatus: brokerOrders.rawStatus,
      eligibleAt: orderIntents.eligibleAt,
      referencePrice: orderIntents.referencePrice,
      referenceDetail: orderIntents.referenceDetail,
      extendedHours: orderIntents.extendedHours,
      fees: brokerOrders.fees,
      risk: orderIntents.risk,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .leftJoin(strategyVersions, eq(strategyVersions.id, orderIntents.versionId))
    .where(eq(orderIntents.id, intentId));
  if (!extra) throw new OrderError('not_found', 'Order not found');

  const [trigger] = extra.triggerEventId
    ? await tx.select().from(triggerEvents).where(eq(triggerEvents.id, extra.triggerEventId))
    : [];
  const fillRows = await tx
    .select()
    .from(fills)
    .where(eq(fills.intentId, intentId))
    .orderBy(asc(fills.filledAt), asc(fills.id));
  const events = await tx
    .select()
    .from(orderEvents)
    .where(eq(orderEvents.intentId, intentId))
    .orderBy(asc(orderEvents.seq));

  const order = toOrderRow(row);
  const decision = await orderDecision(tx, order, extra.definition);
  const def = extra.definition as StrategyDefinition | null;
  const phaseRule = def && order.phase !== 'flatten' ? (def[order.phase] ?? null) : null;
  return {
    ...order,
    versionId: extra.versionId,
    versionNo: extra.versionNo,
    attempt: extra.attempt,
    idempotencyKey: extra.idempotencyKey,
    brokerOrderId: extra.brokerOrderId,
    rawStatus: extra.rawStatus,
    eligibleAt: extra.eligibleAt.toISOString(),
    referencePrice: extra.referencePrice,
    referenceDetail: (extra.referenceDetail as ReferenceDetail | null) ?? null,
    extendedHours: extra.extendedHours,
    fees: extra.fees,
    risk: extra.risk,
    sourceRule: {
      plannedOrder: legOf(def, order.phase, extra.plannedOrderId) ?? null,
      condition: phaseRule?.condition ?? null,
      trigger: phaseRule?.trigger ?? null,
    },
    triggerEvent: trigger
      ? {
          id: trigger.id,
          result: trigger.result,
          qualified: trigger.qualified,
          dataTime: trigger.dataTime.toISOString(),
          evaluatedAt: trigger.evaluatedAt.toISOString(),
          values: trigger.values,
          ...(await triggerExplainOf(tx, order, trigger, phaseRule?.condition ?? null)),
        }
      : null,
    fills: fillRows.map((f) => ({
      id: f.id,
      quantity: f.quantity,
      price: f.price,
      fee: f.fee,
      filledAt: f.filledAt.toISOString(),
    })),
    decision,
    timeline: events.map((e) => {
      const { kind, ...detail } = (e.payload ?? {}) as { kind?: string } & Record<string, unknown>;
      return {
        seq: e.seq,
        source: e.source,
        fromState: e.fromState,
        toState: e.toState,
        kind: kind ?? 'update',
        detail,
        providerAt: iso(e.providerAt),
        receivedAt: e.receivedAt.toISOString(),
      };
    }),
  };
}

/** A person's cancel (§14.3): recorded as theirs, sent by the runtime's next pass. */
export async function cancelOrderByUser(
  tx: Transaction,
  userId: string,
  intentId: string,
): Promise<OrderDetail> {
  const [row] = await tx
    .select({ state: brokerOrders.state })
    .from(brokerOrders)
    .where(eq(brokerOrders.intentId, intentId));
  if (!row) throw new OrderError('not_found', 'Order not found');
  if (!(WORKING_STATES as readonly string[]).includes(row.state)) {
    throw new OrderError(
      'invalid_state',
      'This order is no longer working, so it cannot be canceled',
    );
  }
  await requestCancel(tx, intentId, 'user', 'Canceled by you');
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'order.cancel_requested',
    resourceType: 'order_intent',
    resourceId: intentId,
    context: { fromState: row.state },
  });
  return getOrderDetail(tx, intentId);
}

/** Requests a cancel for every working order of one runtime, or of all of them. */
export async function cancelWorkingOrders(
  tx: Transaction,
  userId: string,
  options: { runtimeId?: string; reason: string },
): Promise<number> {
  const where: SQL[] = [inArray(brokerOrders.state, [...WORKING_STATES])];
  if (options.runtimeId) where.push(eq(orderIntents.runtimeId, options.runtimeId));
  const rows = await tx
    .select({ id: orderIntents.id })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(and(...where));
  for (const r of rows) await requestCancel(tx, r.id, 'user', options.reason);
  if (rows.length > 0) {
    await recordAudit(tx, {
      userId,
      actorType: 'user',
      action: 'order.cancel_all_requested',
      resourceType: options.runtimeId ? 'strategy_runtime' : 'execution_control',
      resourceId: options.runtimeId ?? userId,
      context: { orders: rows.length },
    });
  }
  return rows.length;
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

export interface PositionRow {
  runtimeId: string;
  /** The version the run trades and its type (N413), so lists can scope positions as they scope orders. */
  versionId: string;
  category: StrategyCategory;
  runtimeStatus: 'running' | 'paused' | 'stopped';
  strategyId: string;
  strategyName: string;
  /** The strategy's own S number (ADR 0066); null if it has none or was deleted. */
  strategyNumber: string | null;
  instrumentId: string;
  symbol: string;
  accountId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  /** Positive long, negative short. */
  quantity: string;
  averageCost: string | null;
  lastFillPrice: string;
  lastFillAt: string;
  /**
   * N513: the latest price the valuation marked it at (the last price once the
   * market is shut), when it has one, and when that price is from.
   */
  lastPrice: string | null;
  lastPriceAt: string | null;
  lastPriceStale: boolean;
  /** Shares a contract: 100 for a standard option, 1 for stocks and ETFs. */
  multiplier: string;
  /** Quantity × last price × multiplier, signed like the quantity; null without a price. */
  marketValue: string | null;
  /** Market value less what was paid (N515): positive is a gain; null without a price. */
  unrealized: string | null;
  /** That gain or loss as a % of what was paid; null without a price. */
  unrealizedPct: string | null;
  /** A manual close order for it is still working. */
  closing: boolean;
  /**
   * N827: the latest close you asked for on this position (from Stop or
   * Close), with how it ended, why and when; null if none was asked for.
   */
  lastClose: CloseAttempt | null;
}

interface Holding {
  qty: Decimal;
  cost: Decimal;
  lastPrice: Decimal;
  lastAt: Date;
  accountId: string;
}

/** Applies one fill to a running average-cost position. */
function applyFill(h: Holding, signed: Decimal, price: Decimal) {
  const next = h.qty.plus(signed);
  if (h.qty.isZero() || h.qty.isNegative() === signed.isNegative()) {
    h.cost = h.cost.plus(signed.abs().times(price));
  } else if (next.isZero() || next.isNegative() !== h.qty.isNegative()) {
    h.cost = next.abs().times(price);
  } else {
    h.cost = h.cost.times(next.abs()).dividedBy(h.qty.abs());
  }
  h.qty = next;
}

async function holdings(tx: Transaction, where: SQL[]) {
  const rows = await tx
    .select({
      runtimeId: orderIntents.runtimeId,
      cycleId: orderIntents.cycleId,
      instrumentId: orderIntents.instrumentId,
      accountId: orderIntents.accountId,
      direction: orderIntents.direction,
      quantity: fills.quantity,
      price: fills.price,
      filledAt: fills.filledAt,
    })
    .from(fills)
    .innerJoin(orderIntents, eq(orderIntents.id, fills.intentId))
    .where(and(...where))
    .orderBy(asc(fills.filledAt), asc(fills.receivedAt), asc(fills.id));
  const byKey = new Map<
    string,
    Holding & { runtimeId: string; cycleId: string; instrumentId: string }
  >();
  for (const r of rows) {
    const key = `${r.cycleId}:${r.instrumentId}`;
    let h = byKey.get(key);
    if (!h) {
      h = {
        runtimeId: r.runtimeId,
        cycleId: r.cycleId,
        instrumentId: r.instrumentId,
        accountId: r.accountId,
        qty: new Decimal(0),
        cost: new Decimal(0),
        lastPrice: new Decimal(r.price),
        lastAt: r.filledAt,
      };
      byKey.set(key, h);
    }
    const q = new Decimal(r.quantity);
    applyFill(h, r.direction === 'buy' ? q : q.negated(), new Decimal(r.price));
    h.lastPrice = new Decimal(r.price);
    h.lastAt = r.filledAt;
  }
  return [...byKey.values()].filter((h) => !h.qty.isZero());
}

/** Net holdings per instrument on one account, across every run, from the app's fills. */
export async function accountPositions(
  tx: Transaction,
  accountId: string,
): Promise<Map<string, Decimal>> {
  const held = await holdings(tx, [eq(orderIntents.accountId, accountId)]);
  const out = new Map<string, Decimal>();
  for (const h of held)
    out.set(h.instrumentId, (out.get(h.instrumentId) ?? new Decimal(0)).plus(h.qty));
  for (const [id, q] of out) if (q.isZero()) out.delete(id);
  return out;
}

/**
 * N827: how a close you asked for went: the order's state, its stored reason
 * (the broker's or the app's words) and the time of its outcome (or of the
 * request while it is still waiting).
 */
export interface CloseAttempt {
  intentId: string;
  state: OrderState;
  reason: string | null;
  requestedAt: string;
  /** When it ended (failed, rejected, canceled, expired, filled); null while still working. */
  endedAt: string | null;
  /** Waiting, unsent, for the market to open (options close outside market hours). */
  heldForOpen: boolean;
}

/** N827: the latest close you asked for per `runtimeId:instrumentId`, with its outcome. */
export async function lastCloseAttempts(
  tx: Transaction,
  runtimeIds: readonly string[],
): Promise<Map<string, CloseAttempt>> {
  const out = new Map<string, CloseAttempt>();
  if (runtimeIds.length === 0) return out;
  const rows = await tx
    .select({
      intentId: orderIntents.id,
      runtimeId: orderIntents.runtimeId,
      instrumentId: orderIntents.instrumentId,
      state: brokerOrders.state,
      reason: brokerOrders.reason,
      createdAt: orderIntents.createdAt,
      terminalAt: brokerOrders.terminalAt,
      filledAt: brokerOrders.filledAt,
      heldForOpen: sql<boolean>`exists (select 1 from ${orderEvents} e where e.intent_id = ${orderIntents.id} and e.payload ->> 'kind' = 'held_for_open')`,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(
      and(
        inArray(orderIntents.runtimeId, [...runtimeIds]),
        eq(orderIntents.phase, 'flatten'),
        eq(orderIntents.source, 'user'),
      ),
    )
    .orderBy(asc(orderIntents.createdAt));
  for (const r of rows) {
    const ended = r.terminalAt ?? r.filledAt;
    out.set(`${r.runtimeId}:${r.instrumentId}`, {
      intentId: r.intentId,
      state: r.state,
      reason: r.reason,
      requestedAt: r.createdAt.toISOString(),
      endedAt: ended ? ended.toISOString() : null,
      heldForOpen: !!r.heldForOpen && r.state === 'ready',
    });
  }
  return out;
}

async function workingCloses(tx: Transaction, runtimeIds: string[]) {
  if (runtimeIds.length === 0) return new Set<string>();
  const rows = await tx
    .select({ runtimeId: orderIntents.runtimeId, instrumentId: orderIntents.instrumentId })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(
      and(
        inArray(orderIntents.runtimeId, runtimeIds),
        eq(orderIntents.phase, 'flatten'),
        eq(orderIntents.source, 'user'),
        inArray(brokerOrders.state, [...WORKING_STATES]),
      ),
    );
  return new Set(rows.map((r) => `${r.runtimeId}:${r.instrumentId}`));
}

/** Open positions per strategy runtime and instrument, from the app's own fills (§14.3). */
export async function listPositions(
  tx: Transaction,
  options: { runtimeId?: string } = {},
): Promise<PositionRow[]> {
  const held = await holdings(
    tx,
    options.runtimeId ? [eq(orderIntents.runtimeId, options.runtimeId)] : [],
  );
  // Several cycles of one runtime can each hold part of a position.
  const merged = new Map<string, Holding & { runtimeId: string; instrumentId: string }>();
  for (const h of held) {
    const key = `${h.runtimeId}:${h.instrumentId}`;
    const m = merged.get(key);
    if (!m) {
      merged.set(key, { ...h });
      continue;
    }
    m.qty = m.qty.plus(h.qty);
    m.cost = m.cost.plus(h.cost);
    if (h.lastAt > m.lastAt) {
      m.lastAt = h.lastAt;
      m.lastPrice = h.lastPrice;
    }
  }
  const positions = [...merged.values()].filter((h) => !h.qty.isZero());
  const runtimeIds = [...new Set(positions.map((p) => p.runtimeId))];
  if (runtimeIds.length === 0) return [];
  const runtimes = await tx
    .select({
      id: strategyRuntimes.id,
      status: strategyRuntimes.status,
      strategyId: strategyRuntimes.strategyId,
      strategyName: strategies.name,
      strategyNumber: strategies.labNumber,
      versionId: strategyRuntimes.versionId,
      category: strategyVersions.category,
    })
    .from(strategyRuntimes)
    .leftJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .leftJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .where(inArray(strategyRuntimes.id, runtimeIds));
  const byRuntime = new Map(runtimes.map((r) => [r.id, r]));
  const instrumentIds = [...new Set(positions.map((p) => p.instrumentId))];
  const instrumentRows = await tx
    .select({ id: instruments.id, symbol: instruments.symbol, multiplier: instruments.multiplier })
    .from(instruments)
    .where(inArray(instruments.id, instrumentIds));
  const symbols = new Map(instrumentRows.map((i) => [i.id, i.symbol]));
  const multipliers = new Map(instrumentRows.map((i) => [i.id, i.multiplier]));
  const marks = await latestMarks(tx, instrumentIds);
  const accountIds = [...new Set(positions.map((p) => p.accountId))];
  const accounts = new Map(
    (
      await tx
        .select({
          id: tradingAccounts.id,
          name: tradingAccounts.nickname,
          mode: tradingAccounts.mode,
          brokerPositions: tradingAccounts.brokerPositions,
          brokerPositionsAt: tradingAccounts.brokerPositionsAt,
        })
        .from(tradingAccounts)
        .where(inArray(tradingAccounts.id, accountIds))
    ).map((a) => [a.id, a]),
  );
  const closing = await workingCloses(tx, runtimeIds);
  const closes = await lastCloseAttempts(tx, runtimeIds);
  return positions
    .map((p) => {
      const runtime = byRuntime.get(p.runtimeId);
      const mark = priceOf(marks.get(p.instrumentId), accounts.get(p.accountId), p.instrumentId);
      const multiplier = multipliers.get(p.instrumentId) ?? '1';
      return {
        runtimeId: p.runtimeId,
        versionId: runtime?.versionId ?? '',
        category: (runtime?.category ?? 'stock_etf') as StrategyCategory,
        runtimeStatus: runtime?.status ?? 'stopped',
        strategyId: runtime?.strategyId ?? '',
        strategyName: runtime?.strategyName ?? 'Deleted strategy',
        strategyNumber: runtime?.strategyNumber ?? null,
        instrumentId: p.instrumentId,
        symbol: symbols.get(p.instrumentId) ?? '?',
        accountId: p.accountId,
        accountName: accounts.get(p.accountId)?.name ?? 'Unknown account',
        accountMode: accounts.get(p.accountId)?.mode ?? 'paper',
        quantity: p.qty.toString(),
        averageCost: p.cost.dividedBy(p.qty.abs()).toDecimalPlaces(4).toString(),
        lastFillPrice: p.lastPrice.toString(),
        lastFillAt: p.lastAt.toISOString(),
        lastPrice: mark ? mark.price.toString() : null,
        lastPriceAt: mark ? mark.at.toISOString() : null,
        lastPriceStale: mark?.stale ?? false,
        multiplier,
        marketValue: mark
          ? mark.price.times(p.qty).times(multiplier).toDecimalPlaces(2).toFixed(2)
          : null,
        ...unrealizedOf(
          mark ? mark.price.times(p.qty).times(multiplier) : undefined,
          p.cost.times(multiplier).times(p.qty.isNegative() ? -1 : 1),
        ),
        closing: closing.has(`${p.runtimeId}:${p.instrumentId}`),
        lastClose: closes.get(`${p.runtimeId}:${p.instrumentId}`) ?? null,
      };
    })
    .sort(
      (a, b) => a.strategyName.localeCompare(b.strategyName) || a.symbol.localeCompare(b.symbol),
    );
}

/**
 * Gain or loss on what is held (N515): value less cost, both signed like the
 * quantity, and as a % of what was paid. Null without a value.
 */
export function unrealizedOf(
  value: Decimal | undefined,
  cost: Decimal | undefined,
): { unrealized: string | null; unrealizedPct: string | null } {
  if (!value || !cost) return { unrealized: null, unrealizedPct: null };
  const pnl = value.minus(cost);
  return {
    unrealized: pnl.toDecimalPlaces(2).toFixed(2),
    unrealizedPct: cost.isZero()
      ? null
      : pnl.div(cost.abs()).times(100).toDecimalPlaces(2).toFixed(2),
  };
}

/**
 * Market orders that close what a stopped strategy still holds (§8.1, §14.3).
 * They are the person's orders, not the strategy's: `source: 'user'`, and the
 * runtime submits them on its next pass, like any other ready order.
 */
export async function closePositions(
  tx: Transaction,
  userId: string,
  input: { runtimeId: string; instrumentId?: string | undefined },
): Promise<{ orders: number }> {
  const [runtime] = await tx
    .select({
      id: strategyRuntimes.id,
      status: strategyRuntimes.status,
      strategyId: strategyRuntimes.strategyId,
      versionId: strategyRuntimes.versionId,
    })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.id, input.runtimeId))
    .for('update');
  if (!runtime) throw new OrderError('not_found', 'Strategy run not found');
  if (runtime.status !== 'stopped') {
    throw new OrderError(
      'invalid_state',
      'Stop the strategy first; while it runs, its Exit rules manage its positions',
    );
  }
  const where: SQL[] = [eq(orderIntents.runtimeId, runtime.id)];
  if (input.instrumentId) where.push(eq(orderIntents.instrumentId, input.instrumentId));
  const held = await holdings(tx, where);
  if (held.length === 0)
    throw new OrderError('invalid_state', 'There is no open position to close');
  const busy = await workingCloses(tx, [runtime.id]);
  if (held.some((h) => busy.has(`${runtime.id}:${h.instrumentId}`))) {
    throw new OrderError('invalid_state', 'A close order for this position is still working');
  }

  const symbols = new Map(
    (
      await tx
        .select({ id: instruments.id, symbol: instruments.symbol })
        .from(instruments)
        .where(inArray(instruments.id, [...new Set(held.map((h) => h.instrumentId))]))
    ).map((i) => [i.id, i.symbol]),
  );
  let placed = 0;
  for (const h of held) {
    const legId = `close-${h.instrumentId}`;
    const [{ n }] = (await tx
      .select({ n: count() })
      .from(orderIntents)
      .where(
        and(
          eq(orderIntents.cycleId, h.cycleId),
          eq(orderIntents.plannedOrderId, legId),
          eq(orderIntents.source, 'user'),
        ),
      )) as [{ n: number }];
    const attempt = n + 1;
    const long = h.qty.isPositive();
    const quantity = h.qty.abs();
    const risk = checkPreTradeRisk({
      risk: {},
      closing: true,
      quantity,
      referencePrice: h.lastPrice,
      activeOrders: 0,
      grossExposure: new Decimal(0),
      equity: new Decimal(0),
      dailyLossHit: false,
      drawdownHit: false,
      openPositions: 0,
      instrumentHeld: true,
    });
    const recorded = await recordOrderIntent(tx, userId, {
      runtimeId: runtime.id,
      strategyId: runtime.strategyId,
      versionId: runtime.versionId,
      cycleId: h.cycleId,
      phase: 'flatten' as PhaseName,
      plannedOrderId: legId,
      attempt,
      legLabel: `Close ${symbols.get(h.instrumentId) ?? 'position'}`,
      triggerEventId: undefined,
      scheduledActionId: undefined,
      eligibleAt: new Date().toISOString(),
      accountId: h.accountId,
      instrumentId: h.instrumentId,
      side: long ? 'sell' : 'buy_to_cover',
      direction: long ? 'sell' : 'buy',
      quantity: quantity.toString(),
      orderType: 'market',
      limitPrice: undefined,
      stopPrice: undefined,
      timeInForce: 'day',
      extendedHours: false,
      referencePrice: h.lastPrice.toString(),
      risk,
      idempotencyKey: idempotencyKey({
        runtimeId: runtime.id,
        cycleId: h.cycleId,
        phase: 'flatten',
        legId,
        attempt,
      }),
      source: 'user',
    });
    if (recorded.created) placed += 1;
  }
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'order.manual_close_requested',
    resourceType: 'strategy_runtime',
    resourceId: runtime.id,
    context: { orders: placed, instrumentId: input.instrumentId ?? null },
  });
  return { orders: placed };
}

// ---------------------------------------------------------------------------
// Execution status: kill switch and runtimes, for the Orders header and banner
// ---------------------------------------------------------------------------

export interface RuntimeSummary {
  id: string;
  strategyId: string;
  strategyName: string;
  /** The strategy's own S number (ADR 0066); null if it has none or was deleted. */
  strategyNumber: string | null;
  /** The type of the version the run trades (N413). */
  category: StrategyCategory;
  status: 'running' | 'paused' | 'stopped';
  pauseReason: string | null;
  /** Started but still waiting on Confirm Start (N462): it has placed no orders. */
  awaitingConfirmation: boolean;
  /** The account the run trades on (N308), with its label and PAPER or LIVE. */
  accountId: string | null;
  accountName: string;
  accountMode: 'paper' | 'live';
  /** The fallback feed its account prices from now (ADR 0108); null on its primary or routes. */
  fallbackFeed: string | null;
  startedAt: string;
  stoppedAt: string | null;
  workingOrders: number;
  /**
   * A state machine (ADR 0124): measured by its stays, so its cycle counts and
   * win rate read "See States" (cycle-records brief v0.2 §3.5).
   */
  machine: boolean;
  /** This run's cycles by outcome (N280), from the ledger (brief v0.2 §3.5). */
  cycles: CycleCounts;
  /** Cycles that completed (Exit closed them) in today's session (N326). */
  completedToday: number;
  /** Cycles rejected (ended with nothing filled) in today's session (N329). */
  rejectedToday: number;
  /** Today's return (N327): realized plus unrealized over today's session. */
  today: RuntimeToday;
  /** Realized profit or loss of this run's completed cycles, in dollars (N304). */
  realizedPnl: string;
  /** Completed cycles that closed with a gain (N304). */
  wins: number;
  /** When this run's latest cycle's Entry fired; null before its first (N304). */
  lastEntryAt: string | null;
  /**
   * The strategy's record over every run it has had, stopped ones included
   * (N677): what Completed, Rejected, Realized P/L and Win rate show, as its
   * execution page's Results card counts them.
   */
  allRuns: StrategyRunTotals;
  /** Its state in plain words, such as "Holding" or "In Cash" (mobile cockpit §2.3). */
  stateLabel: string;
  /** When that state began (ISO time or session date); null when unknown. */
  stateSince: string | null;
  /** Its book's equity: cash plus holdings, as the account cards count it (mobile cockpit §3). */
  equity: string;
  /**
   * The run's money now (N543), as Performance's Contribution by strategy has it
   * (N519, `runFigures`): starting capital, holdings value, cash and the % gain.
   */
  startingCapital: string;
  holdingsValue: string;
  cash: string;
  gainPct: string | null;
}

/** A strategy's cycles over all its runs (N677), from the ledger. */
export interface StrategyRunTotals {
  /** Runs counted: every run the strategy has had. */
  runs: number;
  completed: number;
  rejected: number;
  wins: number;
  /** Realized net P/L of the completed cycles, in dollars. */
  realizedPnl: string;
}

/**
 * A run's cycles by outcome (N280), read from the ledger (brief v0.2 §3.5):
 * completed = every lot the cycle opened has closed; active = Entry
 * filled and the position is still open or exiting; rejected = ended with nothing filled
 * (a refused, rejected, canceled or expired Entry); entering = Entry orders still working.
 */
export interface CycleCounts {
  completed: number;
  active: number;
  rejected: number;
  entering: number;
}

export interface ExecutionStatus {
  /** The NYSE session "today" means (N326): the one under way, or the last before the open. */
  todaySession: string;
  halted: { at: string; reason: string | null } | null;
  runtimes: RuntimeSummary[];
  /** Open incidents (§8.5): reconciliation mismatches, rejects, data and broker problems. */
  incidents: IncidentRow[];
  /** Price incidents that closed themselves lately, with how long they lasted (N328). */
  recentlyClosed: ClosedIncidentRow[];
}

/** The kill switch, and every runtime that is active or still has working orders. */
export async function getExecutionStatus(
  tx: Transaction,
  today: string = valuationSession(new Date()).date,
): Promise<ExecutionStatus> {
  const [control] = await tx.select().from(executionControls);
  const [runtimes, incidents, recentlyClosed] = await Promise.all([
    runtimeSummaries(tx, today, {
      where: (working) => sql`${strategyRuntimes.status} <> 'stopped' or ${working} > 0`,
      orderBy: [desc(strategyRuntimes.startedAt)],
    }),
    listOpenIncidents(tx),
    listRecentlyClosedFeedIncidents(tx),
  ]);
  return {
    todaySession: today,
    incidents,
    recentlyClosed,
    halted: control?.haltedAt
      ? { at: control.haltedAt.toISOString(), reason: control.reason }
      : null,
    runtimes,
  };
}

/** What narrows the Stopped list (cycle-records brief v0.2 §3.6): the filter bar's run filters. */
export interface StoppedRunFilters {
  accountId?: string | undefined;
  strategyId?: string | undefined;
  runtimeId?: string | undefined;
  type?: StrategyCategory | undefined;
  limit: number;
  offset: number;
}

export interface StoppedRuns {
  todaySession: string;
  /** Every stopped run the filters match, before the page. */
  total: number;
  /** Newest stop first. */
  runtimes: RuntimeSummary[];
}

/**
 * Stopped runs, newest stop first, a page at a time (brief v0.2 §3.6, D5).
 * The execution status leaves them out unless they still have working orders,
 * so the Stopped filter reads them here, server-side, with the bar's filters.
 */
export async function listStoppedRuns(
  tx: Transaction,
  f: StoppedRunFilters,
  today: string = valuationSession(new Date()).date,
): Promise<StoppedRuns> {
  const where: SQL[] = [eq(strategyRuntimes.status, 'stopped')];
  if (f.runtimeId) where.push(eq(strategyRuntimes.id, f.runtimeId));
  else if (f.strategyId) where.push(eq(strategyRuntimes.strategyId, f.strategyId));
  if (f.accountId) where.push(eq(strategyRuntimes.accountId, f.accountId));
  if (f.type) where.push(eq(strategyVersions.category, f.type));
  const [{ n }] = (await tx
    .select({ n: count() })
    .from(strategyRuntimes)
    .leftJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .where(and(...where))) as [{ n: number }];
  const runtimes =
    Number(n) === 0
      ? []
      : await runtimeSummaries(tx, today, {
          where: () => and(...where) as SQL,
          orderBy: [
            sql`${strategyRuntimes.stoppedAt} desc nulls last`,
            desc(strategyRuntimes.startedAt),
          ],
          limit: f.limit,
          offset: f.offset,
        });
  return { todaySession: today, total: Number(n), runtimes };
}

/**
 * Each run's "Rejected today" figure, as Strategies in execution counts it,
 * for the strategy page (N649: refused attempts are not orders).
 */
export async function runRejectedToday(
  tx: Transaction,
  runtimeIds: readonly string[],
  today: string = valuationSession(new Date()).date,
): Promise<Map<string, number>> {
  if (runtimeIds.length === 0) return new Map();
  const figures = runCycleFigures(await cycleOutcomes(tx, [...runtimeIds]), today);
  return new Map(runtimeIds.map((id) => [id, figures.get(id)?.rejectedToday ?? 0]));
}

/** Each matching run as Strategies in execution shows it. */
async function runtimeSummaries(
  tx: Transaction,
  today: string,
  scope: {
    /** The rows to list; `working` is the run's working-order count. */
    where: (working: SQL) => SQL;
    orderBy: SQL[];
    limit?: number | undefined;
    offset?: number | undefined;
  },
): Promise<RuntimeSummary[]> {
  const working = tx
    .select({ runtimeId: orderIntents.runtimeId, n: count().as('n') })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(inArray(brokerOrders.state, [...WORKING_STATES]))
    .groupBy(orderIntents.runtimeId)
    .as('working');
  const rows = await tx
    .select({
      id: strategyRuntimes.id,
      strategyId: strategyRuntimes.strategyId,
      strategyName: strategies.name,
      strategyNumber: strategies.labNumber,
      category: strategyVersions.category,
      status: strategyRuntimes.status,
      pauseReason: strategyRuntimes.pauseReason,
      form: sql<string | null>`${strategyVersions.definition} ->> 'form'`,
      confirmedAt: sql<string | null>`${strategyRuntimes.state} -> 'machine' ->> 'confirmedAt'`,
      definition: strategyVersions.definition,
      runState: strategyRuntimes.state,
      startingCapital: strategyRuntimes.startingCapital,
      accountId: strategyRuntimes.accountId,
      accountName: tradingAccounts.nickname,
      accountMode: tradingAccounts.mode,
      startedAt: strategyRuntimes.startedAt,
      stoppedAt: strategyRuntimes.stoppedAt,
      workingOrders: working.n,
    })
    .from(strategyRuntimes)
    .leftJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .leftJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .leftJoin(tradingAccounts, eq(tradingAccounts.id, strategyRuntimes.accountId))
    .leftJoin(working, eq(working.runtimeId, strategyRuntimes.id))
    .where(scope.where(sql`${working.n}`))
    .orderBy(...scope.orderBy)
    .limit(scope.limit ?? 10_000)
    .offset(scope.offset ?? 0);
  const chains = await accountFeedChains(tx);
  // Counts, Realized P/L and wins read the ledger (cycle-records brief v0.2 §3.4, §3.5),
  // over every run of the listed strategies: the track-record columns count them all (N677).
  const strategyIds = [...new Set(rows.flatMap((r) => (r.strategyId ? [r.strategyId] : [])))];
  const allRunRows =
    strategyIds.length === 0
      ? []
      : await tx
          .select({ id: strategyRuntimes.id, strategyId: strategyRuntimes.strategyId })
          .from(strategyRuntimes)
          .where(inArray(strategyRuntimes.strategyId, strategyIds));
  const runIds = [...new Set([...rows.map((r) => r.id), ...allRunRows.map((r) => r.id)])];
  const figures = runCycleFigures(await cycleOutcomes(tx, runIds), today);
  const totals = strategyTotals(allRunRows, figures);
  const todays = await runtimeTodayFigures(
    tx,
    rows.map((r) => r.id),
    today,
  );
  const ids = rows.map((r) => r.id);
  const [equities, latest] = await Promise.all([
    runBookEquities(
      tx,
      rows.map((r) => ({ id: r.id, startingCapital: r.startingCapital })),
    ),
    ids.length === 0
      ? Promise.resolve([])
      : tx
          .selectDistinctOn([strategyCycles.runtimeId], {
            runtimeId: strategyCycles.runtimeId,
            status: strategyCycles.status,
            entryTriggeredAt: strategyCycles.entryTriggeredAt,
            positionOpenedAt: strategyCycles.positionOpenedAt,
            closedAt: strategyCycles.closedAt,
          })
          .from(strategyCycles)
          .where(inArray(strategyCycles.runtimeId, ids))
          .orderBy(strategyCycles.runtimeId, desc(strategyCycles.entryTriggeredAt)),
  ]);
  const latestCycle = new Map(latest.map((c) => [c.runtimeId, c]));
  return rows.map((r): RuntimeSummary => {
    const awaitingConfirmation = runAwaitsConfirmation({
      form: r.form,
      status: r.status,
      confirmedAt: r.confirmedAt,
    });
    const cycle = latestCycle.get(r.id);
    const fig = figures.get(r.id);
    const runState = (r.runState ?? {}) as Pick<RuntimeState, 'machine' | 'process'>;
    const line = runStateLine({
      status: r.status,
      awaitingConfirmation,
      startedAt: r.startedAt.toISOString(),
      stoppedAt: iso(r.stoppedAt),
      definition: (r.definition as StrategyDefinition | null) ?? null,
      machine: runState.machine,
      process: runState.process,
      latestCycle: cycle
        ? {
            status: cycle.status,
            entryTriggeredAt: cycle.entryTriggeredAt.toISOString(),
            positionOpenedAt: iso(cycle.positionOpenedAt),
            closedAt: iso(cycle.closedAt),
          }
        : null,
    });
    return {
      id: r.id,
      strategyId: r.strategyId,
      strategyName: r.strategyName ?? 'Deleted strategy',
      strategyNumber: r.strategyNumber ?? null,
      category: (r.category === 'options' ? 'options' : 'stock_etf') as StrategyCategory,
      status: r.status,
      pauseReason: r.pauseReason,
      awaitingConfirmation,
      accountId: r.accountId,
      accountName: r.accountName ?? 'Unknown account',
      accountMode: r.accountMode ?? 'paper',
      fallbackFeed: r.accountId ? (fallbackInUse(chains.get(r.accountId))?.name ?? null) : null,
      startedAt: r.startedAt.toISOString(),
      stoppedAt: iso(r.stoppedAt),
      workingOrders: Number(r.workingOrders ?? 0),
      machine: r.form === MACHINE_FORM,
      cycles: {
        completed: fig?.completed ?? 0,
        active: fig?.active ?? 0,
        rejected: fig?.rejected ?? 0,
        entering: fig?.entering ?? 0,
      },
      completedToday: fig?.completedToday ?? 0,
      rejectedToday: fig?.rejectedToday ?? 0,
      today: todays.get(r.id) ?? NO_TODAY,
      realizedPnl: (fig?.realized ?? new Decimal(0)).toFixed(2),
      wins: fig?.wins ?? 0,
      lastEntryAt: fig?.lastEntryAt?.toISOString() ?? null,
      allRuns: (r.strategyId ? totals.get(r.strategyId) : undefined) ?? {
        runs: 1,
        completed: fig?.completed ?? 0,
        rejected: fig?.rejected ?? 0,
        wins: fig?.wins ?? 0,
        realizedPnl: (fig?.realized ?? new Decimal(0)).toFixed(2),
      },
      stateLabel: line.label,
      stateSince: line.since,
      equity: (equities.get(r.id)?.equity ?? new Decimal(r.startingCapital)).toFixed(2),
      ...moneyOf(runFigures({ id: r.id, startingCapital: r.startingCapital }, equities)),
    };
  });
}

/** Each strategy's totals over all its runs (N677), summed from the runs' ledger figures. */
export function strategyTotals(
  runs: readonly { id: string; strategyId: string }[],
  figures: ReadonlyMap<string, RunCycleFigures>,
): Map<string, StrategyRunTotals> {
  const sums = new Map<
    string,
    { runs: number; completed: number; rejected: number; wins: number; realized: Decimal }
  >();
  for (const run of runs) {
    const t = sums.get(run.strategyId) ?? {
      runs: 0,
      completed: 0,
      rejected: 0,
      wins: 0,
      realized: new Decimal(0),
    };
    const f = figures.get(run.id);
    t.runs += 1;
    t.completed += f?.completed ?? 0;
    t.rejected += f?.rejected ?? 0;
    t.wins += f?.wins ?? 0;
    if (f?.realized) t.realized = t.realized.plus(f.realized);
    sums.set(run.strategyId, t);
  }
  return new Map(
    [...sums].map(([id, t]) => [
      id,
      {
        runs: t.runs,
        completed: t.completed,
        rejected: t.rejected,
        wins: t.wins,
        realizedPnl: t.realized.toFixed(2),
      },
    ]),
  );
}

/** The run figures as Strategies in execution names them (N543). */
function moneyOf(f: ReturnType<typeof runFigures>) {
  return {
    startingCapital: f?.initialEquity ?? '0.00',
    holdingsValue: f?.holdingsValue ?? '0.00',
    cash: f?.cash ?? '0.00',
    gainPct: f?.changePct ?? null,
  };
}

/**
 * What a figure on Strategies in execution counts (N305): the run's working orders, or its cycles
 * by outcome. `completed` also stands behind Realized P/L and Win rate.
 */
export const RUN_DETAIL_KINDS = [
  'working',
  'completed',
  'active',
  'rejected',
  'entering',
  'completed_today',
  'rejected_today',
  'today',
  'all_completed',
  'all_rejected',
] as const;
export type RunDetailKind = (typeof RUN_DETAIL_KINDS)[number];

const NO_TODAY: RuntimeToday = { pnl: '0.00', realized: '0.00', unrealized: '0.00', pct: null };

/** At most this many cycles, newest first, are listed in one detail view. */
export const RUN_DETAIL_CYCLE_LIMIT = 300;

export interface RunDetailCycle {
  id: string;
  seq: number;
  status: string;
  /** What it came to, from the ledger (brief v0.2 §3.5); null for a cycle that filled nothing. */
  outcome: CycleOutcome | null;
  entryTriggeredAt: string;
  positionOpenedAt: string | null;
  closedAt: string | null;
  /** Net P/L in dollars, after every fee (N541), once completed; null before (brief v0.2 §3.4). */
  realizedPnl: string | null;
  /** The fees in that net; null until completed. */
  fees: string | null;
  /** Net as a % of the cycle's capital, as Performance's Trades has it; null until completed. */
  returnPct: string | null;
  note: string | null;
  /** Whether the cycle's own fills still leave something held (shown for process runs). */
  holding: boolean;
}

export interface RunDetail {
  runtimeId: string;
  kind: RunDetailKind;
  /**
   * Whether the run is an options process (Wheel, PutWrite): it keeps one cycle
   * open for all its sales, so an open cycle means "the process is running",
   * not "an Entry filled".
   */
  process: boolean;
  /** Every cycle the figure counts, before the limit. */
  totalCycles: number;
  /** Newest first, at most RUN_DETAIL_CYCLE_LIMIT. */
  cycles: RunDetailCycle[];
  /** The orders of those cycles (for `working`, only the working ones), newest first. */
  orders: OrderRow[];
}

/**
 * The cycles and orders behind one figure of a run (N305): double-clicking a number on
 * Strategies in execution lists what it counts.
 */
export async function getRunDetail(
  tx: Transaction,
  runtimeId: string,
  kind: RunDetailKind,
  today: string = valuationSession(new Date()).date,
): Promise<RunDetail> {
  const [run] = await tx
    .select({
      id: strategyRuntimes.id,
      strategyId: strategyRuntimes.strategyId,
      definition: strategyVersions.definition,
    })
    .from(strategyRuntimes)
    .leftJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .where(eq(strategyRuntimes.id, runtimeId));
  if (!run) throw new OrderError('not_found', 'Strategy run not found');
  const def = run.definition as StrategyDefinition | null;
  const process = def ? isProcess(def) : false;

  // The all-runs kinds (N677) read every run of the strategy, stopped ones included.
  const allRuns = kind === 'all_completed' || kind === 'all_rejected';
  const runIds = allRuns
    ? (
        await tx
          .select({ id: strategyRuntimes.id })
          .from(strategyRuntimes)
          .where(eq(strategyRuntimes.strategyId, run.strategyId))
      ).map((r) => r.id)
    : [runtimeId];

  // What each cycle came to, from the ledger (cycle-records brief v0.2 §3.4, §3.5).
  const outcomes = await cycleOutcomes(tx, runIds);
  const outcomeById = new Map(outcomes.map((c) => [c.id, c]));
  const closedToday = (c: (typeof outcomes)[number]) =>
    c.closedAt !== null && nyDate(c.closedAt) === today;
  const counted = (c: (typeof outcomes)[number]): boolean => {
    switch (kind) {
      case 'completed_today':
        return c.outcome === 'completed' && closedToday(c);
      case 'rejected_today':
        return c.outcome === 'rejected' && closedToday(c);
      // Today's return: cycles completed today, and those still holding a position.
      case 'today':
        return (c.outcome === 'completed' && closedToday(c)) || c.outcome === 'active';
      case 'all_completed':
        return c.outcome === 'completed';
      case 'all_rejected':
        return c.outcome === 'rejected';
      default:
        return c.outcome === kind;
    }
  };
  let ids: string[];
  if (kind === 'working') {
    const working = await tx
      .selectDistinct({ id: orderIntents.cycleId })
      .from(orderIntents)
      .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
      .where(
        and(
          eq(orderIntents.runtimeId, runtimeId),
          inArray(brokerOrders.state, [...WORKING_STATES]),
        ),
      );
    const set = new Set(working.map((w) => w.id));
    ids = outcomes.filter((c) => set.has(c.id)).map((c) => c.id);
  } else ids = outcomes.filter(counted).map((c) => c.id);
  const totalCycles = ids.length;
  const shown = ids
    .map((id) => outcomeById.get(id) as (typeof outcomes)[number])
    // Newest first; across runs, by when Entry fired (each run numbers its own cycles).
    .sort((a, b) =>
      allRuns
        ? b.entryTriggeredAt.getTime() - a.entryTriggeredAt.getTime() || b.seq - a.seq
        : b.seq - a.seq,
    )
    .slice(0, RUN_DETAIL_CYCLE_LIMIT);
  const extra = new Map(
    shown.length === 0
      ? []
      : (
          await tx
            .select({
              id: strategyCycles.id,
              positionOpenedAt: strategyCycles.positionOpenedAt,
              note: strategyCycles.note,
            })
            .from(strategyCycles)
            .where(
              inArray(
                strategyCycles.id,
                shown.map((c) => c.id),
              ),
            )
        ).map((c) => [c.id, c]),
  );
  const held = new Set(
    shown.length === 0
      ? []
      : (
          await holdings(tx, [
            inArray(orderIntents.runtimeId, runIds),
            inArray(
              orderIntents.cycleId,
              shown.map((c) => c.id),
            ),
          ])
        ).map((h) => h.cycleId),
  );
  const cycles: RunDetailCycle[] = shown.map((c) => {
    const done = c.outcome === 'completed' ? c.result : undefined;
    return {
      id: c.id,
      seq: c.seq,
      status: c.status,
      outcome: c.outcome,
      entryTriggeredAt: c.entryTriggeredAt.toISOString(),
      positionOpenedAt: iso(extra.get(c.id)?.positionOpenedAt ?? c.result?.openedAt ?? null),
      closedAt: iso(c.closedAt),
      // Net of every fee Performance counts, once every lot has closed; blank before.
      realizedPnl: done ? done.net.toFixed(2) : null,
      fees: done ? done.fees.toFixed(2) : null,
      returnPct: done ? returnPctOf(done) : null,
      note: extra.get(c.id)?.note ?? null,
      holding: held.has(c.id),
    };
  });

  let orders: OrderRow[] = [];
  if (cycles.length > 0) {
    const where = [
      inArray(orderIntents.runtimeId, runIds),
      inArray(
        orderIntents.cycleId,
        cycles.map((c) => c.id),
      ),
    ];
    if (kind === 'working') where.push(inArray(brokerOrders.state, [...WORKING_STATES]));
    const found = await orderQuery(tx)
      .where(and(...where))
      .orderBy(desc(strategyCycles.seq), asc(orderIntents.createdAt), asc(orderIntents.id));
    orders = await withLastPrices(tx, found.map(toOrderRow));
  }
  return { runtimeId, kind, process, totalCycles, cycles, orders };
}

/** Engages or releases the kill switch (§8.1) and returns the new status. */
export async function setKillSwitchByUser(
  tx: Transaction,
  userId: string,
  engaged: boolean,
  reason?: string,
): Promise<ExecutionStatus> {
  await setKillSwitch(tx, userId, engaged, reason);
  return getExecutionStatus(tx);
}

/** What a Pause will cancel on a run (N671): its working orders and queued legs. */
export async function runWorkingOrderCount(tx: Transaction, runtimeId: string): Promise<number> {
  const [orders] = await tx
    .select({ n: count() })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(
      and(eq(orderIntents.runtimeId, runtimeId), inArray(brokerOrders.state, [...WORKING_STATES])),
    );
  const [queued] = await tx
    .select({ n: count() })
    .from(scheduledActions)
    .where(and(eq(scheduledActions.runtimeId, runtimeId), eq(scheduledActions.status, 'pending')));
  return (orders?.n ?? 0) + (queued?.n ?? 0);
}

async function runOf(tx: Transaction, runtimeId: string) {
  const [row] = await tx
    .select({
      status: strategyRuntimes.status,
      pausedBy: strategyRuntimes.pausedBy,
      pauseReason: strategyRuntimes.pauseReason,
      strategyId: strategyRuntimes.strategyId,
      accountName: tradingAccounts.nickname,
    })
    .from(strategyRuntimes)
    .leftJoin(tradingAccounts, eq(tradingAccounts.id, strategyRuntimes.accountId))
    .where(eq(strategyRuntimes.id, runtimeId));
  if (!row) throw new OrderError('not_found', 'Strategy run not found');
  return row;
}

/**
 * A person's Pause of one run (N671, ADR 0185): its working orders are
 * canceled, its queued legs dropped, and it makes no decision and places
 * nothing until a person unpauses it. Positions stay as they are. Paper and
 * live alike. The event lands in the strategy's status history with the actor.
 */
export async function pauseRuntimeByUser(
  tx: Transaction,
  userId: string,
  runtimeId: string,
  /** N672: the surface the person used, kept on the record with them. */
  via?: RunSurfaceDetail,
): Promise<{ canceledOrders: number }> {
  // Wait for a pass of this person's runs that is under way, so nothing it
  // places slips past the pause (the worker holds this lock for its pass).
  await lockPaperBroker(tx, userId);
  const run = await runOf(tx, runtimeId);
  if (run.status === 'stopped') throw new OrderError('invalid_state', 'This run has stopped');
  if (run.pausedBy) throw new OrderError('invalid_state', 'This run is already paused by you');
  const queued = await tx
    .select({ id: scheduledActions.id })
    .from(scheduledActions)
    .where(and(eq(scheduledActions.runtimeId, runtimeId), eq(scheduledActions.status, 'pending')));
  if (!(await pauseRuntimeByHand(tx, userId, runtimeId))) {
    throw new OrderError('invalid_state', 'This run is not running');
  }
  const canceled = await cancelWorkingOrders(tx, userId, {
    runtimeId,
    reason: 'Canceled when you paused the strategy',
  });
  const canceledOrders = canceled + queued.length;
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    // N672: Keep paused on a run the app paused is its own action.
    action: run.status === 'paused' ? 'strategy.run_kept_paused' : 'strategy.run_paused',
    resourceType: 'strategy',
    resourceId: run.strategyId,
    context: {
      runtimeId,
      accountName: run.accountName ?? null,
      canceledOrders,
      ...(run.status === 'paused' && run.pauseReason ? { reason: run.pauseReason } : {}),
      actor: await personActor(tx, userId, via),
    },
  });
  return { canceledOrders };
}

/**
 * Unpause (N671): the run goes on from its next decision moment with the same
 * book, cycles and state; moments that fell inside the pause are skipped.
 */
export async function unpauseRuntimeByUser(
  tx: Transaction,
  userId: string,
  runtimeId: string,
  /** The moment of the unpause; tests pass their own clock. */
  now?: Date,
  via?: RunSurfaceDetail,
): Promise<void> {
  const run = await runOf(tx, runtimeId);
  if (run.status !== 'paused' || !run.pausedBy) {
    throw new OrderError('invalid_state', 'This run is not paused by you');
  }
  await resumeRuntimeByUser(tx, userId, runtimeId, now, via);
}

/** Resumes one paused runtime; refused while the kill switch is engaged. */
export async function resumeRuntimeByUser(
  tx: Transaction,
  userId: string,
  runtimeId: string,
  now?: Date,
  /** N672: the surface the person used. */
  via?: RunSurfaceDetail,
): Promise<ExecutionStatus> {
  const row = await runOf(tx, runtimeId);
  if (row.status !== 'paused') throw new OrderError('invalid_state', 'This strategy is not paused');
  // A strategy paused by a plan change resumes only when the plan covers it (ADR 0024).
  // A run on a halted account waits for the halt to end (ADR 0107).
  const halt = await runtimeAccountHalt(tx, runtimeId);
  if (halt) throw new OrderError('invalid_state', haltText(halt.nickname, halt));
  if (!liveTradingEnabled() && (await runtimeMode(tx, runtimeId)) === 'live') {
    throw new OrderError('invalid_state', LIVE_OFF_TEXT);
  }
  await assertCanResume(tx, runtimeId);
  if (!(await resumeRuntime(tx, userId, runtimeId, { byPerson: true, ...(now ? { now } : {}) }))) {
    throw new OrderError('invalid_state', 'Release the kill switch before resuming a strategy');
  }
  const actor = await personActor(tx, userId, via);
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'runtime.resumed',
    resourceType: 'strategy_runtime',
    resourceId: runtimeId,
    context: { actor },
  });
  // N671: lifting a hand pause is an Unpause in the strategy's status history;
  // N672: a person's Resume of the app's pause is recorded there too.
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: row.pausedBy ? 'strategy.run_unpaused' : 'strategy.run_resumed',
    resourceType: 'strategy',
    resourceId: row.strategyId,
    context: {
      runtimeId,
      accountName: row.accountName ?? null,
      ...(!row.pausedBy && row.pauseReason ? { reason: row.pauseReason } : {}),
      actor,
    },
  });
  return getExecutionStatus(tx);
}

/** What an options order shows (ADR 0123), from its stored detail. */
export interface OrderOptionView {
  words: string;
  contract: string;
  quote?: { bid: string; ask: string; at: string; ageSec?: number | undefined } | undefined;
  /** N478, N509, N507: a nearby strike or a later expiry stood in; a credit set's net rule. */
  swap?: OptionOrderDetail['swap'];
  expiryStep?: OptionOrderDetail['expiryStep'];
  net?: OptionOrderDetail['net'];
  decided?: { words: string; at: string } | undefined;
  lifecycle?: string | undefined;
  /** Phase O2: the combo in words, its max loss and buying power, and how it closed. */
  combo?: OptionOrderDetail['combo'];
  /** Phase O2: the delta rule's Greeks and where they came from. */
  greeks?: OptionOrderDetail['greeks'];
  /** Phase O3: a covered call or cash-secured put, with its max loss and cash set aside. */
  sold?: OptionOrderDetail['sold'];
  /** Phase O3: the roll that placed it. */
  roll?: number | undefined;
}

function optionView(detail: unknown): OrderOptionView | null {
  const d = detail as Partial<OptionOrderDetail> | null | undefined;
  if (!d || typeof d.words !== 'string' || typeof d.contract !== 'string') return null;
  return {
    words: d.words,
    contract: d.contract,
    ...(d.quote ? { quote: d.quote } : {}),
    ...(d.swap ? { swap: d.swap } : {}),
    ...(d.expiryStep ? { expiryStep: d.expiryStep } : {}),
    ...(d.net ? { net: d.net } : {}),
    ...(d.decided ? { decided: { words: d.decided.words, at: d.decided.at } } : {}),
    ...(d.lifecycle ? { lifecycle: d.lifecycle } : {}),
    ...(d.combo ? { combo: d.combo } : {}),
    ...(d.greeks ? { greeks: d.greeks } : {}),
    ...(d.sold ? { sold: d.sold } : {}),
    ...(typeof d.roll === 'number' ? { roll: d.roll } : {}),
  };
}
