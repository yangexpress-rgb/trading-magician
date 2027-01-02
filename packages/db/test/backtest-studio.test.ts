import {
  DEFAULT_BACKTEST_INPUTS,
  MAX_BACKTEST_BARS,
  STUDIO_DAILY_MAX_BARS,
  STUDIO_HOURLY_MAX_BARS,
} from '@tm/backtest';
import { createDefinition, newWheelDefinition, type StrategyDefinition } from '@tm/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  backtestRunnerStatus,
  BACKTEST_WAITING_TEXT,
  claimStudioBacktestRun,
  recordStudioStore,
  releaseRun,
  setBacktestRunsOn,
  STUDIO_OFFLINE_AFTER_MS,
  studioRunOwner,
  studioWorkerId,
  startBarLimit,
} from '../src/backtest-studio';
import {
  claimBacktestRun,
  completeRun,
  getBacktest,
  heartbeatRun,
  listBacktests,
  recordRunner,
  renewLease,
  startBacktest,
} from '../src/backtests';
import type { Transaction } from '../src/client';
import { companionHello, pairCompanion } from '../src/companion';
import { provisionWorkspace } from '../src/provision';
import { auditEvents, instruments, tradingAccounts, users } from '../src/schema';
import { createStrategy } from '../src/strategies';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * N817 (ADR 0223, decision 9): "Back tests run on: Railway / Studio". The setting at claim
 * time decides: while it is the Studio, Railway's worker claims nothing and runs wait, saying
 * why; only the ML host's pairing claims them; switching back
 * lets the worker take the waiting runs. A Studio lease is held as studio:<connection>.
 */

let t: TestDatabase;
let admin: string;
let member: string;
let demoA: string;
let account: string;
let adminAccount: string;
let studio: string;
let macbook: string;

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const QUEUE = { leaseSeconds: 30, maxAttempts: 2 };
const inputs = {
  ...DEFAULT_BACKTEST_INPUTS,
  initialCapital: '10000',
  from: '2024-01-02',
  to: '2024-06-28',
};

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

function stockDefinition(accountId = account): StrategyDefinition {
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
    accountId,
    quantity: { type: 'units' as const, value: '10', rounding: 'down' as const },
    orderType: 'market' as const,
    timeInForce: 'day' as const,
    timing: { mode: 'immediate' as const },
  };
  def.entry.orders = [{ id: 'buy', legLabel: 'Buy A', side: 'buy', ...leg }];
  def.exit.orders = [{ id: 'sell', legLabel: 'Sell A', side: 'sell', ...leg }];
  return def;
}

/** A range every bar size allows. */
const SHORT = { from: '2024-06-03', to: '2024-06-28' };

/** The same strategy, its Entry reading another bar size. */
function readingBars(
  interval: '1h' | '5m' | '15m' | '30m' | '4h' | '1w',
  accountId = account,
): StrategyDefinition {
  const def = stockDefinition(accountId);
  const [entry] = def.entry.condition.children;
  if (entry?.kind === 'comparison' && entry.left.kind === 'market') entry.left.interval = interval;
  return def;
}

async function queueRun(
  definition: StrategyDefinition = stockDefinition(),
  patch: Partial<typeof inputs> = {},
) {
  const s = await as(member, (tx) => createStrategy(tx, member, { name: 'Studio', definition }));
  return as(member, (tx) => startBacktest(tx, member, s.id, { ...inputs, ...patch }));
}

const setRunsOn = (runsOn: 'railway' | 'studio') =>
  as(admin, (tx) => setBacktestRunsOn(tx, admin, runsOn));

/** Makes the Studio's last contact `ago` milliseconds back. */
async function studioSeen(ago: number) {
  await t.ownerSql`update research_companion set seen_at = now() - make_interval(secs => ${ago / 1000})
    where connection_id = ${studio}`;
  await t.ownerSql`update agent_connection set last_used_at = null where id = ${studio}`;
}

async function expireLease(runId: string) {
  await t.ownerSql`update backtest_run set lease_expires_at = now() - interval '1 second' where id = ${runId}`;
}

