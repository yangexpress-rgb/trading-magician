import {
  DEFAULT_BACKTEST_INPUTS,
  loadData,
  planMachineSeries,
  simulateMachine,
  type InstrumentRef,
} from '@tm/backtest';
import {
  claimRuntimes,
  confirmMachineStart,
  createStrategy,
  eq,
  getBacktest,
  getExecutionStatus,
  getStrategy,
  listNotifications,
  listStrategies,
  listCloseDecisions,
  listTransitions,
  machineRunState,
  pauseRuntime,
  requestCancel,
  provisionWorkspace,
  resumeRuntime,
  schema,
  startBacktest,
  startStrategy,
  updateStrategy,
  validateStoredStrategy,
  withTenant,
  type MachineRunState,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import {
  DEFAULT_MACHINE_EXECUTION,
  DEFAULT_MACHINE_RISK,
  nyDate,
  type MachineDefinition,
} from '@tm/domain';
import { createDemoHistoryProvider, createDemoLiveFeed } from '@tm/market-data';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processNextRun } from '../src/backtests';
import { KEEP_CLOSES } from '../src/machine-runtime';
import { createRuntimeCaches, runRuntimePass, type RuntimeWorkerOptions } from '../src/runtime';

/**
 * A state machine on paper (state-machine brief v1.4 §2.3–§2.4, §2.8, §2.9;
 * ADR 0124 P3a): the Start replay, the confirmation, the Start rebalance at
 * the open, a switch that sells first and buys from the cash left, no drift
 * repair, a paused run that keeps deciding, the shared-account warning, and
 * A6: the paper path equals the back test's.
 */

let t: TestDatabase;
let userId: string;
let demoA: string;
let demoB: string;
let account: string;
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
const asUser = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

/** Test hook: DEMO-A daily closes replaced, by session date, to force a switch. */
const dailyCloses = new Map<string, string>();
let clock = 0;
const caches = createRuntimeCaches(async () => ({ ids: [], warnings: [] }));

const history = (now: () => Date) => {
  const demo = createDemoHistoryProvider({ now });
  return {
    ...demo,
    getBars: async (req: Parameters<typeof demo.getBars>[0]) => {
      const series = await demo.getBars(req);
      if (req.interval !== '1d' || req.instrumentId !== demoA || dailyCloses.size === 0)
        return series;
      return {
        ...series,
        bars: series.bars.map((b) => {
          const close = dailyCloses.get(nyDate(b.end));
          return close === undefined ? b : { ...b, close: new Decimal(close) };
        }),
      };
    },
  };
};

const options = (): RuntimeWorkerOptions => ({
  db: t.app.db,
  caches,
  workerId: 'machine-worker',
  history,
  quotes: (now) => createDemoLiveFeed({ now }),
  now: () => new Date(clock),
  logger: quiet,
});

async function pass() {
  const claimed = await claimRuntimes(t.app.db, 'machine-worker', { leaseSeconds: 30, limit: 10 });
  for (const c of claimed) await runRuntimePass(options(), c.runtimeId, c.userId);
  return claimed.length;
}

/**
 * DEMO-A's daily close against its 20-day average picks the state: 3% or more
 * below it is DEFENSIVE (half DEMO-B), held for at least 3 days by the stay
 * row; otherwise the fallback, INVESTED (DEMO-A 99%).
 */
