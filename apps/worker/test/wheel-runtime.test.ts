import { AlpacaRequestBudget } from '@tm/alpaca';
import { FAKE_ALPACA_DATA_URL, FAKE_ALPACA_TRADING_URL, FakeAlpaca } from '@tm/alpaca/testing';
import {
  claimRuntimes,
  closePositions,
  createCredential,
  createFeed,
  createPlatform,
  createStrategy,
  eq,
  generateCredentialKeyPair,
  listPlatforms,
  listCycleTrades,
  listWheelSales,
  provisionWorkspace,
  registerInstrument,
  schema,
  startStrategy,
  stopStrategy,
  updateStrategy,
  validateStoredStrategy,
  wheelAccountProblem,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import {
  addBlockLeg,
  addDays,
  createDefinition,
  createMachineDefinition,
  newWheelDefinition,
  removeProcessBlock,
  WHEEL_CALL_LEG_ID,
  WHEEL_PUT_LEG_ID,
  nyDate,
  type MachineDefinition,
  type OptionLeg,
  type StrategyDefinition,
} from '@tm/domain';
import { createDemoHistoryProvider, createDemoLiveFeed } from '@tm/market-data';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alpacaBrokerProvider, alpacaProvider } from '../src/alpaca';
import { runBrokerChecks } from '../src/broker-checks';
import type { BrokerRegistry } from '../src/brokers';
import { createOptionsLifecycle } from '../src/options-trading/lifecycle';
import { demoProvider, type ProviderRegistry } from '../src/providers';
import { runRuntimePass, type RuntimeWorkerOptions } from '../src/runtime';
import { valueAccount } from '../src/valuations';

/**
 * The Wheel on paper (Wheel brief v0.5 §§5–6, §8 F1–F9, ADR 0126; N404 to
 * N406), through the worker against the fake Alpaca with
 * OPTIONS_TRADING_ENABLED on for this file only. One run, one cycle, one book:
 * a put sold from cash, held through expiry and assigned, its shares held, a
 * covered call sold on them at or above their cost, the call assigned and a
 * put sold again; a put that expires out of the money settled at 0; no sale
 * while an assignment waits for the broker's record; shares never sold before
 * their call is bought back.
 */

let t: TestDatabase;
let userId: string;
let ztsta: string;
let accountId: string;
const keys = generateCredentialKeyPair();
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Tuesday 2026-10-06, 10:31 New York time. */
let clock = Date.parse('2026-10-06T14:31:00Z');
const now = () => new Date(clock);
const fake = new FakeAlpaca({ now, optionsLevel: 3 });
const fakeUrls = {
  fetch: fake.fetch,
  // The options share of the key's budget runs on the test's clock, not the wall's.
  budget: new AlpacaRequestBudget({ now: () => clock }),
  fake: { tradingUrl: FAKE_ALPACA_TRADING_URL, dataUrl: FAKE_ALPACA_DATA_URL },
};
const providers: ProviderRegistry = { alpaca: alpacaProvider(fakeUrls) };
const brokers: BrokerRegistry = { alpaca: alpacaBrokerProvider(fakeUrls) };
const demo = createDemoLiveFeed({ now });

const as = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

const runtimeOptions = (): RuntimeWorkerOptions => ({
  db: t.worker.db,
  workerId: 'worker-wheel',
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
  optionsLifecycle: createOptionsLifecycle({ logger: quiet }),
});

async function pass() {
  const claimed = await claimRuntimes(t.worker.db, 'worker-wheel', {
    leaseSeconds: 30,
    limit: 10,
  });
  for (const c of claimed) await runRuntimePass(runtimeOptions(), c.runtimeId, c.userId);
}

/** ZTSTA's price now, from the same demo path the fake trades on. */
async function ztstaPrice(): Promise<Decimal> {
  const q = await demo.latestQuote({ instrumentId: 'x', symbol: 'DEMO-A' });
  return q!.last;
}

/** OCC symbol for a ZTSTA contract. */
const occ = (expiry: string, right: 'C' | 'P', strike: number) =>
  `ZTSTA${expiry.slice(2, 4)}${expiry.slice(5, 7)}${expiry.slice(8, 10)}${right}${String(
    Math.round(strike * 1000),
  ).padStart(8, '0')}`;

const intents = (strategyId: string) =>
  as((tx) =>
    tx
      .select({
        id: schema.orderIntents.id,
        phase: schema.orderIntents.phase,
        orderType: schema.orderIntents.orderType,
        limitPrice: schema.orderIntents.limitPrice,
        quantity: schema.orderIntents.quantity,
        instrumentId: schema.orderIntents.instrumentId,
        optionDetail: schema.orderIntents.optionDetail,
        closeReason: schema.orderIntents.closeReason,
        state: schema.brokerOrders.state,
        filled: schema.brokerOrders.filledQuantity,
        averagePrice: schema.brokerOrders.averagePrice,
        risk: schema.orderIntents.risk,
      })
      .from(schema.orderIntents)
      .innerJoin(schema.brokerOrders, eq(schema.brokerOrders.intentId, schema.orderIntents.id))
      .where(eq(schema.orderIntents.strategyId, strategyId))
      .orderBy(schema.orderIntents.createdAt),
  );

