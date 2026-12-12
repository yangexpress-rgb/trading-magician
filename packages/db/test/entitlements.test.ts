import { createDefinition, type AccountCapabilities, type StrategyDefinition } from '@tm/domain';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPlatform,
  loadPlatformToCheck,
  recordPlatformCheck,
  updateAccount,
} from '../src/brokers';
import { setPlatformAdmin } from '../src/admin';
import type { Transaction } from '../src/client';
import { createCredential } from '../src/credentials';
import {
  assertWithinLimit,
  listOfferedPlans,
  loadEntitlement,
  loadPersonEntitlement,
  loadUsage,
  PlanLimitError,
  hasRoomFor,
} from '../src/entitlements';
import { resumeRuntimeByUser } from '../src/order-views';
import { createFeed } from '../src/feeds';
import { provisionWorkspace } from '../src/provision';
import {
  entitlements,
  instruments,
  plans,
  strategyRuntimes,
  tradingAccounts,
  users,
} from '../src/schema';
import { generateCredentialKeyPair } from '../src/sealed';
import {
  createStrategy,
  deleteStrategy,
  duplicateStrategy,
  startStrategy,
  updateStrategy,
} from '../src/strategies';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

let t: TestDatabase;
let free: string;
let pro: string;
let freeAccount: string;
let demoA: string;
const keys = generateCredentialKeyPair();

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const asWorker = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.worker.db, { userId }, fn);

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert failed');
  return row.id;
}

async function planLimit(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, 'expected a plan limit').toBeInstanceOf(PlanLimitError);
  return error as PlanLimitError;
}

function definition(accountId: string): StrategyDefinition {
  const def = createDefinition();
  const series = {
    instrumentId: demoA,
    field: 'close' as const,
    interval: '1d' as const,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
    offset: 0,
  };
  const cmp = (id: string) => ({
    kind: 'comparison' as const,
    id,
    operator: 'lt' as const,
    left: { kind: 'market' as const, id: `${id}-px`, ...series },
    right: { kind: 'constant' as const, id: `${id}-k`, value: '1' },
  });
  def.entry.condition.children = [cmp('in')];
  def.exit.condition.children = [cmp('out')];
  const leg = {
    instrumentId: demoA,
    accountId,
    quantity: { type: 'units' as const, value: '1', rounding: 'down' as const },
    orderType: 'market' as const,
    timeInForce: 'day' as const,
    timing: { mode: 'immediate' as const },
  };
  def.entry.orders = [{ id: 'buy', legLabel: 'Buy', side: 'buy', ...leg }];
  def.exit.orders = [{ id: 'sell', legLabel: 'Sell', side: 'sell', ...leg }];
  return def;
}

