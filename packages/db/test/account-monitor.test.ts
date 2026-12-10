import { strategyLabelOf } from '../src/strategy-label';
import { checkPreTradeRisk, createDefinition, newCycleState, type OrderIntent } from '@tm/domain';
import Decimal from 'decimal.js';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  accountCard,
  accountMonitor,
  claimBrokerFigures,
  evaluateAccountAlerts,
  recordBrokerOrders,
} from '../src/account-monitor';
import { recordBrokerPositions } from '../src/account-holdings';
import { accountExposureBook } from '../src/account-risk';
import type { Transaction } from '../src/client';
import { recordBrokerFigures } from '../src/live-gate';
import {
  idempotencyKey,
  markOrderFailed,
  markOrderSubmitted,
  recordOrderIntent,
} from '../src/orders';
import { provisionWorkspace } from '../src/provision';
import {
  brokerConnections,
  executionIncidents,
  instruments,
  notifications,
  strategies,
  strategyCycles,
  strategyRuntimes,
  tradingAccounts,
  users,
} from '../src/schema';
import { createStrategy, pinDraftVersion } from '../src/strategies';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * Account monitoring (brief v0.2 §9; N467–N470, ADR 0139): the Accounts card's
 * staged totals on the 2026-12-01 morning's orders, headroom that never counts
 * an order at the broker twice, the options reserve, orders the app did not
 * place, and the account-level alerts.
 */

let t: TestDatabase;
let userId: string;
let demoA: string;
let account: string;
let builtIn: string;
let put732: string;

const as = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

interface Run {
  strategyId: string;
  versionId: string;
  runtimeId: string;
  cycleId: string;
  label: string;
}

async function run(name: string, onAccount = account): Promise<Run> {
  const r = await as(async (tx) => {
    const s = await createStrategy(tx, userId, { name, definition: createDefinition() });
    const { versionId } = await pinDraftVersion(tx, userId, s.id);
    const [runtime] = await tx
      .insert(strategyRuntimes)
      .values({
        userId,
        strategyId: s.id,
        versionId,
        accountId: onAccount,
        startedBy: userId,
        startingCapital: '20000',
      })
      .returning();
    const [cycle] = await tx
      .insert(strategyCycles)
      .values({
        userId,
        runtimeId: runtime!.id,
        seq: 1,
        entryTriggeredAt: new Date(),
        state: newCycleState(Date.now()),
      })
      .returning();
    return { strategyId: s.id, versionId, runtimeId: runtime!.id, cycleId: cycle!.id };
  });
  const [row] = await t.owner.db
    .select({ name: strategies.name, labNumber: strategies.labNumber })
    .from(strategies)
    .where(eq(strategies.id, r.strategyId));
  return { ...r, label: strategyLabelOf(row!) };
}

const okRisk = checkPreTradeRisk({
  risk: {},
  closing: false,
  quantity: new Decimal(1),
  referencePrice: new Decimal(1),
  activeOrders: 0,
  grossExposure: new Decimal(0),
  equity: new Decimal(1_000_000),
  dailyLossHit: false,
  drawdownHit: false,
  openPositions: 0,
  instrumentHeld: false,
});

let seq = 0;
/** A Ready order (risk passed, not sent). */
async function stage(
  r: Run,
  o: {
    quantity: string;
    price: string;
    phase?: 'entry' | 'exit';
    side?: OrderIntent['side'];
    instrumentId?: string;
    onAccount?: string;
  },
): Promise<string> {
  seq += 1;
  const phase = o.phase ?? 'entry';
  const side = o.side ?? (phase === 'entry' ? 'buy' : 'sell');
  return as(async (tx) => {
    const { intentId } = await recordOrderIntent(tx, userId, {
      runtimeId: r.runtimeId,
      strategyId: r.strategyId,
      versionId: r.versionId,
      cycleId: r.cycleId,
      phase,
      plannedOrderId: `leg${seq}`,
      attempt: 1,
      legLabel: `Leg ${seq}`,
      triggerEventId: undefined,
      scheduledActionId: undefined,
      eligibleAt: new Date(Date.UTC(2026, 11, 1, 14, 30, 0, seq)).toISOString(),
      accountId: o.onAccount ?? account,
      instrumentId: o.instrumentId ?? demoA,
      side,
      direction: side === 'buy' || side === 'buy_to_cover' ? 'buy' : 'sell',
      quantity: o.quantity,
      orderType: 'market',
      limitPrice: undefined,
      stopPrice: undefined,
      timeInForce: 'day',
      extendedHours: false,
      referencePrice: o.price,
      risk: okRisk,
      idempotencyKey: idempotencyKey({
        runtimeId: r.runtimeId,
        cycleId: r.cycleId,
        phase,
        legId: `leg${seq}`,
        attempt: 1,
      }),
      source: 'strategy',
    });
    return intentId;
  });
}

