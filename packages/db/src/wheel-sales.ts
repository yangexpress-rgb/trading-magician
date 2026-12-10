import {
  assetTradesFromFills,
  contractInWords,
  isTerminalOrderState,
  formatClock,
  type DisplayPreferences,
  resolveCycleEnding,
  wheelAttribution,
  wheelCampaigns,
  wheelSalesFromFills,
  type AssetTrade,
  type CycleEnding,
  type WheelAttribution,
  type WheelCampaigns,
  type WheelFill,
  type WheelSaleRecord,
  type WheelSaleStatus,
} from '@tm/domain';
import { and, asc, eq, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import Decimal from 'decimal.js';
import type { Transaction } from './client';
import { fillFeeWithBrokerFees } from './broker-fees';
import { notify } from './notifications';
import {
  brokerOrders,
  fills,
  instruments,
  orderIntents,
  strategyRuntimes,
  strategyVersions,
  wheelSales,
} from './schema';

/** Lines read without a reader's zone (tests, the worker) say ET. */
const ET_PREFS: DisplayPreferences = { timeZone: 'America/New_York', locale: 'en-US' };

/**
 * A Wheel run's sales (N407, N408, ADR 0126): rebuilt from its fills on every
 * pass and kept in `wheel_sale`, so the strategy page lists them with the run's
 * attribution, and each assignment or call-away is told once.
 */

export type WheelConfirmation = 'none' | 'awaiting' | 'confirmed' | 'superseded';

export interface SyncWheelSalesInput {
  userId: string;
  runtimeId: string;
  cycleId: string;
  /** What the broker's record says of each assignment, by contract symbol (O275). */
  confirmations: ReadonlyMap<string, WheelConfirmation>;
  /** The strategy's page, for the notification's link. */
  link: string;
  /** "S00075 My wheel": the strategy as notifications name it. */
  strategyLabel: string;
  /** A process's leg sets (N424): the block each leg belongs to. */
  blockOf?: ((legId: string | null) => string | null) | undefined;
  /**
   * The unit a sale opened for (cycle-records brief v0.2 §4.4), while the
   * runtime still knows it; null when it can't say. Kept once set.
   */
  unitOf?: ((sale: WheelSaleRecord) => number | null) | undefined;
}

const RANK: Record<WheelConfirmation, number> = {
  none: 0,
  awaiting: 1,
  confirmed: 2,
  superseded: 2,
};

/** The run's fills, in the shape the domain rebuilds sales from. */
async function wheelFills(tx: Transaction, runtimeId: string) {
  const rows = await tx
    .select({
      intentId: fills.intentId,
      instrumentId: orderIntents.instrumentId,
      direction: orderIntents.direction,
      side: orderIntents.side,
      quantity: fills.quantity,
      price: fills.price,
      // Net of every fee, as on every other surface: the broker's fees charged to the fill too (N541).
      fee: fillFeeWithBrokerFees,
      kind: fills.kind,
      filledAt: fills.filledAt,
      multiplier: instruments.multiplier,
      symbol: instruments.symbol,
      underlyingSymbol: sql<
        string | null
      >`(select u.symbol from instrument u where u.id = ${instruments.underlyingId})`,
      underlyingId: instruments.underlyingId,
      strike: instruments.strike,
      expiry: instruments.expiry,
      optionRight: instruments.optionRight,
      phase: orderIntents.phase,
      plannedOrderId: orderIntents.plannedOrderId,
      attempt: orderIntents.attempt,
      closeReason: orderIntents.closeReason,
    })
    .from(fills)
    .innerJoin(orderIntents, eq(orderIntents.id, fills.intentId))
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(eq(orderIntents.runtimeId, runtimeId))
    .orderBy(asc(fills.filledAt), asc(fills.receivedAt));
  const symbols = new Map<string, string>();
  const underlyings = new Map<string, string>();
  const list = rows.map((r): WheelFill => {
    symbols.set(r.instrumentId, r.symbol);
    if (r.underlyingSymbol) underlyings.set(r.instrumentId, r.underlyingSymbol);
    return {
      intentId: r.intentId,
      instrumentId: r.instrumentId,
      direction: r.direction as 'buy' | 'sell',
      side: r.side,
      quantity: r.quantity,
      price: r.price,
      fee: r.fee,
      kind: r.kind as WheelFill['kind'],
      at: r.filledAt.toISOString(),
      multiplier: r.multiplier,
      phase: r.phase,
      plannedOrderId: r.plannedOrderId,
      attempt: r.attempt,
      closeReason: r.closeReason,
      option:
        r.optionRight && r.strike && r.expiry && r.underlyingId
          ? {
              right: r.optionRight,
              strike: new Decimal(r.strike).toString(),
              expiry: r.expiry,
              underlyingId: r.underlyingId,
            }
          : null,
    };
  });
  return { list, symbols, underlyings };
}

/**
 * Brings the run's `wheel_sale` rows up to date with its fills, sets each
 * assignment's confirmation (never backwards), marks a superseded one, and
 * sends `option_assigned` / `option_called_away` once per sale (G9).
 */
export async function syncWheelSales(
  tx: Transaction,
  input: SyncWheelSalesInput,
): Promise<WheelSaleRecord[]> {
  const { list, symbols, underlyings } = await wheelFills(tx, input.runtimeId);
  const records = wheelSalesFromFills(list, input.blockOf);
  if (records.length === 0) return records;
  const existing = new Map(
    (
      await tx
        .select({
          id: wheelSales.id,
          openIntentId: wheelSales.openIntentId,
          confirmation: wheelSales.confirmation,
          notifiedAt: wheelSales.notifiedAt,
        })
        .from(wheelSales)
        .where(eq(wheelSales.runtimeId, input.runtimeId))
    ).map((r) => [r.openIntentId, r]),
  );
  for (const r of records) {
    const before = existing.get(r.openIntentId);
    const assignedLike = r.status === 'assigned' || r.status === 'called_away';
    const told = assignedLike
      ? (input.confirmations.get(symbols.get(r.instrumentId) ?? '') ?? 'awaiting')
      : 'none';
    const prior = (before?.confirmation ?? 'none') as WheelConfirmation;
    const confirmation = RANK[told] >= RANK[prior] ? told : prior;
    const status: WheelSaleStatus = confirmation === 'superseded' ? 'superseded' : r.status;
    const values = {
      instrumentId: r.instrumentId,
      blockId: r.blockId,
      side: r.side,
      optionRight: r.right,
      strike: r.strike,
      expiry: r.expiry,
      contracts: r.contracts,
      premium: r.premium,
      openedAt: new Date(r.openedAt),
      status,
      confirmation,
      closedAt: r.closedAt ? new Date(r.closedAt) : null,
      closeCost: r.closeCost,
      shareBasis: r.shareBasis,
      sharePl: r.sharePl,
      closeIntentId: r.closeIntentId,
    };
    const unit = input.unitOf?.(r) ?? null;
    const [row] = await tx
      .insert(wheelSales)
      .values({
        userId: input.userId,
        runtimeId: input.runtimeId,
        cycleId: input.cycleId,
        openIntentId: r.openIntentId,
        unit,
        ...values,
      })
      .onConflictDoUpdate({
        target: [wheelSales.runtimeId, wheelSales.openIntentId],
        // A unit once known stays: the runtime forgets it when the position ends.
        set: { ...values, unit: sql`coalesce(${wheelSales.unit}, excluded.unit)` },
      })
      .returning({ id: wheelSales.id, notifiedAt: wheelSales.notifiedAt });
    r.status = status;
    if (!row || row.notifiedAt || !assignedLike) continue;
    // Told once per sale, keyed to it, so a retried pass can't tell twice.
    const words = contractInWords({
      underlying: underlyings.get(r.instrumentId) ?? 'the underlying',
      strike: r.strike,
      right: r.right,
      expiry: r.expiry,
    });
    const shares = new Decimal(r.contracts).times(100).toString();
    const call = r.status === 'called_away' || (status === 'superseded' && r.right === 'call');
    await notify(tx, {
      userId: input.userId,
      kind: call ? 'option_called_away' : 'option_assigned',
      title: call
        ? `${input.strategyLabel}: shares called away at ${r.strike}`
        : `${input.strategyLabel}: put assigned, shares bought at ${r.strike}`,
      body: call
        ? `${r.contracts} ${words} sold by this Wheel ${r.contracts === '1' ? 'was' : 'were'} assigned, so ${shares} shares were sold at ${r.strike}.${r.sharePl ? ` The share leg made ${money(r.sharePl)}.` : ''} It sells a put next.`
        : `${r.contracts} ${words} sold by this Wheel ${r.contracts === '1' ? 'was' : 'were'} assigned, so it bought ${shares} shares at ${r.strike}. It sells covered calls on them next.`,
      link: input.link,
      resourceType: 'wheel_sale',
      resourceId: row.id,
      dedupeKey: `wheel_sale:${row.id}`,
    });
    await tx.update(wheelSales).set({ notifiedAt: new Date() }).where(eq(wheelSales.id, row.id));
  }
  return records;
}

/**
 * A process run's Asset trades (N428): its Entry share fills, each Asset Sell
 * with what it made against the shares' average cost then.
 */
export async function processAssetTrades(
  tx: Transaction,
  runtimeId: string,
  blockOf?: (legId: string | null) => string | null,
): Promise<{ trades: AssetTrade[]; pl: string }> {
  const { list } = await wheelFills(tx, runtimeId);
  return assetTradesFromFills(list, blockOf);
}

const money = (v: string) => {
  const n = Number(v);
  return `${n < 0 ? '−' : '+'}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

export interface WheelSaleView {
  id: string;
  /** `long` for a contract a process bought (N421). */
  side: 'short' | 'long';
  /** The process block that opened it; null on rows from before P2. */
  blockId: string | null;
  right: 'put' | 'call';
  words: string;
  strike: string;
  expiry: string;
  contracts: string;
  premium: string;
  openedAt: string;
  status: WheelSaleStatus;
  confirmation: WheelConfirmation;
  closedAt: string | null;
  closeCost: string;
  shareBasis: string | null;
  sharePl: string | null;
  /** The process unit it opened for (§4.4); null when not recorded. */
  unit: number | null;
  /**
   * Why it was bought back or sold (cycle-records brief v0.2 §3.2), from the
   * order that closed it; null when that order isn't recorded (rows before §4.4).
   */
  closeReason: CycleEnding | null;
}

/** The run's latest daily decision (§5): what it held and what it sold, and why not more. */
export interface WheelDecisionView {
  day: string;
  facts: string;
  calls: number;
  puts: number;
  /** A process's options contracts bought (N421); absent when none. */
  buys?: number | undefined;
  why: string[];
  /** N512: what each order or outcome of the decision ended in. */
  outcome?: string[] | undefined;
  /**
   * N575: the decision placed orders that all ended unfilled, and a placement
   * ends the day's entries: when the last one ended (New York clock) and the
   * line the page shows. Absent while an order works, once one fills, or when
   * the decision placed nothing.
   */
  dayOver?: { at: string; text: string } | undefined;
  /**
   * N576 (fill-mechanics note, Item 3): what the decision placed and how it
   * ended, from its orders as they stand: "Sent … ; canceled unfilled at 12:04
   * ET", "…; working", "Sold …" only once filled, "Nothing was placed".
   */
  line?: string | undefined;
}

/** The decision's own entry orders now, as their rows stand (N575). */
export async function decisionOrders(tx: Transaction, runtimeId: string, at: Date) {
  return tx
    .select({
      state: brokerOrders.state,
      filled: brokerOrders.filledQuantity,
      terminalAt: brokerOrders.terminalAt,
      averagePrice: brokerOrders.averagePrice,
      side: orderIntents.side,
      right: instruments.optionRight,
      quantity: orderIntents.quantity,
      orderGroupId: orderIntents.orderGroupId,
      limitPrice: orderIntents.limitPrice,
      detail: orderIntents.optionDetail,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(
      and(
        eq(orderIntents.runtimeId, runtimeId),
        gte(orderIntents.eligibleAt, at),
        isNotNull(orderIntents.optionDetail),
        eq(orderIntents.phase, 'entry'),
      ),
    )
    .orderBy(orderIntents.createdAt, orderIntents.id);
}

type DecisionOrder = Awaited<ReturnType<typeof decisionOrders>>[number];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const dollars = (d: Decimal) => `$${d.abs().toFixed(2)}`;
/** A net per share in words: positive a debit, negative a credit. */
const netWords = (net: Decimal) =>
  net.lt(0) ? `a ${dollars(net)} credit` : `a ${dollars(net)} debit`;

/**
 * N576 (fill-mechanics note, Item 3): the latest decision's sentence, worded by
 * how each order it placed ended, never in completed language for an order
 * that did not fill.
 */
export function placedLineOf(
  rows: readonly DecisionOrder[],
  prefs: DisplayPreferences = ET_PREFS,
): string {
  const placed = rows.filter((r) => r.state !== 'rejected');
  if (placed.length === 0) return 'Nothing was placed';
  const count = (pred: (r: DecisionOrder) => boolean) =>
    placed.filter(pred).reduce((n, r) => n + Number(r.quantity), 0);
  const calls = count((r) => r.side === 'sell_short' && r.right === 'call');
  const puts = count((r) => r.side === 'sell_short' && r.right === 'put');
  const buys = count((r) => r.side === 'buy' && r.right !== null);
  const sold = [
    ...(calls > 0 ? [plural(calls, 'call', 'calls')] : []),
    ...(puts > 0 ? [plural(puts, 'put', 'puts')] : []),
  ].join(' and ');
  const bought = buys > 0 ? plural(buys, 'contract', 'contracts') : '';
  const isSet = placed.some((r) => r.orderGroupId);
  const sent = [sold && `sell ${sold}`, bought && `buy ${bought}`].filter(Boolean).join(', ');
  // A set's net at send, per share; a single order's own limit.
  const setNet = (placed[0]?.detail as { combo?: { netLimit?: string } } | null)?.combo?.netLimit;
  const single = placed.length === 1 ? placed[0] : undefined;
  const at = isSet
    ? setNet
      ? ` at ${netWords(new Decimal(setNet))}`
      : ''
    : single?.limitPrice
      ? ` at ${dollars(new Decimal(single.limitPrice))}`
      : '';
  const what = isSet
    ? `a set (${sent})`
    : `${placed.length === 1 ? 'an order' : 'orders'} to ${sent}`;

  if (placed.every((r) => r.state === 'filled')) {
    const done = [sold && `Sold ${sold}`, bought && `${sold ? 'bought' : 'Bought'} ${bought}`]
      .filter(Boolean)
      .join('; ');
    const priced = placed.every((r) => r.averagePrice !== null);
    if (!priced) return done;
    if (isSet) {
      // Per set: what the sold legs took in less what the bought legs cost.
      const sets = Decimal.min(...placed.map((r) => new Decimal(r.quantity)));
      const net = placed
        .reduce(
          (sum, r) =>
            sum.plus(
              new Decimal(r.averagePrice ?? 0).times(r.quantity).times(r.side === 'buy' ? 1 : -1),
            ),
          new Decimal(0),
        )
        .div(sets);
      return `${done}, for ${netWords(net)}`;
    }
    return single?.averagePrice ? `${done} at ${dollars(new Decimal(single.averagePrice))}` : done;
  }
  const verb = `Sent ${what}${at}`;
  if (placed.some((r) => !isTerminalOrderState(r.state))) return `${verb}; working`;
  if (placed.some((r) => new Decimal(r.filled).gt(0))) return `${verb}; partly filled`;
  const last = placed
    .map((r) => r.terminalAt)
    .filter((d): d is Date => d !== null)
    .sort((a, b) => b.getTime() - a.getTime())[0];
  const how = placed.every((r) => r.state === 'expired') ? 'expired unfilled' : 'canceled unfilled';
  return `${verb}; ${how}${last ? ` at ${formatClock(last, prefs)}` : ''}`;
}

/**
 * N575 (fill-mechanics note, Item 2): a placement ends the day's entries by
 * design. Once every order the decision placed has ended with nothing filled,
 * the page says so, instead of leaving it to be inferred.
 */
export function dayOverOf(
  rows: readonly DecisionOrder[],
  decidedToday: boolean,
  prefs: DisplayPreferences = ET_PREFS,
): { at: string; text: string } | undefined {
  const placed = rows.filter((r) => r.state !== 'rejected');
  if (!decidedToday || placed.length === 0) return undefined;
  const ended = placed.every((r) => r.state === 'canceled' || r.state === 'expired');
  if (!ended || placed.some((r) => new Decimal(r.filled).gt(0))) return undefined;
  const last = placed
    .map((r) => r.terminalAt)
    .filter((d): d is Date => d !== null)
    .sort((a, b) => b.getTime() - a.getTime())[0];
  const when = last ? ` at ${formatClock(last, prefs)}` : '';
  const what = placed.some((r) => r.orderGroupId)
    ? 'The set'
    : placed.length > 1
      ? 'The orders'
      : 'The order';
  return {
    at: last?.toISOString() ?? '',
    text: `${what} ended unfilled${when}. A placement ends the day's entries, so there are no more tries today; the next decision is on the strategy's next scheduled day.`,
  };
}

/**
 * What the run's fills say about each stored sale (cycle-records brief v0.2
 * §4.4). Money is always read from the fills, net of every fee including the
 * broker's fees charged later (N541), which a stored row may predate. A row
 * still marked open also takes how it closed: the worker brings `wheel_sale`
 * up to date only while the run is running, so a contract closed after Stop
 * (Close from Execution) stays open in the stored row. Read only: a read
 * never writes the row.
 */
interface FromFills {
  premium: string;
  closeCost: string;
  sharePl: string | null;
  /** Set only for a stored row marked open that the fills show closed. */
  closed: {
    status: WheelSaleStatus;
    closedAt: Date | null;
    shareBasis: string | null;
    closeIntentId: string | null;
  } | null;
}

async function closedSince(
  tx: Transaction,
  runtimeId: string,
  rows: readonly { openIntentId: string; status: string }[],
): Promise<Map<string, FromFills>> {
  const out = new Map<string, FromFills>();
  if (rows.length === 0) return out;
  const stored = new Map(rows.map((r) => [r.openIntentId, r.status]));
  const { list } = await wheelFills(tx, runtimeId);
  for (const r of wheelSalesFromFills(list)) {
    const status = stored.get(r.openIntentId);
    if (status === undefined) continue;
    out.set(r.openIntentId, {
      premium: r.premium,
      closeCost: r.closeCost,
      sharePl: r.sharePl,
      closed:
        status === 'open' && r.status !== 'open'
          ? {
              status: r.status,
              closedAt: r.closedAt ? new Date(r.closedAt) : null,
              shareBasis: r.shareBasis,
              closeIntentId: r.closeIntentId,
            }
          : null,
    });
  }
  return out;
}

/** listWheelSales' rows with closedSince applied, and the closing order's fields for newly closed ones. */
async function withClosedSince<
  T extends {
    openIntentId: string;
    status: string;
    closedAt: Date | null;
    premium: string;
    closeCost: string;
    shareBasis: string | null;
    sharePl: string | null;
    closeIntentId: string | null;
    closeSource: string | null;
    closePhase: string | null;
    closeReason: string | null;
    closeLifecycle: string | null;
    closeRoll: boolean;
  },
>(tx: Transaction, runtimeId: string, rows: readonly T[]): Promise<T[]> {
  const since = await closedSince(tx, runtimeId, rows);
  if (since.size === 0) return [...rows];
  const ids = [...since.values()].flatMap((c) =>
    c.closed?.closeIntentId ? [c.closed.closeIntentId] : [],
  );
  const intents = new Map(
    ids.length === 0
      ? []
      : (
          await tx
            .select({
              id: orderIntents.id,
              source: orderIntents.source,
              phase: orderIntents.phase,
              closeReason: orderIntents.closeReason,
              lifecycle: sql<string | null>`${orderIntents.optionDetail} ->> 'lifecycle'`,
              roll: sql<boolean>`(${orderIntents.optionDetail} -> 'roll') is not null`,
            })
            .from(orderIntents)
            .where(inArray(orderIntents.id, ids))
        ).map((i) => [i.id, i]),
  );
  return rows.map((r) => {
    const f = since.get(r.openIntentId);
    if (!f) return r;
    const money = { ...r, premium: f.premium, closeCost: f.closeCost, sharePl: f.sharePl };
    const c = f.closed;
    if (!c) return money;
    const i = c.closeIntentId ? intents.get(c.closeIntentId) : undefined;
    return {
      ...money,
      status: c.status,
      closedAt: c.closedAt,
      shareBasis: c.shareBasis,
      closeIntentId: c.closeIntentId,
      closeSource: i?.source ?? null,
      closePhase: i?.phase ?? null,
      closeReason: i?.closeReason ?? null,
      closeLifecycle: i?.lifecycle ?? null,
      closeRoll: i?.roll ?? false,
    };
  });
}

export interface WheelRunSales {
  runtimeId: string;
  sales: WheelSaleView[];
  /** A process's Asset blocks' share fills, oldest first (N428). */
  assetTrades: AssetTrade[];
  attribution: WheelAttribution;
  /** Its sales by campaign (§4.4), oldest first; they add up to the attribution's total. */
  campaigns: WheelCampaigns;
  /** The process's unit count, from the run's version. */
  units: number;
  last: WheelDecisionView | null;
}

/** Each run's sales, newest first, with its attribution (N408). */
export async function listWheelSales(
  tx: Transaction,
  runtimeIds: readonly string[],
  /** The reader's Profile time zone for the times in its lines (N676). */
  prefs: DisplayPreferences = ET_PREFS,
): Promise<Map<string, WheelRunSales>> {
  const out = new Map<string, WheelRunSales>();
  if (runtimeIds.length === 0) return out;
  const underlying = sql<string>`(select u.symbol from instrument u where u.id = ${instruments.underlyingId})`;
  const rows = await tx
    .select({
      id: wheelSales.id,
      runtimeId: wheelSales.runtimeId,
      openIntentId: wheelSales.openIntentId,
      side: wheelSales.side,
      blockId: wheelSales.blockId,
      right: wheelSales.optionRight,
      strike: wheelSales.strike,
      expiry: wheelSales.expiry,
      contracts: wheelSales.contracts,
      premium: wheelSales.premium,
      openedAt: wheelSales.openedAt,
      status: wheelSales.status,
      confirmation: wheelSales.confirmation,
      closedAt: wheelSales.closedAt,
      closeCost: wheelSales.closeCost,
      shareBasis: wheelSales.shareBasis,
      sharePl: wheelSales.sharePl,
      unit: wheelSales.unit,
      closeSource: orderIntents.source,
      closePhase: orderIntents.phase,
      closeReason: orderIntents.closeReason,
      closeLifecycle: sql<string | null>`${orderIntents.optionDetail} ->> 'lifecycle'`,
      closeRoll: sql<boolean>`(${orderIntents.optionDetail} -> 'roll') is not null`,
      closeIntentId: wheelSales.closeIntentId,
      underlying,
    })
    .from(wheelSales)
    .innerJoin(instruments, eq(instruments.id, wheelSales.instrumentId))
    .leftJoin(orderIntents, eq(orderIntents.id, wheelSales.closeIntentId))
    .where(inArray(wheelSales.runtimeId, [...runtimeIds]))
    .orderBy(sql`${wheelSales.openedAt} desc`);
  type StoredWheel = { last?: WheelDecisionView & { at?: string }; decidedOn?: string };
  const states = new Map(
    (
      await tx
        .select({
          id: strategyRuntimes.id,
          state: strategyRuntimes.state,
          units: sql<string | null>`${strategyVersions.definition} -> 'process' ->> 'units'`,
        })
        .from(strategyRuntimes)
        .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
        .where(inArray(strategyRuntimes.id, [...runtimeIds]))
    ).map((r) => [
      r.id,
      {
        wheel: (r.state as { wheel?: StoredWheel } | null)?.wheel,
        units: Math.max(Number(r.units ?? 1) || 1, 1),
      },
    ]),
  );
  for (const id of runtimeIds) {
    const own = await withClosedSince(
      tx,
      id,
      rows.filter((r) => r.runtimeId === id),
    );
    const run = states.get(id);
    const wheel = run?.wheel;
    const units = run?.units ?? 1;
    const last = wheel?.last ?? null;
    // N575, N576: the decision's orders as they stand now: how each ended, and whether the day is over.
    const orders = last?.at !== undefined ? await decisionOrders(tx, id, new Date(last.at)) : [];
    const dayOver = last ? dayOverOf(orders, wheel?.decidedOn === last.day, prefs) : undefined;
    const line = last?.at !== undefined ? placedLineOf(orders, prefs) : undefined;
    if (own.length === 0 && !last) continue;
    const assets = await processAssetTrades(tx, id);
    const sales = own.map((r): WheelSaleView => ({
      id: r.id,
      side: r.side as 'short' | 'long',
      blockId: r.blockId,
      right: r.right as 'put' | 'call',
      words: contractInWords({
        underlying: r.underlying,
        strike: new Decimal(r.strike).toString(),
        right: r.right as 'put' | 'call',
        expiry: r.expiry,
      }),
      strike: new Decimal(r.strike).toString(),
      expiry: r.expiry,
      contracts: new Decimal(r.contracts).toString(),
      premium: r.premium,
      openedAt: r.openedAt.toISOString(),
      status: r.status as WheelSaleStatus,
      confirmation: r.confirmation as WheelConfirmation,
      closedAt: r.closedAt?.toISOString() ?? null,
      closeCost: r.closeCost,
      shareBasis: r.shareBasis,
      sharePl: r.sharePl,
      unit: r.unit,
      closeReason:
        r.closeIntentId && r.closedAt
          ? resolveCycleEnding({
              closingFillKind: 'trade',
              closingSource: r.closeSource,
              closingPhase: r.closePhase,
              closeReason: r.closeReason,
              lifecycle: r.closeLifecycle,
              roll: r.closeRoll,
            })
          : null,
    }));
    out.set(id, {
      runtimeId: id,
      sales,
      assetTrades: assets.trades,
      attribution: wheelAttribution(sales, assets.pl),
      campaigns: wheelCampaigns(sales, assets.trades, units),
      units,
      last: last
        ? {
            day: last.day,
            facts: last.facts,
            calls: last.calls,
            puts: last.puts,
            ...(last.buys ? { buys: last.buys } : {}),
            why: last.why,
            ...(dayOver ? { dayOver } : {}),
            ...(line ? { line } : {}),
          }
        : null,
    });
  }
  return out;
}

/**
 * Each process cycle's campaigns (cycle-records brief v0.2 §4.4), for the
 * cycle records outside the strategy page (Execution › Cycles): the same
 * split as the Sales section, from the same rows. A process run keeps one
 * cycle, so a cycle's campaigns are its run's.
 */
export async function campaignsByCycle(
  tx: Transaction,
  cycleIds: readonly string[],
): Promise<Map<string, WheelCampaigns>> {
  const out = new Map<string, WheelCampaigns>();
  if (cycleIds.length === 0) return out;
  const rows = await tx
    .select({
      id: wheelSales.id,
      cycleId: wheelSales.cycleId,
      runtimeId: wheelSales.runtimeId,
      openIntentId: wheelSales.openIntentId,
      side: wheelSales.side,
      right: wheelSales.optionRight,
      contracts: wheelSales.contracts,
      premium: wheelSales.premium,
      closeCost: wheelSales.closeCost,
      sharePl: wheelSales.sharePl,
      openedAt: wheelSales.openedAt,
      closedAt: wheelSales.closedAt,
      status: wheelSales.status,
      unit: wheelSales.unit,
      units: sql<string | null>`${strategyVersions.definition} -> 'process' ->> 'units'`,
    })
    .from(wheelSales)
    .innerJoin(strategyRuntimes, eq(strategyRuntimes.id, wheelSales.runtimeId))
    .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .where(inArray(wheelSales.cycleId, [...cycleIds]));
  const byCycle = new Map<string, typeof rows>();
  for (const r of rows) byCycle.set(r.cycleId, [...(byCycle.get(r.cycleId) ?? []), r]);
  for (const [cycleId, stored] of byCycle) {
    const first = stored[0];
    if (!first) continue;
    const since = await closedSince(tx, first.runtimeId, stored);
    const own = stored.map((r) => {
      const f = since.get(r.openIntentId);
      if (!f) return r;
      const money = { ...r, premium: f.premium, closeCost: f.closeCost, sharePl: f.sharePl };
      return f.closed ? { ...money, status: f.closed.status, closedAt: f.closed.closedAt } : money;
    });
    const assets = await processAssetTrades(tx, first.runtimeId);
    out.set(
      cycleId,
      wheelCampaigns(
        own.map((r) => ({
          id: r.id,
          side: r.side as 'short' | 'long',
          right: r.right as 'put' | 'call',
          contracts: new Decimal(r.contracts).toString(),
          premium: r.premium,
          closeCost: r.closeCost,
          sharePl: r.sharePl,
          openedAt: r.openedAt.toISOString(),
          closedAt: r.closedAt?.toISOString() ?? null,
          status: r.status as WheelSaleStatus,
          unit: r.unit,
        })),
        assets.trades,
        Math.max(Number(first.units ?? 1) || 1, 1),
      ),
    );
  }
  return out;
}