function machine(): MachineDefinition {
  const g = (id: string, ...children: unknown[]) => ({
    kind: 'group' as const,
    id,
    op: 'and' as const,
    negate: false,
    children: children as never[],
  });
  return {
    form: 'state_machine',
    machineVersion: 1,
    trade: { kind: 'signals', instrumentIds: [demoA] },
    machine: {
      states: [
        { id: 'INVESTED', name: 'Invested', targets: [{ instrumentId: demoA, weightPct: '99' }] },
        { id: 'DEFENSIVE', name: 'Defensive', targets: [{ instrumentId: demoB, weightPct: '50' }] },
      ],
      rows: [
        {
          id: 'r1',
          outcome: { kind: 'go', stateId: 'DEFENSIVE' },
          condition: g('g1', {
            kind: 'comparison',
            id: 'c1',
            left: {
              kind: 'metric',
              id: 'm1',
              metric: 'ma_distance',
              params: { period: 20 },
              instrumentId: demoA,
            },
            operator: 'lte',
            right: { kind: 'constant', id: 'k1', value: '-0.03' },
          }),
        },
        {
          id: 'r2',
          outcome: { kind: 'stay' },
          condition: g(
            'g2',
            { kind: 'state_is', id: 's2', which: 'current', stateIds: ['DEFENSIVE'] },
            {
              kind: 'comparison',
              id: 'c2',
              left: { kind: 'days_in_state', id: 'd2' },
              operator: 'lt',
              right: { kind: 'constant', id: 'k2', value: '3' },
            },
          ),
        },
        { id: 'r3', outcome: { kind: 'go', stateId: 'INVESTED' } },
      ],
    },
    execution: { ...DEFAULT_MACHINE_EXECUTION },
    risk: { ...DEFAULT_MACHINE_RISK },
  };
}

