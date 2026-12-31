import {
  addSeedUnderlyings,
  adminAuditEvents,
  setPlatformAdmin,
  and,
  claimRuntimes,
  createFeed,
  saveOptionSignal,
  setAccountFeeds,
  createStrategy,
  ensureSeedRules,
  eq,
  getExecutionStatus,
  getStrategy,
  openIncident,
  isNull,
  listCycleTrades,
  listStrategies,
  listNotifications,
  listPositions,
  resumeRuntime,
  pauseRuntimeByUser,
  unpauseRuntimeByUser,
  provisionWorkspace,
  schema,
  setKillSwitch,
  startStrategy,
  stopStrategy,
  updateStrategy,
  validateStoredStrategy,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import {
  BrokerUnavailableError,
  createDefinition,
  OPTION_SIGNAL_FIELDS,
  type OptionSignalValues,
  type PlannedOrder,
  type Quote,
  type QuoteRequest,
  type SeriesResolver,
  type StrategyDefinition,
  type RunSurfaceDetail,
} from '@tm/domain';
import { AlpacaRateLimitError } from '@tm/alpaca';
import { AUTO_RESUME, REJECT_RETRIES } from '../src/auto-resume';
import { createDemoHistoryProvider, createDemoLiveFeed } from '@tm/market-data';

import Decimal from 'decimal.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  closeSinceFill,
  createRuntimeCaches,
  FEED_CLEAR_MS,
  runRuntimePass,
  SAFETY,
  type RuntimeCaches,
  type RuntimeWorkerOptions,
} from '../src/runtime';

let t: TestDatabase;
let userId: string;
let demoA: string;
let demoB: string;
let account: string;

const asUser = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Tuesday 2026-10-06, one minute after the 10:30 New York bar closed. */
const T0 = Date.parse('2026-10-06T14:31:00Z');
let clock = T0;
/** Test hooks: stale prices and a broker that stops answering. */
let quoteDelayMs = 0;
/** Test hooks (N328): only this instrument's prices are delayed; every quote ask fails with this. */
let delayOnly: string | undefined;
let quoteError: Error | undefined;
/** Test hook (N328): how many quote asks reached the feed. */
let feedAsks = 0;
let cancelNextSubmit = false;
let brokerDown = false;
let brokerThrottled = false;
/** Test hook: DEMO-A daily closes replaced by the date the bar ended, for the N225 stop checks. */
const dailyCloses = new Map<string, string>();
/** Bars kept between passes, as the worker keeps them (ADR 0087); fresh for each test. */
let caches: RuntimeCaches = createRuntimeCaches();
/**
 * Test hook: replaces every quote the feed answers (N325). `n` counts the feed's
 * answers for that instrument in the current pass, from 1; while it is set, the
 * feed answers one instrument per request so every answer passes through it.
 */
let quoteHook: ((q: Quote, n: number) => Quote) | undefined;
let quoteCalls = new Map<string, number>();
/** Test hook: the members a built-in group resolves to. */
const groupMembers: string[] = [];
beforeEach(() => {
  caches = createRuntimeCaches(async () => ({ ids: groupMembers, warnings: [] }));
});
const options = (workerId: string): RuntimeWorkerOptions => ({
  db: t.app.db,
  caches,
  workerId,
  history: (now) => {
    const demo = createDemoHistoryProvider({ now });
    return {
      ...demo,
      getBars: async (req) => {
        const series = await demo.getBars(req);
        if (req.interval !== '1d' || req.instrumentId !== demoA || dailyCloses.size === 0)
          return series;
        return {
          ...series,
          bars: series.bars.map((b) => {
            const close = dailyCloses.get(b.end.slice(0, 10));
            return close === undefined ? b : { ...b, close: new Decimal(close) };
          }),
        };
      },
    };
  },
  quotes: (now) => {
    const { latestQuotes, ...feed } = createDemoLiveFeed({ now });
    const delay = (q: Quote): Quote =>
      quoteDelayMs > 0 && (!delayOnly || delayOnly === q.instrumentId)
        ? { ...q, at: new Date(Date.parse(q.at) - quoteDelayMs).toISOString() }
        : q;
    return {
      ...feed,
      ...(quoteHook || !latestQuotes
        ? {}
        : {
            latestQuotes: async (refs: readonly QuoteRequest[]) => {
              feedAsks++;
              if (quoteError) throw quoteError;
              const all = await latestQuotes(refs);
              return new Map([...all].map(([id, q]) => [id, delay(q)]));
            },
          }),
      latestQuote: async (ref) => {
        feedAsks++;
        if (quoteError) throw quoteError;
        let q = await feed.latestQuote(ref);
        if (q && quoteHook) {
          const n = (quoteCalls.get(ref.instrumentId) ?? 0) + 1;
          quoteCalls.set(ref.instrumentId, n);
          q = quoteHook(q, n);
        }
        return q ? delay(q) : q;
      },
    };
  },
  now: () => new Date(clock),
  logger: quiet,
  wrapBroker: (broker) => ({
    ...broker,
    id: broker.id,
    capabilities: broker.capabilities,
    submitOrder: async (r) => {
      const ack = await broker.submitOrder(r);
      // N944: as if the close cut the order off: canceled before any fill.
      if (cancelNextSubmit) {
        cancelNextSubmit = false;
        await broker.cancelOrder(r.accountId, ack.brokerOrderId);
      }
      return ack;
    },
    cancelOrder: (a, o) => broker.cancelOrder(a, o),
    orderUpdates: (a, o) => broker.orderUpdates(a, o),
    positions: (a) => broker.positions(a),
    updates: (a, c) => {
      if (brokerDown) throw new BrokerUnavailableError('test: broker down');
      if (brokerThrottled) throw new AlpacaRateLimitError(undefined);
      return broker.updates(a, c);
    },
  }),
});

/** Claims and runs one pass over every runtime that needs one, at the current clock. */
async function pass(workerId = 'worker-1', mode: 'paper' | 'live' = 'paper') {
  quoteCalls = new Map();
  const claimed = await claimRuntimes(t.app.db, workerId, { leaseSeconds: 30, limit: 10, mode });
  for (const c of claimed) await runRuntimePass(options(workerId), c.runtimeId, c.userId);
  return claimed.length;
}

const hourly = (instrumentId: string, id: string) => ({
  kind: 'market' as const,
  id,
  instrumentId,
  field: 'close' as const,
  interval: '1h' as const,
  adjustment: 'split_and_dividend' as const,
  session: 'regular' as const,
  offset: 0,
});
const always = (id: string): StrategyDefinition['entry']['condition'] => ({
  kind: 'group',
  id: `${id}-g`,
  op: 'and',
  negate: false,
  children: [
    {
      kind: 'comparison',
      id,
      operator: 'gt',
      left: hourly(demoA, `${id}-px`),
      right: { kind: 'constant', id: `${id}-k`, value: '1' },
    },
  ],
});
const leg = (id: string, partial: Partial<PlannedOrder>): PlannedOrder => ({
  id,
  legLabel: id,
  instrumentId: demoA,
  accountId: account,
  side: 'buy',
  quantity: { type: 'units', value: '10', rounding: 'down' },
  orderType: 'market',
  timeInForce: 'day',
  timing: { mode: 'immediate' },
  ...partial,
});

/** A condition that is never true: DEMO-A below 1. */
const never = (): StrategyDefinition['exit']['condition'] => ({
  kind: 'group',
  id: 'never-g',
  op: 'and',
  negate: false,
  children: [
    {
      kind: 'comparison',
      id: 'never',
      operator: 'lt',
      left: hourly(demoA, 'never-px'),
      right: { kind: 'constant', id: 'never-k', value: '1' },
    },
  ],
});

/** Long DEMO-A and short DEMO-B while the rules hold; both conditions are always true. */
function pairDefinition(): StrategyDefinition {
  const def = createDefinition();
  def.entry.condition = always('in');
  def.entry.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  def.exit.condition = always('out');
  def.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  def.entry.orders = [
    leg('long', { legLabel: 'Long A' }),
    leg('short', { legLabel: 'Short B', instrumentId: demoB, side: 'sell_short' }),
  ];
  def.exit.orders = [
    leg('sell', { legLabel: 'Sell A', side: 'close' }),
    leg('cover', { legLabel: 'Cover B', instrumentId: demoB, side: 'close' }),
  ];
  return def;
}

async function startPaper(name: string, def: StrategyDefinition, via?: RunSurfaceDetail) {
  return asUser(async (tx) => {
    let s = await createStrategy(tx, userId, { name, definition: def });
    s = await updateStrategy(tx, userId, s.id, {
      rowVersion: s.rowVersion,
      status: 'under_testing',
    });
    const { validation } = await validateStoredStrategy(tx, s.id);
    expect(validation.errors).toEqual([]);
    s = await startStrategy(tx, userId, s.id, {
      rowVersion: s.rowVersion,
      confirmed: true,
      acknowledgedWarnings: validation.warnings.map((w) => w.code),
      ...(via ? { via } : {}),
    });
    const [runtime] = await tx
      .select()
      .from(schema.strategyRuntimes)
      .where(eq(schema.strategyRuntimes.strategyId, s.id));
    return { strategy: s, runtimeId: runtime!.id };
  });
}

const orders = (runtimeId: string) =>
  asUser((tx) =>
    tx
      .select({
        id: schema.orderIntents.id,
        phase: schema.orderIntents.phase,
        legLabel: schema.orderIntents.legLabel,
        side: schema.orderIntents.side,
        direction: schema.orderIntents.direction,
        quantity: schema.orderIntents.quantity,
        triggerEventId: schema.orderIntents.triggerEventId,
        state: schema.brokerOrders.state,
        filled: schema.brokerOrders.filledQuantity,
        reason: schema.brokerOrders.reason,
        source: schema.orderIntents.source,
        closeReason: schema.orderIntents.closeReason,
      })
      .from(schema.orderIntents)
      .innerJoin(schema.brokerOrders, eq(schema.brokerOrders.intentId, schema.orderIntents.id))
      .where(eq(schema.orderIntents.runtimeId, runtimeId))
      .orderBy(schema.orderIntents.createdAt, schema.orderIntents.legLabel),
  );
const cycles = (runtimeId: string) =>
  asUser((tx) =>
    tx
      .select()
      .from(schema.strategyCycles)
      .where(eq(schema.strategyCycles.runtimeId, runtimeId))
      .orderBy(schema.strategyCycles.seq),
  );

/** Stops every runtime left by a test so the next one starts with an empty queue. */
async function stopAll() {
  await t.ownerSql`update strategy_runtime set status = 'stopped', stopped_at = now(), paused_by = null, paused_at = null where status <> 'stopped'`;
  await t.ownerSql`update broker_order set state = 'canceled', terminal_at = now() where state in ('ready', 'submitted', 'acknowledged', 'partially_filled')`;
  await t.ownerSql`update execution_control set halted_at = null`;
  await t.ownerSql`update execution_incident set resolved_at = now(), resolved_by = 'system' where resolved_at is null`;
  quoteDelayMs = 0;
  delayOnly = undefined;
  quoteError = undefined;
  brokerDown = false;
  dailyCloses.clear();
}

const incidents = () =>
  asUser((tx) =>
    tx.select().from(schema.executionIncidents).where(isNull(schema.executionIncidents.resolvedAt)),
  );
const runtimeStatus = async (runtimeId: string) =>
  (
    await asUser((tx) =>
      tx
        .select({
          status: schema.strategyRuntimes.status,
          reason: schema.strategyRuntimes.pauseReason,
        })
        .from(schema.strategyRuntimes)
        .where(eq(schema.strategyRuntimes.id, runtimeId)),
    )
  )[0];
const notificationKinds = async () =>
  (await asUser((tx) => listNotifications(tx, { limit: 200 }))).notifications.map((n) => n.kind);

beforeAll(async () => {
  t = await createTestDatabase();
  const [user] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'Runner', email: 'runner@example.test' })
    .returning({ id: schema.users.id });
  userId = user!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Runner' });
  // Each test leaves a strategy running; more than the dev plan runs at once.
  await t.owner.db
    .update(schema.entitlements)
    .set({ overrides: { activeStrategies: 100, savedStrategies: 100 } });
  const rows = await t.owner.db.select().from(schema.instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  demoB = rows.find((r) => r.symbol === 'DEMO-B')!.id;
  account = (await asUser((tx) => tx.select().from(schema.tradingAccounts)))[0]!.id;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

// Full Entry-to-Exit cycles over many worker passes: CI runs them in 3–5 s, too
// close to vitest's 5 s default (main 38ede5f timed out at 5046 ms). Same
// treatment as the other lifecycle groups (PR #275).
describe('paper runtime: Entry first, Exit second (§6.9)', { timeout: 30_000 }, () => {
  it('runs a pair strategy from Entry to Exit and closes the cycle', async () => {
    clock = T0;
    const { runtimeId, strategy } = await startPaper('Pair', pairDefinition());
    const strategyId = strategy.id;

    // The Entry trigger fires on the bar that just closed; both legs go to the broker.
    expect(await pass()).toBe(1);
    let o = await orders(runtimeId);
    expect(o.map((x) => [x.phase, x.legLabel, x.direction, x.state])).toEqual([
      ['entry', 'Long A', 'buy', 'submitted'],
      ['entry', 'Short B', 'sell', 'submitted'],
    ]);
    expect(o.every((x) => x.triggerEventId)).toBe(true);
    expect((await cycles(runtimeId))[0]).toMatchObject({ seq: 1, status: 'entry_working' });

    // The broker fills them on its next pass; the position opens.
    clock = T0 + 5_000;
    await pass();
    o = await orders(runtimeId);
    expect(o.map((x) => x.state)).toEqual(['filled', 'filled']);
    expect((await cycles(runtimeId))[0]!.status).toBe('open');

    // Exit waits for the next completed bar, even though its condition is always true.
    clock = T0 + 60_000;
    await pass();
    expect(await orders(runtimeId)).toHaveLength(2);

    // At the next bar the Exit trigger fires and both legs close.
    clock = T0 + 3_600_000;
    await pass();
    o = await orders(runtimeId);
    expect(
      o.filter((x) => x.phase === 'exit').map((x) => [x.legLabel, x.direction, x.quantity]),
    ).toEqual([
      ['Cover B', 'buy', '10'],
      ['Sell A', 'sell', '10'],
    ]);
    clock = T0 + 3_605_000;
    await pass();
    const [cycle] = await cycles(runtimeId);
    expect(cycle!.status).toBe('closed');
    expect(cycle!.realizedPnl).not.toBeNull();
    expect(cycle!.exitTriggerEventId).not.toBeNull();

    // The ledger (§10) gives one trade for the cycle, with each leg's part, and agrees
    // with the runtime's own cash count and with a hand calculation from the fills.
    const filled = await t.ownerSql<
      { leg: string; direction: string; qty: string; price: string }[]
    >`
      select i.leg_label as leg, i.direction, f.quantity as qty, f.price
        from fill f join order_intent i on i.id = f.intent_id where i.runtime_id = ${runtimeId}`;
    const px = (leg: string) => Number(filled.find((f) => f.leg === leg)!.price);
    const longA = (px('Sell A') - px('Long A')) * 10;
    const shortB = (px('Short B') - px('Cover B')) * 10;
    const [trade, ...others] = await asUser((tx) =>
      listCycleTrades(tx, { strategyIds: [strategyId] }),
    );
    expect(others).toEqual([]);
    expect(trade).toMatchObject({ seq: 1, strategyName: 'Pair', versionNo: 1, mode: 'paper' });
    expect(trade!.closedAt).not.toBeNull();
    expect(trade!.legs.map((l) => [l.legLabel, l.symbol, l.side, l.opened, l.closed])).toEqual([
      ['Long A', 'DEMO-A', 'long', '10', '10'],
      ['Short B', 'DEMO-B', 'short', '10', '10'],
    ]);
    expect(Number(trade!.legs[0]!.net)).toBeCloseTo(longA, 2);
    expect(Number(trade!.legs[1]!.net)).toBeCloseTo(shortB, 2);
    expect(trade!.net).toBe(Number(cycle!.realizedPnl).toFixed(2));
    expect(Number(trade!.net)).toBeCloseTo(longA + shortB, 2);

    // Positions at the paper broker are flat again.
    const held =
      await t.ownerSql`select quantity from paper_position where account_id = ${account}`;
    expect(held.every((p) => Number(p.quantity) === 0)).toBe(true);
    await stopAll();
  });

  it('stops a run set to stop after its first cycle once that cycle closes (N772)', async () => {
    clock = T0;
    const { runtimeId, strategy } = await startPaper('One cycle', pairDefinition());
    await t.ownerSql`update strategy_runtime set stop_after_first_cycle = true where id = ${runtimeId}`;
    for (const at of [T0, T0 + 5_000, T0 + 60_000, T0 + 3_600_000]) {
      clock = at;
      await pass();
    }
    expect((await cycles(runtimeId)).map((c) => c.status)).toEqual(['exit_working']);
    // The Exit fills on this pass: the cycle closes and the run stops itself, before a second cycle.
    clock = T0 + 3_605_000;
    await pass();
    expect((await cycles(runtimeId)).map((c) => c.status)).toEqual(['closed']);
    const [rt] = await t.ownerSql<{ status: string }[]>`
      select status from strategy_runtime where id = ${runtimeId}`;
    expect(rt!.status).toBe('stopped');
    const s = await asUser((tx) => getStrategy(tx, strategy.id));
    expect(s.status).toBe('off');
    // Nothing more is claimed or placed.
    clock = T0 + 7_200_000;
    expect(await pass()).toBe(0);
    expect(await cycles(runtimeId)).toHaveLength(1);
    await stopAll();
  });

  it('stops a run at its run-until time without opening a cycle (N772)', async () => {
    clock = T0;
    const { runtimeId } = await startPaper('Ends', pairDefinition());
    await t.ownerSql`update strategy_runtime set run_until = ${new Date(T0 - 1_000)} where id = ${runtimeId}`;
    await pass();
    expect(await orders(runtimeId)).toEqual([]);
    expect(await cycles(runtimeId)).toEqual([]);
    const [rt] = await t.ownerSql<{ status: string }[]>`
      select status from strategy_runtime where id = ${runtimeId}`;
    expect(rt!.status).toBe('stopped');
    await stopAll();
  });

  it('records each evaluation once per new bar as a trigger event', async () => {
    clock = T0 + 86_400_000; // Wednesday
    const def = pairDefinition();
    def.entry.trigger.mode = 'on_transition';
    const { runtimeId } = await startPaper('Events', def);
    await pass();
    clock += 10_000;
    await pass();
    const events = await asUser((tx) =>
      tx.select().from(schema.triggerEvents).where(eq(schema.triggerEvents.runtimeId, runtimeId)),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ phase: 'entry', result: 'true', qualified: false });
    expect(Object.keys(events[0]!.values as object)).toEqual(['in-px']);
    expect(events[0]!.detail).toMatchObject({ v: 1, truth: true, leaves: [{ leftId: 'in-px' }] });
    await stopAll();
  });
});

