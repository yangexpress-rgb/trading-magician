import {
  checkPreTradeRisk,
  createDefinition,
  DEFAULT_MACHINE_EXECUTION,
  DEFAULT_MACHINE_RISK,
  newCycleState,
  safetyCloseReason,
  type BrokerUpdate,
  type OrderIntent,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import { listCycleExitChecks } from '../src/cycle-exit-checks';
import { listStrategyEntryChecks } from '../src/run-entry-checks';
import { recordTriggerEvent } from '../src/runtime';
import { leafCalculation, verdictText } from '@tm/domain/trigger-explain';
import { listOpenIncidents, openIncident, resolveIncident } from '../src/incidents';
import { issueLabNumber } from '../src/library-lab';
import { listenForExecutionChanges } from '../src/notify';
import { listNotifications, markNotificationsRead, notify } from '../src/notifications';
import {
  cancelOrderByUser,
  closePositions,
  getExecutionStatus,
  getOrderDetail,
  getRunDetail,
  listOrderValues,
  listOrders,
  listPositions,
  listStoppedRuns,
  resumeRuntimeByUser,
  setKillSwitchByUser,
  touchOrderPriceView,
} from '../src/order-views';
import { saveWatchQuotes, watchListDemand } from '../src/watch-list';
import {
  applyBrokerUpdates,
  idempotencyKey,
  markOrderFailed,
  markOrderSubmitted,
  OrderError,
  recordOrderIntent,
} from '../src/orders';
import { recordBrokerPositions } from '../src/account-holdings';
import { provisionWorkspace } from '../src/provision';
import { stopRuntime } from '../src/runtime';
import { insertTransition } from '../src/machine-runs';
import { listCycleTrades } from '../src/performance';
import {
  auditEvents,
  bookValuations,
  brokerOrders,
  notifications,
  instruments,
  scheduledActions,
  strategyCycles,
  strategyRuntimes,
  tradingAccounts,
  users,
} from '../src/schema';
import { createStrategy, pinDraftVersion } from '../src/strategies';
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

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert failed');
  return row.id;
}

function definition(): StrategyDefinition {
  const def = createDefinition();
  def.entry.orders = [
    {
      id: 'buy',
      legLabel: 'Buy A',
      instrumentId: demoA,
      accountId: accountA,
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
  strategyId: string;
  versionId: string;
  runtimeId: string;
  cycleId: string;
}

async function startCycle(name: string, def: StrategyDefinition = definition()): Promise<Cycle> {
  return asA(async (tx) => {
    const s = await createStrategy(tx, userA, { name, definition: def });
    const { versionId } = await pinDraftVersion(tx, userA, s.id);
    const [runtime] = await tx
      .insert(strategyRuntimes)
      .values({
        userId: userA,
        strategyId: s.id,
        versionId,
        accountId: (await tx.select({ id: tradingAccounts.id }).from(tradingAccounts))[0]!.id,
        startedBy: userA,
      })
      .returning();
    const [cycle] = await tx
      .insert(strategyCycles)
      .values({
        userId: userA,
        runtimeId: runtime!.id,
        seq: 1,
        entryTriggeredAt: new Date(),
        state: newCycleState(Date.now()),
      })
      .returning();
    return { strategyId: s.id, versionId, runtimeId: runtime!.id, cycleId: cycle!.id };
  });
}

let n = 0;
function intentFor(c: Cycle, overrides: Partial<OrderIntent> = {}): OrderIntent {
  n += 1;
  const risk = checkPreTradeRisk({
    risk: { maxOrderNotional: '10000' },
    closing: false,
    quantity: new Decimal(overrides.quantity ?? 10),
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
    attempt: n,
    legLabel: 'Buy A',
    triggerEventId: undefined,
    scheduledActionId: undefined,
    eligibleAt: new Date().toISOString(),
    accountId: accountA,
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
      attempt: n,
    }),
    source: 'strategy',
    ...overrides,
  };
}

const update = (eventId: string, kind: BrokerUpdate['kind'], extra = {}): BrokerUpdate => ({
  eventId,
  kind,
  rawStatus: kind,
  at: new Date().toISOString(),
  ...extra,
});

/** Records, submits and optionally fills an order. */
async function order(c: Cycle, outcome: 'working' | 'filled' | 'rejected') {
  return asA(async (tx) => {
    const { intentId } = await recordOrderIntent(
      tx,
      userA,
      intentFor(c, outcome === 'rejected' ? { quantity: '1000' } : {}),
    );
    if (outcome === 'rejected') return intentId;
    await markOrderSubmitted(tx, intentId, `paper-${intentId}`);
    const updates = [update(`ack-${intentId}`, 'accepted')];
    if (outcome === 'filled') {
      updates.push(
        update(`fill-${intentId}`, 'fill', { fill: { quantity: '10', price: '100', fee: '0' } }),
      );
    }
    await applyBrokerUpdates(tx, intentId, updates);
    return intentId;
  });
}

/**
 * Fills one buy and, unless `sell` is null, one sell of 10 DEMO-A on `cycleId`, so the
 * ledger holds the cycle's lots (cycle-records brief v0.2 §3.5 reads outcomes from it).
 */
async function roundTrip(
  c: Cycle,
  cycleId: string,
  o: { buy: string; sell: string | null; at?: string; fee?: string; exit?: Partial<OrderIntent> },
) {
  const legs = o.sell === null ? (['buy'] as const) : (['buy', 'sell'] as const);
  for (const dir of legs) {
    await asA(async (tx) => {
      const { intentId } = await recordOrderIntent(
        tx,
        userA,
        intentFor(
          { ...c, cycleId },
          dir === 'sell' ? { phase: 'exit', side: 'sell', direction: 'sell', ...o.exit } : {},
        ),
      );
      await markOrderSubmitted(tx, intentId, `paper-${intentId}`);
      // The sell a second after the buy, so the ledger matches them in that order.
      const base = o.at ? new Date(o.at).getTime() : Date.now();
      const at = new Date(base + (dir === 'sell' ? 1000 : 0)).toISOString();
      await applyBrokerUpdates(tx, intentId, [
        { ...update(`ack-${intentId}`, 'accepted'), at },
        {
          ...update(`fill-${intentId}`, 'fill', {
            fill: {
              quantity: '10',
              price: dir === 'buy' ? o.buy : (o.sell as string),
              fee: o.fee ?? '0',
            },
          }),
          at,
        },
      ]);
    });
  }
}

async function expectOrderError(promise: Promise<unknown>, code: OrderError['code']) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OrderError);
  expect((error as OrderError).code).toBe(code);
}

let cycle: Cycle;
let filled: string;
let working: string;
let rejected: string;

