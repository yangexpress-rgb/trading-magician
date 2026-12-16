import {
  FAKE_ALPACA_ASSETS,
  FAKE_ALPACA_DATA_URL,
  FAKE_ALPACA_TRADING_URL,
  FakeAlpaca,
} from '@tm/alpaca/testing';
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
  stopStrategy,
  accountPositions,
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
 * The resend of what the open leaves (N733, ADR 0203; Yong's P1 decisions of
 * Dec 15 2026). The fake broker ends market-on-open orders 30 seconds after
 * the open with what it let them fill, as Alpaca paper does. Fixtures F1–F5
 * of the retry brief, plus a net remainder split across several runs.
 */

let t: TestDatabase;
let userId: string;
let ztsta: string;
const ids: Record<string, string> = {};
const keys = generateCredentialKeyPair();
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Monday 2026-10-05, 10:31 in New York: the market is open. */
let clock = Date.parse('2026-10-05T14:31:00Z');
const now = () => new Date(clock);
const fake = new FakeAlpaca({ now, washTrades: true, opgCutoff: true });
const fakeUrls = {
  fetch: fake.fetch,
  fake: { tradingUrl: FAKE_ALPACA_TRADING_URL, dataUrl: FAKE_ALPACA_DATA_URL },
};
const providers: ProviderRegistry = { alpaca: alpacaProvider(fakeUrls) };
const brokers: BrokerRegistry = { alpaca: alpacaBrokerProvider(fakeUrls) };
const as = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

