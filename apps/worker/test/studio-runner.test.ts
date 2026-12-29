import {
  DEFAULT_BACKTEST_INPUTS,
  type BacktestInputs,
  type BarSource,
  type OptionsHistory,
} from '@tm/backtest';
import {
  answerCompanionFetches,
  createStrategy,
  getBacktest,
  listBacktestTrades,
  pairCompanion,
  provisionWorkspace,
  registerInstrument,
  schema,
  setBacktestRunsOn,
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
  regularSession,
  tradingDays,
  type MachineDefinition,
  type StrategyDefinition,
} from '@tm/domain';
import { createDemoHistoryProvider } from '@tm/market-data';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
// The other two sides of the trip, from their own apps: the companion's client and job, and
// the web app's companion API, which is what the companion's calls reach.
import { CompanionClient } from '../../companion/src/api';
import { executeWorkPackage } from '../../companion/src/backtest-exec';
import { StudioBacktests } from '../../companion/src/backtest-runner';
import { CloudData } from '../../companion/src/cloud-data';
import {
  handleFetch,
  handleFetchAnswer,
  handleHello,
  handleStudioBacktest,
} from '../../web/lib/server/companion/api';
import { processNextRun } from '../src/backtests';
import { companionFetchAnswerer } from '../src/companion-fetch';
import { claimForStudio } from '../src/studio-backtests';

/**
 * N817 end to end: with "Back tests run on" set to the Mac Studio, Railway's worker leaves a
 * queued run alone; the companion claims it through the fetch queue (the worker builds its
 * work package from Core), runs it with runWorkPackage on bars from a stand-in market store
 * that serves the DEMO provider's bars, renews and completes it through the web app's
 * companion API. The stored result, summary and every trade equal the worker's own run of
 * the same rules and inputs (the N814 identity fixtures' strategies).
 */

const APP = 'https://app.example.test';
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
const demo = createDemoHistoryProvider({ now: () => new Date('2026-10-02T21:00:00Z') });
/** A Saturday: no outlook window. */
const SATURDAY = new Date('2026-12-26T16:00:00Z');
const COMMIT = '41fcca70deadbeef41fcca70deadbeef41fcca70';

let t: TestDatabase;
let admin: string;
let member: string;
let demoA: string;
let demoB: string;
let account: string;
let studioToken: string;

const asMember = <T>(fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId: member }, fn);

/** The stored run without its ids (as the N814 identity test compares runs). */
function normalise(value: unknown): unknown {
  const ids = new Map<string, string>();
  const text = JSON.stringify(value).replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
    (id) => {
      if (!ids.has(id)) ids.set(id, `<id${ids.size + 1}>`);
      return ids.get(id) as string;
    },
  );
  return JSON.parse(text);
}

async function stored(runId: string) {
  const run = await asMember((tx) => getBacktest(tx, runId));
  const trades =
    run.status === 'completed' ? await asMember((tx) => listBacktestTrades(tx, runId)) : [];
  return {
    run,
    compared: normalise({
      status: run.status,
      error: run.error,
      engineVersion: run.engineVersion,
      dataVersions: run.dataVersions,
      dataSource: run.dataSource,
      metrics: run.metrics,
      outcome: run.outcome,
      result: run.result,
      trades,
    }),
  };
}

/** The companion's calls, answered by the web app's handlers. */
const fakeWeb: typeof fetch = async (input, init) => {
  const request = new Request(input as string, init as RequestInit);
  const path = new URL(request.url).pathname.replace('/api/companion/v1', '');
  const deps = { db: t.app.db };
  const answer = /^\/fetches\/([^/]+)$/.exec(path);
  if (answer && request.method === 'GET') return handleFetchAnswer(request, deps, answer[1]!);
  if (path === '/fetches' && request.method === 'POST') return handleFetch(request, deps);
  if (path === '/hello') return handleHello(request, deps);
  const bt = /^\/backtests\/([^/]+)\/([^/]+)$/.exec(path);
  if (bt) return handleStudioBacktest(request, deps, bt[1]!, bt[2]!);
  return new Response('not found', { status: 404 });
};

