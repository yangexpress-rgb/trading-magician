import { DEFAULT_BACKTEST_INPUTS } from '@tm/backtest';
import {
  capitalOf,
  createDefinition,
  type MachineDefinition,
  type StrategyDefinition,
} from '@tm/domain';
import { and, eq, ne } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBacktest } from '../src/backtests';
import type { Transaction } from '../src/client';
import { provisionWorkspace } from '../src/provision';
import {
  brokerConnections,
  instruments,
  strategies,
  strategyRuntimes,
  strategyVersions,
  tradingAccounts,
  users,
} from '../src/schema';
import {
  adoptRunningCapital,
  createStrategy,
  getStrategy,
  startStrategy,
  StrategyError,
  updateStrategy,
  validateStoredStrategy,
} from '../src/strategies';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * Initial capital in the strategy definition (brief v0.2 §4, ADR 0148): the
 * acceptance checks that need a database.
 */
let t: TestDatabase;
let userA: string;
let demoA: string;
let accountA: string;
let accountB: string;

const asA = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId: userA }, fn);

function readyDefinition(): StrategyDefinition {
  const def = createDefinition();
  const series = {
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
      id: 'entry-cross',
      operator: 'crosses_above',
      left: { kind: 'market', id: 'px', ...series },
      right: { kind: 'indicator', id: 'sma', name: 'SMA', params: { period: 20 }, ...series },
    },
  ];
  def.exit.condition.children = [
    {
      kind: 'comparison',
      id: 'exit-below',
      operator: 'lt',
      left: { kind: 'market', id: 'px2', ...series },
      right: { kind: 'constant', id: 'k', value: '95' },
    },
  ];
  const leg = {
    instrumentId: demoA,
    accountId: accountA,
    orderType: 'market' as const,
    timeInForce: 'day' as const,
    timing: { mode: 'immediate' as const },
  };
  def.entry.orders = [
    {
      id: 'buy',
      legLabel: 'Buy A',
      side: 'buy',
      quantity: { type: 'pct_capital', value: '25', rounding: 'down' },
      ...leg,
    },
    {
      id: 'buy-usd',
      legLabel: 'Buy A dollars',
      side: 'buy',
      quantity: { type: 'notional', value: '1000', rounding: 'down' },
      ...leg,
    },
  ];
  def.exit.orders = [
    {
      id: 'sell',
      legLabel: 'Sell A',
      side: 'close',
      quantity: { type: 'units', value: '1', rounding: 'down' },
      ...leg,
    },
  ];
  return def;
}

async function created(
  name: string,
  def: StrategyDefinition | MachineDefinition = readyDefinition(),
) {
  let s = await asA((tx) => createStrategy(tx, userA, { name, definition: def }));
  s = await asA((tx) =>
    updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
  );
  return s;
}

const start = (
  id: string,
  rowVersion: number,
  extra: { accountId?: string; startingCapital?: string } = {},
) =>
  asA(async (tx) => {
    // Acknowledge whatever the Start dialog would show for this account and amount.
    const { validation } = await validateStoredStrategy(
      tx,
      id,
      extra.accountId,
      extra.startingCapital,
    );
    if (validation.errors.length > 0) throw new Error(JSON.stringify(validation.errors));
    return startStrategy(tx, userA, id, {
      rowVersion,
      confirmed: true,
      acknowledgedWarnings: [...new Set(validation.warnings.map((w) => w.code))],
      ...extra,
    });
  });

const runsOf = (strategyId: string) =>
  asA((tx) =>
    tx
      .select({
        capital: strategyRuntimes.startingCapital,
        accountId: strategyRuntimes.accountId,
        versionNo: strategyVersions.versionNo,
        definition: strategyVersions.definition,
      })
      .from(strategyRuntimes)
      .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
      .where(
        and(eq(strategyRuntimes.strategyId, strategyId), ne(strategyRuntimes.status, 'stopped')),
      )
      .orderBy(strategyVersions.versionNo),
  );

