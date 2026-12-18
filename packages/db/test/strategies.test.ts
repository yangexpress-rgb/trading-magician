import { readFileSync } from 'node:fs';
import {
  createDefinition,
  DEFAULT_MACHINE_EXECUTION,
  DEFAULT_MACHINE_RISK,
  type MachineRisk,
  lossLimitRequirement,
  STRATEGY_SCHEMA_VERSION,
  type StrategyDefinition,
} from '@tm/domain';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import { provisionWorkspace } from '../src/provision';
import {
  instruments,
  strategies,
  strategyRuntimes,
  strategyVersions,
  tradingAccounts,
  users,
} from '../src/schema';
import {
  createStrategy,
  deleteStrategy,
  duplicateStrategy,
  getStrategy,
  getStrategyVersion,
  listStrategies,
  publishVersion,
  setStrategiesArchived,
  startStrategy,
  strategyStartChecklist,
  stopStrategy,
  stopRunAtLimit,
  StrategyError,
  updateStrategy,
  validateStoredStrategy,
} from '../src/strategies';
import { formatMigrationReport, strategyMigrationReport } from '../src/migration-report';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

let t: TestDatabase;
let userA: string;
let userB: string;
let demoA: string;
let demoB: string;
let accountA: string;

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const asA = <T>(fn: (tx: Transaction) => Promise<T>) => as(userA, fn);

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert failed');
  return row.id;
}

async function expectStrategyError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, `expected ${code}`).toBeInstanceOf(StrategyError);
  expect((error as StrategyError).code).toBe(code);
  return error as StrategyError;
}

function pgCode(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code ?? e.cause?.code;
}
async function expectPgError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, `expected SQLSTATE ${code}`).toBeDefined();
  expect(pgCode(error)).toBe(code);
}

/** Long DEMO-A when its close crosses above its 20-day SMA; sell when it closes below 95. */
function readyDefinition(account = accountA): StrategyDefinition {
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

beforeAll(async () => {
  t = await createTestDatabase();
  userA = await createUser('a@example.test');
  userB = await createUser('b@example.test');
  await provisionWorkspace(t.app.db, { userId: userA, displayName: 'A' });
  await provisionWorkspace(t.app.db, { userId: userB, displayName: 'B' });
  const rows = await t.owner.db.select().from(instruments);
  demoA = rows.find((r) => r.symbol === 'DEMO-A')!.id;
  demoB = rows.find((r) => r.symbol === 'DEMO-B')!.id;
  accountA = (await asA((tx) => tx.select().from(tradingAccounts)))[0]!.id;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('creating and reading', () => {
  it('creates a strategy with the confirmed defaults, the profile zone and the default account', async () => {
    const s = await asA((tx) => createStrategy(tx, userA, { name: 'Empty', tags: ['demo'] }));
    expect(s).toMatchObject({
      name: 'Empty',
      status: 'created',
      tags: ['demo'],
      timezone: 'America/New_York',
      baseCurrency: 'USD',
      defaultAccountId: accountA,
      currentVersion: null,
      versions: [],
      rowVersion: 1,
    });
    expect(s.definition.risk.maxOrderNotional).toBe('10000');
    expect(s.definitionHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('saves and reloads a definition unchanged', async () => {
    const def = readyDefinition();
    const s = await asA((tx) => createStrategy(tx, userA, { name: 'Round trip', definition: def }));
    const loaded = await asA((tx) => getStrategy(tx, s.id));
    expect(loaded.definition).toEqual(def);
  });

  it('rejects a definition that does not match the schema', async () => {
    await expectStrategyError(
      asA((tx) => createStrategy(tx, userA, { name: 'Bad', definition: { schemaVersion: 1 } })),
      'invalid_definition',
    );
  });
});

describe('tenant isolation', () => {
  it("never shows or changes another tenant's strategies", async () => {
    const s = await asA((tx) => createStrategy(tx, userA, { name: 'Private' }));
    await expectStrategyError(
      as(userB, (tx) => getStrategy(tx, s.id)),
      'not_found',
    );
    await expectStrategyError(
      as(userB, (tx) => updateStrategy(tx, userB, s.id, { rowVersion: 1, name: 'Mine now' })),
      'not_found',
    );
    await expectStrategyError(
      as(userB, (tx) => duplicateStrategy(tx, userB, s.id)),
      'not_found',
    );
    await expectStrategyError(
      as(userB, (tx) => deleteStrategy(tx, userB, s.id, { rowVersion: 1 })),
      'not_found',
    );
    const listB = await as(userB, (tx) => listStrategies(tx));
    expect(listB.items.map((i) => i.id)).not.toContain(s.id);
    expect((await asA((tx) => getStrategy(tx, s.id))).name).toBe('Private');
  });

  it("rejects a strategy that points at another tenant's account", async () => {
    const accountB = (await as(userB, (tx) => tx.select().from(tradingAccounts)))[0]!.id;
    await expectPgError(
      asA((tx) =>
        tx.insert(strategies).values({
          userId: userA,
          name: 'x',
          draftDefinition: {},
          draftSchemaVersion: 1,
          draftHash: 'x',
          baseCurrency: 'USD',
          timezone: 'UTC',
          defaultAccountId: accountB,
        }),
      ),
      '23503',
    );
  });
});

describe('optimistic concurrency', () => {
  it('rejects a save based on an old copy', async () => {
    const s = await asA((tx) => createStrategy(tx, userA, { name: 'Race' }));
    const first = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: 1, name: 'First' }),
    );
    expect(first.rowVersion).toBe(2);
    await expectStrategyError(
      asA((tx) => updateStrategy(tx, userA, s.id, { rowVersion: 1, name: 'Second' })),
      'conflict',
    );
    expect((await asA((tx) => getStrategy(tx, s.id))).name).toBe('First');
  });
});

describe('versions', () => {
  it('publishes the draft once per distinct definition', async () => {
    const s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Versions', definition: readyDefinition() }),
    );
    const v1 = await asA((tx) => publishVersion(tx, userA, s.id, { rowVersion: 1 }));
    expect(v1.created).toBe(true);
    expect(v1.strategy.currentVersion?.versionNo).toBe(1);
    expect(v1.strategy.hasUnpublishedChanges).toBe(false);

    const again = await asA((tx) =>
      publishVersion(tx, userA, s.id, { rowVersion: v1.strategy.rowVersion }),
    );
    expect(again.created).toBe(false);

    const def = readyDefinition();
    def.exit.orders[0]!.quantity.value = '5';
    const edited = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: v1.strategy.rowVersion, definition: def }),
    );
    expect(edited.hasUnpublishedChanges).toBe(true);
    expect(edited.currentVersion?.versionNo).toBe(1); // draft edits don't version before activation

    const v2 = await asA((tx) =>
      publishVersion(tx, userA, s.id, { rowVersion: edited.rowVersion }),
    );
    expect(v2.strategy.versions.map((v) => v.versionNo)).toEqual([2, 1]);
    const old = await asA((tx) => getStrategyVersion(tx, s.id, 1));
    expect(old.definition.exit.orders[0]!.quantity.value).toBe('10');
  });

  it('keeps versions immutable for every role', async () => {
    const s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Frozen', definition: readyDefinition() }),
    );
    await asA((tx) => publishVersion(tx, userA, s.id, { rowVersion: 1 }));
    await expectPgError(
      asA((tx) => tx.update(strategyVersions).set({ definitionHash: 'tampered' })),
      '42501',
    );
    await expectPgError(
      asA((tx) => tx.delete(strategyVersions)),
      '42501',
    );
    await expectPgError(
      t.ownerSql`update strategy_version set definition_hash = 'tampered'`,
      '42501',
    );
    await expectPgError(t.ownerSql`delete from strategy_version`, '42501');
    await expectPgError(t.ownerSql`truncate strategy_version cascade`, '42501');
  });

  it('does not let the app hard-delete a strategy', async () => {
    const s = await asA((tx) => createStrategy(tx, userA, { name: 'Sticky' }));
    await expectPgError(
      asA((tx) => tx.delete(strategies).where(eq(strategies.id, s.id))),
      '42501',
    );
  });
});

