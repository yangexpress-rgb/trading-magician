import { readFileSync } from 'node:fs';
import {
  checkPreTradeRisk,
  createDefinition,
  newCycleState,
  strategyCategory,
  type PlannedOrder,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import { registerInstrument } from '../src/instruments';
import { ensureOptionInstrument } from '../src/options-trading';
import {
  applyBrokerUpdates,
  idempotencyKey,
  markOrderSubmitted,
  recordOrderIntent,
} from '../src/orders';
import { listPositions, touchOrderPriceView } from '../src/order-views';
import { listCycleTrades, loadLedger } from '../src/performance';
import { recordTriggerEvent, stopRuntime } from '../src/runtime';
import { saveWatchQuotes, watchListDemand } from '../src/watch-list';
import { performanceSummary, runFigures } from '../src/performance-views';
import { runBookEquities } from '../src/account-monitor';
import { accountReconciliation, listStrategyFills } from '../src/agent-reads';
import { provisionWorkspace } from '../src/provision';
import { retainedRuns, runHoldings, runPositions } from '../src/run-positions';
import {
  bookValuations,
  instruments,
  strategies,
  strategyCycles,
  strategyRuntimes,
  strategyVersions,
  tradingAccounts,
  users,
} from '../src/schema';
import {
  createStrategy,
  getStrategy,
  listStrategies,
  pinDraftVersion,
  updateStrategy,
} from '../src/strategies';
import { withTenant } from '../src/tenant';
import { loadAccountToValue, recordValuation } from '../src/valuations';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * Wheel brief v0.5 W1 (ADR 0126): every strategy's type (N412, N413; T2, T3, T5)
 * and every run's holdings and Positions (N409 to N411; P1 to P5).
 *
 * The covered-call run R1 starts with $75,000, buys 100 ZWHL at 100 (fee 1) and sells
 * 1 ZWHL 110 call at 2.50 (fee 0.65). Cash: 75,000 − 10,000 − 1 + 250 − 0.65 = 65,248.35.
 * Marked at 104 and 3.00: 10,400 − 300 = 10,100 held, equity 75,348.35, P/L 348.35.
 */

let t: TestDatabase;
let userA: string;
let accountA: string;
let demoA: string;
let demoB: string;
let call110: string;

const asA = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId: userA }, fn);
const asWorker = <T>(fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.worker.db, { userId: userA }, fn);

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

const leg = (id: string, partial: Partial<PlannedOrder> = {}): PlannedOrder => ({
  id,
  legLabel: `Leg ${id}`,
  instrumentId: demoA,
  accountId: accountA,
  side: 'buy',
  quantity: { type: 'units', value: '100', rounding: 'down' },
  orderType: 'market',
  timeInForce: 'day',
  timing: { mode: 'immediate' },
  ...partial,
});
const callLeg = (id: string) =>
  leg(id, {
    side: 'sell_short',
    quantity: { type: 'units', value: '1', rounding: 'down' },
    orderType: 'limit',
    option: {
      right: 'call',
      strikeRule: { type: 'moneynessPct', pct: 2 },
      expiryRule: { targetDte: 30, minDte: 28 },
    },
  });

function definition(orders: PlannedOrder[]): StrategyDefinition {
  const def = createDefinition();
  def.entry.orders = orders;
  return def;
}

interface Run {
  strategyId: string;
  versionId: string;
  runtimeId: string;
  cycleId: string;
}