describe('paper runtime: one strategy on two accounts (N308, A1)', { timeout: 30_000 }, () => {
  it('keeps each run on its own account, and pausing one leaves the other trading', async () => {
    clock = T0 + 2 * 86_400_000;
    const [first] = await asUser((tx) => tx.select().from(schema.tradingAccounts));
    const [second] = await t.owner.db
      .insert(schema.tradingAccounts)
      .values({
        userId,
        brokerConnectionId: first!.brokerConnectionId,
        nickname: 'Second paper',
        externalId: 'second-paper',
        maskedExternalId: '••••0002',
        currency: 'USD',
        capabilities: first!.capabilities,
      })
      .returning();
    const { strategy, runtimeId: runA } = await startPaper('Twice', pairDefinition());
    const again = await asUser(async (tx) => {
      const s = await getStrategy(tx, strategy.id);
      const { validation } = await validateStoredStrategy(tx, s.id, second!.id);
      return startStrategy(tx, userId, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        acknowledgedWarnings: validation.warnings.map((w) => w.code),
        accountId: second!.id,
      });
    });
    const runB = again.runs.find((r) => r.accountId === second!.id)!.runtimeId;
    expect(again.runs).toHaveLength(2);

    // Both runs trade, each only on its own account; the legs still name the first.
    await pass();
    clock += 5_000;
    await pass();
    const accountOf = async (runtimeId: string) =>
      (
        await t.ownerSql<{ account_id: string }[]>`
          select distinct account_id from order_intent where runtime_id = ${runtimeId}`
      ).map((r) => r.account_id);
    expect(await accountOf(runA)).toEqual([account]);
    expect(await accountOf(runB)).toEqual([second!.id]);
    expect((await orders(runB)).map((o) => o.state)).toEqual(['filled', 'filled']);
    const positions = await t.ownerSql<{ account_id: string; quantity: string }[]>`
      select account_id, quantity from paper_position where account_id = ${second!.id}
        and quantity <> 0`;
    expect(positions).toHaveLength(2);

    // Positions read per run, each with its own account: never one blend of the two.
    const held = await asUser((tx) => listPositions(tx));
    expect(held.filter((p) => p.runtimeId === runA).every((p) => p.accountId === account)).toBe(
      true,
    );
    expect(held.filter((p) => p.runtimeId === runB).every((p) => p.accountId === second!.id)).toBe(
      true,
    );

    // Pause A: B carries on to its Exit; A sends nothing more.
    await t.ownerSql`update strategy_runtime set status = 'paused', pause_reason = 'test'
      where id = ${runA}`;
    const beforeA = (await orders(runA)).length;
    clock += 3_600_000;
    await pass();
    clock += 5_000;
    await pass();
    expect(await orders(runA)).toHaveLength(beforeA);
    expect((await orders(runB)).filter((o) => o.phase === 'exit')).toHaveLength(2);
    const status = await asUser((tx) => getExecutionStatus(tx));
    expect(status.runtimes.find((r) => r.id === runA)).toMatchObject({
      status: 'paused',
      accountId: account,
    });
    expect(status.runtimes.find((r) => r.id === runB)).toMatchObject({
      status: 'running',
      accountId: second!.id,
      accountName: 'Second paper',
      accountMode: 'paper',
    });
    await stopAll();
  });
});

describe("paper runtime: the account's own exposure limit (ADR 0107)", () => {
  it('refuses Entry orders that would take the account past its limit, before the broker', async () => {
    clock = T0 + 2 * 86_400_000;
    const [first] = await asUser((tx) => tx.select().from(schema.tradingAccounts));
    const [capped] = await t.owner.db
      .insert(schema.tradingAccounts)
      .values({
        userId,
        brokerConnectionId: first!.brokerConnectionId,
        nickname: 'Capped paper',
        externalId: 'capped-paper',
        maskedExternalId: '••••0003',
        currency: 'USD',
        capabilities: first!.capabilities,
        maxExposure: '1',
      })
      .returning();
    const { strategy } = await startPaper('Capped', pairDefinition());
    // Only the run on the capped account; the first one stops.
    await stopAll();
    const s = await asUser(async (tx) => {
      const current = await getStrategy(tx, strategy.id);
      const { validation } = await validateStoredStrategy(tx, current.id, capped!.id);
      return startStrategy(tx, userId, current.id, {
        rowVersion: current.rowVersion,
        confirmed: true,
        acknowledgedWarnings: validation.warnings.map((w) => w.code),
        accountId: capped!.id,
      });
    });
    const run = s.runs.find((r) => r.accountId === capped!.id)!.runtimeId;
    await pass();
    const placed = await orders(run);
    expect(placed.length).toBeGreaterThan(0);
    expect(placed.every((o) => o.reason === 'Risk check failed: risk_account_exposure')).toBe(true);
    const atBroker = await t.ownerSql`
      select 1 from paper_order where account_id = ${capped!.id}`;
    expect(atBroker).toHaveLength(0);
    await stopAll();
  });
});

describe('paper runtime: a Hard error holds new entries, never exits (N606, ADR 0159)', () => {
  it('makes no new Entry while held, notes it once a day, and still places the Exit', async () => {
    // Tuesday a week on: a session day no other test trades on.
    clock = T0 + 7 * 86_400_000;
    const { runtimeId, strategy } = await startPaper('Held', pairDefinition());
    const strategyId = strategy.id;
    await pass();
    clock += 5_000;
    await pass();
    expect((await orders(runtimeId)).map((o) => o.state)).toEqual(['filled', 'filled']);

    // A rule's Hard error opens on the account.
    const [hold] = await t.owner.db
      .insert(schema.executionIncidents)
      .values({
        userId,
        kind: 'rule_alert',
        accountId: account,
        summary: 'Paper: past the hard-error line.',
        details: { ruleName: 'Books over the account' },
        band: 'hard',
        holdsEntries: true,
      })
      .returning();

    try {
      // The next bar: the Exit goes to the broker as usual.
      clock += 3_600_000;
      await pass();
      const exits = (await orders(runtimeId)).filter((o) => o.phase === 'exit');
      expect(exits).toHaveLength(2);
      expect(exits.every((o) => o.state !== 'failed')).toBe(true);
      clock += 5_000;
      await pass();
      expect((await cycles(runtimeId))[0]!.status).toBe('closed');

      // Entry conditions hold again, but no new Entry is decided while held.
      clock += 3_600_000;
      await pass();
      clock += 3_600_000;
      await pass();
      expect((await orders(runtimeId)).filter((o) => o.phase === 'entry')).toHaveLength(2);
      const held = await t.owner.db
        .select()
        .from(schema.incidentEvents)
        .where(eq(schema.incidentEvents.incidentId, hold!.id));
      expect(held.filter((e) => e.kind === 'entries_held')).toHaveLength(1);
      expect(held.find((e) => e.kind === 'entries_held')!.note).toContain('Held');
    } finally {
      await t.owner.db
        .update(schema.executionIncidents)
        .set({ resolvedAt: new Date(), resolvedBy: 'user' })
        .where(eq(schema.executionIncidents.id, hold!.id));
      await stopAll();
      // Keeps the plan's strategy count where the later tests expect it.
      await t.owner.db
        .update(schema.strategies)
        .set({ deletedAt: new Date() })
        .where(eq(schema.strategies.id, strategyId));
    }
  });
});

describe('live gate: pilot caps on a live-flagged account (ADR 0109, A7)', () => {
  it('refuses an order above the pilot cap with the plain reason, before the broker', async () => {
    clock = T0 + 2 * 86_400_000;
    await stopAll();
    process.env.LIVE_TRADING_ENABLED = 'true';
    try {
      const [first] = await asUser((tx) => tx.select().from(schema.tradingAccounts));
      // A test live account on the simulated broker: nothing can reach a real one here.
      const [connection] = await t.owner.db
        .insert(schema.brokerConnections)
        .values({
          userId,
          name: 'Test live',
          provider: 'demo',
          environment: 'live',
          realMoneyAcknowledgedAt: new Date(),
        })
        .returning();
      const [live] = await t.owner.db
        .insert(schema.tradingAccounts)
        .values({
          userId,
          brokerConnectionId: connection!.id,
          nickname: 'Test live account',
          externalId: 'test-live',
          maskedExternalId: '••••0009',
          currency: 'USD',
          capabilities: first!.capabilities,
          mode: 'live',
          pilotMaxOrder: '1',
          pilotMaxExposure: '2500',
        })
        .returning();
      const [feed] = await t.owner.db
        .insert(schema.dataFeedConnections)
        .values({
          userId,
          name: 'Real-time test feed',
          provider: 'demo',
          assetClasses: ['stock', 'etf'],
          isRealtime: true,
        })
        .returning();
      await asUser((tx) => setAccountFeeds(tx, userId, live!.id, { feedIds: [feed!.id] }));
      const s = await asUser(async (tx) => {
        let created = await createStrategy(tx, userId, {
          name: 'Pilot capped',
          definition: pairDefinition(),
        });
        created = await updateStrategy(tx, userId, created.id, {
          rowVersion: created.rowVersion,
          status: 'under_testing',
        });
        const { validation } = await validateStoredStrategy(tx, created.id, live!.id);
        return startStrategy(tx, userId, created.id, {
          rowVersion: created.rowVersion,
          confirmed: true,
          acknowledgedWarnings: validation.warnings.map((w) => w.code),
          accountId: live!.id,
          mode: 'live',
          liveConfirmed: true,
        });
      });
      const run = s.runs.find((r) => r.accountId === live!.id)!.runtimeId;
      // N958: the worker never leases a live run; only the live service does.
      expect(await pass()).toBe(0);
      expect(await orders(run)).toHaveLength(0);
      await pass('live-1', 'live');
      const placed = await orders(run);
      expect(placed.length).toBeGreaterThan(0);
      expect(placed.every((o) => o.reason === 'Risk check failed: risk_pilot_order')).toBe(true);
      const intents = await t.ownerSql<{ mode: string }[]>`
        select distinct mode from order_intent where runtime_id = ${run}`;
      expect(intents.map((i) => i.mode)).toEqual(['live']);
      const atBroker = await t.ownerSql`select 1 from paper_order where account_id = ${live!.id}`;
      expect(atBroker).toHaveLength(0);
    } finally {
      delete process.env.LIVE_TRADING_ENABLED;
      await stopAll();
    }
  });
  it('N958: a dry run sends to the simulator, with the live switch off', async () => {
    clock = T0 + 2 * 86_400_000;
    await stopAll();
    process.env.LIVE_TRADING_ENABLED = 'true';
    try {
      const [first] = await asUser((tx) => tx.select().from(schema.tradingAccounts));
      // A test live account on the simulated broker: nothing can reach a real one here.
      const [connection] = await t.owner.db
        .insert(schema.brokerConnections)
        .values({
          userId,
          name: 'Test live dry',
          provider: 'demo',
          environment: 'live',
          realMoneyAcknowledgedAt: new Date(),
        })
        .returning();
      const [live] = await t.owner.db
        .insert(schema.tradingAccounts)
        .values({
          userId,
          brokerConnectionId: connection!.id,
          nickname: 'Test live account',
          externalId: 'test-live-dry',
          maskedExternalId: '••••0009',
          currency: 'USD',
          capabilities: first!.capabilities,
          mode: 'live',
          pilotMaxOrder: '1000000',
          pilotMaxExposure: '1000000',
        })
        .returning();
      const [feed] = await t.owner.db
        .insert(schema.dataFeedConnections)
        .values({
          userId,
          name: 'Real-time dry feed',
          provider: 'demo',
          assetClasses: ['stock', 'etf'],
          isRealtime: true,
        })
        .returning();
      await asUser((tx) => setAccountFeeds(tx, userId, live!.id, { feedIds: [feed!.id] }));
      const s = await asUser(async (tx) => {
        let created = await createStrategy(tx, userId, {
          name: 'Dry run',
          definition: pairDefinition(),
        });
        created = await updateStrategy(tx, userId, created.id, {
          rowVersion: created.rowVersion,
          status: 'under_testing',
        });
        const { validation } = await validateStoredStrategy(tx, created.id, live!.id);
        return startStrategy(tx, userId, created.id, {
          rowVersion: created.rowVersion,
          confirmed: true,
          acknowledgedWarnings: validation.warnings.map((w) => w.code),
          accountId: live!.id,
          mode: 'live',
          liveConfirmed: true,
        });
      });
      const run = s.runs.find((r) => r.accountId === live!.id)!.runtimeId;
      // What a start on a TradeStation live account records (ADR 0241); the switch goes off.
      await t.ownerSql`update strategy_runtime set dry_run = true where id = ${run}`;
      delete process.env.LIVE_TRADING_ENABLED;
      expect(await pass()).toBe(0);
      await pass('live-1', 'live');
      const placed = await orders(run);
      expect(placed.length).toBeGreaterThan(0);
      expect(placed.every((o) => !o.reason?.startsWith('Risk check failed'))).toBe(true);
      // The simulator holds the orders: nothing went to a broker.
      const atSimulator =
        await t.ownerSql`select 1 from paper_order where account_id = ${live!.id}`;
      expect(atSimulator.length).toBeGreaterThan(0);
    } finally {
      delete process.env.LIVE_TRADING_ENABLED;
      await stopAll();
    }
  });
});