describe('lifecycle', () => {
  it('moves through Created, Under testing, Actively executing and Off with history', async () => {
    let s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Lifecycle', definition: readyDefinition() }),
    );

    await expectStrategyError(
      asA((tx) => startStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, confirmed: true })),
      'transition_blocked',
    );

    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
    );
    expect(s.status).toBe('under_testing');

    const unconfirmed = await expectStrategyError(
      asA((tx) =>
        startStrategy(tx, userA, s.id, {
          rowVersion: s.rowVersion,
          acknowledgedWarnings: ['no_backtest'],
        }),
      ),
      'transition_blocked',
    );
    expect(unconfirmed.details).toMatchObject({ reason: 'not_confirmed' });

    // Never back tested: a warning to acknowledge on paper (§7.4, §20 #12).
    s = await asA((tx) =>
      startStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        acknowledgedWarnings: ['no_backtest'],
      }),
    );
    expect(s).toMatchObject({ status: 'actively_executing', hasBeenActive: true });
    expect(s.currentVersion?.versionNo).toBe(1);
    // A rules strategy has no Confirm Start: it shows Actively executing at once (N462).
    expect(s.displayStatus).toBe('actively_executing');
    expect(s.runs.every((r) => !r.awaitingConfirmation)).toBe(true);

    await expectStrategyError(
      asA((tx) =>
        updateStrategy(tx, userA, s.id, {
          rowVersion: s.rowVersion,
          definition: createDefinition(),
        }),
      ),
      'invalid_state',
    );
    await expectStrategyError(
      asA((tx) => deleteStrategy(tx, userA, s.id, { rowVersion: s.rowVersion })),
      'invalid_state',
    );

    s = await asA((tx) =>
      stopStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, reason: 'test' }),
    );
    expect(s.status).toBe('off');

    // Once it has run, changed rules are a new version straight away.
    const def = readyDefinition();
    def.entry.orders[0]!.quantity.value = '20';
    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, definition: def }),
    );
    expect(s.currentVersion?.versionNo).toBe(2);
    expect(s.hasUnpublishedChanges).toBe(false);

    s = await asA((tx) =>
      startStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        acknowledgedWarnings: ['no_backtest'],
      }),
    );
    expect(s.versions).toHaveLength(2); // unchanged draft re-uses the current version
    expect(s.statusHistory.map((h) => `${h.fromStatus}>${h.toStatus}@${h.versionNo}`)).toEqual([
      'off>actively_executing@2',
      'actively_executing>off@1',
      'under_testing>actively_executing@1',
      'created>under_testing@null',
    ]);
  });

  it('blocks activation with validation errors and unacknowledged warnings', async () => {
    let s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Not ready', definition: createDefinition() }),
    );
    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
    );
    const blocked = await expectStrategyError(
      asA((tx) => startStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, confirmed: true })),
      'transition_blocked',
    );
    expect(blocked.details).toMatchObject({ reason: 'validation_errors' });

    // An Entry leg that does not open a position is an error, not a warning.
    const def = readyDefinition();
    def.entry.orders[0]!.side = 'sell';
    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, definition: def }),
    );
    const unsupported = await expectStrategyError(
      asA((tx) => startStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, confirmed: true })),
      'transition_blocked',
    );
    expect(unsupported.details).toMatchObject({ reason: 'validation_errors' });

    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, definition: readyDefinition() }),
    );
    const warned = await expectStrategyError(
      asA((tx) => startStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, confirmed: true })),
      'transition_blocked',
    );
    expect(warned.details).toMatchObject({
      reason: 'unacknowledged_warnings',
      details: ['no_backtest'],
    });

    // N771 (spec Dec 18 Q2): acknowledged with a reason, kept with the start in the history,
    // with who did it and when.
    s = await asA((tx) =>
      startStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        acknowledgements: [{ code: 'no_backtest', reason: '  Paper smoke test only  ' }],
      }),
    );
    expect(s.statusHistory[0]?.acknowledgedWarnings).toEqual(['no_backtest']);
    const started = s.runHistory.find((e) => e.kind === 'started');
    expect(started).toMatchObject({
      by: { type: 'person' },
      acknowledged: [
        {
          code: 'no_backtest',
          message: 'This strategy has not been back tested',
          reason: 'Paper smoke test only',
        },
      ],
    });
    expect(started?.at).toBeInstanceOf(Date);
  });

  it('records a start acknowledged by code alone with no reason (N771)', async () => {
    let s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Codes only', definition: readyDefinition() }),
    );
    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
    );
    // A reason for some other code does not acknowledge no_backtest.
    const other = await expectStrategyError(
      asA((tx) =>
        startStrategy(tx, userA, s.id, {
          rowVersion: s.rowVersion,
          confirmed: true,
          acknowledgements: [{ code: 'something_else', reason: 'x' }],
        }),
      ),
      'transition_blocked',
    );
    expect(other.details).toMatchObject({ reason: 'unacknowledged_warnings' });
    s = await asA((tx) =>
      startStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        acknowledgedWarnings: ['no_backtest'],
      }),
    );
    expect(s.runHistory.find((e) => e.kind === 'started')?.acknowledged).toEqual([
      {
        code: 'no_backtest',
        message: 'This strategy has not been back tested',
        reason: null,
      },
    ]);
    // Leave room under the plan's running limit for the tests after this one.
    await asA((tx) => stopStrategy(tx, userA, s.id, { rowVersion: s.rowVersion }));
  });

  it('keeps the starting capital chosen at Start on the run, $10,000 when none is (N400)', async () => {
    const started = async (name: string, startingCapital?: string) => {
      let s = await asA((tx) => createStrategy(tx, userA, { name, definition: readyDefinition() }));
      s = await asA((tx) =>
        updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
      );
      const start = () =>
        asA((tx) =>
          startStrategy(tx, userA, s.id, {
            rowVersion: s.rowVersion,
            confirmed: true,
            acknowledgedWarnings: ['no_backtest'],
            ...(startingCapital !== undefined ? { startingCapital } : {}),
          }),
        );
      return { s, start };
    };
    const capitalOf = async (strategyId: string) =>
      (
        await asA((tx) =>
          tx
            .select({ c: strategyRuntimes.startingCapital })
            .from(strategyRuntimes)
            .where(eq(strategyRuntimes.strategyId, strategyId)),
        )
      ).map((r) => r.c);

    const plain = await started('Default capital');
    const detail = await plain.start();
    expect(await capitalOf(plain.s.id)).toEqual(['10000']);
    expect(detail.runs[0]?.startingCapital).toBe('10000');

    const chosen = await started('Chosen capital', '25000.50');
    await chosen.start();
    expect(await capitalOf(chosen.s.id)).toEqual(['25000.5']);

    // Once started, the amount is fixed: not by the app's login, not even by the owner's
    // (migration 0123). Other changes to the run still go through.
    const rejectsAsFixed = async (attempt: Promise<unknown>) => {
      const error = await attempt.then(
        () => null,
        (e: unknown) => e as { code?: string; cause?: { code?: string } },
      );
      expect(error?.code ?? error?.cause?.code).toBe('23514');
    };
    await rejectsAsFixed(
      asA((tx) =>
        tx
          .update(strategyRuntimes)
          .set({ startingCapital: '100000' })
          .where(eq(strategyRuntimes.strategyId, chosen.s.id)),
      ),
    );
    await rejectsAsFixed(
      t.ownerSql`update strategy_runtime set starting_capital = 1 where strategy_id = ${chosen.s.id}`,
    );
    await asA((tx) =>
      tx
        .update(strategyRuntimes)
        .set({ lastEvaluatedAt: new Date() })
        .where(eq(strategyRuntimes.strategyId, chosen.s.id)),
    );
    expect(await capitalOf(chosen.s.id)).toEqual(['25000.5']);

    for (const bad of ['0', '50', '-1', 'abc', '200000000']) {
      const refused = await started(`Bad capital ${bad}`, bad);
      const error = await expectStrategyError(refused.start(), 'transition_blocked');
      expect(error.details).toMatchObject({ reason: 'starting_capital' });
      expect(await capitalOf(refused.s.id)).toEqual([]);
    }
  });

  it('runs one strategy on two accounts at once, each run on its own account (N308, A1)', async () => {
    const [first] = await asA((tx) => tx.select().from(tradingAccounts));
    const [second] = await t.owner.db
      .insert(tradingAccounts)
      .values({
        userId: userA,
        brokerConnectionId: first!.brokerConnectionId,
        nickname: 'Second paper',
        externalId: 'second-paper',
        maskedExternalId: '••••0002',
        currency: 'USD',
        capabilities: first!.capabilities,
      })
      .returning();
    let s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Two accounts', definition: readyDefinition() }),
    );
    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
    );
    const start = (accountId?: string) =>
      asA((tx) =>
        startStrategy(tx, userA, s.id, {
          rowVersion: s.rowVersion,
          confirmed: true,
          acknowledgedWarnings: ['no_backtest'],
          ...(accountId ? { accountId } : {}),
        }),
      );
    // Without a choice it starts on the account its legs name.
    s = await start();
    expect(s.runs.map((r) => r.accountId)).toEqual([accountA]);
    // The same strategy, unchanged, starts again on the second account.
    s = await start(second!.id);
    expect(s.status).toBe('actively_executing');
    expect(s.runs.map((r) => r.accountId).sort()).toEqual([accountA, second!.id].sort());
    expect(new Set(s.runs.map((r) => r.versionNo))).toEqual(new Set([1]));
    expect(s.versions).toHaveLength(1);
    // Once per account.
    const twice = await expectStrategyError(start(second!.id), 'transition_blocked');
    expect(twice.details).toMatchObject({ reason: 'already_running' });
    // Stopping one run leaves the other running, and the strategy actively executing.
    const onSecond = s.runs.find((r) => r.accountId === second!.id)!;
    s = await asA((tx) =>
      stopStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, runtimeId: onSecond.runtimeId }),
    );
    expect(s.status).toBe('actively_executing');
    expect(s.runs.map((r) => r.accountId)).toEqual([accountA]);
    // Stopping the last run turns the strategy off.
    s = await asA((tx) => stopStrategy(tx, userA, s.id, { rowVersion: s.rowVersion }));
    expect(s.status).toBe('off');
    expect(s.runs).toEqual([]);
    // A turned-off account can't take a run.
    await t.owner.db
      .update(tradingAccounts)
      .set({ isActive: false })
      .where(eq(tradingAccounts.id, second!.id));
    const off = await expectStrategyError(start(second!.id), 'transition_blocked');
    expect(off.details).toMatchObject({ reason: 'account_off' });
  });

  it('migration 0103 binds an earlier run to the account its legs named (A2)', async () => {
    let s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Before runs', definition: readyDefinition() }),
    );
    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
    );
    s = await asA((tx) =>
      startStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        acknowledgedWarnings: ['no_backtest'],
      }),
    );
    const runtimeId = s.runs[0]!.runtimeId;
    // As it was before migration 0103: no account on the run.
    await t.ownerSql.unsafe(
      `alter table strategy_runtime drop constraint strategy_runtime_account;
       alter table strategy_runtime disable trigger strategy_runtime_account_fixed;
       update strategy_runtime set account_id = null where id = '${runtimeId}';`,
    );
    const migration = readFileSync(
      new URL('../migrations/0103_strategy_runs_on_accounts.sql', import.meta.url),
      'utf8',
    );
    const backfill = migration
      .split('--> statement-breakpoint')
      .map((part) => part.trim())
      .find((part) => part.includes('UPDATE "strategy_runtime" r SET'))!;
    await t.ownerSql.unsafe(backfill.replace(/^(--.*\n)+/, ''));
    await t.ownerSql.unsafe(
      `alter table strategy_runtime enable trigger strategy_runtime_account_fixed;
       alter table strategy_runtime add constraint strategy_runtime_account
         check (account_id is not null or status = 'stopped');`,
    );
    const [run] = await asA((tx) =>
      tx.select().from(strategyRuntimes).where(eq(strategyRuntimes.id, runtimeId)),
    );
    expect(run!.accountId).toBe(accountA);
    await asA((tx) => stopStrategy(tx, userA, s.id, { rowVersion: s.rowVersion }));
  });

  it('validates with the tenant’s own accounts and feeds', async () => {
    const accountB = (await as(userB, (tx) => tx.select().from(tradingAccounts)))[0]!.id;
    const s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Foreign account', definition: readyDefinition(accountB) }),
    );
    const { validation } = await asA((tx) => validateStoredStrategy(tx, s.id));
    expect(validation.errors.map((e) => e.code)).toEqual(['missing_account', 'missing_account']);
  });
});