beforeAll(async () => {
  t = await createTestDatabase();
  userA = await createUser('a@example.test');
  userB = await createUser('b@example.test');
  await provisionWorkspace(t.app.db, { userId: userA, displayName: 'A' });
  await provisionWorkspace(t.app.db, { userId: userB, displayName: 'B' });
  const rows = await t.owner.db.select().from(instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  accountA = (await asA((tx) => tx.select().from(tradingAccounts)))[0]!.id;
  cycle = await startCycle('Views');
  filled = await order(cycle, 'filled');
  working = await order(cycle, 'working');
  rejected = await order(cycle, 'rejected');
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('listing orders (§8.3, §14.3)', () => {
  it('counts each view and filters by state', async () => {
    const all = await asA((tx) => listOrders(tx, { runtimeId: cycle.runtimeId }));
    // N649: the risk-refused attempt never reached the broker, so it is not an order.
    expect(all.counts).toEqual({
      all: 2,
      working: 1,
      filled: 1,
      closed: 0,
      scheduled: 0,
      rejected: 0,
    });
    expect(all.orders.map((o) => o.id).sort()).toEqual([filled, working].sort());
    const withUnsent = await asA((tx) =>
      listOrders(tx, { runtimeId: cycle.runtimeId, includeUnsent: true }),
    );
    expect(withUnsent.counts).toMatchObject({ all: 3, closed: 1, rejected: 1 });
    expect(withUnsent.orders.map((o) => o.id).sort()).toEqual([filled, working, rejected].sort());
    expect(all.orders[0]).toMatchObject({
      mode: 'paper',
      source: 'strategy',
      strategyName: 'Views',
      cycleSeq: 1,
      phase: 'entry',
      symbol: 'DEMO-A',
      accountName: expect.any(String),
    });

    const byView = async (view: 'working' | 'filled' | 'closed') =>
      (await asA((tx) => listOrders(tx, { runtimeId: cycle.runtimeId, view }))).orders.map(
        (o) => o.id,
      );
    expect(await byView('working')).toEqual([working]);
    expect(await byView('filled')).toEqual([filled]);
    expect(await byView('closed')).toEqual([]);
    expect(
      (
        await asA((tx) =>
          listOrders(tx, { runtimeId: cycle.runtimeId, view: 'closed', includeUnsent: true }),
        )
      ).orders.map((o) => o.id),
    ).toEqual([rejected]);
    const f = (await asA((tx) => listOrders(tx, { view: 'filled', cycleId: cycle.cycleId })))
      .orders[0];
    expect(f).toMatchObject({ state: 'filled', filledQuantity: '10', averagePrice: '100' });
  });

  it('lists newest submitted first on every page (N513)', async () => {
    const c = await startCycle('Newest first');
    const first = await order(c, 'working');
    const second = await order(c, 'working');
    const notSent = await asA((tx) => recordOrderIntent(tx, userA, intentFor(c))).then(
      (r) => r.intentId,
    );
    // The order made first was sent last, so it is the newest by Submitted.
    const at = (iso: string, intentId: string) =>
      t.owner.db
        .update(brokerOrders)
        .set({ submittedAt: new Date(iso) })
        .where(eq(brokerOrders.intentId, intentId));
    await at('2026-01-02T15:00:00Z', first);
    await at('2026-01-02T14:00:00Z', second);
    const ids = async (offset?: number, limit?: number) =>
      (await asA((tx) => listOrders(tx, { runtimeId: c.runtimeId, offset, limit }))).orders.map(
        (o) => o.id,
      );
    // Not sent yet: sorted by when it was made (now), so on top.
    expect(await ids()).toEqual([notSent, first, second]);
    expect(await ids(0, 2)).toEqual([notSent, first]);
    expect(await ids(2, 2)).toEqual([second]);
  });

  it('sorts the whole list by a column before cutting it into pages', async () => {
    const c = await startCycle('Sorted pages');
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push(await order(c, 'filled'));
    // Fill prices 100, 300, 200 in the order the orders were made.
    const price = (intentId: string, p: string) =>
      t.owner.db
        .update(brokerOrders)
        .set({ averagePrice: p })
        .where(eq(brokerOrders.intentId, intentId));
    await price(ids[0]!, '100');
    await price(ids[1]!, '300');
    await price(ids[2]!, '200');
    const page = async (offset: number, dir: 'asc' | 'desc') =>
      (
        await asA((tx) =>
          listOrders(tx, { runtimeId: c.runtimeId, sort: 'entryPrice', dir, offset, limit: 1 }),
        )
      ).orders.map((o) => o.averagePrice);
    // Page 1 of one row holds the highest fill of all three, not of a page.
    expect(await page(0, 'desc')).toEqual(['300']);
    expect(await page(1, 'desc')).toEqual(['200']);
    expect(await page(2, 'desc')).toEqual(['100']);
    expect(await page(0, 'asc')).toEqual(['100']);
  });

  it('filters by header columns over every order, with their values and a second sort (N594)', async () => {
    const c = await startCycle('Header filters');
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) ids.push(await order(c, 'filled'));
    const set = (intentId: string, p: string, state: 'filled' | 'canceled') =>
      t.owner.db
        .update(brokerOrders)
        .set({ averagePrice: p, state, ...(state === 'canceled' ? { filledAt: null } : {}) })
        .where(eq(brokerOrders.intentId, intentId));
    await set(ids[0]!, '100', 'filled');
    await set(ids[1]!, '300', 'filled');
    await set(ids[2]!, '200', 'canceled');
    await set(ids[3]!, '300', 'canceled');
    const list = (f: Parameters<typeof listOrders>[1]) =>
      asA((tx) => listOrders(tx, { runtimeId: c.runtimeId, ...f }));
    // A values filter narrows the rows and the counts the pager reads.
    const filled = await list({ cf: { status: { kind: 'values', values: ['filled'] } }, limit: 1 });
    expect(filled.counts.all).toBe(2);
    expect(filled.orders).toHaveLength(1);
    // A number range on Entry price, then two sorts: price high to low, status for ties
    // (in the order states run in: filled before canceled).
    const ranged = await list({
      cf: { entryPrice: { kind: 'number', min: 150 } },
      sort: 'entryPrice',
      dir: 'desc',
      sort2: 'status',
      dir2: 'asc',
    });
    expect(ranged.orders.map((o) => [o.averagePrice, o.state])).toEqual([
      ['300', 'filled'],
      ['300', 'canceled'],
      ['200', 'canceled'],
    ]);
    // No fill date: the canceled ones.
    const unfilled = await list({ cf: { filledAt: { kind: 'date', blank: true } } });
    expect(unfilled.counts.all).toBe(2);
    expect(unfilled.orders.every((o) => o.filledAt === null)).toBe(true);
    // A column's values cover every order the other filters keep, not one page,
    // and leave out the column's own filter.
    const values = await asA((tx) =>
      listOrderValues(
        tx,
        { runtimeId: c.runtimeId, cf: { status: { kind: 'values', values: ['filled'] } } },
        'status',
      ),
    );
    expect(values).toEqual([
      { value: 'canceled', count: 2 },
      { value: 'filled', count: 2 },
    ]);
    const prices = await asA((tx) =>
      listOrderValues(
        tx,
        { runtimeId: c.runtimeId, cf: { status: { kind: 'values', values: ['canceled'] } } },
        'entryPrice',
      ),
    );
    expect(prices.map((v) => [Number(v.value), v.count])).toEqual([
      [200, 1],
      [300, 1],
    ]);
  });

  it('filters by phase and date in the viewer time zone', async () => {
    const exit = await asA((tx) => listOrders(tx, { runtimeId: cycle.runtimeId, phase: 'exit' }));
    expect(exit.counts.all).toBe(0);
    const today = new Date().toISOString().slice(0, 10);
    const inRange = await asA((tx) =>
      listOrders(tx, { runtimeId: cycle.runtimeId, from: today, to: today, timeZone: 'UTC' }),
    );
    expect(inRange.counts.all).toBe(2);
    const before = await asA((tx) =>
      listOrders(tx, { runtimeId: cycle.runtimeId, to: '2020-01-01', timeZone: 'UTC' }),
    );
    expect(before.counts.all).toBe(0);
  });

  it('lists legs waiting on timing as scheduled, with their planned leg', async () => {
    const c = await startCycle('Scheduled');
    await asA((tx) =>
      tx.insert(scheduledActions).values({
        userId: userA,
        runtimeId: c.runtimeId,
        cycleId: c.cycleId,
        kind: 'submit_leg',
        phase: 'entry',
        legId: 'buy',
        dueAt: new Date(Date.now() + 300_000),
        dedupeKey: `test:${c.cycleId}`,
      }),
    );
    const list = await asA((tx) => listOrders(tx, { runtimeId: c.runtimeId, view: 'scheduled' }));
    expect(list.orders).toEqual([]);
    expect(list.counts.scheduled).toBe(1);
    expect(list.scheduled[0]).toMatchObject({
      strategyName: 'Scheduled',
      legLabel: 'Buy A',
      symbol: 'DEMO-A',
      side: 'buy',
      phase: 'entry',
    });
  });

  it('names each strategy with its own S number (N246)', async () => {
    const c = await startCycle('Numbered');
    const number = await asA((tx) => issueLabNumber(tx, c.strategyId));
    expect(number).toMatch(/^S\d{5,}-[A-Z]{2}$/);
    const id = await order(c, 'filled');
    const list = await asA((tx) => listOrders(tx, { runtimeId: c.runtimeId }));
    expect(list.orders[0]).toMatchObject({ strategyName: 'Numbered', strategyNumber: number });
    expect(await asA((tx) => getOrderDetail(tx, id))).toMatchObject({ strategyNumber: number });
    const [p] = await asA((tx) => listPositions(tx, { runtimeId: c.runtimeId }));
    expect(p).toMatchObject({ strategyNumber: number });
    const status = await asA((tx) => getExecutionStatus(tx));
    expect(status.runtimes.find((r) => r.id === c.runtimeId)).toMatchObject({
      strategyNumber: number,
    });
  });

  it('gives each run its money as Performance does (N543)', async () => {
    const c = await startCycle('Money');
    await order(c, 'filled');
    const status = await asA((tx) => getExecutionStatus(tx));
    const run = status.runtimes.find((r) => r.id === c.runtimeId);
    expect(run).toBeDefined();
    if (!run) return;
    expect(Number(run.startingCapital)).toBeGreaterThan(0);
    expect(Number(run.holdingsValue) + Number(run.cash)).toBeCloseTo(Number(run.equity), 2);
    // The filled holding has no price anywhere yet (no valuation, no broker
    // report), so its Gain % is unknown, not a figure off a guessed value (N738).
    expect(run.gainPct).toBeNull();
  });

  it('lists stopped runs a page at a time, newest stop first (brief v0.2 §3.6)', async () => {
    const first = await startCycle('Stopped first');
    const second = await startCycle('Stopped second');
    const running = await startCycle('Still running');
    await asA((tx) => stopRuntime(tx, userA, first.strategyId));
    await asA((tx) =>
      tx
        .update(strategyRuntimes)
        .set({ stoppedAt: new Date(Date.now() - 60_000) })
        .where(eq(strategyRuntimes.id, first.runtimeId)),
    );
    await asA((tx) => stopRuntime(tx, userA, second.strategyId));
    // The execution status still leaves them out (no working orders).
    const status = await asA((tx) => getExecutionStatus(tx));
    expect(status.runtimes.map((r) => r.id)).not.toContain(first.runtimeId);
    expect(status.runtimes.map((r) => r.id)).toContain(running.runtimeId);

    const all = await asA((tx) => listStoppedRuns(tx, { limit: 50, offset: 0 }));
    const ids = all.runtimes.map((r) => r.id);
    expect(ids).not.toContain(running.runtimeId);
    expect(ids.indexOf(second.runtimeId)).toBeLessThan(ids.indexOf(first.runtimeId));
    expect(all.runtimes.every((r) => r.status === 'stopped')).toBe(true);
    expect(all.total).toBe(ids.length);

    const page2 = await asA((tx) => listStoppedRuns(tx, { limit: 1, offset: 1 }));
    expect(page2.total).toBe(all.total);
    expect(page2.runtimes.map((r) => r.id)).toEqual([ids[1]]);

    const one = await asA((tx) =>
      listStoppedRuns(tx, { strategyId: first.strategyId, limit: 50, offset: 0 }),
    );
    expect(one).toMatchObject({ total: 1, runtimes: [{ id: first.runtimeId }] });
    const options = await asA((tx) =>
      listStoppedRuns(tx, { type: 'options', limit: 50, offset: 0 }),
    );
    expect(options.runtimes.map((r) => r.id)).not.toContain(first.runtimeId);
    // Tenancy: another member sees none of A's stopped runs.
    const other = await as(userB, (tx) => listStoppedRuns(tx, { limit: 50, offset: 0 }));
    expect(other.runtimes.map((r) => r.id)).not.toContain(first.runtimeId);
  });

  it("counts the run's cycles by outcome (N280)", async () => {
    const c = await startCycle('Counted');
    await asA(async (tx) => {
      const rows = (
        [
          ['closed', 2],
          ['closed', 3],
          ['open', 4],
          ['exit_working', 5],
          ['aborted', 6],
          ['aborted', 7],
          ['aborted', 8],
        ] as const
      ).map(([status, seq]) => ({
        userId: userA,
        runtimeId: c.runtimeId,
        seq,
        status,
        entryTriggeredAt: new Date(),
        closedAt: status === 'closed' || status === 'aborted' ? new Date() : null,
        // The worker's own figure is not what Execution shows any more (brief v0.2 §3.4).
        realizedPnl: status === 'closed' ? '999' : null,
        state: newCycleState(Date.now()),
      }));
      return tx
        .insert(strategyCycles)
        .values(rows)
        .returning({ id: strategyCycles.id, seq: strategyCycles.seq });
    }).then(async (rows) => {
      const id = (seq: number) => rows.find((r) => r.seq === seq)?.id as string;
      // Two completed cycles from the ledger: one gain (+12.50), one loss (−4.25), net of fees.
      await roundTrip(c, id(2), { buy: '100', sell: '101.30', fee: '0.25' });
      await roundTrip(c, id(3), { buy: '100', sell: '99.625', fee: '0.25' });
      // Cycle 4 holds its lots.
      await roundTrip(c, id(4), { buy: '100', sell: null });
    });
    const status = await asA((tx) => getExecutionStatus(tx));
    const run = status.runtimes.find((r) => r.id === c.runtimeId);
    // Cycle 1 from startCycle is still working its Entry.
    expect(run?.cycles).toEqual({
      completed: 2,
      active: 2,
      rejected: 3,
      entering: 1,
    });
    expect(Number(run?.realizedPnl)).toBeCloseTo(8.25);
    expect(run?.wins).toBe(1);
    expect(run?.machine).toBe(false);
    expect(run?.lastEntryAt).not.toBeNull();
  });

  it('counts Completed, Rejected, Realized P/L and wins over every run of the strategy (N677)', async () => {
    // The first run won once, then was stopped; the second run lost once.
    const first = await startCycle('Two runs');
    await roundTrip(first, first.cycleId, { buy: '100', sell: '102', fee: '0' });
    await asA((tx) =>
      tx
        .update(strategyRuntimes)
        .set({ status: 'stopped', stoppedAt: new Date() })
        .where(eq(strategyRuntimes.id, first.runtimeId)),
    );
    const second = await asA(async (tx) => {
      const [runtime] = await tx
        .insert(strategyRuntimes)
        .values({
          userId: userA,
          strategyId: first.strategyId,
          versionId: first.versionId,
          accountId: (await tx.select({ id: tradingAccounts.id }).from(tradingAccounts))[0]!.id,
          startedBy: userA,
        })
        .returning();
      const [cycle] = await tx
        .insert(strategyCycles)
        .values({
          userId: userA,
          runtimeId: runtime!.id,
          seq: 1,
          entryTriggeredAt: new Date(),
          state: newCycleState(Date.now()),
        })
        .returning();
      await tx.insert(strategyCycles).values({
        userId: userA,
        runtimeId: runtime!.id,
        seq: 2,
        status: 'aborted',
        entryTriggeredAt: new Date(),
        closedAt: new Date(),
        state: newCycleState(Date.now()),
      });
      return { ...first, runtimeId: runtime!.id, cycleId: cycle!.id };
    });
    await roundTrip(second, second.cycleId, { buy: '100', sell: '99', fee: '0' });

    const run = (await asA((tx) => getExecutionStatus(tx))).runtimes.find(
      (r) => r.id === second.runtimeId,
    );
    // This run's own figures stay as they were...
    expect(run?.cycles).toMatchObject({ completed: 1, rejected: 1 });
    expect(run?.wins).toBe(0);
    expect(run?.realizedPnl).toBe('-10.00');
    // ...and the track record covers both runs.
    expect(run?.allRuns).toEqual({
      runs: 2,
      completed: 2,
      rejected: 1,
      wins: 1,
      realizedPnl: '10.00',
    });
    const done = await asA((tx) => getRunDetail(tx, second.runtimeId, 'all_completed'));
    expect(done.totalCycles).toBe(2);
    expect(done.cycles.map((c) => c.realizedPnl).sort()).toEqual(['-10.00', '20.00']);
    expect(new Set(done.orders.map((o) => o.cycleId))).toEqual(
      new Set([first.cycleId, second.cycleId]),
    );
    const rejected = await asA((tx) => getRunDetail(tx, second.runtimeId, 'all_rejected'));
    expect(rejected.totalCycles).toBe(1);
    // The run-only kind still reads one run.
    const own = await asA((tx) => getRunDetail(tx, second.runtimeId, 'completed'));
    expect(own.totalCycles).toBe(1);
  });

  it('reads completion from the ledger, not the cycle row (brief v0.2 §3.5, F1/F3)', async () => {
    const c = await startCycle('Ledger outcome');
    // F1: the worker left the cycle open (a stopped Wheel), but every lot has closed.
    await asA((tx) =>
      tx.update(strategyCycles).set({ status: 'open' }).where(eq(strategyCycles.id, c.cycleId)),
    );
    await roundTrip(c, c.cycleId, { buy: '15.33', sell: '14.35', fee: '0.04' });
    // F3: the worker closed the cycle (a finished transition) while its lots are held.
    const [held] = await asA((tx) =>
      tx
        .insert(strategyCycles)
        .values({
          userId: userA,
          runtimeId: c.runtimeId,
          seq: 2,
          status: 'closed',
          entryTriggeredAt: new Date(),
          closedAt: new Date(),
          state: newCycleState(Date.now()),
        })
        .returning({ id: strategyCycles.id }),
    );
    await roundTrip(c, held!.id, { buy: '43.32', sell: null });
    const run = (await asA((tx) => getExecutionStatus(tx))).runtimes.find(
      (r) => r.id === c.runtimeId,
    );
    expect(run?.cycles).toEqual({ completed: 1, active: 1, rejected: 0, entering: 0 });
    expect(run?.realizedPnl).toBe('-9.88');
    expect(run?.wins).toBe(0);
    const done = await asA((tx) => getRunDetail(tx, c.runtimeId, 'completed'));
    expect(done.cycles).toMatchObject([
      { seq: 1, status: 'open', outcome: 'completed', realizedPnl: '-9.88' },
    ]);
    expect(done.cycles[0]?.closedAt).not.toBeNull();
    const active = await asA((tx) => getRunDetail(tx, c.runtimeId, 'active'));
    expect(active.cycles).toMatchObject([
      { seq: 2, status: 'closed', outcome: 'active', realizedPnl: null },
    ]);
  });

  it("records each closed cycle's ending from stored evidence (brief v0.2 §3.2)", async () => {
    const ending = async (exit: Partial<OrderIntent>, exitReason?: string) => {
      const c = await startCycle(`Ending ${exit.source ?? 'strategy'} ${exitReason ?? ''}`);
      if (exitReason)
        await asA((tx) =>
          tx
            .update(strategyCycles)
            .set({ state: { ...newCycleState(Date.now()), exitReason } })
            .where(eq(strategyCycles.id, c.cycleId)),
        );
      await roundTrip(c, c.cycleId, { buy: '100', sell: '101', fee: '0.05', exit });
      const [trade] = await asA((tx) => listCycleTrades(tx, { runtimeIds: [c.runtimeId] }));
      return trade;
    };
    // F1: the owner's close after the stop.
    const manual = await ending({ source: 'user' });
    expect(manual?.ending).toMatchObject({ code: 'manual', label: 'Closed by you' });
    expect(manual).toMatchObject({ daysHeld: expect.any(Number), net: '9.90' });
    expect(manual?.legs[0]).toMatchObject({ cost: '1000.00', proceeds: '1010.00' });
    expect(manual?.runStartedAt).toEqual(expect.any(String));
    // F2: a safety close reads its reason, not its source.
    const reason = safetyCloseReason({ kind: 'strategy_trailing_stop' });
    const safety = await ending({ source: 'system', closeReason: reason });
    expect(safety?.ending).toEqual({
      code: 'strategy_trailing_stop',
      label: 'Trailing stop (whole strategy)',
      detail: reason,
    });
    // The cycle's own Exit reason, and none at all.
    expect((await ending({}, 'time_stop'))?.ending).toMatchObject({ code: 'time_stop' });
    expect((await ending({}))?.ending).toMatchObject({
      code: 'not_recorded',
      label: 'Not recorded',
    });
  });

  it("counts a stopped run's no-fill cycle as neither Active nor Completed (Yong, 2026-12-04)", async () => {
    // The second S00075-ED row: a Wheel run stopped before anything filled; its one cycle stays open.
    const c = await startCycle('Stopped, nothing filled');
    await asA((tx) =>
      tx.update(strategyCycles).set({ status: 'open' }).where(eq(strategyCycles.id, c.cycleId)),
    );
    const before = (await asA((tx) => getExecutionStatus(tx))).runtimes.find(
      (r) => r.id === c.runtimeId,
    );
    expect(before?.cycles).toEqual({ completed: 0, active: 1, rejected: 0, entering: 0 });
    await asA((tx) => stopRuntime(tx, userA, c.strategyId));
    const [run] = (
      await asA((tx) =>
        listStoppedRuns(tx, { runtimeId: c.runtimeId, limit: 50, offset: 0 }, '2026-12-04'),
      )
    ).runtimes;
    expect(run?.cycles).toEqual({ completed: 0, active: 0, rejected: 0, entering: 0 });
    expect(run?.realizedPnl).toBe('0.00');
  });

  it('tells an options cycle as a trade story from its fills and stored records (brief v0.2 §4, F1)', async () => {
    const c = await startCycle('Options story');
    const [opt] = await t.owner.db
      .insert(instruments)
      .values({
        assetClass: 'option',
        symbol: 'DEMOA261231P00741000',
        venue: 'OPRA',
        currency: 'USD',
        displayName: 'DEMO-A 741 put',
        tickSize: '0.01',
        multiplier: '100',
        underlyingId: demoA,
        expiry: '2026-12-31',
        strike: '741',
        optionRight: 'put',
      })
      .returning();
    const put = opt!.id;
    const words = 'DEMO-A 741 put, expiring Thu Dec 31';
    const steps = [
      {
        at: '2026-12-01T15:00:53Z',
        price: '15.33',
        intent: {
          side: 'sell_short',
          direction: 'sell',
          optionDetail: {
            underlying: 'DEMO-A',
            contract: 'DEMOA261231P00741000',
            words,
            sold: { kind: 'cash_secured_put', maxLoss: '72570.00', buyingPower: '74100.00' },
            underlyingPrice: { price: '700.00', at: '2026-12-01T15:00:50Z', source: 'alpaca' },
            ivPercentile: { value: '41.2', asOf: '2026-11-30' },
          },
        },
      },
      {
        at: '2026-12-01T18:40:05Z',
        price: '14.35',
        intent: {
          phase: 'exit',
          side: 'buy_to_cover',
          direction: 'buy',
          optionDetail: {
            underlying: 'DEMO-A',
            contract: 'DEMOA261231P00741000',
            words,
            underlyingPrice: { price: '707.00', at: '2026-12-01T18:40:01Z', source: 'alpaca' },
          },
        },
      },
    ] as const;
    for (const step of steps)
      await asA(async (tx) => {
        const { intentId } = await recordOrderIntent(
          tx,
          userA,
          intentFor(c, {
            instrumentId: put,
            quantity: '1',
            ...step.intent,
          } as Partial<OrderIntent>),
        );
        await markOrderSubmitted(tx, intentId, `paper-${intentId}`);
        await applyBrokerUpdates(tx, intentId, [
          { ...update(`ack-${intentId}`, 'accepted'), at: step.at },
          {
            ...update(`fill-${intentId}`, 'fill', {
              fill: { quantity: '1', price: step.price, fee: '0.04' },
            }),
            at: step.at,
          },
        ]);
      });
    const [trade] = await asA((tx) => listCycleTrades(tx, { runtimeIds: [c.runtimeId] }));
    expect(trade).toMatchObject({ net: '97.92', returnPct: '6.39' });
    expect(trade?.option).toEqual({
      underlying: 'DEMO-A',
      structure: 'Cash-secured put',
      dteAtEntry: 30,
      kind: 'credit',
      entryNet: '1533.00',
      exitNet: '-1435.00',
      maxLoss: '72570.00',
      maxLossBasis: 'order_time',
      cashSetAside: '74100.00',
      underlyingAtEntry: { price: '700.00', at: '2026-12-01T15:00:50Z', source: 'alpaca' },
      underlyingAtExit: { price: '707.00', at: '2026-12-01T18:40:01Z', source: 'alpaca' },
      underlyingMovePct: '1.00',
      ivPercentileAtEntry: { value: '41.2', asOf: '2026-11-30' },
    });
    // A stock cycle tells no options story.
    const s = await startCycle('Stock, no story');
    await roundTrip(s, s.cycleId, { buy: '100', sell: '101' });
    const [stock] = await asA((tx) => listCycleTrades(tx, { runtimeIds: [s.runtimeId] }));
    expect(stock?.option).toBeNull();
  });

  it('gives an open trade no realised figures and flags state-machine trades (brief v0.2 §3.5, F4)', async () => {
    const c = await startCycle('Open trade figures');
    await roundTrip(c, c.cycleId, { buy: '50', sell: null });
    const [trade] = await asA((tx) => listCycleTrades(tx, { runtimeIds: [c.runtimeId] }));
    expect(trade).toMatchObject({
      net: null,
      gross: null,
      fees: null,
      returnPct: null,
      machine: false,
    });
    expect(trade?.legs[0]).toMatchObject({ net: null });

    const machine = {
      form: 'state_machine',
      machineVersion: 1,
      trade: { kind: 'signals', instrumentIds: [demoA] },
      machine: {
        states: [
          { id: 'NORMAL', name: 'Normal', targets: [{ instrumentId: demoA, weightPct: '99' }] },
          { id: 'CASH', name: 'Cash', targets: [] },
        ],
        rows: [{ id: 'r1', outcome: { kind: 'go', stateId: 'NORMAL' } }],
      },
      execution: { ...DEFAULT_MACHINE_EXECUTION },
      risk: { ...DEFAULT_MACHINE_RISK },
    };
    const m = await startCycle('Machine trades', machine as unknown as StrategyDefinition);
    await roundTrip(m, m.cycleId, { buy: '100', sell: '90', fee: '0' });
    const [mt] = await asA((tx) => listCycleTrades(tx, { runtimeIds: [m.runtimeId] }));
    expect(mt).toMatchObject({ machine: true, net: '-100.00' });
    const run = (await asA((tx) => getExecutionStatus(tx))).runtimes.find(
      (r) => r.id === m.runtimeId,
    );
    expect(run?.machine).toBe(true);
  });

  it('lists the cycles and orders behind each figure of a run (N305)', async () => {
    const c = await startCycle('Detailed');
    const [two] = await asA(async (tx) =>
      tx
        .insert(strategyCycles)
        .values({
          userId: userA,
          runtimeId: c.runtimeId,
          seq: 2,
          status: 'closed',
          entryTriggeredAt: new Date(),
          closedAt: new Date(),
          realizedPnl: '15.75',
          state: newCycleState(Date.now()),
        })
        .returning({ id: strategyCycles.id }),
    );
    // Net 15.25 after 0.50 of fees: the ledger's figure, not the worker's 15.75 (§3.4).
    await roundTrip(c, two!.id, {
      buy: '100',
      sell: '101.575',
      fee: '0.25',
      at: new Date(Date.now() - 60_000).toISOString(),
    });
    const workingId = await order(c, 'working');
    const filledId = await order(c, 'filled');
    await asA(async (tx) => {
      await tx.insert(strategyCycles).values([
        {
          userId: userA,
          runtimeId: c.runtimeId,
          seq: 3,
          status: 'aborted',
          entryTriggeredAt: new Date(),
          closedAt: new Date(),
          note: 'refused by a risk limit',
          state: newCycleState(Date.now()),
        },
      ]);
    });
    const detail = (kind: 'working' | 'completed' | 'active' | 'rejected' | 'entering') =>
      asA((tx) => getRunDetail(tx, c.runtimeId, kind));

    const working = await detail('working');
    expect(working.totalCycles).toBe(1);
    expect(working.orders.map((o) => o.id)).toEqual([workingId]);

    const entering = await detail('entering');
    expect(entering.cycles.map((x) => x.seq)).toEqual([1]);
    expect(entering.orders.map((o) => o.id).sort()).toEqual([workingId, filledId].sort());
    // An equity run is no options process; cycle 1's fill leaves it holding (N482).
    expect(entering.process).toBe(false);
    expect(entering.cycles[0]?.holding).toBe(true);

    const completed = await detail('completed');
    expect(completed.cycles).toMatchObject([
      {
        seq: 2,
        status: 'closed',
        outcome: 'completed',
        realizedPnl: '15.25',
        fees: '0.50',
        returnPct: '1.53',
      },
    ]);
    expect(completed.orders).toHaveLength(2);
    expect(completed.cycles[0]?.holding).toBe(false);

    const rejectedRun = await detail('rejected');
    expect(rejectedRun.cycles).toMatchObject([{ seq: 3, note: 'refused by a risk limit' }]);
    expect((await detail('active')).totalCycles).toBe(0);

    await expectOrderError(
      as(userB, (tx) => getRunDetail(tx, c.runtimeId, 'completed')),
      'not_found',
    );
  });

  it('counts cycles completed today and lists them with their orders (N326)', async () => {
    const c = await startCycle('Today run');
    const today = '2026-11-20';
    const at = (iso: string) => new Date(iso);
    await asA(async (tx) => {
      await tx.insert(strategyCycles).values(
        (
          [
            // Closed today at 10:00 and 15:59 New York time.
            [2, 'closed', '2026-11-20T15:00:00Z', '5.00'],
            [3, 'closed', '2026-11-20T20:59:00Z', '-2.00'],
            // Closed the day before, and at 7:30 pm New York the evening before (UTC next day).
            [4, 'closed', '2026-11-19T16:00:00Z', '9.00'],
            [5, 'closed', '2026-11-20T00:30:00Z', '1.00'],
            // Still holding a position.
            [6, 'open', null, null],
            // Rejected today, and rejected the day before (N329).
            [7, 'aborted', '2026-11-20T15:30:00Z', null],
            [8, 'aborted', '2026-11-19T15:30:00Z', null],
          ] as const
        ).map(([seq, status, closedAt, pnl]) => ({
          userId: userA,
          runtimeId: c.runtimeId,
          seq,
          status,
          entryTriggeredAt: at('2026-11-19T15:00:00Z'),
          closedAt: closedAt ? at(closedAt) : null,
          realizedPnl: pnl,
          state: newCycleState(Date.now()),
        })),
      );
    });
    // The ledger decides when each closed (§3.5): the last fill of its lots.
    const ids = await asA((tx) =>
      tx
        .select({
          id: strategyCycles.id,
          seq: strategyCycles.seq,
          closedAt: strategyCycles.closedAt,
        })
        .from(strategyCycles)
        .where(eq(strategyCycles.runtimeId, c.runtimeId)),
    );
    for (const r of ids) {
      if (r.seq >= 2 && r.seq <= 5 && r.closedAt)
        await roundTrip(c, r.id, { buy: '100', sell: '100.5', at: r.closedAt.toISOString() });
      if (r.seq === 6) await roundTrip(c, r.id, { buy: '100', sell: null });
    }
    const status = await asA((tx) => getExecutionStatus(tx, today));
    expect(status.todaySession).toBe(today);
    const run = status.runtimes.find((r) => r.id === c.runtimeId);
    expect(run?.completedToday).toBe(2);
    expect(run?.rejectedToday).toBe(1);
    expect(run?.cycles.rejected).toBe(2);
    expect(run?.cycles.completed).toBe(4);
    // No valuations stored for this run: today's return is zero with no %.
    expect(run?.today).toEqual({ pnl: '0.00', realized: '0.00', unrealized: '0.00', pct: null });

    const done = await asA((tx) => getRunDetail(tx, c.runtimeId, 'completed_today', today));
    expect(done.cycles.map((x) => x.seq)).toEqual([3, 2]);
    const refused = await asA((tx) => getRunDetail(tx, c.runtimeId, 'rejected_today', today));
    expect(refused.cycles.map((x) => x.seq)).toEqual([7]);
    const behind = await asA((tx) => getRunDetail(tx, c.runtimeId, 'today', today));
    expect(behind.cycles.map((x) => x.seq)).toEqual([6, 3, 2]);
  });

  it('prices the instruments of open Orders and shows the last price (N330)', async () => {
    const before = await asA((tx) => listOrders(tx));
    expect(before.orders.length).toBeGreaterThan(0);
    expect(before.orders.every((o) => o.lastPrice === null)).toBe(true);

    // Orders not open: the worker is not asked for its instruments.
    expect((await watchListDemand(t.worker.db, 30)).some((d) => d.userId === userA)).toBe(false);
    await asA((tx) => touchOrderPriceView(tx, userA));
    const demand = await watchListDemand(t.worker.db, 30);
    expect(demand.filter((d) => d.userId === userA).map((d) => d.symbol)).toContain('DEMO-A');
    expect(demand.some((d) => d.userId === userB)).toBe(false);

    await saveWatchQuotes(t.worker.db, [
      {
        symbol: 'DEMO-A',
        last: 101.25,
        prevClose: 100,
        priceAt: new Date('2026-11-23T16:00:00Z'),
        daily: false,
        source: 'test',
      },
    ]);
    const after = await asA((tx) => listOrders(tx));
    const demo = after.orders.filter((o) => o.symbol === 'DEMO-A');
    expect(demo.length).toBeGreaterThan(0);
    expect(demo.every((o) => o.lastPrice === 101.25)).toBe(true);
    expect(demo[0]?.lastPriceAt).toBe('2026-11-23T16:00:00.000Z');

    // Closing Orders for a while drops it from the demand again.
    await t.ownerSql`update order_price_view set viewed_at = now() - interval '5 minutes' where user_id = ${userA}`;
    expect((await watchListDemand(t.worker.db, 30)).some((d) => d.userId === userA)).toBe(false);
  });

  it('shows another user nothing', async () => {
    const list = await as(userB, (tx) => listOrders(tx));
    expect(list.counts.all).toBe(0);
    await expectOrderError(
      as(userB, (tx) => getOrderDetail(tx, filled)),
      'not_found',
    );
  });
});

describe('order detail', () => {
  it('has the timeline, fills and the rule the order came from', async () => {
    const d = await asA((tx) => getOrderDetail(tx, filled));
    expect(d.timeline.map((e) => [e.source, e.toState])).toEqual([
      ['app', 'ready'],
      ['app', 'submitted'],
      ['broker', 'acknowledged'],
      ['broker', 'filled'],
    ]);
    expect(d.timeline[0]!.kind).toBe('risk_check');
    expect(d.fills).toEqual([expect.objectContaining({ quantity: '10', price: '100' })]);
    expect(d.sourceRule.plannedOrder).toMatchObject({ id: 'buy', legLabel: 'Buy A' });
    expect(d.sourceRule.trigger).toMatchObject({ mode: expect.any(String) });
    expect(d.versionNo).toBe(1);
    expect(d.idempotencyKey).toMatch(/^tm1-/);
    // N523: a leg-based order has no machine decision; its rows stay as they were.
    expect(d.decision).toBeNull();
  });

  it('opens a state-machine Rebalance order that is not sent yet (O-026)', async () => {
    // A state-machine definition has no entry/exit legs; its rebalance legs
    // are `seq:instrument` ids. Reading the detail used to throw.
    const machine = {
      form: 'state_machine',
      machineVersion: 1,
      trade: { kind: 'signals', instrumentIds: [demoA] },
      machine: {
        states: [
          { id: 'NORMAL', name: 'Normal', targets: [{ instrumentId: demoA, weightPct: '99' }] },
          { id: 'CASH', name: 'Cash', targets: [] },
        ],
        rows: [{ id: 'r1', outcome: { kind: 'go', stateId: 'NORMAL' } }],
      },
      execution: { ...DEFAULT_MACHINE_EXECUTION },
      risk: { ...DEFAULT_MACHINE_RISK },
    };
    const c = await startCycle('Machine detail', machine as unknown as StrategyDefinition);
    const legId = `1:${demoA}`;
    const { intentId } = await asA((tx) =>
      recordOrderIntent(
        tx,
        userA,
        intentFor(c, {
          plannedOrderId: legId,
          legLabel: 'Rebalance to Normal: buy DEMO-A',
          idempotencyKey: idempotencyKey({
            runtimeId: c.runtimeId,
            cycleId: c.cycleId,
            phase: 'entry',
            legId,
            attempt: 1,
          }),
        }),
      ),
    );
    const d = await asA((tx) => getOrderDetail(tx, intentId));
    expect(d.state).toBe('ready');
    expect(d.brokerOrderId).toBeNull();
    expect(d.sourceRule).toEqual({ plannedOrder: null, condition: null, trigger: null });
    expect(d.legLabel).toBe('Rebalance to Normal: buy DEMO-A');
    // No transition carries the cycle yet: the decision says so, it isn't guessed.
    expect(d.decision).toMatchObject({ machine: { form: 'state_machine' }, transition: null });

    // N523: a Start transition on the order's cycle, with how the replay entered its state.
    const why = [{ id: 'c1', truth: true, left: '36.2', right: '35' }];
    await asA((tx) =>
      insertTransition(tx, {
        userId: userA,
        runtimeId: c.runtimeId,
        seq: 1,
        kind: 'start',
        cycleId: c.cycleId,
        decidedOn: '2026-11-30',
        fromStateId: null,
        toStateId: 'NORMAL',
        rowId: null,
        why: [],
        entered: { on: '2026-11-05', fromStateId: 'CASH', rowId: 'r1', why },
        outcome: 'rebalancing',
      }),
    );
    const withStart = await asA((tx) => getOrderDetail(tx, intentId));
    expect(withStart.decision!.transition).toEqual({
      seq: 1,
      kind: 'start',
      decidedOn: '2026-11-30',
      fromStateId: null,
      toStateId: 'NORMAL',
      rowId: null,
      why: [],
      entered: { on: '2026-11-05', fromStateId: 'CASH', rowId: 'r1', why },
      outcome: 'rebalancing',
      rounds: 1,
      completedOn: null,
    });
  });

  it('gives a switch order its stored row and values, and an old Start none (N523)', async () => {
    const machine = {
      form: 'state_machine',
      machineVersion: 1,
      trade: { kind: 'signals', instrumentIds: [demoA] },
      machine: {
        states: [
          { id: 'NORMAL', name: 'Normal', targets: [{ instrumentId: demoA, weightPct: '99' }] },
          { id: 'CASH', name: 'Cash', targets: [] },
        ],
        rows: [{ id: 'r1', outcome: { kind: 'go', stateId: 'NORMAL' } }],
      },
      execution: { ...DEFAULT_MACHINE_EXECUTION },
      risk: { ...DEFAULT_MACHINE_RISK },
    };
    const read = async (kind: 'start' | 'switch', attempt: number) => {
      const c = await startCycle(`Machine ${kind}`, machine as unknown as StrategyDefinition);
      const legId = `${attempt}:${demoA}`;
      await asA((tx) =>
        insertTransition(tx, {
          userId: userA,
          runtimeId: c.runtimeId,
          seq: 1,
          kind,
          cycleId: c.cycleId,
          decidedOn: '2026-12-01',
          fromStateId: kind === 'start' ? null : 'CASH',
          toStateId: 'NORMAL',
          rowId: kind === 'start' ? null : 'r1',
          why: kind === 'start' ? [] : [{ id: 'c1', truth: true, left: '1', right: '0' }],
          outcome: 'rebalancing',
        }),
      );
      const { intentId } = await asA((tx) =>
        recordOrderIntent(
          tx,
          userA,
          intentFor(c, {
            plannedOrderId: legId,
            attempt,
            legLabel: 'Rebalance to Normal: buy DEMO-A',
            idempotencyKey: idempotencyKey({
              runtimeId: c.runtimeId,
              cycleId: c.cycleId,
              phase: 'entry',
              legId,
              attempt,
            }),
          }),
        ),
      );
      return asA((tx) => getOrderDetail(tx, intentId));
    };
    const sw = await read('switch', 1);
    expect(sw.decision!.transition).toMatchObject({
      kind: 'switch',
      fromStateId: 'CASH',
      toStateId: 'NORMAL',
      rowId: 'r1',
      why: [{ id: 'c1', truth: true, left: '1', right: '0' }],
      entered: null,
    });
    // A Start row written before N523 has no entering switch: null, not a guess.
    const old = await read('start', 2);
    expect(old.attempt).toBe(2);
    expect(old.decision!.transition).toMatchObject({ kind: 'start', rowId: null, entered: null });
  });
});

describe('manual cancel', () => {
  it('records the request as the person’s, and refuses orders that are done', async () => {
    const d = await asA((tx) => cancelOrderByUser(tx, userA, working));
    expect(d.cancelRequested).toBe(true);
    expect(d.timeline.at(-1)).toMatchObject({ source: 'user', kind: 'cancel_requested' });
    await expectOrderError(
      asA((tx) => cancelOrderByUser(tx, userA, filled)),
      'invalid_state',
    );
    const audit = await asA((tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.resourceId, working)),
    );
    expect(audit.map((a) => a.action)).toContain('order.cancel_requested');
  });
});

describe('positions and manual close', () => {
  it('derives holdings from fills and closes them only once the strategy is stopped', async () => {
    const c = await startCycle('Holder');
    await order(c, 'filled');
    const [p] = await asA((tx) => listPositions(tx, { runtimeId: c.runtimeId }));
    expect(p).toMatchObject({
      symbol: 'DEMO-A',
      quantity: '10',
      averageCost: '100',
      runtimeStatus: 'running',
      closing: false,
      lastClose: null,
    });

    await expectOrderError(
      asA((tx) => closePositions(tx, userA, { runtimeId: c.runtimeId })),
      'invalid_state',
    );
    await asA((tx) => stopRuntime(tx, userA, c.strategyId));
    expect(await asA((tx) => closePositions(tx, userA, { runtimeId: c.runtimeId }))).toEqual({
      orders: 1,
    });
    const closes = await asA((tx) => listOrders(tx, { runtimeId: c.runtimeId, phase: 'flatten' }));
    expect(closes.orders).toEqual([
      expect.objectContaining({
        source: 'user',
        side: 'sell',
        quantity: '10',
        state: 'ready',
        legLabel: 'Close DEMO-A',
      }),
    ]);
    const [after] = await asA((tx) => listPositions(tx, { runtimeId: c.runtimeId }));
    expect(after!.closing).toBe(true);
    expect(after!.lastClose).toMatchObject({
      state: 'ready',
      reason: null,
      endedAt: null,
      heldForOpen: false,
    });
    await expectOrderError(
      asA((tx) => closePositions(tx, userA, { runtimeId: c.runtimeId })),
      'invalid_state',
    );
    // N827: a close the broker refused says why and when on the position.
    const refusal = 'options market orders are only allowed during market hours';
    await asA((tx) => markOrderFailed(tx, after!.lastClose!.intentId, refusal, { by: 'broker' }));
    const [failed] = await asA((tx) => listPositions(tx, { runtimeId: c.runtimeId }));
    expect(failed!.closing).toBe(false);
    expect(failed!.lastClose).toMatchObject({ state: 'failed', reason: refusal });
    expect(failed!.lastClose!.endedAt).not.toBeNull();
  });
});

describe('positions at their last price (N513)', () => {
  it("shows the valuation's latest mark and the market value, and none before a valuation", async () => {
    const c = await startCycle('Priced');
    await order(c, 'filled');
    const [before] = await asA((tx) => listPositions(tx, { runtimeId: c.runtimeId }));
    expect(before).toMatchObject({ lastPrice: null, marketValue: null, multiplier: '1' });
    // Without a mark, the broker's own price from its last report (options the feed can't price).
    const reported = new Date('2026-12-01T20:55:00Z');
    await asA((tx) =>
      recordBrokerPositions(
        tx,
        before!.accountId,
        [{ instrumentId: demoA, quantity: '10', averageCost: '100', price: '106' }],
        reported,
      ),
    );
    const [fromBroker] = await asA((tx) => listPositions(tx, { runtimeId: c.runtimeId }));
    expect(fromBroker).toMatchObject({
      lastPrice: '106',
      lastPriceAt: reported.toISOString(),
      marketValue: '1060.00',
    });
    const markAt = new Date('2026-12-01T21:00:00Z');
    for (const [day, mark] of [
      ['2026-11-30', '99'],
      ['2026-12-01', '104.5'],
    ] as const)
      await t.owner.db.insert(bookValuations).values({
        userId: userA,
        runtimeId: c.runtimeId,
        accountId: before!.accountId,
        instrumentId: demoA,
        sessionDate: day,
        asOf: new Date(`${day}T21:05:00Z`),
        quantity: '10',
        costBasis: '1000',
        mark,
        markAt: day === '2026-12-01' ? markAt : new Date(`${day}T21:00:00Z`),
        marketValue: String(Number(mark) * 10),
        unrealized: '0',
        realized: '0',
        realizedGross: '0',
        fees: '0',
        openFees: '0',
      });
    const [p] = await asA((tx) => listPositions(tx, { runtimeId: c.runtimeId }));
    expect(p).toMatchObject({
      lastPrice: '104.5',
      lastPriceAt: markAt.toISOString(),
      lastPriceStale: false,
      marketValue: '1045.00',
      // N515: 10 × (104.50 − 100) = +45.00, +4.5% of $1,000 paid.
      unrealized: '45.00',
      unrealizedPct: '4.50',
    });
  });
});

describe('kill switch and resume', () => {
  it('pauses runtimes, blocks resuming until released, and shows in the status', async () => {
    const c = await startCycle('Pausable');
    let status = await asA((tx) => setKillSwitchByUser(tx, userA, true, 'test'));
    expect(status.halted).toMatchObject({ reason: 'test' });
    expect(status.runtimes.find((r) => r.id === c.runtimeId)).toMatchObject({
      status: 'paused',
      pauseReason: 'Kill switch engaged',
    });
    await expectOrderError(
      asA((tx) => resumeRuntimeByUser(tx, userA, c.runtimeId)),
      'invalid_state',
    );
    status = await asA((tx) => setKillSwitchByUser(tx, userA, false));
    expect(status.halted).toBeNull();
    status = await asA((tx) => resumeRuntimeByUser(tx, userA, c.runtimeId));
    expect(status.runtimes.find((r) => r.id === c.runtimeId)?.status).toBe('running');
    expect((await as(userB, (tx) => getExecutionStatus(tx))).runtimes).toEqual([]);
  });
});

describe('change notices', () => {
  it('notify the owning user id when an order changes', async () => {
    const seen: string[] = [];
    const listener = await listenForExecutionChanges(t.appUrl, (id) => seen.push(id));
    try {
      await order(cycle, 'working');
      await expect.poll(() => seen, { timeout: 5_000 }).toContain(userA);
      expect(seen.every((id) => id === userA)).toBe(true);
    } finally {
      await listener.close();
    }
  });
});

describe('notifications (§16.3)', () => {
  it('stores each event once, counts unread, and marks read', async () => {
    const before = (await asA((tx) => listNotifications(tx))).unread;
    for (let i = 0; i < 2; i++) {
      await asA((tx) =>
        notify(tx, {
          userId: userA,
          kind: 'filled',
          title: 'Test notice',
          link: '/orders',
          dedupeKey: 'test:filled',
        }),
      );
    }
    const list = await asA((tx) => listNotifications(tx));
    expect(list.unread).toBe(before + 1);
    expect(list.notifications.filter((n) => n.title === 'Test notice')).toHaveLength(1);
    expect(await asA((tx) => markNotificationsRead(tx, 'all'))).toBe(list.unread);
    expect((await asA((tx) => listNotifications(tx))).unread).toBe(0);
    expect((await as(userB, (tx) => listNotifications(tx))).notifications).toEqual([]);
  });

  it('lets the app change only the read time, and only to in-app links', async () => {
    const error = await asA((tx) =>
      tx.update(notifications).set({ title: 'changed' }).where(eq(notifications.userId, userA)),
    ).then(
      () => undefined,
      (e: unknown) => e as { code?: string; cause?: { code?: string } },
    );
    expect(error?.code ?? error?.cause?.code).toBe('42501');
    await expect(
      asA((tx) =>
        notify(tx, { userId: userA, kind: 'filled', title: 'x', link: 'https://evil.test' }),
      ),
    ).rejects.toThrow();
  });

  it('records order fills and strategy-level events as notifications', async () => {
    const kinds = (await asA((tx) => listNotifications(tx, { limit: 200 }))).notifications.map(
      (n) => n.kind,
    );
    expect(kinds).toContain('filled');
    expect(kinds).toContain('order_rejected');
  });
});

describe('incidents (§8.5, §8.6)', () => {
  it('opens once per subject, pauses what it affects, and is resolved by a person', async () => {
    const c = await startCycle('Incident');
    const input = {
      userId: userA,
      kind: 'repeated_rejects' as const,
      runtimeId: c.runtimeId,
      summary: 'Paused after 3 rejected orders.',
      pause: [c.runtimeId],
    };
    const first = await asA((tx) => openIncident(tx, input));
    const again = await asA((tx) => openIncident(tx, input));
    expect(first.created).toBe(true);
    expect(again).toEqual({ incidentId: first.incidentId, created: false });
    const status = await asA((tx) => getExecutionStatus(tx));
    expect(status.incidents.map((i) => i.id)).toContain(first.incidentId);
    expect(status.runtimes.find((r) => r.id === c.runtimeId)).toMatchObject({
      status: 'paused',
      pauseReason: 'Paused after 3 rejected orders.',
    });
    expect((await as(userB, (tx) => listOpenIncidents(tx))).length).toBe(0);

    await asA((tx) =>
      resolveIncident(tx, {
        userId: userA,
        incidentId: first.incidentId,
        by: 'user',
        note: 'Checked',
      }),
    );
    await expectOrderError(
      asA((tx) => resolveIncident(tx, { userId: userA, incidentId: first.incidentId, by: 'user' })),
      'not_found',
    );
    const audit = await asA((tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.resourceId, first.incidentId)),
    );
    expect(audit.map((a) => a.action).sort()).toEqual(['incident.opened', 'incident.resolved']);
  });
});