const cycles = (strategyId: string) =>
  as((tx) =>
    tx
      .select({
        status: schema.strategyCycles.status,
        state: schema.strategyCycles.state,
        realizedPnl: schema.strategyCycles.realizedPnl,
      })
      .from(schema.strategyCycles)
      .innerJoin(
        schema.strategyRuntimes,
        eq(schema.strategyRuntimes.id, schema.strategyCycles.runtimeId),
      )
      .where(eq(schema.strategyRuntimes.strategyId, strategyId))
      .orderBy(schema.strategyCycles.seq),
  );

/** Strikes around the money on one expiry, each quoted 0.10 wide around `value(strike)`. */
function listAndQuote(
  expiry: string,
  atm: number,
  value: (right: 'call' | 'put', strike: number) => number,
  extra: { fillAtMid?: boolean } = {},
) {
  const symbols: string[] = [];
  for (let k = -12; k <= 12; k++)
    for (const r of ['C', 'P'] as const) symbols.push(occ(expiry, r, atm + k));
  fake.addOptionContracts(symbols.map((symbol) => ({ symbol })));
  quoteAll(expiry, atm, value, extra);
}

function quoteAll(
  expiry: string,
  atm: number,
  value: (right: 'call' | 'put', strike: number) => number,
  extra: { fillAtMid?: boolean } = {},
) {
  for (let k = -12; k <= 12; k++)
    for (const r of ['call', 'put'] as const) {
      const v = value(r, atm + k);
      fake.setOptionQuote(occ(expiry, r === 'call' ? 'C' : 'P', atm + k), {
        bid: (v - 0.05).toFixed(2),
        ask: (v + 0.05).toFixed(2),
        ...extra,
      });
    }
}

/** A plain smile: intrinsic value plus time value that fades away from the money. */
const fair =
  (atm: number, scale = 1) =>
  (right: 'call' | 'put', strike: number) => {
    const intrinsic = Math.max(right === 'call' ? atm - strike : strike - atm, 0);
    return intrinsic + Math.max(0.6, 3 - 0.2 * Math.abs(strike - atm)) * scale;
  };

async function stop(id: string) {
  await as(async (tx) => {
    const [row] = await tx
      .select({ rowVersion: schema.strategies.rowVersion })
      .from(schema.strategies)
      .where(eq(schema.strategies.id, id));
    await stopStrategy(tx, userId, id, { rowVersion: row!.rowVersion });
  });
}

async function start(name: string, def: StrategyDefinition, startingCapital = '100000') {
  return as(async (tx) => {
    // N781: a strategy that sells options needs its own daily loss limit to start.
    const definition = { ...def, risk: { dailyLossLimit: '100000', ...def.risk } };
    let s = await createStrategy(tx, userId, { name, definition });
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
      startingCapital,
    });
    return s;
  });
}

beforeAll(async () => {
  process.env.OPTIONS_TRADING_ENABLED = 'true';
  t = await createTestDatabase();
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'Wheel', email: 'options-wheel@example.test' })
    .returning({ id: schema.users.id });
  userId = row!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Wheel' });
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
      fields: fake.credentials,
      publicKey: keys.publicKey,
    }),
  );
  const platform = await as((tx) =>
    createPlatform(tx, { userId, name: 'Alpaca', provider: 'alpaca', credentialId: credential.id }),
  );
  await runBrokerChecks({
    db: t.worker.db,
    brokers,
    privateKey: keys.privateKey,
    logger: quiet,
    now: () => new Date(),
  });
  accountId = (await as(listPlatforms)).find((p) => p.id === platform.id)!.accounts[0]!.id;
  await as((tx) =>
    createFeed(tx, {
      userId,
      name: 'Alpaca prices',
      provider: 'alpaca',
      credentialId: credential.id,
      assetClasses: ['stock', 'etf'],
    }),
  );
  // The valuation reads the account and keeps the options level Alpaca reports.
  await valueAccount(
    { db: t.worker.db, providers, brokers, privateKey: keys.privateKey, logger: quiet, now },
    accountId,
    userId,
  );
}, 60_000);

afterAll(async () => {
  delete process.env.OPTIONS_TRADING_ENABLED;
  await t?.drop();
});

const strikeOf = (contract: string) => new Decimal(contract.slice(-8)).div(1000);
const contractOf = (r: { optionDetail: unknown }) =>
  (r.optionDetail as { contract?: string } | null)?.contract ?? '';