describe('library', () => {
  it('searches, filters and sorts', async () => {
    const owner = await createUser('library@example.test');
    await provisionWorkspace(t.app.db, { userId: owner, displayName: 'L' });
    const mk = (name: string, opts: { tags?: string[]; definition?: unknown } = {}) =>
      as(owner, (tx) => createStrategy(tx, owner, { name, ...opts }));

    const alpha = await mk('Alpha pairs', { tags: ['pairs'], definition: readyDefinition() });
    const beta = await mk('beta momentum');
    const gamma = await mk('Gamma breakout', { tags: ['breakout'] });
    await as(owner, (tx) => updateStrategy(tx, owner, gamma.id, { rowVersion: 1, archived: true }));
    const deleted = await mk('Deleted one');
    await as(owner, (tx) => deleteStrategy(tx, owner, deleted.id, { rowVersion: 1 }));
    await as(owner, (tx) =>
      updateStrategy(tx, owner, beta.id, { rowVersion: 1, status: 'under_testing' }),
    );

    const list = (q: Parameters<typeof listStrategies>[1]) =>
      as(owner, (tx) => listStrategies(tx, q)).then((r) => r.items.map((i) => i.name));

    expect(await list({ sort: 'name', direction: 'asc' })).toEqual([
      'Alpha pairs',
      'beta momentum',
    ]);
    expect(await list({ archived: 'only' })).toEqual(['Gamma breakout']);
    expect(await list({ archived: 'include', search: 'BREAK' })).toEqual(['Gamma breakout']);
    expect(await list({ search: 'pairs' })).toEqual(['Alpha pairs']);
    expect(await list({ search: '%' })).toEqual([]);
    expect(await list({ statuses: ['under_testing'] })).toEqual(['beta momentum']);
    expect(await list({ instrumentId: demoA })).toEqual(['Alpha pairs']);
    expect(await list({ instrumentId: demoB })).toEqual([]);
    expect(await list({ updatedFrom: new Date(Date.now() + 60_000) })).toEqual([]);

    const [summary] = (await as(owner, (tx) => listStrategies(tx, { search: 'Alpha' }))).items;
    expect(summary).toMatchObject({
      instruments: [{ id: demoA, symbol: 'DEMO-A' }],
      accountMode: 'paper',
      latestBacktest: null,
      currentVersionNo: null,
      universe: null,
    });
    expect(alpha.id).toBe(summary?.id);

    // A group strategy names its universe, not its anchor symbol (N790).
    await mk('Group dip', {
      definition: {
        ...readyDefinition(),
        trade: { kind: 'group', universe: { type: 'builtin', id: 'sp500' } },
      },
    });
    const [grouped] = (await as(owner, (tx) => listStrategies(tx, { search: 'Group dip' }))).items;
    expect(grouped?.universe).toBe('S&P 500 members');
  });

  it('duplicates as a new Created strategy without history', async () => {
    let s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Original', definition: readyDefinition() }),
    );
    s = await asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: 1, status: 'under_testing' }),
    );
    s = await asA((tx) =>
      startStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        acknowledgedWarnings: ['no_backtest'],
      }),
    );
    const copy = await asA((tx) => duplicateStrategy(tx, userA, s.id));
    expect(copy).toMatchObject({
      name: 'Copy of Original',
      status: 'created',
      hasBeenActive: false,
      versions: [],
      statusHistory: [],
    });
    expect(copy.definition).toEqual(s.definition);

    const named = await asA((tx) =>
      duplicateStrategy(tx, userA, s.id, { name: 'Original B', description: 'Tighter exits' }),
    );
    expect(named).toMatchObject({
      name: 'Original B',
      description: 'Tighter exits',
      status: 'created',
    });
    expect(named.definition).toEqual(s.definition);
  });

  it('marks notes a copy carries over and checks notes against the rules (N787)', async () => {
    const s = await asA((tx) =>
      createStrategy(tx, userA, {
        name: 'Noted',
        description: 'Runs on $5,000 initial capital.',
        definition: readyDefinition(),
      }),
    );
    const codes = async (id: string) =>
      (await asA((tx) => validateStoredStrategy(tx, id))).validation.warnings.map((w) => w.code);
    expect(await codes(s.id)).toContain('notes_mismatch');
    const copy = await asA((tx) => duplicateStrategy(tx, userA, s.id));
    expect(copy.description).toMatch(/^Copied notes from S\d{5}/);
    expect(copy.description).toContain('Runs on $5,000 initial capital.');
    expect(await codes(copy.id)).toContain('notes_copied');
    const own = await asA((tx) =>
      duplicateStrategy(tx, userA, s.id, { name: 'Own notes', description: 'Fresh words' }),
    );
    expect(own.description).toBe('Fresh words');
  });
});

