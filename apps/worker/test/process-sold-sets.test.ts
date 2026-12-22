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
  inArray,
  listPlatforms,
  listWheelSales,
  provisionWorkspace,
  registerInstrument,
  saveOptionSignal,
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
  newWheelDefinition,
  removeProcessBlock,
  WHEEL_CALL_LEG_ID,
  WHEEL_PUT_LEG_ID,
  nyDate,
  OPTION_SIGNAL_FIELDS,
  type OptionLeg,
  type OptionSignalValues,
  type StrategyDefinition,
} from '@tm/domain';
import { createDemoHistoryProvider, createDemoLiveFeed } from '@tm/market-data';
import Decimal from 'decimal.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { alpacaBrokerProvider, alpacaProvider } from '../src/alpaca';
import { runBrokerChecks } from '../src/broker-checks';
import type { BrokerRegistry } from '../src/brokers';
import { createOptionsLifecycle } from '../src/options-trading/lifecycle';
import { demoProvider, type ProviderRegistry } from '../src/providers';
import { runRuntimePass, type RuntimeWorkerOptions } from '../src/runtime';
import { valueAccount } from '../src/valuations';

/**
 * Sold sets on paper (SS2; sold-set design v0.1, ADR 0129 as amended; N433
 * to N436), SF1 to SF7 and SF9 to SF11 through the worker against the fake
 * Alpaca, with OPTIONS_TRADING_ENABLED on for this file only (SF8 is the
 * domain suite's `process-sold-sets.test.ts`; SF12 is every other process
 * suite, unchanged). A sold set opens and closes as one multi-leg order, closes
 * before expiry, and a leg assigned early breaks it: the rest closes short
 * legs first and the delivered shares are settled before Assigned fires.
 * Its own database and fake, so its runs' contracts and shares meet no other suite's.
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
  workerId: 'worker-sold-sets',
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
  const claimed = await claimRuntimes(t.worker.db, 'worker-sold-sets', {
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
        createdAt: schema.orderIntents.createdAt,
      })
      .from(schema.orderIntents)
      .innerJoin(schema.brokerOrders, eq(schema.brokerOrders.intentId, schema.orderIntents.id))
      .where(eq(schema.orderIntents.strategyId, strategyId))
      .orderBy(schema.orderIntents.createdAt),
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
    .values({ name: 'Sold sets', email: 'options-sold-sets@example.test' })
    .returning({ id: schema.users.id });
  userId = row!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Sold sets' });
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
  // The S00102 replays run at their real capital, above the account's equity (N781 budget).
  await t.ownerSql`update trading_account set allocation_headroom_pct = 1000 where id = ${accountId}`;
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
/**
 * SF15 walks four condors through dozens of 5-second passes over a 122-contract
 * chain: about 22 s on a quiet CI runner, past 30 s on a busy one.
 */
const SF15_TIMEOUT = 90_000;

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

const LONG_PUT = 'ss-long-put';
const SHORT_CALL = 'ss-short-call';
const LONG_CALL = 'ss-long-call';

/** A strike rule `dollars` out of the money (negative: in the money) at `price`. */
const away = (price: Decimal, dollars: number) =>
  dollars === 0
    ? ({ type: 'atm' } as const)
    : ({ type: 'moneynessPct', pct: (dollars / price.toNumber()) * 100 } as const);

/** One leg's strike rule set. */
function legRule(def: StrategyDefinition, legId: string, rule: OptionLeg['strikeRule']) {
  return {
    ...def,
    entry: {
      ...def.entry,
      orders: def.entry.orders.map((o) =>
        o.id === legId && o.option ? { ...o, option: { ...o.option, strikeRule: rule } } : o,
      ),
    },
  };
}

interface SetShape {
  /** Dollars out of the money for the sold put and the bought put. */
  shortPut: number;
  longPut: number;
  /** An iron condor's call side, dollars out of the money. */
  calls?: { short: number; long: number } | undefined;
  dte: number;
  units?: number | undefined;
  on: Block['on'];
  hold?: boolean | undefined;
  exits?: Block['exits'] | undefined;
}

/** Block 1 a put credit spread (or an iron condor), the Wheel's call block kept only when `keepCall`. */
function soldSet(price: Decimal, shape: SetShape, keepCall = false): StrategyDefinition {
  const wheel = wheelOn(
    price.times(shape.units ?? 1),
    {
      strikeRule: away(price, shape.shortPut),
      expiryRule: { targetDte: shape.dte, minDte: 1 },
    },
    { strikeRule: { type: 'moneynessPct', pct: 8 }, expiryRule: { targetDte: 10, minDte: 1 } },
  );
  let def = keepCall ? wheel : removeProcessBlock(wheel, WHEEL_CALL_LEG_ID);
  def = legRule(
    addBlockLeg(def, WHEEL_PUT_LEG_ID, 'put', () => LONG_PUT, 'buy'),
    LONG_PUT,
    away(price, shape.longPut),
  );
  if (shape.calls) {
    def = addBlockLeg(def, WHEEL_PUT_LEG_ID, 'call', () => SHORT_CALL, 'sell');
    def = legRule(def, SHORT_CALL, away(price, shape.calls.short));
    def = addBlockLeg(def, WHEEL_PUT_LEG_ID, 'call', () => LONG_CALL, 'buy');
    def = legRule(def, LONG_CALL, away(price, shape.calls.long));
    // The Wheel's own Sell call block may sit beside it: each leg keeps its own name.
    def.entry.orders = def.entry.orders.map((o) =>
      o.id === SHORT_CALL ? { ...o, legLabel: 'Sell set call' } : o,
    );
  }
  if (shape.units) def.process = { ...def.process!, units: shape.units };
  return processOf(def, {
    [WHEEL_PUT_LEG_ID]: (b) => ({
      ...b,
      on: shape.on,
      ...(shape.hold ? { assignedShares: 'hold' as const } : {}),
      ...(shape.exits ? { exits: shape.exits } : {}),
    }),
  });
}

/** A credit spread's legs by strike: the sold put is the higher one, the sold call the lower. */
const putsOf = (rows: { optionDetail: unknown }[]) => {
  const puts = rows.map(contractOf).filter((c) => c.slice(-9, -8) === 'P');
  return puts.sort((a, b) => strikeOf(b).cmp(strikeOf(a))) as [string, string];
};
const callsOf = (rows: { optionDetail: unknown }[]) => {
  const calls = rows.map(contractOf).filter((c) => c.slice(-9, -8) === 'C');
  return calls.sort((a, b) => strikeOf(a).cmp(strikeOf(b))) as [string, string];
};

const comboPath = (r: { optionDetail: unknown }) =>
  (r.optionDetail as { combo?: { path?: string } } | null)?.combo?.path;
/** The app's own closes, at a limit; an assignment's records are at market. */
const flattens = async (id: string) =>
  (await intents(id)).filter((r) => r.phase === 'flatten' && r.orderType === 'limit');
const salesOf = async (runtimeId: string) =>
  (await as((tx) => listWheelSales(tx, [runtimeId]))).get(runtimeId)!;
const putValue = (atm: number, timeValue: number) => (right: 'call' | 'put', strike: number) =>
  Math.max(right === 'call' ? atm - strike : strike - atm, 0) + timeValue;

/** A test that fails leaves nothing running for the next: every run still going is stopped. */
afterEach(async () => {
  const live = await as((tx) =>
    tx
      .select({ id: schema.strategyRuntimes.id, strategyId: schema.strategyRuntimes.strategyId })
      .from(schema.strategyRuntimes)
      .where(inArray(schema.strategyRuntimes.status, ['running', 'paused'])),
  );
  for (const r of live) await stopAndClose(r.strategyId, r.id);
});

