import { DEFAULT_BACKTEST_INPUTS, encodeValue } from '@tm/backtest';
import {
  cancelBacktest,
  claimBacktestRun,
  claimStudioBacktestRun,
  createStrategy,
  createTokenConnection,
  getBacktest,
  pairCompanion,
  provisionWorkspace,
  schema,
  setBacktestRunsOn,
  EARLIER_SHARE_NOTE,
  startBacktest,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { createDefinition, type StrategyDefinition } from '@tm/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handleHello, handleStudioBacktest } from '@/lib/server/companion/api';

/**
 * N817: the Mac Studio's side of a back test it holds, through the companion API. Only the
 * pairing whose lease is on the run is answered; the run is written in its owner's tenant.
 */

const APP_URL = 'https://app.example.test';
let t: TestDatabase;
let admin: string;
let member: string;
let demoA: string;
let account: string;
let studioToken: string;
let studioId: string;
let otherToken: string;
let agentToken: string;

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);

const post = (path: string, token: string | null, body?: unknown, raw?: string) =>
  new Request(`${APP_URL}/api/companion/v1/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: raw ?? JSON.stringify(body ?? {}),
  });

const act = (runId: string, action: string, token: string, body?: unknown, raw?: string) =>
  handleStudioBacktest(
    post(`backtests/${runId}/${action}`, token, body, raw),
    { db: t.app.db },
    runId,
    action,
  );

function definition(): StrategyDefinition {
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
    accountId: account,
    quantity: { type: 'units' as const, value: '10', rounding: 'down' as const },
    orderType: 'market' as const,
    timeInForce: 'day' as const,
    timing: { mode: 'immediate' as const },
  };
  def.entry.orders = [{ id: 'buy', legLabel: 'Buy A', side: 'buy', ...leg }];
  def.exit.orders = [{ id: 'sell', legLabel: 'Sell A', side: 'sell', ...leg }];
  return def;
}

/** A run queued and claimed by the Studio. */
async function held(): Promise<string> {
  const s = await as(member, (tx) =>
    createStrategy(tx, member, { name: 'Studio run', definition: definition() }),
  );
  const run = await as(member, (tx) =>
    startBacktest(tx, member, s.id, {
      ...DEFAULT_BACKTEST_INPUTS,
      initialCapital: '10000',
      from: '2024-01-02',
      to: '2024-03-28',
    }),
  );
  expect((await claimStudioBacktestRun(t.app.db, studioId))?.runId).toBe(run.id);
  return run.id;
}

const result = (trades: unknown[] = []) => ({
  engineVersion: 'test-engine',
  dataVersions: ['demo-history@1'],
  assumptions: ['Results are estimates'],
  sharpeMethod: 'test',
  metrics: { netReturnPct: '1.5', cycles: trades.length },
  equity: [],
  trades,
  fills: [],
  contributions: [],
  warnings: [],
});

const STORE = {
  version: '7',
  dataThrough: '2026-12-23',
  fetched: 'daily bars for 2026-12-23 (KO)',
};

beforeAll(async () => {
  t = await createTestDatabase();
  const user = async (email: string) => {
    const [row] = await t.auth.db
      .insert(schema.users)
      .values({ name: email.split('@')[0] ?? email, email })
      .returning({ id: schema.users.id });
    return row!.id;
  };
  admin = await user('studio-web-admin@example.test');
  member = await user('studio-web-member@example.test');
  await t.ownerSql`insert into platform_admin (user_id) values (${admin})`;
  await provisionWorkspace(t.app.db, { userId: member, displayName: 'M' });
  const rows = await t.owner.db.select().from(schema.instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  account = (await as(member, (tx) => tx.select().from(schema.tradingAccounts)))[0]!.id;
  await t.ownerSql`update entitlement set overrides = '{"concurrentBacktests": 10, "backtestRunsPerDay": 100}'::jsonb`;
  const studio = await as(admin, (tx) => pairCompanion(tx, admin));
  studioToken = studio.token;
  studioId = studio.connection.id;
  otherToken = (await as(admin, (tx) => pairCompanion(tx, admin))).token;
  agentToken = (
    await as(admin, (tx) =>
      createTokenConnection(tx, admin, {
        profileId: 'claude-code',
        name: 'Agent',
        scope: 'operate',
        expiry: 'none',
      }),
    )
  ).token;
  await t.ownerSql`insert into lab_host (id, connection_id) values (1, ${studioId})`;
  await as(admin, (tx) => setBacktestRunsOn(tx, admin, 'studio'));
});

afterAll(async () => {
  await t?.drop();
});

beforeEach(async () => {
  await t.ownerSql`delete from backtest_run`;
});

describe('the Mac Studio back-test endpoints (N817)', () => {
  it('a hello records the commit the companion runs', async () => {
    const r = await handleHello(
      post('hello', studioToken, {
        version: '0.4.0',
        platform: 'darwin-arm64',
        commit: '41fcca70deadbeef',
      }),
      { db: t.app.db },
    );
    expect(r.status).toBe(200);
    const [row] = await t.ownerSql<{ commit: string }[]>`
      select "commit" from research_companion where connection_id = ${studioId}`;
    expect(row?.commit).toBe('41fcca70deadbeef');
    const bad = await handleHello(
      post('hello', studioToken, { version: '0.4.0', platform: 'x', commit: 'not a sha' }),
      { db: t.app.db },
    );
    expect(bad.status).toBe(400);
  });

  it('renews the lease with progress, for the holding pairing only', async () => {
    const runId = await held();
    const progress = { stage: 'simulating', done: 10, total: 100 };
    expect((await act(runId, 'heartbeat', agentToken, progress)).status).toBe(401);
    expect((await act(runId, 'heartbeat', otherToken, progress)).status).toBe(409);
    expect((await act(runId, 'heartbeat', studioToken, { stage: 'nope' })).status).toBe(400);
    expect((await act(runId, 'explode', studioToken, progress)).status).toBe(404);
    expect((await act('not-a-uuid', 'heartbeat', studioToken, progress)).status).toBe(400);
    const r = await act(runId, 'heartbeat', studioToken, progress);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ cancelRequested: false, leaseSeconds: 300 });
    const run = await as(member, (tx) => getBacktest(tx, runId));
    expect(run.progress).toMatchObject({ stage: 'simulating', done: 10, total: 100 });
    expect(run.progress).not.toHaveProperty('symbols');
    // N949: waiting for the store's update, naming what for.
    const wait = { stage: 'waiting_update', done: 0, total: 0, symbols: ['NEW'] };
    expect((await act(runId, 'heartbeat', studioToken, wait)).status).toBe(200);
    const waiting = await as(member, (tx) => getBacktest(tx, runId));
    expect(waiting.progress).toMatchObject(wait);
  });

  it('stores a checked result with the store version, and refuses a malformed or huge one', async () => {
    const refused = await held();
    const bad = await act(refused, 'complete', studioToken, {
      result: encodeValue({ ...result(), trades: [{ cycle: 'x' }] }),
      store: STORE,
    });
    expect(bad.status).toBe(400);
    // It ends saying what was refused, not left to lapse and run again (N830).
    const ended = await as(member, (tx) => getBacktest(tx, refused));
    expect(ended).toMatchObject({ status: 'failed', failure: { cause: 'engine' } });
    expect(ended.error).toContain("refused the Mac Studio's result (trades.0.cycle:");
    const tooBig = await held();
    const huge = handleStudioBacktest(
      new Request(`${APP_URL}/api/companion/v1/backtests/${tooBig}/complete`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${studioToken}`,
          'content-type': 'application/json',
          'content-length': String(65 * 1024 * 1024),
        },
        body: '{}',
      }),
      { db: t.app.db },
      tooBig,
      'complete',
    );
    expect((await huge).status).toBe(413);
    const over = await as(member, (tx) => getBacktest(tx, tooBig));
    expect(over).toMatchObject({ status: 'failed' });
    expect(over.error).toContain('it is larger than 64 MB');
    const runId = await held();
    const trade = {
      cycle: 1,
      status: 'closed',
      entryTime: '2024-01-03T14:30:00.000Z',
      exitTime: '2024-01-05T14:30:00.000Z',
      legs: [],
      grossPnl: '10',
      costs: '0',
      netPnl: '10',
      returnPct: '1',
    };
    const ok = await act(runId, 'complete', studioToken, {
      result: encodeValue(result([trade])),
      store: STORE,
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: 'completed' });
    const run = await as(member, (tx) => getBacktest(tx, runId));
    expect(run).toMatchObject({
      status: 'completed',
      storeVersion: '7',
      dataThrough: '2026-12-23',
      storeFetched: 'daily bars for 2026-12-23 (KO)',
      claimedUnder: 'studio',
      engineVersion: 'test-engine',
    });
    // Finished: the lease is gone, so a second complete is refused.
    expect(
      (await act(runId, 'complete', studioToken, { result: encodeValue(result()), store: STORE }))
        .status,
    ).toBe(409);
  });

  it('stores a result whose warnings are as long as the run makes them (N830)', async () => {
    const runId = await held();
    // The note every stock back test on SIP bars carries.
    const note =
      "Each day's open is the official opening auction price (SIP auctions), so at-the-open orders fill there; a day without an auction print keeps the first trade";
    const warnings = [
      { code: `data:${note}`, message: note, count: 1 },
      // One warning names every stock whose bars stop, so it grows with the group.
      {
        code: 'bars_stopped',
        message: Array.from({ length: 300 }, (_, i) => `SYM${i} (2024-03-05)`).join(', '),
        count: 300,
      },
    ];
    const ok = await act(runId, 'complete', studioToken, {
      result: encodeValue({ ...result(), warnings }),
      store: STORE,
    });
    expect(ok.status).toBe(200);
    const run = await as(member, (tx) => getBacktest(tx, runId));
    expect(run).toMatchObject({ status: 'completed', result: { warnings } });
  });

  it('fails a run with the Studio’s words', async () => {
    const runId = await held();
    const r = await act(runId, 'fail', studioToken, { message: 'No bars for DEMO-A in the store' });
    expect(r.status).toBe(200);
    const run = await as(member, (tx) => getBacktest(tx, runId));
    expect(run).toMatchObject({ status: 'failed', error: 'No bars for DEMO-A in the store' });
  });

  it('hands a run back to the Studio when only the store was busy, never to Railway (N949)', async () => {
    // The sentence the installed Studio sends, word for word.
    const busy =
      "The Mac Studio's market store lacks data for this run and could not fetch it: Another backfill or update is running on this store.";
    const runId = await held();
    await t.ownerSql`update backtest_run set pinned_runner = 'studio' where id = ${runId}`;
    const r = await act(runId, 'fail', studioToken, { message: busy });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: 'queued' });
    const run = await as(member, (tx) => getBacktest(tx, runId));
    expect(run).toMatchObject({ status: 'queued', error: null, runNote: null, ranOn: null });
    const queue = { leaseSeconds: 60, maxAttempts: 3 };
    expect(await claimBacktestRun(t.app.db, 'railway-1', queue)).toBeNull();
    expect((await claimStudioBacktestRun(t.app.db, studioId))?.runId).toBe(runId);

    const canceled = await held();
    await as(member, (tx) => cancelBacktest(tx, member, canceled));
    const c = await act(canceled, 'fail', studioToken, { message: busy });
    expect(await c.json()).toEqual({ status: 'canceled' });
  });

  it('sends a run on an earlier share of a ticker to Railway, and says why (N902)', async () => {
    const message =
      "The Mac Studio's market store lacks daily bars for RAD (its present share trades since 2019-04-22): only an earlier share traded under this ticker then";
    const runId = await held();
    const r = await act(runId, 'fail', studioToken, { message });
    expect(await r.json()).toEqual({ status: 'queued' });
    const run = await as(member, (tx) => getBacktest(tx, runId));
    expect(run).toMatchObject({ status: 'queued', error: null, runNote: EARLIER_SHARE_NOTE });
    expect(await claimStudioBacktestRun(t.app.db, studioId)).toBeNull();
    const queue = { leaseSeconds: 60, maxAttempts: 3 };
    expect((await claimBacktestRun(t.app.db, 'railway-1', queue))?.runId).toBe(runId);
  });

  it('hands a run back to the queue before an outlook window', async () => {
    const runId = await held();
    expect((await act(runId, 'release', studioToken, { reason: 'lunch' })).status).toBe(400);
    const r = await act(runId, 'release', studioToken, { reason: 'outlook_window' });
    expect(r.status).toBe(200);
    const run = await as(member, (tx) => getBacktest(tx, runId));
    expect(run).toMatchObject({ status: 'queued', waitingFor: 'studio' });
  });

  it('hands an hourly run back at the hourly limit, passed over by short-only claims (N1003)', async () => {
    const runId = await held();
    const r = await act(runId, 'release', studioToken, { reason: 'hourly_limit' });
    expect(r.status).toBe(200);
    const [row] =
      await t.ownerSql`select status, studio_long from backtest_run where id = ${runId}`;
    expect(row).toMatchObject({ status: 'queued', studio_long: true });
    const queue = { leaseSeconds: 60, maxAttempts: 3 };
    expect(
      await claimStudioBacktestRun(t.app.db, studioId, { ...queue, shortOnly: true }),
    ).toBeNull();
    expect((await claimStudioBacktestRun(t.app.db, studioId, queue))?.runId).toBe(runId);
  });

  it('ends a canceled run, and says so when no cancel was asked', async () => {
    const runId = await held();
    expect((await act(runId, 'canceled', studioToken)).status).toBe(409);
    await as(member, (tx) => cancelBacktest(tx, member, runId));
    const beat = await act(runId, 'heartbeat', studioToken, {
      stage: 'loading',
      done: 0,
      total: 0,
    });
    expect(await beat.json()).toMatchObject({ cancelRequested: true });
    expect((await act(runId, 'canceled', studioToken)).status).toBe(200);
    expect((await as(member, (tx) => getBacktest(tx, runId))).status).toBe('canceled');
  });

  it('a lapsed lease taken by another runner is lost to the Studio', async () => {
    const runId = await held();
    await t.ownerSql`update backtest_run set lease_expires_at = now() - interval '1 second' where id = ${runId}`;
    await as(admin, (tx) => setBacktestRunsOn(tx, admin, 'railway'));
    try {
      expect(
        (await claimBacktestRun(t.app.db, 'railway-1', { leaseSeconds: 60, maxAttempts: 3 }))
          ?.runId,
      ).toBe(runId);
      const r = await act(runId, 'heartbeat', studioToken, { stage: 'loading', done: 0, total: 0 });
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('lease_lost');
    } finally {
      await as(admin, (tx) => setBacktestRunsOn(tx, admin, 'studio'));
    }
  });
});