describe('account deletion', () => {
  it('removes strategies and their versions with the account', async () => {
    const userC = await createUser('c@example.test');
    await provisionWorkspace(t.app.db, { userId: userC, displayName: 'C' });
    const s = await as(userC, (tx) => createStrategy(tx, userC, { name: 'Gone' }));
    await as(userC, (tx) => publishVersion(tx, userC, s.id, { rowVersion: 1 }));
    await t.auth.db.delete(users).where(eq(users.id, userC));
    const [counts] = await t.ownerSql`
      select
        (select count(*)::int from strategy where user_id = ${userC}) as strategies,
        (select count(*)::int from strategy_version where user_id = ${userC}) as versions,
        (select count(*)::int from audit_event where user_id = ${userC}) as audits`;
    expect(counts).toMatchObject({ strategies: 0, versions: 0 });
    expect(counts?.audits).toBeGreaterThan(0);
  });
});

describe('Strategy Lab simplification: migration report (ADR 0049)', () => {
  it('lists every schema 1 strategy, what it converts and every grandfathered Exit-leg stop', async () => {
    const s = await asA((tx) =>
      createStrategy(tx, userA, { name: 'Saved before', definition: readyDefinition() }),
    );
    // Store the draft as schema 1 saved it: per-leg boxes, seconds and an Exit stop order.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a raw schema 1 document
    const v1 = JSON.parse(JSON.stringify(readyDefinition())) as Record<string, any>;
    v1.schemaVersion = 1;
    delete v1.trade;
    delete v1.exit.mirrorEntry;
    for (const o of [...v1.entry.orders, ...v1.exit.orders])
      Object.assign(o, { extendedHours: false, timingOnly: false });
    for (const t of [v1.entry.trigger, v1.exit.trigger]) {
      delete t.cooldownBars;
      t.cooldownSec = 0;
    }
    v1.risk.maxOpenPositions = v1.risk.maxInstrumentsHeld;
    delete v1.risk.maxInstrumentsHeld;
    Object.assign(v1.exit.orders[0], {
      orderType: 'stop',
      stopPrice: { kind: 'constant', id: 'sp', value: '90' },
    });
    await t.owner.db
      .update(strategies)
      .set({ draftDefinition: v1, draftSchemaVersion: 1 })
      .where(eq(strategies.id, s.id));

    // It still reads, and still validates, as the current schema.
    const loaded = await asA((tx) => getStrategy(tx, s.id));
    expect(loaded.definition.schemaVersion).toBe(STRATEGY_SCHEMA_VERSION);
    expect(loaded.definition.exit.orders[0]!.orderType).toBe('stop');

    const report = await strategyMigrationReport(t.owner.db);
    const mine = report.filter((e) => e.strategyId === s.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.errors).toEqual([]);
    expect(mine[0]!.notes.map((n) => n.code)).toEqual(
      expect.arrayContaining(['exit_leg_stop', 'mirror_off', 'trade_assets']),
    );
    const text = formatMigrationReport(report);
    expect(text).toContain('## Kept as saved');
    expect(text).toMatch(/Saved before \(draft\) · a@example\.test · exit\.orders\[0\]/);
  });
});