describe('sold sets on paper (SS2)', LIFECYCLE, () => {
  it('SF1: a put credit spread opens as one order and closes the session before expiry with its short near the money: Expired, the credit kept', async () => {
    clock = Date.parse('2026-11-02T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 3);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(price, {
      shortPut: 0,
      longPut: 3,
      dte: 3,
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'repeat' } },
    });
    const s = await start('Put spread ZTSTA', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const opened = await entries(s.id);
    expect(opened.map((r) => [contractOf(r).slice(-9, -8), r.state, comboPath(r)])).toEqual([
      ['P', 'filled', 'combo'],
      ['P', 'filled', 'combo'],
    ]);
    const [shortPut, longPut] = putsOf(opened);
    expect(strikeOf(shortPut).minus(strikeOf(longPut)).toNumber()).toBe(3);
    expect((await stateOf(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, open: { attempt: 1, slot: 0 } },
    ]);

    // The session before expiry, from 15:00: the short put is near the money, so the set closes today.
    clock = Date.parse(`${addDays(expiry, -1)}T20:05:00Z`);
    quoteAll(expiry, atm, putValue(atm, 0.05), { fillAtMid: true });
    await pass();
    const closes = await flattens(s.id);
    expect(closes.map((r) => [contractOf(r), comboPath(r)]).sort()).toEqual(
      [
        [longPut, 'combo'],
        [shortPut, 'combo'],
      ].sort(),
    );
    expect(closes[0]?.closeReason).toMatch(
      /^Closed before expiry: the set's short put at [\d.]+ is within 2% of the price the session before it expires/,
    );
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, 'end', 'expired'],
    ]);
    expect(await runStatus(run.id)).toBe('stopped');
    const sold = await salesOf(run.id);
    expect(sold.sales.map((x) => [x.side, x.blockId]).sort()).toEqual([
      ['long', WHEEL_PUT_LEG_ID],
      ['short', WHEEL_PUT_LEG_ID],
    ]);
    // The credit, less closing both legs near nothing: what the set made.
    const total = new Decimal(sold.attribution.total);
    expect(total.gt(0)).toBe(true);
    expect(total.toFixed(2)).toBe(
      new Decimal(sold.attribution.putPremium)
        .minus(sold.attribution.buyBacks)
        .plus(sold.attribution.longLegs)
        .toFixed(2),
    );
  });

  it('SF2: an iron condor reaches its 50% target on the credit captured: closed as one order, Closed early', async () => {
    clock = Date.parse('2026-11-09T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 9);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(price, {
      shortPut: 2,
      longPut: 5,
      calls: { short: 2, long: 5 },
      dte: 9,
      exits: [{ kind: 'optionTarget', id: 'sf2-target', pct: '50' }],
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    const s = await start('Condor ZTSTA', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const opened = await entries(s.id);
    expect(opened.map((r) => [r.state, comboPath(r)])).toEqual(
      Array.from({ length: 4 }, () => ['filled', 'combo']),
    );
    // Time value halves: the four legs together have kept less than half the credit. Nothing yet.
    quoteAll(expiry, atm, (r, k) => fair(atm)(r, k) * 0.9, { fillAtMid: true });
    clock += 60_000;
    await pass();
    expect(await flattens(s.id)).toHaveLength(0);
    // Most of the time value gone: the credit captured is past 50%; every leg closes as one order.
    quoteAll(expiry, atm, putValue(atm, 0.1), { fillAtMid: true });
    clock += 60_000;
    await pass();
    const closes = await flattens(s.id);
    expect(closes).toHaveLength(4);
    expect(closes.every((r) => comboPath(r) === 'combo')).toBe(true);
    expect(closes[0]?.closeReason).toBe(
      "Closed early: Block 1 (Sell put + Buy put + Sell call + Buy call)'s profit target of 50.00% was reached on the set, so the app closes every leg of the set and the block's Closed early transition follows.",
    );
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, 'end', 'closed_early'],
    ]);
    expect(new Decimal((await salesOf(run.id)).attribution.total).gt(0)).toBe(true);
  });

  it('P1 (N565): an iron condor stops once buying it back costs 2 × the credit: closed as one order, Closed early', async () => {
    clock = Date.parse('2026-11-09T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 9);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(price, {
      shortPut: 2,
      longPut: 5,
      calls: { short: 2, long: 5 },
      dte: 9,
      exits: [{ kind: 'optionStop', id: 'p1-stop', multiple: '2' }],
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    const s = await start('Condor stop ZTSTA', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    expect(await entries(s.id)).toHaveLength(4);
    // Credit 1.20 a share (0.60 a side). At 1.5 × the time value the set costs 1.80: below 2.40.
    quoteAll(expiry, atm, fair(atm, 1.5), { fillAtMid: true });
    clock += 60_000;
    await pass();
    expect(await flattens(s.id)).toHaveLength(0);
    // At 3 × it costs 3.60, past 2 × the credit: every leg closes as one order.
    quoteAll(expiry, atm, fair(atm, 3), { fillAtMid: true });
    clock += 60_000;
    await pass();
    const closes = await flattens(s.id);
    expect(closes).toHaveLength(4);
    expect(closes.every((r) => comboPath(r) === 'combo')).toBe(true);
    expect(closes[0]?.closeReason).toMatch(
      /^Closed early: Block 1 \(Sell put \+ Buy put \+ Sell call \+ Buy call\)'s stop fired: the buy-back cost reached 2 × the credit \(\$3\.60 against a credit of \$1\.20 a share; net loss \$2\.40 a share\), so the app closes every leg of the set/,
    );
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, 'end', 'closed_early'],
    ]);
  });

  it('P2 (N566): the IV gate sits a decision out on an unknown reading, recorded, and opens once it is 50 or more', async () => {
    clock = Date.parse('2026-11-10T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 9);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const signal = (asOfDate: string, pct: number | null, history: number) =>
      saveOptionSignal(t.worker.db, {
        underlyingId: ztsta,
        asOfDate,
        values: {
          ...Object.fromEntries(OPTION_SIGNAL_FIELDS.map((f) => [f, null])),
          iv30: 0.2,
          iv_percentile_252d: pct,
        } as OptionSignalValues,
        ivHistoryDays: history,
        expiries: [],
        underlyingClose: price.toNumber(),
        riskFreeRate: 0.04,
        dividendYield: 0,
        source: 'recorded',
        feed: 'alpaca_bars',
        computedAt: new Date(clock),
      });
    // Monday's close: still warming up.
    await signal('2026-11-09', null, 87);
    const def = soldSet(price, {
      shortPut: 2,
      longPut: 5,
      calls: { short: 2, long: 5 },
      dte: 9,
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    def.process!.blocks[0]!.ivGate = { minPercentile: 50 };
    const s = await start('Condor gate ZTSTA', def, capitalFor(price));
    await sellAndFill();
    // Nothing sent: the one entry row is the recorded sit-out, refused.
    expect((await entries(s.id)).map((r) => r.state)).toEqual(['rejected']);
    const sat = (await stateOf(s.id)) as {
      wheel?: { ivSitOuts?: string[]; last?: { why: string[] } };
    };
    expect(sat.wheel?.ivSitOuts).toEqual(['2026-11-10']);
    expect(sat.wheel?.last?.why).toContain(
      "Block 1 (Sell put + Buy put + Sell call + Buy call): sat out: ZTSTA's IV percentile is unknown on 2026-11-09: 87 of the 120 days of IV history it needs",
    );
    // Tuesday's close reads 60: Wednesday's decision opens the set.
    await signal('2026-11-10', 60, 120);
    clock = Date.parse('2026-11-11T15:31:00Z');
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    await sellAndFill();
    expect((await entries(s.id)).filter((r) => r.state !== 'rejected')).toHaveLength(4);
  });

  it('SF3: a short put assigned mid-set, Sell the shares: the set breaks, the long put and the 100 shares are sold, then Assigned', async () => {
    clock = Date.parse('2026-11-16T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    // Wednesday 2026-11-25, before Thanksgiving.
    const expiry = addDays(nyDate(now()), 9);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(price, {
      shortPut: 0,
      longPut: 3,
      dte: 9,
      on: {
        expired: { kind: 'repeat' },
        assigned: { kind: 'end' },
        closedEarly: { kind: 'repeat' },
      },
    });
    const s = await start('Put spread ZTSTA assigned', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const [shortPut, longPut] = putsOf(await entries(s.id));
    const credit = (await salesOf(run.id)).sales.reduce(
      (a, x) => a.plus(x.premium),
      new Decimal(0),
    );
    expect(credit.gt(0)).toBe(true);

    // Pass 1, before the open: assigned early; 100 shares arrive and the set is broken.
    clock = Date.parse('2026-11-17T12:00:00Z');
    await fake.assignOption(shortPut, 'ZTSTA');
    await pass();
    expect((await sharesOf(run.id)).toString()).toBe('100');
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, lots: 0, open: { broken: { shares: 100, lots: 0 } } },
    ]);
    expect(await transitions(run.id)).toEqual([]);

    // Pass 2, in the session: the 100 shares at market and the long put, as the record still waits (F7 holds only the decision).
    clock = Date.parse('2026-11-17T14:35:00Z');
    quoteAll(expiry, atm, fair(atm), { fillAtMid: true });
    await pass();
    const shareSale = (await entries(s.id)).at(-1)!;
    expect(shareSale).toMatchObject({ orderType: 'market', quantity: '100', instrumentId: ztsta });
    const longClose = (await flattens(s.id)).filter((r) => contractOf(r) === longPut);
    expect(longClose).toHaveLength(1);
    expect(longClose[0]?.closeReason).toMatch(/^Closed: a leg of the set was assigned/);
    await fake.tick();
    clock += 5_000;
    await pass();
    const moves = await transitions(run.id);
    expect(moves.map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, 'end', 'assigned'],
    ]);
    expect((moves[0]!.why as { words: string }[])[0]?.words).toBe(
      'A leg is assigned at Block 1 (Sell put + Buy put), so the run ends the process there.',
    );
    expect(await runStatus(run.id)).toBe('stopped');
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, ended: true, lots: 0 },
    ]);
    expect((await sharesOf(run.id)).toString()).toBe('0');
    expect((await stateOf(s.id)).process?.endedReason).toBe(
      'The process ended at Block 1, holding nothing',
    );
    // The defined loss: no worse than the width less the credit, and some slippage.
    const sold = await salesOf(run.id);
    expect(sold.assetTrades.map((x) => [x.side, x.blockId, x.shares])).toEqual([
      ['sell', WHEEL_PUT_LEG_ID, '100'],
    ]);
    const shareLeg = new Decimal(sold.assetTrades[0]!.price)
      .minus(strikeOf(shortPut))
      .times(100)
      .minus(sold.assetTrades[0]!.fee);
    expect(sold.attribution.assetTrades).toBe(shareLeg.toFixed(2));
    const total = new Decimal(sold.attribution.total);
    expect(total.toFixed(2)).toBe(
      new Decimal(sold.attribution.putPremium)
        .plus(sold.attribution.longLegs)
        .plus(sold.attribution.assetTrades)
        .minus(sold.attribution.buyBacks)
        .toFixed(2),
    );
    expect(total.gte(credit.minus(300).minus(10))).toBe(true);
    // Told: the run ends, its reason the process's.
    const told = await as((tx) =>
      tx
        .select({ kind: schema.notifications.kind, body: schema.notifications.body })
        .from(schema.notifications)
        .where(eq(schema.notifications.userId, userId)),
    );
    expect(
      told.find(
        (n) => n.kind === 'strategy_stopped' && n.body.includes('Block 1, holding nothing'),
      ),
    ).toBeDefined();
  });

  it('SF4: Hold the shares: the lot is kept, the long put sold, and Block 2 sells a call covered by it at the strike or above', async () => {
    clock = Date.parse('2026-11-30T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 10);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const shape: SetShape = {
      shortPut: 0,
      longPut: 3,
      dte: 10,
      hold: true,
      on: {
        expired: { kind: 'repeat' },
        assigned: { kind: 'block', blockId: WHEEL_CALL_LEG_ID },
        closedEarly: { kind: 'repeat' },
      },
    };
    // The cash check reserves the strike, not the width, when the shares are held.
    const short = await start(
      'Held spread short cash',
      soldSet(price, shape, true),
      String(atm * 90),
    );
    const shortRun = await runOf(short.id);
    await pass();
    expect(await entries(short.id)).toHaveLength(0);
    const line = (await stateOf(short.id)).wheel?.last?.why.find((w) =>
      w.includes("set's reserve"),
    );
    expect(line).toMatch(
      new RegExp(
        `covers 0 at the set's reserve of \\$${(atm * 100).toLocaleString('en-US')}\\.00 each$`,
      ),
    );
    await stopAndClose(short.id, shortRun.id);

    clock = Date.parse('2026-11-30T15:45:00Z');
    const s = await start('Held spread ZTSTA', soldSet(price, shape, true), capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const [shortPut, longPut] = putsOf(await entries(s.id));
    clock = Date.parse('2026-12-01T12:00:00Z');
    await fake.assignOption(shortPut, 'ZTSTA');
    await pass();
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, open: { broken: { shares: 0, lots: 1 } } },
    ]);
    // In the session: only the long put goes; the shares stay.
    clock = Date.parse('2026-12-01T14:35:00Z');
    quoteAll(expiry, atm, fair(atm), { fillAtMid: true });
    await pass();
    expect((await flattens(s.id)).map(contractOf)).toEqual([longPut]);
    expect((await entries(s.id)).filter((r) => r.instrumentId === ztsta)).toHaveLength(0);
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, WHEEL_CALL_LEG_ID, 'assigned'],
    ]);
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_CALL_LEG_ID, lots: 1 },
    ]);
    expect((await sharesOf(run.id)).toString()).toBe('100');
    // Wednesday, the record in: a call on the lot, its strike at or above the put's (the cost floor).
    clock = Date.parse('2026-12-02T15:31:00Z');
    const a2 = Math.round((await ztstaPrice()).toNumber());
    const callExpiry = addDays(nyDate(now()), 10);
    listAndQuote(callExpiry, a2, fair(a2), { fillAtMid: true });
    listAndQuote(callExpiry, Math.ceil(strikeOf(shortPut).toNumber()), fair(a2), {
      fillAtMid: true,
    });
    await sellAndFill();
    const call = (await entries(s.id)).at(-1)!;
    expect(contractOf(call)).toMatch(/C\d{8}$/);
    expect(call).toMatchObject({ quantity: '1', state: 'filled' });
    expect(strikeOf(contractOf(call)).gte(strikeOf(shortPut))).toBe(true);
    await stopAndClose(s.id, run.id);
  });

  it('SF5: an iron condor’s short call assigned early: the 100 short shares are bought back and the rest closes short legs first, Assigned', async () => {
    clock = Date.parse('2026-12-07T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 10);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(price, {
      shortPut: 2,
      longPut: 5,
      calls: { short: 2, long: 5 },
      dte: 10,
      // The block's choice is for a put's shares: a call's are bought back whatever it says.
      hold: true,
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    const s = await start('Condor ZTSTA call assigned', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const legs = (await entries(s.id)).map(contractOf);
    const [shortCall] = callsOf(await entries(s.id));
    const [shortPut] = putsOf(await entries(s.id));
    clock = Date.parse('2026-12-08T12:00:00Z');
    await fake.assignOption(shortCall, 'ZTSTA');
    await pass();
    expect((await sharesOf(run.id)).toString()).toBe('-100');
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, open: { broken: { shares: -100, lots: 0 } } },
    ]);
    // In the session: the shares bought back, and the short put first.
    clock = Date.parse('2026-12-08T14:35:00Z');
    quoteAll(expiry, atm, fair(atm), { fillAtMid: true });
    await pass();
    expect((await entries(s.id)).at(-1)).toMatchObject({
      orderType: 'market',
      quantity: '100',
      instrumentId: ztsta,
    });
    expect((await flattens(s.id)).map(contractOf)).toEqual([shortPut]);
    await fake.tick();
    clock += 5_000;
    await pass();
    // Then the two long legs.
    const later = (await flattens(s.id)).slice(1).map(contractOf).sort();
    expect(later).toEqual(legs.filter((c) => c !== shortCall && c !== shortPut).sort());
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, 'end', 'assigned'],
    ]);
    expect((await sharesOf(run.id)).toString()).toBe('0');
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, ended: true, lots: 0 },
    ]);
    const sold = await salesOf(run.id);
    // The buy-back's share leg: the strike the call took the shares at, less what buying them back cost.
    expect(sold.attribution.assetTrades).toBe(
      strikeOf(shortCall)
        .minus(sold.assetTrades[0]!.price)
        .times(100)
        .minus(sold.assetTrades[0]!.fee)
        .toFixed(2),
    );
  });

  it('SF6, SF11: U = 2, one of two short puts assigned: only unit 1’s condor breaks; its Sell call is covered by its lot despite unit 2’s set’s short call; unit 2 expires whole', async () => {
    clock = Date.parse('2026-12-14T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    // Thursday 2026-12-17.
    const expiry = addDays(nyDate(now()), 3);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(
      price,
      {
        shortPut: 2,
        longPut: 5,
        calls: { short: 2, long: 5 },
        dte: 3,
        units: 2,
        hold: true,
        on: {
          expired: { kind: 'end' },
          assigned: { kind: 'block', blockId: WHEEL_CALL_LEG_ID },
          closedEarly: { kind: 'end' },
        },
      },
      true,
    );
    const s = await start('Condor ZTSTA two', def, capitalFor(price, 2.3));
    const run = await runOf(s.id);
    await sellAndFill();
    const opened = await entries(s.id);
    expect(opened.map((r) => [r.quantity, r.state])).toEqual(
      Array.from({ length: 4 }, () => ['2', 'filled']),
    );
    const [shortPut] = putsOf(opened);
    const [shortCall] = callsOf(opened);
    clock = Date.parse('2026-12-15T12:00:00Z');
    await fake.assignOption(shortPut, 'ZTSTA', { contracts: 1 });
    await pass();
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, open: { slot: 0, broken: { shares: 0, lots: 1 } } },
      { unit: 2, open: { slot: 1 } },
    ]);
    expect((await amended(s.id)).process?.tracks[1]?.open).not.toHaveProperty('broken');
    // Unit 1's short call first, then its two long legs, one contract each.
    clock = Date.parse('2026-12-15T14:35:00Z');
    quoteAll(expiry, atm, fair(atm), { fillAtMid: true });
    await pass();
    expect((await flattens(s.id)).map((r) => [contractOf(r), r.quantity])).toEqual([
      [shortCall, '1'],
    ]);
    for (let i = 0; i < 2; i++) {
      await fake.tick();
      clock += 5_000;
      await pass();
    }
    expect((await flattens(s.id)).map((r) => r.quantity)).toEqual(['1', '1', '1']);
    expect((await transitions(run.id)).map((r) => [r.rowId, r.from, r.to, r.outcome])).toEqual([
      ['unit-1', WHEEL_PUT_LEG_ID, WHEEL_CALL_LEG_ID, 'assigned'],
    ]);
    // Wednesday, the record in: unit 1 sells its covered call. Unit 2's set's short call doesn't count against the lot (SF11).
    clock = Date.parse('2026-12-16T15:31:00Z');
    const a2 = Math.round((await ztstaPrice()).toNumber());
    const callExpiry = '2026-12-28';
    listAndQuote(callExpiry, a2, fair(a2), { fillAtMid: true });
    listAndQuote(callExpiry, Math.ceil(strikeOf(shortPut).toNumber()), fair(a2), {
      fillAtMid: true,
    });
    await sellAndFill();
    const call = (await entries(s.id)).at(-1)!;
    expect(contractOf(call)).toMatch(/C\d{8}$/);
    expect(contractOf(call).slice(0, -9)).not.toBe(shortCall.slice(0, -9));
    expect(call).toMatchObject({ quantity: '1', state: 'filled' });
    // Expiry day from 15:00: unit 2's whole set closes as one order: Expired.
    clock = Date.parse(`${expiry}T20:05:00Z`);
    quoteAll(expiry, atm, putValue(atm, 0.05), { fillAtMid: true });
    await pass();
    const last = (await flattens(s.id)).slice(3);
    expect(last.map((r) => [r.quantity, comboPath(r)])).toEqual(
      Array.from({ length: 4 }, () => ['1', 'combo']),
    );
    expect(last[0]?.closeReason).toMatch(/^Closed before expiry: the option expires today/);
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.rowId, r.from, r.to, r.outcome])).toEqual([
      ['unit-1', WHEEL_PUT_LEG_ID, WHEEL_CALL_LEG_ID, 'assigned'],
      ['unit-2', WHEEL_PUT_LEG_ID, 'end', 'expired'],
    ]);
    await stopAndClose(s.id, run.id);
  });

  it('SF7: a whole credit spread rolls on its days while its short is out of the money (no outcome); one with its short in the money holds', async () => {
    const on: Block['on'] = {
      expired: { kind: 'end' },
      assigned: { kind: 'end' },
      closedEarly: { kind: 'end' },
    };
    const roll = [{ kind: 'optionRoll' as const, id: 'sf7-roll', days: 3 }];
    clock = Date.parse('2027-01-04T15:31:00Z');
    let price = await ztstaPrice();
    let atm = Math.round(price.toNumber());
    const first = addDays(nyDate(now()), 4);
    listAndQuote(first, atm, fair(atm), { fillAtMid: true });
    const out = await start(
      'Spread rolls',
      soldSet(price, { shortPut: 3, longPut: 6, dte: 4, on, exits: roll }),
      capitalFor(price),
    );
    const outRun = await runOf(out.id);
    await sellAndFill();
    expect((await entries(out.id)).map((r) => r.state)).toEqual(['filled', 'filled']);
    // Tuesday: 3 days left, the short out of the money: the set rolls whole, as one order.
    clock = Date.parse('2027-01-05T15:31:00Z');
    const later = addDays(nyDate(now()), 4);
    listAndQuote(later, atm, fair(atm), { fillAtMid: true });
    quoteAll(first, atm, fair(atm), { fillAtMid: true });
    await pass();
    const rolled = await flattens(out.id);
    expect(rolled.map(comboPath)).toEqual(['combo', 'combo']);
    expect(rolled[0]?.closeReason).toMatch(/^Rolled: /);
    await fake.tick();
    clock += 5_000;
    await pass();
    await fake.tick();
    clock += 5_000;
    await pass();
    // Opened again on the later expiry, with no move.
    const again = (await entries(out.id)).slice(2);
    expect(again.map((r) => [r.state, contractOf(r).slice(0, -9)])).toEqual([
      ['filled', occ(later, 'P', 1).slice(0, -9)],
      ['filled', occ(later, 'P', 1).slice(0, -9)],
    ]);
    expect(await transitions(outRun.id)).toEqual([]);
    await stopAndClose(out.id, outRun.id);

    // The short in the money at its roll days: held, for its expiry close instead.
    clock = Date.parse('2027-01-11T15:31:00Z');
    price = await ztstaPrice();
    atm = Math.round(price.toNumber());
    const next = addDays(nyDate(now()), 4);
    listAndQuote(next, atm, fair(atm), { fillAtMid: true });
    const inside = await start(
      'Spread holds',
      soldSet(price, { shortPut: -3, longPut: 3, dte: 4, on, exits: roll }),
      capitalFor(price),
    );
    const insideRun = await runOf(inside.id);
    await sellAndFill();
    expect((await entries(inside.id)).map((r) => r.state)).toEqual(['filled', 'filled']);
    clock = Date.parse('2027-01-12T15:31:00Z');
    quoteAll(next, atm, fair(atm), { fillAtMid: true });
    await pass();
    expect(await flattens(inside.id)).toHaveLength(0);
    expect(await transitions(insideRun.id)).toEqual([]);
    await stopAndClose(inside.id, insideRun.id);
  });

  it('R-a (N717): a spread rolls out, the IV gate refuses its replacement, and the sit-out says it followed the roll', async () => {
    const on: Block['on'] = {
      expired: { kind: 'end' },
      assigned: { kind: 'end' },
      closedEarly: { kind: 'end' },
    };
    const roll = [{ kind: 'optionRoll' as const, id: 'ra-roll', days: 2 }];
    clock = Date.parse('2027-01-19T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const signal = (asOfDate: string, pct: number) =>
      saveOptionSignal(t.worker.db, {
        underlyingId: ztsta,
        asOfDate,
        values: {
          ...Object.fromEntries(OPTION_SIGNAL_FIELDS.map((f) => [f, null])),
          iv30: 0.2,
          iv_percentile_252d: pct,
        } as OptionSignalValues,
        ivHistoryDays: 200,
        expiries: [],
        underlyingClose: price.toNumber(),
        riskFreeRate: 0.04,
        dividendYield: 0,
        source: 'recorded',
        feed: 'alpaca_bars',
        computedAt: new Date(clock),
      });
    // Friday's close reads 60: Tuesday's decision opens; Tuesday's close reads 20.
    await signal('2027-01-15', 60);
    const first = addDays(nyDate(now()), 3);
    listAndQuote(first, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(price, { shortPut: 10, longPut: 13, dte: 3, on, exits: roll });
    def.process!.blocks[0]!.ivGate = { minPercentile: 50, maxPercentile: 90 };
    const s = await start('Spread roll gated', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    expect((await entries(s.id)).map((r) => r.state)).toEqual(['filled', 'filled']);
    await signal('2027-01-19', 20);
    // Wednesday: 2 days left, the short out of the money: the set rolls out.
    clock = Date.parse('2027-01-20T15:31:00Z');
    const later = addDays(nyDate(now()), 3);
    listAndQuote(later, atm, fair(atm), { fillAtMid: true });
    quoteAll(first, atm, fair(atm), { fillAtMid: true });
    await pass();
    expect((await flattens(s.id))[0]?.closeReason).toMatch(/^Rolled: /);
    await fake.tick();
    clock += 5_000;
    await pass();
    await fake.tick();
    clock += 5_000;
    await pass();
    // No replacement: the gate refused it, and the record links the two.
    expect((await entries(s.id)).filter((r) => r.state === 'filled')).toHaveLength(2);
    const sat = (await stateOf(s.id)) as {
      wheel?: { ivSitOuts?: string[]; last?: { why: string[] } };
    };
    expect(sat.wheel?.ivSitOuts).toEqual(['2027-01-20']);
    expect(sat.wheel?.last?.why).toContain(
      "Block 1 (Sell put + Buy put): rolled out; the replacement sat out: ZTSTA's IV percentile 20 on 2027-01-19 is below 50, outside the range 50 to 90",
    );
    expect(await transitions(run.id)).toEqual([]);
    await stopAndClose(s.id, run.id);
  });

  it('SF9: G3: each set reserves its width; a unit the cash can’t cover waits, and an open set’s reserve stays netted', async () => {
    clock = Date.parse('2027-01-25T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 10);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(price, {
      shortPut: 2,
      longPut: 5,
      dte: 10,
      units: 2,
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    // Room for one $300 width, not two.
    const s = await start('Spread cash', def, '450');
    const run = await runOf(s.id);
    await sellAndFill();
    const opened = await entries(s.id);
    expect(opened.map((r) => [r.quantity, r.state])).toEqual([
      ['1', 'filled'],
      ['1', 'filled'],
    ]);
    const why = (await stateOf(s.id)).wheel?.last?.why ?? [];
    expect(why).toContainEqual(
      expect.stringMatching(
        /^Block 1 \(Sell put \+ Buy put\): sized 1 set of 2: cash available of \$450\.00 covers 1 at the set's reserve of \$300\.00 each$/,
      ),
    );
    // Tuesday: the open set still holds its $300; the credit taken doesn't cover a second.
    clock = Date.parse('2027-01-26T15:31:00Z');
    quoteAll(expiry, atm, fair(atm), { fillAtMid: true });
    await pass();
    expect(await entries(s.id)).toHaveLength(2);
    expect((await stateOf(s.id)).wheel?.last?.why).toContainEqual(
      expect.stringMatching(
        /: no set sized: cash available of \$\d{3}\.\d{2} covers 0 at the set's reserve of \$300\.00 each$/,
      ),
    );
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, open: { attempt: 1 } },
      { unit: 2 },
    ]);
    await stopAndClose(s.id, run.id);
  });

  it('SF10: a missed expiry close leaves the short in the money: it is assigned at expiry, the long expires, and the shares are sold: Assigned', async () => {
    clock = Date.parse('2027-02-08T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    // Wednesday 2027-02-10.
    const expiry = addDays(nyDate(now()), 2);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    // The long well out of the money, so it is still out of it at expiry whatever the price does.
    listAndQuote(expiry, atm - 12, fair(atm), { fillAtMid: true });
    const def = soldSet(price, {
      shortPut: -3,
      longPut: 20,
      dte: 2,
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    const s = await start('Spread missed close', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const [shortPut, longPut] = putsOf(await entries(s.id));
    // No current quote from here on: the closes are never placed.
    for (let k = -12; k <= 12; k++)
      for (const r of ['C', 'P'] as const)
        fake.setOptionQuote(occ(expiry, r, atm + k), {
          bid: '1.00',
          ask: '1.10',
          at: '2027-02-08T15:31:00.000Z',
        });
    clock = Date.parse(`${addDays(expiry, -1)}T20:10:00Z`);
    await pass();
    clock = Date.parse(`${expiry}T20:35:00Z`);
    await pass();
    expect(await flattens(s.id)).toHaveLength(0);
    // After expiry: the in-the-money short is assigned, the out-of-the-money long is gone.
    clock = Date.parse(`${addDays(expiry, 1)}T12:00:00Z`);
    await fake.assignOption(shortPut, 'ZTSTA');
    await fake.expireOption(longPut);
    await pass();
    expect((await sharesOf(run.id)).toString()).toBe('100');
    expect((await amended(s.id)).process?.tracks).toMatchObject([
      { unit: 1, open: { broken: { shares: 100 } } },
    ]);
    clock = Date.parse(`${addDays(expiry, 1)}T14:35:00Z`);
    await pass();
    expect((await entries(s.id)).at(-1)).toMatchObject({ orderType: 'market', quantity: '100' });
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, 'end', 'assigned'],
    ]);
    expect((await sharesOf(run.id)).toString()).toBe('0');
  });

  it('SF12 (check 3, N667, N669, N670): a failed set close is tried again as one order, 3 times a session, then stops with an incident', async () => {
    clock = Date.parse('2027-03-08T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 3);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(price, {
      shortPut: 0,
      longPut: 3,
      dte: 3,
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'repeat' } },
    });
    const s = await start('Spread close fails', def, capitalFor(price));
    await sellAndFill();
    const [shortPut, longPut] = putsOf(await entries(s.id));
    const run = await runOf(s.id);
    const blocked = () =>
      as((tx) =>
        tx
          .select({
            summary: schema.executionIncidents.summary,
            resolvedAt: schema.executionIncidents.resolvedAt,
          })
          .from(schema.executionIncidents)
          .where(
            and(
              eq(schema.executionIncidents.runtimeId, run.id),
              eq(schema.executionIncidents.kind, 'close_blocked'),
            ),
          ),
      );
    // The session before expiry: the set closes, but its one-order close never fills at
    // its limits (re-priced once, then canceled by the app), as S00085's did on Dec 9.
    clock = Date.parse(`${addDays(expiry, -1)}T20:01:00Z`);
    quoteAll(expiry, atm, putValue(atm, 0.05), { fillAtMid: false });
    for (let i = 0; i < 40; i++) {
      await pass();
      await fake.tick();
      clock += 30_000;
    }
    const closes = await flattens(s.id);
    // Every try is one order covering both legs; the short is never bought back alone.
    expect(closes.every((r) => comboPath(r) === 'combo')).toBe(true);
    expect(closes.map(contractOf).filter((c) => c === shortPut)).toHaveLength(3);
    expect(closes.map(contractOf).filter((c) => c === longPut)).toHaveLength(3);
    expect(closes.every((r) => r.state === 'canceled')).toBe(true);
    // After the third, the close stops for the session and one incident says why.
    const incidents = await blocked();
    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.resolvedAt).toBeNull();
    expect(incidents[0]?.summary).toContain('stopped after 3 unfilled tries this session');
    expect(incidents[0]?.summary).toContain('Canceled by the app');
    // Expiry day from 15:00: the close goes again as one order and fills; the incident closes.
    clock = Date.parse(`${expiry}T20:05:00Z`);
    quoteAll(expiry, atm, putValue(atm, 0.05), { fillAtMid: true });
    for (let i = 0; i < 3; i++) {
      await pass();
      await fake.tick();
      clock += 5_000;
    }
    const after = await flattens(s.id);
    expect(after.every((r) => comboPath(r) === 'combo')).toBe(true);
    expect(
      after
        .filter((r) => r.state === 'filled')
        .map(contractOf)
        .sort(),
    ).toEqual([shortPut, longPut].sort());
    expect((await blocked())[0]?.resolvedAt).not.toBeNull();
  });

  it("SF13 (check 2, N507; check 7): S00085 Dec 2 quotes: the set is worked on its net above the $0.40 floor, the wing's % never refuses it", async () => {
    clock = Date.parse('2027-03-15T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 4);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    // The sold put 1.46 / 1.95 (28.7% of mid), the wing two dollars lower 0.27 / 1.74 (146.3%).
    fake.setOptionQuote(occ(expiry, 'P', atm), { bid: '1.46', ask: '1.95', fillAtMid: true });
    fake.setOptionQuote(occ(expiry, 'P', atm - 2), { bid: '0.27', ask: '1.74', fillAtMid: true });
    const shape = {
      shortPut: 0,
      // The wing's strike exactly two dollars under the sold one's.
      longPut: price.toNumber() - atm + 2,
      dte: 4,
      on: {
        expired: { kind: 'end' as const },
        assigned: { kind: 'end' as const },
        closedEarly: { kind: 'end' as const },
      },
    };
    const s = await start('EEM-shaped spread', soldSet(price, shape), capitalFor(price));
    await sellAndFill();
    const opened = await entries(s.id);
    expect(opened.map((r) => [r.state, comboPath(r)])).toEqual([
      ['filled', 'combo'],
      ['filled', 'combo'],
    ]);
    const detail = opened[0]!.optionDetail as {
      net?: unknown;
      combo?: { netLimit: string; quotes?: { bid: string; ask: string; ageSec?: number }[] };
    };
    // $0.70 credit at the mids, at or above the floor of max($0.10, 20% x $2) = $0.40.
    expect(detail.combo?.netLimit).toBe('-0.7');
    expect(detail.net).toEqual({ mid: '-0.7', floor: '0.4', width: '2', pct: 20 });
    // Check 7: every leg's bid, ask and age is kept with the order.
    expect(detail.combo?.quotes?.map((q) => [q.bid, q.ask, q.ageSec])).toEqual(
      expect.arrayContaining([
        ['1.46', '1.95', 0],
        ['0.27', '1.74', 0],
      ]),
    );
    await stopAndClose(s.id, (await runOf(s.id)).id);

    // The same wing beside a thinner sold put: a debit at the mids, refused on the net rule.
    clock = Date.parse('2027-03-16T15:31:00Z');
    const price2 = await ztstaPrice();
    const atm2 = Math.round(price2.toNumber());
    const expiry2 = addDays(nyDate(now()), 4);
    listAndQuote(expiry2, atm2, fair(atm2), { fillAtMid: true });
    fake.setOptionQuote(occ(expiry2, 'P', atm2), { bid: '0.80', ask: '1.00' });
    fake.setOptionQuote(occ(expiry2, 'P', atm2 - 2), { bid: '0.27', ask: '1.74' });
    const s2 = await start(
      'Thin spread',
      soldSet(price2, { ...shape, longPut: price2.toNumber() - atm2 + 2 }),
      capitalFor(price2),
    );
    await pass();
    const refused = await entries(s2.id);
    expect(refused.map((r) => [r.state, (r.risk as { code?: string }).code])).toEqual([
      ['rejected', 'option_net_floor'],
      ['rejected', 'option_net_floor'],
    ]);
    expect((refused[0]!.risk as { checks: { value?: string }[] }).checks[0]?.value).toBe(
      "The set wasn't sent because its net at the mids was a $0.11 debit; its floor is a $0.40 credit (the larger of $0.10 and 20.00% of its $2.00 width)",
    );
    // The net rule's own refusal has every leg priced, so it keeps its figures.
    const priced = refused[0]!.optionDetail as { combo?: { netLimit?: string; unpriced?: string } };
    expect(priced.combo?.netLimit).toBe('0.11');
    expect(priced.combo?.unpriced).toBeUndefined();
    await stopAndClose(s2.id, (await runOf(s2.id)).id);

    // Q2 (2026-12-02): the wing's quote is minutes old, so the gate leaves it
    // unpriced. The set is refused with no net, max loss or buying power worked
    // out, and names the wing instead.
    clock = Date.parse('2027-03-17T15:31:00Z');
    const price3 = await ztstaPrice();
    const atm3 = Math.round(price3.toNumber());
    const expiry3 = addDays(nyDate(now()), 4);
    listAndQuote(expiry3, atm3, fair(atm3), { fillAtMid: true });
    fake.setOptionQuote(occ(expiry3, 'P', atm3), { bid: '1.46', ask: '1.95' });
    fake.setOptionQuote(occ(expiry3, 'P', atm3 - 2), {
      bid: '0.27',
      ask: '1.74',
      at: new Date(clock - 5 * 60_000).toISOString(),
    });
    const s3 = await start(
      'Unpriced wing',
      soldSet(price3, { ...shape, longPut: price3.toNumber() - atm3 + 2 }),
      capitalFor(price3),
    );
    await pass();
    const unpriced = await entries(s3.id);
    expect(unpriced.map((r) => [r.state, (r.risk as { code?: string }).code])).toEqual([
      ['rejected', 'option_quote_stale'],
      ['rejected', 'option_quote_stale'],
    ]);
    for (const r of unpriced) {
      const d = r.optionDetail as {
        net?: unknown;
        combo?: { netLimit?: string; maxLoss?: string; buyingPower?: string; unpriced?: string };
      };
      expect(d.net).toBeUndefined();
      expect(d.combo?.netLimit).toBeUndefined();
      expect(d.combo?.maxLoss).toBeUndefined();
      expect(d.combo?.buyingPower).toBeUndefined();
      expect(d.combo?.unpriced).toMatch(/^Buy 1 ZTSTA \d+ put, expiring /);
    }
    await stopAndClose(s3.id, (await runOf(s3.id)).id);
  });

  it("N805 (D4, D6): the block's minimum net credit: a set under it is not opened, recorded uncounted with its net; one over it carries the minimum as its floor", async () => {
    clock = Date.parse('2027-03-22T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 4);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    // Mids 1.705 and 1.005: a $0.70 credit a share, $70.00 a set; the width's floor is $0.40.
    fake.setOptionQuote(occ(expiry, 'P', atm), { bid: '1.46', ask: '1.95', fillAtMid: true });
    fake.setOptionQuote(occ(expiry, 'P', atm - 2), { bid: '0.27', ask: '1.74', fillAtMid: true });
    const shape = {
      shortPut: 0,
      longPut: price.toNumber() - atm + 2,
      dte: 4,
      on: {
        expired: { kind: 'end' as const },
        assigned: { kind: 'end' as const },
        closedEarly: { kind: 'end' as const },
      },
    };
    const guarded = (minCredit: string) =>
      processOf(soldSet(price, shape), {
        [WHEEL_PUT_LEG_ID]: (b) => ({ ...b, minCredit }),
      });

    const s = await start('Guard above the net', guarded('100'), capitalFor(price));
    await pass();
    const refused = await entries(s.id);
    expect(refused.map((r) => [r.state, (r.risk as { code?: string }).code])).toEqual([
      ['rejected', 'option_min_credit'],
    ]);
    expect((refused[0]!.risk as { checks: { value?: string }[] }).checks[0]?.value).toMatch(
      /nothing was opened: net a \$70\.\d\d credit a set at the mids; the block's minimum is a \$100\.00 credit: not met/,
    );
    await stopAndClose(s.id, (await runOf(s.id)).id);

    clock = Date.parse('2027-03-23T15:31:00Z');
    const price2 = await ztstaPrice();
    const atm2 = Math.round(price2.toNumber());
    const expiry2 = addDays(nyDate(now()), 4);
    listAndQuote(expiry2, atm2, fair(atm2), { fillAtMid: true });
    fake.setOptionQuote(occ(expiry2, 'P', atm2), { bid: '1.46', ask: '1.95', fillAtMid: true });
    fake.setOptionQuote(occ(expiry2, 'P', atm2 - 2), { bid: '0.27', ask: '1.74', fillAtMid: true });
    const s2 = await start(
      'Guard under the net',
      processOf(soldSet(price2, { ...shape, longPut: price2.toNumber() - atm2 + 2 }), {
        [WHEEL_PUT_LEG_ID]: (b) => ({ ...b, minCredit: '50' }),
      }),
      capitalFor(price2),
    );
    await sellAndFill();
    const opened = await entries(s2.id);
    expect(opened.map((r) => r.state)).toEqual(['filled', 'filled']);
    // $0.50 a share is above the width's $0.40: the block's minimum is the set's floor.
    expect((opened[0]!.optionDetail as { net?: unknown }).net).toMatchObject({
      floor: '0.5',
      minCredit: '50',
    });
    await stopAndClose(s2.id, (await runOf(s2.id)).id);
  });

  it('Dec 3 replay (N550): S00085 after two refused days: both legs wide at 10:00 and 10:30: a sit-out with both quotes kept, never a pause', async () => {
    clock = Date.parse('2027-06-08T14:00:00Z');
    const price = await ztstaPrice();
    let atm = Math.round(price.toNumber());
    const shape = {
      shortPut: 0,
      longPut: price.toNumber() - atm + 2,
      dte: 7,
      on: {
        expired: { kind: 'end' as const },
        assigned: { kind: 'end' as const },
        closedEarly: { kind: 'end' as const },
      },
    };
    const codeOf = (r: { risk: unknown }) => (r.risk as { code?: string } | null)?.code;
    const wheelOf = async (id: string) =>
      (
        (await runOf(id)).state as {
          wheel?: {
            decidedOn?: string;
            retry?: { day: string; wide?: string };
            sitOuts?: string[];
          };
        }
      ).wheel ?? {};
    const putsAt = (expiry: string, quote: { bid: string; ask: string }) => {
      for (let k = -12; k <= 12; k++) fake.setOptionQuote(occ(expiry, 'P', atm + k), quote);
    };
    const day = async (d: string) => {
      atm = Math.round((await ztstaPrice()).toNumber());
      const expiry = addDays(d, 7);
      listAndQuote(expiry, atm, fair(atm));
      return expiry;
    };
    // New York is on daylight time in June: 14:00Z is 10:00 there.
    const wholeMorning = async (id: string, d: string) => {
      for (const hm of ['14:00:00', '14:30:05', '15:00:05', '15:30:05', '16:00:05', '16:30:05']) {
        clock = Date.parse(`${d}T${hm}Z`);
        await pass();
        if ((await wheelOf(id)).decidedOn === d) return;
      }
    };
    /** Refused all morning, never band-wide: every put alike, so no credit over the net floor (P1). */
    const thinSet = (expiry: string) => putsAt(expiry, { bid: '0.80', ask: '1.00' });
    // Dec 1 and Dec 2 stand-ins: two days refused on the quote, neither structural.
    let expiry = await day('2027-06-08');
    thinSet(expiry);
    const s = await start('Dec 3 spread', soldSet(price, shape), capitalFor(price));
    const run = await runOf(s.id);
    await wholeMorning(s.id, '2027-06-08');
    clock = Date.parse('2027-06-09T14:00:00Z');
    expiry = await day('2027-06-09');
    thinSet(expiry);
    await wholeMorning(s.id, '2027-06-09');
    expect(await runStatus(run.id)).toBe('running');
    const before = (await entries(s.id)).length;
    expect(new Set((await entries(s.id)).map(codeOf))).toEqual(new Set(['option_net_floor']));

    // Dec 3, 10:00: sell 59 put 1.06 / 2.14 (67.5% of mid), buy 57 put 0.49 / 1.27 (88.6%).
    clock = Date.parse('2027-06-10T14:00:00Z');
    expiry = await day('2027-06-10');
    putsAt(expiry, { bid: '1.06', ask: '2.14' });
    fake.setOptionQuote(occ(expiry, 'P', atm - 2), { bid: '0.49', ask: '1.27' });
    await pass();
    expect((await wheelOf(s.id)).retry).toMatchObject({
      day: '2027-06-10',
      wide: '2027-06-10T14:00:00.000Z',
    });
    expect(await runStatus(run.id)).toBe('running');
    clock = Date.parse('2027-06-10T14:30:05Z');
    await pass();
    // Rows one pass writes share its transaction's created_at, so their order is a tie:
    // the pass's sit-out row reads after its refusals.
    const today = (await entries(s.id))
      .slice(before)
      .map((r, i) => ({ r, i }))
      .sort(
        (a, b) =>
          a.r.createdAt.getTime() - b.r.createdAt.getTime() ||
          Number(codeOf(a.r) === 'option_sit_out') - Number(codeOf(b.r) === 'option_sit_out') ||
          a.i - b.i,
      )
      .map(({ r }) => r);
    expect(today.map(codeOf)).toEqual([
      'option_spread_wide',
      'option_spread_wide',
      'option_spread_wide',
      'option_spread_wide',
      'option_sit_out',
    ]);
    // Both legs' quotes are on the record, on both reads.
    for (const r of today.slice(0, 4)) {
      const q = (r.optionDetail as { quote?: { bid: string; ask: string } }).quote;
      expect([q?.bid, q?.ask]).toEqual(
        putsOf([r])[0]?.endsWith(String((atm - 2) * 1000).padStart(8, '0'))
          ? ['0.49', '1.27']
          : ['1.06', '2.14'],
      );
    }
    const w = await wheelOf(s.id);
    expect(w.decidedOn).toBe('2027-06-10');
    expect(w.sitOuts).toEqual(['2027-06-10']);
    expect(await runStatus(run.id)).toBe('running');
    await stopAndClose(s.id, run.id);
  });

  it('SF14 (net floor note v0.1, N569, N570): S00102 Dec 4 condor: 10% of the widest width for a multi-spread set; 20% for one spread; a refused set shows its true max loss', async () => {
    type NetDetail = { mid: string; floor: string; width: string; pct?: number };
    const detailOf = (r: { optionDetail: unknown }) =>
      r.optionDetail as {
        net?: NetDetail;
        combo?: { netLimit?: string; maxLoss?: string; buyingPower?: string };
      };
    const messageOf = (r: { risk: unknown }) =>
      (r.risk as { checks?: { passed?: boolean; value?: string }[] }).checks?.find(
        (c) => c.passed === false,
      )?.value;
    /** Every strike 30 either side listed and quoted tight, then each leg's own quote set. */
    const listWide = (expiry: string, atm: number, legs: [string, number, number][]) => {
      const symbols: string[] = [];
      for (let k = -30; k <= 30; k++)
        for (const r of ['C', 'P'] as const) symbols.push(occ(expiry, r, atm + k));
      fake.addOptionContracts(symbols.map((symbol) => ({ symbol })));
      for (let k = -30; k <= 30; k++)
        for (const r of ['call', 'put'] as const) {
          const v = fair(atm)(r, atm + k);
          fake.setOptionQuote(occ(expiry, r === 'call' ? 'C' : 'P', atm + k), {
            bid: (v - 0.02).toFixed(2),
            ask: (v + 0.02).toFixed(2),
            fillAtMid: true,
          });
        }
      for (const [right, strike, mid] of legs)
        fake.setOptionQuote(occ(expiry, right as 'C' | 'P', strike), {
          bid: (mid - 0.02).toFixed(2),
          ask: (mid + 0.02).toFixed(2),
          fillAtMid: true,
        });
    };
    const ends = {
      expired: { kind: 'end' as const },
      assigned: { kind: 'end' as const },
      closedEarly: { kind: 'end' as const },
    };
    /** A condor 20 wide on the puts and 7 on the calls, as S00102's 10:02 attempt. */
    const condorOn = async (d: string, putMids: [number, number], callMids: [number, number]) => {
      clock = Date.parse(`${d}T14:31:00Z`);
      const price = await ztstaPrice();
      const atm = Math.round(price.toNumber());
      const p = price.toNumber();
      const expiry = addDays(d, 9);
      listWide(expiry, atm, [
        ['P', atm - 5, putMids[0]],
        ['P', atm - 25, putMids[1]],
        ['C', atm + 5, callMids[0]],
        ['C', atm + 12, callMids[1]],
      ]);
      const def = soldSet(price, {
        shortPut: p - (atm - 5),
        longPut: p - (atm - 25),
        calls: { short: atm + 5 - p, long: atm + 12 - p },
        dte: 9,
        on: ends,
      });
      return { def, price };
    };

    // Check 1: put spread 4.40 - 2.91 = 1.49, call spread 2.21 - 1.27 = 0.94: $2.43 against a $2.00 floor.
    const ok = await condorOn('2027-07-13', [4.4, 2.91], [2.21, 1.27]);
    const s1 = await start('S00102-shaped condor', ok.def, capitalFor(ok.price, 10));
    await sellAndFill();
    const opened = await entries(s1.id);
    expect(opened.map((r) => [r.state, comboPath(r)])).toEqual(
      Array.from({ length: 4 }, () => ['filled', 'combo']),
    );
    expect(detailOf(opened[0]!).net).toEqual({ mid: '-2.43', floor: '2', width: '20', pct: 10 });
    await stopAndClose(s1.id, (await runOf(s1.id)).id);

    // Check 2: the same widths at a $1.50 credit stay refused, on the 10% basis.
    const thin = await condorOn('2027-07-14', [4.4, 3.4], [1.77, 1.27]);
    const s2 = await start('Thin condor', thin.def, capitalFor(thin.price, 10));
    await pass();
    const refused = await entries(s2.id);
    expect(refused.map((r) => [r.state, (r.risk as { code?: string }).code])).toEqual(
      Array.from({ length: 4 }, () => ['rejected', 'option_net_floor']),
    );
    expect(messageOf(refused[0]!)).toBe(
      "The set wasn't sent because its net at the mids was a $1.50 credit; its floor is a $2.00 credit (the larger of $0.10 and 10.00% of its widest spread $20.00 width)",
    );
    // Check 4: every leg priced, so the set's true max loss is kept: (20 - 1.50) x 100.
    const combo = detailOf(refused[0]!).combo;
    expect(combo?.netLimit).toBe('-1.5');
    expect(combo?.maxLoss).toBe('1850.00');
    expect(Number(combo?.buyingPower)).toBeGreaterThan(0);
    await stopAndClose(s2.id, (await runOf(s2.id)).id);

    // Check 3: one credit spread 5 wide at $0.90 is still refused under its $1.00 floor (20%).
    clock = Date.parse('2027-07-15T14:31:00Z');
    const price3 = await ztstaPrice();
    const atm3 = Math.round(price3.toNumber());
    const p3 = price3.toNumber();
    listWide(addDays('2027-07-15', 9), atm3, [
      ['P', atm3 - 2, 2.0],
      ['P', atm3 - 7, 1.1],
    ]);
    const single = soldSet(price3, {
      shortPut: p3 - (atm3 - 2),
      longPut: p3 - (atm3 - 7),
      dte: 9,
      on: ends,
    });
    const s3 = await start('Single spread', single, capitalFor(price3, 10));
    await pass();
    const one = await entries(s3.id);
    expect(one.map((r) => [r.state, (r.risk as { code?: string }).code])).toEqual([
      ['rejected', 'option_net_floor'],
      ['rejected', 'option_net_floor'],
    ]);
    expect(messageOf(one[0]!)).toBe(
      "The set wasn't sent because its net at the mids was a $0.90 credit; its floor is a $1.00 credit (the larger of $0.10 and 20.00% of its $5.00 width)",
    );
    expect(detailOf(one[0]!).net).toMatchObject({ floor: '1', width: '5', pct: 20 });
    expect(detailOf(one[0]!).combo?.maxLoss).toBe('410.00');
    await stopAndClose(s3.id, (await runOf(s3.id)).id);
  });

  it(
    'SF15 (fill-mechanics note, N574): S00102 Dec 4 12:00 condor walks to its $2.00 floor in 4 steps of 90 s, one quote request a step',
    async () => {
      const ends = {
        expired: { kind: 'end' as const },
        assigned: { kind: 'end' as const },
        closedEarly: { kind: 'end' as const },
      };
      type Leg = [string, number, number, number];
      /** Every strike 30 either side listed and quoted tight, then each leg's own bid and ask. */
      const quoteLegs = (expiry: string, atm: number, legs: Leg[]) => {
        const symbols: string[] = [];
        for (let k = -30; k <= 30; k++)
          for (const r of ['C', 'P'] as const) symbols.push(occ(expiry, r, atm + k));
        fake.addOptionContracts(symbols.map((symbol) => ({ symbol })));
        for (let k = -30; k <= 30; k++)
          for (const r of ['call', 'put'] as const) {
            const v = fair(atm)(r, atm + k);
            fake.setOptionQuote(occ(expiry, r === 'call' ? 'C' : 'P', atm + k), {
              bid: (v - 0.02).toFixed(2),
              ask: (v + 0.02).toFixed(2),
            });
          }
        for (const [right, strike, bid, ask] of legs)
          fake.setOptionQuote(occ(expiry, right as 'C' | 'P', strike), {
            bid: bid.toFixed(2),
            ask: ask.toFixed(2),
          });
      };
      /** S00102's Dec 4 12:00 quotes: mids 4.21 / 2.63 / 2.05 / 1.27 ($2.36 credit), natural $2.24. */
      const dec4 = (atm: number): Leg[] => [
        ['P', atm - 5, 4.16, 4.26],
        ['P', atm - 25, 2.59, 2.67],
        ['C', atm + 5, 2.04, 2.06],
        ['C', atm + 12, 1.25, 1.29],
      ];
      const condorOn = async (d: string, legs: (atm: number) => Leg[]) => {
        clock = Date.parse(`${d}T14:31:00Z`);
        const price = await ztstaPrice();
        const atm = Math.round(price.toNumber());
        const p = price.toNumber();
        const expiry = addDays(d, 9);
        quoteLegs(expiry, atm, legs(atm));
        const def = soldSet(price, {
          shortPut: p - (atm - 5),
          longPut: p - (atm - 25),
          calls: { short: atm + 5 - p, long: atm + 12 - p },
          dte: 9,
          on: ends,
        });
        return { def, price, expiry, atm };
      };
      const quoteAsks = () =>
        fake.requests.filter((r) => r.url.includes('/v1beta1/options/quotes/latest')).length;
      const patches = () => fake.requests.filter((r) => r.method === 'PATCH').length;
      const steps = async (strategyId: string) => {
        const ids = (await entries(strategyId)).map((r) => r.id);
        const events = await as((tx) =>
          tx
            .select({ intentId: schema.orderEvents.intentId, payload: schema.orderEvents.payload })
            .from(schema.orderEvents),
        );
        return (
          events
            .filter(
              (e) =>
                ids[0] === e.intentId && (e.payload as { kind?: string }).kind === 'option_reprice',
            )
            .map((e) => e.payload as { netLimit?: string; step?: number; quote?: unknown })
            // Events come back in no set order: by step.
            .sort((x, y) => (x.step ?? 0) - (y.step ?? 0))
        );
      };
      /** Moves the clock in 5-second passes. */
      const wait = async (ms: number) => {
        for (let done = 0; done < ms; done += 5_000) {
          clock += 5_000;
          await fake.tick();
          await pass();
        }
      };

      fake.setComboFill('natural');
      try {
        // (a) Dec 4's quotes held: $2.27 (above the $2.24 natural) rests; $2.18 fills.
        const a = await condorOn('2027-07-20', dec4);
        const s1 = await start('S00102 Dec 4 walk', a.def, capitalFor(a.price, 10));
        const patches0 = patches();
        await pass();
        let rows = await entries(s1.id);
        expect(rows.map((r) => [r.state, comboPath(r)])).toEqual(
          Array.from({ length: 4 }, () => ['submitted', 'combo']),
        );
        const g = (rows[0]!.optionDetail as { combo: { netLimit: string } }).combo;
        expect(g.netLimit).toBe('-2.36');
        // Nothing moves before 90 s.
        await wait(85_000);
        expect(patches() - patches0).toBe(0);
        const asks0 = quoteAsks();
        await wait(5_000);
        expect(patches() - patches0).toBe(1);
        // One options quote request in the step's pass, the four legs in one, shared with the marks.
        expect(quoteAsks() - asks0).toBe(1);
        expect((await steps(s1.id)).map((e) => [e.netLimit, e.step])).toEqual([['-2.27', 1]]);
        rows = await entries(s1.id);
        expect(rows.every((r) => r.state !== 'filled')).toBe(true);
        // Step 2 at 180 s; the fill is heard on the next passes.
        await wait(100_000);
        rows = await entries(s1.id);
        expect(
          fake
            .comboOrders()
            .slice(-3)
            .map((c) => [c.limitPrice, c.status]),
        ).toEqual([
          ['-2.36', 'replaced'],
          ['-2.27', 'replaced'],
          ['-2.18', 'filled'],
        ]);
        expect(rows.map((r) => r.state)).toEqual(['filled', 'filled', 'filled', 'filled']);
        expect((await steps(s1.id)).map((e) => [e.netLimit, e.step])).toEqual([
          ['-2.27', 1],
          ['-2.18', 2],
        ]);
        // A fill stops the walk: no third step, ever.
        await wait(200_000);
        expect(patches() - patches0).toBe(2);
        // Alpaca paper fills a marketable limit at the market: the sold legs at their bids
        // (4.16, 2.04), the bought at their asks (2.67, 1.29): a $2.24 credit for a $2.18 limit.
        expect(rows.map((r) => new Decimal(r.averagePrice!).toFixed(2)).sort()).toEqual([
          '1.29',
          '2.04',
          '2.67',
          '4.16',
        ]);
        // A filled placement is no day-over line (N575), and is sold for what it got (N576).
        const filledLast = (await salesOf((await runOf(s1.id)).id)).last;
        expect(filledLast?.dayOver).toBeUndefined();
        expect(filledLast?.line).toBe(
          'Sold 1 call and 1 put; bought 2 contracts, for a $2.24 credit',
        );
        await stopAndClose(s1.id, (await runOf(s1.id)).id);

        // (b) The market never comes to it: four steps, the floor works 120 s, then a cancel at 8 minutes.
        const thin = (atm: number): Leg[] => [
          ['P', atm - 5, 4.0, 4.42],
          ['P', atm - 25, 2.53, 2.73],
          ['C', atm + 5, 1.95, 2.15],
          ['C', atm + 12, 1.2, 1.34],
        ];
        const b = await condorOn('2027-07-21', thin);
        const s2 = await start('Walk to the floor', b.def, capitalFor(b.price, 10));
        const patchesB = patches();
        await pass();
        await wait(470_000);
        expect((await steps(s2.id)).map((e) => [e.netLimit, e.step])).toEqual([
          ['-2.27', 1],
          ['-2.18', 2],
          ['-2.09', 3],
          ['-2', 4],
        ]);
        expect(patches() - patchesB).toBe(4);
        rows = await entries(s2.id);
        expect(rows.every((r) => r.state !== 'canceled')).toBe(true);
        await wait(15_000);
        rows = await entries(s2.id);
        expect(rows.map((r) => r.state)).toEqual(['canceled', 'canceled', 'canceled', 'canceled']);
        // N575 (Item 2): the page says the day's entries are over, at the cancel's New York time.
        const canceledLast = (await salesOf((await runOf(s2.id)).id)).last;
        // N576 (Item 3): sent, never sold.
        expect(canceledLast?.line).toBe(
          'Sent a set (sell 1 call and 1 put, buy 2 contracts) at a $2.36 credit; canceled unfilled at 10:39 AM ET',
        );
        const over = canceledLast?.dayOver;
        expect(over?.text).toMatch(
          /^The set ended unfilled at 10:39 AM ET\. A placement ends the day's entries, so there are no more tries today; the next decision is on the strategy's next scheduled day\.$/,
        );
        const reasons = await as((tx) =>
          tx
            .select({ payload: schema.orderEvents.payload })
            .from(schema.orderEvents)
            .where(eq(schema.orderEvents.intentId, rows[0]!.id)),
        );
        expect(
          reasons.some(
            (e) =>
              (e.payload as { reason?: string }).reason ===
              'Canceled: not filled at its floor, a $2.00 credit, after 4 steps over 8 minutes',
          ),
        ).toBe(true);
        await stopAndClose(s2.id, (await runOf(s2.id)).id);
      } finally {
        fake.setComboFill('mid');
      }
    },
    SF15_TIMEOUT,
  );

  it('SF2b (N668, S00085 Dec 9): the profit target reads the cost to close at the touch, and every check is stored on the cycle', async () => {
    clock = Date.parse('2027-08-02T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 9);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(price, {
      shortPut: 2,
      longPut: 5,
      dte: 9,
      exits: [{ kind: 'optionTarget', id: 'sf2b-target', pct: '50' }],
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    const s = await start('Spread target at the touch', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const [shortPut, longPut] = putsOf(await entries(s.id));
    const exitChecks = () =>
      as((tx) =>
        tx
          .select({
            result: schema.triggerEvents.result,
            qualified: schema.triggerEvents.qualified,
            values: schema.triggerEvents.values,
          })
          .from(schema.triggerEvents)
          .where(
            and(eq(schema.triggerEvents.runtimeId, run.id), eq(schema.triggerEvents.phase, 'exit')),
          )
          .orderBy(schema.triggerEvents.evaluatedAt),
      );
    // Wide quotes: at the mids the set costs 0.225 to close (past 50% of the credit), but
    // buying the short back at its ask and selling the wing at its bid costs 0.60.
    fake.setOptionQuote(shortPut!, { bid: '0.05', ask: '0.60' });
    fake.setOptionQuote(longPut!, { bid: '0.00', ask: '0.20' });
    const before = (await exitChecks()).length;
    // Past the 15 minutes since the last stored check: this one is stored too.
    clock += 15 * 60_000;
    await pass();
    expect(await flattens(s.id)).toHaveLength(0);
    let checks = (await exitChecks()).slice(before);
    expect(checks).toHaveLength(1);
    expect(checks[0]?.result).toBe('false');
    const lines = Object.values(checks[0]!.values as Record<string, string>).join(' | ');
    expect(lines).toContain('cost to close at the touch $0.60');
    expect(lines).toContain('bid 0.05 · ask 0.60');
    // The same result a minute later is not stored again (paced to 15 minutes).
    clock += 60_000;
    await pass();
    expect(await exitChecks()).toHaveLength(before + 1);
    // Closing really captures the target now: it fires, and the firing check is stored.
    fake.setOptionQuote(shortPut!, { bid: '0.10', ask: '0.12', fillAtMid: true });
    fake.setOptionQuote(longPut!, { bid: '0.00', ask: '0.02', fillAtMid: true });
    clock += 60_000;
    await pass();
    expect(await flattens(s.id)).toHaveLength(2);
    checks = (await exitChecks()).slice(before);
    expect(checks.map((c) => [c.result, c.qualified])).toEqual([
      ['false', false],
      ['true', true],
    ]);
  });
});

describe('the missing exits on paper (N714 delta touch, N715 expiry-day close)', LIFECYCLE, () => {
  const exitChecks = (runtimeId: string) =>
    as((tx) =>
      tx
        .select({
          result: schema.triggerEvents.result,
          qualified: schema.triggerEvents.qualified,
          values: schema.triggerEvents.values,
        })
        .from(schema.triggerEvents)
        .where(
          and(
            eq(schema.triggerEvents.runtimeId, runtimeId),
            eq(schema.triggerEvents.phase, 'exit'),
          ),
        )
        .orderBy(schema.triggerEvents.evaluatedAt),
    );
  const linesOf = (c: { values: unknown }) =>
    Object.values(c.values as Record<string, string>).join(' | ');

  it('A1/A2 (paper): the sold put’s broker delta reaching 0.50 closes the whole set as one order; a leg with no delta is skipped and said so', async () => {
    clock = Date.parse('2027-09-08T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 9);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const def = soldSet(price, {
      shortPut: 2,
      longPut: 5,
      dte: 9,
      exits: [{ kind: 'optionDelta', id: 'pa1-delta', delta: '0.5' }],
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    const s = await start('Spread delta exit', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const [shortPut, longPut] = putsOf(await entries(s.id));
    // A2: no broker delta and no two-sided quote: not judged, and the check says why.
    fake.setOptionDelta(shortPut!, undefined);
    // A crossed quote has no mid.
    fake.setOptionQuote(shortPut!, { bid: '0.50', ask: '0.40' });
    clock += 61_000;
    await pass();
    expect(await flattens(s.id)).toHaveLength(0);
    let checks = await exitChecks(run.id);
    expect(checks.at(-1)?.result).toBe('unknown');
    expect(linesOf(checks.at(-1)!)).toContain('Delta exit not judged for');
    expect(linesOf(checks.at(-1)!)).toContain('no delta (no two-sided quote)');
    // Below the threshold: no exit.
    fake.setOptionDelta(shortPut!, -0.31);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    clock += 61_000;
    await pass();
    expect(await flattens(s.id)).toHaveLength(0);
    checks = await exitChecks(run.id);
    expect(linesOf(checks.at(-1)!)).toContain('−0.31 (broker)');
    // The broker's delta reaches −0.55: the whole set closes as one order.
    fake.setOptionDelta(shortPut!, -0.55);
    clock += 61_000;
    await pass();
    const closes = await flattens(s.id);
    expect(closes.map(contractOf).sort()).toEqual([shortPut, longPut].sort());
    expect(closes.every((r) => comboPath(r) === 'combo')).toBe(true);
    expect(closes[0]?.closeReason).toMatch(
      /^Closed early: Block 1 \(Sell put \+ Buy put\)'s delta exit fired: delta −0\.55 \(broker\) on the ZTSTA .* put.*, at 0\.5, so the app closes every leg of the set/,
    );
    checks = await exitChecks(run.id);
    expect(checks.at(-1)).toMatchObject({ result: 'true', qualified: true });
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, 'end', 'closed_early'],
    ]);
  });

  it('B1 (paper): on expiry day the sold put in the money closes alone from 15:00; the out-of-the-money long put rides; the built-in 15:00 whole-set close does not run', async () => {
    clock = Date.parse('2027-09-20T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 4);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    // The sold put 4 in the money, the bought put 12 out of it.
    const def = soldSet(price, {
      shortPut: -4,
      longPut: 12,
      dte: 4,
      exits: [{ kind: 'optionPin', id: 'pb1-pin', time: '15:00', bufferPct: '0' }],
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    const s = await start('Spread expiry-day close', def, capitalFor(price));
    await sellAndFill();
    const [shortPut, longPut] = putsOf(await entries(s.id));
    expect(strikeOf(shortPut!).gt(await ztstaPrice())).toBe(true);
    // Expiry day, 14:55 New York (EDT): nothing yet.
    clock = Date.parse(`${expiry}T18:55:00Z`);
    quoteAll(expiry, atm, putValue(atm, 0.05), { fillAtMid: true });
    await pass();
    expect(await flattens(s.id)).toHaveLength(0);
    // 15:01: the sold put is in the money: it alone closes, leg by leg, not as the set.
    clock = Date.parse(`${expiry}T19:01:00Z`);
    await pass();
    const closes = await flattens(s.id);
    expect(closes.map(contractOf)).toEqual([shortPut]);
    expect(closes[0]?.closeReason).toMatch(
      /^Closed before expiry: Block 1 \(Sell put \+ Buy put\)'s expiry-day close: the sold ZTSTA .* put.* expires today and is in the money at [\d.]+ from 15:00 ET/,
    );
    // Later passes leave the out-of-the-money bought put alone.
    await fake.tick();
    for (let i = 0; i < 3; i++) {
      clock += 60_000;
      await pass();
    }
    expect((await flattens(s.id)).map(contractOf)).toEqual([shortPut]);
    expect(longPut).toBeDefined();
  });
});
