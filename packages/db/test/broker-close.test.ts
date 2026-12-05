import {
  checkPreTradeRisk,
  createDefinition,
  newCycleState,
  type BrokerUpdate,
  type OrderIntent,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adjustmentsThrough, recordAccountAdjustment } from '../src/account-adjustments';
import { listBrokerFees, recordBrokerFees, shareFee } from '../src/broker-fees';
import type { Transaction } from '../src/client';
import {
  applyBrokerUpdates,
  idempotencyKey,
  markOrderSubmitted,
  recordOrderIntent,
} from '../src/orders';
import { loadLedger } from '../src/performance';
import { performanceSummary } from '../src/performance-views';
import { provisionWorkspace } from '../src/provision';
import {
  accountValuations,
  executionIncidents,
  instruments,
  strategyCycles,
  strategyRuntimes,
  tradingAccounts,
  users,
} from '../src/schema';
import { createStrategy, pinDraftVersion } from '../src/strategies';
import { withTenant } from '../src/tenant';
import {
  finalizeValuation,
  loadAccountToValue,
  provisionalCloses,
  recordValuation,
  type CloseLine,
} from '../src/valuations';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * O-013 (ADR 0149): broker fees charged to the runs that traded, recorded
 * starting-figure corrections, and the close made final from the broker's
 * official close. Two runs on the demo account trade DEMO-A on Tue 2026-10-06:
 * R1 buys 10 at 100 and sells 10 at 110 (+100); R2 buys 10 at 100 and sells 5
 * at 120 (+100), keeping 5. The broker charges a REG fee of $0.03 and a CAT
 * fee of $0.01 for the day, and a $0.02 REG fee for Monday, when the app did
 * not trade. The official close of DEMO-A is 115.
 */

let t: TestDatabase;
let userA: string;
let demoA: string;
let account: string;
let r1: Run;
let r2: Run;

const asA = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId: userA }, fn);
const d = (v: string | number) => new Decimal(v);

interface Run {
  strategyId: string;
  versionId: string;
  runtimeId: string;
  cycleId: string;
}

async function run(name: string): Promise<Run> {
  return asA(async (tx) => {
    const s = await createStrategy(tx, userA, { name, definition: createDefinition() });
    const { versionId } = await pinDraftVersion(tx, userA, s.id);
    const [runtime] = await tx
      .insert(strategyRuntimes)
      .values({ userId: userA, strategyId: s.id, versionId, accountId: account, startedBy: userA })
      .returning();
    const [cycle] = await tx
      .insert(strategyCycles)
      .values({
        userId: userA,
        runtimeId: runtime!.id,
        seq: 1,
        entryTriggeredAt: new Date(),
        state: newCycleState(Date.now()),
      })
      .returning();
    return { strategyId: s.id, versionId, runtimeId: runtime!.id, cycleId: cycle!.id };
  });
}

let n = 0;
/** One filled order at 10:00 ET plus n minutes on 2026-10-06. */
async function filled(r: Run, direction: 'buy' | 'sell', quantity: number, price: number) {
  n += 1;
  const intent: OrderIntent = {
    runtimeId: r.runtimeId,
    strategyId: r.strategyId,
    versionId: r.versionId,
    cycleId: r.cycleId,
    phase: direction === 'buy' ? 'entry' : 'exit',
    plannedOrderId: `o${n}`,
    attempt: n,
    legLabel: 'Leg',
    triggerEventId: undefined,
    scheduledActionId: undefined,
    eligibleAt: new Date().toISOString(),
    accountId: account,
    instrumentId: demoA,
    side: direction,
    direction,
    quantity: String(quantity),
    orderType: 'market',
    limitPrice: undefined,
    stopPrice: undefined,
    timeInForce: 'day',
    extendedHours: false,
    referencePrice: String(price),
    risk: checkPreTradeRisk({
      risk: { maxOrderNotional: '100000' },
      closing: direction === 'sell',
      quantity: d(quantity),
      referencePrice: d(price),
      activeOrders: 0,
      grossExposure: d(0),
      equity: d(100_000),
      dailyLossHit: false,
      drawdownHit: false,
      openPositions: 0,
      instrumentHeld: direction === 'sell',
    }),
    idempotencyKey: idempotencyKey({
      runtimeId: r.runtimeId,
      cycleId: r.cycleId,
      phase: direction === 'buy' ? 'entry' : 'exit',
      legId: `o${n}`,
      attempt: n,
    }),
    source: 'strategy',
  };
  const at = new Date(Date.UTC(2026, 9, 6, 14, n)).toISOString();
  await asA(async (tx) => {
    const { intentId } = await recordOrderIntent(tx, userA, intent);
    await markOrderSubmitted(tx, intentId, `paper-${intentId}`);
    const updates: BrokerUpdate[] = [
      { eventId: `ack-${intentId}`, kind: 'accepted', rawStatus: 'accepted', at },
      {
        eventId: `fill-${intentId}`,
        kind: 'fill',
        rawStatus: 'fill',
        at,
        fill: { quantity: String(quantity), price: String(price), fee: '0' },
      },
    ];
    await applyBrokerUpdates(tx, intentId, updates);
  });
}

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

