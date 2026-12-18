import {
  checkPreTradeRisk,
  createDefinition,
  newCycleState,
  type BrokerUpdate,
  type OrderIntent,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import {
  applyBrokerUpdates,
  getOrderTimeline,
  idempotencyKey,
  markOrderFailed,
  markOrderSubmitted,
  OrderError,
  recordOrderIntent,
} from '../src/orders';
import { provisionWorkspace } from '../src/provision';
import {
  accountFeeds,
  accountValuations,
  brokerOrders,
  dataFeedConnections,
  executionIncidents,
  fills,
  alertRules,
  notifications,
  instruments,
  orderEvents,
  orderIntents,
  positionSnapshots,
  scheduledActions,
  strategyCycles,
  strategyRuntimes,
  tradingAccounts,
  triggerEvents,
  users,
} from '../src/schema';
import { createStrategy, pinDraftVersion } from '../src/strategies';
import { accountEntryHold, entryHoldRefusal } from '../src/alert-rules';
import {
  accountExposureBook,
  activeHalt,
  checkAccountDailyLoss,
  checkAccountDrawdown,
  setAccountKillSwitch,
  setAccountLimits,
} from '../src/account-risk';
import { resumeRuntimeByUser, getExecutionStatus } from '../src/order-views';
import { accountFeedChain, applyChainStep, setAccountFeeds } from '../src/account-feeds';
import { getAccount } from '../src/brokers';
import { nyDate } from '@tm/domain';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

let t: TestDatabase;
let userA: string;
let userB: string;
let demoA: string;
let accountA: string;

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const asA = <T>(fn: (tx: Transaction) => Promise<T>) => as(userA, fn);

const EXECUTION_TABLES = [
  strategyRuntimes,
  strategyCycles,
  triggerEvents,
  scheduledActions,
  orderIntents,
  brokerOrders,
  orderEvents,
  fills,
  positionSnapshots,
] as const;

function pgCode(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code ?? e.cause?.code;
}
async function expectPgError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, `expected SQLSTATE ${code}`).toBeDefined();
  expect(pgCode(error)).toBe(code);
}

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert failed');
  return row.id;
}

function definition(account: string): StrategyDefinition {
  const def = createDefinition();
  def.entry.orders = [
    {
      id: 'buy',
      legLabel: 'Buy A',
      instrumentId: demoA,
      accountId: account,
      side: 'buy',
      quantity: { type: 'units', value: '10', rounding: 'down' },
      orderType: 'market',
      timeInForce: 'day',
      timing: { mode: 'immediate' },
    },
  ];
  return def;
}

interface Cycle {
  userId: string;
  strategyId: string;
  versionId: string;
  runtimeId: string;
  cycleId: string;
  accountId: string;
}

/** A running runtime with one open cycle, as the worker will create them in M3.3. */
async function startCycle(userId: string, accountId: string): Promise<Cycle> {
  return as(userId, async (tx) => {
    const s = await createStrategy(tx, userId, {
      name: 'Paper',
      definition: definition(accountId),
    });
    const { versionId } = await pinDraftVersion(tx, userId, s.id);
    const [runtime] = await tx
      .insert(strategyRuntimes)
      .values({ userId, strategyId: s.id, versionId, accountId, startedBy: userId })
      .returning();
    const [cycle] = await tx
      .insert(strategyCycles)
      .values({
        userId,
        runtimeId: runtime!.id,
        seq: 1,
        entryTriggeredAt: new Date(),
        state: newCycleState(Date.now()),
      })
      .returning();
    return {
      userId,
      strategyId: s.id,
      versionId,
      runtimeId: runtime!.id,
      cycleId: cycle!.id,
      accountId,
    };
  });
}

function intentFor(c: Cycle, overrides: Partial<OrderIntent> = {}): OrderIntent {
  const risk = checkPreTradeRisk({
    risk: { maxOrderNotional: '10000' },
    closing: false,
    quantity: new Decimal(10),
    referencePrice: new Decimal(100),
    activeOrders: 0,
    grossExposure: new Decimal(0),
    equity: new Decimal(100_000),
    dailyLossHit: false,
    drawdownHit: false,
    openPositions: 0,
    instrumentHeld: false,
  });
  return {
    runtimeId: c.runtimeId,
    strategyId: c.strategyId,
    versionId: c.versionId,
    cycleId: c.cycleId,
    phase: 'entry',
    plannedOrderId: 'buy',
    attempt: 1,
    legLabel: 'Buy A',
    triggerEventId: undefined,
    scheduledActionId: undefined,
    eligibleAt: '2026-10-05T13:30:00.000Z',
    accountId: c.accountId,
    instrumentId: demoA,
    side: 'buy',
    direction: 'buy',
    quantity: '10',
    orderType: 'market',
    limitPrice: undefined,
    stopPrice: undefined,
    timeInForce: 'day',
    extendedHours: false,
    referencePrice: '100',
    risk,
    idempotencyKey: idempotencyKey({
      runtimeId: c.runtimeId,
      cycleId: c.cycleId,
      phase: 'entry',
      legId: 'buy',
      attempt: 1,
    }),
    source: 'strategy',
    ...overrides,
  };
}