describe('paper runtime: position values in Exit rules', () => {
  it('measures the gain from the Entry fill and exits on it', async () => {
    clock = T0 + 2 * 86_400_000; // Thursday
    const def = createDefinition();
    def.entry.condition = always('pin');
    def.entry.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
    def.entry.orders = [leg('buy', { legLabel: 'Buy A' })];
    const pos = (id: string, field: 'entry_price' | 'gain_pct') => ({
      kind: 'position' as const,
      id,
      instrumentId: demoA,
      field,
      interval: '1h' as const,
      adjustment: 'split_and_dividend' as const,
      session: 'regular' as const,
    });
    // A take-profit whose target is always met, so the test does not depend on prices.
    def.exit.condition = {
      kind: 'group',
      id: 'tp-g',
      op: 'and',
      negate: false,
      children: [
        {
          kind: 'comparison',
          id: 'tp',
          operator: 'gte',
          left: pos('tp-gain', 'gain_pct'),
          right: { kind: 'constant', id: 'tp-k', value: '-100' },
        },
        {
          kind: 'comparison',
          id: 'tp-held',
          operator: 'gt',
          left: pos('tp-entry', 'entry_price'),
          right: { kind: 'constant', id: 'tp-zero', value: '0' },
        },
      ],
    };
    def.exit.orders = [leg('sell', { legLabel: 'Sell A', side: 'close' })];
    const { runtimeId } = await startPaper('Take profit', def);

    await pass();
    clock += 5_000;
    await pass();
    expect((await cycles(runtimeId))[0]!.status).toBe('open');

    // At the next bar the Exit rules read the cycle's fill and fire.
    clock += 3_600_000;
    await pass();
    const o = await orders(runtimeId);
    expect(o.map((x) => [x.phase, x.direction, x.quantity])).toEqual([
      ['entry', 'buy', '10'],
      ['exit', 'sell', '10'],
    ]);
    const [fill] = await t.ownerSql<{ price: string }[]>`
      select f.price from fill f join order_intent i on i.id = f.intent_id
       where i.runtime_id = ${runtimeId} and i.phase = 'entry'`;
    const [exitEvent] = await asUser((tx) =>
      tx
        .select()
        .from(schema.triggerEvents)
        .where(
          and(
            eq(schema.triggerEvents.runtimeId, runtimeId),
            eq(schema.triggerEvents.phase, 'exit'),
          ),
        ),
    );
    expect(exitEvent).toMatchObject({ result: 'true', qualified: true });
    const values = exitEvent!.values as Record<string, string | null>;
    expect(Number(values['tp-entry'])).toBeCloseTo(Number(fill!.price), 6);
    expect(values['tp-gain']).not.toBeNull();
    // N742: the check keeps each condition's words, reading and the holding's anchors.
    const detail = exitEvent!.detail as {
      truth: boolean;
      leaves: { leftId: string; reading: string | null; met: boolean | null; measure: string }[];
      anchors: { entryPrice: string; entryAt?: string }[];
    };
    expect(detail.truth).toBe(true);
    expect(detail.leaves.find((l) => l.leftId === 'tp-gain')).toMatchObject({
      reading: values['tp-gain'],
    });
    expect(detail.leaves.some((l) => l.met === true)).toBe(true);
    expect(Number(detail.anchors[0]!.entryPrice)).toBeCloseTo(Number(fill!.price), 6);
    expect(detail.anchors[0]!.entryAt).toBeDefined();
    await stopAll();
  });
});

describe('paper runtime: timing (§6.8)', () => {
  it('places an Exit five minutes after the Entry order, from a durable schedule', async () => {
    clock = T0 + 2 * 86_400_000; // Thursday
    const def = pairDefinition();
    def.entry.orders = [def.entry.orders[0]!];
    def.exit.orders = [
      leg('sell', {
        legLabel: 'Sell A later',
        side: 'close',
        timing: {
          mode: 'relative',
          amount: 5,
          unit: 'min',
          reference: { kind: 'phase', event: 'entry_submitted' },
        },
      }),
    ];
    def.execution.timingOnly = true;
    const { runtimeId } = await startPaper('Delayed exit', def);
    const placedAt = clock;
    await pass();
    clock += 5_000;
    await pass(); // filled, open: the Exit leg is now scheduled
    const scheduled = await asUser((tx) =>
      tx
        .select()
        .from(schema.scheduledActions)
        .where(eq(schema.scheduledActions.runtimeId, runtimeId)),
    );
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({ status: 'pending', phase: 'exit', legId: 'sell' });
    expect(scheduled[0]!.dueAt.getTime()).toBe(placedAt + 300_000);
    expect(scheduled[0]!.referenceId).not.toBeNull();

    clock = placedAt + 299_000;
    await pass();
    expect((await orders(runtimeId)).filter((o) => o.phase === 'exit')).toHaveLength(0);

    // A different worker picks the runtime up: nothing is lost or repeated.
    clock = placedAt + 300_000;
    await pass('worker-2');
    const exits = (await orders(runtimeId)).filter((o) => o.phase === 'exit');
    expect(exits.map((o) => o.legLabel)).toEqual(['Sell A later']);
    const [action] = await asUser((tx) =>
      tx
        .select()
        .from(schema.scheduledActions)
        .where(eq(schema.scheduledActions.runtimeId, runtimeId)),
    );
    expect(action!.status).toBe('done');
    await stopAll();
  });
});

describe('paper runtime: orders decided while closed wait for a session price (§7.2, §8.6, N325, N459)', () => {
  const sent = async (runtimeId: string) =>
    (
      await t.ownerSql`select count(*)::int as n from paper_order where request->>'clientOrderId' in (select idempotency_key from order_intent where runtime_id = ${runtimeId})`
    )[0]!.n;
  const oneLeg = (pct: string) => {
    const def = pairDefinition();
    def.entry.orders = [def.entry.orders[0]!];
    def.exit.condition = never();
    def.exit.orders = [def.exit.orders[0]!];
    def.risk.priceCollarPct = pct;
    return def;
  };
  const priced = (q: Quote, last: string, at: number): Quote => ({
    ...q,
    last: new Decimal(last),
    bid: new Decimal(last),
    ask: new Decimal(last),
    at: new Date(at).toISOString(),
  });
  const reasonOf = async (intentId: string) =>
    (
      await asUser((tx) =>
        tx
          .select({ reason: schema.brokerOrders.reason })
          .from(schema.brokerOrders)
          .where(eq(schema.brokerOrders.intentId, intentId)),
      )
    )[0]?.reason;

  const referenceOf = async (runtimeId: string) =>
    (
      await asUser((tx) =>
        tx
          .select({
            referencePrice: schema.orderIntents.referencePrice,
            quantity: schema.orderIntents.quantity,
          })
          .from(schema.orderIntents)
          .where(eq(schema.orderIntents.runtimeId, runtimeId)),
      )
    ).map((r) => ({ price: Number(r.referencePrice), quantity: r.quantity }));

  it('N459: decides an opening market order again at the open, not before it', async () => {
    // Tuesday 2026-10-20, 8:00 New York: decided before the open.
    clock = Date.parse('2026-10-20T12:00:00Z');
    const { runtimeId } = await startPaper('Waits for open', oneLeg('5'));
    await pass();
    // Checked, but nothing recorded and nothing at the broker: it waits for a session price.
    expect(await orders(runtimeId)).toEqual([]);
    expect(await sent(runtimeId)).toBe(0);
    // At the open it is decided, recorded and sent.
    clock = Date.parse('2026-10-20T13:31:00Z');
    await pass();
    expect(await sent(runtimeId)).toBe(1);
    await stopAll();
  });

  it('N660: holds an order while its stock is halted and sends it once trading resumes', async () => {
    clock = Date.parse('2026-10-20T14:00:00Z');
    quoteHook = (q) =>
      q.instrumentId === demoA ? { ...q, halted: true, tradingStatus: 'Trading Halt' } : q;
    try {
      const { runtimeId } = await startPaper('Halted', oneLeg('5'));
      await pass();
      expect(await sent(runtimeId)).toBe(0);
      clock += 60_000;
      await pass();
      expect(await sent(runtimeId)).toBe(0);
      // Trading resumes: the order goes.
      quoteHook = (q) => (q.instrumentId === demoA ? { ...q, halted: false } : q);
      clock += 60_000;
      await pass();
      expect(await sent(runtimeId)).toBe(1);
    } finally {
      quoteHook = undefined;
      await stopAll();
      // Keeps the file's user under the plan's 50 saved strategies.
      await t.ownerSql`update strategy set deleted_at = now() where name = 'Halted'`;
    }
  });

  it('A1/N459: decided Friday 16:05 at $48.19, sent Monday at the $51.15 open price (+6.1%)', async () => {
    // The S00046 incident's shape (it was Fri 2026-11-20 → Mon 2026-11-23): Friday
    // 2026-10-16 16:05 New York, after the close; Monday 9:30:01.
    const friday = Date.parse('2026-10-16T20:05:00Z');
    const monday = Date.parse('2026-10-19T13:30:01Z');
    quoteHook = (q) =>
      q.instrumentId === demoA
        ? priced(q, clock < monday ? '48.19' : '51.15', Math.min(clock, friday))
        : q;
    try {
      clock = friday;
      const def = oneLeg('5');
      // A dollar-amount leg: $1,000 is 20 shares at Friday's $48.19, 19 at Monday's $51.15.
      def.entry.orders[0]!.quantity = { type: 'notional', value: '1000', rounding: 'down' };
      const { runtimeId } = await startPaper('Weekend gap', def);
      await pass();
      expect(await orders(runtimeId)).toEqual([]);

      quoteHook = (q) => (q.instrumentId === demoA ? priced(q, '51.15', clock) : q);
      clock = monday;
      await pass();
      expect(await sent(runtimeId)).toBe(1);
      // Sized at the price it trades at: 19 × $51.15 = $971.85, not 20 × = $1,023.
      expect(await referenceOf(runtimeId)).toEqual([{ price: 51.15, quantity: '19' }]);
      const [order] = await orders(runtimeId);
      expect(order!.state).not.toBe('canceled');
      expect((await reasonOf(order!.id)) ?? '').not.toMatch(/collar/);
    } finally {
      quoteHook = undefined;
      await stopAll();
    }
  });

  it('A4: waits while the only price is from an earlier session, then decides on the session', async () => {
    const friday = Date.parse('2026-10-16T20:05:00Z');
    const monday = Date.parse('2026-10-19T13:30:05Z');
    // Every price, even on Monday, still carries Friday's time (no trade yet today).
    quoteHook = (q) => (q.instrumentId === demoA ? priced(q, '48.19', friday) : q);
    try {
      clock = friday;
      const { runtimeId } = await startPaper('No price yet', oneLeg('5'));
      await pass();
      clock = monday;
      await pass();
      expect(await sent(runtimeId)).toBe(0);
      expect(await orders(runtimeId)).toEqual([]);
      // A current price arrives: decided and sent on it.
      quoteHook = (q) => (q.instrumentId === demoA ? priced(q, '51.15', clock) : q);
      clock += 5_000;
      await pass();
      expect(await sent(runtimeId)).toBe(1);
      expect((await referenceOf(runtimeId))[0]!.price).toBe(51.15);
    } finally {
      quoteHook = undefined;
      await stopAll();
    }
  });

  it('N577 (S00038, Dec 3): one throttled quote ask while waiting for the open never drops the Entry; it is sent at the open', async () => {
    // Friday 16:05 New York: decided after the close; it waits for a session price.
    clock = Date.parse('2026-10-16T20:05:00Z');
    const { runtimeId } = await startPaper('Throttled while waiting', oneLeg('5'));
    await pass();
    expect(await orders(runtimeId)).toEqual([]);
    // 19:32: a redeploy's burst throttles the key; the pass gets no price at all.
    clock = Date.parse('2026-10-16T23:32:00Z');
    quoteError = new AlpacaRateLimitError(undefined);
    try {
      await pass();
    } finally {
      quoteError = undefined;
    }
    // Not skipped, not aborted: nothing recorded, the cycle still waits.
    expect(await orders(runtimeId)).toEqual([]);
    expect((await cycles(runtimeId)).map((c) => c.status)).toEqual(['entry_working']);
    // Monday's open: decided and sent, as if the miss never happened.
    clock = Date.parse('2026-10-19T13:31:00Z');
    await pass();
    expect(await sent(runtimeId)).toBe(1);
    await stopAll();
  });

  const noPriceReason = async (id: string) =>
    (
      (
        await asUser((tx) =>
          tx
            .select({ risk: schema.orderIntents.risk })
            .from(schema.orderIntents)
            .where(eq(schema.orderIntents.id, id)),
        )
      )[0]!.risk as { checks: { passed: boolean; value?: string }[] }
    ).checks.find((c) => !c.passed)?.value;

  it('N577: no price for 10 minutes in the session is a recorded refusal, never a silent skip, and does not count toward the rejection pause', async () => {
    const open = Date.parse('2026-10-19T13:31:00Z');
    quoteHook = (q) => (q.instrumentId === demoA ? (undefined as unknown as Quote) : q);
    // The feed-loss pause held off, standing in for misses the feed watch
    // doesn't see (it would otherwise pause the run after a minute: next test).
    // Since N614 the wait is the person's rule "Live prices lost": an hour here.
    const lostFor = (durationSec: number) =>
      t.owner.db
        .update(schema.alertRules)
        .set({
          hardSet: {
            conditions: [{ reading: 'prices_stale', op: 'gte', value: '1' }],
            durationSec,
          },
        })
        .where(and(eq(schema.alertRules.userId, userId), eq(schema.alertRules.key, 'prices_lost')));
    await withTenant(t.app.db, { userId }, (tx) => ensureSeedRules(tx, userId));
    await lostFor(3_600);
    try {
      clock = open;
      const { runtimeId } = await startPaper('No price', oneLeg('5'));
      await pass();
      // Waiting, not skipped.
      expect(await orders(runtimeId)).toEqual([]);
      clock = open + 9 * 60_000;
      await pass();
      expect(await orders(runtimeId)).toEqual([]);
      clock = open + 10 * 60_000;
      await pass();
      const rows = await orders(runtimeId);
      expect(rows.map((r) => [r.state, r.reason])).toEqual([
        ['rejected', 'Risk check failed: no_price'],
      ]);
      expect(await noPriceReason(rows[0]!.id)).toBe(
        "No price for DEMO-A from its feed for 10 minutes since 09:31 ET, so the order wasn't sent",
      );
      // Its cycle ends on that record, and the refusal doesn't pause the run.
      clock += 5_000;
      await pass();
      expect((await cycles(runtimeId)).map((c) => c.status)).toEqual(['aborted']);
      expect((await runtimeStatus(runtimeId))?.status).toBe('running');
    } finally {
      await lostFor(60);
      quoteHook = undefined;
      await stopAll();
    }
  });

  it('N577: a leg waiting for a price when the feed-loss pause stops the run ends on a recorded refusal', async () => {
    const open = Date.parse('2026-10-19T13:31:00Z');
    quoteHook = (q) => (q.instrumentId === demoA ? (undefined as unknown as Quote) : q);
    try {
      clock = open;
      const { runtimeId } = await startPaper('No price, paused', oneLeg('5'));
      await pass();
      expect(await orders(runtimeId)).toEqual([]);
      // Past the 60-second price-age limit: the feed watch pauses the run.
      clock = open + 2 * 60_000;
      await pass();
      clock += 5_000;
      await pass();
      expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
      const rows = await orders(runtimeId);
      expect(rows.map((r) => [r.state, r.reason])).toEqual([
        ['rejected', 'Risk check failed: no_price'],
      ]);
      expect(await noPriceReason(rows[0]!.id)).toBe(
        "No price for DEMO-A from its feed since 09:31 ET, and the run paused before one came, so the order wasn't sent",
      );
    } finally {
      quoteHook = undefined;
      await stopAll();
    }
  });

  it('N459: checks Maximum order size again at the open price, and refuses with the figures', async () => {
    const friday = Date.parse('2026-10-16T20:05:00Z');
    const monday = Date.parse('2026-10-19T13:30:01Z');
    quoteHook = (q) => (q.instrumentId === demoA ? priced(q, '48.19', friday) : q);
    try {
      clock = friday;
      const def = oneLeg('10');
      // 20 shares: $963.80 at Friday's close fits a $1,000 limit; $1,023.00 at Monday's open doesn't.
      def.entry.orders[0]!.quantity = { type: 'units', value: '20', rounding: 'down' };
      def.risk.maxOrderNotional = '1000';
      const { runtimeId } = await startPaper('Limit at open', def);
      await pass();
      expect(await orders(runtimeId)).toEqual([]);
      quoteHook = (q) => (q.instrumentId === demoA ? priced(q, '51.15', clock) : q);
      clock = monday;
      await pass();
      expect(await sent(runtimeId)).toBe(0);
      const [refused] = await orders(runtimeId);
      expect(refused!.state).toBe('rejected');
      expect(await referenceOf(runtimeId)).toEqual([{ price: 51.15, quantity: '20' }]);
    } finally {
      quoteHook = undefined;
      await stopAll();
    }
  });

  it('O-042 (N763): a leg still waiting for its first session price holds its cash, so a later leg cannot take it', async () => {
    const friday = Date.parse('2026-10-16T20:05:00Z');
    const monday = Date.parse('2026-10-19T13:30:05Z');
    // DEMO-A (first leg) has no trade yet today; DEMO-B (second leg) does.
    const hook = (stamp: () => number) => (q: Quote) =>
      q.instrumentId === demoA
        ? priced(q, '100', friday)
        : q.instrumentId === demoB
          ? priced(q, '100', stamp())
          : q;
    quoteHook = hook(() => friday);
    try {
      clock = friday;
      const def = pairDefinition();
      def.entry.orders = [
        leg('a', { legLabel: 'Buy A' }),
        leg('b', { legLabel: 'Buy B', instrumentId: demoB }),
      ];
      def.exit.condition = never();
      def.exit.orders = [
        leg('sa', { legLabel: 'Sell A', side: 'close' }),
        leg('sb', { legLabel: 'Sell B', instrumentId: demoB, side: 'close' }),
      ];
      def.execution.onLegFailure = 'leave_and_alert';
      // Room for one $1,000 leg, not two.
      def.risk.maxStrategyExposure = '1500';
      const { runtimeId } = await startPaper('Waiting holds cash', def);
      await pass();
      expect(await orders(runtimeId)).toEqual([]);
      quoteHook = hook(() => clock);
      clock = monday;
      await pass();
      // A waits but holds its $1,000; B would pass $1,500 only without that hold.
      expect(await sent(runtimeId)).toBe(0);
      const rows = await orders(runtimeId);
      expect(rows.map((r) => [r.legLabel, r.state, r.reason])).toEqual([
        ['Buy B', 'rejected', 'Risk check failed: risk_exposure'],
      ]);
    } finally {
      quoteHook = undefined;
      await stopAll();
    }
  });

  it('A3: an order decided and sent in the session goes out at once, as before', async () => {
    // Tuesday 2026-10-20, 10:31 New York: in the session.
    clock = Date.parse('2026-10-20T14:31:00Z');
    const { runtimeId } = await startPaper('In session', oneLeg('0.0001'));
    await pass();
    // Sent in the same pass, with no hold and no collar step, even with a tiny collar.
    expect(await sent(runtimeId)).toBe(1);
    const [order] = await orders(runtimeId);
    expect(order!.state).not.toBe('canceled');
    expect(order!.state).not.toBe('ready');
    await stopAll();
  });
});

