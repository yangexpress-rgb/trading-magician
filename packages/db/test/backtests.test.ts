import { readFileSync } from 'node:fs';
import { DEFAULT_BACKTEST_INPUTS, ENGINE_VERSION, type BacktestResult } from '@tm/backtest';
import {
  bracketProfile,
  CONTEXT_INSTRUMENT_ID,
  createDefinition,
  newWheelDefinition,
  type StrategyDefinition,
} from '@tm/domain';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  cancelBacktest,
  claimBacktestRun,
  completeRun,
  failRun,
  fitInputs,
  getBacktest,
  heartbeatRun,
  latestCompletedBacktest,
  listBacktests,
  listBacktestPositions,
  listBacktestTrace,
  listBacktestTrades,
  loadRunWork,
  recordRunner,
  renewLease,
  startBacktest,
} from '../src/backtests';
import type { Transaction } from '../src/client';
import { provisionWorkspace } from '../src/provision';
import {
  auditEvents,
  backtestRuns,
  entitlements,
  instruments,
  tradingAccounts,
  users,
} from '../src/schema';
import {
  createStrategy,
  duplicateStrategy,
  getStrategy,
  listStrategies,
  pinDraftVersion,
  startStrategy,
  StrategyError,
  updateStrategy,
  validateStoredStrategy,
} from '../src/strategies';
import {
  copiedFromOf,
  failTriesOf,
  insertWhatIf,
  listTries,
  recordStudyTry,
  scoreTriesOf,
} from '../src/strategy-tries';
import { saveMarketComparison } from '../src/market-comparison';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

let t: TestDatabase;
let userA: string;
let userB: string;
let demoA: string;
let accountA: string;

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const asA = <T>(fn: (tx: Transaction) => Promise<T>) => as(userA, fn);
// A back test runs at the strategy's own initial capital, $10,000 by default (N537, ADR 0148).
const inputs = {
  ...DEFAULT_BACKTEST_INPUTS,
  initialCapital: '10000',
  from: '2024-01-02',
  to: '2024-06-28',
};
const QUEUE = { leaseSeconds: 30, maxAttempts: 2 };

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert failed');
  return row.id;
}

async function expectStrategyError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, `expected ${code}`).toBeInstanceOf(StrategyError);
  expect((error as StrategyError).code).toBe(code);
  return error as StrategyError;
}

function readyDefinition(): StrategyDefinition {
  const def = createDefinition();
  const px = {
    kind: 'market' as const,
    instrumentId: demoA,
    field: 'close' as const,
    interval: '1d' as const,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
    offset: 0,
  };
  def.entry.condition.children = [
    {
      kind: 'comparison',
      id: 'entry',
      operator: 'gt',
      left: { ...px, id: 'p1' },
      right: { kind: 'constant', id: 'k1', value: '100' },
    },
  ];
  def.exit.condition.children = [
    {
      kind: 'comparison',
      id: 'exit',
      operator: 'lt',
      left: { ...px, id: 'p2' },
      right: { kind: 'constant', id: 'k2', value: '95' },
    },
  ];
  const leg = {
    instrumentId: demoA,
    accountId: accountA,
    quantity: { type: 'units' as const, value: '10', rounding: 'down' as const },
    orderType: 'market' as const,
    timeInForce: 'day' as const,
    timing: { mode: 'immediate' as const },
  };
  def.entry.orders = [{ id: 'buy', legLabel: 'Buy A', side: 'buy', ...leg }];
  def.exit.orders = [{ id: 'sell', legLabel: 'Sell A', side: 'sell', ...leg }];
  return def;
}

const newStrategy = (name = 'Tested') =>
  asA((tx) => createStrategy(tx, userA, { name, definition: readyDefinition() }));

function fakeResult(): BacktestResult {
  return {
    engineVersion: ENGINE_VERSION,
    dataVersions: ['demo-history@1'],
    assumptions: ['Results are estimates, not guarantees'],
    sharpeMethod: 'test',
    metrics: {
      initialCapital: '100000',
      finalEquity: '100010',
      netReturnPct: '0.01',
      grossReturnPct: '0.01',
      maxDrawdownPct: '0',
      winRatePct: '100',
      profitFactor: null,
      sharpe: null,
      cycles: 1,
      closedCycles: 1,
      orders: 2,
      fills: 2,
      commission: '0',
      slippage: '0',
      borrow: '0',
      averageExposurePct: '1',
    },
    equity: [],
    trades: [
      {
        cycle: 1,
        status: 'closed',
        entryTime: '2024-01-03T14:30:00.000Z',
        exitTime: '2024-01-05T14:30:00.000Z',
        legs: [],
        grossPnl: '10',
        costs: '0',
        netPnl: '10',
        returnPct: '1',
      },
    ],
    fills: [],
    contributions: [],
    warnings: [],
  };
}

/** Clears every run so each test starts with an empty queue. */
async function clearQueue() {
  await t.ownerSql`delete from backtest_run`;
}

/** Makes a running run's lease look expired. */
async function expireLease(runId: string) {
  await t.ownerSql`update backtest_run set lease_expires_at = now() - interval '1 second' where id = ${runId}`;
}