const now = new Date('2026-12-01T12:20:00Z');
let s12: Run;
let s06: Run;
let firstS12Order: string;

beforeAll(async () => {
  t = await createTestDatabase();
  const [u] = await t.auth.db
    .insert(users)
    .values({ name: 'monitor', email: 'account-monitor@example.test' })
    .returning({ id: users.id });
  userId = u!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Monitor' });
  demoA = (await t.owner.db.select().from(instruments)).find((r) => r.symbol === 'DEMO-A')!.id;
  const [demo] = await t.owner.db
    .select()
    .from(tradingAccounts)
    .where(eq(tradingAccounts.userId, userId));
  builtIn = demo!.id;
  // A broker account (not the built-in paper one), as an Alpaca paper account is.
  const [conn] = await t.owner.db
    .insert(brokerConnections)
    .values({ userId, name: 'Alpaca paper', provider: 'alpaca', environment: 'paper' })
    .returning();
  const [acct] = await t.owner.db
    .insert(tradingAccounts)
    .values({
      userId,
      brokerConnectionId: conn!.id,
      nickname: 'Main account',
      externalId: 'main',
      maskedExternalId: '••••4BD4',
      currency: 'USD',
      capabilities: demo!.capabilities,
    })
    .returning();
  account = acct!.id;
  const [opt] = await t.owner.db
    .insert(instruments)
    .values({
      assetClass: 'option',
      symbol: 'DEMOA261218P00732000',
      venue: 'OPRA',
      currency: 'USD',
      displayName: 'DEMO-A 732 put',
      tickSize: '0.01',
      multiplier: '100',
      underlyingId: demoA,
      expiry: '2026-12-18',
      strike: '732',
      optionRight: 'put',
    })
    .returning();
  put732 = opt!.id;

  // The 2026-12-01 morning (§9.1): S00012 $99,222.19 in 6, S00006 $93,835.71 in 50,
  // four state machines' adoption orders $16,564.02, and $49,257.77 of closing sells.
  s12 = await run('Momentum');
  s06 = await run('Dip buyer');
  firstS12Order = await stage(s12, { quantity: '100', price: '165.37' });
  for (let i = 0; i < 4; i++) await stage(s12, { quantity: '100', price: '165.37' });
  await stage(s12, { quantity: '1', price: '16537.19' });
  for (let i = 0; i < 49; i++) await stage(s06, { quantity: '10', price: '191.50' });
  await stage(s06, { quantity: '1', price: '0.71' });
  const machines = [];
  for (let i = 0; i < 4; i++) machines.push(await run(`Machine ${i + 1}`));
  for (const [i, m] of machines.entries())
    await stage(m, { quantity: '1', price: i === 3 ? '4564.02' : '4000' });
  await stage(s12, { quantity: '1', price: '24628.88', phase: 'exit' });
  await stage(s12, { quantity: '1', price: '24628.89', phase: 'exit' });

  await as((tx) =>
    recordBrokerFigures(
      tx,
      account,
      {
        currency: 'USD',
        cash: '-169301.48',
        equity: '99671.84',
        buyingPower: '250000',
        optionsBuyingPower: '0',
        longMarketValue: '268973.32',
        shortMarketValue: '0',
      },
      new Date('2026-12-01T12:15:00Z'),
    ),
  );
}, 120_000);

afterAll(async () => {
  await t?.drop();
});

describe('§9.1 seeded totals', () => {
  it('reproduces the staged groups to the cent, largest first', async () => {
    const card = (await as((tx) => accountCard(tx, account, now)))!;
    expect(card.staged.readyOpening.orders).toBe(60);
    expect(card.staged.readyOpening.total).toBe('209621.92');
    expect(card.staged.readyOpening.byStrategy.slice(0, 2)).toEqual([
      { strategyId: s12.strategyId, label: s12.label, orders: 6, total: '99222.19' },
      { strategyId: s06.strategyId, label: s06.label, orders: 50, total: '93835.71' },
    ]);
    const adoption = card.staged.readyOpening.byStrategy
      .slice(2)
      .reduce((s, g) => s.plus(g.total), new Decimal(0));
    expect(adoption.toFixed(2)).toBe('16564.02');
    expect(card.staged.closing).toMatchObject({ orders: 2, total: '49257.77' });
    // The same basis as the account exposure limit's pending Entry notional.
    const book = await as((tx) => accountExposureBook(tx, account));
    expect(book.pendingEntry.toFixed(2)).toBe('209621.92');
    // The broker's figures, with their age, and 2.7× exposure warns (O1).
    expect(card.broker).toMatchObject({ equity: '99671.84', buyingPower: '250000' });
    expect(card.broker.asOf).toBe('2026-12-01T12:15:00.000Z');
    expect(card.exposure).toEqual({ multiple: '2.70', level: 'warn' });
    expect(card.coverage).toMatchObject({ verdict: 'covered', headroom: '40378.08' });
  });
});

