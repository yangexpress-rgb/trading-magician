import { DEFAULT_BACKTEST_INPUTS } from '@tm/backtest';
import {
  claimBacktestRun,
  createStrategy,
  getBacktest,
  listBacktests,
  listBacktestTrades,
  provisionWorkspace,
  schema,
  startBacktest,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { createDefinition, type HistoricalDataProvider, type StrategyDefinition } from '@tm/domain';
import { createDemoHistoryProvider } from '@tm/market-data';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startHeartbeat } from '../src/backtest-heartbeat';
import {
  backtestSlots,
  processNextRun,
  startBacktestLoop,
  startBacktestLoops,
} from '../src/backtests';
import { runMarketComparison } from '../src/market-comparison';

let t: TestDatabase;
let userId: string;
let demoA: string;
let account: string;

const asUser = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
const provider = createDemoHistoryProvider({ now: () => new Date('2026-10-02T21:00:00Z') });
const inputs = { ...DEFAULT_BACKTEST_INPUTS, from: '2023-01-03', to: '2023-12-29' };

/** Long DEMO-A while its close is above its 20-day average. */
function crossover(interval: '1d' | '5m' = '1d'): StrategyDefinition {
  const def = createDefinition();
  // These check the run's stored results; the strategy trailing stop (ADR 0100) is tested on its own.
  delete def.risk.trailingStopPct;
  const px = {
    instrumentId: demoA,
    field: 'close' as const,
    interval,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
    offset: 0,
  };
  const sma = { kind: 'indicator' as const, name: 'SMA', params: { period: 20 }, ...px };
  def.entry.condition.children = [
    {
      kind: 'comparison',
      id: 'in',
      operator: 'crosses_above',
      left: { kind: 'market', id: 'p1', ...px },
      right: { ...sma, id: 's1' },
    },
  ];
  def.exit.condition.children = [
    {
      kind: 'comparison',
      id: 'out',
      operator: 'crosses_below',
      left: { kind: 'market', id: 'p2', ...px },
      right: { ...sma, id: 's2' },
    },
  ];
  const leg = {
    instrumentId: demoA,
    accountId: account,
    quantity: { type: 'units' as const, value: '20', rounding: 'down' as const },
    orderType: 'market' as const,
    timeInForce: 'day' as const,
    timing: { mode: 'immediate' as const },
  };
  def.entry.orders = [{ id: 'buy', legLabel: 'Buy A', side: 'buy', ...leg }];
  def.exit.orders = [{ id: 'sell', legLabel: 'Sell A', side: 'close', ...leg }];
  return def;
}

async function queueRun(patch: Partial<typeof inputs> = {}, definition = crossover()) {
  const s = await asUser((tx) => createStrategy(tx, userId, { name: 'Crossover', definition }));
  return asUser((tx) => startBacktest(tx, userId, s.id, { ...inputs, ...patch }));
}

beforeAll(async () => {
  t = await createTestDatabase();
  const [user] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'w', email: 'worker@example.test' })
    .returning({ id: schema.users.id });
  userId = user!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'W' });
  demoA = (await t.owner.db.select().from(schema.instruments)).find(
    (r) => r.symbol === 'DEMO-A',
  )!.id;
  account = (await asUser((tx) => tx.select().from(schema.tradingAccounts)))[0]!.id;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

beforeEach(async () => {
  await t.ownerSql`delete from backtest_run`;
});