beforeAll(async () => {
  t = await createTestDatabase();
  const [u] = await t.auth.db
    .insert(users)
    .values({ name: 'a', email: 'capital-a@example.test' })
    .returning({ id: users.id });
  userA = u!.id;
  await provisionWorkspace(t.app.db, { userId: userA, displayName: 'A' });
  const rows = await t.owner.db.select().from(instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  const [builtIn] = await asA((tx) => tx.select().from(tradingAccounts));
  accountA = builtIn!.id;
  // A second paper account, for a second run beside the first (N308).
  const [conn] = await t.owner.db
    .insert(brokerConnections)
    .values({ userId: userA, name: 'Second paper', provider: 'alpaca', environment: 'paper' })
    .returning();
  const [second] = await t.owner.db
    .insert(tradingAccounts)
    .values({
      userId: userA,
      brokerConnectionId: conn!.id,
      nickname: 'Second',
      externalId: 'second',
      maskedExternalId: '••••0002',
      currency: 'USD',
      capabilities: builtIn!.capabilities,
    })
    .returning();
  accountB = second!.id;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('initial capital at Start (§3.5, checks 2 and 3)', () => {
  it('starts at the definition capital, $10,000 by default', async () => {
    const s = await created('Default');
    const detail = await start(s.id, s.rowVersion, { accountId: accountA });
    expect(detail.runs[0]?.startingCapital).toBe('10000');
    expect(detail.versions).toHaveLength(1);
    expect(detail.versions[0]?.capitalChange).toBe(false);
  });

  it('writes a second run at $25,000 back as a capital-change version; the live run keeps $10,000 (check 2, check 3)', async () => {
    const s = await created('Write-back');
    let detail = await start(s.id, s.rowVersion, { accountId: accountA });
    // The Start dialog checks the rules at the new amount, with the limits it will use.
    const checked = await asA((tx) => validateStoredStrategy(tx, s.id, accountB, '25000'));
    expect(checked.validation.errors).toEqual([]);

    detail = await start(s.id, detail.rowVersion, {
      accountId: accountB,
      startingCapital: '25000',
    });
    expect(detail.versions.map((v) => [v.versionNo, v.capitalChange])).toEqual([
      [2, true],
      [1, false],
    ]);
    expect(detail.currentVersion?.versionNo).toBe(2);
    const draft = detail.definition as StrategyDefinition;
    expect(capitalOf(draft)).toBe('25000');
    // D-f: limits at their defaults follow, 100% and 250%.
    expect(draft.risk.maxOrderNotional).toBe('25000');
    expect(draft.risk.maxStrategyExposure).toBe('62500');
    // Legs keep their sizes as written: the % leg's dollars follow the capital.
    expect(draft.entry.orders.map((o) => o.quantity.value)).toEqual(['25', '1000']);

    const runs = await runsOf(s.id);
    expect(runs.map((r) => [r.versionNo, r.capital, r.accountId])).toEqual([
      [1, '10000', accountA],
      [2, '25000', accountB],
    ]);
    expect(capitalOf(runs[0]!.definition as StrategyDefinition)).toBe('10000');
    expect((runs[0]!.definition as StrategyDefinition).risk.maxOrderNotional).toBe('10000');
  });

  it('keeps a limit the person set at its figure (check 3)', async () => {
    const def = readyDefinition();
    def.risk.maxOrderNotional = '5000';
    def.risk.maxOrderNotionalSet = true;
    def.entry.orders[0]!.quantity.value = '10';
    const s = await created('Pinned limit', def);
    const detail = await start(s.id, s.rowVersion, {
      accountId: accountA,
      startingCapital: '25000',
    });
    const draft = detail.definition as StrategyDefinition;
    expect(draft.risk.maxOrderNotional).toBe('5000');
    expect(draft.risk.maxStrategyExposure).toBe('62500');
    expect(detail.runs[0]?.startingCapital).toBe('25000');
    // A first start that changes the amount makes the first version with it.
    expect(detail.versions.map((v) => v.versionNo)).toEqual([1]);
  });
});

describe('initial capital while running (§3.5, D-e)', () => {
  it('saves a capital-only change as a new version and refuses any other change', async () => {
    const s = await created('Running edit');
    let detail = await start(s.id, s.rowVersion, { accountId: accountA });
    const def = detail.definition as StrategyDefinition;

    // The capital and a leg together: not a capital-only change.
    const { withCapital } = await import('@tm/domain');
    const other = withCapital(
      {
        ...def,
        entry: {
          ...def.entry,
          orders: def.entry.orders.map((o, i) =>
            i === 1 ? { ...o, quantity: { ...o.quantity, value: '2000' } } : o,
          ),
        },
      },
      '20000',
    );
    const error = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: detail.rowVersion, definition: other }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StrategyError);
    expect((error as StrategyError).message).toMatch(/Only its initial capital can change/);

    detail = await asA((tx) =>
      updateStrategy(tx, userA, s.id, {
        rowVersion: detail.rowVersion,
        definition: withCapital(def, '20000'),
      }),
    );
    expect(detail.status).toBe('actively_executing');
    expect(detail.versions.map((v) => [v.versionNo, v.capitalChange])).toEqual([
      [2, true],
      [1, false],
    ]);
    expect(detail.currentVersion?.versionNo).toBe(2);
    const runs = await runsOf(s.id);
    expect(runs.map((r) => [r.versionNo, r.capital])).toEqual([[1, '10000']]);
  });
});

describe('back tests at the definition capital (§3.4, check 4)', () => {
  it('runs at the version capital whatever the request sent', async () => {
    const def = readyDefinition();
    def.initialCapital = '20000';
    def.risk.maxOrderNotional = '20000';
    def.risk.maxStrategyExposure = '50000';
    const s = await created('Back test capital', def);
    const run = await asA((tx) =>
      startBacktest(tx, userA, s.id, {
        ...DEFAULT_BACKTEST_INPUTS,
        initialCapital: '100000',
        from: '2024-01-02',
        to: '2024-06-28',
      }),
    );
    expect(run.inputs.initialCapital).toBe('20000');
  });
});

describe('the initial capital migration (§3.7, check 6)', () => {
  it('gives a strategy its running run capital and leaves the rest at $10,000', async () => {
    // A run going at $100,000, from before the definition held the amount.
    const running = await created('Running at 100k');
    await start(running.id, running.rowVersion, { accountId: accountA, startingCapital: '100000' });
    // Take the amount back out of the draft, as every strategy was before this build.
    const strip = async (id: string) => {
      const [row] = await t.owner.db.select().from(strategies).where(eq(strategies.id, id));
      const rest = { ...(row!.draftDefinition as StrategyDefinition) };
      delete rest.initialCapital;
      await t.owner.db
        .update(strategies)
        .set({ draftDefinition: rest })
        .where(eq(strategies.id, id));
    };
    await strip(running.id);
    const never = await created('Never run');

    const first = await t.owner.db.transaction((tx) => adoptRunningCapital(tx));
    expect(first.updated).toBeGreaterThanOrEqual(1);
    const after = await asA((tx) => getStrategy(tx, running.id));
    expect(capitalOf(after.definition as StrategyDefinition)).toBe('100000');
    // Only the amount: the limits stay where they were.
    expect((after.definition as StrategyDefinition).risk.maxOrderNotional).toBe('100000');

    const untouched = await asA((tx) => getStrategy(tx, never.id));
    expect(capitalOf(untouched.definition as StrategyDefinition)).toBe('10000');
    expect((untouched.definition as StrategyDefinition).initialCapital).toBeUndefined();

    // It runs once.
    const again = await t.owner.db.transaction((tx) => adoptRunningCapital(tx));
    expect(again.updated).toBe(0);
  });
});