describe('§9.2 no double-count', () => {
  it('an order at the broker is not subtracted again; the same order Ready is', async () => {
    const before = (await as((tx) => accountCard(tx, account, now)))!;
    await as((tx) => markOrderSubmitted(tx, firstS12Order, 'broker-1'));
    const after = (await as((tx) => accountCard(tx, account, now)))!;
    expect(after.staged.workingOpening).toMatchObject({ orders: 1, total: '16537.00' });
    expect(after.staged.readyOpening.orders).toBe(59);
    expect(new Decimal(after.coverage.headroom!).minus(before.coverage.headroom!).toFixed(2)).toBe(
      '16537.00',
    );
  });

  it('is short by the excess and names the strategies at the tail', async () => {
    await as((tx) =>
      recordBrokerFigures(
        tx,
        account,
        { currency: 'USD', cash: '0', equity: '99671.84', buyingPower: '150000' },
        now,
      ),
    );
    const card = (await as((tx) => accountCard(tx, account, now)))!;
    expect(card.coverage.verdict).toBe('short');
    expect(card.coverage.shortBy).toBe('43084.92');
    expect(card.coverage.tail.map((x) => x.label)).toContain(s06.label);
  });
});

describe('§9.5 options fixture', () => {
  it('a staged sold put at strike 732 reserves exactly $73,200 against options buying power', async () => {
    const wheel = await run('Wheel');
    await stage(wheel, { quantity: '1', price: '9.50', side: 'sell_short', instrumentId: put732 });
    await as((tx) =>
      recordBrokerFigures(
        tx,
        account,
        {
          currency: 'USD',
          cash: '100868.65',
          equity: '99671.84',
          buyingPower: '1000000',
          optionsBuyingPower: '100868.65',
        },
        now,
      ),
    );
    const card = (await as((tx) => accountCard(tx, account, now)))!;
    const item = card.reservations.items.find((i) => i.label === wheel.label);
    expect(item).toMatchObject({ kind: 'staged', reserve: '73200.00' });
    expect(card.coverage.readyOptionsReserve).toBe('73200.00');
    expect(card.coverage.optionsHeadroom).toBe('27668.65');
    expect(card.reservations.cashAfter).toBe('27668.65');
  });
});

describe('§9.6 orders the app did not place', () => {
  it('lists them with what they hold; the app’s own are left out', async () => {
    const summary = await as((tx) =>
      recordBrokerOrders(
        tx,
        account,
        [
          {
            brokerOrderId: 'broker-1',
            clientOrderId: 'whatever',
            symbol: 'DEMO-A',
            side: 'buy',
            assetClass: 'equity',
            quantityLeft: '100',
            limitPrice: '165',
            submittedAt: '2026-12-01T14:30:00Z',
          },
          {
            brokerOrderId: 'stale-1',
            clientOrderId: 'manual-1',
            symbol: 'SPY261218P00732000',
            side: 'sell',
            assetClass: 'option',
            quantityLeft: '1',
            limitPrice: '9.5',
            positionIntent: 'sell_to_open',
            submittedAt: '2026-11-26T15:00:00Z',
          },
          {
            brokerOrderId: 'manual-2',
            clientOrderId: 'manual-2',
            symbol: 'AAPL',
            side: 'buy',
            assetClass: 'equity',
            quantityLeft: '10',
            limitPrice: '50',
            submittedAt: '2026-11-30T15:00:00Z',
          },
        ],
        now,
      ),
    );
    expect(summary).toMatchObject({ count: 2, held: '73700.00', unpriced: 0 });
    const card = (await as((tx) => accountCard(tx, account, now)))!;
    expect(card.staged.untracked).toMatchObject({ count: 2, held: '73700.00' });
    expect(card.staged.untracked?.orders[0]).toMatchObject({
      symbol: 'SPY261218P00732000',
      held: '73200.00',
    });
  });
});