describe('paper runtime: restarts, stop and kill switch (§8.1, §8.5)', () => {
  it('never submits twice when a pass is repeated', async () => {
    clock = T0 + 7 * 86_400_000; // the next Tuesday
    const { runtimeId } = await startPaper('Repeat', pairDefinition());
    await pass();
    // The same moment again, as if a worker restarted before its pass was noticed.
    await t.ownerSql`update strategy_runtime set lease_expires_at = null where id = ${runtimeId}`;
    await pass('worker-3');
    expect(await orders(runtimeId)).toHaveLength(2);
    const paper =
      await t.ownerSql`select count(*)::int as n from paper_order where request->>'clientOrderId' in (select idempotency_key from order_intent where runtime_id = ${runtimeId})`;
    expect(paper[0]!.n).toBe(2);
    await stopAll();
  });

  it('stops new orders without canceling working ones', async () => {
    clock = T0 + 8 * 86_400_000;
    const def = pairDefinition();
    def.entry.orders = [
      leg('long', {
        legLabel: 'Low bid',
        orderType: 'limit',
        limitPrice: { kind: 'constant', id: 'lp', value: '1' },
        timeInForce: 'gtc',
      }),
    ];
    def.exit.orders = [leg('sell', { legLabel: 'Sell A', side: 'close' })];
    def.risk.priceCollarPct = '100';
    const { strategy, runtimeId } = await startPaper('Stopped', def);
    await pass();
    clock += 60_000;
    await pass();
    expect((await orders(runtimeId)).map((o) => o.state)).toEqual(['acknowledged']);

    await asUser((tx) =>
      stopStrategy(tx, userId, strategy.id, { rowVersion: strategy.rowVersion }),
    );
    // The runtime still gets passes while its order works, but places nothing new.
    clock += 3_600_000;
    expect(await pass()).toBe(1);
    const o = await orders(runtimeId);
    expect(o.map((x) => x.state)).toEqual(['acknowledged']);
    const [runtime] = await asUser((tx) =>
      tx.select().from(schema.strategyRuntimes).where(eq(schema.strategyRuntimes.id, runtimeId)),
    );
    expect(runtime!.status).toBe('stopped');
    await stopAll();
  });

  it('cancels working orders and closes positions on stop, only when asked (§8.1)', async () => {
    clock = T0 + 10 * 86_400_000;
    const def = pairDefinition();
    def.entry.orders = [
      leg('long', { legLabel: 'Long A' }),
      leg('bid', {
        legLabel: 'Low bid',
        instrumentId: demoB,
        orderType: 'limit',
        limitPrice: { kind: 'constant', id: 'lp', value: '1' },
        timeInForce: 'gtc',
      }),
    ];
    def.exit.orders = [
      leg('sell', { legLabel: 'Sell A', side: 'close' }),
      leg('sell-b', { legLabel: 'Sell B', instrumentId: demoB, side: 'close' }),
    ];
    // Exit never triggers, so only the stop choices act on what is open.
    def.exit.condition = {
      kind: 'group',
      id: 'out-g',
      op: 'and',
      negate: false,
      children: [
        {
          kind: 'comparison',
          id: 'out',
          operator: 'lt',
          left: hourly(demoA, 'out-px'),
          right: { kind: 'constant', id: 'out-k', value: '1' },
        },
      ],
    };
    def.risk.priceCollarPct = '100';
    const { strategy, runtimeId } = await startPaper('Wind down', def);
    await pass();
    clock += 10_000;
    await pass();
    expect((await orders(runtimeId)).map((o) => [o.legLabel, o.state])).toEqual([
      ['Long A', 'filled'],
      ['Low bid', 'acknowledged'],
    ]);

    await asUser((tx) =>
      stopStrategy(tx, userId, strategy.id, {
        rowVersion: strategy.rowVersion,
        cancelOpenOrders: true,
        closePositions: true,
      }),
    );
    clock += 10_000;
    await pass();
    clock += 10_000;
    await pass();
    const after = await orders(runtimeId);
    expect(after.map((o) => [o.phase, o.legLabel, o.side, o.state])).toEqual([
      ['entry', 'Long A', 'buy', 'filled'],
      ['entry', 'Low bid', 'buy', 'canceled'],
      ['flatten', 'Close DEMO-A', 'sell', 'filled'],
    ]);
    expect(await asUser((tx) => listPositions(tx, { runtimeId }))).toEqual([]);
    // Nothing left working, so the stopped runtime is no longer claimed.
    expect(await pass()).toBe(0);
    await stopAll();
  });

  it('places nothing while the kill switch is engaged', async () => {
    clock = T0 + 9 * 86_400_000;
    const { runtimeId } = await startPaper('Halted', pairDefinition());
    const { paused } = await asUser((tx) => setKillSwitch(tx, userId, true, 'test'));
    expect(paused).toBe(1);
    await pass();
    expect(await orders(runtimeId)).toEqual([]);
    expect(await cycles(runtimeId)).toEqual([]);
    const audit = await asUser((tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'execution.kill_switch_engaged')),
    );
    expect(audit).toHaveLength(1);
    await stopAll();
  });
});

describe('safety: reconciliation and automatic pauses (§8.5, §8.6, §16.3)', () => {
  it('notifies start, trigger and fill, and reconciles quietly while all agrees', async () => {
    clock = T0 + 13 * 86_400_000;
    const def = pairDefinition();
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Quiet', def);
    await pass();
    clock += 10_000;
    await pass();
    clock += SAFETY.reconcileEveryMs;
    await pass();
    expect((await orders(runtimeId)).every((o) => o.state === 'filled')).toBe(true);
    expect(await incidents()).toEqual([]);
    const kinds = await notificationKinds();
    for (const k of ['strategy_started', 'triggered', 'filled'] as const)
      expect(kinds).toContain(k);
    expect((await runtimeStatus(runtimeId))?.status).toBe('running');
    await stopAll();
  });

  it('opens an incident and pauses the strategy when positions disagree with the broker', async () => {
    clock = T0 + 14 * 86_400_000;
    const def = pairDefinition();
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Mismatch', def);
    await pass();
    clock += 10_000;
    await pass();
    // Something changes the broker's books behind the app's back.
    await t.ownerSql`update paper_position set quantity = quantity + 5 where instrument_id = ${demoA}`;
    clock += SAFETY.reconcileEveryMs;
    await pass();

    const [incident] = await incidents();
    expect(incident).toMatchObject({
      kind: 'reconciliation_mismatch',
      accountId: account,
      pausedRuntimes: 1,
    });
    expect(incident!.summary).toContain('DEMO-A');
    expect(await runtimeStatus(runtimeId)).toMatchObject({ status: 'paused' });
    const kinds = await notificationKinds();
    expect(kinds).toContain('reconciliation_mismatch');
    expect(kinds).toContain('risk_pause');
    await t.ownerSql`update paper_position set quantity = quantity - 5 where instrument_id = ${demoA}`;
    await stopAll();
  });

  it('pauses after repeated rejected orders, counting only since the last resume', async () => {
    clock = T0 + 15 * 86_400_000;
    const def = pairDefinition();
    def.risk.maxOrderNotional = '1';
    const { runtimeId } = await startPaper('Rejected', def);
    for (let i = 0; i < 3; i++) {
      await pass();
      clock += 3_600_000;
    }
    const states = (await orders(runtimeId)).map((o) => o.state);
    expect(states.filter((x) => x === 'rejected').length).toBeGreaterThanOrEqual(
      SAFETY.rejectsInARow,
    );
    expect(await runtimeStatus(runtimeId)).toMatchObject({ status: 'paused' });
    expect((await incidents()).map((i) => i.kind)).toEqual(['repeated_rejects']);
    expect(await notificationKinds()).toContain('order_rejected');
    // Each rejection names the check that refused it, with its figures (N287).
    const rejected = (
      await asUser((tx) => listNotifications(tx, { limit: 200 }))
    ).notifications.filter(
      (n) => n.kind === 'order_rejected' && n.body.includes(' Rejected was never sent'),
    );
    expect(rejected.length).toBeGreaterThan(0);
    for (const n of rejected) {
      expect(n.title).toMatch(/refused by the risk check$/);
      expect(n.body).toMatch(/was never sent\. Risk check: Order size: \$[\d,.]+, limit \$1\.$/);
      expect(n.body).not.toContain('Active orders');
    }

    // The pause shows on the Lab list and the strategy page from the same run
    // the Orders page reads (N286).
    const { strategyId, ordersRun } = await asUser(async (tx) => {
      const exec = await getExecutionStatus(tx);
      const r = exec.runtimes.find((x) => x.id === runtimeId)!;
      return { strategyId: r.strategyId, ordersRun: r };
    });
    expect(ordersRun.status).toBe('paused');
    const { listed, detail } = await asUser(async (tx) => ({
      listed: (await listStrategies(tx, { limit: 200 })).items.find((s) => s.id === strategyId),
      detail: await getStrategy(tx, strategyId),
    }));
    for (const run of [listed!.run, detail.run]) {
      expect(run).toMatchObject({
        runtimeId,
        status: 'paused',
        pauseReason: ordersRun.pauseReason,
      });
    }
    expect(ordersRun.pauseReason).toMatch(/rejected/);
    expect(listed!.status).toBe('actively_executing');

    // Resuming starts a fresh count: the old rejections do not pause it again at once.
    await t.ownerSql`update execution_incident set resolved_at = now(), resolved_by = 'user' where resolved_at is null`;
    await asUser((tx) => resumeRuntime(tx, userId, runtimeId));
    clock += 60_000;
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('running');
    // Resumed: the Lab shows it running again, with no reason (N286).
    expect((await asUser((tx) => getStrategy(tx, strategyId))).run).toMatchObject({
      runtimeId,
      status: 'running',
      pauseReason: null,
    });
    await stopAll();
    // Stopped: no run to show.
    expect((await asUser((tx) => getStrategy(tx, strategyId))).run).toBeNull();
  });

  it('does not pause on refusals that only say the strategy is full (N300)', async () => {
    clock = T0 + 15 * 86_400_000;
    const def = pairDefinition();
    def.entry.orders.push(leg('long2', { legLabel: 'Long B', instrumentId: demoB }));
    def.risk.maxStrategyExposure = '1';
    const { runtimeId } = await startPaper('Full', def);
    await pass();
    const mine = await orders(runtimeId);
    expect(mine.filter((o) => o.state === 'rejected').length).toBeGreaterThanOrEqual(
      SAFETY.rejectsInARow,
    );
    expect(mine.every((o) => o.reason === 'Risk check failed: risk_exposure')).toBe(true);
    expect((await runtimeStatus(runtimeId))?.status).toBe('running');
    expect((await incidents()).map((i) => i.kind)).not.toContain('repeated_rejects');
    await t.ownerSql`update execution_incident set resolved_at = now(), resolved_by = 'user' where resolved_at is null`;
    await stopAll();
  });

  it('flags stale prices at once and pauses if they stay stale; clears when current', async () => {
    clock = T0 + 16 * 86_400_000;
    const def = pairDefinition();
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Stale', def);
    quoteDelayMs = 10 * 60_000;
    await pass();
    expect((await incidents()).map((i) => i.kind)).toEqual(['stale_data']);
    expect((await runtimeStatus(runtimeId))?.status).toBe('running');
    // Stale prices fail the risk check, so nothing was ordered.
    expect((await orders(runtimeId)).every((o) => o.state === 'rejected')).toBe(true);

    clock += SAFETY.feedLossPauseMs;
    await pass();
    expect((await incidents()).map((i) => i.kind).sort()).toEqual(['feed_loss', 'stale_data']);
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
    expect(await notificationKinds()).toEqual(expect.arrayContaining(['stale_data', 'disconnect']));

    quoteDelayMs = 0;
    await asUser((tx) => resumeRuntime(tx, userId, runtimeId));
    clock += 10_000;
    await pass();
    // Prices are current, but the incident waits for 30 s of current prices (N328).
    expect((await incidents()).map((i) => i.kind).sort()).toEqual(['feed_loss', 'stale_data']);
    clock += FEED_CLEAR_MS;
    await pass();
    // The data incident clears itself with its duration; the pause incident waits for a person.
    expect((await incidents()).map((i) => i.kind)).toEqual(['feed_loss']);
    const [closed] = await asUser((tx) =>
      tx
        .select()
        .from(schema.executionIncidents)
        .where(
          and(
            eq(schema.executionIncidents.kind, 'stale_data'),
            eq(schema.executionIncidents.runtimeId, runtimeId),
          ),
        ),
    );
    expect(closed?.resolvedBy).toBe('system');
    expect(closed?.resolution).toMatch(/^Closed on its own after \d+ min/);
    expect((closed?.details as { durationSec?: number }).durationSec).toBeGreaterThan(60);
    await t.ownerSql`update execution_incident set resolved_at = now(), resolved_by = 'user' where resolved_at is null`;
    await stopAll();
  });

  it('pauses when the broker stops answering, and clears when it answers again', async () => {
    clock = T0 + 17 * 86_400_000;
    const def = pairDefinition();
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Unreachable', def);
    await pass();
    brokerDown = true;
    clock += 10_000;
    await pass();
    expect(await incidents()).toEqual([]);
    clock += SAFETY.brokerDownPauseMs;
    await pass();
    expect((await incidents()).map((i) => i.kind)).toEqual(['broker_disconnected']);
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
    expect(await notificationKinds()).toContain('disconnect');
    // It is the rule "Broker not answering" (inventory 2.1; N614), as a Hard error.
    const [silent] = await incidents();
    const [rule] = await t.owner.db
      .select()
      .from(schema.alertRules)
      .where(and(eq(schema.alertRules.userId, userId), eq(schema.alertRules.key, 'broker_silent')));
    expect(silent).toMatchObject({ ruleId: rule!.id, band: 'hard' });

    brokerDown = false;
    clock += 10_000;
    await pass();
    expect(await incidents()).toEqual([]);
    await stopAll();
  });
});

