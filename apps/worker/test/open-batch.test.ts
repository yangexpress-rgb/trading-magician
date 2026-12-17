import { FAKE_ALPACA_DATA_URL, FAKE_ALPACA_TRADING_URL, FakeAlpaca } from '@tm/alpaca/testing';
import {
  claimRuntimes,
  createCredential,
  createFeed,
  createPlatform,
  createStrategy,
  eq,
  generateCredentialKeyPair,
  listPlatforms,
  provisionWorkspace,
  registerInstrument,
  schema,
  startStrategy,
  stopStrategy,
  accountPositions,
  inArray,
  openBatchTieOut,
  updateStrategy,
  validateStoredStrategy,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { createDefinition, type PlannedOrder, type StrategyDefinition } from '@tm/domain';
import { createDemoHistoryProvider, createDemoLiveFeed } from '@tm/market-data';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alpacaBrokerProvider, alpacaProvider } from '../src/alpaca';
import { runBrokerChecks } from '../src/broker-checks';
import type { BrokerRegistry } from '../src/brokers';
import { demoProvider, type ProviderRegistry } from '../src/providers';
import { runRuntimePass, type RuntimeWorkerOptions } from '../src/runtime';

/**
 * The account's open batch (N686, ADR 0189; O-049). Runs on one Alpaca paper
 * account that go opposite ways in a symbol at the same open send only the
 * net, as one market-on-open order at 9:27 AM ET, and each run's order is
 * booked in full at one price. Alpaca's wash-trade protection is on.
 */

let t: TestDatabase;
let userId: string;
let ztsta: string;
const keys = generateCredentialKeyPair();
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Monday 2026-10-05, 10:31 in New York: the market is open. */
let clock = Date.parse('2026-10-05T14:31:00Z');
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
  workerId: 'worker-batch',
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
  const claimed = await claimRuntimes(t.worker.db, 'worker-batch', { leaseSeconds: 30, limit: 10 });
  for (const c of claimed) await runRuntimePass(runtimeOptions(), c.runtimeId, c.userId);
}

let accountId: string;
const held: { b?: string } = {};

const dailyAbove = (id: string): StrategyDefinition['entry']['condition'] => ({
  kind: 'group',
  id: `${id}-g`,
  op: 'and',
  negate: false,
  children: [
    {
      kind: 'comparison',
      id,
      operator: 'gt',
      left: {
        kind: 'market',
        id: `${id}-px`,
        instrumentId: ztsta,
        field: 'close',
        interval: '1d',
        adjustment: 'split_and_dividend',
        session: 'regular',
        offset: 0,
      },
      right: { kind: 'constant', id: `${id}-k`, value: '1' },
    },
  ],
});

/**
 * A run that buys `units` of ZTSTA at a daily close's Entry check and sells
 * them at the next daily close's Exit check: both conditions always hold.
 */
