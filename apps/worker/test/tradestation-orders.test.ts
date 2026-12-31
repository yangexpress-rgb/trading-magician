import {
  createCredential,
  createPlatform,
  generateCredentialKeyPair,
  deployHoldState,
  heldSends,
  listPlatforms,
  liveSwitchOnSince,
  openDeployHold,
  loadAccountRouting,
  provisionWorkspace,
  recordLiveSwitch,
  reconcileAccount,
  releaseDeployHold,
  releaseHeldSend,
  receiveSignInCode,
  registerInstrument,
  schema,
  sendCounts,
  spendableCash,
  spendsCashOnly,
  startSignIn,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { BrokerRejectedError, BrokerUnavailableError, type BrokerAdapter } from '@tm/domain';
import type { FetchLike } from '@tm/tradestation';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountResolver } from '../src/account-router';
import { runBrokerChecks } from '../src/broker-checks';
import type { BrokerRegistry } from '../src/brokers';
import { tradeStationBrokerProvider, TradeStationSessions } from '../src/tradestation';
import { newFill, toTradeStationOrder } from '../src/tradestation-orders';

/**
 * Orders on a TradeStation SIM account (N959, ADR 0242), against a fake
 * TradeStation: each order is recorded before it goes and linked after, a
 * lost answer is matched and never sent twice, a refusal says why, and
 * running totals become fills once.
 */

const CLIENT_ID = 'ts-client-0002';
const CLIENT_SECRET = 'fake-secret';
const CODE = 'code-for-orders';
const REDIRECT = 'https://app.example.test/api/integrations/tradestation/callback';
const SIM = 'SIM1357001M';
const BASE = 'https://sim-api.tradestation.com/v3';

let t: TestDatabase;
let userId: string;
let accountId: string;
const keys = generateCredentialKeyPair();
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

interface FakeOrder {
  OrderID: string;
  Status: string;
  OpenedDateTime: string;
  ClosedDateTime?: string;
  LimitPrice?: string;
  RejectReason?: string;
  Legs: {
    Symbol: string;
    BuyOrSell: 'Buy' | 'Sell';
    QuantityOrdered: string;
    ExecQuantity: string;
    ExecutionPrice: string;
    QuantityRemaining: string;
  }[];
}

const fake = {
  orders: [] as FakeOrder[],
  posts: 0,
  /** The next order is placed, but its answer is lost. */
  loseAnswer: false,
  /** The next order is refused with this message. */
  refuse: undefined as string | undefined,
};