/** The worker's companion-request loop, one pass, with only the Studio's claim wired. */
const workerPass = () =>
  answerCompanionFetches({
    core: t.worker.db,
    answer: companionFetchAnswerer({
      db: t.worker.db,
      history: () => demo,
      fundamentals: async () => ({ byId: new Map(), warnings: [], unsynced: 0 }),
      members: async () => [],
      patternMembers: async () => ({ members: [], sessionMembers: [], from: '2016-01-01' }),
      studioBacktests: (connectionId, request) =>
        claimForStudio({ db: t.worker.db }, connectionId, request),
    }),
  });

function studio(
  source: { bars: BarSource; optionsHistory?: () => OptionsHistory } = { bars: demo },
) {
  const client = new CompanionClient({ apiBase: APP, token: studioToken, fetch: fakeWeb });
  // Each poll for an answer lets the worker answer first.
  const cloud = new CloudData(client, { pollMs: 1, sleep: async () => void (await workerPass()) });
  const store = {
    ...source,
    version: async () => ({ version: '5', dataThrough: '2026-10-01' }),
    close: async () => undefined,
  };
  return new StudioBacktests({
    client,
    cloud,
    openStore: async () => store,
    execute: (text, hooks) => executeWorkPackage(text, store, hooks),
    engineCommit: () => COMMIT,
    commit: COMMIT,
    now: () => SATURDAY,
    every: () => () => undefined,
  });
}

function crossover(): StrategyDefinition {
  const def = createDefinition();
  delete def.risk.trailingStopPct;
  const px = {
    instrumentId: demoA,
    field: 'close' as const,
    interval: '1d' as const,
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
        { id: 'r3', outcome: { kind: 'go', stateId: 'INVESTED' } },
      ],
    },
    execution: { ...DEFAULT_MACHINE_EXECUTION },
    risk: { ...DEFAULT_MACHINE_RISK },
  };
}