async function startRun(name: string, units: string) {
  const leg = (id: string, side: PlannedOrder['side']): PlannedOrder => ({
    id,
    legLabel: id,
    instrumentId: ztsta,
    accountId,
    side,
    quantity: { type: 'units', value: units, rounding: 'down' },
    orderType: 'market',
    timeInForce: 'day',
    timing: { mode: 'immediate' },
  });
  const def = createDefinition();
  def.entry.condition = dailyAbove('in');
  def.entry.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  def.entry.schedule = { which: 'every', bar: '1d', days: 'daily' };
  def.entry.orders = [leg('Buy ZTSTA', 'buy')];
  def.exit.condition = dailyAbove('out');
  def.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  def.exit.schedule = { which: 'every', bar: '1d', days: 'daily' };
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

async function stopRun(strategyId: string) {
  await as(async (tx) => {
    const [s] = await tx
      .select({ rowVersion: schema.strategies.rowVersion })
      .from(schema.strategies)
      .where(eq(schema.strategies.id, strategyId));
    await stopStrategy(tx, userId, strategyId, { rowVersion: s!.rowVersion });
  });
}

/** The account's ZTSTA orders at the fake broker sent after `since`. */
async function brokerOrdersSince(since: string) {
  const res = await fake.fetch(
    `${FAKE_ALPACA_TRADING_URL}/v2/orders?status=all&limit=500&direction=asc`,
    {
      method: 'GET',
      headers: {
        'APCA-API-KEY-ID': fake.credentials.keyId,
        'APCA-API-SECRET-KEY': fake.credentials.secretKey,
      },
    },
  );
  const all = (await res.json()) as {
    symbol: string;
    side: string;
    qty: string;
    time_in_force: string;
    submitted_at: string;
    client_order_id: string;
  }[];
  return all.filter((o) => o.symbol === 'ZTSTA' && o.submitted_at >= since);
}

async function brokerPosition(): Promise<string> {
  const res = await fake.fetch(`${FAKE_ALPACA_TRADING_URL}/v2/positions`, {
    method: 'GET',
    headers: {
      'APCA-API-KEY-ID': fake.credentials.keyId,
      'APCA-API-SECRET-KEY': fake.credentials.secretKey,
    },
  });
  const all = (await res.json()) as { symbol: string; qty: string }[];
  return all.find((p) => p.symbol === 'ZTSTA')?.qty ?? '0';
}

/** What the app's fills add up to on the account. */
const appPosition = () =>
  as((tx) => accountPositions(tx, accountId)).then((m) => m.get(ztsta)?.toString() ?? '0');

async function at(iso: string) {
  clock = Date.parse(iso);
  await fake.tick();
  await pass();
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
    .values({ name: 'Batch', email: 'batch@example.test' })
    .returning({ id: schema.users.id });
  userId = row!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Batch' });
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

describe("the account's open batch (N686)", () => {
  it('two runs going opposite ways at one open send one net order and book one price', async () => {
    // Run A buys 5 at Monday's close check, filled Tuesday's open.
    const a = await startRun('S-A seller', '5');
    await at('2026-10-05T20:05:00Z'); // Monday 4:05 PM: A's Entry decided
    await at('2026-10-06T13:31:00Z'); // Tuesday 9:31
    await at('2026-10-06T13:36:00Z');
    await at('2026-10-06T13:41:00Z');
    const [aBuy] = await ordersOf(a);
    expect(aBuy).toMatchObject({ state: 'filled', filled: '5' });

    // Run B starts after Tuesday's bell; at the close checks A decides to sell 5, B to buy 3.
    clock = Date.parse('2026-10-06T20:01:00Z');
    const b = await startRun('S-B buyer', '3');
    await at('2026-10-06T20:01:00Z');
    await at('2026-10-06T20:05:00Z');
    let aOrders = await ordersOf(a);
    const aSell = aOrders.find((o) => o.id !== aBuy!.id);
    // A's Exit is held in the app, not sent overnight.
    expect(aSell).toMatchObject({ state: 'ready', brokerOrderId: null });
    expect((await eventsOf(aSell!.id)).some((e) => e.kind === 'open_batch_held')).toBe(true);
    // B's Entry waits for a price (N459) until the pre-open join window.
    expect(await ordersOf(b)).toEqual([]);
    await at('2026-10-07T13:00:00Z'); // Wednesday 9:00: before the window
    expect(await ordersOf(b)).toEqual([]);
    await at('2026-10-07T13:21:00Z'); // 9:21: B joins on the pre-open price
    const [bBuy] = await ordersOf(b);
    expect(bBuy).toMatchObject({ state: 'ready', brokerOrderId: null });
    const joined = (await eventsOf(bBuy!.id)).find((e) => e.kind === 'open_batch_held');
    expect(joined?.joined).toBe(true);
    // N743: A's Exit, decided on Tuesday's close, records that close as its
    // reference with the feed's last trade beside it; B's pre-open join keeps
    // the pre-open price it waited for.
    const refs = await as((tx) =>
      tx
        .select({
          id: schema.orderIntents.id,
          price: schema.orderIntents.referencePrice,
          detail: schema.orderIntents.referenceDetail,
        })
        .from(schema.orderIntents)
        .where(inArray(schema.orderIntents.id, [aSell!.id, bBuy!.id])),
    );
    const aRef = refs.find((r) => r.id === aSell!.id)!;
    expect(aRef.detail).toMatchObject({
      basis: 'session_close',
      session: '2026-10-06',
      lastTrade: { price: expect.any(String), at: expect.any(String) },
    });
    expect(refs.find((r) => r.id === bBuy!.id)!.detail).toBeNull();

    // 9:27: the batch goes: a net sell of 2, market-on-open, and nothing else.
    const since = new Date(Date.parse('2026-10-07T13:27:00Z')).toISOString();
    await at('2026-10-07T13:27:10Z');
    const sent = await brokerOrdersSince(since);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ side: 'sell', qty: '2', time_in_force: 'opg' });
    const batch = await as((tx) => tx.select().from(schema.openBatchOrders));
    expect(batch).toHaveLength(1);
    expect(batch[0]).toMatchObject({ state: 'sent', direction: 'sell', quantity: '2' });

    // After the open the net order fills; both runs book in full at its price.
    await at('2026-10-07T13:31:00Z');
    await at('2026-10-07T13:32:00Z');
    aOrders = await ordersOf(a);
    const aSold = aOrders.find((o) => o.id === aSell!.id);
    const [bBought] = await ordersOf(b);
    expect(aSold).toMatchObject({ state: 'filled', filled: '5', brokerOrderId: null });
    expect(bBought).toMatchObject({ state: 'filled', filled: '3', brokerOrderId: null });
    const [booked] = await as((tx) => tx.select().from(schema.openBatchOrders));
    expect(booked).toMatchObject({ state: 'booked', priceSource: 'net_fill', filledQuantity: '2' });
    const prices = await as((tx) =>
      tx
        .select({ intentId: schema.fills.intentId, price: schema.fills.price })
        .from(schema.fills)
        .where(inArray(schema.fills.intentId, [aSell!.id, bBuy!.id])),
    );
    expect(prices).toHaveLength(2);
    expect(prices[0]!.price).toBe(prices[1]!.price);
    expect(new Decimal(prices[0]!.price).equals(booked!.price!)).toBe(true);

    // The record says it was filled internally, against whom.
    const fillNote = (await eventsOf(bBuy!.id)).find((e) => e.kind === 'open_batch_fill');
    expect(fillNote).toMatchObject({
      side: 'crossed',
      against: [expect.stringMatching(/S-A seller$/)],
    });

    // Tie-out: the runs' bookings add up to the broker's net fill, and the
    // account's app position to the broker's.
    const tie = await as((tx) => openBatchTieOut(tx, accountId, '2026-10-07'));
    expect(tie).toEqual([expect.objectContaining({ members: '-2', broker: '-2', ok: true })]);
    expect(await appPosition()).toBe(await brokerPosition());
    expect(await brokerPosition()).toBe('3');
    await stopRun(a);
    held.b = b;
  });

  it('orders that cancel out send nothing and book at the opening price', async () => {
    // Wednesday's close: B decides to sell its 3; C, started after the bell, to buy 3.
    clock = Date.parse('2026-10-07T20:01:00Z');
    const c = await startRun('S-C buyer', '3');
    await at('2026-10-07T20:01:00Z');
    await at('2026-10-07T20:05:00Z');
    await at('2026-10-08T13:21:00Z'); // Thursday 9:21: C joins
    const since = new Date(Date.parse('2026-10-08T13:00:00Z')).toISOString();
    await at('2026-10-08T13:27:10Z');
    expect(await brokerOrdersSince(since)).toEqual([]);
    const thursday = await as((tx) =>
      tx
        .select()
        .from(schema.openBatchOrders)
        .innerJoin(schema.openBatches, eq(schema.openBatches.id, schema.openBatchOrders.batchId))
        .where(eq(schema.openBatches.sessionDate, '2026-10-08')),
    );
    expect(thursday).toHaveLength(1);
    expect(thursday[0]!.open_batch_order).toMatchObject({
      direction: null,
      quantity: '0',
      state: 'awaiting_price',
      brokerOrderId: null,
    });

    // Booked once the session's first bar, opening at the auction price, is in.
    await at('2026-10-08T13:31:00Z');
    await at('2026-10-08T13:36:00Z');
    const [cBuy] = await ordersOf(c);
    expect(cBuy).toMatchObject({ state: 'filled', filled: '3', brokerOrderId: null });
    const bSell = (await ordersOf(held.b!)).find(
      (o) => o.state === 'filled' && o.id !== cBuy!.id && o.brokerOrderId === null,
    );
    expect(bSell).toMatchObject({ filled: '3' });
    const [row] = await as((tx) =>
      tx
        .select()
        .from(schema.openBatchOrders)
        .where(eq(schema.openBatchOrders.id, thursday[0]!.open_batch_order.id)),
    );
    expect(row).toMatchObject({ state: 'booked', filledQuantity: '0' });
    expect(['official_open', 'first_trade']).toContain(row!.priceSource);
    expect(row!.tieOut).toEqual({ members: '0', broker: '0', ok: true });
    expect(await appPosition()).toBe(await brokerPosition());
    expect(await brokerPosition()).toBe('3');
    await stopRun(held.b!);
    await stopRun(c);
  });
});