const fakeFetch: FetchLike = async (url, init) => {
  if (url === 'https://signin.tradestation.com/oauth/token') {
    return Response.json({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 1200 });
  }
  const auth = (init?.headers as Record<string, string>)?.authorization ?? '';
  if (!auth.startsWith('Bearer at-')) return Response.json({}, { status: 401 });
  const method = init?.method ?? 'GET';
  if (url === `${BASE}/brokerage/accounts`) {
    return Response.json({
      Accounts: [{ AccountID: SIM, AccountType: 'Margin', Currency: 'USD', Status: 'Active' }],
    });
  }
  if (url === `${BASE}/orderexecution/orders` && method === 'POST') {
    fake.posts += 1;
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    if (fake.refuse) {
      const message = fake.refuse;
      fake.refuse = undefined;
      return Response.json({ Errors: [{ Error: 'FAILED', Message: message }] }, { status: 400 });
    }
    const id = String(900 + fake.orders.length);
    fake.orders.push({
      OrderID: id,
      Status: 'ACK',
      OpenedDateTime: new Date().toISOString(),
      ...(body.LimitPrice ? { LimitPrice: body.LimitPrice } : {}),
      Legs: [
        {
          Symbol: body.Symbol!,
          BuyOrSell: body.TradeAction === 'BUY' ? 'Buy' : 'Sell',
          QuantityOrdered: body.Quantity!,
          ExecQuantity: '0',
          ExecutionPrice: '0',
          QuantityRemaining: body.Quantity!,
        },
      ],
    });
    if (fake.loseAnswer) {
      fake.loseAnswer = false;
      throw new TypeError('fetch failed');
    }
    return Response.json({ Orders: [{ OrderID: id, Message: 'Sent order' }] });
  }
  if (url.startsWith(`${BASE}/orderexecution/orders/`) && method === 'DELETE') {
    const id = url.split('/').pop();
    const o = fake.orders.find((x) => x.OrderID === id);
    if (o) o.Status = 'CAN';
    return Response.json({ OrderID: id, Message: 'Cancel sent' });
  }
  if (url === `${BASE}/brokerage/accounts/${SIM}/orders`) {
    return Response.json({ Orders: fake.orders });
  }
  if (url.startsWith(`${BASE}/brokerage/accounts/${SIM}/orders/`)) {
    const ids = url.split('/').pop()!.split(',');
    return Response.json({ Orders: fake.orders.filter((o) => ids.includes(o.OrderID)) });
  }
  if (url === `${BASE}/brokerage/accounts/${SIM}/balances`) {
    return Response.json({
      Balances: [
        {
          AccountID: SIM,
          AccountType: 'Margin',
          CashBalance: '10000.00',
          BuyingPower: '40000.00',
          Equity: '10500.00',
          MarketValue: '500.00',
        },
      ],
    });
  }
  if (url === `${BASE}/brokerage/accounts/${SIM}/positions`) {
    return Response.json({
      Positions: [
        {
          AccountID: SIM,
          Symbol: 'ZTSO',
          AssetType: 'STOCK',
          LongShort: 'Long',
          Quantity: '5',
          AveragePrice: '100',
          Last: '101',
          MarketValue: '505',
        },
      ],
    });
  }
  return Response.json({}, { status: 404 });
};

let sessions: TradeStationSessions;
const brokers = (): BrokerRegistry => ({
  tradestation: tradeStationBrokerProvider({ fetch: fakeFetch, db: t.worker.db }),
});
const as = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

/** The account's adapter, as a run pass resolves it. */
const adapter = () =>
  withTenant(t.worker.db, { userId }, async (tx) => {
    const routing = await loadAccountRouting(tx, [accountId]);
    return accountResolver({
      tx,
      userId,
      accounts: routing,
      paper: undefined as unknown as BrokerAdapter,
      brokers: brokers(),
      privateKey: keys.privateKey,
      now: () => new Date(),
      signIns: sessions,
    })(accountId);
  });

const order = (clientOrderId: string, quantity = '3') => ({
  clientOrderId,
  accountId,
  instrumentId: 'unused',
  symbol: 'ZTSO',
  direction: 'buy' as const,
  short: false,
  quantity,
  orderType: 'limit' as const,
  limitPrice: '100.50',
  timeInForce: 'day' as const,
  extendedHours: false,
});

const sendOf = (clientOrderId: string) =>
  t.ownerSql<{ state: string; broker_order_id: string | null; message: string | null }[]>`
    select state, broker_order_id, message from broker_send where client_order_id = ${clientOrderId}`;