const entries = async (id: string) => (await intents(id)).filter((r) => r.phase === 'entry');

/** A Wheel on ZTSTA, U = 1, with test-sized specs (the domain suite plays the brief's own). */
function wheelOn(price: Decimal, put: Partial<OptionLeg>, call: Partial<OptionLeg> = {}) {
  // G7's limits with room for the demo price to drift over the weeks a test plays.
  const def = newWheelDefinition({ underlyingId: ztsta, accountId, price: price.times(1.2) });
  def.entry.orders = def.entry.orders.map((o) =>
    o.option
      ? {
          ...o,
          option: {
            ...o.option,
            ...(o.option.right === 'put' ? put : call),
            right: o.option.right,
          },
        }
      : o,
  );
  return def;
}

const capitalFor = (price: Decimal, lots = 1.3) => price.times(100).times(lots).toFixed(0);

async function runOf(strategyId: string) {
  const [rt] = await as((tx) =>
    tx
      .select({ id: schema.strategyRuntimes.id, state: schema.strategyRuntimes.state })
      .from(schema.strategyRuntimes)
      .where(eq(schema.strategyRuntimes.strategyId, strategyId)),
  );
  return rt!;
}

// Lifecycle tests play many worker passes over several simulated days; under CI
// load (db, worker and web suites at once) they take 2 to 5 s, so the 5 s default
// is no budget for them (CI run 46298984112). Their assertions are unchanged.
const LIFECYCLE = { timeout: 30_000 };

