import { FAKE_ALPACA_DATA_URL, FAKE_ALPACA_TRADING_URL, FakeAlpaca } from '@tm/alpaca/testing';
import {
  claimRuntimes,
  createCredential,
  createFeed,
  createPlatform,
  createStrategy,
  and,
  eq,
  generateCredentialKeyPair,
  listPlatforms,
  provisionWorkspace,
  registerInstrument,
  schema,
  startStrategy,
  updateStrategy,
  validateStoredStrategy,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { createDefinition, type PlannedOrder, type StrategyDefinition } from '@tm/domain';
import { createDemoHistoryProvider, createDemoLiveFeed } from '@tm/market-data';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alpacaBrokerProvider, alpacaProvider } from '../src/alpaca';
import { runBrokerChecks } from '../src/broker-checks';
import type { BrokerRegistry } from '../src/brokers';
import { demoProvider, type ProviderRegistry } from '../src/providers';
import { runRuntimePass, type RuntimeWorkerOptions } from '../src/runtime';
import { WASH_WAIT_MS } from '../src/send-refusals';

/**
 * Orders Alpaca refuses as a potential wash trade (N685, ADR 0188): several
 * runs share one account, and Alpaca refuses a new order while an opposite
 * order in the symbol is working there. The run waits and sends again; an
 * Entry still refused after the wait is noted "Decided, not taken" on its
 * cycle and opens an incident.
 */

let t: TestDatabase;
let userId: string;
let ztsta: string;
const keys = generateCredentialKeyPair();
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Tuesday 2026-10-06, 10:31 in New York: the market is open. */
let clock = Date.parse('2026-10-06T14:31:00Z');
const now = () => new Date(clock);
const fake = new FakeAlpaca({ now, washTrades: true });
const fakeUrls = {
  fetch: fake.fetch,
  fake: { tradingUrl: FAKE_ALPACA_TRADING_URL, dataUrl: FAKE_ALPACA_DATA_URL },
};
const providers: ProviderRegistry = { alpaca: alpacaProvider(fakeUrls) };
const brokers: BrokerRegistry = { alpaca: alpacaBrokerProvider(fakeUrls) };
const as = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

const runtimeOptions = (): RuntimeWorkerOptions => ({
  db: t.worker.db,
  workerId: 'worker-wash',
  history: (at) => createDemoHistoryProvider({ now: at }),
  quotes: (at) => createDemoLiveFeed({ now: at }),
  providers: {
    ...providers,
    demo: demoProvider(
      (at) => createDemoLiveFeed({ now: at }),
      (at) => createDemoHistoryProvider({ now: at }),
    ),
  },
  brokers,
  privateKey: keys.privateKey,
  now,
  logger: quiet,
});

async function pass() {
  const claimed = await claimRuntimes(t.worker.db, 'worker-wash', { leaseSeconds: 30, limit: 10 });
  for (const c of claimed) await runRuntimePass(runtimeOptions(), c.runtimeId, c.userId);
}