async function startRun(name: string, def: StrategyDefinition, capital: string): Promise<Run> {
  return asA(async (tx) => {
    const s = await createStrategy(tx, userA, { name, definition: def });
    const { versionId } = await pinDraftVersion(tx, userA, s.id);
    const [runtime] = await tx
      .insert(strategyRuntimes)
      .values({
        userId: userA,
        strategyId: s.id,
        versionId,
        accountId: accountA,
        startedBy: userA,
        startingCapital: capital,
      })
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
async function filled(
  r: Run,
  input: {
    instrumentId: string;
    side: 'buy' | 'sell' | 'sell_short' | 'buy_to_cover';
    quantity: string;
    price: string;
    fee: string;
  },
) {
  n += 1;
  const direction = input.side === 'buy' || input.side === 'buy_to_cover' ? 'buy' : 'sell';
  await asA(async (tx) => {
    const { intentId } = await recordOrderIntent(tx, userA, {
      runtimeId: r.runtimeId,
      strategyId: r.strategyId,
      versionId: r.versionId,
      cycleId: r.cycleId,
      phase: 'entry',
      plannedOrderId: `leg${n}`,
      attempt: n,
      legLabel: `Leg ${n}`,
      triggerEventId: undefined,
      scheduledActionId: undefined,
      eligibleAt: new Date().toISOString(),
      accountId: accountA,
      instrumentId: input.instrumentId,
      side: input.side,
      direction,
      quantity: input.quantity,
      orderType: 'market',
      limitPrice: undefined,
      stopPrice: undefined,
      timeInForce: 'day',
      extendedHours: false,
      referencePrice: input.price,
      risk: checkPreTradeRisk({
        risk: {},
        closing: false,
        quantity: new Decimal(input.quantity),
        referencePrice: new Decimal(input.price),
        activeOrders: 0,
        grossExposure: new Decimal(0),
        equity: new Decimal(100_000),
        dailyLossHit: false,
        drawdownHit: false,
        openPositions: 0,
        instrumentHeld: false,
      }),
      idempotencyKey: idempotencyKey({
        runtimeId: r.runtimeId,
        cycleId: r.cycleId,
        phase: 'entry',
        legId: `leg${n}`,
        attempt: n,
      }),
      source: 'strategy',
    });
    await markOrderSubmitted(tx, intentId, `paper-${intentId}`);
    const at = new Date().toISOString();
    await applyBrokerUpdates(tx, intentId, [
      { eventId: `ack-${intentId}`, kind: 'accepted', rawStatus: 'accepted', at },
      {
        eventId: `fill-${intentId}`,
        kind: 'fill',
        rawStatus: 'filled',
        at,
        fill: { quantity: input.quantity, price: input.price, fee: input.fee },
      },
    ]);
  });
}

/** Values the account as the worker does, at these marks (instrumentId → price). */
async function value(marks: Record<string, string>) {
  const date = '2026-11-27';
  await asA(async (tx) => {
    const { ledger } = await loadLedger(tx, { accountIds: [accountA] });
    await recordValuation(tx, {
      userId: userA,
      account: (await loadAccountToValue(tx, accountA, date))!,
      session: { date, final: false },
      now: new Date(`${date}T18:00:00Z`),
      ledger,
      marks: new Map(
        Object.entries(marks).map(([id, p]) => [
          id,
          { price: new Decimal(p), at: new Date(`${date}T17:59:00Z`), stale: false },
        ]),
      ),
      broker: undefined,
    });
  });
}

let r1: Run;
let r2: Run;
let flat: Run;

beforeAll(async () => {
  t = await createTestDatabase();
  userA = await createUser('positions-a@example.test');
  await provisionWorkspace(t.app.db, { userId: userA, displayName: 'A' });
  const rows = await t.owner.db.select().from(instruments);
  demoB = rows.find((r) => r.symbol === 'DEMO-B')!.id;
  accountA = (await asA((tx) => tx.select().from(tradingAccounts)))[0]!.id;
  // Demo instruments cannot carry options: a stock of its own for the covered call.
  demoA = await asWorker((tx) =>
    registerInstrument(tx, {
      assetClass: 'stock',
      symbol: 'ZWHL',
      venue: 'NASDAQ',
      displayName: 'Wheel Test Company',
      provider: 'alpaca',
      providerId: 'asset-zwhl',
    }),
  );
  call110 = await asWorker((tx) =>
    ensureOptionInstrument(tx, {
      underlyingId: demoA,
      symbol: 'ZWHL261218C00110000',
      expiry: '2026-12-18',
      strike: '110',
      right: 'call',
      multiplier: '100',
      provider: 'alpaca',
      providerId: 'ZWHL261218C00110000',
    }),
  );

  r1 = await startRun('Covered call', definition([leg('s'), callLeg('c')]), '75000');
  await filled(r1, { instrumentId: demoA, side: 'buy', quantity: '100', price: '100', fee: '1' });
  await filled(r1, {
    instrumentId: call110,
    side: 'sell_short',
    quantity: '1',
    price: '2.50',
    fee: '0.65',
  });
  // R2 also holds DEMO-B, which the valuation has no price for.
  r2 = await startRun(
    'Two stocks',
    definition([leg('a'), leg('b', { instrumentId: demoB })]),
    '10000',
  );
  await filled(r2, { instrumentId: demoA, side: 'buy', quantity: '10', price: '100', fee: '0' });
  await filled(r2, { instrumentId: demoB, side: 'buy', quantity: '5', price: '50', fee: '0' });
  flat = await startRun('Nothing yet', definition([leg('x')]), '25000');
  await value({ [demoA]: '104', [call110]: '3.00' });
}, 90_000);

afterAll(async () => {
  await t?.drop();
});

describe('the holdings line (N410, P1, P3)', () => {
  it('names each holding in words, shorts negative, with the run’s cash', async () => {
    const h = (await asA((tx) => runHoldings(tx, [r1.runtimeId]))).get(r1.runtimeId)!;
    expect(h.cash).toBe('65248.35');
    expect(h.holdings.map((x) => [x.short, x.quantity])).toEqual([
      ['ZWHL', '100'],
      ['ZWHL 110 call', '-1'],
    ]);
    expect(h.holdings[1]!.words).toBe('ZWHL 110 call, expiring Fri Dec 18');
  });
  it('a run that holds nothing is all cash, at its starting capital', async () => {
    const h = (await asA((tx) => runHoldings(tx, [flat.runtimeId]))).get(flat.runtimeId)!;
    expect(h).toEqual({ runtimeId: flat.runtimeId, holdings: [], cash: '25000.00' });
  });
  it('the Lab list carries each run’s holdings', async () => {
    const { items } = await asA((tx) => listStrategies(tx, { limit: 50 }));
    const row = items.find((s) => s.id === r1.strategyId)!;
    expect(row.runs[0]?.holdings?.cash).toBe('65248.35');
    expect(row.runs[0]?.holdings?.holdings).toHaveLength(2);
  });
});

describe('the Positions section (N409, P2 to P4)', () => {
  it('values each holding at the stored marks and foots to Performance to the cent (P2)', async () => {
    const p = await asA((tx) => runPositions(tx, r1.runtimeId));
    expect(
      p.lines.map((l) => [l.short, l.quantity, l.averageCost, l.mark, l.marketValue, l.unrealized]),
    ).toEqual([
      ['ZWHL', '100', '100', '104', '10400.00', '400.00'],
      ['ZWHL 110 call', '-1', '2.5', '3', '-300.00', '-50.00'],
    ]);
    expect(p.cash).toBe('65248.35');
    expect(p.equity).toBe('75348.35');
    expect(p.pnl).toBe('348.35');
    expect(p.asOf).toBe('2026-11-27T18:00:00.000Z');
    const perf = await asA((tx) => performanceSummary(tx, { strategyIds: [r1.strategyId] }));
    expect(perf.pnl.net).toBe(p.pnl);
    // Each holding's share of equity.
    expect(p.lines[0]!.pctOfEquity).toBe('13.80');
    expect(p.lines[1]!.unrealizedPct).toBe('-20.00');
  });
  it('a short call shows its liability as a negative value (P3)', async () => {
    const p = await asA((tx) => runPositions(tx, r1.runtimeId));
    expect(p.lines[1]!.option).toEqual({
      underlying: 'ZWHL',
      strike: '110',
      right: 'call',
      expiry: '2026-12-18',
    });
    expect(new Decimal(p.lines[1]!.marketValue!).isNegative()).toBe(true);
  });
  it('a holding with no price is flagged and left out of the total (P4)', async () => {
    const p = await asA((tx) => runPositions(tx, r2.runtimeId));
    const b = p.lines.find((l) => l.short === 'DEMO-B')!;
    expect(b).toMatchObject({ unmarked: true, mark: null, marketValue: null, pctOfEquity: null });
    expect(p.unmarked).toBe(1);
    // 10,000 − 1,000 − 250 = 8,750 cash, + 1,040 of ZWHL; DEMO-B is not counted.
    expect(p.cash).toBe('8750.00');
    expect(p.equity).toBe('9790.00');
  });
  it('without a valuation mark, takes the broker report’s price as Execution › Positions does (N513)', async () => {
    const at = new Date('2026-12-07T17:40:00Z');
    await t.owner.db
      .update(tradingAccounts)
      .set({
        brokerPositions: [
          {
            instrumentId: demoB,
            symbol: 'DEMO-B',
            quantity: '5',
            averageCost: '50',
            price: '52',
            marketValue: '260',
          },
        ],
        brokerPositionsAt: at,
      })
      .where(eq(tradingAccounts.id, accountA));
    try {
      const p = await asA((tx) => runPositions(tx, r2.runtimeId));
      const b = p.lines.find((l) => l.short === 'DEMO-B')!;
      expect(b).toMatchObject({
        unmarked: false,
        brokerPriced: true,
        mark: '52',
        markAt: at.toISOString(),
        marketValue: '260.00',
        unrealized: '10.00',
      });
      // A holding the report gave no price for keeps its mark, flagged stale:
      // it is from Nov 27, older than the report (N650).
      expect(p.lines.find((l) => l.short !== 'DEMO-B')).toMatchObject({
        brokerPriced: false,
        markStale: true,
      });
      expect(p).toMatchObject({ unmarked: 0, brokerPriced: 1, equity: '10050.00' });
    } finally {
      await t.owner.db
        .update(tradingAccounts)
        .set({ brokerPositions: null, brokerPositionsAt: null })
        .where(eq(tradingAccounts.id, accountA));
    }
  });
});

describe('Gain % reads the Positions price (N738, S00108)', () => {
  const equities = (runtimeId: string, capital: string) =>
    asA((tx) => runBookEquities(tx, [{ id: runtimeId, startingCapital: capital }]));
  it('a marked book’s equity foots to Positions, and its Gain % follows', async () => {
    const p = await asA((tx) => runPositions(tx, r1.runtimeId));
    const e = await equities(r1.runtimeId, p.startingCapital);
    expect(e.get(r1.runtimeId)!.equity.toFixed(2)).toBe(p.equity);
    expect(e.get(r1.runtimeId)!.unpriced).toBe(0);
    const f = runFigures({ id: r1.runtimeId, startingCapital: p.startingCapital }, e);
    expect(f?.changePct).not.toBeNull();
    expect(f?.equity).toBe(p.equity);
  });
  it('a holding with no price leaves Gain % unknown, never a false 0%', async () => {
    const p = await asA((tx) => runPositions(tx, r2.runtimeId));
    const e = await equities(r2.runtimeId, p.startingCapital);
    expect(e.get(r2.runtimeId)!.unpriced).toBe(1);
    expect(runFigures({ id: r2.runtimeId, startingCapital: p.startingCapital }, e)?.changePct).toBe(
      null,
    );
  });
  it('an option the feed leaves unmarked is valued at the broker report’s price, as Positions shows', async () => {
    const at = new Date('2026-12-07T17:40:00Z');
    await t.owner.db
      .update(tradingAccounts)
      .set({
        brokerPositions: [
          {
            instrumentId: demoB,
            symbol: 'DEMO-B',
            quantity: '5',
            averageCost: '50',
            price: '45',
            marketValue: '225',
          },
        ],
        brokerPositionsAt: at,
      })
      .where(eq(tradingAccounts.id, accountA));
    try {
      const p = await asA((tx) => runPositions(tx, r2.runtimeId));
      const e = (await equities(r2.runtimeId, p.startingCapital)).get(r2.runtimeId)!;
      expect(e.unpriced).toBe(0);
      expect(e.equity.toFixed(2)).toBe(p.equity);
      const f = runFigures(
        { id: r2.runtimeId, startingCapital: p.startingCapital },
        new Map([[r2.runtimeId, e]]),
      );
      expect(f?.changePct).toBe(
        new Decimal(p.equity).div(p.startingCapital).minus(1).times(100).toFixed(2),
      );
    } finally {
      await t.owner.db
        .update(tradingAccounts)
        .set({ brokerPositions: null, brokerPositionsAt: null })
        .where(eq(tradingAccounts.id, accountA));
    }
  });
});

describe('one price read for Execution › Positions and the strategy page (N650, S00083)', () => {
  // S00083, Dec 7: the newest valuation got no price for the option, so
  // Positions kept an earlier session's price as current while the strategy
  // page took the broker's. Both now read one rule.
  const dec7 = new Date('2026-12-07T19:14:00Z');
  it('a newer unpriced valuation makes the old price stale, with its date, on both pages', async () => {
    const [old] = await t.owner.db
      .select()
      .from(bookValuations)
      .where(
        and(eq(bookValuations.runtimeId, r1.runtimeId), eq(bookValuations.instrumentId, call110)),
      );
    const row: Partial<typeof old> = { ...old! };
    delete row.id;
    await t.owner.db.insert(bookValuations).values({
      ...(row as Omit<NonNullable<typeof old>, 'id'>),
      sessionDate: '2026-12-07',
      asOf: dec7,
      mark: null,
      markAt: null,
      markStale: true,
    });
    try {
      const page = (await asA((tx) => runPositions(tx, r1.runtimeId))).lines.find(
        (l) => l.instrumentId === call110,
      )!;
      const list = (await asA((tx) => listPositions(tx))).find(
        (p) => p.runtimeId === r1.runtimeId && p.instrumentId === call110,
      )!;
      expect(page).toMatchObject({
        markStale: true,
        brokerPriced: false,
        markAt: old!.markAt!.toISOString(),
      });
      expect(list).toMatchObject({
        lastPriceStale: true,
        lastPrice: page.mark,
        lastPriceAt: page.markAt,
      });

      // The broker's report then prices it, the same on both pages.
      await t.owner.db
        .update(tradingAccounts)
        .set({
          brokerPositions: [
            {
              instrumentId: call110,
              symbol: 'ZWHL261218C00110000',
              quantity: '-1',
              averageCost: '2',
              price: '9.26',
              marketValue: '-926',
            },
          ],
          brokerPositionsAt: dec7,
        })
        .where(eq(tradingAccounts.id, accountA));
      const page2 = (await asA((tx) => runPositions(tx, r1.runtimeId))).lines.find(
        (l) => l.instrumentId === call110,
      )!;
      const list2 = (await asA((tx) => listPositions(tx))).find(
        (p) => p.runtimeId === r1.runtimeId && p.instrumentId === call110,
      )!;
      expect(page2).toMatchObject({ mark: '9.26', brokerPriced: true, markStale: false });
      expect(list2).toMatchObject({ lastPrice: '9.26', lastPriceStale: false });
      expect(list2.marketValue).toBe(page2.marketValue);
    } finally {
      await t.owner.db
        .delete(bookValuations)
        .where(
          and(
            eq(bookValuations.instrumentId, call110),
            eq(bookValuations.sessionDate, '2026-12-07'),
          ),
        );
      await t.owner.db
        .update(tradingAccounts)
        .set({ brokerPositions: null, brokerPositionsAt: null })
        .where(eq(tradingAccounts.id, accountA));
    }
  });
});

describe('Covering (N411, P5)', () => {
  it('shares covering a short call carry the badge, and lose it when the call is bought back', async () => {
    let h = (await asA((tx) => runHoldings(tx, [r1.runtimeId]))).get(r1.runtimeId)!;
    expect(h.holdings.find((x) => x.short === 'ZWHL')!.coveringCalls).toBe(1);
    expect(h.holdings.find((x) => x.option)!.coveringCalls).toBe(0);
    await filled(r1, {
      instrumentId: call110,
      side: 'buy_to_cover',
      quantity: '1',
      price: '1.00',
      fee: '0.65',
    });
    h = (await asA((tx) => runHoldings(tx, [r1.runtimeId]))).get(r1.runtimeId)!;
    expect(h.holdings.map((x) => [x.short, x.coveringCalls])).toEqual([['ZWHL', 0]]);
  });
  it('shares without a short call on them never carry it', async () => {
    const h = (await asA((tx) => runHoldings(tx, [r2.runtimeId]))).get(r2.runtimeId)!;
    expect(h.holdings.every((x) => x.coveringCalls === 0)).toBe(true);
  });
});

describe('strategy type (N412, N413)', () => {
  it('is stored on the strategy and its versions, and flips on save (T2)', async () => {
    const s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Shares', definition: definition([leg('a')]) }),
    );
    expect(s.category).toBe('stock_etf');
    const withCall = await asA((tx) =>
      updateStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        definition: definition([leg('a'), callLeg('c')]),
      }),
    );
    expect(withCall.category).toBe('options');
    const [row] = await t.owner.db.select().from(strategies).where(eq(strategies.id, s.id));
    expect(row!.category).toBe('options');
    const back = await asA((tx) =>
      updateStrategy(tx, userA, s.id, {
        rowVersion: withCall.rowVersion,
        definition: definition([leg('a')]),
      }),
    );
    expect(back.category).toBe('stock_etf');
    expect((await asA((tx) => getStrategy(tx, s.id))).category).toBe('stock_etf');
  });
  it('the list filter returns exactly the strategies of that type (T3)', async () => {
    const all = (await asA((tx) => listStrategies(tx, { limit: 200 }))).items;
    for (const category of ['options', 'stock_etf'] as const) {
      const { items, total } = await asA((tx) => listStrategies(tx, { category, limit: 200 }));
      expect(items.every((s) => s.category === category)).toBe(true);
      expect(total).toBe(all.filter((s) => s.category === category).length);
    }
  });
  it('Performance filtered by type totals the filtered set only (T4)', async () => {
    const all = await asA((tx) => performanceSummary(tx, {}));
    const options = await asA((tx) => performanceSummary(tx, { categories: ['options'] }));
    const shares = await asA((tx) => performanceSummary(tx, { categories: ['stock_etf'] }));
    expect([all.pnl.net, options.pnl.net, shares.pnl.net]).toEqual(['388.35', '348.35', '40.00']);
    expect(options.filtered).toBe(true);
    expect(options.byStrategy.map((s) => [s.strategyId, s.category])).toEqual([
      [r1.strategyId, 'options'],
    ]);
    expect(all.byType).toEqual([
      { category: 'options', net: '348.35', strategies: 1 },
      { category: 'stock_etf', net: '40.00', strategies: 1 },
    ]);
  });
  it('open positions carry their run’s type, so Performance can scope them too (T4)', async () => {
    const positions = await asA((tx) => listPositions(tx));
    const types = new Map(positions.map((p) => [p.runtimeId, p.category]));
    expect(types.get(r1.runtimeId)).toBe('options');
    expect(types.get(r2.runtimeId)).toBe('stock_etf');
    for (const p of positions) expect(p.versionId).not.toBe('');
  });
  it('every stored type matches the derivation, for every draft and version (T5)', async () => {
    const drafts = await t.owner.db
      .select({ def: strategies.draftDefinition, category: strategies.category })
      .from(strategies);
    const versions = await t.owner.db
      .select({ def: strategyVersions.definition, category: strategyVersions.category })
      .from(strategyVersions);
    expect(drafts.length).toBeGreaterThan(3);
    expect(versions.length).toBeGreaterThan(2);
    const mismatches = [...drafts, ...versions].filter(
      (r) => strategyCategory(r.def as StrategyDefinition) !== r.category,
    );
    expect(mismatches).toEqual([]);
  });
  it('migration 0124’s backfill derives the same type as the app (T5)', async () => {
    const file = readFileSync(
      new URL('../migrations/0124_strategy_category.sql', import.meta.url),
      'utf8',
    );
    const fn = /CREATE FUNCTION strategy_category_of[\s\S]*?\$\$;/
      .exec(file)![0]
      .replace('strategy_category_of', 'pg_temp.category_check');
    const shapes: unknown[] = [
      definition([]),
      definition([leg('a')]),
      definition([callLeg('c')]),
      definition([leg('a'), callLeg('c')]),
      { ...definition([]), exit: { ...definition([]).exit, orders: [callLeg('x')] } },
      {
        ...definition([]),
        exit: { ...definition([]).exit, rules: [{ kind: 'optionRoll', id: 'r', days: 1 }] },
      },
      { ...definition([]), groups: [{ entry: { orders: [callLeg('g')] }, exit: { orders: [] } }] },
      { form: 'state_machine', entry: { orders: [callLeg('m')] } },
    ];
    await t.owner.db.transaction(async (tx) => {
      await tx.execute(sql.raw(fn));
      for (const def of shapes) {
        const [row] = await tx.execute<{ c: string }>(
          sql`select pg_temp.category_check(${JSON.stringify(def)}::jsonb) as c`,
        );
        expect(row!.c, JSON.stringify(def)).toBe(strategyCategory(def as StrategyDefinition));
      }
    });
  });
});

