import {
  DEFAULT_BACKTEST_INPUTS,
  loadData,
  planVolTargetSeries,
  simulateVolTarget,
  type InstrumentRef,
} from '@tm/backtest';
import {
  claimRuntimes,
  createStrategy,
  eq,
  getBacktest,
  getStrategy,
  provisionWorkspace,
  schema,
  startBacktest,
  startStrategy,
  updateStrategy,
  validateStoredStrategy,
  withTenant,
  type Transaction,
  type VolTargetRunState,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { createVolTargetDefinition, type VolTargetDefinition } from '@tm/domain';
import { createDemoHistoryProvider, createDemoLiveFeed } from '@tm/market-data';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processNextRun } from '../src/backtests';
import { createRuntimeCaches, runRuntimePass, type RuntimeWorkerOptions } from '../src/runtime';

/**
 * A vol-target allocation on paper (N994, ADR 0256): decided at a close, the blend's sells
 * go at the next open and the buys follow from the cash they leave; weekly runs trade only on
 * the week's last close; the back test in the app is the engine's own.
 */

let t: TestDatabase;
let userId: string;
let demoA: string;
let demoB: string;
let account: string;
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
const asUser = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);
let clock = 0;
const caches = createRuntimeCaches(async () => ({ ids: [], warnings: [] }));

const options = (): RuntimeWorkerOptions => ({
  db: t.app.db,
  caches,
  workerId: 'vt-worker',
  history: (now) => createDemoHistoryProvider({ now }),
  quotes: (now) => createDemoLiveFeed({ now }),
  now: () => new Date(clock),
  logger: quiet,
});

async function pass() {
  const claimed = await claimRuntimes(t.app.db, 'vt-worker', { leaseSeconds: 30, limit: 10 });
  for (const c of claimed) await runRuntimePass(options(), c.runtimeId, c.userId);
  return claimed.length;
}

/** A target near twice DEMO-A's volatility, so the blend holds both legs. */
const def = (cadence: 'daily' | 'weekly'): VolTargetDefinition =>
  createVolTargetDefinition(demoA, demoB, { targetVolPct: '50', cadence });

async function start(name: string, d: VolTargetDefinition) {
  return asUser(async (tx) => {
    let s = await createStrategy(tx, userId, { name, definition: d });
    s = await updateStrategy(tx, userId, s.id, {
      rowVersion: s.rowVersion,
      status: 'under_testing',
    });
    const { validation } = await validateStoredStrategy(tx, s.id, account);
    expect(validation.errors).toEqual([]);
    s = await startStrategy(tx, userId, s.id, {
      rowVersion: s.rowVersion,
      confirmed: true,
      acknowledgedWarnings: validation.warnings.map((w) => w.code),
    });
    const [runtime] = await tx
      .select()
      .from(schema.strategyRuntimes)
      .where(eq(schema.strategyRuntimes.strategyId, s.id));
    return { strategy: s, runtimeId: runtime!.id };
  });
}

const runState = async (runtimeId: string) =>
  (
    (
      await asUser((tx) =>
        tx
          .select({ state: schema.strategyRuntimes.state })
          .from(schema.strategyRuntimes)
          .where(eq(schema.strategyRuntimes.id, runtimeId)),
      )
    )[0]!.state as { volTarget?: VolTargetRunState }
  ).volTarget;

const orders = (runtimeId: string) =>
  asUser((tx) =>
    tx
      .select({
        direction: schema.orderIntents.direction,
        instrumentId: schema.orderIntents.instrumentId,
        label: schema.orderIntents.legLabel,
        state: schema.brokerOrders.state,
        createdAt: schema.orderIntents.createdAt,
      })
      .from(schema.orderIntents)
      .innerJoin(schema.brokerOrders, eq(schema.brokerOrders.intentId, schema.orderIntents.id))
      .where(eq(schema.orderIntents.runtimeId, runtimeId))
      .orderBy(schema.orderIntents.createdAt),
  );

const stopAll = () =>
  t.ownerSql`update strategy_runtime set status = 'stopped', stopped_at = now() where status <> 'stopped'`;
const afterClose = (date: string) => Date.parse(`${date}T20:30:00Z`);
const afterOpen = (date: string) => Date.parse(`${date}T13:35:00Z`);