beforeAll(async () => {
  t = await createTestDatabase();
  userA = await createUser('close-a@example.test');
  await provisionWorkspace(t.app.db, { userId: userA, displayName: 'A' });
  demoA = (await t.owner.db.select().from(instruments)).find((r) => r.symbol === 'DEMO-A')!.id;
  account = (await asA((tx) => tx.select().from(tradingAccounts)))[0]!.id;
  r1 = await run('R1');
  r2 = await run('R2');
  await filled(r1, 'buy', 10, 100);
  await filled(r2, 'buy', 10, 100);
  await filled(r1, 'sell', 10, 110);
  await filled(r2, 'sell', 5, 120);
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('shareFee', () => {
  const day = [
    { id: 'a', runtimeId: 'r1', direction: 'buy', weight: d(1000) },
    { id: 'b', runtimeId: 'r1', direction: 'sell', weight: d(1100) },
    { id: 'c', runtimeId: 'r2', direction: 'sell', weight: d(600) },
  ];
  it('shares a REG fee over the sells by proceeds, in cents that add up', () => {
    const shares = shareFee('reg', d('0.03'), day);
    expect(shares.map((s) => [s.fillId, s.amount.toString()])).toEqual([
      ['b', '0.02'],
      ['c', '0.01'],
    ]);
  });
  it('shares a CAT fee over every fill, one share each', () => {
    const shares = shareFee('cat', d('0.02'), day);
    expect(shares.reduce((x, s) => x.plus(s.amount), d(0)).toString()).toBe('0.02');
    expect(shares).toHaveLength(2);
  });
  it('leaves a fee with nothing to carry it outside the app', () => {
    expect(shareFee('reg', d('0.05'), day.slice(0, 1))).toEqual([]);
  });
});

describe('broker fees (N541)', () => {
  it('records each fee once, charges the runs that traded, and marks a catch-up', async () => {
    const fees = [
      {
        id: 'fee-mon',
        date: '2026-10-05',
        kind: 'reg' as const,
        amount: '0.02',
        description: 'REG fee for proceed of $970 on 2026-10-05',
      },
      {
        id: 'fee-reg',
        date: '2026-10-06',
        kind: 'reg' as const,
        amount: '0.03',
        description: 'REG fee for proceed of $1700 on 2026-10-06',
      },
      {
        id: 'fee-cat',
        date: '2026-10-06',
        kind: 'cat' as const,
        amount: '0.01',
        description: 'CAT fee for proceed of 4 trades on 2026-10-06',
      },
    ];
    const now = new Date('2026-10-09T13:00:00Z');
    const first = await asA((tx) =>
      recordBrokerFees(tx, { userId: userA, accountId: account, fees, now }),
    );
    expect(first.recorded).toBe(3);
    expect(first.charged.toString()).toBe('0.04');
    const again = await asA((tx) =>
      recordBrokerFees(tx, { userId: userA, accountId: account, fees, now }),
    );
    expect(again.recorded).toBe(0);

    const listed = await asA((tx) => listBrokerFees(tx, account));
    expect(listed).toMatchObject({ charged: '0.04', outside: '0.02', caughtUp: '0.04' });
    expect(listed.fees.find((f) => f.tradeDate === '2026-10-05')).toMatchObject({
      attributed: false,
      runs: 0,
    });
    // Charged to the runs that sold that day (the sells' REG fee) and to every fill (CAT).
    expect(listed.fees.find((f) => f.kind === 'reg' && f.tradeDate === '2026-10-06')).toMatchObject(
      {
        attributed: true,
        runs: 2,
      },
    );

    // Every fee is listed, so the rows add up to the totals; each charged fee
    // lists what each run paid, adding up to the fee (O-013 follow-ups 1, 2).
    expect(listed.total).toBe('0.06');
    expect(listed.fees.reduce((x, f) => x.plus(f.amount), d(0)).toFixed(2)).toBe(listed.total);
    for (const f of listed.fees.filter((x) => x.attributed))
      expect(f.charges.reduce((x, c) => x.plus(c.amount), d(0)).toFixed(2)).toBe(f.amount);
    expect(listed.byRun.reduce((x, r) => x.plus(r.amount), d(0)).toFixed(2)).toBe(listed.charged);
    expect(listed.byRun.every((r) => r.label.length > 0)).toBe(true);

    // The ledger carries them: R1's closed lot +100 less its share of the fees.
    const { ledger } = await asA((tx) => loadLedger(tx, { accountIds: [account] }));
    const fees1 = ledger.closed
      .filter((l) => l.runtimeId === r1.runtimeId)
      .reduce((x, l) => x.plus(l.fees), d(0));
    const all = [...ledger.closed, ...ledger.open].reduce((x, l) => x.plus(l.fees), d(0));
    expect(all.toString()).toBe('0.04');
    expect(fees1.gt(0)).toBe(true);
  });
});

describe('the close (N538, N539, N542)', () => {
  const close = (date: string) => new Date(`${date}T20:00:00Z`);

  async function provisional(date: string) {
    const { ledger } = await asA((tx) =>
      loadLedger(tx, { accountIds: [account], filledBefore: close(date) }),
    );
    await asA(async (tx) =>
      recordValuation(tx, {
        userId: userA,
        account: (await loadAccountToValue(tx, account, date))!,
        session: { date, final: true },
        closeMode: 'provisional',
        now: new Date(`${date}T20:03:49Z`),
        ledger,
        // The feed's 4:03 pm price, after hours.
        marks: new Map([
          [demoA, { price: d(116.2), at: new Date(`${date}T20:03:49Z`), stale: false }],
        ]),
        broker: {
          balance: { currency: 'USD', cash: '0', equity: '100279.00' },
          positions: new Map([[demoA, d(5)]]),
        },
      }),
    );
  }

  async function finalize(date: string, equity: string) {
    const { ledger } = await asA((tx) =>
      loadLedger(tx, { accountIds: [account], filledBefore: close(date) }),
    );
    return asA(async (tx) => {
      const a = (await loadAccountToValue(tx, account, date))!;
      return finalizeValuation(tx, {
        userId: userA,
        account: a,
        sessionDate: date,
        now: new Date(`${nextDay(date)}T12:00:00Z`),
        source: 'official',
        ledger,
        official: {
          equity: d(equity),
          positions: new Map([[demoA, { quantity: d(5), closePrice: d(115) }]]),
        },
      });
    });
  }
  const nextDay = (date: string) =>
    new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const row = (date: string) =>
    asA(
      async (tx) =>
        (
          await tx
            .select()
            .from(accountValuations)
            .where(
              and(
                eq(accountValuations.accountId, account),
                eq(accountValuations.sessionDate, date),
              ),
            )
        )[0]!,
    );

  it('counts a recorded correction from its date', async () => {
    await asA((tx) =>
      recordAccountAdjustment(tx, {
        userId: userA,
        accountId: account,
        effectiveDate: '2026-10-06',
        amount: '-1.83',
        label: 'Outside-app NKE activity',
      }),
    );
    expect((await asA((tx) => adjustmentsThrough(tx, account, '2026-10-05'))).toString()).toBe('0');
    expect((await asA((tx) => adjustmentsThrough(tx, account, '2026-10-06'))).toString()).toBe(
      '-1.83',
    );
  });

  it('reads the close provisionally, raising nothing', async () => {
    await provisional('2026-10-06');
    expect(await row('2026-10-06')).toMatchObject({ final: false, closeStatus: 'provisional' });
    expect(await asA((tx) => provisionalCloses(tx, account))).toEqual([
      { sessionDate: '2026-10-06' },
    ]);
    const incidents = await asA((tx) => tx.select().from(executionIncidents));
    expect(incidents.filter((i) => i.kind === 'account_drift')).toEqual([]);
  });

  it('makes it final from the official close: equal to the cent, the provisional read kept', async () => {
    // 100,000 − 1.83 + 200 realized − 0.04 fees + 5 × (115 − 100) unrealized.
    expect(await finalize('2026-10-06', '100273.13')).toBe(true);
    const r = await row('2026-10-06');
    expect(r).toMatchObject({
      final: true,
      closeStatus: 'final',
      closeSource: 'official',
      appEquity: '100273.13',
      brokerEquity: '100273.13',
      difference: '0',
      flagged: false,
      startingEquity: '99998.17',
      appCash: '99698.13',
      brokerCash: '99698.13',
    });
    expect(r.provisional).toMatchObject({ brokerEquity: '100279' });
    expect(r.closeLines as CloseLine[]).toEqual([
      expect.objectContaining({
        symbol: 'DEMO-A',
        appQuantity: '5',
        appPrice: '115',
        appValue: '575.00',
        brokerValue: '575.00',
        valueDifference: '0.00',
      }),
    ]);
    // Only once.
    expect(await finalize('2026-10-06', '1')).toBe(false);
  });

  it('itemises a difference that remains: cash and holdings add up to it', async () => {
    await provisional('2026-10-07');
    expect(await finalize('2026-10-07', '100278.13')).toBe(true);
    const r = await row('2026-10-07');
    expect(r).toMatchObject({ difference: '5', flagged: true });
    const lines = r.closeLines as CloseLine[];
    const held = lines.reduce((x, l) => x.plus(l.valueDifference), d(0));
    const cash = d(r.brokerCash!).minus(r.appCash!);
    expect(held.plus(cash).toString()).toBe('5');
    const drift = await asA((tx) => tx.select().from(executionIncidents));
    // Drift at the close is the configured rule "Account differs from the broker at the close" (N613).
    expect(
      drift.some(
        (i) =>
          i.kind === 'rule_alert' &&
          (i.details as { ruleKey?: string }).ruleKey === 'drift_at_close' &&
          i.resolvedAt === null,
      ),
    ).toBe(true);
  });

  it('lists a restated close that came back to $0.00 beside the flagged one (follow-up 3)', async () => {
    const s = await asA((tx) =>
      performanceSummary(tx, { accountIds: [account], from: '2026-10-06', to: '2026-10-07' }),
    );
    const byDay = new Map(s.dataQuality.differences.map((x) => [x.sessionDate, x]));
    expect(byDay.get('2026-10-06')).toMatchObject({ flagged: false, equityDifference: '0.00' });
    expect(byDay.get('2026-10-07')).toMatchObject({ flagged: true, equityDifference: '5.00' });
    for (const x of byDay.values()) {
      const sum = x.lines
        .reduce((t, l) => t.plus(l.valueDifference), d(0))
        .plus(x.cash.difference ?? 0);
      expect(sum.toFixed(2)).toBe(x.equityDifference);
    }
  });

  it('keeps the provisional read when the official close was missed', async () => {
    await provisional('2026-10-08');
    expect(
      await asA(async (tx) =>
        finalizeValuation(tx, {
          userId: userA,
          account: (await loadAccountToValue(tx, account, '2026-10-08'))!,
          sessionDate: '2026-10-08',
          now: new Date('2026-10-12T12:00:00Z'),
          source: 'provisional_kept',
        }),
      ),
    ).toBe(true);
    expect(await row('2026-10-08')).toMatchObject({
      final: true,
      closeSource: 'provisional_kept',
      brokerEquity: '100279',
    });
  });
});