describe('order trigger reason (N742)', () => {
  const offPeak = () => ({
    kind: 'position' as const,
    id: 'peak-x',
    field: 'off_peak_pct' as const,
    instrumentId: demoA,
    interval: '1d' as const,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
  });
  function exitDefinition(): StrategyDefinition {
    const def = definition();
    def.exit.condition = {
      kind: 'group',
      id: 'exit-g',
      op: 'or',
      negate: false,
      children: [
        {
          kind: 'comparison',
          id: 'peak-c',
          operator: 'gte',
          left: offPeak(),
          right: { kind: 'constant', id: 'peak-k', value: '8' },
        },
      ],
    };
    return def;
  }

  it('labels an older exit check from the version and borrows the cycle kept closes', async () => {
    const c = await startCycle('Reason (old)', exitDefinition());
    const eventId = await asA((tx) =>
      recordTriggerEvent(tx, {
        userId: userA,
        runtimeId: c.runtimeId,
        cycleId: c.cycleId,
        phase: 'exit',
        dataTime: new Date('2026-12-16T21:00:00Z'),
        evaluatedAt: new Date('2026-12-16T21:05:02Z'),
        result: true,
        qualified: true,
        values: { 'peak-x': '9.1336722847191640978' },
      }),
    );
    await t.ownerSql`update strategy_cycle set exit_trigger_event_id = ${eventId},
      state = state || ${t.ownerSql.json({ peaks: { [demoA]: { peak: '101.0277', close: '91.8' } }, daysHeld: 7 })}
      where id = ${c.cycleId}`;
    await roundTrip(c, c.cycleId, {
      buy: '101.0277',
      sell: '91.8',
      exit: { triggerEventId: eventId },
    });
    const [exitOrder] = await t.ownerSql<{ id: string }[]>`
      select id from order_intent where cycle_id = ${c.cycleId} and phase = 'exit'`;
    const d = await asA((tx) => getOrderDetail(tx, exitOrder!.id));
    const x = d.triggerEvent!.explain!;
    expect(d.triggerEvent!.explainStored).toBe(false);
    expect(x.leaves).toEqual([
      expect.objectContaining({
        measure: 'DEMO-A position off best close since entry %',
        met: true,
      }),
    ]);
    expect(verdictText(x, 'exit')).toBe(
      'Exit fired: DEMO-A position off best close since entry % was 9.13, needed ≥ 8',
    );
    expect(leafCalculation(x.leaves[0]!, x.anchors)).toBe(
      'best close $101.03 → close $91.80 = 9.13% given back',
    );
  });

  it('serves the explanation stored at evaluation, the order instrument first', async () => {
    const c = await startCycle('Reason (stored)', exitDefinition());
    const own = { v: 1, truth: true, leaves: [], anchors: [] };
    const eventId = await asA((tx) =>
      recordTriggerEvent(tx, {
        userId: userA,
        runtimeId: c.runtimeId,
        cycleId: c.cycleId,
        phase: 'exit',
        dataTime: new Date(),
        evaluatedAt: new Date(),
        result: true,
        qualified: true,
        values: {},
        detail: { v: 1, truth: false, leaves: [], anchors: [], byInstrument: { [demoA]: own } },
      }),
    );
    await roundTrip(c, c.cycleId, { buy: '100', sell: '101', exit: { triggerEventId: eventId } });
    const [exitOrder] = await t.ownerSql<{ id: string }[]>`
      select id from order_intent where cycle_id = ${c.cycleId} and phase = 'exit'`;
    const d = await asA((tx) => getOrderDetail(tx, exitOrder!.id));
    expect(d.triggerEvent).toMatchObject({ explainStored: true, explain: own });
  });
});

