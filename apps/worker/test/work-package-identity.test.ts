import {
  decodeWorkPackage,
  DEFAULT_BACKTEST_INPUTS,
  encodeWorkPackage,
  runWorkPackage,
  type BacktestInputs,
} from '@tm/backtest';
import {
  addSeedUnderlyings,
  claimBacktestRun,
  completeRun,
  createFeed,
  failRun,
  loadRunWork,
  createStrategy,
  getBacktest,
  listBacktestTrades,
  provisionWorkspace,
  registerInstrument,
  saveOptionSignal,
  schema,
  startBacktest,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import {
  createDefinition,
  DEFAULT_MACHINE_EXECUTION,
  DEFAULT_MACHINE_RISK,
  newWheelDefinition,
  OPTION_SIGNAL_FIELDS,
  regularSession,
  tradingDays,
  type Bar,
  type HistoricalDataProvider,
  type MachineDefinition,
  type OptionSignalValues,
  type StrategyDefinition,
} from '@tm/domain';
import { createDemoHistoryProvider } from '@tm/market-data';
import Decimal from 'decimal.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWorkPackage } from '../src/backtest-package';
import { processNextRun, userMessage, type BacktestWorkerOptions } from '../src/backtests';
import type { OptionsHistory } from '../src/options-trading/backtest-data';
import { createScenario, syntheticFeed } from './earnings-breakout-scenario';

/**
 * N814 (ADR 0223 B): one back-test code path. The golden files under
 * fixtures/work-package were recorded from the worker before the run was split
 * into a work package and its simulation (UPDATE_GOLDEN=1 records them again).
 * Each fixture runs through processNextRun and must store the same summary,
 * the same result and every trade exactly as then; and again with its work
 * package sent through JSON and run apart from the worker, as the Studio
 * will run it, with the same outcome.
 */

/** How a fixture runs: the worker's processNextRun, or its package through JSON. */
type Via = 'worker' | 'json';
const VIA: Via[] = ['worker', 'json'];

/**
 * Runs the next queued back test. Through JSON: claim it, build its package
 * from Core, encode and decode it, run it with the same bars, and store the
 * result (or the failure) as the worker would.
 */
async function execute(options: BacktestWorkerOptions, via: Via): Promise<void> {
  if (via === 'worker') {
    await processNextRun(options);
    return;
  }
  const { db } = options;
  const workerId = 'w-json';
  const claim = await claimBacktestRun(db, workerId, { leaseSeconds: 120, maxAttempts: 3 });
  if (!claim) throw new Error('Nothing queued');
  const { runId, userId } = claim;
  const inTenant = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(db, { userId }, fn);
  const work = await inTenant((tx) => loadRunWork(tx, runId, workerId));
  if (!work) throw new Error('The run was lost');
  const bars =
    typeof options.provider === 'function'
      ? options.provider(userId, { background: work.inputs.interval === '5m' })
      : options.provider;
  try {
    const built = await buildWorkPackage(
      {
        db,
        userId,
        inTenant,
        ...(options.resolveUniverse ? { resolveUniverse: options.resolveUniverse } : {}),
        stage: () => () => undefined,
        onProgress: async () => undefined,
      },
      runId,
      work,
    );
    const text = encodeWorkPackage(built);
    const pkg = decodeWorkPackage(text);
    expect(pkg).toEqual(built);
    expect(encodeWorkPackage(pkg)).toBe(text);
    const ran = await runWorkPackage(pkg, {
      bars,
      ...(options.optionsHistory ? { optionsHistory: options.optionsHistory } : {}),
    });
    if (ran.status !== 'done') throw new Error(`The run stopped: ${ran.status}`);
    await inTenant((tx) => completeRun(tx, userId, runId, workerId, ran.result));
  } catch (error) {
    await inTenant((tx) => failRun(tx, runId, workerId, userMessage(error)));
  }
}

const GOLDEN = join(import.meta.dirname, 'fixtures', 'work-package');
const UPDATE = process.env.UPDATE_GOLDEN === '1';
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
const demo = createDemoHistoryProvider({ now: () => new Date('2026-10-02T21:00:00Z') });

/**
 * The stored run without its ids: an instrument's id becomes its symbol, any
 * other id <id1>, <id2>… in order of appearance, and object keys are sorted
 * (the stored JSON orders them by the ids, which each database draws afresh).
 */
function normalise(value: unknown, symbols: ReadonlyMap<string, string>): unknown {
  const ids = new Map<string, string>();
  const text = JSON.stringify(value).replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
    (id) => {
      const symbol = symbols.get(id);
      if (symbol) return `<${symbol}>`;
      if (!ids.has(id)) ids.set(id, `<id${ids.size + 1}>`);
      return ids.get(id) as string;
    },
  );
  const sorted = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sorted)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sorted((v as Record<string, unknown>)[k])]),
          )
        : v;
  return sorted(JSON.parse(text));
}