async function start(userId: string, name: string, accountId: string) {
  let s = await as(userId, (tx) =>
    createStrategy(tx, userId, { name, definition: definition(accountId) }),
  );
  s = await as(userId, (tx) =>
    updateStrategy(tx, userId, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
  );
  return as(userId, (tx) =>
    startStrategy(tx, userId, s.id, {
      rowVersion: s.rowVersion,
      confirmed: true,
      acknowledgedWarnings: ['no_backtest'],
    }),
  );
}

async function alpacaKey(userId: string) {
  return as(userId, (tx) =>
    createCredential(tx, {
      userId,
      provider: 'alpaca',
      label: 'Alpaca key',
      fields: { keyId: 'PKTESTKEYID00000001', secretKey: 'test-secret-value-0000000000000001' },
      publicKey: keys.publicKey,
    }),
  );
}

const US: AccountCapabilities = {
  assetClasses: ['stock', 'etf'],
  orderTypes: ['market', 'limit'],
  timeInForce: ['day', 'gtc'],
  sides: ['buy', 'sell'],
  extendedHours: false,
  shortSelling: false,
  fractionalQuantity: true,
  atomicMultiLeg: false,
  coverage: 'us',
};

beforeAll(async () => {
  t = await createTestDatabase();
  // The harness starts workspaces on the dev plan; here the catalog's real default applies.
  await t.owner.db.execute(sql`update plan set is_default = false`);
  await t.owner.db.execute(sql`update plan set is_default = true where code = 'free'`);
  free = await createUser('plan-free@example.test');
  pro = await createUser('plan-pro@example.test');
  await provisionWorkspace(t.app.db, { userId: free, displayName: 'Free' });
  await provisionWorkspace(t.app.db, { userId: pro, displayName: 'Pro', planCode: 'pro' });
  demoA = (await t.owner.db.select().from(instruments)).find((r) => r.symbol === 'DEMO-A')!.id;
  freeAccount = (await as(free, (tx) => tx.select().from(tradingAccounts)))[0]!.id;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('plan catalog', () => {
  it('offers Free and Pro, and starts new workspaces on Free', async () => {
    const offered = await as(free, listOfferedPlans);
    expect(offered.map((p) => [p.code, p.priceMinor])).toEqual([
      ['free', 0],
      ['pro', 2000],
    ]);
    expect(offered[0]?.limits).toMatchObject({
      savedStrategies: 3,
      activeStrategies: 1,
      backtestRunsPerDay: 10,
      connectedAccounts: 1,
      paperIntegrations: false,
      realIntegrations: false,
    });
    expect(await as(free, loadEntitlement)).toMatchObject({ planCode: 'free', planName: 'Free' });
    expect(await as(pro, loadEntitlement)).toMatchObject({ planCode: 'pro' });
  });

  it('is read-only to the app, and no plan can allow real-money trading', async () => {
    await expect(as(free, (tx) => tx.update(plans).set({ priceMinor: 0 }))).rejects.toThrow();
    await expect(
      as(free, (tx) => tx.update(entitlements).set({ planCode: 'pro' })),
    ).rejects.toThrow();
    await expect(
      t.owner.db
        .update(plans)
        .set({ limits: { realIntegrations: true } })
        .where(eq(plans.code, 'pro')),
    ).rejects.toMatchObject({ cause: { constraint_name: 'plan_paper_only' } });
  });
});

describe('platform admins and the saved-strategy cap (N249)', () => {
  async function fill(userId: string, n: number) {
    for (let i = 1; i <= n; i += 1) {
      await as(userId, (tx) => createStrategy(tx, userId, { name: `Strategy ${i}` }));
    }
  }

  it('refuses a non-admin Pro user a 26th strategy, with the usual message', async () => {
    const user = await createUser('cap-pro@example.test');
    await provisionWorkspace(t.app.db, { userId: user, displayName: 'Pro', planCode: 'pro' });
    await fill(user, 25);
    const e = await planLimit(as(user, (tx) => createStrategy(tx, user, { name: 'Strategy 26' })));
    expect(e.details).toEqual({
      limit: 'savedStrategies',
      planCode: 'pro',
      planName: 'Pro',
      allowed: 25,
      used: 25,
    });
    expect(e.message).toBe(
      'The Pro plan keeps up to 25 strategies. Delete one, or upgrade. See Settings › Subscription and billing to upgrade.',
    );
  });

  it('refuses a non-admin Free user a 4th strategy', async () => {
    const user = await createUser('cap-free@example.test');
    await provisionWorkspace(t.app.db, { userId: user, displayName: 'Free' });
    await fill(user, 3);
    const e = await planLimit(as(user, (tx) => createStrategy(tx, user, { name: 'Strategy 4' })));
    expect(e.details).toMatchObject({ limit: 'savedStrategies', planCode: 'free', allowed: 3 });
    expect(e.message).toMatch(/Free plan keeps up to 3 strategies\. Delete one, or upgrade\./);
  });

  it('lets an admin on Pro save a 26th and 27th strategy, numbered as usual', async () => {
    const user = await createUser('cap-admin@example.test');
    await provisionWorkspace(t.app.db, { userId: user, displayName: 'Admin', planCode: 'pro' });
    await setPlatformAdmin(t.owner.db, t.auth.db, 'cap-admin@example.test', true);
    await fill(user, 25);
    const s26 = await as(user, (tx) => createStrategy(tx, user, { name: 'Strategy 26' }));
    const s27 = await as(user, (tx) => duplicateStrategy(tx, user, s26.id));
    expect((await as(user, loadUsage)).savedStrategies).toBe(27);
    // Lab numbers come from one counter shared by everyone (ADR 0066), so the
    // 26th and 27th simply take the next two, as anyone's would.
    const seq = (n: string | null) => Number(/^S(\d{5})-/.exec(n ?? '')?.[1]);
    expect(seq(s26.labNumber)).toBeGreaterThan(0);
    expect(seq(s27.labNumber)).toBe(seq(s26.labNumber) + 1);
  });

  it('lets an admin run more strategies at once than the plan allows, on Start and Resume (N250)', async () => {
    const user = await createUser('cap-admin-free@example.test');
    await provisionWorkspace(t.app.db, { userId: user, displayName: 'Admin' });
    await setPlatformAdmin(t.owner.db, t.auth.db, 'cap-admin-free@example.test', true);
    await fill(user, 4); // past Free's 3: exempt
    const account = (await as(user, (tx) => tx.select().from(tradingAccounts)))[0]!.id;
    await start(user, 'Runner', account);
    await start(user, 'Second runner', account); // past Free's 1 at a time: exempt
    const running = await as(user, (tx) => tx.select().from(strategyRuntimes));
    expect(running.filter((r) => r.status === 'running')).toHaveLength(2);

    // Pause one (as a plan change would), start a third, then resume: still fine.
    await t.owner.db
      .update(strategyRuntimes)
      .set({ status: 'paused', pauseReason: 'test' })
      .where(eq(strategyRuntimes.id, running[0]!.id));
    await start(user, 'Third runner', account);
    await as(user, (tx) => resumeRuntimeByUser(tx, user, running[0]!.id));
    const after = await as(user, (tx) => tx.select().from(strategyRuntimes));
    expect(after.filter((r) => r.status === 'running')).toHaveLength(3);
  });

  it('still holds a non-admin to the plan on Resume', async () => {
    const user = await createUser('cap-free-resume@example.test');
    await provisionWorkspace(t.app.db, { userId: user, displayName: 'Free' });
    const account = (await as(user, (tx) => tx.select().from(tradingAccounts)))[0]!.id;
    const allow = (n: number) =>
      t.owner.db
        .update(entitlements)
        .set({ overrides: { activeStrategies: n } })
        .where(eq(entitlements.userId, user));
    await allow(2);
    await start(user, 'Runner', account);
    await start(user, 'Second runner', account);
    const [first] = await as(user, (tx) => tx.select().from(strategyRuntimes));
    await t.owner.db
      .update(strategyRuntimes)
      .set({ status: 'paused', pauseReason: 'test' })
      .where(eq(strategyRuntimes.id, first!.id));
    await allow(1);
    const e = await planLimit(as(user, (tx) => resumeRuntimeByUser(tx, user, first!.id)));
    expect(e.details).toMatchObject({ limit: 'activeStrategies', allowed: 1, used: 1 });
    expect(e.message).toMatch(
      /^The Free plan runs 1 strategy at a time\. Stop one first, or upgrade\./,
    );
  });

  it("gives an admin 1,000 back tests a day instead of the plan's allowance (N621)", async () => {
    const user = await createUser('cap-admin-backtests@example.test');
    await provisionWorkspace(t.app.db, { userId: user, displayName: 'Admin', planCode: 'pro' });
    await setPlatformAdmin(t.owner.db, t.auth.db, 'cap-admin-backtests@example.test', true);
    // Past Pro's 100: fine for an admin.
    await as(user, (tx) => assertWithinLimit(tx, user, 'backtestRunsPerDay', 101));
    await as(user, (tx) => assertWithinLimit(tx, user, 'backtestRunsPerDay', 1_000));
    const e = await planLimit(
      as(user, (tx) => assertWithinLimit(tx, user, 'backtestRunsPerDay', 1_001)),
    );
    expect(e.details).toMatchObject({ limit: 'backtestRunsPerDay', allowed: 1_000, used: 0 });
    expect(e.message).toBe('Admins can run 1,000 back tests a day. Try again tomorrow.');
    const mine = await as(user, loadPersonEntitlement);
    expect(mine.limits.backtestRunsPerDay).toBe(1_000);
    expect(mine.adminAllowances).toEqual(['backtestRunsPerDay', 'concurrentBacktests']);
    expect(mine.adminExempt).toEqual(['savedStrategies', 'activeStrategies', 'connectedAccounts']);
    // The plan itself, and the plain entitlement the worker reads, are unchanged.
    expect((await as(user, loadEntitlement)).limits.backtestRunsPerDay).toBe(100);
  });

  it('keeps a non-admin Pro user at 100 back tests a day (N621)', async () => {
    const user = await createUser('cap-pro-backtests@example.test');
    await provisionWorkspace(t.app.db, { userId: user, displayName: 'Pro', planCode: 'pro' });
    await as(user, (tx) => assertWithinLimit(tx, user, 'backtestRunsPerDay', 100));
    const e = await planLimit(
      as(user, (tx) => assertWithinLimit(tx, user, 'backtestRunsPerDay', 101)),
    );
    expect(e.details).toMatchObject({ limit: 'backtestRunsPerDay', allowed: 100 });
    expect(e.message).toMatch(/^The Pro plan allows 100 back tests a day\./);
    const mine = await as(user, loadPersonEntitlement);
    expect(mine.limits.backtestRunsPerDay).toBe(100);
    expect(mine.adminAllowances).toEqual([]);
    expect(mine.adminExempt).toEqual([]);
  });

  it('lets an admin turn on more accounts and queue 25 back tests (N707)', async () => {
    const user = await createUser('cap-admin-accounts@example.test');
    await provisionWorkspace(t.app.db, { userId: user, displayName: 'Admin' });
    await setPlatformAdmin(t.owner.db, t.auth.db, 'cap-admin-accounts@example.test', true);
    // Past Free's 1 account: exempt.
    await as(user, (tx) => assertWithinLimit(tx, user, 'connectedAccounts', 2));
    await as(user, (tx) => assertWithinLimit(tx, user, 'concurrentBacktests', 25));
    const e = await planLimit(
      as(user, (tx) => assertWithinLimit(tx, user, 'concurrentBacktests', 26)),
    );
    expect(e.details).toMatchObject({ limit: 'concurrentBacktests', allowed: 25 });
    expect(e.message).toBe(
      'Admins can have 25 back tests waiting or running at once. Wait for one to finish.',
    );
  });

  it("lets the worker's account discovery turn on an admin's extra account (N712)", async () => {
    const admin = await createUser('cap-admin-worker@example.test');
    await provisionWorkspace(t.app.db, { userId: admin, displayName: 'Admin' });
    await setPlatformAdmin(t.owner.db, t.auth.db, 'cap-admin-worker@example.test', true);
    // Free allows 1 active account and the built-in paper one fills it.
    expect(await asWorker(admin, (tx) => hasRoomFor(tx, 'connectedAccounts'))).toBe(true);
    const member = await createUser('cap-member-worker@example.test');
    await provisionWorkspace(t.app.db, { userId: member, displayName: 'Member' });
    expect(await asWorker(member, (tx) => hasRoomFor(tx, 'connectedAccounts'))).toBe(false);
  });

  it('still holds a non-admin to the accounts limit', async () => {
    const user = await createUser('cap-free-accounts@example.test');
    await provisionWorkspace(t.app.db, { userId: user, displayName: 'Free' });
    const e = await planLimit(
      as(user, (tx) => assertWithinLimit(tx, user, 'connectedAccounts', 2)),
    );
    expect(e.details).toMatchObject({ limit: 'connectedAccounts', allowed: 1 });
  });
});

describe('limits', () => {
  it('keeps the saved strategies within the plan, counting copies and freeing deleted ones', async () => {
    const a = await as(free, (tx) => createStrategy(tx, free, { name: 'One' }));
    await as(free, (tx) => createStrategy(tx, free, { name: 'Two' }));
    await as(free, (tx) => duplicateStrategy(tx, free, a.id));
    const e = await planLimit(as(free, (tx) => createStrategy(tx, free, { name: 'Four' })));
    expect(e.details).toEqual({
      limit: 'savedStrategies',
      planCode: 'free',
      planName: 'Free',
      allowed: 3,
      used: 3,
    });
    expect(e.message).toMatch(/Free plan keeps up to 3 strategies/);
    await planLimit(as(free, (tx) => duplicateStrategy(tx, free, a.id)));

    await as(free, (tx) => deleteStrategy(tx, free, a.id, { rowVersion: a.rowVersion }));
    await as(free, (tx) => createStrategy(tx, free, { name: 'Four' }));
    expect((await as(free, loadUsage)).savedStrategies).toBe(3);
  });

  it("applies a change to the catalog at once, without touching anyone's entitlement", async () => {
    await t.owner.db.execute(
      sql`update plan set limits = jsonb_set(limits, '{savedStrategies}', '10') where code = 'free'`,
    );
    await as(free, (tx) => createStrategy(tx, free, { name: 'Five' }));
    expect((await as(free, loadEntitlement)).limits.savedStrategies).toBe(10);
  });

  it('runs only as many strategies at once as the plan allows', async () => {
    await start(free, 'Runner', freeAccount);
    const e = await planLimit(start(free, 'Second runner', freeAccount));
    expect(e.details).toMatchObject({ limit: 'activeStrategies', allowed: 1, used: 1 });
  });

  it('keeps Free on the built-in paper broker, with its own market data (ADR 0039)', async () => {
    const credential = await alpacaKey(free);
    const platform = await planLimit(
      as(free, (tx) =>
        createPlatform(tx, {
          userId: free,
          name: 'Alpaca',
          provider: 'alpaca',
          credentialId: credential.id,
        }),
      ),
    );
    expect(platform.details).toMatchObject({ limit: 'paperIntegrations', allowed: false });
    const feed = await as(free, (tx) =>
      createFeed(tx, {
        userId: free,
        name: 'Alpaca data',
        provider: 'alpaca',
        credentialId: credential.id,
        assetClasses: ['stock'],
      }),
    );
    expect(feed.provider).toBe('alpaca');
    // A plan without market data still can't add a feed.
    await t.owner.db
      .update(entitlements)
      .set({ overrides: { liveData: false } })
      .where(eq(entitlements.userId, free));
    const refused = await planLimit(
      as(free, (tx) =>
        createFeed(tx, {
          userId: free,
          name: 'More data',
          provider: 'alpaca',
          credentialId: credential.id,
          assetClasses: ['stock'],
        }),
      ),
    );
    expect(refused.details).toMatchObject({ limit: 'liveData' });
    await t.owner.db
      .update(entitlements)
      .set({ overrides: {} })
      .where(eq(entitlements.userId, free));
  });

  it('leaves an account past the limit off, and refuses to turn it on', async () => {
    // Pro with a per-user exception: two active accounts, the demo one and one more.
    await t.owner.db
      .update(entitlements)
      .set({ overrides: { connectedAccounts: 2 } })
      .where(eq(entitlements.userId, pro));
    const credential = await alpacaKey(pro);
    const platform = await as(pro, (tx) =>
      createPlatform(tx, {
        userId: pro,
        name: 'Alpaca',
        provider: 'alpaca',
        credentialId: credential.id,
      }),
    );
    await asWorker(pro, async (tx) => {
      await recordPlatformCheck(tx, {
        userId: pro,
        platform: (await loadPlatformToCheck(tx, platform.id))!,
        now: new Date(),
        ok: true,
        accounts: ['PA0000000001', 'PA0000000002'].map((externalId) => ({
          externalId,
          displayId: `••••${externalId.slice(-4)}`,
          currency: 'USD',
          nickname: `Alpaca paper ••••${externalId.slice(-4)}`,
          capabilities: US,
        })),
      });
    });
    const accounts = await as(pro, (tx) =>
      tx
        .select()
        .from(tradingAccounts)
        .where(eq(tradingAccounts.brokerConnectionId, platform.id))
        .orderBy(tradingAccounts.externalId),
    );
    expect(accounts.map((a) => a.isActive)).toEqual([true, false]);
    const off = accounts[1]!;
    const e = await planLimit(
      as(pro, (tx) =>
        updateAccount(tx, { userId: pro, id: off.id, rowVersion: off.rowVersion, active: true }),
      ),
    );
    expect(e.details).toMatchObject({ limit: 'connectedAccounts', allowed: 2, used: 2 });
  });
});