beforeAll(async () => {
  t = await createTestDatabase();
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'TSO', email: 'tso@example.test' })
    .returning({ id: schema.users.id });
  userId = row!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'TSO' });
  await withTenant(t.worker.db, { userId }, (tx) =>
    registerInstrument(tx, {
      assetClass: 'stock',
      symbol: 'ZTSO',
      venue: 'NASDAQ',
      displayName: 'TS Orders Test',
      provider: 'alpaca',
      providerId: 'asset-ztso',
    }),
  );
  sessions = new TradeStationSessions({
    db: t.worker.db,
    privateKey: keys.privateKey,
    publicKeyPem: keys.publicKey,
    fetch: fakeFetch,
  });
  const key = await as((tx) =>
    createCredential(tx, {
      userId,
      provider: 'tradestation',
      label: 'TradeStation key',
      fields: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      publicKey: keys.publicKey,
    }),
  );
  const platform = await as((tx) =>
    createPlatform(tx, { userId, name: 'TS SIM', provider: 'tradestation', credentialId: key.id }),
  );
  const start = await as((tx) =>
    startSignIn(tx, { userId, platformId: platform.id, redirectUri: REDIRECT, now: new Date() }),
  );
  await as((tx) =>
    receiveSignInCode(tx, {
      userId,
      state: start.state,
      code: CODE,
      publicKey: keys.publicKey,
      now: new Date(),
    }),
  );
  await runBrokerChecks({
    db: t.worker.db,
    brokers: brokers(),
    privateKey: keys.privateKey,
    logger: quiet,
    signIns: sessions,
  });
  const p = (await as(listPlatforms)).find((x) => x.id === platform.id)!;
  accountId = p.accounts[0]!.id;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('TradeStation orders', () => {
  it('writes the send down, sends once, and links the order id', async () => {
    const a = await adapter();
    const { brokerOrderId } = await a.submitOrder(order('c-1'));
    expect(brokerOrderId).toBe('900');
    expect(await sendOf('c-1')).toEqual([{ state: 'sent', broker_order_id: '900', message: null }]);
    // The same order again (a retried pass) returns the same order and sends nothing.
    expect(await (await adapter()).submitOrder(order('c-1'))).toEqual({ brokerOrderId: '900' });
    expect(fake.posts).toBe(1);
  });

  it('matches an order whose answer was lost, and never sends it again', async () => {
    fake.loseAnswer = true;
    await expect((await adapter()).submitOrder(order('c-2', '7'))).rejects.toBeInstanceOf(
      BrokerUnavailableError,
    );
    expect((await sendOf('c-2'))[0]?.state).toBe('sending');
    expect(await (await adapter()).submitOrder(order('c-2', '7'))).toEqual({
      brokerOrderId: '901',
    });
    expect(fake.posts).toBe(2);
    expect(await sendOf('c-2')).toEqual([{ state: 'sent', broker_order_id: '901', message: null }]);
  });

  it('holds a lost send that no order fits, without sending it again', async () => {
    fake.loseAnswer = true;
    await expect((await adapter()).submitOrder(order('c-3', '2'))).rejects.toBeInstanceOf(
      BrokerUnavailableError,
    );
    // TradeStation never shows it: drop the fake's copy.
    fake.orders.pop();
    await expect((await adapter()).submitOrder(order('c-3', '2'))).rejects.toThrow(
      /not sent again/,
    );
    expect(fake.posts).toBe(3);
    expect((await sendOf('c-3'))[0]?.state).toBe('sending');
  });

  it('records a refusal with TradeStation’s reason', async () => {
    fake.refuse = 'Insufficient buying power';
    const error = await (await adapter()).submitOrder(order('c-4')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrokerRejectedError);
    expect((error as Error).message).toMatch(/Insufficient buying power/);
    expect((await sendOf('c-4'))[0]).toMatchObject({ state: 'refused' });
    await expect((await adapter()).submitOrder(order('c-4'))).rejects.toBeInstanceOf(
      BrokerRejectedError,
    );
    expect(fake.posts).toBe(4);
  });

  it('turns running totals into updates, and leaves the owner’s own orders out', async () => {
    const [first] = fake.orders;
    first!.Status = 'FLP';
    first!.Legs[0]!.ExecQuantity = '2';
    first!.Legs[0]!.ExecutionPrice = '100.25';
    fake.orders.push({
      OrderID: '999',
      Status: 'OPN',
      OpenedDateTime: new Date().toISOString(),
      Legs: [
        {
          Symbol: 'ZTSO',
          BuyOrSell: 'Buy',
          QuantityOrdered: '1',
          ExecQuantity: '0',
          ExecutionPrice: '0',
          QuantityRemaining: '1',
        },
      ],
    });
    const a = await adapter();
    const { updates } = await a.updates(accountId, undefined);
    expect(updates.some((u) => u.brokerOrderId === '999')).toBe(false);
    const forFirst = updates.filter((u) => u.brokerOrderId === '900');
    expect(forFirst.map((u) => u.eventId)).toEqual(['900:accepted', '900:fill:2']);
    expect(forFirst[1]).toMatchObject({
      clientOrderId: 'c-1',
      fill: { quantity: '2', price: '100.25', fee: '0' },
    });
    // The owner's own order is listed as open, with no client order id.
    const open = await a.openOrders!(accountId);
    expect(open.find((o) => o.brokerOrderId === '999')?.clientOrderId).toBe('');
    // A cancel shows as canceled.
    await a.cancelOrder(accountId, '901');
    const after = await a.orderUpdates(accountId, '901');
    expect(after.map((u) => u.kind)).toEqual(['accepted', 'canceled']);
  });

  it('reads cash, never buying power, as what can be spent, and maps positions', async () => {
    const a = await adapter();
    const balance = await a.account!(accountId);
    expect(balance).toMatchObject({ cash: '10000.00', equity: '10500.00', margin: true });
    const positions = await a.positions(accountId);
    expect(positions).toEqual([
      expect.objectContaining({ symbol: 'ZTSO', quantity: '5', averageCost: '100' }),
    ]);
  });
});