async function stored(
  t: TestDatabase,
  asUser: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>,
  runId: string,
) {
  const rows = await t.owner.db.select().from(schema.instruments);
  const symbols = new Map(rows.map((r) => [r.id, r.symbol]));
  const run = await asUser((tx) => getBacktest(tx, runId));
  const trades =
    run.status === 'completed' ? await asUser((tx) => listBacktestTrades(tx, runId)) : [];
  return normalise(
    {
      status: run.status,
      error: run.error,
      engineVersion: run.engineVersion,
      dataVersions: run.dataVersions,
      metrics: run.metrics,
      result: run.result,
      trades,
    },
    symbols,
  ) as { status: string; result: unknown; trades: unknown[]; metrics: unknown };
}

/**
 * Splits off the intraday data-quality report (N999, ADR 0260). It is written
 * after the simulation and read by nothing in it, so the digest of the rest of
 * the result (orders, fills, positions, equity, conditions, warnings, the
 * daily data quality) stays the one recorded before the report existed, and the
 * report itself is compared in full on its own.
 */
function splitIntraday(result: unknown): { core: unknown; intraday: unknown } {
  if (!result || typeof result !== 'object') return { core: result, intraday: undefined };
  const r = result as Record<string, unknown>;
  const dq = r.dataQuality as Record<string, unknown> | undefined;
  if (!dq || !('intraday' in dq)) return { core: result, intraday: undefined };
  const { intraday, ...daily } = dq;
  return { core: { ...r, dataQuality: daily }, intraday };
}

/**
 * Compares with the golden file: the summary and every trade in full, the
 * whole result but the intraday report by its digest, and the intraday report
 * in full.
 */
function expectGolden(name: string, got: Awaited<ReturnType<typeof stored>>, via: Via) {
  const file = join(GOLDEN, `${name}.json`);
  const { result, ...rest } = got;
  const { core, intraday } = splitIntraday(result);
  const golden = {
    ...rest,
    resultSha256: createHash('sha256').update(JSON.stringify(core)).digest('hex'),
    resultHead: JSON.stringify(core)?.slice(0, 2000) ?? null,
    ...(intraday === undefined ? {} : { intraday }),
  };
  if ((UPDATE && via === 'worker') || !existsSync(file)) {
    if (!UPDATE) throw new Error(`No golden file ${name}.json: run with UPDATE_GOLDEN=1`);
    mkdirSync(GOLDEN, { recursive: true });
    writeFileSync(file, `${JSON.stringify(golden, null, 1)}\n`);
    return;
  }
  const want = JSON.parse(readFileSync(file, 'utf8')) as typeof golden;
  expect(golden.status).toBe(want.status);
  expect(golden.metrics).toEqual(want.metrics);
  expect(golden.trades.length).toBe(want.trades.length);
  golden.trades.forEach((trade, i) => expect(trade).toEqual(want.trades[i]));
  expect(golden.resultSha256).toBe(want.resultSha256);
  expect('intraday' in golden).toBe('intraday' in want);
  expect(golden).toEqual(want);
}

