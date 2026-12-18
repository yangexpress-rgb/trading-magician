import { DEFAULT_BACKTEST_INPUTS } from '@tm/backtest';
import {
  capitalOf,
  createDefinition,
  type MachineDefinition,
  type StrategyDefinition,
} from '@tm/domain';
import { and, eq, ne } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { backtestCapital, startBacktest } from '../src/backtests';
import type { Transaction } from '../src/client';
import { provisionWorkspace } from '../src/provision';
import {
  backtestRuns,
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
    // N776: says what is locked, what changed, and what may change.
    expect((error as StrategyError).message).toBe(
      "This strategy is running, so its rules can't change until you stop it. This save changes entry. While it runs you can change its initial capital on its own (send only initialCapital changed), or its name, description and tags.",
    );
    expect((error as StrategyError).details).toMatchObject({ parts: ['entry'] });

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

describe('capital-only saves of a running strategy from an agent (N776, spec Dec 18 Q6)', () => {
  // Room under the plan's running limit: earlier tests leave runs going.
  beforeEach(async () => {
    await t.ownerSql`update strategy_runtime set status = 'stopped', stopped_at = now() where user_id = ${userA} and status <> 'stopped'`;
    await t.ownerSql`update strategy set status = 'off' where user_id = ${userA} and status = 'actively_executing'`;
  });

  // An agent edits the definition get_strategy gave it: only the initialCapital field.
  const bareCapital = (def: StrategyDefinition, capital: string) => ({
    ...def,
    initialCapital: capital,
  });

  it('allows the initial capital changed alone, saving it the editor’s way', async () => {
    const s = await created('Agent capital');
    const detail = await start(s.id, s.rowVersion, { accountId: accountA });
    const def = detail.definition as StrategyDefinition;
    const saved = await asA((tx) =>
      updateStrategy(tx, userA, s.id, {
        rowVersion: detail.rowVersion,
        definition: bareCapital(def, '20000'),
      }),
    );
    expect(saved.status).toBe('actively_executing');
    const { withCapital } = await import('@tm/domain');
    // The default limits follow the capital, as when the person changes it in the editor.
    expect(saved.definition).toEqual(withCapital(def, '20000'));
    expect(saved.versions[0]).toMatchObject({ versionNo: 2, capitalChange: true });
    expect((await runsOf(s.id)).map((r) => r.capital)).toEqual(['10000']);
  });

  it('allows a capital written out where the definition had none, at the same amount', async () => {
    const s = await created('Capital added');
    const detail = await start(s.id, s.rowVersion, { accountId: accountA });
    const { initialCapital: _gone, ...withoutField } = detail.definition as StrategyDefinition & {
      initialCapital?: string;
    };
    void _gone;
    // Stored as before the field existed (N535): no initialCapital at all.
    await t.ownerSql`update strategy set draft_definition = ${t.ownerSql.json(withoutField as never)} where id = ${s.id}`;
    const saved = await asA((tx) =>
      updateStrategy(tx, userA, s.id, {
        rowVersion: detail.rowVersion,
        definition: { ...withoutField, initialCapital: '10000' } as StrategyDefinition,
        description: 'Capital written out',
      }),
    );
    expect(saved.description).toBe('Capital written out');
    expect(saved.versions).toHaveLength(1);
  });

  it('refuses the capital together with a rule change, naming the rule part', async () => {
    const s = await created('Capital plus rule');
    const detail = await start(s.id, s.rowVersion, { accountId: accountA });
    const def = detail.definition as StrategyDefinition;
    const error = await asA((tx) =>
      updateStrategy(tx, userA, s.id, {
        rowVersion: detail.rowVersion,
        definition: {
          ...bareCapital(def, '20000'),
          risk: { ...def.risk, maxOrderNotional: '1234' },
        },
      }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StrategyError);
    expect((error as StrategyError).message).toMatch(/^This strategy is running/);
    expect((error as StrategyError).message).toMatch(/This save changes risk\./);
  });

  it('allows a description change sent with the rules as they are', async () => {
    const s = await created('Description only');
    const detail = await start(s.id, s.rowVersion, { accountId: accountA });
    const saved = await asA((tx) =>
      updateStrategy(tx, userA, s.id, {
        rowVersion: detail.rowVersion,
        description: 'Only the words changed',
        definition: detail.definition,
      }),
    );
    expect(saved.description).toBe('Only the words changed');
    expect(saved.versions).toHaveLength(1);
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

describe('back test capital: source and per-run override (N783, spec Dec 18 P1-4)', () => {
  it('takes the strategy, else its allocation, else its account, else $10,000, and says which', async () => {
    const s = await created('No capital of its own');
    const capital = () =>
      asA(async (tx) => {
        const { definition } = await getStrategy(tx, s.id);
        return backtestCapital(tx, s.id, definition as StrategyDefinition);
      });
    // Never run on an account: the default.
    expect(await capital()).toEqual({ amount: '10000', source: 'default' });
    // Running: its allocation on the account, the run's own starting capital.
    await start(s.id, s.rowVersion, { accountId: accountA });
    expect(await capital()).toEqual({ amount: '10000', source: 'allocation' });
    // Stopped: the equity of the account it last ran on.
    await t.owner.db
      .update(strategyRuntimes)
      .set({ status: 'stopped', stoppedAt: new Date() })
      .where(eq(strategyRuntimes.strategyId, s.id));
    await t.owner.db
      .update(tradingAccounts)
      .set({ brokerEquity: '123456.78' })
      .where(eq(tradingAccounts.id, accountA));
    expect(await capital()).toEqual({ amount: '123456.78', source: 'account' });
    const run = await asA((tx) =>
      startBacktest(tx, userA, s.id, {
        ...DEFAULT_BACKTEST_INPUTS,
        from: '2024-01-02',
        to: '2024-06-28',
      }),
    );
    expect(run.inputs).toMatchObject({ initialCapital: '123456.78', capitalSource: 'account' });
    await t.owner.db
      .update(tradingAccounts)
      .set({ brokerEquity: null })
      .where(eq(tradingAccounts.id, accountA));
  });

  it('runs at a capital sent for this run only and saves nothing to the strategy', async () => {
    const def = readyDefinition();
    def.initialCapital = '20000';
    def.risk.maxOrderNotional = '20000';
    def.risk.maxStrategyExposure = '50000';
    const s = await created('Override', def);
    // Earlier tests leave runs queued; the plan allows 2 at a time.
    await t.owner.db
      .update(backtestRuns)
      .set({ status: 'canceled', finishedAt: new Date() })
      .where(eq(backtestRuns.status, 'queued'));
    const before = await asA((tx) => getStrategy(tx, s.id));
    const run = await asA((tx) =>
      startBacktest(tx, userA, s.id, {
        ...DEFAULT_BACKTEST_INPUTS,
        initialCapital: '100000000',
        capitalSource: 'override',
        from: '2024-01-02',
        to: '2024-06-28',
      }),
    );
    expect(run.inputs).toMatchObject({ initialCapital: '100000000', capitalSource: 'override' });
    const after = await asA((tx) => getStrategy(tx, s.id));
    expect(after.definition).toEqual(before.definition);
    expect(after.definition.initialCapital).toBe('20000');
    await expect(
      asA((tx) =>
        startBacktest(tx, userA, s.id, {
          ...DEFAULT_BACKTEST_INPUTS,
          initialCapital: '50',
          capitalSource: 'override',
          from: '2024-01-02',
          to: '2024-06-28',
        }),
      ),
    ).rejects.toThrow('Some back test inputs need attention');
  });
});

describe('the initial capital migration (§3.7, check 6)', () => {
  it('gives a strategy its running run capital and leaves the rest at $10,000', async () => {
    // A run going at $100,000, from before the definition held the amount.
    const running = await created('Running at 100k');
    // Earlier tests leave runs on the $100,000 account: room for this one's (N781).
    await t.ownerSql`update trading_account set allocation_headroom_pct = 1000 where id = ${accountA}`;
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