beforeAll(async () => {
  t = await createTestDatabase();
  userA = await createUser('a@example.test');
  userB = await createUser('b@example.test');
  await provisionWorkspace(t.app.db, { userId: userA, displayName: 'A' });
  await provisionWorkspace(t.app.db, { userId: userB, displayName: 'B' });
  const rows = await t.owner.db.select().from(instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  accountA = (await asA((tx) => tx.select().from(tradingAccounts)))[0]!.id;
  // Room for the queue tests to hold several runs at once.
  await t.owner.db
    .update(entitlements)
    .set({ overrides: { concurrentBacktests: 5, backtestRunsPerDay: 100 } })
    .where(eq(entitlements.userId, userA));
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

beforeEach(clearQueue);

describe('queuing a back test', () => {
  it('pins the draft as a version without disturbing the editor', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    expect(run).toMatchObject({
      strategyId: s.id,
      versionNo: 1,
      definitionHash: s.definitionHash,
      status: 'queued',
      inputs,
      dataSource: 'demo-history',
      metrics: null,
      result: null,
    });
    const after = await asA((tx) => getStrategy(tx, s.id));
    expect(after.rowVersion).toBe(s.rowVersion);
    expect(after.currentVersion?.versionNo).toBe(1);
    expect(after.hasUnpublishedChanges).toBe(false);

    // The same rules reuse version 1; changed rules get version 2.
    const again = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    expect(again.versionNo).toBe(1);
    const def = readyDefinition();
    def.risk.maxOrderNotional = '5000';
    await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: after.rowVersion, definition: def }),
    );
    await clearQueue();
    expect((await asA((tx) => startBacktest(tx, userA, s.id, inputs))).versionNo).toBe(2);
  });

  it('queues a process with a sold leg set (ADR 0132, PB2)', async () => {
    process.env.OPTIONS_TRADING_ENABLED = 'true';
    onTestFinished(() => {
      delete process.env.OPTIONS_TRADING_ENABLED;
    });
    const definition = newWheelDefinition({ underlyingId: demoA, accountId: accountA });
    // A put credit spread: the sold put and a bought put below it, one set.
    const [put] = definition.entry.orders;
    if (!put?.option) throw new Error('The Wheel has a put');
    definition.entry.orders = [
      put,
      {
        ...put,
        id: 'long-put',
        side: 'buy',
        legLabel: 'Buy put',
        option: { ...put.option, strikeRule: { type: 'moneynessPct', pct: 5 } },
      },
    ];
    const block = definition.process?.blocks[0];
    if (!block || !definition.process) throw new Error('The Wheel has a block');
    definition.process.blocks = [
      { ...block, legs: [put.id, 'long-put'], on: { ...block.on, assigned: { kind: 'repeat' } } },
    ];
    const s = await asA((tx) => createStrategy(tx, userA, { name: 'Spread', definition }));
    await clearQueue();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    expect(run.status).toBe('queued');
  });

  it('refuses a strategy with validation errors', async () => {
    const s = await asA((tx) => createStrategy(tx, userA, { name: 'Empty' }));
    const e = await expectStrategyError(
      asA((tx) => startBacktest(tx, userA, s.id, inputs)),
      'transition_blocked',
    );
    expect(e.message).toMatch(/Validation/);
  });

  it('caps concurrent runs per user from the plan', async () => {
    const s = await newStrategy();
    await t.owner.db
      .update(entitlements)
      .set({ overrides: { concurrentBacktests: 2, backtestRunsPerDay: 100 } })
      .where(eq(entitlements.userId, userA));
    try {
      await asA((tx) => startBacktest(tx, userA, s.id, inputs));
      await asA((tx) => startBacktest(tx, userA, s.id, inputs));
      await expect(asA((tx) => startBacktest(tx, userA, s.id, inputs))).rejects.toMatchObject({
        code: 'plan_limit',
        details: { limit: 'concurrentBacktests', allowed: 2, used: 2 },
      });
    } finally {
      await t.owner.db
        .update(entitlements)
        .set({ overrides: { concurrentBacktests: 5, backtestRunsPerDay: 100 } })
        .where(eq(entitlements.userId, userA));
    }
  });

  it('cancels a queued run at once', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    const canceled = await asA((tx) => cancelBacktest(tx, userA, run.id));
    expect(canceled.status).toBe('canceled');
    expect(canceled.finishedAt).not.toBeNull();
    expect(await claimBacktestRun(t.app.db, 'w1', QUEUE)).toBeNull();
    await expectStrategyError(
      asA((tx) => cancelBacktest(tx, userA, run.id)),
      'invalid_state',
    );
  });
});

describe('bracket execution (N1005, ADR 0266)', () => {
  const bracketStrategy = () =>
    asA((tx) =>
      createStrategy(tx, userA, {
        name: 'T04 bracket',
        definition: { ...readyDefinition(), bracket: bracketProfile('scale_out_trail') },
      }),
    );

  it('refuses a back test of an untested shape, before it is queued', async () => {
    const s = await bracketStrategy();
    const before = await t.owner.db.select().from(backtestRuns);
    const e = await expectStrategyError(
      asA((tx) =>
        startBacktest(tx, userA, s.id, { ...inputs, from: '2024-01-02', to: '2024-12-31' }),
      ),
      'invalid_state',
    );
    expect(e.message).toMatch(/Bracket execution is built and tested only for hourly/);
    expect(e.details).toMatchObject({ reason: 'bracket_not_built' });
    expect(await t.owner.db.select().from(backtestRuns)).toHaveLength(before.length);
    // A strategy without it runs as before.
    const plain = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Plain', definition: readyDefinition() }),
    );
    const run = await asA((tx) =>
      startBacktest(tx, userA, plain.id, { ...inputs, from: '2024-01-02', to: '2024-12-31' }),
    );
    expect(run.status).toBe('queued');
    await asA((tx) => cancelBacktest(tx, userA, run.id));
  });

  it('queues a back test of a tested profile on an hourly, long, single-leg strategy', async () => {
    for (const profile of ['frozen_stop', 'scale_out_trail'] as const) {
      const d = readyDefinition();
      d.entry.schedule = { which: 'every', bar: '1h', days: 'daily' };
      d.exit.condition.children = [];
      d.exit.rules = [];
      delete d.risk.trailingStopPct;
      const s = await asA((tx) =>
        createStrategy(tx, userA, {
          name: `Bracket ${profile}`,
          definition: { ...d, bracket: bracketProfile(profile, 'S4') },
        }),
      );
      const run = await asA((tx) =>
        startBacktest(tx, userA, s.id, { ...inputs, from: '2024-01-02', to: '2024-03-29' }),
      );
      expect(run.status).toBe('queued');
      // The stored inputs carry the pinned S4 costs, whatever was asked for.
      expect(run.inputs).toMatchObject({
        commissionPerShare: '0.0035',
        commissionMin: '0',
        slippageBps: '5',
      });
      await asA((tx) => cancelBacktest(tx, userA, run.id));
    }
  });

  it('is refused on the paper and live start paths, not only by validation (I3)', async () => {
    let s = await bracketStrategy();
    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
    );
    for (const mode of ['paper', 'live'] as const) {
      const e = await expectStrategyError(
        asA((tx) =>
          startStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, confirmed: true, mode }),
        ),
        'transition_blocked',
      );
      expect(e.message).toMatch(/back tests only: paper and live can't start/);
      expect(e.details).toMatchObject({ reason: 'bracket_backtest_only' });
    }
  });
});