describe('cycle exit checks (N657)', () => {
  it("lists a cycle's stored Exit when checks newest first, with the rule they read", async () => {
    const c = await startCycle('Exit checks');
    const day = (d: string) => new Date(`${d}T21:00:00Z`);
    await asA(async (tx) => {
      for (const [d, result, qualified] of [
        ['2026-12-07', false, false],
        ['2026-12-08', true, true],
      ] as const) {
        await recordTriggerEvent(tx, {
          userId: userA,
          runtimeId: c.runtimeId,
          cycleId: c.cycleId,
          phase: 'exit',
          dataTime: day(d),
          evaluatedAt: new Date(day(d).getTime() + 5 * 60_000),
          result,
          qualified,
          values: { gain: d === '2026-12-07' ? '7.87' : '8.006' },
        });
      }
      // An entry check of the same cycle is not an exit check.
      await recordTriggerEvent(tx, {
        userId: userA,
        runtimeId: c.runtimeId,
        cycleId: c.cycleId,
        phase: 'entry',
        dataTime: day('2026-12-04'),
        evaluatedAt: day('2026-12-04'),
        result: true,
        qualified: true,
        values: {},
      });
    });

    const out = await asA((tx) => listCycleExitChecks(tx, c.cycleId));
    expect(out.cycleId).toBe(c.cycleId);
    expect(out.condition).toMatchObject({ kind: 'group', op: 'and', children: [] });
    expect(out.more).toBe(false);
    expect(out.checks.map((x) => [x.result, x.fired, x.values['gain']])).toEqual([
      ['true', true, '8.006'],
      ['false', false, '7.87'],
    ]);
    expect(out.checks[0]!.dataTime).toBe(day('2026-12-08').toISOString());

    await expect(as(userB, (tx) => listCycleExitChecks(tx, c.cycleId))).rejects.toThrow(OrderError);
  });
});