describe('TradeStation safeguards (N960)', () => {
  const later = () => new Date(Date.now() + 5 * 60_000);

  it('treats shares the app did not buy as held outside the app, not a mismatch', async () => {
    // The fake holds 5 ZTSO that no run bought; the only gap reconciliation finds is the lost send.
    const result = await as(async (tx) =>
      reconcileAccount(tx, await adapter(), { userId, accountId, now: later() }),
    );
    expect(result.mismatches).toEqual([
      { kind: 'held_send', clientOrderId: 'c-3', symbol: 'ZTSO' },
    ]);
    expect(result.incidentId).toBeDefined();
  });

  it('lists a held send for the owner, and lets the owner settle it', async () => {
    const held = await as((tx) => heldSends(tx, later()));
    expect(held.map((h) => h.clientOrderId)).toEqual(['c-3']);
    // An order number already linked to another send is refused.
    await expect(
      as((tx) =>
        releaseHeldSend(tx, {
          userId,
          sendId: held[0]!.id,
          outcome: 'placed',
          brokerOrderId: '900',
          now: new Date(),
        }),
      ),
    ).rejects.toThrow(/already linked/);
    await as((tx) =>
      releaseHeldSend(tx, { userId, sendId: held[0]!.id, outcome: 'not_placed', now: new Date() }),
    );
    expect((await sendOf('c-3'))[0]?.state).toBe('not_sent');
    await expect(
      as((tx) =>
        releaseHeldSend(tx, {
          userId,
          sendId: held[0]!.id,
          outcome: 'not_placed',
          now: new Date(),
        }),
      ),
    ).rejects.toThrow(/already settled/);
    const result = await as(async (tx) =>
      reconcileAccount(tx, await adapter(), { userId, accountId, now: later() }),
    );
    expect(result.mismatches).toEqual([]);
  });

  it('counts the orders that left, for the runaway breaker', async () => {
    // c-1, c-2, c-3 and c-4 left (c-4 was refused); c-3 is now not_sent and does not count.
    expect(await as((tx) => sendCounts(tx, accountId, new Date()))).toEqual({
      tenMinutes: 3,
      day: 3,
    });
  });

  it('holds live orders after new code until a SIM order went through and the owner releases', async () => {
    // Code started before this file's SIM orders: the simulator check has passed.
    await openDeployHold(t.app.db, 'commit-old', new Date(Date.now() - 3_600_000));
    let hold = await as((tx) => deployHoldState(tx, 'commit-old'));
    expect(hold).toMatchObject({ simChecked: true, needsOwner: true, released: false, held: true });
    expect(hold?.reason).toMatch(/release them in Settings/);
    await as((tx) => releaseDeployHold(tx, { userId, commit: 'commit-old', now: new Date() }));
    hold = await as((tx) => deployHoldState(tx, 'commit-old'));
    expect(hold?.held).toBe(false);
    // Code that started after them waits for a simulator order on it.
    await openDeployHold(t.app.db, 'commit-new', new Date(Date.now() + 1_000));
    hold = await as((tx) => deployHoldState(tx, 'commit-new'));
    expect(hold).toMatchObject({ simChecked: false, held: true });
    expect(hold?.reason).toMatch(/simulator order/);
    expect(await as((tx) => deployHoldState(tx, 'no-such-commit'))).toBeUndefined();
  });

  it('keeps the time the live switch went from off to on', async () => {
    const t1 = new Date('2027-01-19T13:00:00Z');
    const t2 = new Date('2027-01-19T14:00:00Z');
    await recordLiveSwitch(t.app.db, false, t1);
    expect(await as(liveSwitchOnSince)).toBeUndefined();
    await recordLiveSwitch(t.app.db, true, t1);
    // A restart with the switch still on keeps the first time.
    await recordLiveSwitch(t.app.db, true, t2);
    expect((await as(liveSwitchOnSince))?.toISOString()).toBe(t1.toISOString());
    await recordLiveSwitch(t.app.db, false, t2);
    expect(await as(liveSwitchOnSince)).toBeUndefined();
  });

  it('spends cash only on TradeStation: cash less uncleared deposits and working buys', async () => {
    expect(await as((tx) => spendsCashOnly(tx, accountId))).toBe(true);
    const spendable = spendableCash({
      cash: new Decimal('10000'),
      uncleared: new Decimal('2500'),
      workingBuys: new Decimal('7000'),
    });
    expect(spendable.toFixed(2)).toBe('500.00');
    expect(
      spendableCash({
        cash: new Decimal('100'),
        uncleared: new Decimal('0'),
        workingBuys: new Decimal('300'),
      }).isNegative(),
    ).toBe(true);
  });
});

