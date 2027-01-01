import {
  createStrategy,
  listBacktests,
  provisionWorkspace,
  schema,
  withTenant,
  type Transaction,
} from '@tm/db';
import { cancelMassTest } from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { createDefinition, type StrategyDefinition } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { queueMassTest } from '@/lib/server/backtest-start';

/** N995 (ADR 0257): a Mass Test queues its back-to-back runs whole, or none of them. */

let t: TestDatabase;
let member: string;
let demoA: string;
let account: string;

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);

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

const NOW = new Date('2027-01-01T16:00:00Z');

beforeAll(async () => {
  t = await createTestDatabase();
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'mass', email: 'mass-test@example.test' })
    .returning({ id: schema.users.id });
  member = row!.id;
  await provisionWorkspace(t.app.db, { userId: member, displayName: 'M' });
  const rows = await t.owner.db.select().from(schema.instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  account = (await as(member, (tx) => tx.select().from(schema.tradingAccounts)))[0]!.id;
});

afterAll(async () => {
  await t?.drop();
});

describe('Mass Test (N995)', () => {
  it('refuses a set bigger than the back tests allowed at once, and queues none of it', async () => {
    await t.ownerSql`update entitlement set overrides = '{"concurrentBacktests": 2, "backtestRunsPerDay": 100}'::jsonb`;
    const s = await as(member, (tx) =>
      createStrategy(tx, member, { name: 'Too big', definition: definition() }),
    );
    await expect(
      as(member, (tx) =>
        queueMassTest(
          tx,
          member,
          s.id,
          { ends: '2024-12-31', runs: 5, each: '1y', inputs: {} },
          NOW,
        ),
      ),
    ).rejects.toThrow('This Mass Test needs 5 back tests; 0 of 2 are waiting or running now.');
    expect(await as(member, (tx) => listBacktests(tx, s.id))).toHaveLength(0);
  });

  it('queues back-to-back calendar years, latest first, tied to one set', async () => {
    await t.ownerSql`update entitlement set overrides = '{"concurrentBacktests": 20, "backtestRunsPerDay": 100}'::jsonb`;
    const s = await as(member, (tx) =>
      createStrategy(tx, member, { name: 'Years', definition: definition() }),
    );
    const set = await as(member, (tx) =>
      queueMassTest(
        tx,
        member,
        s.id,
        { ends: '2024-12-31', runs: 3, each: '1y', inputs: { initialCapital: '20000' } },
        NOW,
      ),
    );
    expect(set.runs.map((r) => [r.inputs.from, r.inputs.to])).toEqual([
      ['2024-01-01', '2024-12-31'],
      ['2023-01-01', '2023-12-31'],
      ['2022-01-01', '2022-12-31'],
    ]);
    expect(set.runs.every((r) => r.inputs.initialCapital === '20000')).toBe(true);
    expect(set.runs.every((r) => r.versionId === set.runs[0]!.versionId)).toBe(true);
    const listed = await as(member, (tx) => listBacktests(tx, s.id));
    expect(listed.map((r) => r.massTest)).toEqual([
      { id: set.id, run: 1, runs: 3, each: '1y' },
      { id: set.id, run: 2, runs: 3, each: '1y' },
      { id: set.id, run: 3, runs: 3, each: '1y' },
    ]);

    const canceled = await as(member, (tx) => cancelMassTest(tx, member, set.id));
    expect(canceled.map((r) => r.status)).toEqual(['canceled', 'canceled', 'canceled']);
    await expect(as(member, (tx) => cancelMassTest(tx, member, set.id))).rejects.toThrow(
      'Every back test of this Mass Test has finished',
    );
  });

  it('cuts the earliest period at the feed’s first day and leaves out what falls before it', async () => {
    const s = await as(member, (tx) =>
      createStrategy(tx, member, { name: 'Early', definition: definition() }),
    );
    const set = await as(member, (tx) =>
      queueMassTest(tx, member, s.id, { ends: '2017-12-31', runs: 5, each: '1y', inputs: {} }, NOW),
    );
    expect(set.runs.map((r) => [r.inputs.from, r.inputs.to, r.massTest?.runs])).toEqual([
      ['2017-01-01', '2017-12-31', 2],
      ['2016-01-04', '2016-12-31', 2],
    ]);
    await as(member, (tx) => cancelMassTest(tx, member, set.id));
  });

  it('refuses an end after today', async () => {
    const s = await as(member, (tx) =>
      createStrategy(tx, member, { name: 'Future', definition: definition() }),
    );
    await expect(
      as(member, (tx) =>
        queueMassTest(
          tx,
          member,
          s.id,
          { ends: '2027-06-30', runs: 2, each: '6m', inputs: {} },
          NOW,
        ),
      ),
    ).rejects.toThrow('Some fields need attention');
  });
});