describe('paper runtime: automatic resume after passing outages (N282, N283)', () => {
  it('resumes on its own once the broker has answered again for a while', async () => {
    clock = T0 + 18 * 86_400_000;
    const def = pairDefinition();
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Comes back', def);
    await pass();
    brokerDown = true;
    clock += 10_000;
    await pass();
    clock += SAFETY.brokerDownPauseMs;
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');

    brokerDown = false;
    clock += 10_000;
    await pass();
    // Healthy, but the first wait (1 minute) and 30 s of health have not passed.
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
    clock += AUTO_RESUME.delaysMs[0];
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('running');
    expect(await incidents()).toEqual([]);
    const notes = await t.ownerSql<
      { title: string }[]
    >`select title from notification where title like '%resumed on its own'`;
    expect(notes.length).toBe(1);
    await stopAll();
  });

  it('never resumes a pause that needs a person', async () => {
    clock = T0 + 19 * 86_400_000;
    const def = pairDefinition();
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Needs a person', def);
    await pass();
    brokerDown = true;
    clock += 10_000;
    await pass();
    clock += SAFETY.brokerDownPauseMs;
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
    // Someone (or something) pauses it for another reason meanwhile.
    await t.ownerSql`update strategy_runtime set pause_reason = 'Paused by a person' where id = ${runtimeId}`;
    brokerDown = false;
    clock += AUTO_RESUME.delaysMs[2] + 60_000;
    await pass();
    clock += 60_000;
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
    await stopAll();
  });

  it('resumes after a mismatch once reconciliation comes back clean (N301)', async () => {
    clock = T0 + 21 * 86_400_000;
    const def = pairDefinition();
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Mismatch clears', def);
    await pass();
    clock += 10_000;
    await pass();
    await t.ownerSql`update paper_position set quantity = quantity + 5 where instrument_id = ${demoA}`;
    clock += SAFETY.reconcileEveryMs;
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
    // Still different at the next reconciliation: it waits.
    clock += SAFETY.reconcileEveryMs + AUTO_RESUME.delaysMs[0];
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
    expect((await incidents()).map((i) => i.kind)).toEqual(['reconciliation_mismatch']);

    // The books agree again: the next reconciliation closes the incident.
    await t.ownerSql`update paper_position set quantity = quantity - 5 where instrument_id = ${demoA}`;
    clock += SAFETY.reconcileEveryMs;
    await pass();
    expect(await incidents()).toEqual([]);
    clock += AUTO_RESUME.healthyForMs;
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('running');
    const [note] = await t.ownerSql<
      { body: string }[]
    >`select body from notification where title like '%Mismatch clears resumed on its own'`;
    expect(note?.body).toContain('Reconciliation has since come back clean');
    await stopAll();
  });

  it('retries repeated rejects at the next open, and stops after the retries run out (N301)', async () => {
    clock = T0 + 22 * 86_400_000;
    const def = pairDefinition();
    def.risk.maxOrderNotional = '1';
    const { runtimeId } = await startPaper('Keeps failing', def);
    const untilPaused = async () => {
      for (let i = 0; i < 4 && (await runtimeStatus(runtimeId))?.status !== 'paused'; i++) {
        await pass();
        clock += 3_600_000;
      }
      expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
      // The worker takes the pause on at its next pass, moments later.
      clock += 5_000;
      await pass();
    };
    await untilPaused();
    // Later the same day: it waits for the next open.
    clock += 3_600_000;
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');

    for (let retry = 1; retry <= REJECT_RETRIES; retry++) {
      // Next morning, after the open (T0 is 10:31 New York).
      clock = T0 + (22 + retry) * 86_400_000;
      await pass();
      const status = (await runtimeStatus(runtimeId))?.status;
      if (status !== 'paused') expect(status).toBe('running');
      await untilPaused();
    }
    // Every retry was refused again: it stays paused and says so.
    clock = T0 + (23 + REJECT_RETRIES) * 86_400_000;
    await pass();
    clock += 60_000;
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
    const titles = (
      await t.ownerSql<
        { title: string }[]
      >`select title from notification where title like '%Keeps failing%'`
    ).map((n) => n.title);
    expect(titles.filter((x) => x.endsWith('resumed on its own')).length).toBe(REJECT_RETRIES);
    expect(titles.filter((x) => x.endsWith('stays paused')).length).toBe(1);
    await t.ownerSql`update execution_incident set resolved_at = now(), resolved_by = 'user' where resolved_at is null`;
    await stopAll();
  });

  it('treats "too many requests" as throttling, not silence, and pauses only after 5 minutes', async () => {
    clock = T0 + 20 * 86_400_000;
    const def = pairDefinition();
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Throttled', def);
    await pass();
    brokerThrottled = true;
    clock += 10_000;
    await pass();
    clock += SAFETY.brokerDownPauseMs + 10_000;
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('running');
    expect(await incidents()).toEqual([]);
    clock += SAFETY.throttledPauseMs;
    await pass();
    expect((await runtimeStatus(runtimeId))?.status).toBe('paused');
    expect((await incidents()).map((i) => i.kind)).toEqual(['broker_disconnected']);
    brokerThrottled = false;
    await stopAll();
  });
});

describe('paper runtime: v1.2 Selection groups, per-leg conditions, schedule, time stop', () => {
  const CONTEXT = '00000000-0000-0000-0000-000000000000';
  const daily = (instrumentId: string, id: string) => ({
    ...hourly(instrumentId, id),
    interval: '1d' as const,
  });
  const group = (id: string, children: StrategyDefinition['entry']['condition']['children']) => ({
    kind: 'group' as const,
    id,
    op: 'and' as const,
    negate: false,
    children,
  });
  const above = (id: string, instrumentId: string, value: string) => ({
    kind: 'comparison' as const,
    id,
    operator: 'gt' as const,
    left: hourly(instrumentId, `${id}-px`),
    right: { kind: 'constant' as const, id: `${id}-k`, value },
  });

  it('fires only the leg whose own condition holds, in its own cycle', async () => {
    clock = T0 + 2 * 86_400_000; // Thursday
    const def = createDefinition();
    def.entry.orders = [
      leg('a', { legLabel: 'Buy A', legCondition: group('ca', [above('ca1', demoA, '1')]) }),
      leg('b', {
        legLabel: 'Buy B',
        instrumentId: demoB,
        legCondition: group('cb', [above('cb1', demoB, '1000000')]),
      }),
    ];
    def.exit.condition = never();
    def.exit.orders = [
      leg('sa', { legLabel: 'Sell A', side: 'close' }),
      leg('sb', { legLabel: 'Sell B', instrumentId: demoB, side: 'close' }),
    ];
    const { runtimeId } = await startPaper('Per-leg', def);
    await pass();
    const o = await orders(runtimeId);
    expect(o.map((x) => [x.phase, x.legLabel])).toEqual([['entry', 'Buy A']]);
    const [c] = await cycles(runtimeId);
    expect((c!.state as { slot?: { instrumentId: string } }).slot?.instrumentId).toBe(demoA);
    // Entry-only on a daily schedule: nothing else fires while A is held.
    clock += 3_600_000;
    await pass();
    expect((await orders(runtimeId)).filter((x) => x.phase === 'entry')).toHaveLength(1);
    await stopAll();
  });

  it('holds the top-ranked member of a list universe, with split sizing', async () => {
    clock = T0 + 3 * 86_400_000; // Friday
    const def = createDefinition();
    def.trade = {
      kind: 'group',
      universe: { type: 'list', instrumentIds: [demoA, demoB] },
      ranking: {
        metric: 'return',
        params: { lookbackMonths: '1', skipMonths: '0' },
        direction: 'desc',
        count: { type: 'fixed', value: 2 },
      },
      splitTotal: true,
    };
    def.exit.rules = [{ kind: 'leftGroup', id: 'left' }];
    def.entry.orders = [
      leg('each', {
        legLabel: 'Buy each',
        instrumentId: CONTEXT,
        quantity: { type: 'units', value: '20', rounding: 'down' },
      }),
    ];
    def.exit.orders = [
      leg('close-each', { legLabel: 'Close each', instrumentId: CONTEXT, side: 'close' }),
    ];
    const { runtimeId } = await startPaper('Selection', def);
    await pass();
    const o = await orders(runtimeId);
    // Both members are selected; 20 shares split equally across the 2 selections.
    expect(o.map((x) => [x.legLabel, x.quantity])).toEqual([
      ['Buy each', '10'],
      ['Buy each', '10'],
    ]);
    const slots = (await cycles(runtimeId)).map(
      (c) => (c.state as { slot?: { instrumentId: string } }).slot?.instrumentId,
    );
    expect(new Set(slots)).toEqual(new Set([demoA, demoB]));
    // Re-evaluated on the next bar: still selected, so nothing is sold and bought back.
    clock += 86_400_000 * 3; // Monday
    await pass();
    expect(await orders(runtimeId)).toHaveLength(2);
    await stopAll();
  });

  describe('O-042 (N764): picks funded in rank order, the rest met, not funded', () => {
    const priced = (q: Quote, last: string, at: number): Quote => ({
      ...q,
      last: new Decimal(last),
      bid: new Decimal(last),
      ask: new Decimal(last),
      at: new Date(at).toISOString(),
    });
    const twoPicks = (exposure: string) => {
      const def = createDefinition();
      def.trade = {
        kind: 'group',
        universe: { type: 'list', instrumentIds: [demoA, demoB] },
        ranking: {
          metric: 'return',
          params: { lookbackMonths: '1', skipMonths: '0' },
          direction: 'desc',
          count: { type: 'fixed', value: 2 },
        },
      };
      def.exit.rules = [{ kind: 'leftGroup', id: 'left' }];
      def.entry.orders = [leg('each', { legLabel: 'Buy each', instrumentId: CONTEXT })];
      def.exit.orders = [
        leg('close-each', { legLabel: 'Close each', instrumentId: CONTEXT, side: 'close' }),
      ];
      def.risk.maxStrategyExposure = exposure;
      return def;
    };
    const entryChecks = (runtimeId: string) =>
      asUser((tx) =>
        tx
          .select()
          .from(schema.triggerEvents)
          .where(
            and(
              eq(schema.triggerEvents.runtimeId, runtimeId),
              eq(schema.triggerEvents.phase, 'entry'),
            ),
          ),
      );
    const fundingOf = (detail: unknown) =>
      (
        detail as {
          funding?: {
            funded: { instrumentId: string }[];
            notFunded: { instrumentId: string; when: string; needed: string; left: string }[];
          };
        }
      ).funding;
    it('at the close: funds the first-ranked pick, leaves no cycle, order or notice for the other', async () => {
      clock = T0 + 3 * 86_400_000; // Friday, in the session
      quoteHook = (q) =>
        q.instrumentId === demoA || q.instrumentId === demoB ? priced(q, '100', clock) : q;
      try {
        // Two picks of 10 shares at $100; room for one.
        const { runtimeId } = await startPaper('Funding close', twoPicks('1500'));
        await pass();
        const o = await orders(runtimeId);
        expect(o.map((x) => [x.legLabel, x.state === 'rejected'])).toEqual([['Buy each', false]]);
        const cs = await cycles(runtimeId);
        expect(cs.map((c) => c.seq)).toEqual([1]);
        const held = (cs[0]!.state as { slot: { instrumentId: string } }).slot.instrumentId;
        const [check] = await entryChecks(runtimeId);
        const f = fundingOf(check!.detail)!;
        expect(f.funded.map((x) => x.instrumentId)).toEqual([held]);
        expect(f.notFunded.map((x) => [x.when, x.needed, x.left])).toEqual([
          ['close', '1000', '500'],
        ]);
        expect(f.notFunded[0]!.instrumentId).not.toBe(held);
        expect(check!.qualified).toBe(true);
        expect(check!.cycleId).toBe(cs[0]!.id);
        // No cycle for the unfunded pick, so no Entry triggered notice for it either.
        // The next pass doesn't retry the unfunded pick until the next close.
        clock += 60_000;
        await pass();
        expect(await orders(runtimeId)).toHaveLength(1);
      } finally {
        quoteHook = undefined;
        await stopAll();
      }
    });

    it('at the open: a pick funded at the close that no longer fits is met, not funded, never a rejection', async () => {
      const friday = Date.parse('2026-10-16T20:05:00Z');
      const monday = Date.parse('2026-10-19T13:30:05Z');
      quoteHook = (q) =>
        q.instrumentId === demoA || q.instrumentId === demoB ? priced(q, '100', friday) : q;
      try {
        clock = friday;
        // $2,000 fits $2,100 at Friday's $100; at Monday's $110, $2,200 doesn't.
        const { runtimeId } = await startPaper('Funding open', twoPicks('2100'));
        await pass();
        expect(await orders(runtimeId)).toEqual([]);
        expect((await cycles(runtimeId)).map((c) => c.seq)).toEqual([1, 2]);
        quoteHook = (q) =>
          q.instrumentId === demoA || q.instrumentId === demoB ? priced(q, '110', clock) : q;
        clock = monday;
        await pass();
        const o = await orders(runtimeId);
        expect(o.map((x) => [x.legLabel, x.state === 'rejected'])).toEqual([['Buy each', false]]);
        clock += 5_000;
        await pass();
        const cs = await cycles(runtimeId);
        const second = cs.find((c) => c.seq === 2)!;
        expect(second.status).toBe('aborted');
        expect((second.state as { notFunded?: { when: string } }).notFunded?.when).toBe('open');
        expect((second.state as { notFunded?: { needed: string } }).notFunded?.needed).toBe('1100');
        // The close funded both; the Entry check lists the open's miss from the cycle (N764).
        const [check] = await entryChecks(runtimeId);
        expect(fundingOf(check!.detail)!.funded).toHaveLength(2);
      } finally {
        quoteHook = undefined;
        await stopAll();
      }
    });
  });

  it('runs an S&P 500 group on paper with today’s members, loading bars once (ADR 0087)', async () => {
    clock = T0 + 3 * 86_400_000; // Friday
    groupMembers.splice(0, groupMembers.length, demoA, demoB);
    const def = createDefinition();
    def.trade = {
      kind: 'group',
      universe: { type: 'builtin', id: 'sp500' },
      ranking: {
        metric: 'return',
        params: { lookbackMonths: '1', skipMonths: '0' },
        direction: 'desc',
        count: { type: 'fixed', value: 2 },
      },
      splitTotal: true,
    };
    def.entry.orders = [
      leg('each', {
        legLabel: 'Buy each',
        instrumentId: CONTEXT,
        quantity: { type: 'units', value: '20', rounding: 'down' },
      }),
    ];
    def.exit.orders = [
      leg('close-each', { legLabel: 'Close each', instrumentId: CONTEXT, side: 'close' }),
    ];
    const { runtimeId } = await startPaper('S&P', def);
    await pass();
    expect((await orders(runtimeId)).map((x) => [x.legLabel, x.quantity])).toEqual([
      ['Buy each', '10'],
      ['Buy each', '10'],
    ]);
    const loaded = caches.bars.requests;
    expect(loaded).toBeGreaterThan(0);
    // Later passes before the next bar ends ask the feed for nothing.
    for (let i = 0; i < 5; i++) {
      clock += 1_000;
      await pass();
    }
    expect(caches.bars.requests).toBe(loaded);
    // After the close, the new daily bar is asked for once.
    clock = Date.parse('2026-10-09T20:10:00Z');
    await pass();
    expect(caches.bars.requests).toBeGreaterThan(loaded);
    groupMembers.splice(0, groupMembers.length);
    await stopAll();
  });

  it('spaces passes over a runtime out by passEveryMs (ADR 0087)', async () => {
    const { runtimeId } = await startPaper('Spaced', pairDefinition());
    const claimed = await claimRuntimes(t.app.db, 'worker-1', { leaseSeconds: 30, limit: 10 });
    const mine = claimed.find((c) => c.runtimeId === runtimeId)!;
    await runRuntimePass({ ...options('worker-1'), passEveryMs: 60_000 }, runtimeId, mine.userId);
    const again = await claimRuntimes(t.app.db, 'worker-1', { leaseSeconds: 30, limit: 10 });
    expect(again.map((c) => c.runtimeId)).not.toContain(runtimeId);
    await stopAll();
  });

  it('refuses to start a group whose bars would not fit in memory, saying why', async () => {
    const def = createDefinition();
    def.trade = {
      kind: 'group',
      universe: { type: 'builtin', id: 'sp500' },
      ranking: {
        metric: 'return',
        params: {},
        direction: 'desc',
        count: { type: 'fixed', value: 10 },
      },
    };
    // A 200-bar average 500 five-minute bars back for every member: about 430 thousand bars.
    def.entry.condition = group('far', [
      {
        kind: 'comparison',
        id: 'far-c',
        operator: 'gt',
        left: {
          kind: 'indicator',
          id: 'far-px',
          name: 'SMA',
          params: { period: 200 },
          instrumentId: CONTEXT,
          field: 'close',
          interval: '5m',
          adjustment: 'split_and_dividend',
          session: 'regular',
          offset: 500,
        },
        right: { kind: 'constant', id: 'far-k', value: '1' },
      },
    ]);
    def.entry.orders = [leg('each', { instrumentId: CONTEXT })];
    def.exit.orders = [leg('close-each', { instrumentId: CONTEXT, side: 'close' })];
    await expect(startPaper('S&P 5m', def)).rejects.toThrow(/A paper run can keep up to/);
  });

  it('evaluates Entry only after a month-end close', async () => {
    // Thursday 2026-10-29, mid-session: October's last trading day is Friday the 30th.
    clock = Date.parse('2026-10-29T15:31:00Z');
    const def = pairDefinition();
    def.entry.condition = group('in-g', [
      { ...above('in', demoA, '1'), left: daily(demoA, 'in-px') },
    ]);
    def.exit.condition = never();
    def.entry.schedule = { which: 'every', bar: '1d', days: 'monthEnd' };
    const { runtimeId } = await startPaper('Month end', def);
    await pass();
    clock = Date.parse('2026-10-30T15:31:00Z'); // the 29th's daily bar is in, but not a month end
    await pass();
    expect(await orders(runtimeId)).toHaveLength(0);
    clock = Date.parse('2026-10-30T20:05:00Z'); // after the close of October's last trading day
    await pass();
    // Triggered; its market orders wait for a price from the next session (N459).
    expect((await cycles(runtimeId)).length).toBe(1);
    expect(await orders(runtimeId)).toHaveLength(0);
    clock = Date.parse('2026-11-02T14:31:00Z'); // Monday, in the session
    await pass();
    expect((await orders(runtimeId)).map((x) => x.phase)).toEqual(['entry', 'entry']);
    await stopAll();
  });

  it('exits after N trading days held, by the time stop alone', async () => {
    clock = Date.parse('2026-11-02T15:31:00Z'); // Monday
    const def = pairDefinition();
    def.exit.condition = never();
    def.exit.rules = [{ kind: 'timeStop', id: 'ts', barsHeld: 2 }];
    const { runtimeId } = await startPaper('Time stop', def);
    await pass();
    clock += 5_000;
    await pass(); // filled on Monday
    expect((await cycles(runtimeId))[0]!.status).toBe('open');
    clock = Date.parse('2026-11-02T21:00:00Z'); // Monday's close: held 1 day
    await pass();
    expect((await orders(runtimeId)).filter((x) => x.phase === 'exit')).toHaveLength(0);
    clock = Date.parse('2026-11-03T21:00:00Z'); // Tuesday's close: held 2 days
    await pass();
    expect((await orders(runtimeId)).filter((x) => x.phase === 'exit')).toHaveLength(2);
    const [c] = await cycles(runtimeId);
    expect((c!.state as { exitReason?: string }).exitReason).toBe('time_stop');
    await stopAll();
  });
});

