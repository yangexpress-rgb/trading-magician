import {
  BrokerRejectedError,
  BrokerUnavailableError,
  nyDate,
  signsInWithOAuth,
  type BrokerAdapter,
  type BrokerOrderUpdate,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { and, eq, inArray, isNotNull, lt, or } from 'drizzle-orm';
import { recordAudit } from './audit';
import type { Transaction } from './client';
import { openIncident, resolveAccountIncidents } from './incidents';
import { workingBatchQuantities } from './open-batch';
import { accountPositions } from './order-views';
import { applyBrokerUpdates } from './orders';
import { setReconciledAt, WORKING_STATES } from './runtime';
import {
  brokerConnections,
  brokerOrders,
  brokerSends,
  instruments,
  orderIntents,
  strategyRuntimes,
  tradingAccounts,
} from './schema';

/**
 * Periodic account reconciliation (Design v1.0 §8.5; ADR 0014). Polls the
 * broker for every order the app thinks is still working and applies what the
 * update stream missed, then compares positions. Anything that still
 * disagrees opens a reconciliation incident and pauses the runtimes trading
 * the instruments involved, because the app can no longer be sure what it
 * holds.
 */

export type Mismatch =
  | { kind: 'missing_at_broker'; intentId: string; brokerOrderId: string }
  | { kind: 'unknown_order'; clientOrderId: string }
  /** N960: a send whose answer was lost and that no broker order matched. */
  | { kind: 'held_send'; clientOrderId: string; symbol: string }
  | {
      kind: 'position';
      instrumentId: string;
      symbol: string;
      app: string;
      broker: string;
    };

export interface ReconcileResult {
  /** Missed broker updates that polling recovered. */
  healed: number;
  mismatches: Mismatch[];
  incidentId?: string | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether an instrument id is one of the app's own. A broker reports a holding
 * the app has no instrument for under a stand-in id such as `alpaca:NKE`.
 */
const isAppInstrument = (id: string) => UUID.test(id);

/** The symbol in a stand-in id (`alpaca:NKE` → `NKE`). */
const standInSymbol = (id: string) => id.slice(id.indexOf(':') + 1) || '?';

/** Unfilled quantity of an instrument's working orders, by side. */
export interface InFlight {
  buy: Decimal;
  sell: Decimal;
}

/**
 * Whether a position gap (broker − app) fits inside what working orders have
 * still to fill: buys can only add to the broker's side, sells only take away.
 */
export function explainedByInFlight(gap: Decimal, inFlight: InFlight | undefined): boolean {
  if (!inFlight) return false;
  return gap.lte(inFlight.buy) && gap.gte(inFlight.sell.negated());
}

/**
 * How long after submission an order may be unknown to the broker before
 * reconciliation calls it missing (N299, ADR 0102). Alpaca answers 404 for an
 * order it never took; at the open it can hold a just-sent order as
 * `pending_new` for many seconds, which reads as no updates yet. Neither means
 * the order is lost until it stays that way.
 */
export const MISSING_GRACE_MS = { notFound: 60_000, noUpdates: 10 * 60_000 } as const;

/**
 * Whether a working order the broker gave nothing back for counts as missing:
 * `notFound` when the broker said it has no such order, otherwise it answered
 * but had nothing to report yet.
 */
export function missingAtBroker(input: {
  notFound: boolean;
  submittedAt: Date | null;
  now: Date;
}): boolean {
  if (!input.submittedAt) return true;
  const age = input.now.getTime() - input.submittedAt.getTime();
  return age >= (input.notFound ? MISSING_GRACE_MS.notFound : MISSING_GRACE_MS.noUpdates);
}

/** An option contract as the pending-settlement rule reads it. */
export interface ContractFacts {
  underlyingId: string;
  right: 'call' | 'put';
  multiplier: Decimal;
  /** New York date it expires, YYYY-MM-DD. */
  expiry: string;
}

/**
 * N932 (ADR 0234): position gaps an options run settles on its own next pass,
 * so they are no mismatch. Any run's pass may reconcile the account, and the
 * options run that holds a contract may not have had its pass yet:
 * - an assignment: fewer contracts short at the broker, and the underlying's
 *   gap exactly what they deliver (100 shares a contract bought for a put,
 *   sold for a call);
 * - an expiry: a contract whose date has come, gone from the broker.
 * Returns the instrument ids whose gaps these explain. A gap they explain
 * only in part stays a mismatch.
 */
export function pendingSettlements(
  gaps: ReadonlyMap<string, { app: Decimal; broker: Decimal }>,
  contracts: ReadonlyMap<string, ContractFacts>,
  today: string,
): Set<string> {
  const out = new Set<string>();
  const delivered = new Map<string, { shares: Decimal; ids: string[] }>();
  for (const [id, g] of gaps) {
    const c = contracts.get(id);
    if (!c) continue;
    // Short contracts the broker no longer holds: assigned.
    if (!g.app.lt(0) || !g.broker.gt(g.app) || g.broker.gt(0)) continue;
    const shares = g.broker.minus(g.app).times(c.multiplier);
    const d = delivered.get(c.underlyingId) ?? { shares: new Decimal(0), ids: [] };
    d.shares = d.shares.plus(c.right === 'put' ? shares : shares.negated());
    d.ids.push(id);
    delivered.set(c.underlyingId, d);
  }
  for (const [underlyingId, d] of delivered) {
    const u = gaps.get(underlyingId);
    if (!u || !u.broker.minus(u.app).equals(d.shares)) continue;
    out.add(underlyingId);
    for (const id of d.ids) out.add(id);
  }
  // Expired and gone, with no shares to account for (out of the money).
  for (const [id, g] of gaps) {
    const c = contracts.get(id);
    if (c && g.broker.isZero() && c.expiry <= today && !gaps.has(c.underlyingId)) out.add(id);
  }
  return out;
}

async function inFlightQuantities(
  tx: Transaction,
  accountId: string,
): Promise<Map<string, InFlight>> {
  const rows = await tx
    .select({
      instrumentId: orderIntents.instrumentId,
      direction: orderIntents.direction,
      quantity: orderIntents.quantity,
      filled: brokerOrders.filledQuantity,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(
      and(
        eq(orderIntents.accountId, accountId),
        inArray(brokerOrders.state, [...WORKING_STATES]),
        isNotNull(brokerOrders.brokerOrderId),
      ),
    );
  const out = new Map<string, InFlight>();
  for (const r of rows) {
    const left = Decimal.max(0, new Decimal(r.quantity).minus(r.filled));
    const cur = out.get(r.instrumentId) ?? { buy: new Decimal(0), sell: new Decimal(0) };
    if (r.direction === 'buy') cur.buy = cur.buy.plus(left);
    else cur.sell = cur.sell.plus(left);
    out.set(r.instrumentId, cur);
  }
  // N686: the account's net order at the open, still working, belongs to no single run.
  for (const b of await workingBatchQuantities(tx, accountId)) {
    const cur = out.get(b.instrumentId) ?? { buy: new Decimal(0), sell: new Decimal(0) };
    if (b.direction === 'buy') cur.buy = cur.buy.plus(b.left);
    else cur.sell = cur.sell.plus(b.left);
    out.set(b.instrumentId, cur);
  }
  return out;
}

/** N960 (ADR 0243): a send still unanswered after this long is held as an unknown order. */
export const HELD_SEND_AFTER_MS = 2 * 60_000;

/**
 * N960 (ADR 0243): an account that may hold the owner's own shares (a
 * TradeStation account funded by a transfer). There the broker holding more
 * than the app's book is the owner's, "held outside the app": only holding
 * less than the app's book is a mismatch.
 */
export function outsideHoldingsAllowed(provider: string): boolean {
  return signsInWithOAuth(provider);
}

/** Whether a position gap is the owner's own shares on such an account, not a mismatch. */
export function heldOutside(app: Decimal, broker: Decimal): boolean {
  return app.gte(0) && broker.gte(app);
}

export async function reconcileAccount(
  tx: Transaction,
  broker: BrokerAdapter,
  input: {
    userId: string;
    accountId: string;
    now: Date;
    /** Broker orders the update stream reported that no app order matches. */
    unknownClientOrderIds?: string[] | undefined;
  },
): Promise<ReconcileResult> {
  const { userId, accountId } = input;
  const mismatches: Mismatch[] = (input.unknownClientOrderIds ?? []).map((clientOrderId) => ({
    kind: 'unknown_order' as const,
    clientOrderId,
  }));
  const [account] = await tx
    .select({ provider: brokerConnections.provider })
    .from(tradingAccounts)
    .innerJoin(brokerConnections, eq(brokerConnections.id, tradingAccounts.brokerConnectionId))
    .where(eq(tradingAccounts.id, accountId));
  const outside = account ? outsideHoldingsAllowed(account.provider) : false;
  // N960: a send whose answer was lost and that no broker order matched: the app cannot
  // be sure whether it is at the broker, so the account's runs pause until the owner says.
  const held = await tx
    .select({ clientOrderId: brokerSends.clientOrderId, symbol: brokerSends.symbol })
    .from(brokerSends)
    .where(
      and(
        eq(brokerSends.accountId, accountId),
        eq(brokerSends.state, 'sending'),
        lt(brokerSends.createdAt, new Date(input.now.getTime() - HELD_SEND_AFTER_MS)),
      ),
    );
  for (const h of held) mismatches.push({ kind: 'held_send', ...h });

  // 1. Orders: poll each working order and apply anything missed.
  const working = await tx
    .select({
      intentId: orderIntents.id,
      brokerOrderId: brokerOrders.brokerOrderId,
      submittedAt: brokerOrders.submittedAt,
      orderGroupId: orderIntents.orderGroupId,
      idempotencyKey: orderIntents.idempotencyKey,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(
      and(
        eq(orderIntents.accountId, accountId),
        inArray(brokerOrders.state, [...WORKING_STATES]),
        isNotNull(brokerOrders.brokerOrderId),
      ),
    );
  let healed = 0;
  for (const o of working) {
    const brokerOrderId = o.brokerOrderId as string;
    let updates: BrokerOrderUpdate[];
    let notFound = false;
    try {
      updates = await broker.orderUpdates(accountId, brokerOrderId);
    } catch (e) {
      if (e instanceof BrokerUnavailableError) throw e;
      notFound = e instanceof BrokerRejectedError && e.code === 'not_found';
      updates = [];
    }
    if (updates.length === 0) {
      // Just sent and not yet on the broker's books (Alpaca `pending_new` at the
      // open): look again on the next pass rather than pause (N299).
      if (missingAtBroker({ notFound, submittedAt: o.submittedAt, now: input.now }))
        mismatches.push({ kind: 'missing_at_broker', intentId: o.intentId, brokerOrderId });
      continue;
    }
    // A combo's legs share one broker order (ADR 0123 Phase O2): each takes only its own.
    if (o.orderGroupId) updates = updates.filter((u) => u.clientOrderId === o.idempotencyKey);
    healed += (await applyBrokerUpdates(tx, o.intentId, updates, 'reconciliation')).applied;
  }

  // 2. Positions: what the app's fills add up to against what the broker holds.
  // Orders still working can fill at the broker between the poll above and the
  // position read below; a gap they can explain is not a mismatch (N277, ADR 0096).
  const inFlight = await inFlightQuantities(tx, accountId);
  const app = await accountPositions(tx, accountId);
  const atBroker = new Map(
    (await broker.positions(accountId))
      .map((p) => [p.instrumentId, new Decimal(p.quantity)] as const)
      .filter(([, q]) => !q.isZero()),
  );
  const ids = [...new Set([...app.keys(), ...atBroker.keys()])];
  // Only the app's own ids can be looked up; a stand-in carries its symbol.
  const known = ids.filter(isAppInstrument);
  const symbols = new Map<string, string>(
    known.length === 0
      ? []
      : (
          await tx
            .select({ id: instruments.id, symbol: instruments.symbol })
            .from(instruments)
            .where(inArray(instruments.id, known))
        ).map((i) => [i.id, i.symbol]),
  );
  for (const id of ids) if (!isAppInstrument(id)) symbols.set(id, standInSymbol(id));
  const gaps = new Map<string, { app: Decimal; broker: Decimal }>();
  for (const id of ids) {
    const a = app.get(id) ?? new Decimal(0);
    const b = atBroker.get(id) ?? new Decimal(0);
    if (!a.equals(b)) gaps.set(id, { app: a, broker: b });
  }
  const settling = pendingSettlements(
    gaps,
    await contractFacts(tx, [...gaps.keys()].filter(isAppInstrument)),
    nyDate(input.now),
  );
  for (const id of ids) {
    const a = app.get(id) ?? new Decimal(0);
    const b = atBroker.get(id) ?? new Decimal(0);
    if (settling.has(id)) continue;
    // The owner's own shares beside the app's: shown as held outside the app, never a mismatch.
    if (outside && heldOutside(a, b)) continue;
    if (!a.equals(b) && !explainedByInFlight(b.minus(a), inFlight.get(id))) {
      mismatches.push({
        kind: 'position',
        instrumentId: id,
        symbol: symbols.get(id) ?? '?',
        app: a.toString(),
        broker: b.toString(),
      });
    }
  }

  await setReconciledAt(tx, userId, accountId, input.now);
  if (healed > 0) {
    await recordAudit(tx, {
      userId,
      actorType: 'system',
      action: 'reconciliation.healed',
      resourceType: 'trading_account',
      resourceId: accountId,
      context: { updates: healed },
    });
  }
  if (mismatches.length === 0) {
    // Everything agrees again: a mismatch found earlier has passed, and the
    // strategies it paused may resume on their own (N301, ADR 0103).
    await resolveAccountIncidents(
      tx,
      userId,
      'reconciliation_mismatch',
      accountId,
      'Reconciliation came back clean',
    );
    return { healed, mismatches };
  }

  // Pause whatever trades the instruments or orders involved (§8.5, §8.6).
  const positionIds = mismatches.flatMap((m) => (m.kind === 'position' ? [m.instrumentId] : []));
  const instrumentIds = positionIds.filter(isAppInstrument);
  const intentIds = mismatches.flatMap((m) => (m.kind === 'missing_at_broker' ? [m.intentId] : []));
  // An order the app did not place, or a holding it has no instrument for, could
  // belong to anything on the account.
  const unknown =
    mismatches.some((m) => m.kind === 'unknown_order' || m.kind === 'held_send') ||
    positionIds.some((id) => !isAppInstrument(id));
  const scope = or(
    instrumentIds.length ? inArray(orderIntents.instrumentId, instrumentIds) : undefined,
    intentIds.length ? inArray(orderIntents.id, intentIds) : undefined,
  );
  const affected = await tx
    .selectDistinct({ runtimeId: orderIntents.runtimeId })
    .from(orderIntents)
    .innerJoin(strategyRuntimes, eq(strategyRuntimes.id, orderIntents.runtimeId))
    .where(
      and(
        eq(orderIntents.accountId, accountId),
        eq(strategyRuntimes.status, 'running'),
        unknown ? undefined : scope,
      ),
    );
  const describe = mismatches
    .slice(0, 3)
    .map((m) =>
      m.kind === 'position'
        ? `${m.symbol}: app ${m.app}, broker ${m.broker}`
        : m.kind === 'missing_at_broker'
          ? 'an order the broker does not know'
          : m.kind === 'held_send'
            ? `a ${m.symbol} order whose answer was lost: check TradeStation, then say whether it was placed`
            : 'a broker order the app did not place',
    )
    .join('; ');
  const { incidentId } = await openIncident(tx, {
    userId,
    kind: 'reconciliation_mismatch',
    accountId,
    summary: `Reconciliation found ${mismatches.length === 1 ? 'a mismatch' : `${mismatches.length} mismatches`} (${describe}).`,
    details: { mismatches: mismatches.slice(0, 50) },
    pause: affected.map((a) => a.runtimeId),
  });
  return { healed, mismatches, incidentId };
}

/** The option contracts among these instruments, as `pendingSettlements` reads them. */
async function contractFacts(tx: Transaction, ids: string[]): Promise<Map<string, ContractFacts>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({
      id: instruments.id,
      underlyingId: instruments.underlyingId,
      right: instruments.optionRight,
      multiplier: instruments.multiplier,
      expiry: instruments.expiry,
    })
    .from(instruments)
    .where(and(inArray(instruments.id, ids), eq(instruments.assetClass, 'option')));
  const out = new Map<string, ContractFacts>();
  for (const r of rows)
    if (r.underlyingId && r.right && r.expiry)
      out.set(r.id, {
        underlyingId: r.underlyingId,
        right: r.right,
        multiplier: new Decimal(r.multiplier),
        expiry: String(r.expiry).slice(0, 10),
      });
  return out;
}