describe('the Wheel on paper', LIFECYCLE, () => {
  it('sells a put from cash, holds its assigned shares, sells a covered call at or above their cost, and sells a put again after the call-away (F1–F3, F7, A3)', async () => {
    clock = Date.parse('2026-10-06T14:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const putExpiry = addDays(nyDate(now()), 10);
    listAndQuote(putExpiry, atm, fair(atm), { fillAtMid: true });
    const s = await start(
      'Wheel ZTSTA',
      wheelOn(
        price,
        { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } },
        { expiryRule: { targetDte: 10, minDte: 1 } },
      ),
      capitalFor(price),
    );

    // F1: holding cash, the first decision sells 1 put.
    await pass();
    let sold = await entries(s.id);
    expect(sold).toHaveLength(1);
    expect(sold[0]!.optionDetail).toMatchObject({ sold: { kind: 'cash_secured_put' } });
    const putContract = contractOf(sold[0]!);
    expect(putContract).toContain('P');
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await entries(s.id)).map((r) => r.state)).toEqual(['filled']);
    // Once a day, and the open put pledges the cash: nothing more today or tomorrow.
    clock = Date.parse('2026-10-06T18:00:00Z');
    await pass();
    clock = Date.parse('2026-10-07T14:31:00Z');
    await pass();
    expect(await entries(s.id)).toHaveLength(1);

    // F2: the put is assigned before Thursday's open; the shares are recorded at the strike.
    clock = Date.parse('2026-10-08T12:00:00Z');
    await fake.assignOption(putContract, 'ZTSTA');
    await pass();
    let rows = await intents(s.id);
    const assigned = rows.filter((r) => (r.closeReason ?? '').startsWith('Assigned'));
    expect(assigned).toHaveLength(2);
    expect(assigned[1]).toMatchObject({ instrumentId: ztsta, quantity: '100', state: 'filled' });
    const basis = strikeOf(putContract);
    expect(new Decimal(assigned[1]!.averagePrice!).eq(basis)).toBe(true);

    // F7: the broker's record of it is due tomorrow, so today's decision sells nothing.
    clock = Date.parse('2026-10-08T14:31:00Z');
    await pass();
    clock += 60_000;
    await pass();
    expect(await entries(s.id)).toHaveLength(1);
    // A3: the shares are held: no order sells them.
    rows = await intents(s.id);
    expect(rows.filter((r) => r.instrumentId === ztsta && r.phase !== 'flatten')).toHaveLength(0);
    expect(rows.filter((r) => r.instrumentId === ztsta)).toHaveLength(1);

    // F2: confirmed the next morning, the decision sells 1 call, never below the shares' cost.
    clock = Date.parse('2026-10-09T14:31:00Z');
    const price2 = await ztstaPrice();
    const atm2 = Math.round(price2.toNumber());
    const callExpiry = addDays(nyDate(now()), 10);
    listAndQuote(callExpiry, atm2, fair(atm2), { fillAtMid: true });
    // The shares' price moves the strike band: list around the basis as well.
    listAndQuote(callExpiry, basis.toNumber(), fair(atm2), { fillAtMid: true });
    await pass();
    sold = await entries(s.id);
    expect(sold).toHaveLength(2);
    const call = sold[1]!;
    expect(call.optionDetail).toMatchObject({ sold: { kind: 'covered_call', maxLoss: '0.00' } });
    const callContract = contractOf(call);
    expect(strikeOf(callContract).gte(basis)).toBe(true);
    const rt = await runOf(s.id);
    expect(
      (rt.state as { wheel?: { last?: { calls: number; puts: number } } }).wheel?.last,
    ).toMatchObject({ calls: 1, puts: 0 });
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await entries(s.id)).map((r) => r.state)).toEqual(['filled', 'filled']);

    // F3: the call is assigned: the shares are called away at its strike.
    clock = Date.parse('2026-10-12T12:00:00Z');
    await fake.assignOption(callContract, 'ZTSTA');
    await pass();
    rows = await intents(s.id);
    const away = rows.filter(
      (r) => (r.closeReason ?? '').startsWith('Assigned') && r.instrumentId === ztsta,
    );
    expect(away).toHaveLength(2);
    expect(new Decimal(away[1]!.averagePrice!).eq(strikeOf(callContract))).toBe(true);

    // Back in cash: once the call-away is confirmed, the next decision sells a put again.
    clock = Date.parse('2026-10-13T14:31:00Z');
    const price3 = await ztstaPrice();
    const atm3 = Math.round(price3.toNumber());
    listAndQuote(addDays(nyDate(now()), 10), atm3, fair(atm3), { fillAtMid: true });
    await pass();
    sold = await entries(s.id);
    expect(sold).toHaveLength(3);
    expect(contractOf(sold[2]!)).toMatch(/P\d{8}$/);
    // One cycle for the whole run (G1).
    const cs = await cycles(s.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]?.status).toBe('open');
    // Nothing went to reconciliation.
    const incidents = await as((tx) =>
      tx
        .select({ kind: schema.executionIncidents.kind })
        .from(schema.executionIncidents)
        .where(eq(schema.executionIncidents.userId, userId)),
    );
    expect(incidents.filter((i) => i.kind === 'reconciliation_mismatch')).toEqual([]);

    // W3 (N407, N408): once the new put fills, three sales, each with what became of it,
    // and the run's attribution.
    await fake.tick();
    clock += 5_000;
    await pass();
    const run = await runOf(s.id);
    const sales = await as((tx) => listWheelSales(tx, [run.id]));
    const mine = sales.get(run.id)!;
    expect(mine.sales.map((x) => [x.right, x.status, x.confirmation])).toEqual([
      ['put', 'open', 'none'],
      ['call', 'called_away', 'confirmed'],
      ['put', 'assigned', 'confirmed'],
    ]);
    const calledAway = mine.sales[1]!;
    expect(new Decimal(calledAway.shareBasis!).eq(basis)).toBe(true);
    expect(new Decimal(calledAway.sharePl!).gte(0)).toBe(true);
    const premium = mine.sales.reduce((sum, x) => sum.plus(x.premium), new Decimal(0));
    expect(new Decimal(mine.attribution.total).eq(premium.plus(calledAway.sharePl!))).toBe(true);
    expect(mine.attribution).toMatchObject({ sales: 3, assigned: 1, calledAway: 1 });
    // Cycle records §4.4: put → assignment → call called away is one campaign; the new put opens
    // the second. Their totals add up to the attribution, and every sale kept its unit.
    expect(mine.units).toBe(1);
    expect(mine.sales.map((x) => x.unit)).toEqual([1, 1, 1]);
    expect(
      mine.campaigns.campaigns.map((c) => [
        c.seq,
        c.endedBy,
        c.saleIds.length,
        c.closedAt !== null,
      ]),
    ).toEqual([
      [1, 'called_away', 2, true],
      [2, null, 1, false],
    ]);
    expect(
      mine.campaigns.campaigns.reduce((sum, c) => sum.plus(c.total), new Decimal(0)).toFixed(2),
    ).toBe(mine.attribution.total);
    expect(mine.campaigns.unsegmented).toBeNull();
    // The cycle record (Execution › Cycles) carries the same split.
    const [record] = await as((tx) => listCycleTrades(tx, { runtimeIds: [run.id] }));
    expect(record?.campaigns).toEqual(mine.campaigns);
    // G9: each told once, however many passes ran since.
    clock += 60_000;
    await pass();
    const told = await as((tx) =>
      tx
        .select({ kind: schema.notifications.kind, title: schema.notifications.title })
        .from(schema.notifications)
        .where(eq(schema.notifications.resourceType, 'wheel_sale')),
    );
    expect(told.map((n) => n.kind).sort()).toEqual(['option_assigned', 'option_called_away']);
    expect(told.find((n) => n.kind === 'option_called_away')?.title).toContain(
      `called away at ${strikeOf(callContract)}`,
    );
    await stop(s.id);
    // §4.4: a stored row left open (the worker syncs only running runs, so a contract closed
    // after Stop stays open there) reads what the fills say, in the Sales section and the record.
    await t.owner.db
      .update(schema.wheelSales)
      .set({ status: 'open', closedAt: null, closeIntentId: null, sharePl: null, shareBasis: null })
      .where(eq(schema.wheelSales.id, calledAway.id));
    const stale = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!;
    expect(stale.sales.map((x) => [x.status, x.closedAt, x.sharePl])).toEqual(
      mine.sales.map((x) => [x.status, x.closedAt, x.sharePl]),
    );
    expect(stale.sales[1]?.closeReason).toEqual(calledAway.closeReason);
    expect(stale.campaigns).toEqual(mine.campaigns);
    const [staleRecord] = await as((tx) => listCycleTrades(tx, { runtimeIds: [run.id] }));
    expect(staleRecord?.campaigns).toEqual(mine.campaigns);
    // Totals are net of every fee (N541): a broker fee charged to the first put's fill comes
    // off its sale, its campaign and the attribution alike, and they still add up.
    const [putFill] = await t.owner.db
      .select({ id: schema.fills.id })
      .from(schema.fills)
      .where(eq(schema.fills.intentId, sold[0]!.id));
    const [fee] = await t.owner.db
      .insert(schema.brokerFees)
      .values({
        userId,
        accountId,
        externalId: 'wheel-fee-test',
        tradeDate: '2026-10-05',
        kind: 'reg',
        amount: '0.08',
        description: 'REG fee',
        attributed: true,
      })
      .returning({ id: schema.brokerFees.id });
    await t.owner.db.insert(schema.brokerFeeShares).values({
      userId,
      feeId: fee!.id,
      fillId: putFill!.id,
      runtimeId: run.id,
      amount: '0.08',
    });
    const net = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!;
    const less = (v: string) => new Decimal(v).minus('0.08').toFixed(2);
    expect(net.sales[2]?.premium).toBe(less(mine.sales[2]!.premium));
    expect(net.campaigns.campaigns[0]?.total).toBe(less(mine.campaigns.campaigns[0]!.total));
    expect(net.attribution.total).toBe(less(mine.attribution.total));
    expect(
      net.campaigns.campaigns.reduce((sum, c) => sum.plus(c.total), new Decimal(0)).toFixed(2),
    ).toBe(net.attribution.total);
    const [netRecord] = await as((tx) => listCycleTrades(tx, { runtimeIds: [run.id] }));
    expect(netRecord?.campaigns).toEqual(net.campaigns);
  });

  it('pauses the run and marks the sale superseded when the broker never records an assignment (O275, F7)', async () => {
    clock = Date.parse('2026-10-14T14:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    listAndQuote(addDays(nyDate(now()), 10), atm, fair(atm), { fillAtMid: true });
    const s = await start(
      'Wheel ZTSTA unconfirmed',
      wheelOn(price, { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } }),
      capitalFor(price),
    );
    await pass();
    await fake.tick();
    clock += 5_000;
    await pass();
    const putContract = contractOf((await entries(s.id))[0]!);
    // Assigned Thursday morning, and Alpaca never posts the record.
    clock = Date.parse('2026-10-15T12:00:00Z');
    await fake.assignOption(putContract, 'ZTSTA', { record: false });
    await pass();
    const run = await runOf(s.id);
    const status = async () =>
      (
        await as((tx) =>
          tx
            .select({ status: schema.strategyRuntimes.status })
            .from(schema.strategyRuntimes)
            .where(eq(schema.strategyRuntimes.id, run.id)),
        )
      )[0]?.status;
    // Friday, the next full session: still missing, it keeps waiting and selling nothing.
    clock = Date.parse('2026-10-16T15:00:00Z');
    await pass();
    expect(await status()).toBe('running');
    let sale = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!.sales[0]!;
    expect([sale.status, sale.confirmation]).toEqual(['assigned', 'awaiting']);
    expect(await entries(s.id)).toHaveLength(1);
    // After Friday's close: an incident, the run paused, the sale superseded.
    clock = Date.parse('2026-10-16T21:30:00Z');
    await pass();
    expect(await status()).toBe('paused');
    const incident = (
      await as((tx) =>
        tx
          .select({
            kind: schema.executionIncidents.kind,
            summary: schema.executionIncidents.summary,
          })
          .from(schema.executionIncidents)
          .where(eq(schema.executionIncidents.runtimeId, run.id)),
      )
    )[0];
    expect(incident?.kind).toBe('reconciliation_mismatch');
    expect(incident?.summary).toContain('marked superseded');
    clock += 60_000;
    await pass();
    sale = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!.sales[0]!;
    expect([sale.status, sale.confirmation]).toEqual(['superseded', 'superseded']);
    // It waits for a person: the pause doesn't lift itself on the next session.
    clock = Date.parse('2026-10-19T14:45:00Z');
    await pass();
    expect(await status()).toBe('paused');
    // Stopped and closed, so the shares don't stay on the account for the tests after.
    await stop(s.id);
    await as((tx) => closePositions(tx, userId, { runtimeId: run.id }));
    for (let i = 0; i < 3; i++) {
      clock += 5_000;
      await pass();
      await fake.tick();
    }
    clock += 5_000;
    await pass();
  });

  it('holds a short put through expiry day and settles it at 0 when it expires out of the money (F8, F1)', async () => {
    clock = Date.parse('2026-10-20T14:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 3);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const s = await start(
      'Wheel ZTSTA expiry',
      wheelOn(price, {
        strikeRule: { type: 'moneynessPct', pct: 8 },
        expiryRule: { targetDte: 3, minDte: 1 },
      }),
      capitalFor(price),
    );
    await pass();
    await fake.tick();
    clock += 5_000;
    await pass();
    const [put] = await entries(s.id);
    expect(put?.state).toBe('filled');
    const contract = contractOf(put!);

    // F8: 15:35 New York on expiry day: a Wheel's put is not closed.
    clock = Date.parse(`${expiry}T19:35:00Z`);
    await pass();
    clock += 10 * 60_000;
    await pass();
    expect((await intents(s.id)).filter((r) => r.phase === 'flatten')).toEqual([]);

    // After the close the broker drops it; the next pass settles it at 0.
    clock = Date.parse(`${expiry}T21:30:00Z`);
    await fake.expireOption(contract);
    clock = Date.parse(`${addDays(expiry, 3)}T14:31:00Z`);
    const atm2 = Math.round((await ztstaPrice()).toNumber());
    listAndQuote(addDays(nyDate(now()), 3), atm2, fair(atm2), { fillAtMid: true });
    await pass();
    const rows = await intents(s.id);
    const expired = rows.find((r) => r.phase === 'flatten');
    expect(expired).toMatchObject({ state: 'filled', averagePrice: '0' });
    expect(expired?.closeReason).toMatch(/^Expired worthless/);
    // F1: the premium is kept, the cycle stays open, and the next decision sells a put.
    const sold = await entries(s.id);
    expect(sold).toHaveLength(2);
    expect(contractOf(sold[1]!)).toMatch(/P\d{8}$/);
    const cs = await cycles(s.id);
    expect(cs.map((c) => c.status)).toEqual(['open']);
    await stop(s.id);
  });

  it('never sells earmarked shares before their call is bought back, even on a close after Stop (F6)', async () => {
    clock = Date.parse('2026-10-27T14:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 10);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const s = await start(
      'Wheel ZTSTA earmark',
      wheelOn(
        price,
        { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } },
        { expiryRule: { targetDte: 10, minDte: 1 } },
      ),
      capitalFor(price),
    );
    await pass();
    await fake.tick();
    clock += 5_000;
    await pass();
    const putContract = contractOf((await entries(s.id))[0]!);
    clock = Date.parse('2026-10-28T12:00:00Z');
    await fake.assignOption(putContract, 'ZTSTA');
    await pass();
    clock = Date.parse('2026-10-29T14:31:00Z');
    const atm2 = Math.round((await ztstaPrice()).toNumber());
    listAndQuote(addDays(nyDate(now()), 10), atm2, fair(atm2), { fillAtMid: true });
    listAndQuote(addDays(nyDate(now()), 10), strikeOf(putContract).toNumber(), fair(atm2), {
      fillAtMid: true,
    });
    await pass();
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await entries(s.id)).map((r) => r.state)).toEqual(['filled', 'filled']);

    // Stop, then close both: the call's buy-back goes; the shares wait for it.
    await stop(s.id);
    const run = await runOf(s.id);
    await as((tx) => closePositions(tx, userId, { runtimeId: run.id }));
    clock += 5_000;
    await pass();
    const closes = (await intents(s.id)).filter(
      (r) => r.phase === 'flatten' && !(r.closeReason ?? '').startsWith('Assigned'),
    );
    const shareClose = closes.find((r) => r.instrumentId === ztsta);
    const callClose = closes.find((r) => r.instrumentId !== ztsta);
    expect(shareClose?.state).toBe('ready');
    expect(callClose?.state).not.toBe('ready');
    // Once the call is bought back, the shares go.
    await fake.tick();
    clock += 5_000;
    await pass();
    clock += 5_000;
    await pass();
    const after = (await intents(s.id)).find((r) => r.id === shareClose!.id);
    expect(after?.state).not.toBe('ready');
  });

  it('holds an options close asked for after hours until the open, with one note (N827)', async () => {
    // 10:31 AM New York, after the Wheel's 10:00 decision.
    clock = Date.parse('2026-11-10T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    listAndQuote(addDays(nyDate(now()), 10), atm, fair(atm), { fillAtMid: true });
    const s = await start(
      'Wheel ZTSTA evening close',
      wheelOn(price, { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } }),
      capitalFor(price),
    );
    await pass();
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await entries(s.id)).map((r) => r.state)).toEqual(['filled']);

    // 6:30 PM New York: Stop, then Close. Alpaca would refuse an option market order now.
    clock = Date.parse('2026-11-10T23:30:00Z');
    await stop(s.id);
    const run = await runOf(s.id);
    await as((tx) => closePositions(tx, userId, { runtimeId: run.id }));
    for (let i = 0; i < 3; i++) {
      clock += 5_000;
      await pass();
    }
    const [close] = (await intents(s.id)).filter((r) => r.phase === 'flatten');
    expect(close?.state).toBe('ready');
    const notes = await as((tx) =>
      tx
        .select({ payload: schema.orderEvents.payload })
        .from(schema.orderEvents)
        .where(eq(schema.orderEvents.intentId, close!.id)),
    );
    expect(
      notes.filter((n) => (n.payload as { kind?: string }).kind === 'held_for_open'),
    ).toHaveLength(1);

    // The next open: it is sent.
    clock = Date.parse('2026-11-11T14:31:00Z');
    await pass();
    const sent = (await intents(s.id)).find((r) => r.id === close!.id);
    expect(sent?.state).not.toBe('ready');
    await fake.tick();
    clock += 5_000;
    await pass();
  });

  it('refuses to start a set that allows undefined risk (N560, ADR 0154)', async () => {
    clock = Date.parse('2026-11-03T14:31:00Z');
    const price = await ztstaPrice();
    const one = removeProcessBlock(
      wheelOn(price, { strikeRule: { type: 'atm' } }),
      WHEEL_CALL_LEG_ID,
    );
    const set = addBlockLeg(one, WHEEL_PUT_LEG_ID, 'call', () => 'naked-call', 'sell');
    const def: StrategyDefinition = {
      ...set,
      process: {
        ...set.process!,
        blocks: set.process!.blocks.map((b) => ({
          ...b,
          allowUndefinedRisk: true,
          on: {
            expired: { kind: 'repeat' as const },
            assigned: { kind: 'repeat' as const },
            closedEarly: { kind: 'repeat' as const },
          },
        })),
      },
    };
    await expect(start('Short straddle ZTSTA', def, capitalFor(price))).rejects.toMatchObject({
      message: 'Alpaca does not accept uncovered short options.',
      details: { reason: 'undefined_risk' },
    });
  });

  it('shares its stock with a stock run on an account taking stocks and options together, and still settles its assignment (N932)', async () => {
    clock = Date.parse('2026-11-10T15:31:00Z');
    await t.owner.db
      .update(schema.tradingAccounts)
      .set({ mixedTrading: true })
      .where(eq(schema.tradingAccounts.id, accountId));
    const started: string[] = [];
    try {
      const price = await ztstaPrice();
      const atm = Math.round(price.toNumber());
      // A stock run buying 7 ZTSTA shares and holding them.
      const stock = createDefinition();
      const series = {
        instrumentId: ztsta,
        field: 'close' as const,
        interval: '1d' as const,
        adjustment: 'split_and_dividend' as const,
        session: 'regular' as const,
        offset: 0,
      };
      stock.entry.condition.children = [
        {
          kind: 'comparison',
          id: 'in',
          operator: 'gt',
          left: { kind: 'market', id: 'in-px', ...series },
          right: { kind: 'constant', id: 'in-k', value: '0' },
        },
      ];
      stock.exit.condition.children = [
        {
          kind: 'comparison',
          id: 'out',
          operator: 'lt',
          left: { kind: 'market', id: 'out-px', ...series },
          right: { kind: 'constant', id: 'out-k', value: '0' },
        },
      ];
      const leg = {
        instrumentId: ztsta,
        accountId,
        quantity: { type: 'units' as const, value: '7', rounding: 'down' as const },
        orderType: 'market' as const,
        timeInForce: 'day' as const,
        timing: { mode: 'immediate' as const },
      };
      stock.entry.orders = [{ id: 'buy', legLabel: 'Buy', side: 'buy', ...leg }];
      stock.exit.orders = [{ id: 'sell', legLabel: 'Sell', side: 'sell', ...leg }];
      const holder = await start('Stock ZTSTA beside the Wheel', stock, '10000');
      started.push(holder.id);

      // The Wheel takes the same stock on that account.
      const putExpiry = addDays(nyDate(now()), 10);
      listAndQuote(putExpiry, atm, fair(atm), { fillAtMid: true });
      const s = await start(
        'Wheel ZTSTA beside a stock run',
        wheelOn(
          price,
          { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } },
          { expiryRule: { targetDte: 10, minDte: 1 } },
        ),
        capitalFor(price),
      );
      started.push(s.id);
      // A second options run may not join it on that stock.
      await expect(
        start(
          'Wheel ZTSTA second',
          wheelOn(price, { strikeRule: { type: 'atm' } }),
          capitalFor(price),
        ),
      ).rejects.toMatchObject({ details: { reason: 'wheel_shared_stock' } });

      for (let i = 0; i < 3; i++) {
        await pass();
        await fake.tick();
        clock += 5_000;
      }
      await pass();
      const shares = (await intents(holder.id)).filter((r) => r.state === 'filled');
      expect(shares.map((r) => r.quantity)).toEqual(['7']);
      const sold = await entries(s.id);
      expect(sold.map((r) => r.state)).toEqual(['filled']);
      const putContract = contractOf(sold[0]!);

      const mismatches = async () =>
        (
          await as((tx) =>
            tx
              .select({ kind: schema.executionIncidents.kind })
              .from(schema.executionIncidents)
              .where(eq(schema.executionIncidents.userId, userId)),
          )
        ).filter((i) => i.kind === 'reconciliation_mismatch').length;
      const before = await mismatches();
      // Assigned overnight: the broker now holds 107 shares; 100 are the Wheel's.
      clock = Date.parse('2026-11-12T13:00:00Z');
      await fake.assignOption(putContract, 'ZTSTA');
      await pass();
      const assigned = (await intents(s.id)).filter((r) =>
        (r.closeReason ?? '').startsWith('Assigned'),
      );
      expect(assigned).toHaveLength(2);
      expect(assigned[1]).toMatchObject({ instrumentId: ztsta, quantity: '100', state: 'filled' });
      // The stock run's 7 shares stay its own, and nothing went to reconciliation.
      expect(
        (await intents(holder.id)).filter((r) => (r.closeReason ?? '').startsWith('Assigned')),
      ).toEqual([]);
      expect(await mismatches()).toBe(before);
    } finally {
      for (const id of started) await stop(id);
      await t.owner.db
        .update(schema.tradingAccounts)
        .set({ mixedTrading: false })
        .where(eq(schema.tradingAccounts.id, accountId));
    }
  });

  it('is the only run on its account trading its stock (O276)', async () => {
    clock = Date.parse('2026-11-03T14:31:00Z');
    const price = await ztstaPrice();
    const def = wheelOn(price, { strikeRule: { type: 'atm' } });
    const first = await start('Wheel ZTSTA one', def, capitalFor(price));
    await expect(start('Wheel ZTSTA two', def, capitalFor(price))).rejects.toMatchObject({
      details: { reason: 'wheel_shared_stock' },
    });
    await stop(first.id);
    const second = await start('Wheel ZTSTA three', def, capitalFor(price));
    await stop(second.id);
  });
  it('counts state-machine runs on both sides (ADR 0169)', async () => {
    clock = Date.parse('2026-11-03T14:31:00Z');
    const price = await ztstaPrice();
    const wheel = wheelOn(price, { strikeRule: { type: 'atm' } });
    const base = createMachineDefinition();
    const machine: MachineDefinition = {
      ...base,
      trade: { kind: 'signals', instrumentIds: [ztsta] },
      machine: {
        ...base.machine,
        states: base.machine.states.map((st, i) =>
          i === 0 ? { ...st, targets: [{ instrumentId: ztsta, weightPct: '50' }] } : st,
        ),
      },
    };
    const otherId = '00000000-0000-4000-8000-000000000169';
    // A machine can't take a running Wheel's stock.
    const w = await start('Wheel ZTSTA vs machine', wheel, capitalFor(price));
    const [run] = await as((tx) =>
      tx
        .select({ accountId: schema.strategyRuntimes.accountId })
        .from(schema.strategyRuntimes)
        .where(eq(schema.strategyRuntimes.strategyId, w.id)),
    );
    const accountId = run!.accountId!;
    expect(
      await as((tx) =>
        wheelAccountProblem(tx, { strategyId: otherId, accountId, definition: machine }),
      ),
    ).toContain('The options process "Wheel ZTSTA vs machine"');
    // A machine on another stock is no clash.
    const elsewhere: MachineDefinition = {
      ...machine,
      machine: {
        ...machine.machine,
        states: machine.machine.states.map((st) => ({ ...st, targets: [] })),
      },
    };
    expect(
      await as((tx) =>
        wheelAccountProblem(tx, { strategyId: otherId, accountId, definition: elsewhere }),
      ),
    ).toBeUndefined();
    await stop(w.id);
    // A Wheel can't take a running machine's stock.
    const m = await start('Machine ZTSTA', machine as unknown as StrategyDefinition);
    expect(
      await as((tx) =>
        wheelAccountProblem(tx, { strategyId: otherId, accountId, definition: wheel }),
      ),
    ).toContain('"Machine ZTSTA" already trades this stock');
    await stop(m.id);
  });
});