describe('bulk archive and restore (N727)', () => {
  it('archives exactly the named strategies, skips and names a running one, and restores', async () => {
    const make = (name: string) => asA((tx) => createStrategy(tx, userA, { name }));
    const [d1, d2, keeper, live] = await Promise.all([
      make('Bulk draft one'),
      make('Bulk draft two'),
      make('Bulk keeper'),
      make('Bulk running'),
    ]);
    // Running as far as archiving is concerned.
    await t.owner.db
      .update(strategies)
      .set({ status: 'actively_executing' })
      .where(eq(strategies.id, live!.id));

    const result = await asA((tx) =>
      setStrategiesArchived(tx, userA, [d1!.id, d2!.id, live!.id, d1!.id], true),
    );
    expect(result.changed.map((c) => c.id).sort()).toEqual([d1!.id, d2!.id].sort());
    expect(result.skipped).toEqual([
      { id: live!.id, labNumber: live!.labNumber, name: 'Bulk running', reason: 'running' },
    ]);

    const archived = async (id: string) =>
      (await asA((tx) => getStrategy(tx, id))).archivedAt !== null;
    expect(await archived(d1!.id)).toBe(true);
    expect(await archived(d2!.id)).toBe(true);
    expect(await archived(keeper!.id)).toBe(false);
    expect(await archived(live!.id)).toBe(false);
    // Each change moves the row version, as a row click's update does.
    expect((await asA((tx) => getStrategy(tx, d1!.id))).rowVersion).toBe(d1!.rowVersion + 1);

    // Again: already archived ones are left as they were.
    const again = await asA((tx) => setStrategiesArchived(tx, userA, [d1!.id], true));
    expect(again.changed).toEqual([]);
    expect(again.skipped[0]!.reason).toBe('unchanged');

    // Another member's strategy is not found, never touched.
    const theirs = await as(userB, (tx) => createStrategy(tx, userB, { name: 'Not yours' }));
    const foreign = await asA((tx) => setStrategiesArchived(tx, userA, [theirs!.id], true));
    expect(foreign.skipped[0]!.reason).toBe('not_found');
    expect((await as(userB, (tx) => getStrategy(tx, theirs!.id))).archivedAt).toBeNull();

    const restored = await asA((tx) =>
      setStrategiesArchived(tx, userA, [d1!.id, d2!.id, keeper!.id], false),
    );
    expect(restored.changed.map((c) => c.id).sort()).toEqual([d1!.id, d2!.id].sort());
    expect(restored.skipped.map((s) => [s.id, s.reason])).toEqual([[keeper!.id, 'unchanged']]);
    expect(await archived(d1!.id)).toBe(false);
  });
});