describe('§9.7 alerts', () => {
  const open = (kind: string) =>
    t.owner.db
      .select()
      .from(executionIncidents)
      .where(and(eq(executionIncidents.accountId, account), eq(executionIncidents.kind, kind)));

  it('a buying-power refusal raises one account incident with the broker’s figures', async () => {
    const wheel = await run('CSP');
    const a = await stage(wheel, {
      quantity: '1',
      price: '9.50',
      side: 'sell_short',
      instrumentId: put732,
    });
    const b = await stage(wheel, {
      quantity: '1',
      price: '9.50',
      side: 'sell_short',
      instrumentId: put732,
    });
    const msg = 'insufficient options buying power (required: 72398.01, available: 22932.92)';
    await as((tx) => markOrderFailed(tx, a, msg));
    await as((tx) => markOrderFailed(tx, b, msg));
    const rows = await open('account_buying_power');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toContain('Main account');
    expect(rows[0]!.summary).toContain(wheel.label);
    expect(rows[0]!.details).toMatchObject({
      required: '72398.01',
      available: '22932.92',
      kind: 'options',
    });
  });

  it('a shortfall opens once however often the account is judged (the rule, inventory 1.2)', async () => {
    await as((tx) =>
      recordBrokerFigures(
        tx,
        account,
        { currency: 'USD', cash: '0', equity: '50000', buyingPower: '100000' },
        now,
      ),
    );
    for (let i = 0; i < 3; i++)
      await as((tx) => evaluateAccountAlerts(tx, { userId, accountId: account, now }));
    // Shortfall is the configured rule "Orders not yet sent exceed buying power" now (N613).
    expect(await open('account_shortfall')).toHaveLength(0);
    const rule = async () =>
      (await open('rule_alert')).filter(
        (r) => (r.details as { ruleKey?: string }).ruleKey === 'orders_over_buying_power',
      );
    const opened = await rule();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ band: 'notification', holdsEntries: false });
    expect(opened[0]!.summary).toMatch(/short of buying power/);
    // Books over the account is a configured rule now (N605): see alert-rules.test.ts.
    expect(await open('account_oversubscribed')).toHaveLength(0);
    const notes = await t.owner.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, userId), eq(notifications.kind, 'account_alert')));
    expect(
      notes.filter((n) => n.title === 'Notification: Orders not yet sent exceed buying power'),
    ).toHaveLength(1);

    // Covered again: the rule closes its incident on its own.
    await as((tx) =>
      recordBrokerFigures(
        tx,
        account,
        { currency: 'USD', cash: '0', equity: '5000000', buyingPower: '5000000' },
        now,
      ),
    );
    await as((tx) => evaluateAccountAlerts(tx, { userId, accountId: account, now }));
    const [shortfall] = await rule();
    expect(shortfall!.resolvedAt).not.toBeNull();
  });
});

describe('the Accounts section (N468, O4)', () => {
  it("shows the account's gain since the start and since the last close (N689)", async () => {
    await as((tx) =>
      tx
        .update(tradingAccounts)
        .set({ startingEquity: '100000', brokerEquity: '102500', brokerLastEquity: '103000' })
        .where(eq(tradingAccounts.id, account)),
    );
    const card = (await as((tx) => accountCard(tx, account, now)))!;
    expect(card.gain.total).toMatchObject({ amount: '2500.00', pct: '2.50', base: '100000.00' });
    expect(card.gain.today).toMatchObject({ amount: '-500.00', pct: '-0.49', base: '103000.00' });
  });

  it('lists broker accounts as cards and the built-in paper account as one line', async () => {
    await run('On built-in', builtIn);
    const m = await as((tx) => accountMonitor(tx, { mode: 'paper', now }));
    expect(m.cards.map((c) => c.nickname)).toEqual(['Main account']);
    expect(m.builtIn).toHaveLength(1);
    expect(m.builtIn[0]).toMatchObject({ runs: 1, books: '20000.00' });
    expect((await as((tx) => accountMonitor(tx, { mode: 'live', now }))).cards).toEqual([]);
  });

  it('the broker-figures poll claims broker accounts only, once per lease', async () => {
    const first = await claimBrokerFigures(t.worker.db, {
      leaseSeconds: 60,
      everySeconds: 900,
      limit: 10,
    });
    expect(first.map((c) => c.accountId)).toEqual([account]);
    expect(
      await claimBrokerFigures(t.worker.db, { leaseSeconds: 60, everySeconds: 900, limit: 10 }),
    ).toEqual([]);
  });
});

describe('holdings on the account card (N514)', () => {
  it("lists the broker's positions with price, value and share, and flags one the app does not hold", async () => {
    await as((tx) =>
      recordBrokerPositions(
        tx,
        account,
        [
          {
            instrumentId: demoA,
            symbol: 'DEMO-A',
            quantity: '10',
            averageCost: '100',
            price: '105',
            marketValue: '1050',
          },
        ],
        now,
      ),
    );
    const card = await as((tx) => accountCard(tx, account, now));
    expect(card!.holdings).toMatchObject({
      source: 'broker',
      asOf: now.toISOString(),
      long: '1050.00',
      differences: 1,
    });
    expect(card!.holdings.rows).toEqual([
      expect.objectContaining({
        instrumentId: demoA,
        symbol: 'DEMO-A',
        quantity: '10',
        brokerQuantity: '10',
        appQuantity: '0',
        price: '105',
        value: '1050.00',
        differs: true,
      }),
    ]);
  });
});