describe('where an open cycle stands now (N675, Cycles live-data brief)', () => {
  it('shares read their Positions price; realised so far stays apart from open P/L', async () => {
    // By now R1's call was bought back (P5) at 1.00: 148.70 realised; 100 ZWHL still held.
    const [trade] = await asA((tx) => listCycleTrades(tx, { runtimeIds: [r1.runtimeId] }));
    expect(trade?.now).toMatchObject({
      source: 'positions',
      price: '104.00',
      value: '10400.00',
      openPnl: '399.00',
      realised: '148.70',
      net: '547.70',
      returnPct: '4.00',
      returnBasis: 'position_gain',
      ladder: null,
    });
  });

  it('a sold call judged by its stored exit check reads NOW and RETURN from that check, not Positions', async () => {
    await saveWatchQuotes(t.worker.db, [
      {
        symbol: 'ZWHL',
        last: 104.5,
        prevClose: 103,
        priceAt: new Date('2026-11-27T21:00:00Z'),
        daily: false,
        source: 'test',
      },
    ]);
    const r3 = await startRun('Sold call', definition([callLeg('c')]), '10000');
    await filled(r3, {
      instrumentId: call110,
      side: 'sell_short',
      quantity: '1',
      price: '2.50',
      fee: '0.65',
    });
    const at = new Date('2026-11-27T20:45:00Z');
    await asA((tx) =>
      recordTriggerEvent(tx, {
        userId: userA,
        runtimeId: r3.runtimeId,
        cycleId: r3.cycleId,
        phase: 'exit',
        dataTime: at,
        evaluatedAt: at,
        result: false,
        qualified: false,
        values: {
          kind: 'option_exit',
          'line:1':
            'Block 1 (Sell call) profit target 50%: credit $2.50 · cost to close at the touch $1.10 · 56% captured (at the mids $1.05)',
        },
      }),
    );
    const [trade] = await asA((tx) => listCycleTrades(tx, { runtimeIds: [r3.runtimeId] }));
    expect(trade?.now).toMatchObject({
      source: 'exit_check',
      at: at.toISOString(),
      price: '-1.10',
      value: '-110.00',
      openPnl: '139.35',
      returnPct: '56.00',
      returnBasis: 'credit_captured',
    });
    expect(trade?.now?.ladder?.breakevenHigh).toBe('112.50');
    // 2026-11-27 closed at 1:00 PM (day after Thanksgiving): 18:00Z is the close, 21:00Z is not.
    expect(trade?.now?.ladder?.underlying).toMatchObject({
      symbol: 'ZWHL',
      price: 104.5,
      basis: 'last',
    });
    await saveWatchQuotes(t.worker.db, [
      {
        symbol: 'ZWHL',
        last: 104.25,
        prevClose: 103,
        priceAt: new Date('2026-11-27T18:00:00Z'),
        daily: false,
        source: 'test',
      },
    ]);
    const [closed] = await asA((tx) => listCycleTrades(tx, { runtimeIds: [r3.runtimeId] }));
    expect(closed?.now?.ladder?.underlying).toMatchObject({ price: 104.25, basis: 'close' });

    // Rule 5: once the run is stopped, its held cycle reads Positions prices.
    await asA((tx) => stopRuntime(tx, userA, r3.strategyId, r3.runtimeId));
    const [after] = await asA((tx) => listCycleTrades(tx, { runtimeIds: [r3.runtimeId] }));
    expect(after?.now?.source).toBe('positions');
    expect(after?.now?.price).toBe('-3.00');

    // The underlying is priced while Cycles is open, the stopped run's held cycle too.
    await asA((tx) => touchOrderPriceView(tx, userA));
    const demand = await watchListDemand(t.worker.db, 30);
    expect(demand.filter((d) => d.userId === userA).map((d) => d.symbol)).toContain('ZWHL');
  });

  it('a closed cycle has no live figures', async () => {
    const trades = await asA((tx) => listCycleTrades(tx, {}));
    expect(trades.filter((x) => x.closedAt !== null).every((x) => x.now === null)).toBe(true);
  });
});