describe('runs that stop themselves (N772, spec Dec 18 Q3)', () => {
  // Dec 17, 9 PM in New York.
  const now = new Date('2026-12-18T02:00:00Z');

  // Room under the plan's running limit: earlier tests leave runs going.
  beforeEach(async () => {
    await t.ownerSql`update strategy_runtime set status = 'stopped', stopped_at = now() where user_id = ${userA} and status <> 'stopped'`;
    await t.ownerSql`update strategy set status = 'off' where user_id = ${userA} and status = 'actively_executing'`;
  });

  async function ready(name: string, tags: string[] = []) {
    const s = await asA((tx) =>
      createStrategy(tx, userA, { name, tags, definition: readyDefinition() }),
    );
    return asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
    );
  }
  const start = (
    s: { id: string; rowVersion: number },
    extra: { runUntil?: string | null; stopAfterFirstCycle?: boolean } = {},
  ) =>
    asA((tx) =>
      startStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        acknowledgedWarnings: ['no_backtest'],
        now,
        ...extra,
      }),
    );
  const runtimeOf = async (strategyId: string) => {
    const [row] = await t.ownerSql<
      {
        id: string;
        run_until: Date | null;
        stop_after_first_cycle: boolean;
        status: string;
      }[]
    >`select id, run_until, stop_after_first_cycle, status from strategy_runtime
      where strategy_id = ${strategyId} order by started_at desc limit 1`;
    return row!;
  };
  const stop = (s: { id: string; rowVersion: number }) =>
    asA((tx) => stopStrategy(tx, userA, s.id, { rowVersion: s.rowVersion }));

  it('gives a strategy tagged test a run-until date 7 days out, and others none', async () => {
    const tested = await start(await ready('Tagged', ['open-batch', 'test']));
    const rt = await runtimeOf(tested.id);
    // The end of Dec 24 in New York.
    expect(rt.run_until?.toISOString()).toBe('2026-12-25T05:00:00.000Z');
    expect(tested.runs[0]).toMatchObject({ runUntil: '2026-12-24', stopAfterFirstCycle: false });
    await stop(tested);

    const plain = await start(await ready('Untagged'));
    expect((await runtimeOf(plain.id)).run_until).toBeNull();
    expect(plain.runs[0]?.runUntil).toBeNull();
    await stop(plain);
  });

  it('keeps the person’s own choice: another date, none, or stop after the first cycle', async () => {
    // N782 (spec Dec 18 P1-3): a test strategy with no end is a warning to acknowledge first.
    const noEnd = await ready('No end', ['test']);
    const unacknowledged = await expectStrategyError(
      start(noEnd, { runUntil: null }),
      'transition_blocked',
    );
    expect(JSON.stringify(unacknowledged.details)).toContain('test_without_run_until');
    const none = await asA((tx) =>
      startStrategy(tx, userA, noEnd.id, {
        rowVersion: noEnd.rowVersion,
        confirmed: true,
        acknowledgedWarnings: ['no_backtest', 'test_without_run_until'],
        now,
        runUntil: null,
      }),
    );
    expect((await runtimeOf(none.id)).run_until).toBeNull();
    await stop(none);

    const chosen = await start(await ready('Own date', ['test']), {
      runUntil: '2027-01-15',
      stopAfterFirstCycle: true,
    });
    const rt = await runtimeOf(chosen.id);
    expect(rt.run_until?.toISOString()).toBe('2027-01-16T05:00:00.000Z');
    expect(rt.stop_after_first_cycle).toBe(true);
    await stop(chosen);

    const past = await ready('Past date');
    const refused = await expectStrategyError(
      start(past, { runUntil: '2026-12-01' }),
      'transition_blocked',
    );
    expect(refused.details).toMatchObject({ reason: 'run_until' });
  });

  it('stops a run at its run-until date, leaving positions as a stop does', async () => {
    const s = await start(await ready('Ends', ['test']));
    const rt = await runtimeOf(s.id);
    const run = {
      id: rt.id,
      userId: userA,
      strategyId: s.id,
      limits: { runUntil: rt.run_until, stopAfterFirstCycle: false },
    };
    expect(await asA((tx) => stopRunAtLimit(tx, run, now))).toBeNull();
    expect((await runtimeOf(s.id)).status).not.toBe('stopped');
    const reason = await asA((tx) => stopRunAtLimit(tx, run, rt.run_until!));
    expect(reason).toBe('It reached its run-until date, 2026-12-24');
    expect((await runtimeOf(s.id)).status).toBe('stopped');
    const after = await asA((tx) => getStrategy(tx, s.id));
    expect(after.status).toBe('off');
    const [audit] = await t.ownerSql<{ actor_type: string; context: { reason?: string } }[]>`
      select actor_type, context from audit_event
      where resource_id = ${s.id} and action = 'strategy.stopped' order by occurred_at desc limit 1`;
    expect(audit).toMatchObject({ actor_type: 'system', context: { reason } });
    // Once stopped, it isn't stopped again.
    expect(await asA((tx) => stopRunAtLimit(tx, run, rt.run_until!))).toBeNull();
  });

  it('stops a run set to stop after its first cycle once that cycle has closed', async () => {
    const s = await start(await ready('One cycle'), { stopAfterFirstCycle: true });
    const rt = await runtimeOf(s.id);
    const run = {
      id: rt.id,
      userId: userA,
      strategyId: s.id,
      limits: { runUntil: null, stopAfterFirstCycle: true },
    };
    await t.ownerSql`insert into strategy_cycle (user_id, runtime_id, seq, status, entry_triggered_at, state)
      values (${userA}, ${rt.id}, 1, 'exit_working', now(), '{}'::jsonb)`;
    expect(await asA((tx) => stopRunAtLimit(tx, run, now))).toBeNull();
    await t.ownerSql`update strategy_cycle set status = 'closed', closed_at = now() where runtime_id = ${rt.id}`;
    expect(await asA((tx) => stopRunAtLimit(tx, run, now))).toMatch(/first cycle closed/);
    expect((await runtimeOf(s.id)).status).toBe('stopped');
  });
});