beforeAll(async () => {
  t = await createTestDatabase();
  admin = await createUser('studio-admin@example.test');
  member = await createUser('studio-member@example.test');
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${admin})`);
  await provisionWorkspace(t.app.db, { userId: member, displayName: 'M' });
  await provisionWorkspace(t.app.db, { userId: admin, displayName: 'A' });
  const rows = await t.owner.db.select().from(instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  account = (await as(member, (tx) => tx.select().from(tradingAccounts)))[0]!.id;
  adminAccount = (await as(admin, (tx) => tx.select().from(tradingAccounts)))[0]!.id;
  await t.ownerSql`update entitlement set overrides = '{"concurrentBacktests": 10, "backtestRunsPerDay": 100}'::jsonb`;
  const pair = async () => {
    const conn = (await as(admin, (tx) => pairCompanion(tx, admin))).connection.id;
    await as(admin, (tx) =>
      companionHello(
        tx,
        { connectionId: conn, userId: admin },
        { version: '0.4.0', platform: 'darwin-arm64', commit: '41fcca70deadbeef' },
      ),
    );
    return conn;
  };
  studio = await pair();
  macbook = await pair();
  await t.ownerSql`insert into lab_host (id, connection_id) values (1, ${studio})`;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

beforeEach(async () => {
  await t.ownerSql`delete from backtest_run`;
  await t.ownerSql`delete from backtest_runner_setting`;
  await studioSeen(0);
});

describe('back tests run on Railway or the Mac Studio (N817)', () => {
  it('runs on Railway by default, recording the setting at claim', async () => {
    expect((await backtestRunnerStatus(t.app.db)).runsOn).toBe('railway');
    const run = await queueRun();
    expect(run.waitingFor).toBeNull();
    expect(await claimStudioBacktestRun(t.app.db, studio)).toBeNull();
    expect((await claimBacktestRun(t.app.db, 'railway-1', QUEUE))?.runId).toBe(run.id);
    expect((await as(member, (tx) => getBacktest(tx, run.id))).claimedUnder).toBe('railway');
  });

  it('only a platform admin changes it, and the change is audited', async () => {
    const refused = await as(member, (tx) => setBacktestRunsOn(tx, member, 'studio')).catch(
      (e: unknown) => e as Error & { cause?: Error },
    );
    expect(String(refused?.cause?.message)).toMatch(/only a platform admin/);
    await setRunsOn('studio');
    const status = await backtestRunnerStatus(t.app.db);
    expect(status).toMatchObject({
      runsOn: 'studio',
      studio: { online: true, commit: '41fcca70deadbeef', version: '0.4.0' },
    });
    expect(status.changedAt).not.toBeNull();
    const audit = await as(admin, (tx) =>
      tx
        .select()
        .from(auditEvents)
        .where(sql`${auditEvents.action} = 'backtest.runs_on_changed'`),
    );
    expect(audit.at(-1)?.context).toEqual({ from: 'railway', to: 'studio' });
  });

  it('while it is the Studio, the worker claims nothing and the run waits, saying why', async () => {
    await setRunsOn('studio');
    const run = await queueRun();
    expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
    const waiting = await as(member, (tx) => getBacktest(tx, run.id));
    expect(waiting).toMatchObject({ status: 'queued', waitingFor: 'studio' });
    // No contact for more than 35 minutes: offline, and the run still waits (no fallback).
    await studioSeen(STUDIO_OFFLINE_AFTER_MS + 60_000);
    const [listed] = await as(member, (tx) => listBacktests(tx, run.strategyId, 5));
    expect(listed?.waitingFor).toBe('studio_offline');
    expect(BACKTEST_WAITING_TEXT.studio_offline).toBe(
      'The Mac Studio is offline; this run waits until it is back',
    );
    expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
    // Switching back lets the worker take it.
    await setRunsOn('railway');
    expect((await claimBacktestRun(t.app.db, 'railway-1', QUEUE))?.runId).toBe(run.id);
  });

  it('only the ML host pairing claims, under its own lease', async () => {
    await setRunsOn('studio');
    const run = await queueRun();
    expect(await claimStudioBacktestRun(t.app.db, macbook)).toBeNull();
    const claim = await claimStudioBacktestRun(t.app.db, studio);
    expect(claim).toEqual({ runId: run.id, userId: member });
    const worker = studioWorkerId(studio);
    expect(await studioRunOwner(t.app.db, run.id, studio)).toBe(member);
    expect(await studioRunOwner(t.app.db, run.id, macbook)).toBeNull();
    const held = await as(member, (tx) => getBacktest(tx, run.id));
    expect(held).toMatchObject({ status: 'running', claimedUnder: 'studio', waitingFor: null });
    expect(
      await as(member, (tx) =>
        heartbeatRun(tx, run.id, worker, 300, { stage: 'loading', done: 0, total: 0 }),
      ),
    ).toEqual({ cancelRequested: false });
    expect(
      await as(member, (tx) =>
        recordStudioStore(tx, run.id, worker, {
          version: '12',
          dataThrough: '2026-12-23',
          fetched: 'daily bars for 2026-12-23 (KO)',
        }),
      ),
    ).toBe(true);
    const shown = await as(member, (tx) => getBacktest(tx, run.id));
    expect(shown).toMatchObject({
      storeVersion: '12',
      dataThrough: '2026-12-23',
      storeFetched: 'daily bars for 2026-12-23 (KO)',
    });
  });

  it('runs back tests with option legs on the Studio (N867)', async () => {
    process.env.OPTIONS_TRADING_ENABLED = 'true';
    onTestFinished(() => {
      delete process.env.OPTIONS_TRADING_ENABLED;
    });
    await setRunsOn('studio');
    const wheel = await queueRun(newWheelDefinition({ underlyingId: demoA, accountId: account }));
    expect(wheel.waitingFor).toBe('studio');
    expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
    expect((await claimStudioBacktestRun(t.app.db, studio))?.runId).toBe(wheel.id);
    // Railway's worker takes them again once the setting is Railway.
    await setRunsOn('railway');
    const next = await queueRun(newWheelDefinition({ underlyingId: demoA, accountId: account }));
    expect((await claimBacktestRun(t.app.db, 'railway-1', QUEUE))?.runId).toBe(next.id);
  });

  it.each([
    ['5m', { from: '2016-01-05', to: '2016-01-29' }],
    ['1h', { from: '2016-01-05', to: '2016-03-31' }],
  ] as const)(
    'runs %s back tests on the Studio, from the first day Alpaca has bars (N862, N864, N893)',
    async (interval, before) => {
      await setRunsOn('studio');
      const run = await queueRun(readingBars(interval), SHORT);
      expect(run.inputs.interval).toBe(interval);
      expect(run.waitingFor).toBe('studio');
      expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
      expect((await claimStudioBacktestRun(t.app.db, studio))?.runId).toBe(run.id);
      // Its warm-up reaches back into 2015, where neither runner has bars: no reason to go to Railway.
      const early = await queueRun(readingBars(interval), before);
      expect(early.waitingFor).toBe('studio');
      expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
      expect((await claimStudioBacktestRun(t.app.db, studio))?.runId).toBe(early.id);
    },
  );

  it.each([
    ['15m', '5m'],
    ['30m', '5m'],
    ['4h', '1h'],
    ['1w', '1d'],
  ] as const)(
    'runs back tests reading %s bars on the Studio, never on Railway (N955)',
    async (interval, steps) => {
      await setRunsOn('studio');
      const run = await queueRun(readingBars(interval), SHORT);
      expect(run.inputs.interval).toBe(steps);
      expect(run.waitingFor).toBe('studio');
      expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
      expect((await claimStudioBacktestRun(t.app.db, studio))?.runId).toBe(run.id);
    },
  );

  it('pins hourly and 5-minute runs to the Studio (N836, N844)', async () => {
    const pin = async (interval: '1h' | '5m') => {
      const s = await as(admin, (tx) =>
        createStrategy(tx, admin, {
          name: interval,
          definition: readingBars(interval, adminAccount),
        }),
      );
      return as(admin, (tx) =>
        startBacktest(tx, admin, s.id, { ...inputs, ...SHORT }, { pinnedRunner: 'studio' }),
      );
    };
    for (const interval of ['1h', '5m'] as const) {
      const run = await pin(interval);
      expect(run.waitingFor).toBe('studio');
      expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
      expect((await claimStudioBacktestRun(t.app.db, studio))?.runId).toBe(run.id);
    }
  });

  it('sends a run the Studio finds it cannot serve to Railway (N836)', async () => {
    await setRunsOn('studio');
    const run = await queueRun();
    await claimStudioBacktestRun(t.app.db, studio);
    const worker = studioWorkerId(studio);
    await as(member, (tx) => releaseRun(tx, run.id, worker, { optionsLegs: true }));
    expect(await claimStudioBacktestRun(t.app.db, studio)).toBeNull();
    expect((await claimBacktestRun(t.app.db, 'railway-1', QUEUE))?.runId).toBe(run.id);
  });

  it('shows a correction beside what a run recorded (N836)', async () => {
    const run = await queueRun();
    expect(run.runNote).toBeNull();
    await t.ownerSql`update backtest_run set run_note = 'The commit shown is wrong.' where id = ${run.id}`;
    const [listed] = await as(member, (tx) => listBacktests(tx, run.strategyId, 5));
    expect(listed?.runNote).toBe('The commit shown is wrong.');
  });

  it('hands a run back to the queue without counting the attempt', async () => {
    await setRunsOn('studio');
    const run = await queueRun();
    await claimStudioBacktestRun(t.app.db, studio);
    const worker = studioWorkerId(studio);
    // N820: what the claim recorded, engine and runner commits, is cleared with the rest.
    await as(member, (tx) =>
      recordRunner(tx, run.id, worker, {
        name: 'Mac Studio',
        commit: '9d62b6e42f7f',
        runnerCommit: '2a827e7aaaaa',
      }),
    );
    expect(await as(member, (tx) => releaseRun(tx, run.id, 'someone-else'))).toBe(false);
    expect(await as(member, (tx) => releaseRun(tx, run.id, worker))).toBe(true);
    const back = await as(member, (tx) => getBacktest(tx, run.id));
    expect(back).toMatchObject({
      status: 'queued',
      startedAt: null,
      ranOn: null,
      ranCommit: null,
      runnerCommit: null,
      claimedUnder: null,
      waitingFor: 'studio',
    });
    const [row] = await t.ownerSql<{ attempts: number }[]>`
      select attempts from backtest_run where id = ${run.id}`;
    expect(row?.attempts).toBe(0);
    // The lease is gone: the Studio can no longer renew it.
    expect(await as(member, (tx) => renewLease(tx, run.id, worker, 60))).toBeNull();
  });

  it('a lapsed Studio lease goes back to the queue, and Railway takes it once switched back', async () => {
    await setRunsOn('studio');
    const run = await queueRun();
    await claimStudioBacktestRun(t.app.db, studio);
    await expireLease(run.id);
    expect(await studioRunOwner(t.app.db, run.id, studio)).toBe(member);
    // The Studio takes it again (attempt 2) ...
    expect((await claimStudioBacktestRun(t.app.db, studio))?.runId).toBe(run.id);
    await expireLease(run.id);
    await setRunsOn('railway');
    // ... and out of attempts it is ended, as the worker's queue always has.
    expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
    expect((await as(member, (tx) => getBacktest(tx, run.id))).status).toBe('failed');
  });

  it('a Studio run completes as the worker would, and the lease guards it', async () => {
    await setRunsOn('studio');
    const run = await queueRun();
    await claimStudioBacktestRun(t.app.db, studio);
    const result = {
      engineVersion: 'test',
      dataVersions: ['demo@1'],
      assumptions: [],
      sharpeMethod: 'x',
      metrics: { netReturnPct: '1' },
      equity: [],
      trades: [],
      fills: [],
      contributions: [],
      warnings: [],
    } as unknown as Parameters<typeof completeRun>[4];
    expect(await as(member, (tx) => completeRun(tx, member, run.id, 'railway-1', result))).toBe(
      null,
    );
    expect(
      await as(member, (tx) => completeRun(tx, member, run.id, studioWorkerId(studio), result)),
    ).toBe('completed');
    expect(await studioRunOwner(t.app.db, run.id, studio)).toBeNull();
  });

  it('a revoked host pairing claims nothing', async () => {
    await setRunsOn('studio');
    await queueRun();
    await t.ownerSql`update agent_connection set revoked_at = now() where id = ${studio}`;
    onTestFinished(async () => {
      await t.ownerSql`update agent_connection set revoked_at = null where id = ${studio}`;
    });
    expect(await claimStudioBacktestRun(t.app.db, studio)).toBeNull();
    expect((await backtestRunnerStatus(t.app.db)).studio).toBeNull();
  });
});

describe('a platform admin pins one run to the Mac Studio for parity (N824)', () => {
  async function pinnedRun(definition = stockDefinition(adminAccount)) {
    const s = await as(admin, (tx) => createStrategy(tx, admin, { name: 'Pin', definition }));
    return as(admin, (tx) => startBacktest(tx, admin, s.id, inputs, { pinnedRunner: 'studio' }));
  }

  it('waits for the Studio while the setting stays Railway; Railway never claims it', async () => {
    const pinned = await pinnedRun();
    const plain = await queueRun();
    expect(pinned.waitingFor).toBe('studio');
    expect(plain.waitingFor).toBeNull();
    // Railway takes only the run that isn't pinned.
    expect((await claimBacktestRun(t.app.db, 'railway-1', QUEUE))?.runId).toBe(plain.id);
    expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
    // Only the ML host takes the pinned one, under its own lease.
    expect(await claimStudioBacktestRun(t.app.db, macbook)).toBeNull();
    expect(await claimStudioBacktestRun(t.app.db, studio)).toEqual({
      runId: pinned.id,
      userId: admin,
    });
    expect(await claimStudioBacktestRun(t.app.db, studio)).toBeNull();
    expect((await as(admin, (tx) => getBacktest(tx, pinned.id))).claimedUnder).toBe('studio');
    const audit = await as(admin, (tx) =>
      tx
        .select()
        .from(auditEvents)
        .where(sql`${auditEvents.action} = 'backtest.requested'`),
    );
    expect(audit.find((a) => a.resourceId === pinned.id)?.context).toMatchObject({
      pinnedRunner: 'studio',
    });
  });

  it('says the Studio is offline when it is, and still waits for it', async () => {
    const pinned = await pinnedRun();
    await studioSeen(STUDIO_OFFLINE_AFTER_MS + 60_000);
    expect((await as(admin, (tx) => getBacktest(tx, pinned.id))).waitingFor).toBe('studio_offline');
    expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
  });

  it('refuses anyone but a platform admin', async () => {
    const s = await as(member, (tx) =>
      createStrategy(tx, member, { name: 'Member', definition: stockDefinition() }),
    );
    await expect(
      as(member, (tx) => startBacktest(tx, member, s.id, inputs, { pinnedRunner: 'studio' })),
    ).rejects.toThrow(/platform admin/);
  });

  it('pins a run with option legs too (N846)', async () => {
    process.env.OPTIONS_TRADING_ENABLED = 'true';
    onTestFinished(() => {
      delete process.env.OPTIONS_TRADING_ENABLED;
    });
    const run = await pinnedRun(
      newWheelDefinition({ underlyingId: demoA, accountId: adminAccount }),
    );
    expect(run.waitingFor).toBe('studio');
    expect(await claimBacktestRun(t.app.db, 'railway-1', QUEUE)).toBeNull();
    expect((await claimStudioBacktestRun(t.app.db, studio))?.runId).toBe(run.id);
  });
});

describe("the Mac Studio's hourly limit at start (N1003)", () => {
  const hourly = Array.from({ length: 512 }, (_, i) => ({
    spec: {
      instrumentId: `m${i}`,
      interval: '1h' as const,
      adjustment: 'split_and_dividend' as const,
      session: 'regular' as const,
    },
    bars: 60,
    from: '2023-01-03',
    to: '2024-12-31',
  }));
  it("gives a run headed for the Studio its hourly limit, and any other run Railway's", () => {
    const studioBound = { pinnedRunner: null, railwayOnly: false, runsOn: 'studio' as const };
    expect(startBarLimit(hourly, studioBound)).toBe(STUDIO_HOURLY_MAX_BARS);
    expect(
      startBarLimit(hourly, { ...studioBound, pinnedRunner: 'studio', runsOn: 'railway' }),
    ).toBe(STUDIO_HOURLY_MAX_BARS);
    expect(startBarLimit(hourly, { ...studioBound, runsOn: 'railway' })).toBe(MAX_BACKTEST_BARS);
    expect(startBarLimit(hourly, { ...studioBound, railwayOnly: true })).toBe(MAX_BACKTEST_BARS);
    const fiveMinute = hourly.map((p) => ({ ...p, spec: { ...p.spec, interval: '5m' as const } }));
    expect(startBarLimit(fiveMinute, studioBound)).toBe(MAX_BACKTEST_BARS);
  });

  it('gives a daily run headed for the Studio its daily limit (N1004), never one bound for Railway', () => {
    const studioBound = { pinnedRunner: null, railwayOnly: false, runsOn: 'studio' as const };
    const daily = hourly.map((p) => ({ ...p, spec: { ...p.spec, interval: '1d' as const } }));
    expect(startBarLimit(daily, studioBound)).toBe(STUDIO_DAILY_MAX_BARS);
    expect(startBarLimit(daily, { ...studioBound, runsOn: 'railway' })).toBe(MAX_BACKTEST_BARS);
    expect(startBarLimit(daily, { ...studioBound, railwayOnly: true })).toBe(MAX_BACKTEST_BARS);
    expect(
      startBarLimit(daily, { ...studioBound, pinnedRunner: 'railway', runsOn: 'studio' }),
    ).toBe(MAX_BACKTEST_BARS);
  });
});