async function startMachine(name: string, def = machine(), startingCapital?: string) {
  return asUser(async (tx) => {
    let s = await createStrategy(tx, userId, { name, definition: def });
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
      ...(startingCapital ? { startingCapital } : {}),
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
    )[0]!.state as { machine?: MachineRunState }
  ).machine;

const orders = (runtimeId: string) =>
  asUser((tx) =>
    tx
      .select({
        id: schema.orderIntents.id,
        phase: schema.orderIntents.phase,
        label: schema.orderIntents.legLabel,
        direction: schema.orderIntents.direction,
        quantity: schema.orderIntents.quantity,
        instrumentId: schema.orderIntents.instrumentId,
        state: schema.brokerOrders.state,
        cycleId: schema.orderIntents.cycleId,
        createdAt: schema.orderIntents.createdAt,
      })
      .from(schema.orderIntents)
      .innerJoin(schema.brokerOrders, eq(schema.brokerOrders.intentId, schema.orderIntents.id))
      .where(eq(schema.orderIntents.runtimeId, runtimeId))
      .orderBy(schema.orderIntents.createdAt),
  );

const stopAll = () =>
  t.ownerSql`update strategy_runtime set status = 'stopped', stopped_at = now() where status <> 'stopped'`;

/** New York 16:30 on a session date: after its daily bar closed. */
const afterClose = (date: string) => Date.parse(`${date}T20:30:00Z`);
/** New York 9:35 on a session date. */
const afterOpen = (date: string) => Date.parse(`${date}T13:35:00Z`);

beforeAll(async () => {
  t = await createTestDatabase();
  const [user] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'Machine', email: 'machine@example.test' })
    .returning({ id: schema.users.id });
  userId = user!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Machine' });
  await t.owner.db.update(schema.entitlements).set({ overrides: { activeStrategies: 100 } });
  const rows = await t.owner.db.select().from(schema.instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  demoB = rows.find((r) => r.symbol === 'DEMO-B')!.id;
  account = (await asUser((tx) => tx.select().from(schema.tradingAccounts)))[0]!.id;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

// Lifecycle tests play many worker passes over several simulated days; under CI
// load (db, worker and web suites at once) they take 2 to 5 s, so the 5 s default
// is no budget for them (CI run 46298984112). Their assertions are unchanged.
const LIFECYCLE = { timeout: 30_000 };

describe('state machine on paper (ADR 0124 P3a)', LIFECYCLE, () => {
  it('saves and reads back as a state machine, with a carrier for the rules readers', async () => {
    const s = await asUser((tx) =>
      createStrategy(tx, userId, { name: 'Saved', definition: machine() }),
    );
    expect(s.form).toBe('state_machine');
    expect(s.machine?.machine.states.map((x) => x.id)).toEqual(['INVESTED', 'DEFENSIVE']);
    expect(s.definition.entry.orders).toEqual([]);
    expect(s.labNumber).toMatch(/-SD$/);
    // A rules document is never saved over a state machine.
    await expect(
      asUser((tx) =>
        updateStrategy(tx, userId, s.id, { rowVersion: s.rowVersion, definition: s.definition }),
      ),
    ).rejects.toThrow(/state-machine strategy/);
    const again = await asUser((tx) => getStrategy(tx, s.id));
    expect(again.machine).toEqual(s.machine);
  });

  it('replays at Start with no orders, then trades only once confirmed (§2.9)', async () => {
    clock = afterClose('2026-10-06');
    const { runtimeId } = await startMachine('Replay');
    expect(await pass()).toBe(1);
    const m = await runState(runtimeId);
    expect(m?.start.on).toBe('2015-01-02');
    expect(m?.lastDecidedOn).toBe('2026-10-06');
    expect(m?.proposal?.stateId).toBeDefined();
    expect(await orders(runtimeId)).toEqual([]);
    // N619: the replay keeps its newest closes in full, newest first; each names
    // the rows tested from the top up to the one that decided, with their checks.
    const kept = await asUser((tx) => listCloseDecisions(tx, runtimeId));
    expect(kept).toHaveLength(KEEP_CLOSES);
    expect(kept[0]!.on).toBe('2026-10-06');
    expect(kept[0]!.stateId).toBe(m!.proposal!.stateId);
    for (const d of kept) {
      expect(d.rows.length).toBeGreaterThan(0);
      if (d.rowId) expect(d.rows.at(-1)!.rowId).toBe(d.rowId);
      expect(d.rows.slice(0, -1).every((r) => r.truth === false)).toBe(true);
      // N652: each reading keeps its source: when it was decided, and for each
      // series the rows read, the feed that gave it and the last bar read.
      expect(d.provenance?.decidedAt).toBe(new Date(clock).toISOString());
      expect(d.provenance?.series.length).toBeGreaterThan(0);
      for (const s of d.provenance!.series) {
        expect(s.symbol).toBe('DEMO-A');
        expect(s.interval).toBe('1d');
        expect(s.feed?.name).toBeTruthy();
        expect(s.bar?.end.slice(0, 10)).toBe(d.on);
      }
    }
    const notes = await asUser((tx) => listNotifications(tx, { limit: 50 }));
    expect(notes.notifications.some((n) => n.title.includes('replay done'))).toBe(true);

    // A6: the replayed path is the back test's path over the same bars.
    const def = machine();
    const inputs = {
      interval: '1d' as const,
      adjustment: 'split_and_dividend' as const,
      initialCapital: '100000',
      slippageBps: '0',
      commissionPerShare: '0',
      commissionMin: '0',
      maxVolumePct: '100',
      borrowRatePct: '0',
      from: '2015-01-02',
      to: '2026-10-06',
    };
    const refs = new Map<string, InstrumentRef>([
      [demoA, { symbol: 'DEMO-A', assetClass: 'etf', lotSize: '1' }],
      [demoB, { symbol: 'DEMO-B', assetClass: 'etf', lotSize: '1' }],
    ]);
    const data = await loadData(
      history(() => new Date(clock)),
      planMachineSeries(def, inputs),
      refs,
    );
    const bt = simulateMachine({ definition: def, instruments: refs, inputs, data });
    const btSwitches = bt
      .machine!.transitions.filter((x) => x.kind === 'switch')
      .map((x) => [x.on, x.fromStateId, x.toStateId]);
    expect(m!.switches.map((s) => [s.on, s.fromStateId, s.toStateId])).toEqual(btSwitches);
    expect(btSwitches.length).toBeGreaterThan(5);
    expect(m!.proposal!.stateId).toBe(bt.machine!.finalStateId);

    // Confirmed: the Start rebalance is placed, held for the open by the collar.
    await asUser((tx) => confirmMachineStart(tx, runtimeId, new Date(clock)));
    await pass();
    let o = await orders(runtimeId);
    expect(o.length).toBeGreaterThan(0);
    expect(o.every((x) => x.direction === 'buy' && x.state === 'ready')).toBe(true);
    const [start] = await asUser((tx) => listTransitions(tx, runtimeId));
    expect(start).toMatchObject({ seq: 1, kind: 'start', outcome: 'rebalancing' });
    // N523: the Start row keeps how the replay entered its state, as the back
    // test's record of that same switch has it (row and checks with values).
    const entering = bt.machine!.transitions.filter((x) => x.kind === 'switch').at(-1)!;
    expect(start!.rowId).toBeNull();
    expect(start!.why).toEqual([]);
    expect(start!.entered).toEqual({
      on: entering.on,
      fromStateId: entering.fromStateId,
      rowId: entering.rowId,
      why: JSON.parse(JSON.stringify(entering.why)),
    });
    expect(start!.entered!.rowId).not.toBeNull();

    // At the open it goes out and fills; then the transition is done.
    clock = afterOpen('2026-10-07');
    await pass();
    clock += 5_000;
    await pass();
    clock += 5_000;
    await pass();
    o = await orders(runtimeId);
    expect(o.every((x) => x.state === 'filled')).toBe(true);
    const [done] = await asUser((tx) => listTransitions(tx, runtimeId));
    expect(done!.outcome).toBe('done');
    expect(done!.completedOn).toBe('2026-10-07');

    // No drift repair: later closes in the same state place nothing.
    const before = o.length;
    for (const d of ['2026-10-07', '2026-10-08']) {
      clock = afterClose(d);
      await pass();
    }
    const m2 = await runState(runtimeId);
    if (m2!.switches.length === m!.switches.length)
      expect(await orders(runtimeId)).toHaveLength(before);
    await stopAll();
  }, 120_000);

  it('shows Awaiting confirmation to start until Confirm Start, then Actively executing (N462)', async () => {
    clock = afterClose('2026-10-06');
    const { strategy, runtimeId } = await startMachine('Awaiting');
    const shown = async () => {
      const s = await asUser((tx) => getStrategy(tx, strategy.id));
      const listed = (await asUser((tx) => listStrategies(tx, { search: 'Awaiting' }))).items;
      const awaiting = await asUser((tx) =>
        listStrategies(tx, { statuses: ['awaiting_confirmation'] }),
      );
      const executing = await asUser((tx) =>
        listStrategies(tx, { statuses: ['actively_executing'] }),
      );
      const runtime = (await asUser((tx) => getExecutionStatus(tx))).runtimes.find(
        (r) => r.id === runtimeId,
      );
      return {
        detail: s.displayStatus,
        run: s.runs[0]?.awaitingConfirmation,
        list: listed.find((x) => x.id === strategy.id)?.displayStatus,
        inAwaiting: awaiting.items.some((x) => x.id === strategy.id),
        inExecuting: executing.items.some((x) => x.id === strategy.id),
        orders: runtime?.awaitingConfirmation,
      };
    };
    const waiting = {
      detail: 'awaiting_confirmation',
      run: true,
      list: 'awaiting_confirmation',
      inAwaiting: true,
      inExecuting: false,
      orders: true,
    };
    // Started, before the replay's first pass: nothing trades yet.
    expect(await shown()).toEqual(waiting);
    // Replayed, the proposal shown: still waiting, and no order placed.
    await pass();
    expect(await orders(runtimeId)).toEqual([]);
    expect(await shown()).toEqual(waiting);

    // Confirmed: Actively executing, and the Start rebalance goes out as before.
    await asUser((tx) => confirmMachineStart(tx, runtimeId, new Date(clock)));
    expect(await shown()).toEqual({
      detail: 'actively_executing',
      run: false,
      list: 'actively_executing',
      inAwaiting: false,
      inExecuting: true,
      orders: false,
    });
    await pass();
    expect((await orders(runtimeId)).length).toBeGreaterThan(0);
    await stopAll();
  }, 120_000);

  it('on a switch sells first, then buys from the cash the sells left (§2.3)', async () => {
    clock = afterClose('2026-10-06');
    const { runtimeId } = await startMachine('Switch');
    await pass();
    const m = await runState(runtimeId);
    await asUser((tx) => confirmMachineStart(tx, runtimeId, new Date(clock)));
    await pass();
    clock = afterOpen('2026-10-07');
    for (let i = 0; i < 3; i++) {
      await pass();
      clock += 5_000;
    }
    const startState = m!.proposal!.stateId;
    // Force INVESTED → DEFENSIVE at the close of 2026-10-08: DEMO-A 20% down.
    if (startState !== 'INVESTED') return;
    dailyCloses.set('2026-10-08', '1');
    clock = afterClose('2026-10-08');
    await pass();
    let o = await orders(runtimeId);
    const sells = o.filter((x) => x.direction === 'sell');
    expect(sells).toHaveLength(1);
    expect(sells[0]).toMatchObject({ instrumentId: demoA, phase: 'exit' });
    expect(o.filter((x) => x.direction === 'buy' && x.instrumentId === demoB)).toHaveLength(0);
    // N754: the sell decided on Oct 8's close records that close ($1) as its
    // reference, with the feed's last trade beside it.
    const [sellRef] = await asUser((tx) =>
      tx
        .select({
          price: schema.orderIntents.referencePrice,
          detail: schema.orderIntents.referenceDetail,
        })
        .from(schema.orderIntents)
        .where(eq(schema.orderIntents.id, sells[0]!.id)),
    );
    expect(Number(sellRef!.price)).toBe(1);
    expect(sellRef!.detail).toMatchObject({
      basis: 'session_close',
      session: '2026-10-08',
      lastTrade: { price: expect.any(String) },
    });
    const transitions = await asUser((tx) => listTransitions(tx, runtimeId));
    expect(transitions.at(-1)).toMatchObject({
      kind: 'switch',
      fromStateId: 'INVESTED',
      toStateId: 'DEFENSIVE',
      rowId: 'r1',
      outcome: 'rebalancing',
    });
    expect(transitions.at(-1)!.why.length).toBeGreaterThan(0);

    // The sell fills at the open; only then does the buy go, sized from that cash.
    clock = afterOpen('2026-10-09');
    for (let i = 0; i < 4; i++) {
      await pass();
      clock += 5_000;
    }
    o = await orders(runtimeId);
    const buyB = o.filter((x) => x.direction === 'buy' && x.instrumentId === demoB);
    expect(buyB).toHaveLength(1);
    expect(o.find((x) => x.direction === 'sell')!.createdAt < buyB[0]!.createdAt).toBe(true);
    expect(o.every((x) => x.state === 'filled')).toBe(true);
    expect((await asUser((tx) => listTransitions(tx, runtimeId))).at(-1)!.outcome).toBe('done');
    dailyCloses.clear();
    await stopAll();
  }, 120_000);

  it('an unfinished attempt opens an incident and a notice the same day, with holdings vs target and the next attempt (N647)', async () => {
    clock = afterClose('2026-10-06');
    const { runtimeId } = await startMachine('Unfinished');
    await pass();
    await asUser((tx) => confirmMachineStart(tx, runtimeId, new Date(clock)));
    await pass();
    // The Start orders, queued for the open, are canceled before they are sent.
    const queued = await orders(runtimeId);
    expect(queued.length).toBeGreaterThan(0);
    const intents = await asUser((tx) =>
      tx
        .select({ id: schema.orderIntents.id })
        .from(schema.orderIntents)
        .where(eq(schema.orderIntents.runtimeId, runtimeId)),
    );
    for (const i of intents) await asUser((tx) => requestCancel(tx, i.id, 'user', 'test'));

    const incidents = () =>
      t.owner.db
        .select()
        .from(schema.executionIncidents)
        .where(eq(schema.executionIncidents.runtimeId, runtimeId));
    clock = afterOpen('2026-10-07');
    for (let i = 0; i < 3; i++) {
      await pass();
      clock += 5_000;
    }
    let open = await incidents();
    expect(open).toHaveLength(1);
    expect(open[0]!.resolvedAt).toBeNull();
    expect(open[0]!.summary).toContain('Attempt 1 to move to');
    expect(open[0]!.summary).toContain('vs target');
    expect(open[0]!.summary).toContain(
      'Next attempt (attempt 2): placed once the close of Wed Oct 7 is decided, sent at the open on Thu Oct 8, 9:30 AM ET.',
    );
    const notes = await asUser((tx) => listNotifications(tx, { limit: 100 }));
    expect(
      notes.notifications.filter((n) => n.title.includes('State-machine rebalance unfinished')),
    ).toHaveLength(1);
    expect((await asUser((tx) => listTransitions(tx, runtimeId))).at(-1)).toMatchObject({
      outcome: 'incomplete',
      rounds: 1,
    });

    // Attempt 2 is placed after the close and fills at the next open: the move is done
    // and the incident closes on its own.
    clock = afterClose('2026-10-07');
    await pass();
    clock = afterOpen('2026-10-08');
    for (let i = 0; i < 4; i++) {
      await pass();
      clock += 5_000;
    }
    expect((await asUser((tx) => listTransitions(tx, runtimeId))).at(-1)).toMatchObject({
      outcome: 'done',
      rounds: 2,
    });
    open = await incidents();
    expect(open).toHaveLength(1);
    expect(open[0]!.resolvedAt).not.toBeNull();
    await stopAll();
  }, 120_000);

  it("sizes the Start proposal and rebalance from the run's own starting capital (N400)", async () => {
    const startBuys = async (capital?: string) => {
      clock = afterClose('2026-10-06');
      const { runtimeId } = await startMachine(
        `Capital ${capital ?? 'default'}`,
        machine(),
        capital,
      );
      await pass();
      // Before confirmation: the proposal the run view shows is sized on this run's
      // capital, and nothing is placed yet.
      const proposal = (await asUser((tx) => machineRunState(tx, runtimeId)))?.proposal;
      expect(proposal).toBeDefined();
      expect(await orders(runtimeId)).toEqual([]);
      const proposed = proposal!.legs
        .filter((l) => l.side === 'buy')
        .reduce((sum, l) => sum + Number(l.quantity), 0);
      await asUser((tx) => confirmMachineStart(tx, runtimeId, new Date(clock)));
      await pass();
      const [row] = await asUser((tx) =>
        tx
          .select({ startingCapital: schema.strategyRuntimes.startingCapital })
          .from(schema.strategyRuntimes)
          .where(eq(schema.strategyRuntimes.id, runtimeId)),
      );
      const quantity = (await orders(runtimeId))
        .filter((o) => o.direction === 'buy')
        .reduce((sum, o) => sum + Number(o.quantity), 0);
      await stopAll();
      return { stored: row!.startingCapital, quantity, equity: proposal!.equity, proposed };
    };
    const small = await startBuys();
    const large = await startBuys('50000');
    // Start's default is $10,000; the amount chosen is kept on the run.
    expect(small.stored).toBe('10000');
    expect(large.stored).toBe('50000');
    expect(small.quantity).toBeGreaterThan(0);
    // The proposal shown before confirmation: "Sized on equity of" the chosen amount, an
    // empty book at Start, and the same buys the confirmed Start then places.
    expect(small.equity).toBe('10000');
    expect(large.equity).toBe('50000');
    expect(small.proposed).toBe(small.quantity);
    expect(large.proposed).toBe(large.quantity);
    expect(large.proposed / small.proposed).toBeGreaterThan(4.8);
    expect(large.proposed / small.proposed).toBeLessThan(5.2);
    // Same state, same prices: five times the capital buys about five times the shares.
    expect(large.quantity / small.quantity).toBeGreaterThan(4.8);
    expect(large.quantity / small.quantity).toBeLessThan(5.2);
  }, 120_000);

  it('a paused run keeps deciding and places nothing until it runs again', async () => {
    clock = afterClose('2026-10-06');
    const { runtimeId } = await startMachine('Paused');
    await pass();
    await asUser((tx) => confirmMachineStart(tx, runtimeId, new Date(clock)));
    await asUser((tx) => pauseRuntime(tx, runtimeId, 'test pause'));
    await pass();
    clock = afterClose('2026-10-07');
    await pass();
    expect((await runState(runtimeId))?.lastDecidedOn).toBe('2026-10-07');
    expect(await orders(runtimeId)).toEqual([]);
    await asUser((tx) => resumeRuntime(tx, userId, runtimeId));
    await pass();
    const m = await runState(runtimeId);
    if (m!.proposal!.legs.length > 0) expect((await orders(runtimeId)).length).toBeGreaterThan(0);
    await stopAll();
  }, 120_000);

  it('warns at Start when another run on the account trades its instruments (§2.8)', async () => {
    clock = afterClose('2026-10-06');
    await startMachine('First');
    const second = await asUser((tx) =>
      createStrategy(tx, userId, { name: 'Second', definition: machine() }),
    );
    const { validation } = await asUser((tx) => validateStoredStrategy(tx, second.id, account));
    expect(validation.warnings.map((w) => w.code)).toContain('machine_shared_account');
    // Without an account (the builder's check) there is nothing to compare with.
    const plain = await asUser((tx) => validateStoredStrategy(tx, second.id));
    expect(plain.validation.warnings.map((w) => w.code)).not.toContain('machine_shared_account');
    await stopAll();
  }, 60_000);

  it('back tests in the app with the machine engine (ADR 0124 P3b)', async () => {
    const s = await asUser((tx) =>
      createStrategy(tx, userId, { name: 'Machine back test', definition: machine() }),
    );
    const inputs = { ...DEFAULT_BACKTEST_INPUTS, from: '2025-01-02', to: '2026-09-30' };
    // More than 11 years is refused (N708), and so are member picks.
    await expect(
      asUser((tx) => startBacktest(tx, userId, s.id, { ...inputs, from: '2015-01-02' })),
    ).rejects.toThrow(/inputs need attention/);
    const run = await asUser((tx) => startBacktest(tx, userId, s.id, inputs));
    const provider = createDemoHistoryProvider({ now: () => new Date('2026-10-02T21:00:00Z') });
    expect(
      await processNextRun({ db: t.app.db, provider, workerId: 'bt', logger: quiet as never }),
    ).toBe('completed');
    const done = await asUser((tx) => getBacktest(tx, run.id));
    expect(done.status).toBe('completed');
    expect(done.engineVersion).toBe('machine@1');
    const report = done.result?.machine;
    expect(report?.states.map((x) => x.id)).toEqual(['INVESTED', 'DEFENSIVE']);
    expect(report?.transitions[0]?.kind).toBe('start');
    expect(report?.stays.length).toBeGreaterThan(0);
    // The stored result is the engine's own, over the same bars.
    const def = machine();
    const ids = [demoA, demoB];
    const refs = new Map<string, InstrumentRef>(
      ids.map((id) => [
        id,
        { symbol: id === demoA ? 'DEMO-A' : 'DEMO-B', assetClass: 'stock', lotSize: '1' },
      ]),
    );
    const fitted = done.inputs;
    const data = await loadData(provider, planMachineSeries(def, fitted), refs);
    const direct = simulateMachine({ definition: def, instruments: refs, inputs: fitted, data });
    expect(report?.transitions.map((x) => [x.on, x.toStateId])).toEqual(
      direct.machine?.transitions.map((x) => [x.on, x.toStateId]),
    );
  });
});