describe('paper runtime: long and short entry groups (v1.2 item 8)', () => {
  const twoSided = (longEntry: StrategyDefinition['entry']['condition']) => {
    const def = createDefinition();
    def.entry.condition = longEntry;
    def.entry.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
    def.entry.orders = [leg('buy', { legLabel: 'Buy A' })];
    def.exit.condition = never();
    def.exit.orders = [leg('sell', { legLabel: 'Sell A', side: 'close' })];
    def.groups = [
      {
        id: 'short-1',
        label: 'Short A group',
        entry: {
          condition: always('sin'),
          trigger: { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 },
          orders: [leg('short', { legLabel: 'Short A', side: 'sell_short' })],
        },
        exit: {
          condition: always('sout'),
          trigger: { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 },
          orders: [leg('cover', { legLabel: 'Cover A', side: 'close' })],
        },
      },
    ];
    return def;
  };

  it('opens the short group when only it qualifies, and exits by its own Exit', async () => {
    clock = Date.parse('2026-11-04T15:31:00Z');
    const notYet = structuredClone(never());
    notYet.id = 'not-yet-g';
    notYet.children = notYet.children.map((c) => ({ ...c, id: `not-yet-${c.id}` }));
    const { runtimeId } = await startPaper('Two-sided short', twoSided(notYet));
    await pass();
    expect((await orders(runtimeId)).map((x) => [x.legLabel, x.side])).toEqual([
      ['Short A', 'sell_short'],
    ]);
    const [c] = await cycles(runtimeId);
    expect((c!.state as { group?: string }).group).toBe('short-1');
    clock += 5_000;
    await pass(); // filled
    clock += 3_600_000;
    await pass(); // the group's Exit holds
    expect((await orders(runtimeId)).map((x) => x.legLabel)).toEqual(['Short A', 'Cover A']);
    await stopAll();
  });

  it('never flips: the short group waits while the long position is open', async () => {
    clock = Date.parse('2026-11-05T15:31:00Z');
    const { runtimeId } = await startPaper('Two-sided long', twoSided(always('lin')));
    await pass();
    clock += 5_000;
    await pass();
    clock += 3_600_000;
    await pass();
    expect((await orders(runtimeId)).map((x) => x.legLabel)).toEqual(['Buy A']);
    expect(await cycles(runtimeId)).toHaveLength(1);
    await stopAll();
  });
});

describe('paper runtime: risk sizing from ATR and the ATR stop (v1.2 item 9)', () => {
  /** Risk a % of equity over the Entry's ATR distance (ADR 0049). */
  const riskAtr = (value = '1') => ({
    type: 'risk' as const,
    value,
    rounding: 'down' as const,
    amountIn: 'pct_equity' as const,
    distanceFrom: 'atr' as const,
  });

  it('sizes the Entry from equity, risk % and ATR, and records how', async () => {
    clock = Date.parse('2026-11-04T15:31:00Z');
    const def = pairDefinition();
    def.entry.orders = [leg('buy', { legLabel: 'Buy A', quantity: riskAtr() })];
    def.entry.risk = { atrPeriod: 5, atrMultiple: '2' };
    def.exit.orders = [leg('sell', { legLabel: 'Sell A', side: 'close' })];
    def.exit.condition = never();
    def.exit.rules = [{ kind: 'atrStop', id: 'atr' }];
    def.risk = { ...def.risk, maxOrderNotional: '1000000', maxStrategyExposure: '1000000' };
    const { runtimeId } = await startPaper('Risk ATR', def);
    await pass();
    const [o] = await orders(runtimeId);
    const [c] = await cycles(runtimeId);
    const state = c!.state as {
      atrAtEntry?: string;
      sizing?: Record<
        string,
        {
          quantity: string;
          stopDistance: string;
          equity: string;
          riskPct: string;
          atr: string;
          cappedBy?: string;
        }
      >;
    };
    const s = state.sizing?.buy;
    expect(s).toBeDefined();
    expect(state.atrAtEntry).toBeDefined();
    // quantity = floor(equity × 1% ÷ (ATR × 2)), unless a limit capped it.
    const byRisk = Math.floor((Number(s!.equity) * 0.01) / (Number(s!.atr) * 2));
    expect(Number(s!.stopDistance)).toBeCloseTo(Number(s!.atr) * 2, 8);
    expect(o!.quantity).toBe(s!.quantity);
    if (!s!.cappedBy) expect(Number(o!.quantity)).toBe(byRisk);
    else expect(Number(o!.quantity)).toBeLessThan(byRisk);
    await stopAll();
  });

  it('places nothing when the risk budget buys less than one share, and says why', async () => {
    clock = Date.parse('2026-11-05T15:31:00Z');
    const def = pairDefinition();
    def.entry.orders = [leg('buy', { legLabel: 'Buy A', quantity: riskAtr('0.001') })];
    def.entry.risk = { atrPeriod: 5, atrMultiple: '2' };
    def.exit.orders = [leg('sell', { legLabel: 'Sell A', side: 'close' })];
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Risk ATR, too small', def);
    await pass();
    expect(await orders(runtimeId)).toHaveLength(0);
    const [c] = await cycles(runtimeId);
    expect(
      (c!.state as { sizing?: Record<string, { skipped?: string }> }).sizing?.buy?.skipped,
    ).toBe('zero_quantity');
    await stopAll();
  });
});

describe('paper runtime: the expected-move exit (ADR 0053)', () => {
  it('captures the first Entry leg’s expected move when Entry is decided', async () => {
    clock = Date.parse('2026-11-04T15:31:00Z');
    await addSeedUnderlyings(t.worker.db, [demoA]);
    const nulls = Object.fromEntries(
      OPTION_SIGNAL_FIELDS.map((f) => [f, null]),
    ) as OptionSignalValues;
    await saveOptionSignal(t.worker.db, {
      underlyingId: demoA,
      asOfDate: '2026-11-03',
      values: { ...nulls, expected_move_5d_pct: 0.031 },
      ivHistoryDays: 0,
      expiries: [],
      underlyingClose: 100,
      riskFreeRate: 0.04,
      dividendYield: 0,
      source: 'recorded',
      feed: 'cboe',
      computedAt: new Date(),
    });
    await asUser((tx) =>
      createFeed(tx, {
        userId,
        name: 'Alpaca OPRA options (daily)',
        provider: 'cboe_options',
        assetClasses: ['stock', 'etf'],
      }),
    );
    const def = pairDefinition();
    def.entry.orders = [leg('buy', { legLabel: 'Buy A' })];
    def.exit.orders = [leg('sell', { legLabel: 'Sell A', side: 'close' })];
    def.exit.condition = never();
    def.exit.rules = [
      { kind: 'expectedMove', id: 'em', horizon: 5, multiple: '1', side: 'either' },
    ];
    const { runtimeId } = await startPaper('Expected-move exit', def);
    await pass();
    expect(await orders(runtimeId)).toHaveLength(1);
    const [c] = await cycles(runtimeId);
    expect((c!.state as { moveAtEntry?: string }).moveAtEntry).toBe('0.031');
    await stopAll();
  });
});

describe('paper runtime: the trailing stop (ADR 0059)', () => {
  it('keeps the best close since entry with the cycle once Entry has filled', async () => {
    clock = Date.parse('2026-11-04T15:31:00Z');
    const def = pairDefinition();
    def.entry.orders = [leg('buy', { legLabel: 'Buy A' })];
    def.exit.orders = [leg('sell', { legLabel: 'Sell A', side: 'close' })];
    def.exit.condition = never();
    def.exit.rules = [{ kind: 'trailingStop', id: 'ts', percent: '1' }];
    const { runtimeId } = await startPaper('Trailing stop', def);
    await pass();
    clock += 10_000;
    await pass();
    // The next day: the stop is checked on new data once the position is open, and
    // reads the first daily close that ended after Entry filled (N225).
    clock = Date.parse('2026-11-05T15:31:00Z');
    await pass();
    expect((await orders(runtimeId)).map((o) => [o.legLabel, o.state])[0]).toEqual([
      'Buy A',
      'filled',
    ]);
    const [c] = await cycles(runtimeId);
    expect(Number((c!.state as { trailPeak?: string }).trailPeak)).toBeGreaterThan(0);
    await stopAll();
  });
});