describe('against the market (N883)', () => {
  const spyBars: HistoricalDataProvider = {
    ...provider,
    // SPY as the demo stock's own bars: held over the same days, only costs are left between them.
    getBars: (req) => provider.getBars({ ...req, instrumentId: demoA, symbol: 'DEMO-A' }),
  };
  const compare = (bars = spyBars) =>
    runMarketComparison({ db: t.app.db, provider: () => bars, logger: quiet });

  const registerSpy = async () => {
    const [known] = await t.ownerSql`select id from instrument where symbol = 'SPY'`;
    if (!known)
      await t.owner.db.insert(schema.instruments).values({
        symbol: 'SPY',
        displayName: 'SPDR S&P 500 ETF',
        assetClass: 'etf',
        venue: 'ARCA',
        currency: 'USD',
        tickSize: '0.01',
      });
  };

  it('sets a completed run beside SPY after the run, and leaves the run as it was', async () => {
    const run = await queueRun();
    await processNextRun({ db: t.app.db, provider, workerId: 'w1', logger: quiet });
    const before = await asUser((tx) => getBacktest(tx, run.id));
    expect(before.vsMarket).toBeNull();
    // SPY is not registered yet: the run says so.
    await compare();
    expect((await asUser((tx) => getBacktest(tx, run.id))).vsMarket).toEqual({
      version: 1,
      unavailable: 'There are no SPY prices for this window',
    });

    await registerSpy();
    await t.ownerSql`update backtest_run set vs_market_due = now()`;
    expect(await compare()).toBe(true);
    const { vsMarket, ...after } = await asUser((tx) => getBacktest(tx, run.id));
    const { vsMarket: _none, ...same } = before;
    void _none;
    expect(after).toEqual(same);
    if (!vsMarket || 'unavailable' in vsMarket) throw new Error('not compared');
    const all = vsMarket.perTrade?.[0]?.all;
    expect(all?.trades).toBe(before.metrics?.closedCycles);
    expect(all?.averageReturnPct).toBeCloseTo(
      Number(before.metrics?.perTrade?.averageReturnPct),
      1,
    );
    const spy = all?.against.find((a) => a.benchmark === 'SPY');
    expect(Math.abs(spy?.differencePct ?? 9)).toBeLessThan(0.15);
    expect(vsMarket.window.line).toHaveLength(250);
    // Lists leave the chart's line out, and the strategy list has the figure to sort by.
    const [listed] = await asUser((tx) => listBacktests(tx, run.strategyId));
    expect(listed?.vsMarket).toMatchObject({ perTrade: vsMarket.perTrade });
    expect(JSON.stringify(listed?.vsMarket)).not.toContain('"line"');
    expect(await compare()).toBe(false);
  });

  it('tries again after a failure, five times in all, and then leaves the run', async () => {
    await registerSpy();
    const run = await queueRun();
    await processNextRun({ db: t.app.db, provider, workerId: 'w1', logger: quiet });
    const broken = { ...provider, getBars: () => Promise.reject(new Error('feed down')) };
    for (let i = 0; i < 5; i++) {
      expect(await compare(broken)).toBe(true);
      expect(await compare(broken)).toBe(false);
      await t.ownerSql`update backtest_run set vs_market_due = now() - interval '1 second'`;
    }
    expect(await compare(broken)).toBe(false);
    expect((await asUser((tx) => getBacktest(tx, run.id))).vsMarket).toBeNull();
  });
});

