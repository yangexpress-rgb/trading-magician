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
  listProcessRuns,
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
  addDays,
  causeWords,
  newProcessBlock,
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
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { alpacaBrokerProvider, alpacaProvider } from '../src/alpaca';
import { runBrokerChecks } from '../src/broker-checks';
import type { BrokerRegistry } from '../src/brokers';
import { createOptionsLifecycle } from '../src/options-trading/lifecycle';
import { demoProvider, type ProviderRegistry } from '../src/providers';
import { runRuntimePass, type RuntimeWorkerOptions } from '../src/runtime';
import { valueAccount } from '../src/valuations';

/**
 * Options processes on paper (process brief v0.1 §7 PF2 to PF7, ADR 0127 P2;
 * N420 to N423), through the worker against the fake Alpaca with
 * OPTIONS_TRADING_ENABLED on for this file only. PF1 is the Wheel suite
 * (`wheel-runtime.test.ts`), the preset, unchanged. Each unit walks the blocks
 * on its own track; what its position ends in (expired, assigned, closed
 * early) moves it where its block says, End stops the run once every unit
 * has reached it, and a Buy block's contract takes the standard expiry close.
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
  workerId: 'worker-process',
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
  const claimed = await claimRuntimes(t.worker.db, 'worker-process', {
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
    .values({ name: 'Process', email: 'options-process@example.test' })
    .returning({ id: schema.users.id });
  userId = row!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Process' });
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

// Every test starts its own Wheel on ZTSTA on the one paper account, and a
// Wheel must be the only run trading its stock there: a test that fails before
// its own stop would block every later test's start (CI run 48593040087).
afterEach(async () => {
  const running = await as((tx) =>
    tx
      .select({ id: schema.strategies.id })
      .from(schema.strategies)
      .where(eq(schema.strategies.status, 'actively_executing')),
  );
  for (const r of running) await stop(r.id);
});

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

// ---------------------------------------------------------------------------
// Options processes (process brief v0.1 §7, ADR 0127 P2): PF1 is the suite
// above, the preset unchanged; PF2 to PF7 below.
// ---------------------------------------------------------------------------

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
    tracks: { unit: number; blockId: string; ended?: boolean; open?: unknown; waiting?: boolean }[];
    endedReason?: string;
  };
  wheel?: { last?: { calls: number; puts: number; buys?: number; why: string[] } };
}
const stateOf = async (strategyId: string) => (await runOf(strategyId)).state as ProcessStateView;

/** Sells the first put of a run and fills it. */
/** New York is on standard time from 2026-11-01: 15:31Z is 10:31 there. */
async function sellAndFill() {
  await pass();
  await fake.tick();
  clock += 5_000;
  await pass();
}