describe('one back-test code path (N814): demo fixtures', () => {
  let t: TestDatabase;
  let userId: string;
  let demoA: string;
  let demoB: string;
  let spy: string;
  let account: string;
  /** The demo paper account's own coverage, put back for the DEMO fixtures. */
  let coverage: string;
  const asUser = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

  beforeAll(async () => {
    t = await createTestDatabase();
    spy = await t.worker.db.transaction((tx) =>
      registerInstrument(tx, {
        assetClass: 'etf',
        symbol: 'SPY',
        venue: 'ARCA',
        displayName: 'SPDR S&P 500 ETF Trust',
        provider: 'alpaca',
        providerId: 'spy-test',
      }),
    );
    await addSeedUnderlyings(t.worker.db, [spy]);
    const nulls = Object.fromEntries(
      OPTION_SIGNAL_FIELDS.map((f) => [f, null]),
    ) as OptionSignalValues;
    for (const [i, d] of tradingDays('2026-08-03', '2026-09-30').entries()) {
      const move = i % 10 < 5 ? 0.025 : 0.015;
      await saveOptionSignal(t.worker.db, {
        underlyingId: spy,
        asOfDate: d,
        values: { ...nulls, expected_move_5d_pct: move, iv30: move * Math.sqrt(365 / 5) },
        ivHistoryDays: 0,
        expiries: [],
        underlyingClose: 500,
        riskFreeRate: 0.04,
        dividendYield: 0,
        source: d < '2026-09-01' ? 'rebuilt' : 'recorded',
        feed: d < '2026-09-01' ? 'alpaca_bars' : 'cboe',
        computedAt: new Date(),
      });
    }
    const [user] = await t.auth.db
      .insert(schema.users)
      .values({ name: 'p', email: 'work-package@example.test' })
      .returning({ id: schema.users.id });
    userId = user!.id;
    await provisionWorkspace(t.app.db, { userId, displayName: 'P' });
    await t.owner.db.update(schema.entitlements).set({ overrides: { activeStrategies: 100 } });
    const rows = await t.owner.db.select().from(schema.instruments);
    demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
    demoB = rows.find((r) => r.symbol === 'DEMO-B')!.id;
    account = (await asUser((tx) => tx.select().from(schema.tradingAccounts)))[0]!.id;
    const [row] = await t.ownerSql<{ c: string }[]>`
      select capabilities->>'coverage' as c from trading_account where id = ${account}`;
    coverage = row!.c;
    await asUser((tx) =>
      createFeed(tx, {
        userId,
        name: 'Alpaca OPRA options (daily)',
        provider: 'cboe_options',
        assetClasses: ['stock', 'etf'],
      }),
    );
  }, 60_000);

  afterAll(async () => {
    await t?.drop();
  });

  async function runOne(
    via: Via,
    name: string,
    definition: StrategyDefinition | MachineDefinition,
    inputs: Partial<BacktestInputs> & { from: string; to: string },
    options: Partial<BacktestWorkerOptions> = {},
    /** SPY is a real listing: the paper account then trades US listings (ADR 0018). */
    us = false,
  ) {
    await t.ownerSql`delete from backtest_run`;
    await t.ownerSql`update trading_account
      set capabilities = jsonb_set(capabilities, '{coverage}', to_jsonb(${us ? 'us' : coverage}::text))
      where id = ${account}`;
    const s = await asUser((tx) => createStrategy(tx, userId, { name, definition }));
    const run = await asUser((tx) =>
      startBacktest(tx, userId, s.id, { ...DEFAULT_BACKTEST_INPUTS, ...inputs }),
    );
    await execute(
      {
        db: t.app.db,
        provider: demo,
        workerId: 'w-golden',
        logger: quiet,
        heartbeatMs: 0,
        ...options,
      },
      via,
    );
    return stored(t, asUser, run.id);
  }

  /** Long DEMO-A while its close is above its 20-day average. */
  function crossover(interval: '1d' | '5m' = '1d'): StrategyDefinition {
    const def = createDefinition();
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
          {
            id: 'DEFENSIVE',
            name: 'Defensive',
            targets: [{ instrumentId: demoB, weightPct: '50' }],
          },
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

  /** SPY's daily bars on every NYSE day: a gentle climb from `base`. */
  const climb = (base: number, step: number): HistoricalDataProvider => ({
    id: 'test-history',
    intervals: ['1d'],
    async getBars(req) {
      const bars: Bar[] = tradingDays(req.from, req.to).flatMap((d, i) => {
        const s = regularSession(d);
        if (!s) return [];
        const v = new Decimal(base + i * step);
        return [{ start: s.open, end: s.close, open: v, high: v, low: v, close: v, volume: v }];
      });
      return { bars, dataVersion: 'test-history@1', warnings: [] };
    },
  });
  const spyBars = climb(500, 0.1);

  /** "SPY expected move % > 2" in, "< 2" out (options signals read point in time). */
  function expectedMoveRule(): StrategyDefinition {
    const def = createDefinition();
    const move = (id: string) => ({
      kind: 'metric' as const,
      id,
      metric: 'options.expected_move_5d_pct',
      params: {},
      instrumentId: spy,
    });
    def.entry.condition.children = [
      {
        kind: 'comparison',
        id: 'wide',
        operator: 'gt',
        left: move('m1'),
        right: { kind: 'constant', id: 'c1', value: '0.02' },
      },
    ];
    def.exit.condition.children = [
      {
        kind: 'comparison',
        id: 'calm',
        operator: 'lt',
        left: move('m2'),
        right: { kind: 'constant', id: 'c2', value: '0.02' },
      },
    ];
    const leg = {
      instrumentId: spy,
      accountId: account,
      quantity: { type: 'units' as const, value: '1', rounding: 'down' as const },
      orderType: 'market' as const,
      timeInForce: 'day' as const,
      timing: { mode: 'immediate' as const },
    };
    def.entry.orders = [{ id: 'buy', legLabel: 'Buy SPY', side: 'buy', ...leg }];
    def.exit.orders = [{ id: 'sell', legLabel: 'Sell SPY', side: 'close', ...leg }];
    return def;
  }

  /** Puts and calls at whole strikes around SPY's price, each expiring on Fridays. */
  function optionsHistory(): OptionsHistory {
    const days = tradingDays('2024-02-20', '2024-07-31');
    const fridays = days.filter((d) => new Date(`${d}T12:00:00Z`).getUTCDay() === 5);
    const occ = (expiry: string, right: 'call' | 'put', strike: number) =>
      `SPY${expiry.slice(2).replaceAll('-', '')}${right === 'call' ? 'C' : 'P'}${String(strike * 1000).padStart(8, '0')}`;
    return {
      contracts: async (q) =>
        fridays
          .filter((e) => e >= q.expirationGte && e <= q.expirationLte)
          .flatMap((expiry) =>
            [48, 49, 50, 51, 52, 53, 54].flatMap((strike) =>
              (['call', 'put'] as const).map((right) => ({
                symbol: occ(expiry, right, strike),
                expiry,
                right,
                strike,
              })),
            ),
          ),
      bars: async (symbols, from, to) =>
        new Map(
          symbols.map((s, k) => [
            s,
            tradingDays(from, to).map((d, i) => {
              const v = 0.5 + ((i + k) % 7) * 0.1;
              return { t: `${d}T04:00:00Z`, o: v, h: v + 0.5, l: v - 0.25, c: v + 0.1, v: 100 };
            }),
          ]),
        ),
    };
  }

  it.each(VIA)('a daily stock strategy (%s)', async (via) => {
    expectGolden(
      'stock-1d',
      await runOne(via, 'Crossover', crossover(), { from: '2023-01-03', to: '2023-12-29' }),
      via,
    );
  });

  it.each(VIA)('a 5-minute stock strategy (%s)', async (via) => {
    expectGolden(
      'stock-5m',
      await runOne(via, 'Crossover 5m', crossover('5m'), { from: '2023-03-01', to: '2023-03-31' }),
      via,
    );
  });

  it.each(VIA)('a state machine (%s)', async (via) => {
    expectGolden(
      'machine',
      await runOne(via, 'Machine', machine(), { from: '2025-01-02', to: '2026-09-30' }),
      via,
    );
  });

  it.each(VIA)('a strategy reading options signals (%s)', async (via) => {
    expectGolden(
      'option-signals',
      await runOne(
        via,
        'Wide moves',
        expectedMoveRule(),
        { from: '2026-08-10', to: '2026-10-16' },
        { provider: spyBars },
        true,
      ),
      via,
    );
  });

  it.each(VIA)('a Wheel (options process) fetching contract bars as it picks (%s)', async (via) => {
    const was = process.env.OPTIONS_TRADING_ENABLED;
    process.env.OPTIONS_TRADING_ENABLED = 'true';
    try {
      let n = 0;
      const wheel = newWheelDefinition({
        underlyingId: spy,
        accountId: account,
        ids: () => `w${++n}`,
      });
      // At the money, about a month out, so the run picks contracts the history lists.
      wheel.entry.orders = wheel.entry.orders.map((o) => ({
        ...o,
        option: {
          ...o.option!,
          strikeRule: { type: 'atm' },
          expiryRule: { targetDte: 30, minDte: 1 },
        },
      }));
      const history = optionsHistory();
      expectGolden(
        'wheel',
        await runOne(
          via,
          'Wheel',
          wheel,
          { from: '2024-03-01', to: '2024-06-28' },
          { provider: climb(50, 0.02), optionsHistory: () => history },
          true,
        ),
        via,
      );
    } finally {
      if (was === undefined) delete process.env.OPTIONS_TRADING_ENABLED;
      else process.env.OPTIONS_TRADING_ENABLED = was;
    }
  });

  it.each(VIA)(
    'a run with no bars in its dates fails on that before its signal reads (%s)',
    async (via) => {
      const late: HistoricalDataProvider = {
        ...spyBars,
        getBars: async (req) => {
          const r = await spyBars.getBars(req);
          return { ...r, bars: r.bars.filter((b) => b.start.slice(0, 10) > req.to) };
        },
      };
      // Its options signals start in August 2026: a second problem, after the first.
      const got = await runOne(
        via,
        'No bars',
        expectedMoveRule(),
        { from: '2025-08-11', to: '2025-10-17' },
        { provider: late },
        true,
      );
      expect(got.status).toBe('failed');
      expectGolden('fails-no-bars', got, via);
    },
  );
});

describe('one back-test code path (N814): group fixtures', () => {
  let t: TestDatabase | undefined;
  afterAll(async () => {
    await t?.drop();
  });

  it.each(VIA)(
    'a Selection group over a list, ranked, reading earnings (%s)',
    async (via) => {
      t = await createTestDatabase();
      const scenario = await createScenario(t, {
        members: 12,
        from: '2025-11-10',
        to: '2026-11-06',
        price: '1d',
        earnings: true,
        ranking: true,
      });
      const started = await scenario.start();
      if (!('runId' in started)) throw new Error(started.refused);
      await execute(
        {
          db: t.app.db,
          provider: syntheticFeed().provider,
          workerId: 'w-golden',
          logger: quiet,
          heartbeatMs: 0,
        },
        via,
      );
      expectGolden('group-list', await stored(t!, scenario.asUser, started.runId), via);
      await t.drop();
      t = undefined;
    },
    60_000,
  );

  it.each(VIA)(
    'a built-in group with point-in-time members (%s)',
    async (via) => {
      t = await createTestDatabase();
      const scenario = await createScenario(t, {
        members: 10,
        from: '2025-11-10',
        to: '2026-11-06',
        price: '1d',
        earnings: false,
        ranking: true,
        universe: 'sp500',
      });
      const started = await scenario.start();
      if (!('runId' in started)) throw new Error(started.refused);
      await execute(
        {
          db: t.app.db,
          provider: syntheticFeed().provider,
          workerId: 'w-golden',
          logger: quiet,
          heartbeatMs: 0,
          resolveUniverse: async () => ({
            ids: scenario.ids,
            warnings: ['Membership is as of 2026-11-01'],
            // Two members join part way, one leaves.
            spans: new Map(
              scenario.ids.map((id, i) => [
                id,
                i === 1
                  ? [{ from: '2026-03-02', to: null }]
                  : i === 2
                    ? [{ from: '2025-01-02', to: '2026-06-01' }]
                    : i === 3
                      ? [{ from: '2026-05-01', to: null }]
                      : [{ from: '2020-01-02', to: null }],
              ]),
            ),
            coverage: { label: 'S&P 500', asOf: '2026-11-01', pointInTime: true, members: 10 },
          }),
        },
        via,
      );
      expectGolden('group-builtin', await stored(t!, scenario.asUser, started.runId), via);
      await t.drop();
      t = undefined;
    },
    60_000,
  );

  it.each(VIA)(
    'some picked members of a list, on 5-minute bars (%s)',
    async (via) => {
      t = await createTestDatabase();
      const scenario = await createScenario(t, {
        members: 6,
        from: '2026-09-01',
        to: '2026-09-30',
        price: '5m',
        earnings: false,
        ranking: false,
      });
      const listed = await t.owner.db.select().from(schema.instruments);
      const symbolOf = new Map(listed.map((r) => [r.id, r.symbol]));
      const run = await scenario.asUser((tx) =>
        startBacktest(tx, scenario.userId, scenario.strategyId, {
          ...DEFAULT_BACKTEST_INPUTS,
          from: '2026-09-01',
          to: '2026-09-30',
          symbols: scenario.ids.slice(0, 4).map((id) => symbolOf.get(id) as string),
        }),
      );
      await execute(
        {
          db: t.app.db,
          provider: syntheticFeed().provider,
          workerId: 'w-golden',
          logger: quiet,
          heartbeatMs: 0,
        },
        via,
      );
      expectGolden('group-picks-5m', await stored(t!, scenario.asUser, run.id), via);
    },
    60_000,
  );
});