describe('sealed research years (N1000, ADR 0261)', () => {
  const seal = { family: 'T01–T05 hourly pullback', sealedFrom: '2025-01-01' };
  const sealedStrategy = () =>
    asA((tx) =>
      createStrategy(tx, userA, {
        name: 'T01 sealed',
        definition: { ...readyDefinition(), research: seal },
      }),
    );

  it('refuses a run that reads a sealed day, before it is queued, and its copies too', async () => {
    const s = await sealedStrategy();
    const before = await t.owner.db.select().from(backtestRuns);
    const e = await expectStrategyError(
      asA((tx) =>
        startBacktest(tx, userA, s.id, { ...inputs, from: '2024-10-01', to: '2025-01-01' }),
      ),
      'invalid_state',
    );
    expect(e.message).toMatch(
      /T01–T05 hourly pullback research, whose days from 2025-01-01 are sealed/,
    );
    expect(e.details).toMatchObject({ reason: 'sealed_years' });
    expect(await t.owner.db.select().from(backtestRuns)).toHaveLength(before.length);
    // A copy is a variant of the family: it carries the seal and is held to it.
    const copy = await asA((tx) => duplicateStrategy(tx, userA, s.id));
    expect((copy.definition as StrategyDefinition).research).toEqual(seal);
    await expectStrategyError(
      asA((tx) =>
        startBacktest(tx, userA, copy.id, { ...inputs, from: '2024-10-01', to: '2025-03-31' }),
      ),
      'invalid_state',
    );
    // 2016–2024 runs as before.
    const run = await asA((tx) =>
      startBacktest(tx, userA, s.id, { ...inputs, from: '2024-01-02', to: '2024-12-31' }),
    );
    expect(run.status).toBe('queued');
    await asA((tx) => cancelBacktest(tx, userA, run.id));
  });

  it('keeps the seal on edits: it cannot be removed or moved later, only earlier', async () => {
    const s = await sealedStrategy();
    const def = { ...readyDefinition(), research: seal };
    const unsealed: StrategyDefinition = { ...def };
    delete unsealed.research;
    await expectStrategyError(
      asA((tx) =>
        updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, definition: unsealed }),
      ),
      'invalid_definition',
    );
    await expectStrategyError(
      asA((tx) =>
        updateStrategy(tx, userA, s.id, {
          rowVersion: s.rowVersion,
          definition: { ...def, research: { ...seal, sealedFrom: '2026-01-02' } },
        }),
      ),
      'invalid_definition',
    );
    const earlier = await asA((tx) =>
      updateStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        definition: { ...def, research: { ...seal, sealedFrom: '2024-07-01' } },
      }),
    );
    expect((earlier.definition as StrategyDefinition).research?.sealedFrom).toBe('2024-07-01');
  });
});

describe('run inputs the strategy sets (ADR 0082)', () => {
  it('uses the bars the rules read, whatever the request asked (N233)', async () => {
    const fitted = await asA((tx) =>
      fitInputs(tx, readyDefinition(), { ...inputs, interval: '5m' }),
    );
    expect(fitted.interval).toBe('1d');
    expect(fitted.symbols).toBeUndefined();
  });

  it("refuses a period longer than the strategy's bars allow", async () => {
    const def = readyDefinition();
    const hourly = JSON.parse(JSON.stringify(def).replaceAll('"interval":"1d"', '"interval":"1h"'));
    const error = await expectStrategyError(
      asA((tx) => fitInputs(tx, hourly, { ...inputs, from: '2020-01-03', to: '2024-01-03' })),
      'invalid_definition',
    );
    expect(error.details).toMatchObject([{ path: ['lookback'] }]);
  });

  it('runs 1-minute rules on 1-minute bars; a group tests at most 10 members (N945)', async () => {
    const def = readyDefinition();
    const minute = JSON.parse(
      JSON.stringify(def).replaceAll('"interval":"1d"', '"interval":"1m"'),
    ) as StrategyDefinition;
    const fitted = await asA((tx) =>
      fitInputs(tx, minute, { ...inputs, from: '2025-01-02', to: '2025-03-31' }),
    );
    expect(fitted.interval).toBe('1m');
    const group: StrategyDefinition = {
      ...minute,
      trade: { kind: 'group', universe: { type: 'builtin', id: 'sp500' } },
    };
    const whole = await expectStrategyError(
      asA((tx) => fitInputs(tx, group, { ...inputs, from: '2025-01-02', to: '2025-03-31' })),
      'invalid_definition',
    );
    expect(whole.details).toMatchObject([{ path: ['symbols'] }]);
    const few = await asA((tx) =>
      fitInputs(tx, group, {
        ...inputs,
        from: '2025-01-02',
        to: '2025-03-31',
        symbols: ['AAPL', 'MSFT'],
      }),
    );
    expect(few).toMatchObject({ interval: '1m', symbols: ['AAPL', 'MSFT'] });
  });

  it('keeps only members of the group, and only for a group (N235)', async () => {
    const def = readyDefinition();
    await expectStrategyError(
      asA((tx) => fitInputs(tx, def, { ...inputs, symbols: ['DEMO-A'] })),
      'invalid_definition',
    );
    const sp500: StrategyDefinition = {
      ...def,
      trade: { kind: 'group', universe: { type: 'builtin', id: 'sp500' } },
    };
    const fitted = await asA((tx) =>
      fitInputs(tx, sp500, { ...inputs, symbols: ['aapl', 'MSFT', 'AAPL'] }),
    );
    expect(fitted.symbols).toEqual(['AAPL', 'MSFT']);
    const outside = await expectStrategyError(
      asA((tx) => fitInputs(tx, sp500, { ...inputs, symbols: ['AAPL', 'DEMO-A'] })),
      'invalid_definition',
    );
    expect(outside.message).toBe('Some back test inputs need attention');
    expect(outside.details).toMatchObject([
      { path: ['symbols'], message: "Not in this strategy's group: DEMO-A" },
    ]);
    const list: StrategyDefinition = {
      ...def,
      trade: { kind: 'group', universe: { type: 'list', instrumentIds: [demoA] } },
    };
    expect(
      (await asA((tx) => fitInputs(tx, list, { ...inputs, symbols: ['DEMO-A'] }))).symbols,
    ).toEqual(['DEMO-A']);
  });

  it('checks picks of a group with a member history against its members then (N1001)', async () => {
    const sp500: StrategyDefinition = {
      ...readyDefinition(),
      trade: { kind: 'group', universe: { type: 'builtin', id: 'sp500' } },
    };
    // SIVB was a member through March 2023 and is not on today's list.
    const y2019 = { ...inputs, from: '2019-01-02', to: '2019-12-31' };
    expect(
      (await asA((tx) => fitInputs(tx, sp500, { ...y2019, symbols: ['SIVB', 'AAPL'] }))).symbols,
    ).toEqual(['SIVB', 'AAPL']);
    // TSLA joined in December 2020: not a member in 2019.
    const late = await expectStrategyError(
      asA((tx) => fitInputs(tx, sp500, { ...y2019, symbols: ['TSLA'] })),
      'invalid_definition',
    );
    expect(late.details).toMatchObject([
      { path: ['symbols'], message: "Not in this strategy's group: TSLA" },
    ]);
  });

  it('refuses historical members only outside the group history, before queueing (N1001)', async () => {
    // The ready rules, read and traded for each member of the group.
    const each = JSON.parse(
      JSON.stringify(readyDefinition()).replaceAll(demoA, CONTEXT_INSTRUMENT_ID),
    ) as StrategyDefinition;
    const def: StrategyDefinition = {
      ...each,
      risk: { ...each.risk, maxInstrumentsHeld: 5 },
      trade: {
        kind: 'group',
        universe: { type: 'builtin', id: 'dji', historicalOnly: true },
      },
    };
    const s = await asA((tx) => createStrategy(tx, userA, { name: 'Historical', definition: def }));
    const e = await expectStrategyError(
      asA((tx) => startBacktest(tx, userA, s.id, inputs)),
      'invalid_state',
    );
    expect(e.message).toMatch(/Historical members only: .* has no member history/);
    expect(e.details).toMatchObject({ reason: 'historical_members' });
  });
});