describe('account budget and daily loss limits at Start (N781, spec Dec 18 P1-2)', () => {
  beforeEach(async () => {
    await t.ownerSql`update strategy_runtime set status = 'stopped', stopped_at = now() where user_id = ${userA} and status <> 'stopped'`;
    await t.ownerSql`update strategy set status = 'off' where user_id = ${userA} and status = 'actively_executing'`;
    await t.ownerSql`update trading_account set allocation_headroom_pct = 100, loss_limit_symbols = '{}' where id = ${accountA}`;
  });

  async function ready(name: string, edit: (d: StrategyDefinition) => void = () => {}) {
    const definition = readyDefinition();
    edit(definition);
    const s = await asA((tx) => createStrategy(tx, userA, { name, definition }));
    return asA((tx) =>
      updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
    );
  }
  const start = (s: { id: string; rowVersion: number }, startingCapital?: string) =>
    asA((tx) =>
      startStrategy(tx, userA, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        acknowledgedWarnings: ['no_backtest', 'loss_limit_above_capital'],
        ...(startingCapital ? { startingCapital } : {}),
      }),
    );

  it('refuses an unrenamed copy until it is renamed (N784, spec Dec 18 P2-5)', async () => {
    const copy = await ready('Copy of Wheel SPY P14 C30');
    const refused = await start(copy).catch((e: unknown) => e);
    expect(refused).toMatchObject({
      code: 'transition_blocked',
      details: { reason: 'copy_not_renamed' },
    });
    expect((refused as Error).message).toContain('Rename this copy before starting it');
    const renamed = await asA((tx) =>
      updateStrategy(tx, userA, copy.id, { rowVersion: copy.rowVersion, name: 'Wheel SPY review' }),
    );
    const detail = await start(renamed);
    expect(detail.status).toBe('actively_executing');
  });

  it('refuses a run that takes the allocations past equity × headroom, with the numbers', async () => {
    // The demo account's equity is $100,000.
    await start(await ready('Budget one'), '60000');
    const second = await ready('Budget two');
    const refused = await start(second, '50000').catch((e: unknown) => e);
    expect(refused).toMatchObject({
      code: 'transition_blocked',
      details: { reason: 'allocation_budget' },
    });
    const message = (refused as Error).message;
    expect(message).toContain("This run's allocation of $50,000.00");
    expect(message).toContain('comes to $110,000.00');
    expect(message).toContain('budget of $100,000.00 (equity $100,000.00 × 100.00%)');
    // Within the budget it starts; a larger headroom makes room.
    await t.ownerSql`update trading_account set allocation_headroom_pct = 150 where id = ${accountA}`;
    const reread = await asA((tx) => getStrategy(tx, second.id));
    await expect(
      start({ id: second.id, rowVersion: reread.rowVersion }, '50000'),
    ).resolves.toMatchObject({
      status: 'actively_executing',
    });
  });

  it('refuses a state machine on a leveraged ETF or a listed symbol without a daily loss limit', async () => {
    // DEMO-A stands for a leveraged ETF: the account lists it beside SQQQ, TQQQ, UVXY, SVXY, VXX.
    await t.ownerSql`update trading_account set loss_limit_symbols = '{demo-a}' where id = ${accountA}`;
    const machine = (risk: MachineRisk) => ({
      form: 'state_machine',
      machineVersion: 1,
      trade: { kind: 'signals', instrumentIds: [demoA] },
      machine: {
        states: [
          { id: 'NORMAL', name: 'Normal', targets: [{ instrumentId: demoA, weightPct: '99' }] },
          { id: 'CASH', name: 'Cash', targets: [] },
        ],
        rows: [{ id: 'r1', outcome: { kind: 'go', stateId: 'NORMAL' } }],
      },
      execution: { ...DEFAULT_MACHINE_EXECUTION },
      risk,
    });
    const make = async (name: string, risk: MachineRisk) => {
      const s = await asA((tx) =>
        createStrategy(tx, userA, {
          name,
          definition: machine(risk) as unknown as StrategyDefinition,
        }),
      );
      return asA((tx) =>
        updateStrategy(tx, userA, s.id, { rowVersion: s.rowVersion, status: 'under_testing' }),
      );
    };
    const bare = await make('Machine no loss limit', { ...DEFAULT_MACHINE_RISK });
    const refused = await start(bare).catch((e: unknown) => e);
    expect(refused).toMatchObject({
      code: 'transition_blocked',
      details: { reason: 'loss_limit_required' },
    });
    expect((refused as Error).message).toBe(
      'This strategy trades a leveraged or volatility ETF (DEMO-A), so it needs its own daily loss limit to start. Set one under Risk.',
    );
    // With its own daily loss limit, this check passes (whatever else Start then asks).
    const limited = await make('Machine with loss limit', {
      ...DEFAULT_MACHINE_RISK,
      dailyLossLimit: '500',
    });
    const after = await start(limited).catch((e: unknown) => e);
    expect((after as { details?: { reason?: string } }).details?.reason).not.toBe(
      'loss_limit_required',
    );
  });

  it('refuses an options strategy that sells to open without a daily loss limit', () => {
    // A rules strategy can't be saved ready without every risk limit (missing_risk_limit), so
    // the Start rule is checked where it is decided.
    const problem = lossLimitRequirement({
      sellsOptions: true,
      symbols: ['SPY'],
      dailyLossLimit: undefined,
    });
    expect(problem).toBe(
      'This strategy sells options, so it needs its own daily loss limit to start. Set one under Risk.',
    );
    expect(
      lossLimitRequirement({ sellsOptions: true, symbols: ['SPY'], dailyLossLimit: '500' }),
    ).toBeNull();
    expect(
      lossLimitRequirement({
        sellsOptions: false,
        symbols: ['TQQQ', 'SQQQ'],
        dailyLossLimit: undefined,
      }),
    ).toContain('leveraged or volatility ETFs (TQQQ, SQQQ)');
  });

  it('builds the pre-start checklist from the same checks Start makes (N782, P1-3)', async () => {
    const s = await ready('Checklist');
    await t.ownerSql`update strategy set tags = '{test}' where id = ${s.id}`;
    const items = await asA((tx) => strategyStartChecklist(tx, s.id));
    expect(items.map((i) => [i.id, i.state])).toEqual([
      ['backtest', 'acknowledge'],
      ['warnings', 'pass'],
      ['allocation', 'pass'],
      ['loss_limit', 'not_applicable'],
      ['assignment', 'not_applicable'],
      // A test strategy gets a run-until date at Start unless the person clears it.
      ['run_until', 'pass'],
    ]);
    expect(items[0]).toMatchObject({ codes: ['no_backtest'] });
    expect(items[2]!.detail).toBe(
      'Allocations on the account come to $10,000.00 of its $100,000.00 budget.',
    );
    const cleared = await asA((tx) => strategyStartChecklist(tx, s.id, { runUntil: null }));
    expect(cleared[5]).toMatchObject({ state: 'acknowledge', codes: ['test_without_run_until'] });
  });

  it('warns when the daily loss limit is larger than the initial capital (S00011)', async () => {
    const s = await ready('Loss over capital', (d) => {
      d.initialCapital = '1000';
      d.risk.dailyLossLimit = '1500';
    });
    const { validation } = await asA((tx) => validateStoredStrategy(tx, s.id));
    expect(validation.warnings.find((w) => w.code === 'loss_limit_above_capital')?.message).toBe(
      "The daily loss limit ($1,500.00) is larger than the initial capital ($1,000.00), so it would never stop a day's loss",
    );
  });
});