describe('stopped runs that kept their holdings (N725)', () => {
  it('a run stopped without closing lists its holdings, priced as Execution › Positions', async () => {
    const r = await startRun('Kept after stop', definition([callLeg('k')]), '50000');
    await filled(r, {
      instrumentId: call110,
      side: 'sell_short',
      quantity: '1',
      price: '2.50',
      fee: '0.65',
    });
    expect(await asA((tx) => retainedRuns(tx, r.strategyId))).toEqual([]);
    await asA((tx) => stopRuntime(tx, userA, r.strategyId, r.runtimeId));
    const kept = await asA((tx) => retainedRuns(tx, r.strategyId));
    expect(kept).toHaveLength(1);
    expect(kept[0]!.stoppedAt).not.toBeNull();
    const line = kept[0]!.positions.lines[0]!;
    expect([line.short, line.quantity, line.option?.expiry]).toEqual([
      'ZWHL 110 call',
      '-1',
      '2026-12-18',
    ]);
    // The same holding Execution › Positions lists for the stopped run, at the same price.
    const listed = (await asA((tx) => listPositions(tx, { runtimeId: r.runtimeId })))[0]!;
    expect(listed.runtimeStatus).toBe('stopped');
    expect(listed.quantity).toBe(line.quantity);
    expect(listed.lastPrice === null ? null : Number(listed.lastPrice)).toBe(
      line.mark === null ? null : Number(line.mark),
    );
  });

  it('a stopped run that holds nothing is not listed', async () => {
    const r = await startRun('Stopped flat', definition([leg('f')]), '10000');
    await asA((tx) => stopRuntime(tx, userA, r.strategyId, r.runtimeId));
    expect(await asA((tx) => retainedRuns(tx, r.strategyId))).toEqual([]);
  });
});