describe('paper runtime: kept-as-saved stops skip closes from before Entry filled (N225)', () => {
  // BLK pattern: Entry fills mid-morning on Wednesday 2026-11-04; the latest daily
  // bar then is Tuesday's, which ended at 21:00Z the day before the fill.
  const ENTRY = Date.parse('2026-11-04T15:31:00Z');
  const PRE = '2026-11-03'; // ended before the fill
  const POST1 = '2026-11-04'; // first daily bar ending after the fill
  const POST2 = '2026-11-05';

  /** Opens DEMO-A long and runs one Exit check while only the pre-Entry daily bar exists. */
  async function openLong(name: string, def: StrategyDefinition) {
    clock = ENTRY;
    const { runtimeId } = await startPaper(name, def);
    await pass(); // Entry decided and placed
    clock += 10_000;
    await pass(); // filled
    const [p] = await asUser((tx) => listPositions(tx, { runtimeId }));
    expect(p?.averageCost).toBeTruthy();
    return { runtimeId, entry: Number(p!.averageCost) };
  }
  /** An Exit check on the next hourly bar, after the fill, the same day. */
  async function checkSameDay() {
    clock = ENTRY + 10_000 + 3_600_000;
    await pass();
  }
  async function checkOn(day: string) {
    clock = Date.parse(`${day}T15:31:10Z`);
    await pass();
  }
  const labels = async (runtimeId: string) => (await orders(runtimeId)).map((o) => o.legLabel);
  const state = async (runtimeId: string) =>
    (await cycles(runtimeId))[0]!.state as {
      atrAtEntry?: string;
      moveAtEntry?: string;
      trailPeak?: string;
      status?: string;
    };
  const exitOnly = (def: StrategyDefinition) => {
    def.entry.orders = [leg('buy', { legLabel: 'Buy A' })];
    def.exit.orders = [leg('sell', { legLabel: 'Sell A', side: 'close' })];
    def.exit.condition = never();
    // These test the per-stock stops alone, without the strategy trailing stop (ADR 0099).
    delete def.risk.trailingStopPct;
    return def;
  };

  it('ATR stop: a pre-Entry close beyond the stop does not exit; the first post-Entry one does', async () => {
    const def = exitOnly(pairDefinition());
    def.entry.risk = { atrPeriod: 5, atrMultiple: '2' };
    def.exit.rules = [{ kind: 'atrStop', id: 'atr' }];
    const { runtimeId, entry } = await openLong('N225 ATR stop', def);
    const atr = Number((await state(runtimeId)).atrAtEntry);
    expect(atr).toBeGreaterThan(0);
    const level = entry - 2 * atr;
    // Tuesday's close sits far below the stop level: it would fire without the guard.
    dailyCloses.set(PRE, (level - atr).toFixed(4));
    await checkSameDay();
    expect(await labels(runtimeId)).toEqual(['Buy A']);
    expect((await cycles(runtimeId))[0]!.status).toBe('open');
    // Wednesday's close, the first after the fill, is genuinely through the stop.
    dailyCloses.set(POST1, (level - atr / 2).toFixed(4));
    await checkOn(POST2);
    expect(await labels(runtimeId)).toEqual(['Buy A', 'Sell A']);
    await stopAll();
  });

  it('expected-move exit: a pre-Entry close outside the band does not exit; the first post-Entry one does', async () => {
    await addSeedUnderlyings(t.worker.db, [demoA]);
    const nulls = Object.fromEntries(
      OPTION_SIGNAL_FIELDS.map((f) => [f, null]),
    ) as OptionSignalValues;
    await saveOptionSignal(t.worker.db, {
      underlyingId: demoA,
      asOfDate: '2026-11-03',
      values: { ...nulls, expected_move_5d_pct: 0.031 },
      ivHistoryDays: 0,
      expiries: [],
      underlyingClose: 100,
      riskFreeRate: 0.04,
      dividendYield: 0,
      source: 'recorded',
      feed: 'cboe',
      computedAt: new Date(),
    });
    const feeds = await asUser((tx) => tx.select().from(schema.dataFeedConnections));
    if (!feeds.some((f) => f.provider === 'cboe_options'))
      await asUser((tx) =>
        createFeed(tx, {
          userId,
          name: 'Alpaca OPRA options (daily)',
          provider: 'cboe_options',
          assetClasses: ['stock', 'etf'],
        }),
      );
    const def = exitOnly(pairDefinition());
    def.exit.rules = [
      { kind: 'expectedMove', id: 'em', horizon: 5, multiple: '1', side: 'either' },
    ];
    const { runtimeId, entry } = await openLong('N225 expected move', def);
    expect((await state(runtimeId)).moveAtEntry).toBe('0.031');
    // Band is entry × (1 ± 3.1%). Tuesday's close is 10% under: outside the band.
    dailyCloses.set(PRE, (entry * 0.9).toFixed(4));
    await checkSameDay();
    expect(await labels(runtimeId)).toEqual(['Buy A']);
    expect((await cycles(runtimeId))[0]!.status).toBe('open');
    // Wednesday's close is 5% under: genuinely outside the band.
    dailyCloses.set(POST1, (entry * 0.95).toFixed(4));
    await checkOn(POST2);
    expect(await labels(runtimeId)).toEqual(['Buy A', 'Sell A']);
    await stopAll();
  });

  it('trailing stop: a pre-Entry close below the stop does not exit', async () => {
    const def = exitOnly(pairDefinition());
    def.exit.rules = [{ kind: 'trailingStop', id: 'ts', percent: '1' }];
    const { runtimeId, entry } = await openLong('N225 trailing stop, false exit', def);
    dailyCloses.set(PRE, (entry * 0.9).toFixed(4));
    await checkSameDay();
    expect(await labels(runtimeId)).toEqual(['Buy A']);
    expect((await cycles(runtimeId))[0]!.status).toBe('open');
    expect((await state(runtimeId)).trailPeak).toBeUndefined();
    await stopAll();
  });

  it('trailing stop: a pre-Entry close above Entry never becomes the peak', async () => {
    const def = exitOnly(pairDefinition());
    def.exit.rules = [{ kind: 'trailingStop', id: 'ts', percent: '1' }];
    const { runtimeId, entry } = await openLong('N225 trailing stop, peak', def);
    // Tuesday closed 10% above Entry: as a peak it would put the stop at entry × 1.089.
    dailyCloses.set(PRE, (entry * 1.1).toFixed(4));
    await checkSameDay();
    expect((await state(runtimeId)).trailPeak).toBeUndefined();
    expect(await labels(runtimeId)).toEqual(['Buy A']);
    // Wednesday closes 0.5% under Entry: through a stop from the false peak, not
    // through the real one (entry × 0.99).
    dailyCloses.set(POST1, (entry * 0.995).toFixed(4));
    await checkOn(POST2);
    expect(await labels(runtimeId)).toEqual(['Buy A']);
    expect((await cycles(runtimeId))[0]!.status).toBe('open');
    expect(Number((await state(runtimeId)).trailPeak)).toBeCloseTo(entry, 6);
    // Thursday closes 2% under the real peak: the stop fires.
    dailyCloses.set(POST2, (entry * 0.98).toFixed(4));
    await checkOn('2026-11-06');
    expect(await labels(runtimeId)).toEqual(['Buy A', 'Sell A']);
    await stopAll();
  });

  it('a bar ending exactly when Entry first filled is read; one ending earlier is not', () => {
    const expr = {
      kind: 'market' as const,
      id: 'c',
      instrumentId: 'x',
      field: 'close' as const,
      interval: '1d' as const,
      adjustment: 'split_and_dividend' as const,
      session: 'regular' as const,
      offset: 0,
    };
    const end = Date.parse('2026-11-04T21:00:00Z');
    const resolver = (close: Decimal | undefined, barEnd: number | undefined): SeriesResolver => ({
      value: () => close,
      isStale: () => false,
      barEnd: () => barEnd,
    });
    const read = resolver(new Decimal(50), end);
    expect(closeSinceFill(read, expr, end)?.toString()).toBe('50');
    expect(closeSinceFill(read, expr, end - 1)?.toString()).toBe('50');
    expect(closeSinceFill(read, expr, end + 1)).toBeUndefined();
    expect(closeSinceFill(read, expr, undefined)).toBeUndefined();
    expect(closeSinceFill(resolver(undefined, end), expr, end)).toBeUndefined();
    expect(closeSinceFill(resolver(new Decimal(50), undefined), expr, end)).toBeUndefined();
  });
});

describe('paper runtime: intraday pack (N255, N256)', () => {
  function single(): StrategyDefinition {
    const def = createDefinition();
    def.entry.condition = always('in');
    def.entry.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
    def.exit.condition = never();
    def.entry.orders = [leg('buy', { legLabel: 'Buy A' })];
    def.exit.orders = [leg('sell', { legLabel: 'Sell A', side: 'close' })];
    return def;
  }

  it('flattens what is held in the session’s last minute (from 3:59 PM), with reason "Session end" (N944)', async () => {
    clock = Date.parse('2026-11-02T15:31:00Z'); // Monday 10:31 New York (EST)
    const def = single();
    def.execution.flattenAtSessionEnd = true;
    const { runtimeId } = await startPaper('Flatten at session end', def);
    await pass();
    clock += 5_000;
    await pass(); // filled
    expect((await cycles(runtimeId))[0]!.status).toBe('open');
    clock = Date.parse('2026-11-02T20:56:00Z'); // 15:56: not yet (it was 15:55 before N944)
    await pass();
    expect((await orders(runtimeId)).filter((x) => x.phase === 'flatten')).toHaveLength(0);
    clock = Date.parse('2026-11-02T20:59:00Z'); // 15:59: the session's last minute
    await pass();
    const flatten = (await orders(runtimeId)).filter((x) => x.phase === 'flatten');
    expect(flatten).toHaveLength(1);
    expect(flatten[0]!.side).toBe('sell');
    // A safety close states why (N306).
    expect(flatten[0]!.source).toBe('system');
    expect(flatten[0]!.closeReason).toMatch(/^Flatten at session end: /);
    expect((await incidents()).map((i) => [i.kind, i.runtimeId])).toEqual([
      ['safety_close', runtimeId],
    ]);
    // Exit when never fired: no Exit leg was placed.
    expect((await orders(runtimeId)).filter((x) => x.phase === 'exit')).toHaveLength(0);
    clock += 5_000;
    await pass();
    const [c] = await cycles(runtimeId);
    expect((c!.state as { exitReason?: string }).exitReason).toBe('session_end');
    expect(c!.status).toBe('closed');
    await stopAll();
  });

  it('sells at the next open what a 3:59 PM close left unfilled, and says so (N944)', async () => {
    clock = Date.parse('2026-11-02T15:31:00Z'); // Monday 10:31 New York (EST)
    const def = single();
    def.execution.flattenAtSessionEnd = true;
    const { runtimeId } = await startPaper('Flatten missed', def);
    await pass();
    clock += 5_000;
    await pass(); // filled
    clock = Date.parse('2026-11-02T20:59:00Z'); // 15:59
    cancelNextSubmit = true;
    await pass();
    clock += 5_000;
    await pass();
    const first = (await orders(runtimeId)).filter((x) => x.phase === 'flatten');
    expect(first).toHaveLength(1);
    // After the close: nothing more that day.
    clock = Date.parse('2026-11-02T21:10:00Z');
    await pass();
    expect((await orders(runtimeId)).filter((x) => x.phase === 'flatten')).toHaveLength(1);
    // Tuesday 9:31: the rest is sold, and the incident log says why.
    clock = Date.parse('2026-11-03T14:31:00Z');
    await pass();
    const flatten = (await orders(runtimeId)).filter((x) => x.phase === 'flatten');
    expect(flatten).toHaveLength(2);
    expect(flatten[1]!.closeReason).toMatch(/did not fill in full before the close/);
    clock += 5_000;
    await pass();
    expect((await cycles(runtimeId))[0]!.status).toBe('closed');
    await stopAll();
  });

  it('strategy trailing stop: closes everything once the strategy falls past its best (N290)', async () => {
    clock = Date.parse('2026-11-02T15:31:00Z'); // Monday 10:31 New York (EST)
    const def = single();
    def.entry.trigger = { mode: 'once_per_cycle', cooldownBars: 0, confirmationBars: 0 };
    def.risk.trailingStopPct = '1';
    const { runtimeId } = await startPaper('Strategy trailing stop', def);
    await pass();
    clock += 5_000;
    await pass(); // filled
    expect((await cycles(runtimeId))[0]!.status).toBe('open');
    const stateOf = async () =>
      (
        await t.ownerSql<{ state: { strategyTrail?: Record<string, unknown> } }[]>`
        select state from strategy_runtime where id = ${runtimeId}`
      )[0]!.state;
    const tracked = (await stateOf()).strategyTrail;
    expect(tracked).toMatchObject({ bestEquity: expect.any(String), invested: expect.any(String) });
    expect(tracked?.firedAt).toBeUndefined();
    // As if the strategy had been $1,000 better a moment ago: far more than 1% given back.
    const best = new Decimal(String(tracked!.bestEquity)).plus(1000).toString();
    await t.ownerSql`
      update strategy_runtime
         set state = jsonb_set(state, '{strategyTrail,bestEquity}', to_jsonb(${best}::text))
       where id = ${runtimeId}`;
    clock += 5_000;
    await pass();
    const flatten = (await orders(runtimeId)).filter((x) => x.phase === 'flatten');
    expect(flatten).toHaveLength(1);
    expect(flatten[0]!.side).toBe('sell');
    expect((await stateOf()).strategyTrail?.firedAt).toBeDefined();
    // The reason is on the order, in the incident log and in the notification (N306).
    expect(flatten[0]!.source).toBe('system');
    expect(flatten[0]!.closeReason).toMatch(
      /^Trailing stop \(whole strategy\), a Risk limit: The strategy fell \$[\d,.]+ below its best since entry, more than 1.00% of the \$[\d,.]+ in its positions/,
    );
    const [incident] = await incidents();
    expect(incident).toMatchObject({ kind: 'safety_close', runtimeId, pausedRuntimes: 0 });
    expect(incident!.summary).toContain(flatten[0]!.closeReason!);
    expect((await runtimeStatus(runtimeId))?.status).toBe('running');
    const notes = (await asUser((tx) => listNotifications(tx, { limit: 200 }))).notifications;
    expect(
      notes.some(
        (n) =>
          n.title === 'Safety close: positions were sold' &&
          n.body.includes('Trailing stop (whole strategy)'),
      ),
    ).toBe(true);
    clock += 5_000;
    await pass();
    const [c] = await cycles(runtimeId);
    expect((c!.state as { exitReason?: string }).exitReason).toBe('strategy_trailing_stop');
    expect(c!.status).toBe('closed');
    // Flat again: tracking starts afresh with the next position.
    expect((await stateOf()).strategyTrail).toBeUndefined();
    await stopAll();
  });

  it('daily strategy: a morning dip after yesterday’s buys does not sell; the trailing stop is judged at the daily close (N306, Nov 17–20)', async () => {
    // The pattern seen on staging Nov 17–20: daily-bar strategies bought one
    // day, then every position was sold at 9:37–10:16 the next morning by the
    // 1% strategy trailing stop, checked every few seconds on live prices.
    // The back test judges it once per daily bar; paper now does the same.
    const dailyA = (id: string) => ({ ...hourly(demoA, id), interval: '1d' as const });
    const def = single();
    def.entry.condition = {
      kind: 'group',
      id: 'd-in-g',
      op: 'and',
      negate: false,
      children: [
        {
          kind: 'comparison',
          id: 'd-in',
          operator: 'gt',
          left: dailyA('d-in-px'),
          right: { kind: 'constant', id: 'd-in-k', value: '1' },
        },
      ],
    };
    def.entry.trigger = { mode: 'once_per_cycle', cooldownBars: 0, confirmationBars: 0 };
    def.exit.condition = {
      kind: 'group',
      id: 'd-out-g',
      op: 'and',
      negate: false,
      children: [
        {
          kind: 'comparison',
          id: 'd-out',
          operator: 'lt',
          left: dailyA('d-out-px'),
          right: { kind: 'constant', id: 'd-out-k', value: '1' },
        },
      ],
    };
    def.risk.trailingStopPct = '1';
    // Monday afternoon: the Entry fills.
    clock = Date.parse('2026-11-02T20:00:00Z'); // Monday 15:00 New York (EST)
    const { runtimeId } = await startPaper('Daily trailing stop', def);
    await pass();
    clock += 5_000;
    await pass();
    expect((await cycles(runtimeId))[0]!.status).toBe('open');
    const stateOf = async () =>
      (
        await t.ownerSql<{ state: { strategyTrail?: Record<string, unknown> } }[]>`
        select state from strategy_runtime where id = ${runtimeId}`
      )[0]!.state;
    // Monday's daily bar closes: tracking starts from that close.
    clock = Date.parse('2026-11-03T01:00:00Z'); // Monday 20:00 New York
    await pass();
    const tracked = (await stateOf()).strategyTrail;
    expect(tracked).toMatchObject({ bestEquity: expect.any(String) });
    // Tuesday morning, 9:37: the strategy is now far more than 1% below its best.
    const best = new Decimal(String(tracked!.bestEquity)).plus(1000).toString();
    await t.ownerSql`
      update strategy_runtime
         set state = jsonb_set(state, '{strategyTrail,bestEquity}', to_jsonb(${best}::text))
       where id = ${runtimeId}`;
    for (const at of ['2026-11-03T14:37:00Z', '2026-11-03T14:50:00Z', '2026-11-03T15:10:00Z']) {
      clock = Date.parse(at);
      await pass();
    }
    expect((await orders(runtimeId)).filter((x) => x.phase === 'flatten')).toHaveLength(0);
    expect((await stateOf()).strategyTrail?.firedAt).toBeUndefined();
    // Tuesday's daily bar closes: still below the limit, so it fires, and says why.
    clock = Date.parse('2026-11-04T01:00:00Z'); // Tuesday 20:00 New York
    await pass();
    const flatten = (await orders(runtimeId)).filter((x) => x.phase === 'flatten');
    expect(flatten).toHaveLength(1);
    expect(flatten[0]!.closeReason).toMatch(/^Trailing stop \(whole strategy\)/);
    await stopAll();
  });

  it('exits on Minutes held, counted from the first Entry fill to the pass', async () => {
    clock = Date.parse('2026-11-02T15:31:00Z');
    const def = single();
    def.exit.condition = {
      kind: 'group',
      id: 'mins-g',
      op: 'and',
      negate: false,
      children: [
        {
          kind: 'comparison',
          id: 'mins',
          operator: 'gte',
          left: {
            kind: 'position',
            id: 'mins-v',
            instrumentId: demoA,
            field: 'minutes_held',
            interval: '1h',
            adjustment: 'split_and_dividend',
            session: 'regular',
          },
          right: { kind: 'constant', id: 'mins-k', value: '50' },
        },
      ],
    };
    const { runtimeId } = await startPaper('Minutes held', def);
    await pass();
    clock += 5_000;
    await pass(); // filled at 10:31
    expect((await orders(runtimeId)).filter((x) => x.phase === 'exit')).toHaveLength(0);
    clock = Date.parse('2026-11-02T16:31:00Z'); // 11:31: the next hourly bar, ~60 minutes held
    await pass();
    expect((await orders(runtimeId)).filter((x) => x.phase === 'exit')).toHaveLength(1);
    await stopAll();
  });
});