describe('options processes on paper', LIFECYCLE, () => {
  it('PF2: the preset with a call-away going to End stops the run itself, holding nothing (C2)', async () => {
    clock = Date.parse('2026-11-10T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    listAndQuote(addDays(nyDate(now()), 10), atm, fair(atm), { fillAtMid: true });
    const def = processOf(
      wheelOn(
        price,
        { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } },
        { expiryRule: { targetDte: 10, minDte: 1 } },
      ),
      { [WHEEL_CALL_LEG_ID]: (b) => ({ ...b, on: { ...b.on, assigned: { kind: 'end' } } }) },
    );
    const s = await start('Process ZTSTA end', def, capitalFor(price));
    await sellAndFill();
    const putContract = contractOf((await entries(s.id))[0]!);
    // Assigned, confirmed, and a call sold on the shares.
    clock = Date.parse('2026-11-11T12:00:00Z');
    await fake.assignOption(putContract, 'ZTSTA');
    await pass();
    const run = await runOf(s.id);
    expect((await stateOf(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_CALL_LEG_ID },
    ]);
    clock = Date.parse('2026-11-12T15:31:00Z');
    const atm2 = Math.round((await ztstaPrice()).toNumber());
    listAndQuote(addDays(nyDate(now()), 10), atm2, fair(atm2), { fillAtMid: true });
    listAndQuote(addDays(nyDate(now()), 10), strikeOf(putContract).toNumber(), fair(atm2), {
      fillAtMid: true,
    });
    await sellAndFill();
    const sold = await entries(s.id);
    expect(sold.map((r) => r.state)).toEqual(['filled', 'filled']);
    // The call is assigned: the unit goes to End and the run stops, shares gone.
    clock = Date.parse('2026-11-16T12:00:00Z');
    await fake.assignOption(contractOf(sold[1]!), 'ZTSTA');
    await pass();
    expect(await runStatus(run.id)).toBe('stopped');
    const st = await stateOf(s.id);
    expect(st.process?.tracks).toMatchObject([{ unit: 1, ended: true }]);
    expect(st.process?.endedReason).toBe('The process ended at Block 2, holding nothing');
    expect((await transitions(run.id)).map((r) => [r.kind, r.from, r.to, r.outcome])).toEqual([
      ['process', WHEEL_PUT_LEG_ID, WHEEL_CALL_LEG_ID, 'assigned'],
      ['process', WHEEL_CALL_LEG_ID, 'end', 'assigned'],
    ]);
    // Told: the move to Block 2, and the stop with its reason.
    const told = await as((tx) =>
      tx
        .select({
          kind: schema.notifications.kind,
          title: schema.notifications.title,
          body: schema.notifications.body,
        })
        .from(schema.notifications)
        .where(eq(schema.notifications.userId, userId)),
    );
    const moved = told.filter((n) => n.kind === 'process_moved');
    expect(moved.map((n) => n.title.replace(/^S\d+-\w+ /, ''))).toEqual([
      'Process ZTSTA end: moved to Block 2 (Sell call)',
    ]);
    expect(
      told.find((n) => n.kind === 'strategy_stopped' && n.body.startsWith('The process'))?.body,
    ).toContain('The process ended at Block 2, holding nothing');
    // Nothing more is sold, however many passes run.
    clock = Date.parse('2026-11-17T15:45:00Z');
    await pass();
    expect(await entries(s.id)).toHaveLength(2);
  });

  it('PF3: a Buy Put block: Expired repeats it, a profit target of 100% closes it early and ends the run (N421)', async () => {
    clock = Date.parse('2026-11-17T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 3);
    listAndQuote(expiry, atm, fair(atm), { fillAtMid: true });
    const base = removeProcessBlock(
      wheelOn(price, {
        strikeRule: { type: 'delta', delta: 0.3 },
        expiryRule: { targetDte: 3, minDte: 1 },
      }),
      WHEEL_CALL_LEG_ID,
    );
    const def = processOf(
      {
        ...base,
        entry: {
          ...base.entry,
          orders: base.entry.orders.map((o) => ({
            ...o,
            side: 'buy' as const,
            legLabel: 'Buy put',
          })),
        },
      },
      {
        [WHEEL_PUT_LEG_ID]: (b) => ({
          id: b.id,
          on: { expired: { kind: 'repeat' }, closedEarly: { kind: 'end' } },
          exits: [{ kind: 'optionTarget', id: 'pf3-target', pct: '100' }],
        }),
      },
    );
    const s = await start('Process ZTSTA long put', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    let bought = await entries(s.id);
    expect(bought).toHaveLength(1);
    expect(bought[0]?.state).toBe('filled');
    const first = contractOf(bought[0]!);
    expect(first).toMatch(/P\d{8}$/);
    expect(strikeOf(first).lt(atm)).toBe(true);

    // Expiry day from 15:00 New York: the standard close sells it (O1), which counts as Expired.
    clock = Date.parse(`${expiry}T20:05:00Z`);
    quoteAll(expiry, atm, fair(atm), { fillAtMid: true });
    await pass();
    const close = (await intents(s.id)).find((r) => r.phase === 'flatten');
    expect(close?.closeReason).toMatch(/^Closed before expiry/);
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'expired'],
    ]);
    expect(await runStatus(run.id)).toBe('running');

    // Repeat: the next decision buys again.
    clock = Date.parse(`${addDays(expiry, 3)}T15:31:00Z`);
    const atm2 = Math.round((await ztstaPrice()).toNumber());
    const expiry2 = addDays(nyDate(now()), 2);
    listAndQuote(expiry2, atm2, fair(atm2), { fillAtMid: true });
    await sellAndFill();
    bought = await entries(s.id);
    expect(bought.map((r) => r.state)).toEqual(['filled', 'filled']);
    // The put triples: the block's profit target closes it early, and Closed early is End.
    quoteAll(expiry2, atm2, (r, k) => fair(atm2)(r, k) * 3, { fillAtMid: true });
    clock += 60_000;
    await pass();
    const exit = (await intents(s.id)).filter((r) => r.phase === 'flatten').at(-1);
    expect(exit?.closeReason).toMatch(
      /^Closed early: Block 1 \(Buy put\)'s profit target of 100.00%/,
    );
    await fake.tick();
    clock += 5_000;
    await pass();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'expired'],
      [WHEEL_PUT_LEG_ID, 'end', 'closed_early'],
    ]);
    expect(await runStatus(run.id)).toBe('stopped');
    expect((await stateOf(s.id)).process?.endedReason).toBe(
      'The process ended at Block 1, holding nothing',
    );
    // Long records of the block: one sold early at a gain, one expired.
    const sales = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!;
    expect(sales.sales.map((x) => [x.side, x.blockId, x.status])).toEqual([
      ['long', WHEEL_PUT_LEG_ID, 'sold'],
      ['long', WHEEL_PUT_LEG_ID, 'expired'],
    ]);
    expect(new Decimal(sales.attribution.longLegs).eq(sales.attribution.total)).toBe(true);
    // §3.2: each sold-early long keeps the order that closed it.
    const closers = await as((tx) =>
      tx
        .select({ closeIntentId: schema.wheelSales.closeIntentId, unit: schema.wheelSales.unit })
        .from(schema.wheelSales)
        .where(eq(schema.wheelSales.runtimeId, run.id)),
    );
    expect(closers.every((r) => r.closeIntentId !== null && r.unit === 1)).toBe(true);
    expect(sales.sales[0]?.closeReason).not.toBeNull();
  });

  it('PF4: three blocks: a unit walks Block 1 → 2 → 3 → 2', async () => {
    clock = Date.parse('2026-12-01T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    listAndQuote(addDays(nyDate(now()), 10), atm, fair(atm), { fillAtMid: true });
    const callSpec: Partial<OptionLeg> = {
      strikeRule: { type: 'moneynessPct', pct: 8 },
      expiryRule: { targetDte: 1, minDte: 1 },
    };
    const wheel = wheelOn(
      price,
      { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } },
      callSpec,
    );
    const call = wheel.entry.orders.find((o) => o.id === WHEEL_CALL_LEG_ID)!;
    const { block: third, leg } = newProcessBlock(
      wheel,
      structuredClone(call.option!),
      () => 'pf4-call',
    );
    const B3 = third.id;
    const def = processOf(
      {
        ...wheel,
        entry: {
          ...wheel.entry,
          orders: [...wheel.entry.orders, { ...leg, legLabel: 'Sell call again' }],
        },
        process: { ...wheel.process!, blocks: [...wheel.process!.blocks, third] },
      },
      {
        [WHEEL_CALL_LEG_ID]: (b) => ({
          ...b,
          costFloor: false,
          on: { ...b.on, expired: { kind: 'block', blockId: B3 } },
        }),
        [B3]: (b) => ({
          ...b,
          name: 'Second call',
          on: {
            expired: { kind: 'block', blockId: WHEEL_CALL_LEG_ID },
            assigned: { kind: 'block', blockId: WHEEL_PUT_LEG_ID },
            closedEarly: { kind: 'repeat' },
          },
        }),
      },
    );
    const s = await start('Process ZTSTA three', def, capitalFor(price));
    const run = await runOf(s.id);
    const at = async () => (await stateOf(s.id)).process?.tracks[0]?.blockId;
    await sellAndFill();
    const put = contractOf((await entries(s.id))[0]!);

    // 1 → 2: the put is assigned.
    clock = Date.parse('2026-12-02T12:00:00Z');
    await fake.assignOption(put, 'ZTSTA');
    await pass();
    expect(await at()).toBe(WHEEL_CALL_LEG_ID);

    /** Sells the block's call on a one-day expiry and lets it expire out of the money. */
    const callExpires = async (day: string) => {
      clock = Date.parse(`${day}T15:31:00Z`);
      const a = Math.round((await ztstaPrice()).toNumber());
      const expiry = addDays(day, 1);
      listAndQuote(expiry, a, fair(a), { fillAtMid: true });
      listAndQuote(expiry, Math.round(a * 1.08), fair(a), { fillAtMid: true });
      const before = (await entries(s.id)).length;
      await sellAndFill();
      const sold = await entries(s.id);
      expect(sold).toHaveLength(before + 1);
      const contract = contractOf(sold.at(-1)!);
      expect(contract).toMatch(/C\d{8}$/);
      // The expiry day's late price marks it out of the money; the broker then drops it.
      clock = Date.parse(`${expiry}T20:35:00Z`);
      await pass();
      clock += 10 * 60_000;
      await pass();
      clock = Date.parse(`${expiry}T21:30:00Z`);
      await fake.expireOption(contract);
      return expiry;
    };

    // 2 → 3: Block 2's call expires (it sells once the assignment is confirmed).
    const e1 = await callExpires('2026-12-03');
    clock = Date.parse(`${addDays(e1, 3)}T15:31:00Z`);
    const a2 = Math.round((await ztstaPrice()).toNumber());
    listAndQuote(addDays(nyDate(now()), 1), Math.round(a2 * 1.08), fair(a2), { fillAtMid: true });
    await pass();
    expect(await at()).toBe(B3);
    // 3 → 2: Block 3 sold its call in the same pass; it expires too.
    await fake.tick();
    clock += 5_000;
    await pass();
    const third3 = (await entries(s.id)).at(-1)!;
    expect(third3.state).toBe('filled');
    const e2 = addDays(nyDate(now()), 1);
    clock = Date.parse(`${e2}T20:35:00Z`);
    await pass();
    clock += 10 * 60_000;
    await pass();
    clock = Date.parse(`${e2}T21:30:00Z`);
    await fake.expireOption(contractOf(third3));
    clock = Date.parse(`${addDays(e2, 1)}T15:31:00Z`);
    const a3 = Math.round((await ztstaPrice()).toNumber());
    listAndQuote(addDays(nyDate(now()), 1), Math.round(a3 * 1.08), fair(a3), { fillAtMid: true });
    await pass();
    expect(await at()).toBe(WHEEL_CALL_LEG_ID);
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, WHEEL_CALL_LEG_ID, 'assigned'],
      [WHEEL_CALL_LEG_ID, B3, 'expired'],
      [B3, WHEEL_CALL_LEG_ID, 'expired'],
    ]);
    // The run view reads the unit's place, its cause and the moves in words (P3, N429).
    const view = (await as((tx) => listProcessRuns(tx, [run.id]))).get(run.id)!;
    expect(view.tracks[0]).toMatchObject({
      unit: 1,
      blockId: WHEEL_CALL_LEG_ID,
      cause: { outcome: 'expired', fromBlockId: B3 },
    });
    expect(causeWords(def, view.tracks[0]!.cause!)).toBe(
      'the call expired worthless at Block 3 (Second call)',
    );
    expect(view.moves.map((m) => [m.unit, m.toBlockId, m.words])).toEqual([
      [
        1,
        WHEEL_CALL_LEG_ID,
        'The put is assigned at Block 1 (Sell put), so the run moves to Block 2 (Sell call).',
      ],
      [
        1,
        B3,
        'The call expires worthless at Block 2 (Sell call), so the run moves to Block 3 (Second call).',
      ],
      [
        1,
        WHEEL_CALL_LEG_ID,
        'The call expires worthless at Block 3 (Second call), so the run moves to Block 2 (Sell call).',
      ],
    ]);
    expect(view.endedReason).toBeNull();
    // Block 2 sells its call again; each sale records its block (migration 0126).
    expect(await entries(s.id)).toHaveLength(4);
    await fake.tick();
    clock += 5_000;
    await pass();
    const sales = (await as((tx) => listWheelSales(tx, [run.id]))).get(run.id)!.sales;
    expect(sales.map((x) => [x.blockId, x.status])).toEqual([
      [WHEEL_CALL_LEG_ID, 'open'],
      [B3, 'expired'],
      [WHEEL_CALL_LEG_ID, 'expired'],
      [WHEEL_PUT_LEG_ID, 'assigned'],
    ]);
    // Stopped and closed, so nothing stays on the account for the tests after.
    await stop(s.id);
    await as((tx) => closePositions(tx, userId, { runtimeId: run.id }));
    for (let i = 0; i < 4; i++) {
      clock += 5_000;
      await pass();
      await fake.tick();
    }
  });

  it('PF5: a Sell Call block on an empty book waits, and says why every day (C4)', async () => {
    clock = Date.parse('2026-12-08T15:31:00Z');
    const price = await ztstaPrice();
    const def = processOf(removeProcessBlock(wheelOn(price, {}), WHEEL_PUT_LEG_ID), {
      [WHEEL_CALL_LEG_ID]: (b) => ({
        ...b,
        on: {
          expired: { kind: 'repeat' },
          assigned: { kind: 'repeat' },
          closedEarly: { kind: 'repeat' },
        },
      }),
    });
    const s = await start('Process ZTSTA call first', def, capitalFor(price));
    for (const day of ['2026-12-08', '2026-12-09']) {
      clock = Date.parse(`${day}T15:31:00Z`);
      await pass();
      const last = (await stateOf(s.id)).wheel?.last;
      expect(last).toMatchObject({ calls: 0, puts: 0 });
      expect(last?.why).toContain('Block 1 (Sell call) waits: no shares are held to cover a call');
    }
    expect(await entries(s.id)).toEqual([]);
    await stop(s.id);
  });

  it('PF6, PF7: U = 2, one put assigned and one expired: each unit moves on its own (F4); a restart starts at Block 1', async () => {
    clock = Date.parse('2026-12-15T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 3);
    listAndQuote(expiry, Math.round(atm * 0.92), fair(atm), { fillAtMid: true });
    // Limits for two units.
    const def = wheelOn(
      price.times(2),
      { strikeRule: { type: 'moneynessPct', pct: 8 }, expiryRule: { targetDte: 3, minDte: 1 } },
      { expiryRule: { targetDte: 10, minDte: 1 } },
    );
    def.process = { ...def.process!, units: 2 };
    const capital = capitalFor(price, 2.3);
    const s = await start('Process ZTSTA two units', def, capital);
    const run = await runOf(s.id);
    // Both units sell from Block 1: one order for two contracts.
    await sellAndFill();
    const [puts] = await entries(s.id);
    expect(puts).toMatchObject({ quantity: '2', state: 'filled' });
    const put = contractOf(puts!);
    expect((await stateOf(s.id)).process?.tracks).toMatchObject([
      { unit: 1, open: { slot: 0 } },
      { unit: 2, open: { slot: 1 } },
    ]);

    // Expiry morning: one of the two is assigned. Unit 1 moves; unit 2 still holds its put.
    clock = Date.parse(`${expiry}T13:00:00Z`);
    await fake.assignOption(put, 'ZTSTA', { contracts: 1 });
    await pass();
    expect((await stateOf(s.id)).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_CALL_LEG_ID },
      { unit: 2, blockId: WHEEL_PUT_LEG_ID, open: { slot: 1 } },
    ]);
    // The other expires out of the money.
    clock = Date.parse(`${expiry}T20:35:00Z`);
    await pass();
    clock += 10 * 60_000;
    await pass();
    clock = Date.parse(`${expiry}T21:30:00Z`);
    await fake.expireOption(put);

    // F4: the next decision sells 1 call and 1 put.
    clock = Date.parse(`${addDays(expiry, 3)}T15:31:00Z`);
    const atm2 = Math.round((await ztstaPrice()).toNumber());
    const next = addDays(nyDate(now()), 3);
    listAndQuote(next, Math.round(atm2 * 0.92), fair(atm2), { fillAtMid: true });
    listAndQuote(addDays(nyDate(now()), 10), atm2, fair(atm2), { fillAtMid: true });
    listAndQuote(addDays(nyDate(now()), 10), strikeOf(put).toNumber(), fair(atm2), {
      fillAtMid: true,
    });
    await pass();
    const st = await stateOf(s.id);
    expect(st.wheel?.last).toMatchObject({ calls: 1, puts: 1 });
    expect(st.process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_CALL_LEG_ID, open: {} },
      { unit: 2, blockId: WHEEL_PUT_LEG_ID, open: {} },
    ]);
    expect((await transitions(run.id)).map((r) => [r.rowId, r.from, r.to, r.outcome])).toEqual([
      ['unit-1', WHEEL_PUT_LEG_ID, WHEEL_CALL_LEG_ID, 'assigned'],
      ['unit-2', WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'expired'],
    ]);
    const sold = (await entries(s.id)).slice(1);
    expect(sold.map((r) => [contractOf(r).slice(-9, -8), r.quantity])).toEqual([
      ['C', '1'],
      ['P', '1'],
    ]);
    await fake.tick();
    clock += 5_000;
    await pass();

    // PF7: stopped and closed, then started again: a new run, every unit at Block 1, an empty book.
    await stop(s.id);
    await as((tx) => closePositions(tx, userId, { runtimeId: run.id }));
    for (let i = 0; i < 4; i++) {
      clock += 5_000;
      await pass();
      await fake.tick();
    }
    clock = Date.parse(`${addDays(expiry, 4)}T15:31:00Z`);
    const atm3 = Math.round((await ztstaPrice()).toNumber());
    listAndQuote(addDays(nyDate(now()), 3), Math.round(atm3 * 0.92), fair(atm3), {
      fillAtMid: true,
    });
    await as(async (tx) => {
      const [row] = await tx
        .select({ rowVersion: schema.strategies.rowVersion })
        .from(schema.strategies)
        .where(eq(schema.strategies.id, s.id));
      const { validation } = await validateStoredStrategy(tx, s.id);
      await startStrategy(tx, userId, s.id, {
        rowVersion: row!.rowVersion,
        confirmed: true,
        acknowledgedWarnings: validation.warnings.map((w) => w.code),
        startingCapital: capital,
      });
    });
    const runs = await as((tx) =>
      tx
        .select({ id: schema.strategyRuntimes.id, status: schema.strategyRuntimes.status })
        .from(schema.strategyRuntimes)
        .where(eq(schema.strategyRuntimes.strategyId, s.id)),
    );
    const fresh = runs.find((r) => r.id !== run.id && r.status === 'running')!;
    expect(fresh).toBeDefined();
    await pass();
    const [rt] = await as((tx) =>
      tx
        .select({ state: schema.strategyRuntimes.state })
        .from(schema.strategyRuntimes)
        .where(eq(schema.strategyRuntimes.id, fresh.id)),
    );
    expect((rt!.state as ProcessStateView).process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, open: { slot: 0 } },
      { unit: 2, blockId: WHEEL_PUT_LEG_ID, open: { slot: 1 } },
    ]);
    const mine = (await entries(s.id)).at(-1)!;
    expect(contractOf(mine)).toMatch(/P\d{8}$/);
    expect(mine.quantity).toBe('2');
    await stop(s.id);
  });
  it('PF8 (N734): a run that waits for its Entry conditions sells nothing until they hold, and says what they read', async () => {
    clock = Date.parse('2027-01-05T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    listAndQuote(addDays(nyDate(now()), 10), atm, fair(atm), { fillAtMid: true });
    const base = processOf(
      wheelOn(price, { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } }),
      {
        [WHEEL_PUT_LEG_ID]: (b) => ({
          ...b,
          on: { ...b.on, expired: { kind: 'awaitEntry' }, closedEarly: { kind: 'awaitEntry' } },
        }),
      },
    );
    const withThreshold = (value: string): StrategyDefinition => ({
      ...base,
      entry: {
        ...base.entry,
        trigger: { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 },
        condition: {
          ...base.entry.condition,
          children: [
            {
              kind: 'comparison',
              id: 'pf8-c',
              left: {
                kind: 'market',
                id: 'pf8-m',
                instrumentId: ztsta,
                field: 'close',
                interval: '1d',
                adjustment: 'split_and_dividend',
                session: 'regular',
                offset: 0,
              },
              operator: 'gte',
              right: { kind: 'constant', id: 'pf8-k', value },
            },
          ],
        },
      },
    });
    // Never true: the run waits at Block 1 and says what the check read.
    const s = await start('Process ZTSTA waits', withThreshold('1000000'), capitalFor(price));
    await pass();
    const st = await stateOf(s.id);
    expect(st.process?.tracks).toMatchObject([
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, waiting: true },
    ]);
    const why = st.wheel?.last?.why ?? [];
    expect(why.find((w) => w.startsWith('Entry check: ZTSTA close'))).toMatch(
      /^Entry check: ZTSTA close ≥ 1000000: \d+(\.\d+)? vs 1000000, false$/,
    );
    expect(why).toContain('Entry conditions not met, so the run keeps waiting');
    expect(st.wheel?.last).toMatchObject({ puts: 0 });
    expect(await entries(s.id)).toEqual([]);
    await stop(s.id);
    // Always true: the run starts Block 1 at its first decision.
    clock = Date.parse('2027-01-06T15:31:00Z');
    listAndQuote(addDays(nyDate(now()), 10), atm, fair(atm), { fillAtMid: true });
    const s2 = await start('Process ZTSTA starts', withThreshold('0'), capitalFor(price));
    await sellAndFill();
    const st2 = await stateOf(s2.id);
    expect(st2.wheel?.last?.why).toContain(
      'Entry conditions qualified, so the run starts Block 1 (Sell put)',
    );
    expect((await entries(s2.id)).map((r) => r.state)).toEqual(['filled']);
    await stop(s2.id);
  });
  it('PF9 (N734): after an expiry the run waits, checks its Entry conditions at the next decision, and starts Block 1 again', async () => {
    // Between PF8 and the N648 tests: the clock only moves forward in this file.
    clock = Date.parse('2027-01-07T15:31:00Z');
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 1);
    listAndQuote(expiry, Math.round(atm * 0.92), fair(atm), { fillAtMid: true });
    const base = processOf(
      wheelOn(price, {
        strikeRule: { type: 'moneynessPct', pct: 8 },
        expiryRule: { targetDte: 1, minDte: 1 },
      }),
      {
        [WHEEL_PUT_LEG_ID]: (b) => ({
          ...b,
          on: { ...b.on, expired: { kind: 'awaitEntry' }, closedEarly: { kind: 'awaitEntry' } },
        }),
      },
    );
    const def: StrategyDefinition = {
      ...base,
      entry: {
        ...base.entry,
        trigger: { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 },
        condition: {
          ...base.entry.condition,
          children: [
            {
              kind: 'comparison',
              id: 'pf9-c',
              left: {
                kind: 'market',
                id: 'pf9-m',
                instrumentId: ztsta,
                field: 'close',
                interval: '1d',
                adjustment: 'split_and_dividend',
                session: 'regular',
                offset: 0,
              },
              operator: 'gte',
              right: { kind: 'constant', id: 'pf9-k', value: '0' },
            },
          ],
        },
      },
    };
    const s = await start('Process ZTSTA waits after expiry', def, capitalFor(price));
    const run = await runOf(s.id);
    await sellAndFill();
    const [put] = await entries(s.id);
    expect(put?.state).toBe('filled');

    // The put expires out of the money.
    clock = Date.parse(`${expiry}T20:35:00Z`);
    await pass();
    clock += 10 * 60_000;
    await pass();
    clock = Date.parse(`${expiry}T21:30:00Z`);
    await fake.expireOption(contractOf(put!));

    // The next decision records Expired -> wait, checks the Entry conditions, which hold,
    // and Block 1 sells again.
    clock = Date.parse(`${addDays(expiry, 3)}T15:31:00Z`);
    const atm2 = Math.round((await ztstaPrice()).toNumber());
    listAndQuote(addDays(nyDate(now()), 1), Math.round(atm2 * 0.92), fair(atm2), {
      fillAtMid: true,
    });
    await sellAndFill();
    expect((await transitions(run.id)).map((r) => [r.from, r.to, r.outcome])).toEqual([
      [WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'expired'],
    ]);
    const st = await stateOf(s.id);
    const why = st.wheel?.last?.why ?? [];
    expect(why.find((w) => w.startsWith('Entry check: ZTSTA close'))).toMatch(
      /^Entry check: ZTSTA close ≥ 0: \d+(\.\d+)? vs 0, true$/,
    );
    expect(why).toContain('Entry conditions qualified, so the run starts Block 1 (Sell put)');
    expect(st.process?.tracks?.[0]?.waiting).toBeFalsy();
    expect((await entries(s.id)).map((r) => r.state)).toEqual(['filled', 'filled']);
    expect(await runStatus(run.id)).toBe('running');
    await stop(s.id);
    // Leaves the account flat for the tests after it.
    await as((tx) => closePositions(tx, userId, { runtimeId: run.id }));
  });
});