describe('the queue', () => {
  it('hands each run to exactly one worker, oldest first', async () => {
    const s = await newStrategy();
    const first = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    const second = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    const claims = await Promise.all(
      ['w1', 'w2', 'w3'].map((w) => claimBacktestRun(t.app.db, w, QUEUE)),
    );
    const ids = claims.filter((c) => c !== null).map((c) => c.runId);
    expect(ids.sort()).toEqual([first.id, second.id].sort());
    expect(claims.filter((c) => c === null)).toHaveLength(1);
    expect(claims.find((c) => c)?.userId).toBe(userA);
    const run = await asA((tx) => getBacktest(tx, first.id));
    expect(run.status).toBe('running');
    expect(run.startedAt).not.toBeNull();
  });

  it('gives the worker the pinned rules and instruments, and stores the result', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    const latest = async () =>
      (await asA((tx) => listStrategies(tx))).items.find((i) => i.id === s.id)?.latestBacktest;
    expect(await latest()).toMatchObject({ runId: run.id, status: 'queued', netReturnPct: null });
    const claim = await claimBacktestRun(t.app.db, 'w1', QUEUE);
    expect(claim?.runId).toBe(run.id);

    const work = await asA((tx) => loadRunWork(tx, run.id, 'w1'));
    // N783: no capital sent and none of its own: the default, and the run says so.
    expect(work?.inputs).toEqual({ ...inputs, capitalSource: 'default' });
    expect(work?.definition.entry.orders[0]?.id).toBe('buy');
    expect(work?.instruments.get(demoA)?.symbol).toBe('DEMO-A');
    expect(await asA((tx) => loadRunWork(tx, run.id, 'other'))).toBeNull();

    expect(await asA((tx) => renewLease(tx, run.id, 'w1', 30))).toEqual({ cancelRequested: false });
    expect(await asA((tx) => completeRun(tx, userA, run.id, 'w1', fakeResult()))).toBe('completed');

    const done = await asA((tx) => getBacktest(tx, run.id));
    expect(done).toMatchObject({
      status: 'completed',
      engineVersion: ENGINE_VERSION,
      dataVersions: ['demo-history@1'],
      // N788: the source its data versions name, and one label for it.
      dataSource: 'demo',
      provenance: { key: 'demo', vendor: 'Demo data' },
      metrics: { netReturnPct: '0.01', cycles: 1 },
      result: { assumptions: ['Results are estimates, not guarantees'] },
    });
    expect(done.result).not.toHaveProperty('trades');
    const trades = await asA((tx) => listBacktestTrades(tx, run.id));
    expect(trades).toMatchObject([{ cycle: 1, status: 'closed', netPnl: '10', returnPct: '1' }]);
    expect((await asA((tx) => latestCompletedBacktest(tx, s.id)))?.id).toBe(run.id);
    expect((await asA((tx) => listBacktests(tx, s.id))).map((r) => r.id)).toEqual([run.id]);
    // The Strategy Lab list shows the newest run's net return.
    expect(await latest()).toEqual({
      runId: run.id,
      status: 'completed',
      netReturnPct: '0.01',
      finishedAt: done.finishedAt,
      dataEra: 'sip',
      // N883: worked out after the run.
      vsSpy: null,
    });
    // N634: a run created before the SIP switch reads as IEX-era wherever it is listed.
    await asA((tx) =>
      tx
        .update(backtestRuns)
        .set({ createdAt: new Date('2026-12-05T14:46:16Z') })
        .where(eq(backtestRuns.id, run.id)),
    );
    expect((await asA((tx) => getBacktest(tx, run.id)))?.dataEra).toBe('iex');
    expect((await asA((tx) => listBacktests(tx, s.id)))[0]?.dataEra).toBe('iex');
    expect((await latest())?.dataEra).toBe('iex');
  });

  it('lists runs without their data versions unless asked, with the count (N775)', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    const many = Array.from({ length: 1200 }, (_, i) => `alpaca-sip-1d:${i}:2025-12-17:abc`);
    await asA((tx) =>
      completeRun(tx, userA, run.id, 'w1', { ...fakeResult(), dataVersions: many }),
    );
    const [listed] = await asA((tx) => listBacktests(tx, s.id));
    expect(listed?.dataVersions).toBeUndefined();
    expect(listed?.dataVersionCount).toBe(1200);
    const [full] = await asA((tx) => listBacktests(tx, s.id, 20, { includeDataVersions: true }));
    expect(full?.dataVersions).toEqual(many);
    // The run itself keeps them.
    expect((await asA((tx) => getBacktest(tx, run.id))).dataVersions).toHaveLength(1200);
  });

  it('marks a run the same back test replaces, in the list and on its own (N802)', async () => {
    const s = await newStrategy();
    const finish = async (patch: Partial<typeof inputs> = {}) => {
      const run = await asA((tx) => startBacktest(tx, userA, s.id, { ...inputs, ...patch }));
      await claimBacktestRun(t.app.db, 'w1', QUEUE);
      await asA((tx) => completeRun(tx, userA, run.id, 'w1', fakeResult()));
      return run.id;
    };
    const first = await finish();
    const otherDates = await finish({ to: '2024-05-31' });
    const by = async (id: string) => (await asA((tx) => getBacktest(tx, id))).supersededBy;
    expect(await by(first)).toBeNull();

    const again = await finish();
    const listed = await asA((tx) => listBacktests(tx, s.id));
    expect(listed.map((r) => [r.id, r.supersededBy?.id ?? null])).toEqual([
      [again, null],
      [otherDates, null],
      [first, again],
    ]);
    expect((await by(first))?.id).toBe(again);
    expect(await by(otherDates)).toBeNull();
    expect(await by(again)).toBeNull();
    // One still waiting replaces nothing.
    await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    expect(await by(again)).toBeNull();
  });

  it('stores whether a run traded, and lists it beside the metrics (N766)', async () => {
    const s = await newStrategy();
    const traded = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    await asA((tx) => completeRun(tx, userA, traded.id, 'w1', fakeResult()));
    const refused = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    const base = fakeResult();
    // S00041 Dec 18: a $25,000 order into a $10,000 account, 0 fills.
    const noTrades: BacktestResult = {
      ...base,
      metrics: { ...base.metrics, fills: 0, orders: 0, netReturnPct: '0', cycles: 0 },
      trades: [],
      warnings: [
        { code: 'data:VIX: note', message: 'VIX note', count: 1 },
        {
          code: 'buying_power',
          message: 'Orders were rejected for lack of buying power (no leverage)',
          count: 1,
        },
      ],
    };
    await asA((tx) => completeRun(tx, userA, refused.id, 'w1', noTrades));

    const [last, first] = await asA((tx) => listBacktests(tx, s.id));
    expect(last?.id).toBe(refused.id);
    expect(last?.outcome).toEqual({
      outcome: 'orders_rejected',
      flags: ['no_trades', 'orders_rejected'],
      rejected: [{ code: 'buying_power', count: 1 }],
      reason: '0 trades — orders rejected for buying power',
    });
    expect(first?.outcome).toMatchObject({ outcome: 'traded', reason: null });
    // The outcome rides beside the metrics, not inside them.
    expect(last?.metrics).not.toHaveProperty('outcome');
    expect((await asA((tx) => getBacktest(tx, refused.id))).outcome?.outcome).toBe(
      'orders_rejected',
    );
    // A run stored before N766 reads from its fill count alone.
    await asA((tx) =>
      tx
        .update(backtestRuns)
        .set({ summary: noTrades.metrics })
        .where(eq(backtestRuns.id, refused.id)),
    );
    expect((await asA((tx) => getBacktest(tx, refused.id))).outcome).toMatchObject({
      outcome: 'no_trades',
      reason: '0 trades — no order filled',
    });
  });

  it('lets another worker take over a run whose lease lapsed, and shuts out the first', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'crashed', QUEUE);
    expect(await claimBacktestRun(t.app.db, 'w2', QUEUE)).toBeNull();

    await expireLease(run.id);
    expect((await claimBacktestRun(t.app.db, 'w2', QUEUE))?.runId).toBe(run.id);
    // The crashed worker comes back: it can neither renew nor finish.
    expect(await asA((tx) => renewLease(tx, run.id, 'crashed', 30))).toBeNull();
    expect(await asA((tx) => completeRun(tx, userA, run.id, 'crashed', fakeResult()))).toBeNull();
    expect(await asA((tx) => failRun(tx, run.id, 'crashed', 'boom'))).toBe(false);
    expect(await asA((tx) => completeRun(tx, userA, run.id, 'w2', fakeResult()))).toBe('completed');
  });

  it('migration 0202 names the members a stored index run read wrongly (N880)', async () => {
    const definition = createDefinition();
    definition.trade = { kind: 'group', universe: { type: 'builtin', id: 'sp500' } };
    const s = await asA((tx) => createStrategy(tx, userA, { name: 'An index', definition }));
    const { versionId } = await asA((tx) => pinDraftVersion(tx, userA, s.id));
    const stored = async (
      from: string,
      to: string,
      more: object = {},
      runNote?: string,
      createdAt = '2026-12-10T15:00:00Z',
    ) => {
      const [row] = await asA((tx) =>
        tx
          .insert(backtestRuns)
          .values({
            userId: userA,
            strategyId: s.id,
            versionId,
            definitionHash: 'hash',
            status: 'completed',
            finishedAt: new Date(),
            inputs: { ...inputs, from, to, ...more },
            dataSource: 'demo',
            createdBy: userA,
            runNote: runNote ?? null,
            createdAt: new Date(createdAt),
          })
          .returning({ id: backtestRuns.id }),
      );
      return row!.id;
    };
    const five = await stored('2021-12-24', '2026-12-23', {}, 'An older note.');
    const recent = await stored('2026-10-10', '2026-12-15');
    const clean = await stored('2024-06-03', '2025-06-02', { symbols: ['AAPL', 'DD'] });
    // Before the dated list, a run read the members of its own day.
    const early = await stored('2021-12-24', '2026-11-20', {}, undefined, '2026-11-20T15:00:00Z');
    const small = await stored('2023-12-24', '2026-12-23', { initialCapital: '5000' });
    // Numbers are given in order and never change, so the migration is told this strategy's.
    const number = (await asA((tx) => getStrategy(tx, s.id))).labNumber!.split('-')[0]!;
    await t.ownerSql.unsafe(
      readFileSync(new URL('../migrations/0202_member_prices_noted.sql', import.meta.url), 'utf8')
        .split('--> statement-breakpoint')
        .filter((statement) => statement.includes('UPDATE "backtest_run"'))
        .join(';')
        .replaceAll('S00112', number),
    );
    const note = async (id: string) => (await asA((tx) => getBacktest(tx, id))).runNote;
    expect(await note(five)).toMatch(/^An older note\. In this run's window/);
    // The year before the window counts: what a stock's return over a year is read from.
    expect(await note(five)).toContain(
      'counted twice: CDAY, COG, FBHS, LB, PARA, SATS, VIAC. That',
    );
    expect(await note(recent)).toContain('counted twice: SATS. That');
    expect(await note(clean)).toBeNull();
    expect(await note(early)).toBeNull();
    // S00112 at $5,000: which orders fill first decides what is bought later.
    expect(await note(small)).toMatch(
      /^In this run's window.*kept as it was\. This result depends on the order of fills: .* ended between \$9,505\.43 and \$10,689\.29 on slightly different prices\. With every signal taken, a trade returned 0\.90% on average \(t = 2\.0, errors clustered by entry month\); SPY returned 0\.95% over the same days, so the gain was the market's own\. The signals did not choose better moments either: over all stretches of the same length in that window SPY returned 0\.72%, so their timing added 0\.23% \(t = 0\.5\)\.$/,
    );
    expect(await note(five)).not.toContain('order of fills');
  });

  it('keeps which runner ran it and its commit after the run ends, the last claim winning (N812)', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    expect((await asA((tx) => getBacktest(tx, run.id))).ranOn).toBeNull();
    await claimBacktestRun(t.app.db, 'crashed', QUEUE);
    const first = { name: 'Railway staging worker', commit: '1b3a625aaaa' };
    expect(await asA((tx) => recordRunner(tx, run.id, 'crashed', first))).toBe(true);
    // The retry on another runner overwrites it; the first can no longer write.
    await expireLease(run.id);
    await claimBacktestRun(t.app.db, 'studio', QUEUE);
    const studio = { name: 'Mac Studio', commit: '41fcca70bbbb' };
    expect(await asA((tx) => recordRunner(tx, run.id, 'crashed', first))).toBe(false);
    expect(await asA((tx) => recordRunner(tx, run.id, 'studio', studio))).toBe(true);
    expect(await asA((tx) => completeRun(tx, userA, run.id, 'studio', fakeResult()))).toBe(
      'completed',
    );
    const done = await asA((tx) => getBacktest(tx, run.id));
    expect(done).toMatchObject({ ranOn: 'Mac Studio', ranCommit: '41fcca70bbbb' });
    const [listed] = await asA((tx) => listBacktests(tx, s.id, 5));
    expect(listed).toMatchObject({ ranOn: 'Mac Studio', ranCommit: '41fcca70bbbb' });
    // One checkout: no separate runner commit.
    expect(done.runnerCommit).toBeNull();
  });

  it('records the runner commit beside the engine commit only when they differ (N820)', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'studio', QUEUE);
    const read = async () => {
      const r = await asA((tx) => getBacktest(tx, run.id));
      return { ranCommit: r.ranCommit, runnerCommit: r.runnerCommit };
    };
    const engine = '9d62b6e42f7f65299f310a13d5891c4c55000ba7';
    const runner = '2a827e7aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await asA((tx) =>
      recordRunner(tx, run.id, 'studio', {
        name: 'Mac Studio',
        commit: engine,
        runnerCommit: runner,
      }),
    );
    expect(await read()).toEqual({ ranCommit: engine, runnerCommit: runner });
    await asA((tx) =>
      recordRunner(tx, run.id, 'studio', {
        name: 'Mac Studio',
        commit: engine,
        runnerCommit: engine,
      }),
    );
    expect(await read()).toEqual({ ranCommit: engine, runnerCommit: null });
    await asA((tx) =>
      recordRunner(tx, run.id, 'studio', {
        name: 'Mac Studio',
        commit: engine,
        runnerCommit: runner,
      }),
    );
    // A runner that does not say (Railway, or a companion from before N820) clears it.
    await asA((tx) => recordRunner(tx, run.id, 'studio', { name: 'Railway', commit: engine }));
    expect(await read()).toEqual({ ranCommit: engine, runnerCommit: null });
    // The column holds at most 64 characters.
    await expect(
      t.ownerSql`update backtest_run set runner_commit = ${'a'.repeat(65)} where id = ${run.id}`,
    ).rejects.toThrow(/backtest_run_runner_commit_length/);
  });

  it('fails a run that keeps losing its worker', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    for (let i = 0; i < QUEUE.maxAttempts; i++) {
      expect((await claimBacktestRun(t.app.db, `w${i}`, QUEUE))?.runId).toBe(run.id);
      await expireLease(run.id);
    }
    expect(await claimBacktestRun(t.app.db, 'last', QUEUE)).toBeNull();
    const failed = await asA((tx) => getBacktest(tx, run.id));
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/stopped responding/);
    // N785 (spec Dec 18 P2-6): the cause and the retry, in words.
    expect(failed.failure).toMatchObject({
      cause: 'stopped_responding',
      attempts: 2,
      retried: true,
      retryText:
        'Retried once; every attempt stopped responding, so it was given up after 2 attempts',
    });
  });

  it('names an engine failure after a retry, and a data failure not retried (N785)', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'gone', QUEUE);
    await expireLease(run.id);
    await claimBacktestRun(t.app.db, 'w2', QUEUE);
    await asA((tx) =>
      failRun(tx, run.id, 'w2', 'The back test could not be completed. Try again. Reason: boom'),
    );
    expect((await asA((tx) => getBacktest(tx, run.id))).failure).toMatchObject({
      cause: 'engine',
      retried: true,
      retryText:
        'Retried once after an earlier attempt stopped responding; attempt 2 failed as above',
    });
    const other = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'w3', QUEUE);
    await asA((tx) => failRun(tx, other.id, 'w3', 'Bars for DEMO-A could not be loaded: 404'));
    const [listed] = (await asA((tx) => listBacktests(tx, s.id))).filter((r) => r.id === other.id);
    expect(listed?.failure).toMatchObject({ cause: 'data', retried: false, attempts: 1 });
    // A run that didn't fail has none.
    expect(
      (await asA((tx) => listBacktests(tx, s.id))).find((r) => r.status !== 'failed')?.failure ??
        null,
    ).toBeNull();
  });

  it('shows a queued run its place in line, moving up as runs ahead are taken (N775)', async () => {
    const s = await newStrategy();
    const first = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    const second = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    const third = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    const place = async (id: string) => (await asA((tx) => getBacktest(tx, id))).queuePosition;
    expect([await place(first.id), await place(second.id), await place(third.id)]).toEqual([
      1, 2, 3,
    ]);
    // Another person sees no place for a run that isn't theirs.
    const [other] = await as(userB, (tx) =>
      tx.execute<{ n: number | null }>(sql`select backtest_queue_position(${third.id}) as n`),
    );
    expect(other?.n).toBeNull();
    expect((await claimBacktestRun(t.app.db, 'w1', QUEUE))?.runId).toBe(first.id);
    expect(await place(first.id)).toBeNull();
    expect([await place(second.id), await place(third.id)]).toEqual([1, 2]);
    // A canceled run leaves the line.
    await asA((tx) => cancelBacktest(tx, userA, second.id));
    expect(await place(third.id)).toBe(1);
    // A run whose worker stopped responding is back in line ahead of later ones.
    await expireLease(first.id);
    expect(await place(third.id)).toBe(2);
  });

  it('stores a running run’s heartbeat: its lease and its progress (N775)', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    await t.ownerSql`update backtest_run set lease_expires_at = now() + interval '1 second' where id = ${run.id}`;
    const beat = await asA((tx) =>
      heartbeatRun(tx, run.id, 'w1', 180, { stage: 'simulating', done: 120, total: 480 }),
    );
    expect(beat).toEqual({ cancelRequested: false });
    const [row] = await t.ownerSql<{ left: number }[]>`
      select extract(epoch from lease_expires_at - now())::float as left from backtest_run where id = ${run.id}`;
    expect(row!.left).toBeGreaterThan(170);
    const running = await asA((tx) => getBacktest(tx, run.id));
    expect(running.progress).toMatchObject({ stage: 'simulating', done: 120, total: 480 });
    expect(running.progress?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // Another worker's beat is refused, and a finished run shows no progress.
    expect(
      await asA((tx) =>
        heartbeatRun(tx, run.id, 'w2', 180, { stage: 'saving', done: 0, total: 0 }),
      ),
    ).toBeNull();
    await asA((tx) => completeRun(tx, userA, run.id, 'w1', fakeResult()));
    expect((await asA((tx) => getBacktest(tx, run.id))).progress).toBeNull();
  });

  it('cancels a running run at the worker’s next checkpoint, or when its lease lapses', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    expect((await asA((tx) => cancelBacktest(tx, userA, run.id))).status).toBe('running');
    expect(await asA((tx) => renewLease(tx, run.id, 'w1', 30))).toEqual({ cancelRequested: true });
    // Finishing after a cancel request ends the run as canceled, without results.
    expect(await asA((tx) => completeRun(tx, userA, run.id, 'w1', fakeResult()))).toBe('canceled');
    expect(await asA((tx) => listBacktestTrades(tx, run.id))).toEqual([]);

    const orphan = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'crashed', QUEUE);
    await asA((tx) => cancelBacktest(tx, userA, orphan.id));
    await expireLease(orphan.id);
    expect(await claimBacktestRun(t.app.db, 'w2', QUEUE)).toBeNull();
    expect((await asA((tx) => getBacktest(tx, orphan.id))).status).toBe('canceled');
  });

  it('stores a run’s position timeline in pages and reads them back (N452)', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    const timeline = Array.from({ length: 120 }, (_, i) => ({
      seq: i + 1,
      on: '2024-01-03',
      kind: 'fill' as const,
      block: null,
      text: `Entry: bought 1 DEMO-A at $${100 + i}`,
      change: { label: 'DEMO-A', symbol: 'DEMO-A', qty: 1, price: '100', cashEffect: '-100' },
      after: {
        cash: '99900',
        reserved: '0',
        free: '99900',
        holdings: [],
        equity: '100000',
        exposure: '100',
      },
    }));
    expect(
      await asA((tx) => completeRun(tx, userA, run.id, 'w1', { ...fakeResult(), timeline })),
    ).toBe('completed');
    const done = await asA((tx) => getBacktest(tx, run.id));
    expect(done.result).not.toHaveProperty('timeline');
    expect(done.result).toMatchObject({ timelineRows: 120 });
    const first = await asA((tx) => listBacktestPositions(tx, run.id, 0));
    expect(first.pages).toBe(3);
    expect(first.rows.map((r) => r.seq)).toEqual(timeline.slice(0, 50).map((r) => r.seq));
    const last = await asA((tx) => listBacktestPositions(tx, run.id, 2));
    expect(last.rows.map((r) => r.seq)).toEqual(timeline.slice(100).map((r) => r.seq));
    expect((await asA((tx) => listBacktestPositions(tx, run.id, 3))).rows).toEqual([]);
    await expectStrategyError(
      as(userB, (tx) => listBacktestPositions(tx, run.id, 0)),
      'not_found',
    );
  });

  it('stores a traced run’s session rows in pages and reads them back (N997)', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, { ...inputs, trace: true }));
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    const trace = Array.from({ length: 600 }, (_, i) => ({
      time: new Date(Date.UTC(2024, 0, 2) + i * 86_400_000).toISOString(),
      open: 100 + i,
      high: 101 + i,
      low: 99 + i,
      close: 100 + i,
      ret: null,
      next: [null, null, null, null],
      quantity: 0,
      value: 0,
      equity: 100_000,
      pnl: 0,
    }));
    expect(
      await asA((tx) => completeRun(tx, userA, run.id, 'w1', { ...fakeResult(), trace })),
    ).toBe('completed');
    const done = await asA((tx) => getBacktest(tx, run.id));
    expect(done.result).not.toHaveProperty('trace');
    expect(done.result).toMatchObject({ traceRows: 600 });
    const first = await asA((tx) => listBacktestTrace(tx, run.id, 0));
    expect(first.pages).toBe(3);
    const closes = (rows: unknown[]) => (rows as { close: number }[]).map((r) => r.close);
    expect(closes(first.rows)).toEqual(trace.slice(0, 250).map((r) => r.close));
    const last = await asA((tx) => listBacktestTrace(tx, run.id, 2));
    expect(closes(last.rows)).toEqual(trace.slice(500).map((r) => r.close));
    expect((await asA((tx) => listBacktestTrace(tx, run.id, 3))).rows).toEqual([]);
    await expectStrategyError(
      as(userB, (tx) => listBacktestTrace(tx, run.id, 0)),
      'not_found',
    );
  });

  it('stores a traced group run’s rows in the same pages and marks its kind (N998)', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, { ...inputs, trace: true }));
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    const groupTrace = Array.from({ length: 260 }, (_, i) => ({
      time: new Date(Date.UTC(2024, 0, 2) + i * 86_400_000).toISOString(),
      equity: 100_000 + i,
      pnl: 1,
      value: 0,
      held: [],
      checked: 500,
      passed: i % 3,
    }));
    expect(
      await asA((tx) => completeRun(tx, userA, run.id, 'w1', { ...fakeResult(), groupTrace })),
    ).toBe('completed');
    const done = await asA((tx) => getBacktest(tx, run.id));
    expect(done.result).not.toHaveProperty('groupTrace');
    expect(done.result).toMatchObject({ traceRows: 260, traceKind: 'group' });
    const second = await asA((tx) => listBacktestTrace(tx, run.id, 1));
    expect(second.pages).toBe(2);
    expect((second.rows as { equity: number }[]).map((r) => r.equity)).toEqual([
      100_250, 100_251, 100_252, 100_253, 100_254, 100_255, 100_256, 100_257, 100_258, 100_259,
    ]);
  });

  it('saves a run with more trades than one statement can hold (S00039 review 6a)', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    // 16,418 rows overflowed the query builder in one INSERT; 17 parameters a
    // row also passes Postgres's 65,535 limit after 3,855 rows.
    const trades = Array.from({ length: 16_500 }, (_, i) => ({
      ...fakeResult().trades[0]!,
      cycle: i + 1,
      status: 'aborted' as const,
    }));
    expect(
      await asA((tx) => completeRun(tx, userA, run.id, 'w1', { ...fakeResult(), trades })),
    ).toBe('completed');
    const saved = await asA((tx) => listBacktestTrades(tx, run.id));
    expect(saved).toHaveLength(16_500);
    expect(saved.at(-1)?.cycle).toBe(16_500);
    // 17 inserts and a 16,500-row read: about 5 s on a CI runner.
  }, 30_000);

  it('rejects out-of-range queue arguments', async () => {
    await expect(
      claimBacktestRun(t.app.db, 'w1', { leaseSeconds: 0, maxAttempts: 1 }),
    ).rejects.toThrow();
  });
});

