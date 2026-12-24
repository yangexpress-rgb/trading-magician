import { AlpacaRequestBudget } from '@tm/alpaca';
import { FAKE_ALPACA_DATA_URL, FAKE_ALPACA_TRADING_URL, FakeAlpaca } from '@tm/alpaca/testing';
import {
  claimRuntimes,
  closePositions,
  createCredential,
  createFeed,
  createPlatform,
  createStrategy,
  and,
  eq,
  generateCredentialKeyPair,
  listCycleTrades,
  listPlatforms,
  listWheelSales,
  provisionWorkspace,
  registerInstrument,
  schema,
  startStrategy,
  stopStrategy,
  updateStrategy,
  validateStoredStrategy,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import {
  addBlockLeg,
  addDays,
  newAssetBlock,
  newWheelDefinition,
  removeProcessBlock,
  WHEEL_CALL_LEG_ID,
  WHEEL_PUT_LEG_ID,
  nyDate,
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
 * The process amendment on paper (v0.1, ADR 0128; N424 to N428), AF1 to AF7
 * through the worker against the fake Alpaca, with OPTIONS_TRADING_ENABLED on
 * for this file only (AF8 and the lot ledger's safety check are in the domain
 * suite, `process-amendment.test.ts`). A leg set opens and closes together;
 * an Asset block buys or sells its unit's lot at market and completes Filled.
 * Its own database and fake, so the share lots its runs hold never meet
 * another suite's.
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
  workerId: 'worker-amendment',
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
  const claimed = await claimRuntimes(t.worker.db, 'worker-amendment', {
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
        eligibleAt: schema.orderIntents.eligibleAt,
      })
      .from(schema.orderIntents)
      .innerJoin(schema.brokerOrders, eq(schema.brokerOrders.intentId, schema.orderIntents.id))
      .where(eq(schema.orderIntents.strategyId, strategyId))
      // Rows of one pass share a time: a decision comes before its sit-out, a set's call before its put.
      .orderBy(
        schema.orderIntents.createdAt,
        schema.orderIntents.attempt,
        schema.orderIntents.legLabel,
      ),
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
    .values({ name: 'Amendment', email: 'options-amendment@example.test' })
    .returning({ id: schema.users.id });
  userId = row!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Amendment' });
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

type Block = NonNullable<StrategyDefinition['process']>['blocks'][number];

/** The preset with each block changed by `edit`, by block id. */
function processOf(
  def: StrategyDefinition,
  edit: Partial<Record<string, (b: Block) => Block>>,
): StrategyDefinition {
  return {
    ...def,
    process: {
      ...def.process!,
      blocks: def.process!.blocks.map((b) => edit[b.id]?.(b) ?? b),
    },
  };
}

const transitions = (runtimeId: string) =>
  as((tx) =>
    tx
      .select({
        kind: schema.strategyTransitions.kind,
        from: schema.strategyTransitions.fromStateId,
        to: schema.strategyTransitions.toStateId,
        outcome: schema.strategyTransitions.outcome,
        rowId: schema.strategyTransitions.rowId,
        why: schema.strategyTransitions.why,
      })
      .from(schema.strategyTransitions)
      .where(eq(schema.strategyTransitions.runtimeId, runtimeId))
      .orderBy(schema.strategyTransitions.seq),
  );

const runStatus = async (runtimeId: string) =>
  (
    await as((tx) =>
      tx
        .select({ status: schema.strategyRuntimes.status })
        .from(schema.strategyRuntimes)
        .where(eq(schema.strategyRuntimes.id, runtimeId)),
    )
  )[0]?.status;

interface ProcessStateView {
  process?: {
    tracks: { unit: number; blockId: string; ended?: boolean; open?: unknown }[];
    endedReason?: string;
  };
  wheel?: { last?: { calls: number; puts: number; buys?: number; why: string[] } };
}
const stateOf = async (strategyId: string) => (await runOf(strategyId)).state as ProcessStateView;

/** Places the day's orders and fills them. New York is on standard time from 2026-11-01: 15:31Z is 10:31 there. */
async function sellAndFill() {
  await pass();
  await fake.tick();
  clock += 5_000;
  await pass();
}

interface AmendmentState extends ProcessStateView {
  process?: ProcessStateView['process'] & {
    tracks: { unit: number; blockId: string; ended?: boolean; open?: unknown; lots?: number }[];
  };
}
const amended = async (strategyId: string) => (await stateOf(strategyId)) as AmendmentState;

const SELL = 'sell-all';
const BUY = 'buy-lot';

/** Adds an Asset block (N426) to a process, its Filled leading to `filled`. */
function withAsset(
  def: StrategyDefinition,
  side: 'buy' | 'sell',
  id: string,
  filled: Block['on']['filled'],
): StrategyDefinition {
  const { block, leg } = newAssetBlock(def, side, () => id);
  return {
    ...def,
    entry: { ...def.entry, orders: [...def.entry.orders, leg] },
    process: { ...def.process!, blocks: [...def.process!.blocks, { ...block, on: { filled } }] },
  };
}

/** The run's own ZTSTA shares, from its fills (as its book counts them). */
const sharesOf = async (runtimeId: string) =>
  (
    await as((tx) =>
      tx
        .select({ quantity: schema.fills.quantity, direction: schema.orderIntents.direction })
        .from(schema.fills)
        .innerJoin(schema.orderIntents, eq(schema.orderIntents.id, schema.fills.intentId))
        .where(
          and(
            eq(schema.orderIntents.runtimeId, runtimeId),
            eq(schema.orderIntents.instrumentId, ztsta),
          ),
        ),
    )
  ).reduce(
    (a, r) => (r.direction === 'buy' ? a.plus(r.quantity) : a.minus(r.quantity)),
    new Decimal(0),
  );

/** Stops the run and closes what it holds, so nothing stays on the account for the next test. */
async function stopAndClose(strategyId: string, runtimeId: string) {
  if ((await runStatus(runtimeId)) !== 'stopped') await stop(strategyId);
  // A run left holding nothing has nothing to close.
  await as((tx) => closePositions(tx, userId, { runtimeId })).catch(() => undefined);
  for (let i = 0; i < 4; i++) {
    clock += 5_000;
    await pass();
    await fake.tick();
  }
}

/** Lets a sold contract expire out of the money: the late price marks it, the broker drops it. */
async function expireSold(expiry: string, contract: string) {
  clock = Date.parse(`${expiry}T20:35:00Z`);
  await pass();
  clock += 10 * 60_000;
  await pass();
  clock = Date.parse(`${expiry}T21:30:00Z`);
  await fake.expireOption(contract);
}

/** Process with Block 1 selling puts, Assigned and Expired going to an Asset Sell that ends the run. */
function cleanupOn(price: Decimal, put: Partial<OptionLeg>): StrategyDefinition {
  const base = removeProcessBlock(wheelOn(price, put), WHEEL_CALL_LEG_ID);
  const def = withAsset(base, 'sell', SELL, { kind: 'end' });
  return processOf(def, {
    [WHEEL_PUT_LEG_ID]: (b) => ({
      ...b,
      on: {
        expired: { kind: 'block', blockId: SELL },
        assigned: { kind: 'block', blockId: SELL },
        closedEarly: { kind: 'repeat' },
      },
    }),
  });
}

describe('the process amendment on paper', LIFECYCLE, () => {
  it('AF1: a straddle set closes both legs on its combined profit target (Closed early), then settles both at expiry (Expired)', async () => {
    clock = Date.parse('2026-11-02T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 3);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const one = removeProcessBlock(
      wheelOn(price, { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 3, minDte: 1 } }),
      WHEEL_CALL_LEG_ID,
    );
    const call = one.entry.orders[0]!;
    const single: StrategyDefinition = processOf(
      {
        ...one,
        entry: {
          ...one.entry,
          orders: [
            {
              ...call,
              side: 'buy',
              legLabel: 'Buy call',
              option: { ...call.option!, right: 'call' },
            },
          ],
        },
      },
      {
        [WHEEL_PUT_LEG_ID]: (b) => ({
          id: b.id,
          exits: [{ kind: 'optionTarget', id: 'af1-target', pct: '50' }],
          on: { expired: { kind: 'end' }, closedEarly: { kind: 'repeat' } },
        }),
      },
    );
    const def = addBlockLeg(single, WHEEL_PUT_LEG_ID, 'put', () => 'af1-put');
    const s = await start('Straddle ZTSTA', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    let bought = await entries(s.id);
    expect(bought.map((r) => r.state)).toEqual(['filled', 'filled']);
    const [c1, p1] = bought.map(contractOf) as [string, string];
    // Both legs at the money: one strike, one expiry.
    expect([c1.slice(-9, -8), p1.slice(-9, -8)]).toEqual(['C', 'P']);
    expect(c1.slice(0, -9)).toBe(p1.slice(0, -9));
    expect(strikeOf(c1).eq(strikeOf(p1))).toBe(true);

    // A large move: the call is worth three times as much, the set double. Both legs close.
    quoteAll(expiry, atm, (r, k) => fair(atm)(r, k) * (r === 'call' ? 3 : 1), { fillAtMid: true });
    clock += 60_000;
    await pass();
    const exits = (await intents(s.id)).filter((r) => r.phase === 'flatten');
    expect(exits.map(contractOf).sort()).toEqual([c1, p1].sort());
    expect(exits[0]?.closeReason).toBe(
      "Closed early: Block 1 (Buy call + put)'s profit target of 50.00% was reached on the set, so the app closes every leg of the set and the block's Closed early transition follows.",
    );
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'closed_early'],
    ]);
    // Each leg its own record under the block; the set's result is their sum.
    let sold = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!;
    expect(sold.sales.map((x) => [x.side, x.blockId, x.status])).toEqual([
      ['long', WHEEL_PUT_LEG_ID, 'sold'],
      ['long', WHEEL_PUT_LEG_ID, 'sold'],
    ]);
    const sum = sold.sales.reduce((a, x) => a.plus(x.premium).minus(x.closeCost), new Decimal(0));
    expect(sold.attribution.longLegs).toBe(sum.toFixed(2));
    expect(sum.gt(0)).toBe(true);
    // Its cycle record reads the set as one bought straddle (cycle-records brief v0.2 §4.1):
    // a process places each leg on its own, in one pass. A debit trade's max loss is the debit paid.
    const [record] = await as((tx) => listCycleTrades(tx, { runtimeIds: [run.id] }));
    const debit = bought
      .reduce(
        (a, r) => a.plus(new Decimal(r.averagePrice!).times(r.quantity).times(100)),
        new Decimal(0),
      )
      .toFixed(2);
    expect(record?.option).toMatchObject({
      structure: 'Long straddle',
      kind: 'debit',
      dteAtEntry: 3,
      maxLoss: debit,
      maxLossBasis: 'debit_paid',
    });

    // Repeat: the next decision buys the set again, and it runs to expiry.
    clock = Date.parse('2026-11-03T15:31:00Z');
    const atm2 = Math.round((await ztstaPrice()).toNumber());
    const expiry2 = addDays(nyDate(now()), 3);
    listAndQuote(expiry2, atm2, fair(atm2), { fillAtMid: true });
    await sellAndFill();
    bought = await entries(s.id);
    expect(bought.map((r) => r.state)).toEqual(['filled', 'filled', 'filled', 'filled']);
    // Expiry day from 15:00 New York: the standard close sells both legs, which is Expired.
    clock = Date.parse(`${expiry2}T20:05:00Z`);
    quoteAll(expiry2, atm2, fair(atm2), { fillAtMid: true });
    await pass();
    const closes = (await intents(s.id)).filter((r) => r.phase === 'flatten').slice(2);
    expect(closes).toHaveLength(2);
    expect(closes.every((r) => r.closeReason?.startsWith('Closed before expiry'))).toBe(true);
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'closed_early'],
      [WHEEL_PUT_LEG_ID, 'end', 'expired'],
    ]);
    expect(await runStatus(run.id)).toBe('stopped');
    expect((await stateOf(s.id)).process?.endedReason).toBe(
      'The process ended at Block 1, holding nothing',
    );
    sold = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!;
    expect(sold.sales.map((x) => x.status)).toEqual(['expired', 'expired', 'sold', 'sold']);
  });

  it('AF5: a unit reaches an Asset Sell holding nothing: it completes the same pass, Filled, and its transition fires', async () => {
    clock = Date.parse('2026-11-09T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 3);
    listAndQuote(expiry, Math.round(atm * 0.92), fair(atm), { fillAtMid: true });
    const def = cleanupOn(price, {
      strikeRule: { type: 'moneynessPct', pct: 8 },
      expiryRule: { targetDte: 3, minDte: 1 },
    });
    const s = await start('Cleanup ZTSTA empty', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const put = contractOf((await entries(s.id))[0]!);
    // The put expires worthless: the unit goes to the Asset Sell holding no shares.
    await expireSold(expiry, put);
    clock = Date.parse(`${addDays(expiry, 1)}T15:31:00Z`);
    await pass();
    const moves = await transitions(run.id);
    expect(moves.map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, SELL, 'expired'],
      [SELL, 'end', 'filled'],
    ]);
    expect((moves[1]!.why as { words: string }[])[0]?.words).toBe(
      'Block 2 (Sell shares) held no shares; nothing to sell, so the run ends the process there.',
    );
    // Nothing was sold: no share order at all, and the run stopped flat.
    expect(await entries(s.id)).toHaveLength(1);
    expect(await runStatus(run.id)).toBe('stopped');
    expect((await stateOf(s.id)).process?.endedReason).toBe(
      'The process ended at Block 2, holding nothing',
    );
  });

  it('AF3, AF6: assignment cleanup to End; the Asset Sell waits while the assignment awaits the broker’s record, then sells (F7)', async () => {
    clock = Date.parse('2026-11-16T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    // Wednesday 2026-11-25, before Thanksgiving.
    listAndQuote(addDays(nyDate(now()), 9), atm, fair(atm), { fillAtMid: true });
    const def = cleanupOn(price, {
      strikeRule: { type: 'atm' },
      expiryRule: { targetDte: 10, minDte: 1 },
    });
    const s = await start('Cleanup ZTSTA assigned', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const put = contractOf((await entries(s.id))[0]!);
    // Assigned Tuesday morning; Alpaca posts its record at the end of the day.
    clock = Date.parse('2026-11-17T12:00:00Z');
    await fake.assignOption(put, 'ZTSTA');
    await pass();
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: SELL, lots: 1 },
    ]);
    expect((await sharesOf(run.id)).toString()).toBe('100');
    // AF6: the day's decision waits for the record: no sale, no nothing-to-sell completion.
    clock = Date.parse('2026-11-17T15:31:00Z');
    await pass();
    clock += 30 * 60_000;
    await pass();
    expect(await entries(s.id)).toHaveLength(1);
    expect((await transitions(run.id)).map((r) => r.outcome)).toEqual(['assigned']);
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: SELL, lots: 1 },
    ]);
    // The record arrived overnight: Wednesday's decision sells the 100 shares at market.
    clock = Date.parse('2026-11-18T15:31:00Z');
    await pass();
    const sale = (await entries(s.id)).at(-1)!;
    expect(sale).toMatchObject({ orderType: 'market', quantity: '100', instrumentId: ztsta });
    await fake.tick();
    clock += 5_000;
    await pass();
    // AF3: Filled ends the run, flat, and the reason says so.
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, SELL, 'assigned'],
      [SELL, 'end', 'filled'],
    ]);
    expect(await runStatus(run.id)).toBe('stopped');
    expect((await stateOf(s.id)).process?.endedReason).toBe(
      'The process ended at Block 2, holding nothing',
    );
    expect((await sharesOf(run.id)).toString()).toBe('0');
    // The sale is in the attribution: its fill less the assigned strike.
    const sold = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!;
    expect(sold.assetTrades.map((x) => [x.side, x.blockId, x.shares])).toEqual([
      ['sell', SELL, '100'],
    ]);
    const fill = new Decimal(sold.assetTrades[0]!.price);
    expect(new Decimal(sold.attribution.assetTrades).toFixed(2)).toBe(
      fill.minus(strikeOf(put)).times(100).minus(sold.assetTrades[0]!.fee).toFixed(2),
    );
    expect(sold.attribution.total).toBe(
      new Decimal(sold.attribution.putPremium).plus(sold.attribution.assetTrades).toFixed(2),
    );
  });

  it('AF2: a wheel with an exit: the call expires, the Asset Sell sells the 100 shares, and the next decision sells a put again', async () => {
    clock = Date.parse('2026-11-30T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    listAndQuote(addDays(nyDate(now()), 10), atm, fair(atm), { fillAtMid: true });
    const wheel = wheelOn(
      price,
      { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } },
      { strikeRule: { type: 'moneynessPct', pct: 8 }, expiryRule: { targetDte: 1, minDte: 1 } },
    );
    const def = processOf(
      withAsset(wheel, 'sell', SELL, { kind: 'block', blockId: WHEEL_PUT_LEG_ID }),
      {
        [WHEEL_CALL_LEG_ID]: (b) => ({
          ...b,
          on: { ...b.on, expired: { kind: 'block', blockId: SELL } },
        }),
      },
    );
    const s = await start('Wheel exit ZTSTA', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const put = contractOf((await entries(s.id))[0]!);
    clock = Date.parse('2026-12-01T12:00:00Z');
    await fake.assignOption(put, 'ZTSTA');
    await pass();
    expect((await sharesOf(run.id)).toString()).toBe('100');
    // Wednesday: the record is in; Block 2 sells a call that expires the next day.
    clock = Date.parse('2026-12-02T15:31:00Z');
    const a2 = Math.round((await ztstaPrice()).toNumber());
    const callExpiry = addDays(nyDate(now()), 1);
    listAndQuote(callExpiry, Math.round(a2 * 1.08), fair(a2), { fillAtMid: true });
    listAndQuote(
      callExpiry,
      Math.max(Math.round(a2 * 1.08), Math.ceil(strikeOf(put).toNumber())),
      fair(a2),
      {
        fillAtMid: true,
      },
    );
    await sellAndFill();
    const call = (await entries(s.id)).at(-1)!;
    expect(contractOf(call)).toMatch(/C\d{8}$/);
    expect(call.state).toBe('filled');
    await expireSold(callExpiry, contractOf(call));
    // Friday: the unit is at the Asset Sell with its lot; the decision sells it at market.
    clock = Date.parse(`${addDays(callExpiry, 1)}T15:31:00Z`);
    await pass();
    expect((await amended(s.id)).process?.tracks).toMatchObject([{ unit: 1, blockId: SELL }]);
    const sale = (await entries(s.id)).at(-1)!;
    expect(sale).toMatchObject({ orderType: 'market', quantity: '100', instrumentId: ztsta });
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await sharesOf(run.id)).toString()).toBe('0');
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, WHEEL_CALL_LEG_ID, 'assigned'],
      [WHEEL_CALL_LEG_ID, SELL, 'expired'],
      [SELL, WHEEL_PUT_LEG_ID, 'filled'],
    ]);
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, lots: 0 },
    ]);
    // The next decision sells a put again, on the cash the sale freed.
    clock = Date.parse(`${addDays(callExpiry, 4)}T15:31:00Z`);
    const a3 = Math.round((await ztstaPrice()).toNumber());
    listAndQuote(addDays(nyDate(now()), 10), a3, fair(a3), { fillAtMid: true });
    await pass();
    const again = (await entries(s.id)).at(-1)!;
    expect(contractOf(again)).toMatch(/P\d{8}$/);
    // The book foots: the asset trade is the sale less the assigned strike.
    const sold = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!;
    expect(sold.attribution.assetTrades).toBe(
      new Decimal(sold.assetTrades[0]!.price)
        .minus(strikeOf(put))
        .times(100)
        .minus(sold.assetTrades[0]!.fee)
        .toFixed(2),
    );
    await stopAndClose(s.id, run.id);
  });

  it('AF7: covered-call first: the Buy waits while the cash is short, buys when it can, and the call’s cost floor reads the buy fill', async () => {
    clock = Date.parse('2026-12-08T15:31:00Z');
    const price = await ztstaPrice();
    // Limits for two units.
    const wheel = removeProcessBlock(
      wheelOn(
        price.times(2),
        {},
        {
          strikeRule: { type: 'moneynessPct', pct: -10 },
          expiryRule: { targetDte: 10, minDte: 1 },
        },
      ),
      WHEEL_PUT_LEG_ID,
    );
    wheel.process = { ...wheel.process!, units: 2 };
    const def = processOf(
      withAsset(wheel, 'buy', BUY, { kind: 'block', blockId: WHEEL_CALL_LEG_ID }),
      {
        [WHEEL_CALL_LEG_ID]: (b) => ({
          ...b,
          costFloor: true,
          on: {
            expired: { kind: 'repeat' },
            assigned: { kind: 'block', blockId: BUY },
            closedEarly: { kind: 'repeat' },
          },
        }),
      },
    );
    // Block 1 is the Buy.
    def.process!.blocks = [def.process!.blocks[1]!, def.process!.blocks[0]!];
    // Cash for one and a half lots: unit 1 buys, unit 2 waits.
    const s = await start('Buy-write ZTSTA', def, price.times(150).toFixed(0));
    const run = await runOf(s.id);
    await sellAndFill();
    const buy1 = (await entries(s.id))[0]!;
    expect(buy1).toMatchObject({ orderType: 'market', quantity: '100', state: 'filled' });
    const why = (await stateOf(s.id)).wheel?.last?.why ?? [];
    expect(
      why.some((w) =>
        /^Block 1 \(Buy shares\): unit 2 waits: cash available of \$[\d,.]+ doesn't cover 100 shares at \$[\d,.]+ \(\$[\d,.]+ with slippage\)$/.test(
          w,
        ),
      ),
    ).toBe(true);
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_CALL_LEG_ID, lots: 1 },
      { unit: 2, blockId: BUY, lots: 0 },
    ]);
    // The next decision sells unit 1's call, its strike raised to the buy's fill.
    clock = Date.parse('2026-12-09T15:31:00Z');
    const basis = new Decimal(
      (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!.assetTrades[0]!.price,
    );
    const a2 = Math.round((await ztstaPrice()).toNumber());
    const expiry = '2026-12-18';
    listAndQuote(expiry, a2, fair(a2), { fillAtMid: true });
    listAndQuote(expiry, Math.ceil(basis.toNumber()), fair(a2), { fillAtMid: true });
    await sellAndFill();
    const call = (await entries(s.id)).at(-1)!;
    expect(contractOf(call)).toMatch(/C\d{8}$/);
    expect(call.state).toBe('filled');
    expect(strikeOf(contractOf(call)).gte(basis)).toBe(true);
    const lines = (await stateOf(s.id)).wheel?.last?.why ?? [];
    expect(lines.find((w) => w.startsWith('Call strike raised'))).toContain(
      `the shares' average cost of ${basis.toFixed(2)}`,
    );
    // The call is called away: the cash comes back, and unit 1 returns to the Buy.
    clock = Date.parse('2026-12-10T12:00:00Z');
    await fake.assignOption(contractOf(call), 'ZTSTA');
    await pass();
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: BUY, lots: 0 },
      { unit: 2, blockId: BUY, lots: 0 },
    ]);
    // Friday: the cash covers one lot again; unit 2, waiting longest, buys it.
    clock = Date.parse('2026-12-11T15:31:00Z');
    await sellAndFill();
    const buy2 = (await entries(s.id)).at(-1)!;
    expect(buy2).toMatchObject({ orderType: 'market', quantity: '100', state: 'filled' });
    expect((await transitions(run.id)).map((r) => [r.rowId, r.from, r.to, r.outcome])).toEqual([
      ['unit-1', BUY, WHEEL_CALL_LEG_ID, 'filled'],
      ['unit-1', WHEEL_CALL_LEG_ID, BUY, 'assigned'],
      ['unit-2', BUY, WHEEL_CALL_LEG_ID, 'filled'],
    ]);
    await stopAndClose(s.id, run.id);
  });

  it('AF4 (as rewritten, D1): U = 2: unit 2 sells exactly its own 100 shares; unit 1’s lot and its call are untouched', async () => {
    // After every other test's expiries, so only the contracts listed here can be picked.
    clock = Date.parse('2027-01-04T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const first = addDays(nyDate(now()), 3);
    listAndQuote(first, atm, fair(atm), { fillAtMid: true });
    const wheel = wheelOn(
      price.times(2),
      { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } },
      { strikeRule: { type: 'moneynessPct', pct: 8 }, expiryRule: { targetDte: 1, minDte: 1 } },
    );
    wheel.process = { ...wheel.process!, units: 2 };
    const def = processOf(
      withAsset(wheel, 'sell', SELL, { kind: 'block', blockId: WHEEL_PUT_LEG_ID }),
      {
        [WHEEL_CALL_LEG_ID]: (b) => ({
          ...b,
          costFloor: false,
          on: { ...b.on, expired: { kind: 'block', blockId: SELL } },
        }),
      },
    );
    const s = await start('Wheel exit ZTSTA two', def, capitalFor(price, 2.3));
    const run = await runOf(s.id);
    await sellAndFill();
    const put = contractOf((await entries(s.id))[0]!);
    // One of the two puts is assigned (unit 1); the other expires (unit 2 repeats Block 1).
    clock = Date.parse(`${first}T13:00:00Z`);
    await fake.assignOption(put, 'ZTSTA', { contracts: 1 });
    await pass();
    await expireSold(first, put);

    // Friday: unit 1 sells its call and unit 2 a put, both on the one expiry listed (11 days).
    clock = Date.parse('2027-01-08T15:31:00Z');
    const a2 = Math.round((await ztstaPrice()).toNumber());
    const later = '2027-01-19';
    listAndQuote(later, a2, fair(a2), { fillAtMid: true });
    listAndQuote(later, Math.round(a2 * 1.08), fair(a2), { fillAtMid: true });
    await sellAndFill();
    const friday = (await entries(s.id)).slice(1);
    const call1 = friday.find((r) => contractOf(r).slice(-9, -8) === 'C')!;
    const put2 = friday.find((r) => contractOf(r).slice(-9, -8) === 'P')!;
    expect([call1.state, put2.state]).toEqual(['filled', 'filled']);

    // Monday: unit 2's put is assigned. Tuesday it sells its own call, on a one-day expiry.
    clock = Date.parse('2027-01-11T13:00:00Z');
    await fake.assignOption(contractOf(put2), 'ZTSTA');
    await pass();
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_CALL_LEG_ID, lots: 1 },
      { unit: 2, blockId: WHEEL_CALL_LEG_ID, lots: 1 },
    ]);
    clock = Date.parse('2027-01-12T15:31:00Z');
    const a3 = Math.round((await ztstaPrice()).toNumber());
    const next = addDays(nyDate(now()), 1);
    listAndQuote(next, a3, fair(a3), { fillAtMid: true });
    listAndQuote(next, Math.round(a3 * 1.08), fair(a3), { fillAtMid: true });
    await sellAndFill();
    const call2 = (await entries(s.id)).at(-1)!;
    expect(contractOf(call2)).toMatch(/C\d{8}$/);
    expect(contractOf(call2)).not.toBe(contractOf(call1));
    expect(call2).toMatchObject({ quantity: '1', state: 'filled' });
    await expireSold(next, contractOf(call2));

    // Thursday: unit 2 is at the Asset Sell. 200 shares held, 100 under unit 1's call: it sells 100.
    clock = Date.parse('2027-01-14T15:31:00Z');
    expect((await sharesOf(run.id)).toString()).toBe('200');
    await pass();
    const sale = (await entries(s.id)).at(-1)!;
    expect(sale).toMatchObject({ orderType: 'market', quantity: '100', instrumentId: ztsta });
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await sharesOf(run.id)).toString()).toBe('100');
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_CALL_LEG_ID, lots: 1, open: {} },
      { unit: 2, blockId: WHEEL_PUT_LEG_ID, lots: 0 },
    ]);
    const sales = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!.sales;
    expect(sales.find((x) => x.words.includes('call') && x.status === 'open')?.strike).toBe(
      strikeOf(contractOf(call1)).toString(),
    );
    expect(
      (await transitions(run.id))
        .filter((r) => r.rowId === 'unit-2')
        .map((r) => [r.from, r.to, r.outcome]),
    ).toEqual([
      [WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'expired'],
      [WHEEL_PUT_LEG_ID, WHEEL_CALL_LEG_ID, 'assigned'],
      [WHEEL_CALL_LEG_ID, SELL, 'expired'],
      [SELL, WHEEL_PUT_LEG_ID, 'filled'],
    ]);
    await stopAndClose(s.id, run.id);
  });

  it('D4: a set that fills partly holds the filled leg, tops up the other on its expiry, and fires no outcome', async () => {
    // After Martin Luther King Jr. Day, on contracts only this test lists.
    clock = Date.parse('2027-01-19T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 7);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    // The put's quotes are too wide to trade today: its leg is refused, the call fills.
    for (let k = -12; k <= 12; k++)
      fake.setOptionQuote(occ(expiry, 'P', atm + k), { bid: '0.10', ask: '9.00' });
    const one = removeProcessBlock(
      wheelOn(price, { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 7, minDte: 1 } }),
      WHEEL_CALL_LEG_ID,
    );
    const call = one.entry.orders[0]!;
    const def = addBlockLeg(
      processOf(
        {
          ...one,
          entry: {
            ...one.entry,
            orders: [
              {
                ...call,
                side: 'buy',
                legLabel: 'Buy call',
                option: { ...call.option!, right: 'call' },
              },
            ],
          },
        },
        {
          [WHEEL_PUT_LEG_ID]: (b) => ({
            id: b.id,
            on: { expired: { kind: 'repeat' }, closedEarly: { kind: 'repeat' } },
          }),
        },
      ),
      WHEEL_PUT_LEG_ID,
      'put',
      () => 'd4-put',
    );
    const s = await start('Straddle ZTSTA partial', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const filled = await entries(s.id);
    expect(filled.map((r) => [contractOf(r).slice(-9, -8), r.state])).toEqual([
      ['C', 'filled'],
      ['P', 'rejected'],
    ]);
    expect(filled[1]?.risk).toMatchObject({ ok: false, code: 'option_spread_wide' });
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, open: { attempt: 1, topUp: ['d4-put'] } },
    ]);
    expect(await transitions(run.id)).toEqual([]);
    // Next day the put trades; a later expiry is listed too, but the top-up keeps the held one.
    clock = Date.parse('2027-01-20T15:31:00Z');
    const later = addDays(nyDate(now()), 7);
    listAndQuote(later, atm, fair(atm), { fillAtMid: true });
    quoteAll(expiry, atm, fair(atm), { fillAtMid: true });
    await sellAndFill();
    const put = (await entries(s.id)).at(-1)!;
    expect(contractOf(put)).toMatch(/P\d{8}$/);
    expect(contractOf(put).slice(0, -9)).toBe(contractOf(filled[0]!).slice(0, -9));
    expect(put.state).toBe('filled');
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      {
        unit: 1,
        blockId: WHEEL_PUT_LEG_ID,
        open: { attempt: 1, legs: { 'd4-put': { attempt: 2, slot: 0 } } },
      },
    ]);
    expect(await transitions(run.id)).toEqual([]);
    // Whole now: the call and the topped-up put held, and nothing placed again.
    expect((await entries(s.id)).map((r) => r.state)).toEqual(['filled', 'rejected', 'filled']);
    await stopAndClose(s.id, run.id);
  });
});