beforeAll(async () => {
  t = await createTestDatabase();
  const user = async (email: string) => {
    const [row] = await t.auth.db
      .insert(schema.users)
      .values({ name: email.split('@')[0] ?? email, email })
      .returning({ id: schema.users.id });
    return row!.id;
  };
  admin = await user('studio-e2e-admin@example.test');
  member = await user('studio-e2e-member@example.test');
  await t.ownerSql`insert into platform_admin (user_id) values (${admin})`;
  await provisionWorkspace(t.app.db, { userId: member, displayName: 'M' });
  await t.owner.db.update(schema.entitlements).set({
    overrides: { activeStrategies: 100, concurrentBacktests: 10, backtestRunsPerDay: 100 },
  });
  const rows = await t.owner.db.select().from(schema.instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  demoB = rows.find((r) => r.symbol === 'DEMO-B')!.id;
  account = (await asMember((tx) => tx.select().from(schema.tradingAccounts)))[0]!.id;
  const paired = await withTenant(t.app.db, { userId: admin }, (tx) => pairCompanion(tx, admin));
  studioToken = paired.token;
  await t.ownerSql`insert into lab_host (id, connection_id) values (1, ${paired.connection.id})`;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

const setRunsOn = (runsOn: 'railway' | 'studio') =>
  withTenant(t.app.db, { userId: admin }, (tx) => setBacktestRunsOn(tx, admin, runsOn));

async function queue(
  definition: StrategyDefinition | MachineDefinition,
  inputs: Partial<BacktestInputs> & { from: string; to: string },
) {
  const s = await asMember((tx) => createStrategy(tx, member, { name: 'Same rules', definition }));
  return () =>
    asMember((tx) => startBacktest(tx, member, s.id, { ...DEFAULT_BACKTEST_INPUTS, ...inputs }));
}

describe('a back test on the Mac Studio equals the worker’s (N817)', () => {
  it.each([
    ['a daily stock strategy', () => crossover(), { from: '2023-01-03', to: '2023-12-29' }],
    ['a state machine', () => machine(), { from: '2025-01-02', to: '2026-09-30' }],
  ] as const)(
    '%s',
    async (_name, definition, inputs) => {
      await t.ownerSql`delete from backtest_run`;
      const start = await queue(definition(), inputs);

      // On Railway: the worker's own path.
      await setRunsOn('railway');
      const onRailway = await start();
      const worker = {
        db: t.app.db,
        provider: demo,
        workerId: 'w-railway',
        logger: quiet,
        heartbeatMs: 0,
      };
      expect(await processNextRun(worker)).toBe('completed');
      const railway = await stored(onRailway.id);
      expect(railway.run.claimedUnder).toBe('railway');
      // N820: Railway names one commit.
      expect(railway.run.runnerCommit).toBeNull();

      // On the Studio: the worker leaves it; the run says it waits for the Mac Studio.
      await setRunsOn('studio');
      const onStudio = await start();
      expect(await processNextRun(worker)).toBe('idle');
      const waiting = async () => (await asMember((tx) => getBacktest(tx, onStudio.id))).waitingFor;
      // Never in contact yet: offline, and the run waits.
      await t.ownerSql`delete from research_companion`;
      await t.ownerSql`update agent_connection set last_used_at = null`;
      expect(await waiting()).toBe('studio_offline');
      await new CompanionClient({ apiBase: APP, token: studioToken, fetch: fakeWeb }).hello({
        version: '0.4.0',
        platform: 'darwin-arm64',
        commit: COMMIT,
      });
      expect(await waiting()).toBe('studio');

      const runner = studio();
      expect(await runner.pass()).toEqual({ claimed: [onStudio.id], running: [onStudio.id] });
      await runner.settle();
      expect(runner.last).toEqual({ runId: onStudio.id, outcome: 'completed' });

      const mac = await stored(onStudio.id);
      expect(mac.run).toMatchObject({
        status: 'completed',
        ranOn: 'Mac Studio',
        ranCommit: COMMIT,
        // N820: main's companion runs its engine from its own checkout: one commit.
        runnerCommit: null,
        claimedUnder: 'studio',
        storeVersion: '5',
        dataThrough: '2026-10-01',
      });
      expect(mac.compared).toEqual(railway.compared);
      // Something was compared: the result's equity, and the stock strategy's trades.
      const got = mac.compared as { result: { equity: unknown[] }; trades: unknown[] };
      expect(got.result.equity.length).toBeGreaterThan(100);
      if (_name === 'a daily stock strategy') expect(got.trades.length).toBeGreaterThan(0);
      // Nothing else is waiting.
      expect(await runner.pass()).toMatchObject({ claimed: [] });
    },
    60_000,
  );
});

describe('an options back test on the Mac Studio equals the worker’s (N846)', () => {
  /** SPY climbing gently from 50, and its calls and puts at whole strikes on Fridays. */
  const bars: BarSource & { id: string; intervals: ['1d'] } = {
    id: 'test-history',
    intervals: ['1d'],
    getBars: async (req) => ({
      bars: tradingDays(req.from, req.to).map((d, i) => {
        const { open: start, close: end } = regularSession(d)!;
        const v = new Decimal(50 + i * 0.02);
        return { start, end, open: v, high: v, low: v, close: v, volume: v };
      }),
      dataVersion: 'test-history@1',
      warnings: [],
    }),
  };
  const fridays = tradingDays('2024-02-20', '2024-07-31').filter(
    (d) => new Date(`${d}T12:00:00Z`).getUTCDay() === 5,
  );
  const history: OptionsHistory = {
    contracts: async (q) =>
      fridays
        .filter((e) => e >= q.expirationGte && e <= q.expirationLte)
        .flatMap((expiry) =>
          [48, 49, 50, 51, 52, 53, 54].flatMap((strike) =>
            (['call', 'put'] as const).map((right) => ({
              symbol: `SPY${expiry.slice(2).replaceAll('-', '')}${right === 'call' ? 'C' : 'P'}${String(strike * 1000).padStart(8, '0')}`,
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

  it('a Wheel pinned to the Studio', async () => {
    process.env.OPTIONS_TRADING_ENABLED = 'true';
    onTestFinished(() => {
      delete process.env.OPTIONS_TRADING_ENABLED;
    });
    await t.ownerSql`delete from backtest_run`;
    const [{ capabilities: held }] = (await t.ownerSql`
      select capabilities from trading_account where id = ${account}`) as [
      { capabilities: unknown },
    ];
    const spy = await t.worker.db.transaction((tx) =>
      registerInstrument(tx, {
        assetClass: 'etf',
        symbol: 'SPY',
        venue: 'ARCA',
        displayName: 'SPDR S&P 500 ETF Trust',
        provider: 'alpaca',
        providerId: 'spy-test',
      }),
    );
    // The demo account trades US-listed symbols for this test.
    await t.ownerSql`update trading_account
      set capabilities = jsonb_set(capabilities, '{coverage}', '"us"') where id = ${account}`;
    onTestFinished(async () => {
      await t.ownerSql`update trading_account set capabilities = ${t.ownerSql.json(held as never)}
        where id = ${account}`;
    });
    const wheel = newWheelDefinition({ underlyingId: spy, accountId: account });
    wheel.entry.orders = wheel.entry.orders.map((o) => ({
      ...o,
      option: {
        ...o.option!,
        strikeRule: { type: 'atm' },
        expiryRule: { targetDte: 30, minDte: 1 },
      },
    }));
    const start = await queue(wheel, { from: '2024-03-01', to: '2024-06-28' });
    await setRunsOn('railway');
    const onRailway = await start();
    const worker = {
      db: t.app.db,
      provider: bars,
      optionsHistory: () => history,
      workerId: 'w-railway',
      logger: quiet,
      heartbeatMs: 0,
    };
    expect(await processNextRun(worker)).toBe('completed');

    // Pinned as an admin's run is; the setting stays Railway.
    const onStudio = await start();
    await t.ownerSql`update backtest_run set pinned_runner = 'studio', railway_only = false
      where id = ${onStudio.id}`;
    expect(await processNextRun(worker)).toBe('idle');
    const runner = studio({ bars, optionsHistory: () => history });
    expect(await runner.pass()).toEqual({ claimed: [onStudio.id], running: [onStudio.id] });
    await runner.settle();
    expect(runner.last).toEqual({ runId: onStudio.id, outcome: 'completed' });

    const [railway, mac] = [await stored(onRailway.id), await stored(onStudio.id)];
    expect(mac.run.ranOn).toBe('Mac Studio');
    expect(mac.compared).toEqual(railway.compared);
    // A process reports its contracts sold, not stock trades.
    const got = mac.compared as { result: { process: { sales: unknown[] } } };
    expect(got.result.process.sales.length).toBeGreaterThan(0);
  }, 60_000);
});

describe('a Studio claim names the engine and the runner commits (N820)', () => {
  const ENGINE = '9d62b6e42f7f65299f310a13d5891c4c55000ba7';
  const RUNNER = '2a827e7bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const claimAs = async (request: Record<string, unknown>) => {
    const client = new CompanionClient({ apiBase: APP, token: studioToken, fetch: fakeWeb });
    const cloud = new CloudData(client, {
      pollMs: 1,
      sleep: async () => void (await workerPass()),
    });
    const answer = await cloud.ask<{ run: { runId: string } | null }>('backtest_claim', request);
    const runId = answer.run!.runId;
    const run = await asMember((tx) => getBacktest(tx, runId));
    await client.backtestRelease(runId, 'outlook_window');
    return { ranOn: run.ranOn, ranCommit: run.ranCommit, runnerCommit: run.runnerCommit };
  };

  it('records runnerCommit beside ran_commit, and a companion from before N820 still claims', async () => {
    await t.ownerSql`delete from backtest_run`;
    await setRunsOn('studio');
    const start = await queue(crossover(), { from: '2023-01-03', to: '2023-03-31' });
    await start();
    const store = { version: '5', dataThrough: '2026-10-01' };
    // The fallback build: the engine from the store's checkout, the runner from its own.
    expect(await claimAs({ commit: ENGINE, runnerCommit: RUNNER, store })).toEqual({
      ranOn: 'Mac Studio',
      ranCommit: ENGINE,
      runnerCommit: RUNNER,
    });
    // Today's companions send no runnerCommit.
    expect(await claimAs({ commit: ENGINE, store })).toEqual({
      ranOn: 'Mac Studio',
      ranCommit: ENGINE,
      runnerCommit: null,
    });
    await setRunsOn('railway');
  }, 60_000);
});

describe('near the afternoon outlook runs the Studio takes short back tests only (N947)', () => {
  const store = { version: '5', dataThrough: '2026-10-01' };
  const ask = (request: Record<string, unknown>) => {
    const client = new CompanionClient({ apiBase: APP, token: studioToken, fetch: fakeWeb });
    const cloud = new CloudData(client, {
      pollMs: 1,
      sleep: async () => void (await workerPass()),
    });
    return {
      client,
      answer: cloud.ask<{
        run: { runId: string } | null;
        skipped: { runId: string; outcome: string }[];
      }>('backtest_claim', request),
    };
  };
  const sp500 = (): StrategyDefinition => {
    const CONTEXT = '00000000-0000-0000-0000-000000000000';
    const def = JSON.parse(
      JSON.stringify(crossover()).replaceAll(demoA, CONTEXT),
    ) as StrategyDefinition;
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
    return def;
  };
  const long = async (id: string) =>
    (
      await t.ownerSql<{ studio_long: boolean }[]>`
      select studio_long from backtest_run where id = ${id}`
    )[0]?.studio_long;

  it('passes over a group run, marks it, and gives it to the next claim without shortOnly', async () => {
    await t.ownerSql`delete from backtest_run`;
    await setRunsOn('studio');
    // The group run is queued first, so a plain claim would take it first.
    const group = await (await queue(sp500(), { from: '2023-01-03', to: '2023-03-31' }))();
    const single = await (await queue(crossover(), { from: '2023-01-03', to: '2023-03-31' }))();

    const short = ask({ commit: COMMIT, store, shortOnly: true });
    const first = await short.answer;
    expect(first.run?.runId).toBe(single.id);
    expect(first.skipped).toEqual([{ runId: group.id, outcome: 'long_wait' }]);
    expect(await long(group.id)).toBe(true);
    const [back] = await t.ownerSql<{ status: string; attempts: number }[]>`
      select status, attempts from backtest_run where id = ${group.id}`;
    expect(back).toEqual({ status: 'queued', attempts: 0 });
    await short.client.backtestRelease(single.id, 'outlook_window');

    // Short only again: the marked run is passed over without being taken.
    const again = await ask({ commit: COMMIT, store, shortOnly: true }).answer;
    expect(again.run?.runId).toBe(single.id);
    expect(again.skipped).toEqual([]);
    await t.ownerSql`update backtest_run set status = 'canceled', finished_at = now(), lease_owner = null, lease_expires_at = null where id = ${single.id}`;

    // A claim without shortOnly (after 16:51) takes the group run.
    const after = await ask({ commit: COMMIT, store }).answer;
    const taken = after.run?.runId ?? after.skipped.find((s) => s.runId === group.id)?.runId;
    expect(taken).toBe(group.id);
    await setRunsOn('railway');
  }, 60_000);
});