describe('tenant isolation', () => {
  it('keeps runs and trades private to their owner', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    await asA((tx) => completeRun(tx, userA, run.id, 'w1', fakeResult()));

    await expectStrategyError(
      as(userB, (tx) => getBacktest(tx, run.id)),
      'not_found',
    );
    await expectStrategyError(
      as(userB, (tx) => listBacktestTrades(tx, run.id)),
      'not_found',
    );
    await expectStrategyError(
      as(userB, (tx) => cancelBacktest(tx, userB, run.id)),
      'not_found',
    );
    await expectStrategyError(
      as(userB, (tx) => startBacktest(tx, userB, s.id, inputs)),
      'not_found',
    );
    expect(await as(userB, (tx) => tx.select().from(backtestRuns))).toEqual([]);
    // No tenant set: nothing visible at all.
    expect(await t.appSql`select id from backtest_run`).toHaveLength(0);
    expect(await t.appSql`select id from backtest_trade`).toHaveLength(0);
  });

  it('does not let the app delete runs or write another tenant’s', async () => {
    const s = await newStrategy();
    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    await expect(
      asA((tx) => tx.delete(backtestRuns).where(eq(backtestRuns.id, run.id))),
    ).rejects.toThrow();
    await expect(
      as(userB, (tx) =>
        tx.execute(
          sql`update backtest_run set status = 'completed', finished_at = now() where id = ${run.id}`,
        ),
      ),
    ).resolves.toHaveLength(0);
    expect((await asA((tx) => getBacktest(tx, run.id))).status).toBe('queued');
  });
});