describe('quote refusals retry the same morning (N480, Dec 1 10:00 replay)', () => {
  it(
    'a decision refused on the quote counts once, waits for the next 30-minute bar, then places',
    LIFECYCLE,
    async () => {
      // 10:31 ET on a day no other test uses.
      clock = Date.parse('2027-02-02T15:31:00Z');
      const price = await ztstaPrice();
      const atm = Math.round(price.toNumber());
      const expiry = addDays(nyDate(now()), 7);
      listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
      // Every put is too wide this morning: no strike nearby can stand in.
      for (let k = -12; k <= 12; k++)
        fake.setOptionQuote(occ(expiry, 'P', atm + k), { bid: '0.10', ask: '9.00' });
      const def = wheelOn(price, {
        strikeRule: { type: 'atm' },
        expiryRule: { targetDte: 7, minDte: 1 },
      });
      const s = await start('Retry ZTSTA', def, capitalFor(price));
      const run = await runOf(s.id);
      await pass();
      const first = await entries(s.id);
      expect(first.map((r) => r.state)).toEqual(['rejected']);
      expect(first[0]?.risk).toMatchObject({ ok: false, code: 'option_spread_wide' });
      // B3: the refusal keeps the quote it was decided on.
      expect(
        (first[0] as { optionDetail?: { quote?: unknown } }).optionDetail?.quote,
      ).toMatchObject({ bid: '0.1', ask: '9', ageSec: 0 });
      const wheel = (await runOf(s.id)).state as {
        wheel?: { decidedOn?: string; retry?: { day: string; at: string } };
      };
      expect(wheel.wheel?.decidedOn).toBeUndefined();
      // N510: every strike nearby was wide too, so the read is kept as the day's first wide one.
      expect(wheel.wheel?.retry).toEqual({
        day: '2027-02-02',
        at: '2027-02-02T16:00:00.000Z',
        wide: '2027-02-02T15:31:00.000Z',
      });
      // Before 11:00 nothing is tried again.
      clock = Date.parse('2027-02-02T15:45:00Z');
      await pass();
      expect(await entries(s.id)).toHaveLength(1);
      // 11:00: the spread has come in; the put is sold, and the day is decided.
      clock = Date.parse('2027-02-02T16:00:05Z');
      quoteAll(expiry, atm, fair(atm), { fillAtMid: true });
      await sellAndFill();
      const after = await entries(s.id);
      expect(after.map((r) => r.state)).toEqual(['rejected', 'filled']);
      const decided = (await runOf(s.id)).state as {
        wheel?: { decidedOn?: string; retry?: unknown };
      };
      expect(decided.wheel?.decidedOn).toBe('2027-02-02');
      expect(decided.wheel?.retry).toBeUndefined();
      // One refused decision is not a pause.
      expect(await runStatus(run.id)).toBe('running');
      await stopAndClose(s.id, run.id);
    },
  );
});