describe('live prices shared, named and closed on their own (N328)', () => {
  // Earlier tests leave their strategies behind; make room under the plan's cap.
  beforeAll(async () => {
    await t.ownerSql`update strategy set deleted_at = now() where deleted_at is null`;
  });

  // Every notice, not the newest 200: earlier tests leave more than 200 behind, so a
  // window would drop old price notices as other notices arrive.
  const priceNotices = async () =>
    (await asUser((tx) => listNotifications(tx, { limit: 10_000 }))).notifications.filter(
      (n) => n.kind === 'stale_data' || n.kind === 'disconnect' || n.kind === 'risk_pause',
    );

  it('names a refused feed as throttled, and asks every symbol again once it answers (A2)', async () => {
    clock = T0 + 41 * 86_400_000;
    const def = pairDefinition();
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Throttled', def);
    await pass();
    quoteError = new AlpacaRateLimitError(undefined);
    clock += 5_000;
    await pass();
    const [open] = await incidents();
    expect(open?.kind).toBe('stale_data');
    expect(open?.summary).toMatch(
      /^Alpaca refused the price requests for DEMO-A, DEMO-B as over the key’s request limit/,
    );
    expect((await runtimeStatus(runtimeId))?.status).toBe('running');

    // The connection comes back: both symbols are asked again and price again.
    quoteError = undefined;
    feedAsks = 0;
    clock += 5_000;
    await pass();
    // Both symbols asked again.
    expect(feedAsks).toBe(2);
    expect(caches.quotes.wantedSymbols()).toEqual(['DEMO-A', 'DEMO-B']);
    clock += FEED_CLEAR_MS;
    await pass();
    expect(await incidents()).toEqual([]);
    await stopAll();
  });

  it('reports a subscribed but silent symbol on its own, without stopping orders (A3)', async () => {
    clock = T0 + 42 * 86_400_000;
    const def = pairDefinition();
    def.exit.condition = never();
    const { runtimeId } = await startPaper('Silent', def);
    const before = (await priceNotices()).length;
    delayOnly = demoB;
    quoteDelayMs = 75_000;
    await pass();
    const [open] = await incidents();
    expect(open?.kind).toBe('stale_data');
    expect(open?.summary).toMatch(
      /^Subscribed but silent: the feed is answering but sent no new price for DEMO-B for 7\d seconds; other prices are current, so orders still go\.$/,
    );
    expect((open?.details as { state: string }).state).toBe('silent');
    expect((await runtimeStatus(runtimeId))?.status).toBe('running');
    // Diagnostic only: it does not notify.
    expect((await priceNotices()).length).toBe(before);
    quoteDelayMs = 0;
    delayOnly = undefined;
    clock += 5_000;
    await pass();
    clock += FEED_CLEAR_MS;
    await pass();
    expect(await incidents()).toEqual([]);
    await stopAll();
  });

  it(
    'asks once for three strategies, and keeps a 10-minute outage over them to at most 4 notices, and closes it with its duration (A4, A5)',
    { timeout: 120_000 },
    async () => {
      clock = T0 + 43 * 86_400_000;
      const def = pairDefinition();
      def.exit.condition = never();
      const runs = [
        await startPaper('Outage 1', def),
        await startPaper('Outage 2', def),
        await startPaper('Outage 3', def),
      ];
      // Three runtimes passing at the same moment: one ask per symbol, not one per runtime
      // (the demo feed asks one symbol at a time; Alpaca's takes both in one request).
      feedAsks = 0;
      expect(await pass()).toBe(3);
      expect(feedAsks).toBe(2);
      await t.ownerSql`delete from notification`;
      // Ten minutes of refused requests, flickering back for a pass now and then.
      const start = clock;
      let i = 0;
      const pausedSeen = new Set<string>();
      while (clock - start < 10 * 60_000) {
        quoteError = i % 20 === 19 ? undefined : new AlpacaRateLimitError(undefined);
        clock += 5_000;
        await pass();
        for (const r of runs)
          if ((await runtimeStatus(r.runtimeId))?.status === 'paused') pausedSeen.add(r.runtimeId);
        i++;
      }
      // The stale-price guard still pauses every strategy on the feed.
      expect(pausedSeen.size).toBe(3);
      // Prices come back for good: strategies resume, incidents close themselves.
      quoteError = undefined;
      for (let k = 0; k < 30; k++) {
        clock += 5_000;
        await pass();
      }
      for (const r of runs) expect((await runtimeStatus(r.runtimeId))?.status).toBe('running');
      expect(await incidents()).toEqual([]);
      const closed = await asUser((tx) =>
        tx
          .select()
          .from(schema.executionIncidents)
          .where(eq(schema.executionIncidents.kind, 'stale_data')),
      );
      const mine = closed.filter((c) => runs.some((r) => r.runtimeId === c.runtimeId));
      expect(mine.length).toBeGreaterThan(0);
      for (const c of mine) {
        expect(c.resolvedBy).toBe('system');
        expect(c.resolution).toMatch(/^Closed on its own after \d+ min/);
      }
      const notices = await priceNotices();
      expect(notices.map((n) => n.title).sort()).toEqual(
        [
          'Live prices are missing',
          'Prices are current again',
          'Prices are stale',
          expect.stringMatching(/resumed on its own$/),
        ].sort(),
      );
      expect(notices.length).toBeLessThanOrEqual(4);
      await stopAll();
    },
  );
});

describe('Pause and Unpause by a person (N671, ADR 0185)', () => {
  const dailyAbove = (id: string) => ({
    kind: 'group' as const,
    id: `${id}-g`,
    op: 'and' as const,
    negate: false,
    children: [
      {
        kind: 'comparison' as const,
        id,
        operator: 'gt' as const,
        left: { ...hourly(demoA, `${id}-px`), interval: '1d' as const },
        right: { kind: 'constant' as const, id: `${id}-k`, value: '1' },
      },
    ],
  });

  it('cancels the working order, places nothing while paused, never resumes on its own', async () => {
    clock = T0 + 15 * 86_400_000;
    const def = pairDefinition();
    def.entry.orders = [
      leg('long', {
        legLabel: 'Low bid',
        orderType: 'limit',
        limitPrice: { kind: 'constant', id: 'lp', value: '1' },
        timeInForce: 'gtc',
      }),
    ];
    def.exit.orders = [leg('sell', { legLabel: 'Sell A', side: 'close' })];
    def.risk.priceCollarPct = '100';
    const { strategy, runtimeId } = await startPaper('Paused by hand', def);
    await pass();
    clock += 60_000;
    await pass();
    expect((await orders(runtimeId)).map((o) => o.state)).toEqual(['acknowledged']);
    const cyclesBefore = await cycles(runtimeId);

    const { canceledOrders } = await asUser((tx) => pauseRuntimeByUser(tx, userId, runtimeId));
    expect(canceledOrders).toBe(1);
    // The cancel reaches the broker on the next pass; nothing new is placed, hours later either.
    for (let i = 0; i < 4; i++) {
      clock += 3_600_000;
      await pass();
    }
    expect((await orders(runtimeId)).map((o) => o.state)).toEqual(['canceled']);
    expect((await cycles(runtimeId)).map((c) => c.id)).toEqual(cyclesBefore.map((c) => c.id));
    expect(await runtimeStatus(runtimeId)).toEqual({ status: 'paused', reason: 'Paused by you' });
    // The worker's own resume never lifts a pause by hand.
    expect(await asUser((tx) => resumeRuntime(tx, userId, runtimeId))).toBe(false);

    const paused = await asUser((tx) => getStrategy(tx, strategy.id));
    expect(paused.runs[0]!.pausedByYouAt).toBeInstanceOf(Date);
    expect(paused.runs[0]!.autoResume).toBeNull();
    expect(paused.runHistory.map((h) => [h.kind, h.by.type, h.canceledOrders])).toEqual([
      ['paused', 'person', 1],
      ['started', 'person', null],
    ]);

    await asUser((tx) => unpauseRuntimeByUser(tx, userId, runtimeId));
    expect(await runtimeStatus(runtimeId)).toEqual({ status: 'running', reason: null });
    const back = await asUser((tx) => getStrategy(tx, strategy.id));
    expect(back.displayStatus).toBe('actively_executing');
    expect(back.runs[0]!.pausedByYouAt).toBeNull();
    expect(back.runHistory.map((h) => h.kind)).toEqual(['unpaused', 'paused', 'started']);
    // Same run, same cycles: the continuity Stop + Start would lose.
    expect(back.runs[0]!.runtimeId).toBe(runtimeId);
    expect((await cycles(runtimeId)).map((c) => c.id)).toEqual(cyclesBefore.map((c) => c.id));
    await stopAll();
  });

  it('N672: records who acted, through which surface, and the app with its reason', async () => {
    clock = T0 + 15 * 86_400_000;
    const phone = {
      surface: 'installed_app',
      device: 'phone',
      client: 'Safari on iPhone',
    } as const;
    const desk = { surface: 'web', device: 'desktop', client: 'Chrome on Linux' } as const;
    const def = pairDefinition();
    const { strategy: created, runtimeId } = await startPaper('Actor record', def, desk);

    // The app pauses it (an incident), a person keeps it paused, then unpauses it from the phone.
    await asUser((tx) =>
      openIncident(tx, {
        userId,
        kind: 'repeated_rejects',
        runtimeId,
        summary: 'Three orders in a row were rejected.',
        pause: [runtimeId],
        notify: 'never',
      }),
    );
    clock += 1_000;
    await asUser((tx) => pauseRuntimeByUser(tx, userId, runtimeId, desk));
    await asUser((tx) => unpauseRuntimeByUser(tx, userId, runtimeId, undefined, phone));

    const s = await asUser((tx) => getStrategy(tx, created.id));
    const h = s.runHistory;
    expect(h.map((e) => [e.kind, e.by.type])).toEqual([
      ['unpaused', 'person'],
      ['kept_paused', 'person'],
      ['paused', 'app'],
      ['started', 'person'],
    ]);
    // The app's own pause names its reason.
    expect(h[2]!.reason).toBe('Three orders in a row were rejected.');
    // A person by name, never a bare "You", with the surface they used.
    for (const e of [h[0]!, h[1]!, h[3]!]) {
      expect(e.by.type === 'person' && e.by.name).toBeTruthy();
      expect(e.by.type === 'person' && e.by.name).not.toBe('You');
    }
    expect(h[0]!.by).toMatchObject({ surface: 'Installed app on phone (Safari on iPhone)' });
    expect(h[1]!.by).toMatchObject({ surface: 'Web app on desktop (Chrome on Linux)' });
    expect(h[3]!.by).toMatchObject({ surface: 'Web app on desktop (Chrome on Linux)' });
    expect(h[1]!.reason).toBe('Three orders in a row were rejected.');

    // Stop records the person and surface too.
    await asUser((tx) =>
      stopStrategy(tx, userId, created.id, { rowVersion: s.rowVersion, via: phone }),
    );
    const stopped = await asUser((tx) => getStrategy(tx, created.id));
    expect(stopped.runHistory[0]).toMatchObject({
      kind: 'stopped',
      by: { type: 'person', surface: 'Installed app on phone (Safari on iPhone)' },
    });

    // N684: every entry on the strategy or its run keeps its S number, and the
    // admin Audit log names it by number and name.
    const code = stopped.labNumber;
    expect(code).toMatch(/^S\d{5}-/);
    const entries = await asUser((tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.resourceType, 'strategy'),
            eq(schema.auditEvents.resourceId, created.id),
          ),
        ),
    );
    const runEntries = await asUser((tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.resourceType, 'strategy_runtime'),
            eq(schema.auditEvents.resourceId, runtimeId),
          ),
        ),
    );
    const actions = [...entries, ...runEntries].map((e) => e.action);
    for (const a of [
      'strategy.started',
      'strategy.run_kept_paused',
      'strategy.run_unpaused',
      'strategy.stopped',
      'runtime.auto_paused',
      'runtime.resumed',
    ]) {
      expect(actions).toContain(a);
    }
    for (const e of [...entries, ...runEntries]) {
      expect(e.context).toMatchObject({ strategyCode: code });
    }
    expect(await setPlatformAdmin(t.owner.db, t.auth.db, 'runner@example.test', true)).toEqual({
      userId,
      changed: true,
    });
    try {
      const log = await asUser((tx) => adminAuditEvents(tx, { action: 'strategy.', limit: 500 }));
      const mine = log.filter((e) => e.resourceId === created.id);
      expect(mine.length).toBeGreaterThan(0);
      for (const e of mine) expect(e.strategyLabel).toBe(`${code} Actor record`);
      const run = (
        await asUser((tx) => adminAuditEvents(tx, { action: 'runtime.', limit: 500 }))
      ).filter((e) => e.resourceId === runtimeId);
      expect(run.length).toBeGreaterThan(0);
      for (const e of run) expect(e.strategyLabel).toBe(`${code} Actor record`);
    } finally {
      await setPlatformAdmin(t.owner.db, t.auth.db, 'runner@example.test', false);
    }
  });

  it('skips a close that fell inside the pause: no catch-up after Unpause', async () => {
    // Wednesday 2026-11-04, 10:31 New York: start and pause before any pass.
    clock = Date.parse('2026-11-04T15:31:00Z');
    const def = pairDefinition();
    def.entry.condition = dailyAbove('in');
    def.exit.condition = never();
    def.entry.schedule = { which: 'every', bar: '1d', days: 'daily' };
    const { runtimeId } = await startPaper('Skip while paused', def);
    await asUser((tx) => pauseRuntimeByUser(tx, userId, runtimeId));
    await pass();
    clock = Date.parse('2026-11-04T21:05:00Z'); // the close is in: a decision moment while paused
    await pass();
    expect(await cycles(runtimeId)).toEqual([]);

    clock = Date.parse('2026-11-05T14:31:00Z'); // Thursday morning: Unpause
    await asUser((tx) => unpauseRuntimeByUser(tx, userId, runtimeId, new Date(clock)));
    await pass();
    clock += 3_600_000;
    await pass();
    // Wednesday's close was skipped, not decided late.
    expect(await cycles(runtimeId)).toEqual([]);
    expect(await orders(runtimeId)).toEqual([]);

    clock = Date.parse('2026-11-05T21:05:00Z'); // Thursday's close: the next decision moment
    await pass();
    expect(await cycles(runtimeId)).toHaveLength(1);
    await stopAll();
  });

  it('Stop stays available while paused by hand', async () => {
    clock = T0 + 16 * 86_400_000;
    const { strategy, runtimeId } = await startPaper('Stop while paused', pairDefinition());
    await asUser((tx) => pauseRuntimeByUser(tx, userId, runtimeId));
    await asUser((tx) =>
      stopStrategy(tx, userId, strategy.id, { rowVersion: strategy.rowVersion }),
    );
    expect((await runtimeStatus(runtimeId))!.status).toBe('stopped');
    await stopAll();
  });
});