describe('activation gate', () => {
  const warningCodes = async (id: string) =>
    (await asA((tx) => validateStoredStrategy(tx, id))).validation.warnings.map((w) => w.code);

  it('warns until a back test matches the draft, and records the one shown at Start', async () => {
    let s = await newStrategy('Gated');
    expect(await warningCodes(s.id)).toContain('no_backtest');

    const run = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    expect(await warningCodes(s.id)).toContain('no_backtest'); // queued is not tested
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    await asA((tx) => completeRun(tx, userA, run.id, 'w1', fakeResult()));
    const tested = await asA((tx) => validateStoredStrategy(tx, s.id));
    expect(tested.validation.warnings.map((w) => w.code)).not.toContain('no_backtest');
    expect(tested.validation.warnings.map((w) => w.code)).not.toContain('stale_backtest');
    expect(tested.backtest).toMatchObject({ runId: run.id, definitionHash: s.definitionHash });

    // Changing the rules makes the test stale.
    const def = readyDefinition();
    def.risk.maxOrderNotional = '4000';
    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, definition: def }),
    );
    expect(await warningCodes(s.id)).toContain('stale_backtest');
    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
    );
    await expectStrategyError(
      asA((tx) => startStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, confirmed: true })),
      'transition_blocked',
    );
    s = await asA((tx) =>
      startStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        acknowledgedWarnings: ['stale_backtest'],
      }),
    );
    expect(s.statusHistory[0]?.acknowledgedWarnings).toEqual(['stale_backtest']);
    const [audit] = await asA((tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, 'strategy.started')),
    );
    expect(audit?.context).toMatchObject({ latestBacktestId: run.id });
  });
});