describe('TradeStation order rules', () => {
  it('turns a running total into one new fill since what was recorded', () => {
    expect(newFill({ quantity: '2', price: '100.25' }, undefined)).toEqual({
      quantity: '2',
      price: '100.25',
    });
    // 2 at 100.25 recorded; now 5 at an average of 100.40: 3 more at 100.50.
    expect(
      newFill({ quantity: '5', price: '100.40' }, { quantity: '2', averagePrice: '100.25' }),
    ).toEqual({ quantity: '3', price: '100.5' });
    expect(
      newFill({ quantity: '5', price: '100.40' }, { quantity: '5', averagePrice: '100.4' }),
    ).toBe(undefined);
  });

  it('sends DAY market and limit orders only, whole shares, no short stock', () => {
    const base = { ...order('x'), accountId: 'a' };
    expect(toTradeStationOrder(base, SIM)).toMatchObject({
      AccountID: SIM,
      Symbol: 'ZTSO',
      Quantity: '3',
      OrderType: 'Limit',
      LimitPrice: '100.50',
      TradeAction: 'BUY',
      TimeInForce: { Duration: 'DAY' },
    });
    expect(() => toTradeStationOrder({ ...base, quantity: '1.5' }, SIM)).toThrow(/whole shares/);
    expect(() => toTradeStationOrder({ ...base, short: true }, SIM)).toThrow(/Short stock/);
    expect(() => toTradeStationOrder({ ...base, timeInForce: 'gtc' }, SIM)).toThrow(/DAY/);
    expect(() => toTradeStationOrder({ ...base, extendedHours: true }, SIM)).toThrow(/regular/);
    expect(() => toTradeStationOrder({ ...base, orderType: 'stop', stopPrice: '90' }, SIM)).toThrow(
      /market or limit/,
    );
  });
});