const at = (s: number) => new Date(Date.UTC(2026, 9, 5, 13, 30, s)).toISOString();
const ack: BrokerUpdate = { eventId: 'ack', kind: 'accepted', rawStatus: 'new', at: at(1) };
const fill = (id: string, s: number, quantity: string, price: string): BrokerUpdate => ({
  eventId: id,
  kind: 'fill',
  rawStatus: 'fill',
  at: at(s),
  fill: { quantity, price, fee: '0' },
});

let cycleA: Cycle;
let attempt = 100;
/** A fresh submitted order for user A. */
async function submittedOrder(): Promise<string> {
  attempt += 1;
  const key = idempotencyKey({
    runtimeId: cycleA.runtimeId,
    cycleId: cycleA.cycleId,
    phase: 'entry',
    legId: 'buy',
    attempt,
  });
  return asA(async (tx) => {
    const { intentId } = await recordOrderIntent(
      tx,
      userA,
      intentFor(cycleA, { idempotencyKey: key }),
    );
    await markOrderSubmitted(tx, intentId, `paper-${attempt}`);
    return intentId;
  });
}

let extraAccounts = 0;
/** One more paper account on the person's demo platform (N308). */
async function secondAccount(userId: string): Promise<string> {
  const [first] = await as(userId, (tx) => tx.select().from(tradingAccounts));
  extraAccounts += 1;
  const [row] = await t.owner.db
    .insert(tradingAccounts)
    .values({
      userId,
      brokerConnectionId: first!.brokerConnectionId,
      nickname: `Second paper ${extraAccounts}`,
      externalId: `second-${extraAccounts}`,
      maskedExternalId: `••••000${extraAccounts}`,
      currency: 'USD',
      capabilities: first!.capabilities,
    })
    .returning({ id: tradingAccounts.id });
  return row!.id;
}