describe('the tries ledger and "What if" (N1006, ADR 0267)', () => {
  it('counts a try when it starts, scores it when both runs are compared, keeps it after the copy goes', async () => {
    const s = await newStrategy('Current');
    const copy = await asA((tx) => duplicateStrategy(tx, userA, s.id));
    expect(await asA((tx) => copiedFromOf(tx, copy.id))).toBe(s.id);
    const baseRun = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    const copyRun = await asA((tx) => startBacktest(tx, userA, copy.id, inputs));
    const tryId = await asA((tx) =>
      insertWhatIf(tx, userA, {
        baseStrategyId: s.id,
        baseVersionId: baseRun.versionId,
        baseRunId: baseRun.id,
        candidateStrategyId: copy.id,
        candidateVersionId: copyRun.versionId,
        candidateRunId: copyRun.id,
        change: 'Exit at 96 instead of 95',
      }),
    );
    await asA((tx) =>
      recordStudyTry(tx, userA, { baseStrategyId: s.id, change: 'HMM filter (study)' }),
    );
    await asA((tx) =>
      recordStudyTry(tx, userA, {
        baseStrategyId: s.id,
        change: 'Condition removals (diagnosis)',
        purpose: 'diagnosis',
        years: [2017, 2016, 2017],
        outcome: 'Nothing changed',
      }),
    );
    let ledger = await asA((tx) => listTries(tx, s.id));
    // A diagnosis look is not a try: it counts toward seen years only.
    expect(ledger.count).toBe(2);
    expect(ledger.looks).toBe(1);
    expect(ledger.tries.map((x) => [x.kind, x.purpose, x.status])).toEqual([
      ['study', 'diagnosis', 'recorded'],
      ['study', 'try', 'recorded'],
      ['what_if', 'try', 'running'],
    ]);
    expect(ledger.tries[0]).toMatchObject({ years: [2016, 2017], outcome: 'Nothing changed' });
    expect(ledger.seenYears).toEqual([2016, 2017]);
    // The copy's own ledger shows the try it is the copy of, but counts none against itself.
    const own = await asA((tx) => listTries(tx, copy.id));
    expect(own.tries.map((x) => x.id)).toEqual([tryId]);
    expect(own.count).toBe(0);

    const spy = [
      { start: '2024-01-03T14:30:00.000Z', end: '2024-01-03T21:00:00.000Z', open: 1, close: 1 },
    ];
    for (const run of [baseRun, copyRun]) {
      await claimBacktestRun(t.app.db, 'w1', QUEUE);
      await asA((tx) => completeRun(tx, userA, run.id, 'w1', fakeResult()));
    }
    // One run compared: nothing to score yet.
    await asA((tx) => saveMarketComparison(tx, baseRun.id, { version: 1, unavailable: 'test' }));
    expect(await asA((tx) => scoreTriesOf(tx, baseRun.id, async () => spy))).toEqual([]);
    await asA((tx) => saveMarketComparison(tx, copyRun.id, { version: 1, unavailable: 'test' }));
    expect(await asA((tx) => scoreTriesOf(tx, copyRun.id, async () => spy))).toEqual([tryId]);
    ledger = await asA((tx) => listTries(tx, s.id));
    const scored = ledger.tries.find((x) => x.id === tryId);
    expect(scored?.status).toBe('scored');
    // One trade is far too few to score: the verdict says so, in percentages and counts.
    expect(scored?.score).toMatchObject({ verdict: 'too_few', from: inputs.from, to: inputs.to });
    expect(ledger.seenYears).toEqual([2016, 2017, 2024]);

    // Deleting the copy keeps the try counted.
    await t.app.db.execute(
      sql`update strategy_try set candidate_strategy_id = null where id = ${tryId}`,
    );
    expect((await asA((tx) => listTries(tx, s.id))).count).toBe(2);
  });

  it('marks a try failed when one of its runs fails or it cannot be scored', async () => {
    const s = await newStrategy('Current 2');
    const copy = await asA((tx) => duplicateStrategy(tx, userA, s.id));
    const a = await asA((tx) => startBacktest(tx, userA, s.id, inputs));
    const b = await asA((tx) => startBacktest(tx, userA, copy.id, inputs));
    await asA((tx) =>
      insertWhatIf(tx, userA, {
        baseStrategyId: s.id,
        baseVersionId: a.versionId,
        baseRunId: a.id,
        candidateStrategyId: copy.id,
        candidateVersionId: b.versionId,
        candidateRunId: b.id,
        change: 'A change',
      }),
    );
    await asA((tx) => failTriesOf(tx, a.id, 'The try could not be scored: test'));
    const [only] = (await asA((tx) => listTries(tx, s.id))).tries;
    expect(only).toMatchObject({ status: 'failed', failure: 'The try could not be scored: test' });
    // Neither run gave a result, so it saw nothing and is not counted (owner, 2 Jan 2027).
    expect(only?.counted).toBe(false);
    expect((await asA((tx) => listTries(tx, s.id))).count).toBe(0);
    // Once one of its runs has completed, the failed try did see a result and is counted.
    await claimBacktestRun(t.app.db, 'w1', QUEUE);
    await asA((tx) => completeRun(tx, userA, a.id, 'w1', fakeResult()));
    const after = await asA((tx) => listTries(tx, s.id));
    expect(after.tries[0]?.counted).toBe(true);
    expect(after.count).toBe(1);
    // Tenant isolation: another member sees none of it.
    expect((await as(userB, (tx) => listTries(tx, s.id))).tries).toEqual([]);
  });
});