describe('the connector live reads (N778, spec Dec 18 P1-1)', () => {
  it('lists a strategy’s fills newest first, with symbol, side, price and fee', async () => {
    const rows = await asA((tx) => listStrategyFills(tx, r1.strategyId));
    // The run's first two fills, oldest last (later tests in this file add more).
    expect(rows.slice(-2).map((f) => [f.symbol, f.side, f.quantity, f.price, f.fee])).toEqual([
      ['ZWHL261218C00110000', 'sell_short', '1', '2.50', '0.65'],
      ['ZWHL', 'buy', '100', '100', '1'],
    ]);
    const times = rows.map((f) => f.filledAt);
    expect([...times].sort().reverse()).toEqual(times);
    expect(rows.every((f) => f.runtimeId === r1.runtimeId && f.kind === 'trade')).toBe(true);
    // Another strategy's fills are never in it.
    const other = await asA((tx) => listStrategyFills(tx, r2.strategyId));
    expect(other.map((f) => f.symbol).sort()).toEqual(['DEMO-B', 'ZWHL']);
  });

  it('keeps only fills since the instant asked, and honours the limit', async () => {
    const all = await asA((tx) => listStrategyFills(tx, r1.strategyId));
    const later = await asA((tx) =>
      listStrategyFills(tx, r1.strategyId, { since: all[0]!.filledAt }),
    );
    expect(later.map((f) => f.id)).toEqual([all[0]!.id]);
    const one = await asA((tx) => listStrategyFills(tx, r1.strategyId, { limit: 1 }));
    expect(one).toHaveLength(1);
  });

  it('reads an account’s reconciliation for a session, or the latest before it', async () => {
    const rec = await asA((tx) => accountReconciliation(tx, accountA, '2026-11-27'));
    expect(rec).toMatchObject({ accountId: accountA, sessionDate: '2026-11-27', flagged: false });
    const later = await asA((tx) => accountReconciliation(tx, accountA, '2026-12-31'));
    expect(later?.sessionDate).toBe('2026-11-27');
    expect(await asA((tx) => accountReconciliation(tx, accountA, '2026-11-01'))).toBeNull();
  });
});