beforeAll(async () => {
  t = await createTestDatabase();
  userA = await createUser('a@example.test');
  userB = await createUser('b@example.test');
  await provisionWorkspace(t.app.db, { userId: userA, displayName: 'A' });
  await provisionWorkspace(t.app.db, { userId: userB, displayName: 'B' });
  const rows = await t.owner.db.select().from(instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  accountA = (await asA((tx) => tx.select().from(tradingAccounts)))[0]!.id;
  cycleA = await startCycle(userA, accountA);
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('idempotency keys', () => {
  it('are deterministic, broker-sized, and change only with their parts', () => {
    const parts = { runtimeId: 'r', cycleId: 'c', phase: 'entry' as const, legId: 'l', attempt: 1 };
    const key = idempotencyKey(parts);
    expect(key).toHaveLength(36);
    expect(idempotencyKey({ ...parts })).toBe(key);
    expect(idempotencyKey({ ...parts, attempt: 2 })).not.toBe(key);
    expect(idempotencyKey({ ...parts, phase: 'exit' })).not.toBe(key);
  });
});

describe('recording intents', () => {
  it('stores a risk-approved intent as ready, with its risk check in the timeline', async () => {
    const intent = intentFor(cycleA);
    const first = await asA((tx) => recordOrderIntent(tx, userA, intent));
    expect(first).toMatchObject({ created: true, state: 'ready' });
    const timeline = await asA((tx) => getOrderTimeline(tx, first.intentId));
    expect(timeline).toHaveLength(1);
    expect(timeline[0]).toMatchObject({ source: 'app', fromState: 'planned', toState: 'ready' });
  });

  it('never creates a second order for the same idempotency key', async () => {
    const intent = intentFor(cycleA);
    const again = await asA((tx) => recordOrderIntent(tx, userA, { ...intent, quantity: '99' }));
    expect(again).toMatchObject({ created: false, state: 'ready' });
    const rows = await asA((tx) =>
      tx.select().from(orderIntents).where(eq(orderIntents.idempotencyKey, intent.idempotencyKey)),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.quantity).toBe('10');
  });

  it('records a risk rejection that can never reach a broker', async () => {
    const risk = checkPreTradeRisk({
      risk: { maxOrderNotional: '500' },
      closing: false,
      quantity: new Decimal(10),
      referencePrice: new Decimal(100),
      activeOrders: 0,
      grossExposure: new Decimal(0),
      equity: new Decimal(100_000),
      dailyLossHit: false,
      drawdownHit: false,
      openPositions: 0,
      instrumentHeld: false,
    });
    const intent = intentFor(cycleA, {
      risk,
      idempotencyKey: 'tm1-risk-rejected-test-000000000000',
    });
    const r = await asA((tx) => recordOrderIntent(tx, userA, intent));
    expect(r.state).toBe('rejected');
    const [order] = await asA((tx) =>
      tx.select().from(brokerOrders).where(eq(brokerOrders.intentId, r.intentId)),
    );
    expect(order!.reason).toBe('Risk check failed: risk_order_size');
    expect(order!.terminalAt).not.toBeNull();
    const error = await asA((tx) => applyBrokerUpdates(tx, r.intentId, [ack])).catch((e) => e);
    expect(error).toBeInstanceOf(OrderError);
    expect((error as OrderError).code).toBe('invalid_state');
  });

  it('marks a failed submission as terminal', async () => {
    const intentId = await asA(async (tx) => {
      const r = await recordOrderIntent(
        tx,
        userA,
        intentFor(cycleA, { idempotencyKey: 'tm1-submit-failed-test-00000000000' }),
      );
      await markOrderFailed(tx, r.intentId, 'Broker unreachable');
      return r.intentId;
    });
    const [order] = await asA((tx) =>
      tx.select().from(brokerOrders).where(eq(brokerOrders.intentId, intentId)),
    );
    expect(order).toMatchObject({ state: 'failed', reason: 'Broker unreachable' });
  });

  it('refuses a safety close that does not say why (N306)', async () => {
    const flatten = (key: string, closeReason?: string): OrderIntent => ({
      ...intentFor(cycleA, { idempotencyKey: key }),
      phase: 'flatten' as OrderIntent['phase'],
      plannedOrderId: undefined,
      legLabel: 'Close A',
      source: 'system',
      ...(closeReason === undefined ? {} : { closeReason }),
    });
    for (const reason of [undefined, '', '   ']) {
      const error = await asA((tx) =>
        recordOrderIntent(tx, userA, flatten('tm1-safety-no-reason-0000000000000', reason)),
      ).catch((e) => e);
      expect(error).toBeInstanceOf(OrderError);
    }
    // The database refuses it too, whatever code writes the row.
    const raw = await t.ownerSql`
      insert into order_intent (user_id, runtime_id, strategy_id, version_id, cycle_id, phase,
        attempt, leg_label, eligible_at, account_id, instrument_id, side, direction, quantity,
        order_type, time_in_force, reference_price, risk, idempotency_key, source)
      select user_id, runtime_id, strategy_id, version_id, cycle_id, 'flatten', 1, 'Close A',
        now(), account_id, instrument_id, 'sell', 'sell', 10, 'market', 'day', 100, '{}'::jsonb,
        'tm1-safety-raw-no-reason-00000000000', 'system'
        from order_intent limit 1`.catch((e: unknown) => e);
    expect(String(raw)).toMatch(/order_intent_close_reason/);
    const ok = await asA((tx) =>
      recordOrderIntent(
        tx,
        userA,
        flatten('tm1-safety-with-reason-000000000000', 'Flatten at session end: test'),
      ),
    );
    const [row] = await asA((tx) =>
      tx.select().from(orderIntents).where(eq(orderIntents.id, ok.intentId)),
    );
    expect(row!.closeReason).toBe('Flatten at session end: test');
  });
});

describe('broker updates', () => {
  it('converge whatever their arrival order, and ignore repeats', async () => {
    const one = await submittedOrder();
    const two = await submittedOrder();
    const updates = [ack, fill('f1', 2, '4', '100'), fill('f2', 3, '6', '101')];

    await asA((tx) => applyBrokerUpdates(tx, one, updates));
    // The same updates, reversed, split across deliveries, with repeats.
    await asA((tx) => applyBrokerUpdates(tx, two, [updates[2]!, updates[2]!]));
    await asA((tx) => applyBrokerUpdates(tx, two, [updates[1]!]));
    const last = await asA((tx) => applyBrokerUpdates(tx, two, [updates[0]!, updates[1]!]));
    expect(last).toEqual({ state: 'filled', applied: 1 });

    const rows = await asA((tx) =>
      tx
        .select()
        .from(brokerOrders)
        .where(sql`${brokerOrders.intentId} in (${one}, ${two})`),
    );
    const pick = (r: (typeof rows)[number]) => ({
      state: r.state,
      filled: r.filledQuantity,
      avg: r.averagePrice,
      fees: r.fees,
      acknowledgedAt: r.acknowledgedAt,
      filledAt: r.filledAt,
    });
    expect(rows).toHaveLength(2);
    expect(pick(rows[0]!)).toEqual(pick(rows[1]!));
    expect(pick(rows[0]!)).toMatchObject({ state: 'filled', filled: '10', avg: '100.6' });

    const stored = await asA((tx) => tx.select().from(fills).where(eq(fills.intentId, two)));
    expect(stored).toHaveLength(2);
  });

  it('keeps a full timeline from planning to fill', async () => {
    const id = await submittedOrder();
    await asA((tx) => applyBrokerUpdates(tx, id, [ack, fill('f1', 2, '10', '100')]));
    const timeline = await asA((tx) => getOrderTimeline(tx, id));
    expect(timeline.map((e) => [e.source, e.fromState, e.toState])).toEqual([
      ['app', 'planned', 'ready'],
      ['app', 'ready', 'submitted'],
      ['broker', 'submitted', 'acknowledged'],
      ['broker', 'acknowledged', 'filled'],
    ]);
  });

  it('keeps the filled part of a canceled order', async () => {
    const id = await submittedOrder();
    const r = await asA((tx) =>
      applyBrokerUpdates(tx, id, [
        ack,
        fill('f1', 2, '4', '100'),
        { eventId: 'c', kind: 'canceled', rawStatus: 'canceled', at: at(5) },
      ]),
    );
    expect(r.state).toBe('canceled');
    const [order] = await asA((tx) =>
      tx.select().from(brokerOrders).where(eq(brokerOrders.intentId, id)),
    );
    expect(order).toMatchObject({ filledQuantity: '4', rawStatus: 'canceled' });
  });
});

describe('append-only records', () => {
  it('lets no one change an intent, an order event or a fill', async () => {
    const id = await submittedOrder();
    await asA((tx) => applyBrokerUpdates(tx, id, [fill('f1', 2, '10', '100')]));
    // The app has no UPDATE or DELETE grant on these tables.
    await expectPgError(
      asA((tx) => tx.update(orderIntents).set({ quantity: '1' }).where(eq(orderIntents.id, id))),
      '42501',
    );
    await expectPgError(
      asA((tx) => tx.delete(fills).where(eq(fills.intentId, id))),
      '42501',
    );
    // Even the owner is stopped by the trigger.
    for (const table of ['order_intent', 'order_event', 'fill']) {
      const column = table === 'order_intent' ? 'id' : 'intent_id';
      await expectPgError(
        t.ownerSql.unsafe(`update ${table} set user_id = user_id where ${column} = $1`, [id]),
        '42501',
      );
      await expectPgError(
        t.ownerSql.unsafe(`delete from ${table} where ${column} = $1`, [id]),
        '42501',
      );
    }
  });

  it('still lets account deletion remove them', async () => {
    const userC = await createUser('c@example.test');
    await provisionWorkspace(t.app.db, { userId: userC, displayName: 'C' });
    const accountC = (await as(userC, (tx) => tx.select().from(tradingAccounts)))[0]!.id;
    const c = await startCycle(userC, accountC);
    const { intentId } = await as(userC, (tx) => recordOrderIntent(tx, userC, intentFor(c)));
    await as(userC, async (tx) => {
      await markOrderSubmitted(tx, intentId, 'paper-c');
      await applyBrokerUpdates(tx, intentId, [fill('f1', 1, '10', '100')]);
    });
    await t.owner.db.delete(users).where(eq(users.id, userC));
    const left =
      await t.ownerSql`select count(*)::int as n from order_intent where user_id = ${userC}`;
    expect(left[0]!.n).toBe(0);
  });
});

describe('tenant isolation', () => {
  it("shows another tenant none of a tenant's execution rows", async () => {
    await submittedOrder();
    for (const table of EXECUTION_TABLES) {
      const theirs = await as(userB, (tx) => tx.select().from(table));
      expect(theirs).toEqual([]);
    }
    expect((await asA((tx) => tx.select().from(orderIntents))).length).toBeGreaterThan(0);
  });

  it("rejects an intent that points at another tenant's runtime", async () => {
    const accountB = (await as(userB, (tx) => tx.select().from(tradingAccounts)))[0]!.id;
    await expectPgError(
      as(userB, (tx) =>
        recordOrderIntent(
          tx,
          userB,
          intentFor(
            { ...cycleA, userId: userB, accountId: accountB },
            {
              idempotencyKey: 'tm1-cross-tenant-test-000000000000',
            },
          ),
        ),
      ),
      '23503',
    );
  });
});

describe('runtime constraints', () => {
  it('allows only paper runtimes and intents', async () => {
    await expectPgError(
      t.ownerSql`update strategy_runtime set mode = 'live' where id = ${cycleA.runtimeId}`,
      '23514',
    );
    await expectPgError(
      t.ownerSql`update broker_order set filled_quantity = -1 where user_id = ${userA}`,
      '23514',
    );
  });

  it('allows one active run per strategy and account, and runs on other accounts (N308)', async () => {
    await expectPgError(
      asA((tx) =>
        tx.insert(strategyRuntimes).values({
          userId: userA,
          strategyId: cycleA.strategyId,
          versionId: cycleA.versionId,
          accountId: accountA,
          startedBy: userA,
        }),
      ),
      '23505',
    );
    // Another account of the same person: a second, independent run.
    const accountA2 = await secondAccount(userA);
    const [other] = await asA((tx) =>
      tx
        .insert(strategyRuntimes)
        .values({
          userId: userA,
          strategyId: cycleA.strategyId,
          versionId: cycleA.versionId,
          accountId: accountA2,
          startedBy: userA,
        })
        .returning(),
    );
    expect(other!.accountId).toBe(accountA2);
    // A run's account never changes.
    await expectPgError(
      t.ownerSql`update strategy_runtime set account_id = ${accountA} where id = ${other!.id}`,
      '23514',
    );
    // An active run needs an account.
    await expectPgError(
      asA((tx) =>
        tx.insert(strategyRuntimes).values({
          userId: userA,
          strategyId: cycleA.strategyId,
          versionId: cycleA.versionId,
          startedBy: userA,
        }),
      ),
      '23514',
    );
    await asA(async (tx) => {
      await tx
        .update(strategyRuntimes)
        .set({ status: 'stopped', stoppedAt: new Date(), stoppedBy: userA })
        .where(eq(strategyRuntimes.id, other!.id));
    });
  });

  it("refuses an order for another account than its run's (A6, N310)", async () => {
    const accountA2 = await secondAccount(userA);
    const intent = intentFor(
      { ...cycleA, accountId: accountA2 },
      { idempotencyKey: 'tm1-cross-account-test-00000000000' },
    );
    await expect(asA((tx) => recordOrderIntent(tx, userA, intent))).rejects.toMatchObject({
      code: 'account_mismatch',
    });
    // The database refuses it too, whatever the code above does.
    await expectPgError(
      t.ownerSql`insert into order_intent (user_id, runtime_id, strategy_id, version_id, cycle_id,
        phase, leg_label, eligible_at, account_id, instrument_id, side, direction, quantity,
        order_type, time_in_force, reference_price, risk, idempotency_key)
        values (${userA}, ${cycleA.runtimeId}, ${cycleA.strategyId}, ${cycleA.versionId},
        ${cycleA.cycleId}, 'entry', 'x', now(), ${accountA2}, ${demoA}, 'buy', 'buy', 1,
        'market', 'day', 1, '{}', 'tm1-cross-account-owner-0000000000')`,
      '23514',
    );
    expect(
      await asA((tx) =>
        tx.select().from(orderIntents).where(eq(orderIntents.accountId, accountA2)),
      ),
    ).toEqual([]);
  });
});

describe('the account risk layer (Phase 7 P1, ADR 0107)', () => {
  /** One running run on each of two accounts, each with a working Entry order. */
  async function twoAccounts() {
    const accountB = await secondAccount(userA);
    const onA = await startCycle(userA, accountA);
    const onB = await startCycle(userA, accountB);
    const order = (c: Cycle, name: string) =>
      asA(async (tx) => {
        const key = idempotencyKey({
          runtimeId: c.runtimeId,
          cycleId: c.cycleId,
          phase: 'entry',
          legId: 'buy',
          attempt: 1,
        });
        const { intentId } = await recordOrderIntent(
          tx,
          userA,
          intentFor(c, { idempotencyKey: key }),
        );
        await markOrderSubmitted(tx, intentId, `paper-${name}`);
        return intentId;
      });
    return {
      accountB,
      onA,
      onB,
      orderA: await order(onA, `a-${onA.runtimeId}`),
      orderB: await order(onB, `b-${onB.runtimeId}`),
    };
  }
  const runStatus = async (runtimeId: string) =>
    (
      await asA((tx) =>
        tx
          .select({ status: strategyRuntimes.status, reason: strategyRuntimes.pauseReason })
          .from(strategyRuntimes)
          .where(eq(strategyRuntimes.id, runtimeId)),
      )
    )[0];
  const cancelAsked = async (intentId: string) =>
    (
      await asA((tx) =>
        tx
          .select({ at: brokerOrders.cancelRequestedAt })
          .from(brokerOrders)
          .where(eq(brokerOrders.intentId, intentId)),
      )
    )[0]?.at ?? null;

  it("counts every run's working entries toward the account's exposure", async () => {
    const { accountB } = await twoAccounts();
    const book = await asA((tx) => accountExposureBook(tx, accountB));
    // One working Entry of 10 at $100 on B; A's order is not B's.
    expect(book.pendingEntry.toString()).toBe('1000');
    expect(book.positions.size).toBe(0);
  });

  it('the kill switch on one account pauses its runs and cancels its orders only (A4)', async () => {
    const { accountB, onA, onB, orderA, orderB } = await twoAccounts();
    const result = await asA((tx) => setAccountKillSwitch(tx, userA, accountB, true, 'test'));
    expect(result).toEqual({ paused: 1, canceled: 1 });
    expect(await runStatus(onB.runtimeId)).toMatchObject({
      status: 'paused',
      reason: expect.stringContaining('Kill switch engaged'),
    });
    expect(await cancelAsked(orderB)).not.toBeNull();
    // Account A is untouched.
    expect(await runStatus(onA.runtimeId)).toMatchObject({ status: 'running' });
    expect(await cancelAsked(orderA)).toBeNull();
    // Nothing on B resumes while it is halted.
    await expect(asA((tx) => resumeRuntimeByUser(tx, userA, onB.runtimeId))).rejects.toMatchObject({
      code: 'invalid_state',
      message: expect.stringContaining('kill switch'),
    });
    // Releasing it resumes nothing by itself; each run is resumed on purpose.
    await asA((tx) => setAccountKillSwitch(tx, userA, accountB, false));
    expect(await runStatus(onB.runtimeId)).toMatchObject({ status: 'paused' });
    await asA((tx) => resumeRuntimeByUser(tx, userA, onB.runtimeId));
    expect(await runStatus(onB.runtimeId)).toMatchObject({ status: 'running' });
  });

  it("the daily loss limit holds that account's new entries for the day, and no other's (A3, N781)", async () => {
    const { accountB, onA, onB, orderA, orderB } = await twoAccounts();
    await asA((tx) => setAccountLimits(tx, userA, accountB, { dailyLossLimit: '1000' }));
    const now = new Date();
    const today = nyDate(now);
    // Yesterday's close left the account $500 up; today it stands $600 down overall.
    await t.owner.db.insert(accountValuations).values({
      userId: userA,
      accountId: accountB,
      sessionDate: '2000-01-03',
      asOf: new Date('2000-01-03T21:00:00Z'),
      final: true,
      startingEquity: '100000',
      appEquity: '100500',
      realized: '500',
      unrealized: '0',
      fees: '0',
      marketValue: '0',
    });
    const check = (pnl: number, staleMarks = 0) =>
      asA((tx) =>
        checkAccountDailyLoss(tx, {
          userId: userA,
          accountId: accountB,
          sessionDate: today,
          pnl: new Decimal(pnl),
          staleMarks,
          now,
        }),
      );
    // Down $900 on the day: within the limit.
    expect(await check(-400)).toBeUndefined();
    // A holding without a price: not judged.
    expect(await check(-600, 1)).toBeUndefined();
    expect((await check(-600))?.toString()).toBe('1100');
    // N781 (spec Dec 18 P1-2): every run keeps running, so its exits work...
    expect(await runStatus(onB.runtimeId)).toMatchObject({ status: 'running' });
    expect(await runStatus(onA.runtimeId)).toMatchObject({ status: 'running' });
    // ...but B's new entries are held, and A's are not.
    const hold = await asA((tx) => accountEntryHold(tx, accountB, now));
    expect(hold?.reason).toContain('Account daily loss limit');
    expect(await asA((tx) => entryHoldRefusal(tx, accountB, [orderB]))).toContain(
      'Account daily loss limit',
    );
    expect(await asA((tx) => accountEntryHold(tx, accountA, now))).toBeNull();
    expect(await asA((tx) => entryHoldRefusal(tx, accountA, [orderA]))).toBeNull();
    // An exit on B still goes.
    const exitB = await asA(async (tx) => {
      const key = idempotencyKey({
        runtimeId: onB.runtimeId,
        cycleId: onB.cycleId,
        phase: 'exit',
        legId: 'sell',
        attempt: 1,
      });
      const { intentId } = await recordOrderIntent(
        tx,
        userA,
        intentFor(onB, {
          idempotencyKey: key,
          phase: 'exit',
          plannedOrderId: 'sell',
          side: 'sell',
          legLabel: 'Sell A',
        }),
      );
      return intentId;
    });
    expect(await asA((tx) => entryHoldRefusal(tx, accountB, [exitB]))).toBeNull();
    // The halt and its reason are in B's incidents and notifications.
    const [incident] = await asA((tx) =>
      tx.select().from(executionIncidents).where(eq(executionIncidents.accountId, accountB)),
    );
    expect(incident).toMatchObject({
      kind: 'account_daily_loss',
      pausedRuntimes: 0,
      holdsEntries: true,
    });
    // It is the rule "Account daily loss limit" (inventory 2.6; N614), as a Hard error.
    const [rule] = await asA((tx) =>
      tx.select().from(alertRules).where(eq(alertRules.id, incident!.ruleId!)),
    );
    expect(rule).toMatchObject({ key: 'account_daily_loss', consequence: 'hold_entries' });
    expect(incident).toMatchObject({ band: 'hard' });
    expect(incident!.summary).toContain('$1,100.00');
    expect(incident!.summary).toContain('exits keep working');
    const notes = await asA((tx) =>
      tx.select().from(notifications).where(eq(notifications.resourceId, incident!.id)),
    );
    expect(notes.map((n) => n.title)).toEqual(['Account daily loss limit reached']);
    // Once halted it is not halted again.
    expect(await check(-2000)).toBeUndefined();
    // The halt ends with the day, and so does the hold on entries.
    const [row] = await asA((tx) =>
      tx.select().from(tradingAccounts).where(eq(tradingAccounts.id, accountB)),
    );
    expect(activeHalt(row!, now)).toMatchObject({ kind: 'daily_loss', date: today });
    const tomorrow = new Date(now.getTime() + 36 * 3600_000);
    expect(activeHalt(row!, tomorrow)).toBeNull();
    expect(await asA((tx) => accountEntryHold(tx, accountB, tomorrow))).toBeNull();
    // The next day's first valuation closes the incident.
    await asA((tx) =>
      checkAccountDailyLoss(tx, {
        userId: userA,
        accountId: accountB,
        sessionDate: nyDate(tomorrow),
        pnl: new Decimal(-600),
        staleMarks: 0,
        now: tomorrow,
      }),
    );
    const [closed] = await asA((tx) =>
      tx.select().from(executionIncidents).where(eq(executionIncidents.id, incident!.id)),
    );
    expect(closed!.resolvedAt).not.toBeNull();
    // The account's limits are checked by the database too.
    await expectPgError(
      t.ownerSql`update trading_account set daily_loss_limit = 0 where id = ${accountB}`,
      '23514',
    );
  });

  it('the maximum drawdown holds new entries until released (N781)', async () => {
    const { accountB, onB, orderB } = await twoAccounts();
    await t.ownerSql`update trading_account set starting_equity = 100000 where id = ${accountB}`;
    await asA((tx) => setAccountLimits(tx, userA, accountB, { maxDrawdownPct: '10' }));
    const now = new Date();
    const today = nyDate(now);
    // The high-water mark: an earlier close at $120,000.
    await t.owner.db.insert(accountValuations).values({
      userId: userA,
      accountId: accountB,
      sessionDate: '2000-01-04',
      asOf: new Date('2000-01-04T21:00:00Z'),
      final: true,
      startingEquity: '100000',
      appEquity: '120000',
      realized: '20000',
      unrealized: '0',
      fees: '0',
      marketValue: '0',
    });
    const check = (pnl: number) =>
      asA((tx) =>
        checkAccountDrawdown(tx, {
          userId: userA,
          accountId: accountB,
          sessionDate: today,
          pnl: new Decimal(pnl),
          staleMarks: 0,
          now,
        }),
      );
    // $110,000 is 8.33% below $120,000: within 10%.
    expect(await check(10_000)).toBeUndefined();
    // $107,000 is 10.83% below.
    expect((await check(7_000))?.toFixed(2)).toBe('10.83');
    expect(await runStatus(onB.runtimeId)).toMatchObject({ status: 'running' });
    expect(await asA((tx) => entryHoldRefusal(tx, accountB, [orderB]))).toContain(
      'Account maximum drawdown',
    );
    const [incident] = await asA((tx) =>
      tx.select().from(executionIncidents).where(eq(executionIncidents.kind, 'account_drawdown')),
    );
    expect(incident).toMatchObject({ accountId: accountB, holdsEntries: true, band: 'hard' });
    expect(incident!.summary).toContain('10.83% below its high-water mark of $120,000.00');
    const account = await asA((tx) => getAccount(tx, accountB));
    expect(account).toMatchObject({ halt: { kind: 'drawdown' }, maxDrawdownPct: '10' });
    // It holds on another day too, until a person releases it.
    const later = new Date(now.getTime() + 72 * 3600_000);
    expect(await asA((tx) => accountEntryHold(tx, accountB, later))).not.toBeNull();
    await asA((tx) => setAccountKillSwitch(tx, userA, accountB, false));
    expect(await asA((tx) => accountEntryHold(tx, accountB, now))).toBeNull();
    await expectPgError(
      t.ownerSql`update trading_account set max_drawdown_pct = 101 where id = ${accountB}`,
      '23514',
    );
  });
});

describe("an account's own data feeds (Phase 7 P2, ADR 0108)", () => {
  it('keeps feeds in order, checks them, and shows the fallback in use on its runs', async () => {
    const account = await secondAccount(userA);
    const feeds = await asA((tx) =>
      tx
        .insert(dataFeedConnections)
        .values([
          { userId: userA, name: 'Feed one', provider: 'demo', assetClasses: ['stock'] },
          { userId: userA, name: 'Feed two', provider: 'demo', assetClasses: ['stock'] },
          { userId: userA, name: 'Company data', provider: 'sec', assetClasses: ['stock'] },
        ])
        .returning({ id: dataFeedConnections.id }),
    );
    const [one, two, edgar] = feeds.map((f) => f.id) as [string, string, string];

    // Nothing set: the data routes, and the default for paper.
    let chain = await asA((tx) => accountFeedChain(tx, account));
    expect(chain).toMatchObject({ feeds: [], onFailure: 'fallback', onFailureSetting: null });

    await asA((tx) => setAccountFeeds(tx, userA, account, { feedIds: [two, one] }));
    chain = await asA((tx) => accountFeedChain(tx, account));
    expect(chain!.feeds.map((f) => f.name)).toEqual(['Feed two', 'Feed one']);

    await expect(
      asA((tx) => setAccountFeeds(tx, userA, account, { feedIds: [one, one] })),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      asA((tx) => setAccountFeeds(tx, userA, account, { feedIds: [edgar] })),
    ).rejects.toMatchObject({
      code: 'bad_request',
      message: 'Company data does not give live prices',
    });

    // A switch to the fallback is shown on the account and on its runs.
    const run = await startCycle(userA, account);
    await asA(async (tx) => {
      const c = (await accountFeedChain(tx, account))!;
      await applyChainStep(tx, {
        userId: userA,
        chain: c,
        step: { kind: 'switch', to: one, back: false },
        now: new Date(),
      });
    });
    expect(await asA((tx) => getAccount(tx, account))).toMatchObject({
      feeds: [{ name: 'Feed two' }, { name: 'Feed one' }],
      feedNow: { name: 'Feed one' },
    });
    const status = await asA((tx) => getExecutionStatus(tx));
    expect(status.runtimes.find((r) => r.id === run.runtimeId)).toMatchObject({
      fallbackFeed: 'Feed one',
    });
    expect(status.incidents.find((i) => i.kind === 'account_feed')?.summary).toContain(
      'Now pricing from the fallback feed Feed one',
    );

    // Changing the feeds starts again from the new primary and closes the incident.
    await asA((tx) =>
      setAccountFeeds(tx, userA, account, { feedIds: [one], onFeedFailure: 'pause' }),
    );
    chain = await asA((tx) => accountFeedChain(tx, account));
    expect(chain).toMatchObject({ activeId: null, onFailure: 'pause', pausedForFeed: false });
    expect(
      (await asA((tx) => getExecutionStatus(tx))).incidents.filter(
        (i) => i.kind === 'account_feed',
      ),
    ).toEqual([]);

    // Another tenant sees none of it, and the database checks the setting.
    expect(await as(userB, (tx) => tx.select().from(accountFeeds))).toEqual([]);
    await expectPgError(
      t.ownerSql`update trading_account set feed_failure = 'maybe' where id = ${account}`,
      '23514',
    );
    await asA((tx) => setAccountFeeds(tx, userA, account, { feedIds: [] }));
  });
});