const runtimeOptions = (): RuntimeWorkerOptions => ({
  db: t.worker.db,
  workerId: 'worker-resend',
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
  const claimed = await claimRuntimes(t.worker.db, 'worker-resend', {
    leaseSeconds: 30,
    limit: 10,
  });
  for (const c of claimed) await runRuntimePass(runtimeOptions(), c.runtimeId, c.userId);
}

let accountId: string;

const dailyAbove = (
  id: string,
  instrumentId: string = ztsta,
): StrategyDefinition['entry']['condition'] => ({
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
        instrumentId,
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
async function startRun(name: string, units: string, symbol = 'ZTSTA') {
  const instrumentId = ids[symbol]!;
  const leg = (id: string, side: PlannedOrder['side']): PlannedOrder => ({
    id,
    legLabel: id,
    instrumentId,
    accountId,
    side,
    quantity: { type: 'units', value: units, rounding: 'down' },
    orderType: 'market',
    timeInForce: 'day',
    timing: { mode: 'immediate' },
  });
  const def = createDefinition();
  def.entry.condition = dailyAbove('in', instrumentId);
  def.entry.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  def.entry.schedule = { which: 'every', bar: '1d', days: 'daily' };
  def.entry.orders = [leg(`Buy ${symbol}`, 'buy')];
  def.exit.condition = dailyAbove('out', instrumentId);
  def.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  def.exit.schedule = { which: 'every', bar: '1d', days: 'daily' };
  def.exit.orders = [leg(`Sell ${symbol}`, 'close')];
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

/** The account's orders in `symbol` at the fake broker sent after `since`. */
async function brokerOrdersSince(since: string, symbol = 'ZTSTA') {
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
    status: string;
    filled_qty: string;
  }[];
  return all.filter((o) => o.symbol === symbol && o.submitted_at >= since);
}

async function brokerPosition(symbol = 'ZTSTA'): Promise<string> {
  const res = await fake.fetch(`${FAKE_ALPACA_TRADING_URL}/v2/positions`, {
    method: 'GET',
    headers: {
      'APCA-API-KEY-ID': fake.credentials.keyId,
      'APCA-API-SECRET-KEY': fake.credentials.secretKey,
    },
  });
  const all = (await res.json()) as { symbol: string; qty: string }[];
  return all.find((p) => p.symbol === symbol)?.qty ?? '0';
}

/** What the app's fills add up to on the account. */
const appPosition = (symbol = 'ZTSTA') =>
  as((tx) => accountPositions(tx, accountId)).then((m) => m.get(ids[symbol]!)?.toString() ?? '0');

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
        phase: schema.orderIntents.phase,
        quantity: schema.orderIntents.quantity,
        createdAt: schema.orderIntents.createdAt,
      })
      .from(schema.brokerOrders)
      .innerJoin(schema.orderIntents, eq(schema.orderIntents.id, schema.brokerOrders.intentId))
      .innerJoin(
        schema.strategyRuntimes,
        eq(schema.strategyRuntimes.id, schema.orderIntents.runtimeId),
      )
      .where(eq(schema.strategyRuntimes.strategyId, strategyId))
      .orderBy(schema.orderIntents.createdAt),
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
    .values({ name: 'Resend', email: 'resend@example.test' })
    .returning({ id: schema.users.id });
  userId = row!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Resend' });
  for (const [symbol, a] of Object.entries(FAKE_ALPACA_ASSETS))
    ids[symbol] = await withTenant(t.worker.db, { userId }, (tx) =>
      registerInstrument(tx, {
        assetClass: symbol === 'ZTSTX' ? 'etf' : 'stock',
        symbol,
        venue: a.exchange,
        displayName: a.name,
        provider: 'alpaca',
        providerId: a.id,
      }),
    );
  ztsta = ids.ZTSTA!;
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

/** The run's open-batch-miss incidents. */
const missesOf = (strategyId: string) =>
  as((tx) =>
    tx
      .select({
        id: schema.executionIncidents.id,
        subjectId: schema.executionIncidents.subjectId,
        summary: schema.executionIncidents.summary,
        resolvedAt: schema.executionIncidents.resolvedAt,
      })
      .from(schema.executionIncidents)
      .innerJoin(
        schema.strategyRuntimes,
        eq(schema.strategyRuntimes.id, schema.executionIncidents.runtimeId),
      )
      .where(
        and(
          eq(schema.strategyRuntimes.strategyId, strategyId),
          eq(schema.executionIncidents.kind, 'open_batch_miss'),
        ),
      ),
  );

const incidentEventsOf = (incidentId: string) =>
  as((tx) =>
    tx
      .select({ kind: schema.incidentEvents.kind, note: schema.incidentEvents.note })
      .from(schema.incidentEvents)
      .where(eq(schema.incidentEvents.incidentId, incidentId)),
  );

const kinds = async (intentId: string) => (await eventsOf(intentId)).map((e) => e.kind);

/** Buys at one close check (filled in the next session) and decides its Exit at the next. */
async function holdAndDecideExit(runs: [string, string, string][], days: { buy: string }) {
  const out: string[] = [];
  for (const [name, units, symbol] of runs) out.push(await startRun(name, units, symbol));
  await at(`${days.buy}T20:05:00Z`);
  return out;
}

// Each test starts several paper runs against the database and walks them across sessions;
// on CI that can pass the 5 s default, as the other lifecycle suites do (PR #275).
describe('the resend of what the open leaves (N733)', { timeout: 30_000 }, () => {
  it('one-way exits: F1 unfilled resends all, F2 part-filled resends the rest, F4 full fill sends nothing', async () => {
    // Monday 10:31: three runs start; Monday's close decides their Entries.
    const [a, b, c] = await holdAndDecideExit(
      [
        ['F1 seller', '5', 'ZTSTA'],
        ['F2 seller', '4', 'ZTSTB'],
        ['F4 seller', '3', 'ZTSTX'],
      ],
      { buy: '2026-10-05' },
    );
    await at('2026-10-06T13:31:00Z'); // Tuesday 9:31: bought on a session price
    await at('2026-10-06T13:36:00Z');
    await at('2026-10-06T13:41:00Z');
    for (const s of [a, b, c]) expect((await ordersOf(s!))[0]).toMatchObject({ state: 'filled' });
    await at('2026-10-06T20:05:00Z'); // Tuesday's close: the Exits are decided and held
    // Wednesday's open: each goes on its own, market-on-open.
    fake.setOpgFill('ZTSTA', '0');
    fake.setOpgFill('ZTSTB', '2');
    fake.setOpgFill('ZTSTX', '3');
    const since = '2026-10-07T13:00:00.000Z';
    await at('2026-10-07T13:27:10Z');
    for (const sym of ['ZTSTA', 'ZTSTB', 'ZTSTX'])
      expect(await brokerOrdersSince(since, sym)).toEqual([
        expect.objectContaining({ side: 'sell', time_in_force: 'opg' }),
      ]);
    const [, aSell] = await ordersOf(a!);
    expect(await kinds(aSell!.id)).toContain('open_batch_at_open');
    await at('2026-10-07T13:30:10Z'); // fills before the cutoff
    await at('2026-10-07T13:31:00Z'); // past the cutoff: expired at the broker
    await at('2026-10-07T13:32:00Z');
    await at('2026-10-07T13:33:00Z');

    // F1: 0 of 5 filled → one market day resend of 5, filled; the incident closes.
    const aOrders = await ordersOf(a!);
    expect(aOrders.map((o) => [o.phase, o.quantity, o.state, o.filled])).toEqual([
      ['entry', '5', 'filled', '5'],
      ['exit', '5', 'expired', '0'],
      ['exit', '5', 'filled', '5'],
    ]);
    expect(await brokerOrdersSince(since, 'ZTSTA')).toEqual([
      expect.objectContaining({ time_in_force: 'opg', status: 'expired', filled_qty: '0' }),
      expect.objectContaining({ time_in_force: 'day', qty: '5', status: 'filled' }),
    ]);
    const resendNote = (await eventsOf(aOrders[1]!.id)).find((e) => e.kind === 'open_batch_resend');
    expect(resendNote).toMatchObject({ quantity: '5', brokerFilled: '0', how: 'one_way' });
    expect(resendNote!.resendIntentId).toBe(aOrders[2]!.id);
    expect(await kinds(aOrders[2]!.id)).toEqual(
      expect.arrayContaining(['open_batch_resend_of', 'open_batch_resend_done']),
    );
    const [aMiss] = await missesOf(a!);
    expect(aMiss).toMatchObject({ subjectId: aOrders[1]!.id });
    expect(aMiss!.summary).toMatch(/filled 0 of 5/);
    expect(aMiss!.resolvedAt).not.toBeNull();

    // F2: 2 of 4 filled → resend 2 only.
    const bOrders = await ordersOf(b!);
    expect(bOrders.map((o) => [o.phase, o.quantity, o.state, o.filled])).toEqual([
      ['entry', '4', 'filled', '4'],
      ['exit', '4', 'expired', '2'],
      ['exit', '2', 'filled', '2'],
    ]);
    expect((await missesOf(b!))[0]!.resolvedAt).not.toBeNull();

    // F4: filled in full → nothing more, no incident.
    expect((await ordersOf(c!)).map((o) => [o.phase, o.state])).toEqual([
      ['entry', 'filled'],
      ['exit', 'filled'],
    ]);
    expect(await missesOf(c!)).toEqual([]);

    for (const sym of ['ZTSTA', 'ZTSTB', 'ZTSTX']) {
      expect(await brokerPosition(sym)).toBe('0');
      expect(await appPosition(sym)).toBe('0');
    }
    for (const s of [a, b, c]) await stopRun(s!);
  });

  it('netted remainders: each run resends its own rest as booked, Entries included', async () => {
    // The sellers start after Wednesday's bell; Wednesday's close decides their Entries.
    clock = Date.parse('2026-10-07T20:01:00Z');
    const p1 = await startRun('P1 seller', '3', 'ZTSTA');
    const p2 = await startRun('P2 seller', '3', 'ZTSTA');
    const p3 = await startRun('P3 seller', '1', 'ZTSTB');
    await at('2026-10-07T20:01:00Z');
    await at('2026-10-07T20:05:00Z');
    await at('2026-10-08T13:31:00Z'); // Thursday: bought
    await at('2026-10-08T13:36:00Z');
    await at('2026-10-08T13:41:00Z');
    // Buyers start after Thursday's bell; the close decides the sellers' Exits and their Entries.
    clock = Date.parse('2026-10-08T20:01:00Z');
    const q = await startRun('Q buyer', '2', 'ZTSTA');
    const q2 = await startRun('Q2 buyer', '3', 'ZTSTB');
    await at('2026-10-08T20:01:00Z');
    await at('2026-10-08T20:05:00Z');
    await at('2026-10-09T13:21:00Z'); // Friday 9:21: the buyers join
    for (const s of ['ZTSTA', 'ZTSTB']) fake.setOpgFill(s, '0');
    const since = '2026-10-09T13:00:00.000Z';
    await at('2026-10-09T13:27:10Z');
    // ZTSTA nets to sell 4 (3 + 3 − 2), ZTSTB to buy 2 (3 − 1).
    expect(await brokerOrdersSince(since, 'ZTSTA')).toEqual([
      expect.objectContaining({ side: 'sell', qty: '4', time_in_force: 'opg' }),
    ]);
    expect(await brokerOrdersSince(since, 'ZTSTB')).toEqual([
      expect.objectContaining({ side: 'buy', qty: '2', time_in_force: 'opg' }),
    ]);
    await at('2026-10-09T13:30:10Z');
    await at('2026-10-09T13:31:00Z'); // expired at the broker
    await at('2026-10-09T13:36:00Z'); // booked once the opening bar is in, and resent
    await at('2026-10-09T13:37:00Z');
    await at('2026-10-09T13:38:00Z');

    // ZTSTA: the net sell of 4 filled none, so the sellers booked 2 of 6 between
    // them (the buyer's 2, to the older decision); each resends exactly its own rest.
    const qOrders = await ordersOf(q);
    expect(qOrders.map((o) => [o.phase, o.state, o.filled])).toEqual([['entry', 'filled', '2']]);
    const rests: Record<string, string> = {};
    for (const [name, s, units] of [
      ['P1', p1, '3'],
      ['P2', p2, '3'],
    ] as const) {
      const exits = (await ordersOf(s)).filter((o) => o.phase === 'exit');
      const original = exits[0]!;
      const rest = new Decimal(units).minus(original.filled);
      // Who books first is the older decision; both decided at the same close here.
      expect(original).toMatchObject({
        quantity: units,
        state: rest.isZero() ? 'filled' : 'canceled',
      });
      rests[name] = rest.toString();
      if (rest.isZero()) {
        expect(exits).toHaveLength(1);
        expect(await missesOf(s)).toEqual([]);
      } else {
        expect(exits).toHaveLength(2);
        expect(exits[1]).toMatchObject({ quantity: rest.toString(), state: 'filled' });
        const note = (await eventsOf(original.id)).find((e) => e.kind === 'open_batch_resend');
        expect(note).toMatchObject({ how: 'netted', quantity: rest.toString() });
        expect((await missesOf(s))[0]!.resolvedAt).not.toBeNull();
      }
    }
    // Split across both runs, never more than the broker's unfilled 4, all of it resent.
    expect([rests.P1, rests.P2].sort()).toEqual(['1', '3']);
    expect(await brokerOrdersSince(since, 'ZTSTA')).toEqual([
      expect.objectContaining({ qty: '4', status: 'expired', filled_qty: '0' }),
      expect.objectContaining({ side: 'sell', time_in_force: 'day', status: 'filled' }),
      expect.objectContaining({ side: 'sell', time_in_force: 'day', status: 'filled' }),
    ]);
    expect(await brokerPosition('ZTSTA')).toBe(await appPosition('ZTSTA'));
    const tie = await as((tx) => openBatchTieOut(tx, accountId, '2026-10-09'));
    expect(tie.every((x) => x.ok)).toBe(true);

    // ZTSTB: the joining Entry booked 1 of 3; its rest of 2 is a new Entry batch, filled.
    const q2Orders = await ordersOf(q2);
    expect(q2Orders.map((o) => [o.phase, o.quantity, o.state, o.filled])).toEqual([
      ['entry', '3', 'canceled', '1'],
      ['entry', '2', 'filled', '2'],
    ]);
    expect((await ordersOf(p3)).filter((o) => o.phase === 'exit')).toEqual([
      expect.objectContaining({ state: 'filled', filled: '1' }),
    ]);
    const cycle = await as((tx) =>
      tx
        .select({ status: schema.strategyCycles.status })
        .from(schema.strategyCycles)
        .where(eq(schema.strategyCycles.id, q2Orders[0]!.cycleId!)),
    );
    expect(cycle[0]!.status).toBe('open');
    expect(await brokerPosition('ZTSTB')).toBe(await appPosition('ZTSTB'));
    for (const s of [p1, p2, p3, q, q2]) await stopRun(s);
  });

  it('F5: a resend the broker refuses ends the chain with the incident', async () => {
    clock = Date.parse('2026-10-09T20:01:00Z');
    const r = await startRun('F5 seller', '3', 'ZTSTX');
    await at('2026-10-09T20:01:00Z');
    await at('2026-10-09T20:05:00Z'); // Friday's close: Entry decided
    await at('2026-10-12T13:31:00Z'); // Monday: bought
    await at('2026-10-12T13:36:00Z');
    await at('2026-10-12T20:05:00Z'); // Monday's close: Exit decided and held
    fake.setOpgFill('ZTSTX', '0');
    const since = '2026-10-13T13:00:00.000Z';
    await at('2026-10-13T13:27:10Z');
    fake.refuseNextOrder('ZTSTX', 'insufficient qty available for order');
    await at('2026-10-13T13:31:00Z');
    await at('2026-10-13T13:32:00Z');

    // F5: the resend was refused: the incident says nothing more goes, and nothing more does.
    const rOrders = await ordersOf(r);
    expect(rOrders.map((o) => [o.phase, o.quantity, o.state])).toEqual([
      ['entry', '3', 'filled'],
      ['exit', '3', 'expired'],
      ['exit', '3', 'failed'],
    ]);
    const [rMiss] = await missesOf(r);
    expect(rMiss!.resolvedAt).toBeNull();
    const evs = await incidentEventsOf(rMiss!.id);
    expect(evs.map((e) => e.kind)).toEqual(expect.arrayContaining(['opened', 'gave_up']));
    await at('2026-10-13T14:00:00Z');
    expect(await ordersOf(r)).toHaveLength(3);
    expect(await brokerOrdersSince(since, 'ZTSTX')).toHaveLength(1);
    await stopRun(r);
  });
});