// ---------------------------------------------------------------------------
// N648 (Yong, 2026-12-07): a single sold option block's entry walks from the
// mid to its floor in 4 steps 90 s apart, as a sold set does (N574). The floor
// is the block's minimum credit, else the bid at placement.
// ---------------------------------------------------------------------------

describe('single sold block entry walks to its floor (N648)', LIFECYCLE, () => {
  /** The order's walk steps, by step, and its app cancel reason. */
  const walkOf = async (intentId: string) => {
    const events = await as((tx) =>
      tx
        .select({ payload: schema.orderEvents.payload })
        .from(schema.orderEvents)
        .where(eq(schema.orderEvents.intentId, intentId)),
    );
    const payloads = events.map((e) => e.payload as Record<string, unknown>);
    return {
      steps: payloads
        .filter((p) => p.kind === 'option_reprice')
        .map((p) => [p.limitPrice, p.step, p.steps] as const)
        .sort((x, y) => Number(x[1]) - Number(y[1])),
      cancel: payloads.find((p) => p.kind === 'cancel_requested')?.reason,
    };
  };
  /** Moves the clock in 5-second passes. */
  const wait = async (ms: number) => {
    for (let done = 0; done < ms; done += 5_000) {
      clock += 5_000;
      await fake.tick();
      await pass();
    }
  };
  const patches = () => fake.requests.filter((r) => r.method === 'PATCH').length;
  /** A Wheel whose Sell Put sells the at-the-money put, quoted `bid`/`ask` and resting. */
  const setUp = async (day: string, bid: string, ask: string, minCredit?: string) => {
    clock = Date.parse(`${day}T15:31:00Z`);
    const price = await ztstaPrice();
    const atm = Math.round(price.toNumber());
    const expiry = addDays(nyDate(now()), 10);
    listAndQuote(expiry, atm, fair(atm));
    const put = occ(expiry, 'P', atm);
    fake.setOptionQuote(put, { bid, ask });
    const def = processOf(
      wheelOn(
        price,
        { strikeRule: { type: 'atm' }, expiryRule: { targetDte: 10, minDte: 1 } },
        { expiryRule: { targetDte: 10, minDte: 1 } },
      ),
      minCredit ? { [WHEEL_PUT_LEG_ID]: (b) => ({ ...b, minCredit }) } : {},
    );
    return { def, price, put };
  };

  it('SW1: XLF Dec 7 quote 0.87 / 1.08, no minimum credit: mid $0.98 steps to the $0.87 bid and fills there', async () => {
    const { def, price, put } = await setUp('2027-01-12', '0.87', '1.08');
    const s = await start('Walk to the bid', def, capitalFor(price));
    const patches0 = patches();
    await pass();
    const [row] = await entries(s.id);
    expect(contractOf(row!)).toBe(put);
    // Sent at the mid. Whether the broker's "new" has been read back by now
    // (acknowledged) depends on timing, not on the walk (CI run 48593040087).
    expect(['submitted', 'acknowledged']).toContain(row!.state);
    expect(row).toMatchObject({ limitPrice: '0.98' });
    expect((row!.optionDetail as { walk?: unknown }).walk).toEqual({
      from: '0.98',
      floor: '0.87',
      basis: 'bid',
      steps: 4,
      stepSec: 90,
      floorSec: 120,
    });
    // Nothing moves before 90 s; the one re-price at 120 s is gone.
    await wait(85_000);
    expect(patches() - patches0).toBe(0);
    await wait(5_000);
    expect(patches() - patches0).toBe(1);
    // Steps 2 to 4 at 180, 270 and 360 s; the floor, the bid, fills.
    await wait(270_000);
    const w = await walkOf(row!.id);
    expect(w.steps).toEqual([
      ['0.95', 1, 4],
      ['0.93', 2, 4],
      ['0.9', 3, 4],
      ['0.87', 4, 4],
    ]);
    // Never under the floor: no step after the fourth, however long it waits.
    await wait(300_000);
    expect(patches() - patches0).toBe(4);
    expect((await entries(s.id))[0]).toMatchObject({ state: 'filled', averagePrice: '0.87' });
    expect(w.cancel).toBeUndefined();
    await stop(s.id);
  });

  it('SW2: a fill at step 2 stops the walk', async () => {
    const { def, price, put } = await setUp('2027-01-13', '0.87', '1.08');
    const s = await start('Walk stops at a fill', def, capitalFor(price));
    const patches0 = patches();
    await pass();
    const [row] = await entries(s.id);
    await wait(90_000);
    // The bid comes up to $0.93: step 2's limit trades.
    fake.setOptionQuote(put, { bid: '0.93', ask: '1.08' });
    await wait(90_000);
    await wait(30_000);
    expect((await entries(s.id))[0]).toMatchObject({ state: 'filled' });
    await wait(360_000);
    expect(patches() - patches0).toBe(2);
    const w = await walkOf(row!.id);
    expect(w.steps.map((x) => x[0])).toEqual(['0.95', '0.93']);
    expect(w.cancel).toBeUndefined();
    await stop(s.id);
  });

  it('SW3: a $90 minimum credit is the floor: never stepped through though the bid is $0.87; canceled at the end of the walk', async () => {
    const { def, price } = await setUp('2027-01-14', '0.87', '1.08', '90');
    const s = await start('Walk to the minimum credit', def, capitalFor(price));
    const patches0 = patches();
    await pass();
    const [row] = await entries(s.id);
    expect((row!.optionDetail as { walk?: unknown }).walk).toMatchObject({
      from: '0.98',
      floor: '0.9',
      basis: 'min_credit',
      minCredit: '90',
    });
    // 4 steps over 6 minutes, then the floor works 2 more minutes, then the cancel.
    await wait(475_000);
    let w = await walkOf(row!.id);
    expect(w.steps.map((x) => x[0])).toEqual(['0.96', '0.94', '0.92', '0.9']);
    expect(w.cancel).toBeUndefined();
    await wait(15_000);
    w = await walkOf(row!.id);
    expect(w.cancel).toBe(
      "Canceled: not filled at its floor, $0.90 (the block's minimum credit of $90.00 a contract), after 4 steps over 8 minutes",
    );
    expect(patches() - patches0).toBe(4);
    await wait(30_000);
    expect((await entries(s.id))[0]).toMatchObject({ state: 'canceled' });
    // The day is over: nothing else is sold today.
    await wait(600_000);
    expect(await entries(s.id)).toHaveLength(1);
    await stop(s.id);
  });

  it('SW4: a mid under the minimum credit is not sold', async () => {
    const { def, price } = await setUp('2027-01-15', '0.87', '1.08', '120');
    const s = await start('Mid under the minimum credit', def, capitalFor(price));
    await pass();
    const [row] = await entries(s.id);
    expect(row).toMatchObject({ state: 'rejected' });
    // N805 (D4): the block's own minimum credit, never counted.
    expect((row!.risk as { code?: string }).code).toBe('option_min_credit');
    await stop(s.id);
  });
});