beforeAll(async () => {
  t = await createTestDatabase();
  const [user] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'VolTarget', email: 'voltarget@example.test' })
    .returning({ id: schema.users.id });
  userId = user!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'VolTarget' });
  await t.owner.db.update(schema.entitlements).set({ overrides: { activeStrategies: 100 } });
  const rows = await t.owner.db.select().from(schema.instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  demoB = rows.find((r) => r.symbol === 'DEMO-B')!.id;
  account = (await asUser((tx) => tx.select().from(schema.tradingAccounts)))[0]!.id;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('vol-target allocation on paper (N994)', { timeout: 60_000 }, () => {
  it('saves and reads back as a vol-target allocation', async () => {
    const s = await asUser((tx) =>
      createStrategy(tx, userId, { name: 'Saved', definition: def('weekly') }),
    );
    expect(s.form).toBe('vol_target');
    expect(s.volTarget?.allocation.targetVolPct).toBe('50');
    expect(s.machine).toBeNull();
    const again = await asUser((tx) => getStrategy(tx, s.id));
    expect(again.volTarget).toEqual(s.volTarget);
  });

  it('decides at the close, sells nothing from cash, buys the blend at the next open', async () => {
    clock = afterClose('2026-10-06');
    const { runtimeId } = await start('Daily', def('daily'));
    expect(await pass()).toBe(1);
    const v = await runState(runtimeId);
    expect(v?.lastDecidedOn).toBe('2026-10-06');
    expect(v?.startedOn).toBe('2026-10-06');
    expect(v?.latest?.line).toMatch(/^Target leverage .*× \(21-day vol .*% vs 50% target\)/);
    expect(v?.active?.decidedOn).toBe('2026-10-06');
    // Decided after the close: the buys go out and wait for the open (no collar by default).
    let o = await orders(runtimeId);
    expect(o.length).toBeGreaterThan(0);
    expect(o.every((x) => x.direction === 'buy' && x.state !== 'filled')).toBe(true);
    clock = afterOpen('2026-10-07');
    for (let i = 0; i < 3; i++) {
      await pass();
      clock += 5_000;
    }
    o = await orders(runtimeId);
    expect(o.every((x) => x.state === 'filled')).toBe(true);
    expect(new Set(o.map((x) => x.instrumentId))).toEqual(new Set([demoA, demoB]));
    expect((await runState(runtimeId))?.active).toBeUndefined();

    // The next close decides again; a daily run with no band trades what moved.
    clock = afterClose('2026-10-07');
    await pass();
    const v2 = await runState(runtimeId);
    expect(v2?.lastDecidedOn).toBe('2026-10-07');
    expect(v2?.held?.on).toBe('2026-10-07');
    await stopAll();
  });

  it('a weekly run decides every close but rebalances only on the week’s last', async () => {
    // Tue 2026-10-06 start rebalances to the previous Friday's blend (Oct 2).
    clock = afterClose('2026-10-06');
    const { runtimeId } = await start('Weekly', def('weekly'));
    await pass();
    let v = await runState(runtimeId);
    expect(v?.held?.on).toBe('2026-10-02');
    expect(v?.latest?.on).toBe('2026-10-06');
    clock = afterOpen('2026-10-07');
    for (let i = 0; i < 3; i++) {
      await pass();
      clock += 5_000;
    }
    const filled = (await orders(runtimeId)).length;
    for (const d of ['2026-10-07', '2026-10-08']) {
      clock = afterClose(d);
      await pass();
    }
    expect(await orders(runtimeId)).toHaveLength(filled);
    v = await runState(runtimeId);
    expect(v?.latest?.on).toBe('2026-10-08');
    expect(v?.held?.on).toBe('2026-10-02');
    await stopAll();
  });

  it('back tests in the app with the vol-target engine', async () => {
    const s = await asUser((tx) =>
      createStrategy(tx, userId, { name: 'VT back test', definition: def('weekly') }),
    );
    const inputs = { ...DEFAULT_BACKTEST_INPUTS, from: '2025-01-02', to: '2026-09-30' };
    const run = await asUser((tx) => startBacktest(tx, userId, s.id, inputs));
    const provider = createDemoHistoryProvider({ now: () => new Date('2026-10-02T21:00:00Z') });
    expect(
      await processNextRun({ db: t.app.db, provider, workerId: 'bt', logger: quiet as never }),
    ).toBe('completed');
    const done = await asUser((tx) => getBacktest(tx, run.id));
    expect(done.status).toBe('completed');
    expect(done.engineVersion).toBe('voltarget@1');
    const report = done.result?.volTarget;
    expect(report?.rebalances[0]?.kind).toBe('start');
    const d = def('weekly');
    const refs = new Map<string, InstrumentRef>([
      [demoA, { symbol: 'DEMO-A', assetClass: 'etf', lotSize: '1' }],
      [demoB, { symbol: 'DEMO-B', assetClass: 'etf', lotSize: '1' }],
    ]);
    const data = await loadData(provider, planVolTargetSeries(d, done.inputs), refs);
    const direct = simulateVolTarget({
      definition: d,
      instruments: refs,
      inputs: done.inputs,
      data,
    });
    expect(report?.rebalances.map((x) => [x.on, x.leverage])).toEqual(
      direct.volTarget?.rebalances.map((x) => [x.on, x.leverage]),
    );
  });
});