/** An order placed on the account outside this run (another run's, or by hand). */
async function placeOutside(body: Record<string, unknown>) {
  const res = await fake.fetch(`${FAKE_ALPACA_TRADING_URL}/v2/orders`, {
    method: 'POST',
    headers: {
      'APCA-API-KEY-ID': fake.credentials.keyId,
      'APCA-API-SECRET-KEY': fake.credentials.secretKey,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ time_in_force: 'day', symbol: 'ZTSTA', ...body }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { id: string };
}

async function cancelOutside(id: string) {
  await fake.fetch(`${FAKE_ALPACA_TRADING_URL}/v2/orders/${id}`, {
    method: 'DELETE',
    headers: {
      'APCA-API-KEY-ID': fake.credentials.keyId,
      'APCA-API-SECRET-KEY': fake.credentials.secretKey,
    },
  });
}

let accountId: string;

async function startBuyer(name: string) {
  const series = {
    kind: 'market' as const,
    instrumentId: ztsta,
    field: 'close' as const,
    interval: '1h' as const,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
    offset: 0,
  };
  const condition = (
    id: string,
    operator: 'gt' | 'lt',
  ): StrategyDefinition['entry']['condition'] => ({
    kind: 'group',
    id: `${id}-g`,
    op: 'and',
    negate: false,
    children: [
      {
        kind: 'comparison',
        id,
        operator,
        left: { ...series, id: `${id}-px` },
        right: { kind: 'constant', id: `${id}-k`, value: '1' },
      },
    ],
  });
  const leg = (id: string, side: PlannedOrder['side']): PlannedOrder => ({
    id,
    legLabel: id,
    instrumentId: ztsta,
    accountId,
    side,
    quantity: { type: 'units', value: '3', rounding: 'down' },
    orderType: 'market',
    timeInForce: 'day',
    timing: { mode: 'immediate' },
  });
  const def = createDefinition();
  def.entry.condition = condition('in', 'gt');
  def.entry.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  def.entry.orders = [leg('Buy ZTSTA', 'buy')];
  def.exit.condition = condition('out', 'lt');
  def.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  def.exit.orders = [leg('Sell ZTSTA', 'close')];
  return as(async (tx) => {
    let s = await createStrategy(tx, userId, { name, definition: def });
    s = await updateStrategy(tx, userId, s.id, {
      rowVersion: s.rowVersion,
      status: 'under_testing',
    });
    const { validation } = await validateStoredStrategy(tx, s.id);
    expect(validation.errors).toEqual([]);
    await startStrategy(tx, userId, s.id, {
      rowVersion: s.rowVersion,
      confirmed: true,
      acknowledgedWarnings: validation.warnings.map((w) => w.code),
    });
    return s.id;
  });
}

const ordersOf = (strategyId: string) =>
  as((tx) =>
    tx
      .select({
        id: schema.orderIntents.id,
        cycleId: schema.orderIntents.cycleId,
        state: schema.brokerOrders.state,
        filled: schema.brokerOrders.filledQuantity,
        reason: schema.brokerOrders.reason,
        brokerOrderId: schema.brokerOrders.brokerOrderId,
      })
      .from(schema.brokerOrders)
      .innerJoin(schema.orderIntents, eq(schema.orderIntents.id, schema.brokerOrders.intentId))
      .innerJoin(
        schema.strategyRuntimes,
        eq(schema.strategyRuntimes.id, schema.orderIntents.runtimeId),
      )
      .where(eq(schema.strategyRuntimes.strategyId, strategyId)),
  );

const eventsOf = (intentId: string) =>
  as((tx) =>
    tx
      .select({ payload: schema.orderEvents.payload })
      .from(schema.orderEvents)
      .where(eq(schema.orderEvents.intentId, intentId)),
  ).then((rows) => rows.map((r) => r.payload as Record<string, unknown>));

beforeAll(async () => {
  t = await createTestDatabase();
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'Wash', email: 'wash@example.test' })
    .returning({ id: schema.users.id });
  userId = row!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Wash' });
  ztsta = await withTenant(t.worker.db, { userId }, (tx) =>
    registerInstrument(tx, {
      assetClass: 'stock',
      symbol: 'ZTSTA',
      venue: 'NASDAQ',
      displayName: 'Test Alpha Inc. Common Stock',
      provider: 'alpaca',
      providerId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
    }),
  );
  const credential = await as((tx) =>
    createCredential(tx, {
      userId,
      provider: 'alpaca',
      label: 'Alpaca paper',
      fields: { keyId: fake.credentials.keyId, secretKey: fake.credentials.secretKey },
      publicKey: keys.publicKey,
    }),
  );
  await as((tx) =>
    createPlatform(tx, { userId, name: 'Alpaca', provider: 'alpaca', credentialId: credential.id }),
  );
  await runBrokerChecks({
    db: t.worker.db,
    brokers,
    privateKey: keys.privateKey,
    logger: quiet,
    now: () => new Date(),
  });
  const alpaca = (await as(listPlatforms)).find((p) => p.name === 'Alpaca')!;
  accountId = alpaca.accounts[0]!.id;
  await as((tx) =>
    createFeed(tx, {
      userId,
      name: 'Alpaca prices',
      provider: 'alpaca',
      credentialId: alpaca.credential!.id,
      assetClasses: ['stock', 'etf'],
    }),
  );
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('a buy Alpaca refuses as a potential wash trade (N685)', () => {
  it('waits while the opposite order works, then sends once it has filled', async () => {
    // The account holds ZTSTA, and another run's market sell of some is still working.
    await placeOutside({ side: 'buy', type: 'market', qty: '10' });
    await fake.tick();
    await placeOutside({ side: 'sell', type: 'market', qty: '2' });
    const strategyId = await startBuyer('Wash buyer');

    await pass();
    let [order] = await ordersOf(strategyId);
    // Refused at send, but not failed: it waits to be sent again.
    expect(order).toMatchObject({ state: 'ready', brokerOrderId: null });
    const events = await eventsOf(order!.id);
    expect(events.some((e) => e.kind === 'send_waiting')).toBe(true);
    expect(events.some((e) => e.kind === 'submit_failed')).toBe(false);

    // The opposite order fills; the next pass sends the buy and it fills.
    await fake.tick();
    clock += 5_000;
    await pass();
    [order] = await ordersOf(strategyId);
    expect(order?.brokerOrderId).not.toBeNull();
    clock += 5_000;
    await fake.tick();
    await pass();
    [order] = await ordersOf(strategyId);
    expect(order).toMatchObject({ state: 'filled', filled: '3' });
    const incidents = await as((tx) =>
      tx
        .select()
        .from(schema.executionIncidents)
        .where(eq(schema.executionIncidents.kind, 'entry_not_taken')),
    );
    expect(incidents).toHaveLength(0);
  });

  it('fails an Entry still refused after the wait, notes its cycle and opens an incident', async () => {
    // A resting sell that will not fill keeps the opposite side working.
    const resting = await placeOutside({
      side: 'sell',
      type: 'limit',
      limit_price: '100000',
      qty: '1',
    });
    const strategyId = await startBuyer('Wash buyer, blocked');
    clock += 60_000;
    await pass();
    let [order] = await ordersOf(strategyId);
    expect(order?.state).toBe('ready');

    // Still refused while within the wait.
    clock += WASH_WAIT_MS / 2;
    await pass();
    [order] = await ordersOf(strategyId);
    expect(order?.state).toBe('ready');

    clock += WASH_WAIT_MS;
    await pass();
    [order] = await ordersOf(strategyId);
    expect(order?.state).toBe('failed');
    expect(order?.reason).toMatch(/kept refusing it for 15 minutes.*potential wash trade/);
    const failed = (await eventsOf(order!.id)).find((e) => e.kind === 'submit_failed');
    expect(failed?.by).toBe('broker');

    const [cycle] = await as((tx) =>
      tx.select().from(schema.strategyCycles).where(eq(schema.strategyCycles.id, order!.cycleId!)),
    );
    expect(cycle?.status).toBe('aborted');
    expect(cycle?.note).toMatch(/^Decided, not taken: the buy 3 ZTSTA was refused when sent\./);
    expect(cycle?.note).toMatch(/next Entry check/);

    const incidents = await as((tx) =>
      tx
        .select()
        .from(schema.executionIncidents)
        .where(
          and(
            eq(schema.executionIncidents.kind, 'entry_not_taken'),
            eq(schema.executionIncidents.subjectId, order!.id),
          ),
        ),
    );
    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.summary).toMatch(/Wash buyer, blocked: decided to buy 3 ZTSTA, not taken/);

    // One notice: the incident's, in place of the order's own "could not be sent".
    const notices = await as((tx) =>
      tx
        .select({ title: schema.notifications.title, resourceId: schema.notifications.resourceId })
        .from(schema.notifications),
    );
    expect(notices.filter((n) => n.resourceId === order!.id)).toHaveLength(0);
    expect(notices.some((n) => /not taken/i.test(n.title))).toBe(true);
    await cancelOutside(resting.id);
  });
});