/**
 * The liquidity-aware entry path (design note v0.2, ADR 0145): §4 checks 1, 4,
 * 5 and 7 through worker passes against the fake broker. Each test has days of
 * its own, so no other test's quotes or contracts meet it.
 */
describe('liquidity-aware entry (note v0.2, N506 to N512)', () => {
  const kinds = async (kind: string) =>
    (
      await as((tx) =>
        tx
          .select({ title: schema.notifications.title, body: schema.notifications.body })
          .from(schema.notifications)
          .where(and(eq(schema.notifications.userId, userId), eq(schema.notifications.kind, kind))),
      )
    ).length;
  const codeOf = (r: { risk: unknown }) => (r.risk as { code?: string } | null)?.code;
  interface Decision {
    decidedOn?: string;
    retry?: { day: string; at: string; wide?: string; deferrals?: number };
    sitOuts?: string[];
    last?: { calls: number; puts: number; why: string[]; outcome?: string[] };
  }
  const wheelOf = async (id: string) =>
    ((await runOf(id)).state as { wheel?: Decision }).wheel ?? {};
  /** Every put of the expiry quoted two-sided but too wide, or stale. */
  const putsAt = (
    expiry: string,
    atm: number,
    quote: { bid: string; ask: string; at?: string },
  ) => {
    for (let k = -12; k <= 12; k++) fake.setOptionQuote(occ(expiry, 'P', atm + k), quote);
  };
  const WIDE = { bid: '0.74', ask: '1.20' };

  it(
    'check 1 (P0): a decision the options budget refuses is a recorded deferral that fires a minute later',
    LIFECYCLE,
    async () => {
      // The Dec 2 10:00 cluster: other runs' requests fill the options minute first.
      clock = Date.parse('2027-03-02T15:00:05Z');
      const price = await ztstaPrice();
      const atm = Math.round(price.toNumber());
      const expiry = addDays(nyDate(now()), 7);
      listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
      const def = wheelOn(price, {
        strikeRule: { type: 'atm' },
        expiryRule: { targetDte: 7, minDte: 1 },
      });
      const s = await start('Budget ZTSTA', def, capitalFor(price));
      const run = await runOf(s.id);
      const rejectedBefore = await kinds('order_rejected');
      while (fakeUrls.budget.takeOptions(fake.credentials.keyId));
      await pass();
      const deferred = await entries(s.id);
      // Recorded in the same list as refusals, never only in the decision lines.
      expect(deferred.map((r) => [r.state, codeOf(r)])).toEqual([['rejected', 'option_deferred']]);
      let w = await wheelOf(s.id);
      expect(w.decidedOn).toBeUndefined();
      expect(w.retry).toMatchObject({ day: '2027-03-02', deferrals: 1 });
      expect(Date.parse(w.retry!.at)).toBe(clock + 60_000);
      expect(w.last?.why.some((x) => x.startsWith('Trying again at 10:01 ET'))).toBe(true);
      expect(w.last?.outcome?.[0]).toMatch(/^Deferred: The app's options request budget/);
      expect(w.last?.puts).toBe(0);
      // A deferral is listed, never announced, and never counts toward the pause.
      expect(await kinds('order_rejected')).toBe(rejectedBefore);
      // The minute has room again: the decision completes inside its window.
      clock += 61_000;
      await sellAndFill();
      const after = await entries(s.id);
      expect(after.map((r) => r.state)).toEqual(['rejected', 'filled']);
      w = await wheelOf(s.id);
      expect(w.decidedOn).toBe('2027-03-02');
      expect(w.retry).toBeUndefined();
      expect(w.last?.puts).toBe(1);
      expect(w.last?.outcome?.[0]).toMatch(/^Sell 1 ZTSTA .* put.*: sent at \$\d+\.\d{2}$/);
      expect(await runStatus(run.id)).toBe('running');
      await stopAndClose(s.id, run.id);
    },
  );

  it(
    'check 4 (P2): a target expiry wide across its band on two reads steps once to the monthly, and records the step',
    LIFECYCLE,
    async () => {
      // Monday 2027-03-01, 10:31 ET; the March monthly is Fri 2027-03-19 (18 days).
      clock = Date.parse('2027-03-01T15:31:00Z');
      const price = await ztstaPrice();
      const atm = Math.round(price.toNumber());
      const target = addDays(nyDate(now()), 7);
      listAndQuote(target, atm, fair(atm));
      putsAt(target, atm, WIDE);
      listAndQuote('2027-03-10', atm, fair(atm));
      putsAt('2027-03-10', atm, WIDE);
      listAndQuote('2027-03-19', atm, fair(atm), { fillAtMid: true });
      const def = wheelOn(price, {
        strikeRule: { type: 'atm' },
        expiryRule: { targetDte: 7, minDte: 1 },
      });
      const s = await start('Step ZTSTA', def, capitalFor(price));
      const run = await runOf(s.id);
      // The first wide read never steps: it could be transient.
      await pass();
      let rows = await entries(s.id);
      expect(rows.map((r) => [r.state, codeOf(r)])).toEqual([['rejected', 'option_spread_wide']]);
      expect(contractOf(rows[0]!)).toContain(target.slice(2).replace(/-/g, ''));
      expect((await wheelOf(s.id)).retry).toMatchObject({ wide: '2027-03-01T15:31:00.000Z' });
      // 11:00: still wide across the band: the monthly inside target + 21 stands in.
      clock = Date.parse('2027-03-01T16:00:05Z');
      await sellAndFill();
      rows = await entries(s.id);
      expect(rows.map((r) => r.state)).toEqual(['rejected', 'filled']);
      expect(contractOf(rows[1]!)).toContain('270319P');
      expect((rows[1]!.optionDetail as { expiryStep?: unknown }).expiryStep).toMatchObject({
        fromExpiry: target,
        toExpiry: '2027-03-19',
      });
      const w = await wheelOf(s.id);
      expect(w.decidedOn).toBe('2027-03-01');
      expect(w.sitOuts).toBeUndefined();
      expect(
        w.last?.why.some((x) => /monthly expiry Fri, Mar 19 \(18 days\) was used/.test(x)),
      ).toBe(true);
      await stopAndClose(s.id, run.id);
    },
  );

  it(
    'check 5 (P3) and check 7 (P5): missing at 10:00, wide across the band at 10:30 and 11:00 is a sit-out; three notify',
    LIFECYCLE,
    async () => {
      // Tuesday 2027-04-13, 10:01 ET: no two-sided quotes (a transient read), as S00101's 10:00.
      clock = Date.parse('2027-04-13T15:01:00Z');
      const price = await ztstaPrice();
      const atm = Math.round(price.toNumber());
      const def = wheelOn(price, {
        strikeRule: { type: 'atm' },
        expiryRule: { targetDte: 7, minDte: 5 },
      });
      const day = (d: string) => {
        const expiry = addDays(d, 7);
        listAndQuote(expiry, atm, fair(atm));
        return expiry;
      };
      let expiry = day('2027-04-13');
      putsAt(expiry, atm, { bid: '0', ask: '0' });
      const s = await start('Sit out ZTSTA', def, capitalFor(price));
      const run = await runOf(s.id);
      await pass();
      let w = await wheelOf(s.id);
      expect((await entries(s.id)).map(codeOf)).toEqual(['option_quote_missing']);
      expect(w.retry).toEqual({ day: '2027-04-13', at: '2027-04-13T15:30:00.000Z' });
      // 10:30: two-sided now, but wide at every strike of the band.
      clock = Date.parse('2027-04-13T15:30:05Z');
      putsAt(expiry, atm, WIDE);
      await pass();
      w = await wheelOf(s.id);
      expect(w.retry).toMatchObject({
        at: '2027-04-13T16:00:00.000Z',
        wide: '2027-04-13T15:30:05.000Z',
      });
      // 11:00: still wide, and no later expiry inside the cap: the day is sat out.
      clock = Date.parse('2027-04-13T16:00:05Z');
      await pass();
      w = await wheelOf(s.id);
      expect((await entries(s.id)).map(codeOf)).toEqual([
        'option_quote_missing',
        'option_spread_wide',
        'option_spread_wide',
        'option_sit_out',
      ]);
      expect(w.decidedOn).toBe('2027-04-13');
      expect(w.retry).toBeUndefined();
      expect(w.sitOuts).toEqual(['2027-04-13']);
      // Check 7: the Sales line is the outcomes, not the plan: nothing was sold, nothing retries.
      expect(w.last?.puts).toBe(0);
      expect(w.last?.calls).toBe(0);
      expect(w.last?.why.some((x) => x.startsWith('Trying again'))).toBe(false);
      expect(w.last?.outcome?.at(-1)).toMatch(/^Sat out today: every strike near the ZTSTA/);
      expect(w.last?.outcome?.[0]).toMatch(/refused: .*47\.42/);
      // No 11:30 or 12:00 retry.
      clock = Date.parse('2027-04-13T16:30:05Z');
      await pass();
      clock = Date.parse('2027-04-13T17:00:05Z');
      await pass();
      expect(await entries(s.id)).toHaveLength(4);
      // The sit-out day never counts toward the pause.
      expect(await runStatus(run.id)).toBe('running');
      expect(await kinds('option_sit_outs')).toBe(0);
      // Two more sit-out days: the third notifies, once. These days' quotes are
      // narrow but minutes old at every strike: stale counts as not tradeable (Q1).
      for (const d of ['2027-04-14', '2027-04-15']) {
        clock = Date.parse(`${d}T15:01:00Z`);
        expiry = day(d);
        putsAt(expiry, atm, {
          bid: '1.00',
          ask: '1.10',
          at: new Date(clock - 3 * 60_000).toISOString(),
        });
        await pass();
        clock = Date.parse(`${d}T15:30:05Z`);
        await pass();
      }
      w = await wheelOf(s.id);
      expect(w.sitOuts).toEqual(['2027-04-13', '2027-04-14', '2027-04-15']);
      expect(await kinds('option_sit_outs')).toBe(1);
      expect(await runStatus(run.id)).toBe('running');
      await stopAndClose(s.id, run.id);
    },
  );

  it(
    'Dec 3 replay (N550): S00101 after two refused days: 10:00 wide, the 10:30 read wide too: a sit-out, never a pause; a transient day enters on the retry',
    LIFECYCLE,
    async () => {
      const price = await ztstaPrice();
      const atm = Math.round(price.toNumber());
      const def = wheelOn(price, {
        strikeRule: { type: 'atm' },
        expiryRule: { targetDte: 7, minDte: 5 },
      });
      const day = (d: string) => {
        const expiry = addDays(d, 7);
        listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
        return expiry;
      };
      /** Passes every 30 minutes from 10:00 ET until the day is decided. */
      const wholeMorning = async (d: string) => {
        for (const hm of ['14:00:03', '14:30:05', '15:00:05', '15:30:05', '16:00:05', '16:30:05']) {
          clock = Date.parse(`${d}T${hm}Z`);
          await pass();
          if ((await wheelOf(s.id)).decidedOn === d) return;
        }
      };
      // Dec 1 and Dec 2 stand-ins: no two-sided quote all morning, so no read
      // is structural and each day ends refused: two refused decisions.
      clock = Date.parse('2027-06-08T14:00:03Z');
      let expiry = day('2027-06-08');
      putsAt(expiry, atm, { bid: '0', ask: '0' });
      const s = await start('Dec 3 ZTSTA', def, capitalFor(price));
      const run = await runOf(s.id);
      await wholeMorning('2027-06-08');
      expiry = day('2027-06-09');
      putsAt(expiry, atm, { bid: '0', ask: '0' });
      await wholeMorning('2027-06-09');
      expect(await runStatus(run.id)).toBe('running');
      const before = (await entries(s.id)).length;

      // Dec 3, 10:00: the EFA 99 put's quote, 0.76 / 1.26 (49.5% of mid), across the band.
      clock = Date.parse('2027-06-10T14:00:03Z');
      expiry = day('2027-06-10');
      putsAt(expiry, atm, { bid: '0.76', ask: '1.26' });
      await pass();
      let w = await wheelOf(s.id);
      expect(w.retry).toEqual({
        day: '2027-06-10',
        at: '2027-06-10T14:30:00.000Z',
        wide: '2027-06-10T14:00:03.000Z',
      });
      // The defect: this was the third refused decision in a row and paused the run.
      expect(await runStatus(run.id)).toBe('running');
      // 10:30: the retry runs, the second read is wide across the band too: structural.
      clock = Date.parse('2027-06-10T14:30:05Z');
      await pass();
      const today = (await entries(s.id)).slice(before);
      expect(today.map(codeOf)).toEqual([
        'option_spread_wide',
        'option_spread_wide',
        'option_sit_out',
      ]);
      // Both reads are on the record, each with its quote and age.
      for (const r of today.slice(0, 2))
        expect((r as { optionDetail?: { quote?: unknown } }).optionDetail?.quote).toMatchObject({
          bid: '0.76',
          ask: '1.26',
          ageSec: 0,
        });
      expect(today.map((r) => r.eligibleAt?.toISOString().slice(11, 16))).toEqual([
        '14:00',
        '14:30',
        '14:30',
      ]);
      w = await wheelOf(s.id);
      expect(w.decidedOn).toBe('2027-06-10');
      expect(w.sitOuts).toEqual(['2027-06-10']);
      expect(w.last?.outcome?.at(-1)).toMatch(/^Sat out today/);
      expect(await runStatus(run.id)).toBe('running');

      // A transient day (S00108's): wide at 10:00, tradeable at 10:30: it enters on the retry.
      clock = Date.parse('2027-06-11T14:00:03Z');
      expiry = day('2027-06-11');
      putsAt(expiry, atm, { bid: '0.76', ask: '1.26' });
      await pass();
      expect(await runStatus(run.id)).toBe('running');
      clock = Date.parse('2027-06-11T14:30:05Z');
      quoteAll(expiry, atm, fair(atm), { fillAtMid: true });
      await sellAndFill();
      const last = (await entries(s.id)).slice(-2);
      expect(last.map((r) => [r.state, codeOf(r)])).toEqual([
        ['rejected', 'option_spread_wide'],
        ['filled', undefined],
      ]);
      expect((await wheelOf(s.id)).sitOuts).toEqual(['2027-06-10']);
      expect(await runStatus(run.id)).toBe('running');
      await stopAndClose(s.id, run.id);
    },
  );
});