describe('strategy entry checks (N750, O-054)', () => {
  it('lists every Entry check of the strategy, also those that entered nothing', async () => {
    const c = await startCycle('Entry checks');
    const day = (d: string) => new Date(`${d}T21:00:00Z`);
    const member = {
      v: 1,
      truth: false,
      leaves: [
        {
          id: 'rsi',
          leftId: 'rsi-l',
          measure: 'RSI(2, 1d) of DEMO-A',
          reading: '23.4',
          operator: 'lt',
          needed: '10',
          threshold: '10',
          met: false,
        },
      ],
      anchors: [],
    };
    await asA(async (tx) => {
      // Before N742: no detail, only values.
      await recordTriggerEvent(tx, {
        userId: userA,
        runtimeId: c.runtimeId,
        phase: 'entry',
        dataTime: day('2026-12-15'),
        evaluatedAt: new Date(day('2026-12-15').getTime() + 5 * 60_000),
        result: false,
        qualified: false,
        values: {},
      });
      await recordTriggerEvent(tx, {
        userId: userA,
        runtimeId: c.runtimeId,
        phase: 'entry',
        dataTime: day('2026-12-17'),
        evaluatedAt: new Date(day('2026-12-17').getTime() + 5 * 60_000),
        result: false,
        qualified: false,
        values: {},
        detail: { v: 1, truth: false, leaves: [], anchors: [], byInstrument: { [demoA]: member } },
      });
      // Exit checks are not entry checks.
      await recordTriggerEvent(tx, {
        userId: userA,
        runtimeId: c.runtimeId,
        cycleId: c.cycleId,
        phase: 'exit',
        dataTime: day('2026-12-16'),
        evaluatedAt: day('2026-12-16'),
        result: false,
        qualified: false,
        values: {},
      });
    });

    const out = await asA((tx) => listStrategyEntryChecks(tx, c.strategyId));
    expect(out.more).toBe(false);
    expect(out.checks.map((x) => [x.dataTime, x.result, x.acted])).toEqual([
      [day('2026-12-17').toISOString(), 'false', false],
      [day('2026-12-15').toISOString(), 'false', false],
    ]);
    expect(out.checks[0]!.explainStored).toBe(true);
    expect(out.checks[0]!.members).toEqual([
      { instrumentId: demoA, symbol: 'DEMO-A', explain: member },
    ]);
    expect(out.checks[1]!.members).toBeNull();
    expect(out.checks[1]!.explainStored).toBe(false);

    const other = await as(userB, (tx) => listStrategyEntryChecks(tx, c.strategyId));
    expect(other.checks).toEqual([]);
  });

  it('lists a Selection close funding in rank order, with misses at the open as met, not funded (N764)', async () => {
    const c = await startCycle('Entry funding');
    const ids = (await t.owner.db.select().from(instruments)).filter((r) =>
      ['DEMO-A', 'DEMO-B', 'DEMO-C'].includes(r.symbol),
    );
    const idOf = (s: string) => ids.find((r) => r.symbol === s)!.id;
    const [a, b, cc] = [idOf('DEMO-A'), idOf('DEMO-B'), idOf('DEMO-C')];
    const at = new Date('2026-12-18T21:05:00Z');
    await asA(async (tx) => {
      const eventId = await recordTriggerEvent(tx, {
        userId: userA,
        runtimeId: c.runtimeId,
        phase: 'entry',
        dataTime: new Date('2026-12-18T21:00:00Z'),
        evaluatedAt: at,
        result: true,
        qualified: true,
        values: {},
        detail: {
          v: 1,
          truth: true,
          leaves: [],
          anchors: [],
          funding: {
            funded: [
              { instrumentId: b, rank: 2 },
              { instrumentId: a, rank: 1 },
            ],
            notFunded: [{ instrumentId: cc, rank: 3, needed: '500', left: '120.5', when: 'close' }],
          },
        },
      });
      // B was funded at the close; at the open's prices it no longer fit.
      await tx.insert(strategyCycles).values({
        userId: userA,
        runtimeId: c.runtimeId,
        seq: 2,
        status: 'aborted',
        closedAt: at,
        entryTriggerEventId: eventId,
        entryTriggeredAt: at,
        state: {
          ...newCycleState(at.getTime()),
          slot: { legId: 'l', instrumentId: b },
          notFunded: { at: at.getTime(), when: 'open', needed: '510', left: '40' },
        },
      });
    });

    const out = await asA((tx) => listStrategyEntryChecks(tx, c.strategyId));
    expect(out.checks[0]!.funding).toEqual({
      funded: [{ instrumentId: a, symbol: 'DEMO-A', rank: 1 }],
      notFunded: [
        { instrumentId: b, symbol: 'DEMO-B', rank: 2, needed: '510', left: '40', when: 'open' },
        {
          instrumentId: cc,
          symbol: 'DEMO-C',
          rank: 3,
          needed: '500',
          left: '120.5',
          when: 'close',
        },
      ],
    });
  });
});