describe('back-test worker', () => {
  it('runs a queued back test over demo history and stores the results', async () => {
    const run = await queueRun();
    const outcome = await processNextRun({ db: t.app.db, provider, workerId: 'w1', logger: quiet });
    expect(outcome).toBe('completed');

    const done = await asUser((tx) => getBacktest(tx, run.id));
    expect(done.status).toBe('completed');
    expect(done.engineVersion).toBe('engine@1');
    expect(done.dataVersions).toEqual(['demo-history@1+adjusted-2026-10-02']);
    expect(done.metrics?.cycles).toBeGreaterThan(0);
    expect(done.result?.equity.length).toBe(250);
    expect(done.result?.assumptions.join(' ')).toMatch(/estimates, not guarantees/);
    const trades = await asUser((tx) => listBacktestTrades(tx, run.id));
    expect(trades.length).toBe(done.metrics?.cycles);
    expect(trades[0]?.legs.map((l) => l.legId)).toEqual(['buy', 'sell']);

    expect(await processNextRun({ db: t.app.db, provider, workerId: 'w1', logger: quiet })).toBe(
      'idle',
    );
  });

  it('records the runner and commit on the run and keeps them once it completes (N812)', async () => {
    const run = await queueRun();
    const runner = { name: 'Railway staging worker', commit: '1b3a625b' };
    expect(
      await processNextRun({ db: t.app.db, provider, workerId: 'w1', logger: quiet, runner }),
    ).toBe('completed');
    const done = await asUser((tx) => getBacktest(tx, run.id));
    expect(done).toMatchObject({
      status: 'completed',
      ranOn: runner.name,
      ranCommit: runner.commit,
    });
  });

  it('loads a 5-minute run as background work within the key budget (N178, ADR 0063)', async () => {
    const asked: { userId: string; background: boolean }[] = [];
    const factory = (id: string, run: { background: boolean }) => {
      asked.push({ userId: id, background: run.background });
      return provider;
    };
    // The strategy's 5-minute conditions set the bars (N233).
    const run = await queueRun({ from: '2023-03-01', to: '2023-03-31' }, crossover('5m'));
    expect(
      await processNextRun({ db: t.app.db, provider: factory, workerId: 'w1', logger: quiet }),
    ).toBe('completed');
    expect(asked).toEqual([{ userId, background: true }]);
    const done = await asUser((tx) => getBacktest(tx, run.id));
    expect(done.result?.assumptions[0]).toMatch(/^5-minute bars from 2023-03-01/);

    await queueRun();
    await processNextRun({ db: t.app.db, provider: factory, workerId: 'w1', logger: quiet });
    expect(asked[1]).toEqual({ userId, background: false });
  });

  it('fails a run with a safe message when the data source breaks', async () => {
    const run = await queueRun();
    const broken: HistoricalDataProvider = {
      ...provider,
      getBars: () =>
        Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2')),
    };
    expect(
      await processNextRun({ db: t.app.db, provider: broken, workerId: 'w1', logger: quiet }),
    ).toBe('failed');
    const failed = await asUser((tx) => getBacktest(tx, run.id));
    // It names the instrument but never repeats an unexpected error's text (v1.2 review).
    expect(failed.error).toMatch(
      /^Bars for DEMO-\w+ could not be loaded: the data feed failed unexpectedly$/,
    );
    expect(failed.error).not.toMatch(/hunter2|10\.0\.0\.5/);
  });

  it('fails a run whose dates the feed has no bars for, instead of completing at 0% (N456)', async () => {
    const run = await queueRun();
    // A feed whose history starts after the run ends, like Alpaca's free IEX bars (2020-07-27).
    const late: HistoricalDataProvider = {
      ...provider,
      getBars: async (req) => {
        const r = await provider.getBars(req);
        return { ...r, bars: r.bars.filter((b) => b.start.slice(0, 10) > req.to) };
      },
    };
    expect(
      await processNextRun({ db: t.app.db, provider: late, workerId: 'w1', logger: quiet }),
    ).toBe('failed');
    const failed = await asUser((tx) => getBacktest(tx, run.id));
    expect(failed.error).toMatch(/^No price data covers .+: the data feed returned no bars/);
  });

  it('stops at the next checkpoint when the run is canceled', async () => {
    const run = await queueRun();
    const slow: HistoricalDataProvider = {
      ...provider,
      getBars: async (req) => {
        // The user cancels while the bars load.
        await t.ownerSql`update backtest_run set cancel_requested = true where id = ${run.id}`;
        return provider.getBars(req);
      },
    };
    expect(
      await processNextRun({ db: t.app.db, provider: slow, workerId: 'w1', logger: quiet }),
    ).toBe('canceled');
    expect(await asUser((tx) => listBacktestTrades(tx, run.id))).toEqual([]);
  });

  it('drains the queue in a loop and stops cleanly', async () => {
    const run = await queueRun();
    const loop = startBacktestLoop({
      db: t.app.db,
      provider,
      workerId: 'loop',
      logger: quiet,
      pollMs: 50,
    });
    try {
      for (let i = 0; i < 200; i++) {
        if ((await asUser((tx) => getBacktest(tx, run.id))).status === 'completed') break;
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      await loop.stop();
    }
    expect((await asUser((tx) => getBacktest(tx, run.id))).status).toBe('completed');
  });

  it('runs two back tests side by side when given two slots (N711)', async () => {
    await t.ownerSql`update entitlement set overrides = ${JSON.stringify({
      concurrentBacktests: 5,
      savedStrategies: 100,
      backtestRunsPerDay: 100,
    })}::jsonb where user_id = ${userId}`;
    const a = await queueRun();
    const b = await queueRun();
    // The first run to load waits until a second run starts loading, or 5 s.
    let arrived = 0;
    let release: (() => void) | undefined;
    let overlapped = false;
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const perRun = (): HistoricalDataProvider => {
      let first = true;
      return {
        ...provider,
        getBars: async (req) => {
          if (first) {
            first = false;
            arrived += 1;
            if (arrived === 1) {
              const timer = new Promise<void>((r) => setTimeout(r, 5_000));
              await Promise.race([both.then(() => (overlapped = true)), timer]);
            } else release?.();
          }
          return provider.getBars(req);
        },
      };
    };
    const loop = startBacktestLoops({
      db: t.app.db,
      provider: () => perRun(),
      workerId: 'pair',
      logger: quiet,
      pollMs: 50,
      slots: 2,
    });
    try {
      for (let i = 0; i < 300; i++) {
        const [ra, rb] = await Promise.all([
          asUser((tx) => getBacktest(tx, a.id)),
          asUser((tx) => getBacktest(tx, b.id)),
        ]);
        if (ra.status === 'completed' && rb.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      await loop.stop();
      await t.ownerSql`update entitlement set overrides = '{}'::jsonb where user_id = ${userId}`;
    }
    expect((await asUser((tx) => getBacktest(tx, a.id))).status).toBe('completed');
    expect((await asUser((tx) => getBacktest(tx, b.id))).status).toBe('completed');
    expect(overlapped).toBe(true);
  }, 30_000);

  it('sizes the slots to the heap and keeps the production profile at one (N711)', () => {
    const gb = 1024 ** 3;
    expect(backtestSlots({ requested: 1, heapLimitBytes: 16 * gb })).toEqual({ slots: 1 });
    expect(backtestSlots({ requested: 4, heapLimitBytes: 16 * gb })).toEqual({ slots: 4 });
    expect(backtestSlots({ requested: 4, heapLimitBytes: 4 * gb })).toEqual({
      slots: 2,
      reason: 'heap',
    });
    expect(backtestSlots({ requested: 4, heapLimitBytes: 1 * gb })).toEqual({
      slots: 1,
      reason: 'heap',
    });
    expect(backtestSlots({ requested: 4, heapLimitBytes: 16 * gb, profile: 'production' })).toEqual(
      { slots: 1, reason: 'production' },
    );
  });
});

/** Holds the thread, as a long simulation does, calling `each` between slices. */
function busy(ms: number, each?: (i: number) => void) {
  const end = Date.now() + ms;
  let i = 0;
  while (Date.now() < end) {
    const slice = Date.now() + 5;
    while (Date.now() < slice) {
      /* spin */
    }
    each?.(++i);
  }
}

const leaseOf = async (id: string) => {
  const [row] = await t.ownerSql<
    { left: number; progress: { stage: string; done: number; total: number } | null }[]
  >`select extract(epoch from lease_expires_at - now())::float as left, progress from backtest_run where id = ${id}`;
  return row!;
};

/**
 * The heartbeat thread starts its own runtime and database connection, which can
 * take seconds on a busy CI runner: tests that hold the thread wait for its first
 * beat, as a real run's lease (3 minutes) easily outlasts that start.
 */
function firstBeat() {
  let seen!: () => void;
  const beaten = new Promise<void>((r) => (seen = r));
  return {
    beaten: Promise.race([
      beaten,
      new Promise<void>((_, no) =>
        setTimeout(() => no(new Error('no first beat in 15 s')), 15_000),
      ),
    ]),
    onEvent: (e: { type: string }) => {
      if (e.type === 'beat') seen();
    },
  };
}

describe('back test heartbeat (N774, spec Dec 18 Q4)', () => {
  it('keeps the lease while the main thread is held by a simulation, and stores progress', async () => {
    const run = await queueRun();
    const claim = await claimBacktestRun(t.app.db, 'w1', { leaseSeconds: 5, maxAttempts: 2 });
    expect(claim?.runId).toBe(run.id);
    await t.ownerSql`update backtest_run set lease_expires_at = now() + interval '1 second' where id = ${run.id}`;
    const first = firstBeat();
    const beat = startHeartbeat({
      databaseUrl: t.appUrl,
      runId: run.id,
      userId,
      workerId: 'w1',
      leaseSeconds: 2,
      everyMs: 100,
      onEvent: first.onEvent,
    });
    await first.beaten;
    beat.stage('simulating');
    // 3 s of a held thread: well past the 1-second lease it was claimed on.
    busy(3_000, (i) => beat.progress(i, 10_000));
    await new Promise((r) => setTimeout(r, 300));
    const held = await leaseOf(run.id);
    expect(held.left).toBeGreaterThan(0.5);
    expect(held.progress).toMatchObject({ stage: 'simulating', total: 10_000 });
    expect(held.progress!.done).toBeGreaterThan(10);
    // No other worker can take it while it beats.
    expect(await claimBacktestRun(t.app.db, 'w2', { leaseSeconds: 5, maxAttempts: 2 })).toBeNull();
    await beat.stop();
  }, 20_000);

  it('stops beating when the held thread stops moving, so the lease lapses', async () => {
    const run = await queueRun();
    await claimBacktestRun(t.app.db, 'w1', { leaseSeconds: 5, maxAttempts: 2 });
    await t.ownerSql`update backtest_run set lease_expires_at = now() + interval '1 second' where id = ${run.id}`;
    const events: string[] = [];
    const first = firstBeat();
    const beat = startHeartbeat({
      databaseUrl: t.appUrl,
      runId: run.id,
      userId,
      workerId: 'w1',
      leaseSeconds: 1,
      everyMs: 100,
      stallMs: 400,
      onEvent: (e) => {
        events.push(e.type);
        first.onEvent(e);
      },
    });
    await first.beaten;
    // Stuck: the thread is held and nothing moves.
    busy(2_500);
    await new Promise((r) => setTimeout(r, 300));
    expect((await leaseOf(run.id)).left).toBeLessThan(0);
    expect(events).toContain('stalled');
    await beat.stop();
  }, 20_000);

  it('reports a cancel request to the run', async () => {
    const run = await queueRun();
    await claimBacktestRun(t.app.db, 'w1', { leaseSeconds: 5, maxAttempts: 2 });
    await t.ownerSql`update backtest_run set cancel_requested = true where id = ${run.id}`;
    const beat = startHeartbeat({
      databaseUrl: t.appUrl,
      runId: run.id,
      userId,
      workerId: 'w1',
      leaseSeconds: 5,
      everyMs: 100,
    });
    // The thread takes a moment to start.
    for (let i = 0; i < 100 && !beat.cancelRequested; i++)
      await new Promise((r) => setTimeout(r, 50));
    expect(beat.cancelRequested).toBe(true);
    await beat.stop();
  }, 20_000);

  it('runs a back test with its heartbeat and clears the progress when done', async () => {
    const run = await queueRun();
    const outcome = await processNextRun({
      db: t.app.db,
      provider,
      workerId: 'w1',
      logger: quiet,
      databaseUrl: t.appUrl,
      heartbeat: { everyMs: 100 },
    });
    expect(outcome).toBe('completed');
    const stored = await asUser((tx) => getBacktest(tx, run.id));
    expect(stored?.status).toBe('completed');
    expect(stored?.progress).toBeNull();
  }, 30_000);

  it('tries a run whose worker stopped responding once more, then fails it', async () => {
    const lapse = (id: string) =>
      t.ownerSql`update backtest_run set lease_expires_at = now() - interval '1 second' where id = ${id}`;
    // First attempt lapses; the default retry picks it up and finishes it.
    const retried = await queueRun();
    await claimBacktestRun(t.app.db, 'dead', { leaseSeconds: 60, maxAttempts: 2 });
    await lapse(retried.id);
    expect(await processNextRun({ db: t.app.db, provider, workerId: 'w1', logger: quiet })).toBe(
      'completed',
    );
    // Two lapsed attempts: the run fails instead of a third.
    const dead = await queueRun();
    await claimBacktestRun(t.app.db, 'dead', { leaseSeconds: 60, maxAttempts: 2 });
    await lapse(dead.id);
    await claimBacktestRun(t.app.db, 'dead', { leaseSeconds: 60, maxAttempts: 2 });
    await lapse(dead.id);
    expect(await processNextRun({ db: t.app.db, provider, workerId: 'w1', logger: quiet })).toBe(
      'idle',
    );
    const failed = await asUser((tx) => getBacktest(tx, dead.id));
    expect(failed?.status).toBe('failed');
    expect(failed?.error).toMatch(/stopped responding/);
  }, 30_000);
});
