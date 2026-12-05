import { checkPreTradeRisk, createDefinition, newCycleState } from '@tm/domain';
import Decimal from 'decimal.js';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluateAccountAlerts } from '../src/account-monitor';
import { accountEntryHold, entryHoldRefusal, HELD_AT_SEND, listRules } from '../src/alert-rules';
import type { Transaction } from '../src/client';
import { resolveIncidentByUser } from '../src/incident-resolve';
import { recordBrokerFigures } from '../src/live-gate';
import { idempotencyKey, markOrderFailed, recordOrderIntent } from '../src/orders';
import { provisionWorkspace } from '../src/provision';
import { recentOrderStates } from '../src/runtime';
import {
  alertRuleStates,
  brokerConnections,
  executionIncidents,
  incidentEvents,
  instruments,
  strategyCycles,
  strategyRuntimes,
  tradingAccounts,
  users,
} from '../src/schema';
import { createStrategy, pinDraftVersion, startStrategy, StrategyError } from '../src/strategies';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * Error & notification rules, step 2 (brief v0.2 §11 checks 1–5, 8; N605–N608,
 * ADR 0159): the seed rule's fixtures A–E on a real account, the dismiss and
 * re-arm rules, the Hard error's entry hold at Start and at send, the resolve
 * refused while the hard set holds, and unknown readings.
 */

let t: TestDatabase;
let userId: string;
let demoA: string;
let capabilities: unknown;
let connId: string;
const as = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

// Saturday 2026-12-05, 9:00 ET: out of session, so figures stay fresh for 30 minutes.
const now = new Date('2026-12-05T14:00:00Z');
const later = (min: number) => new Date(now.getTime() + min * 60_000);

let n = 0;
interface Account {
  id: string;
  runtimeId: string;
  strategyId: string;
  versionId: string;
  cycleId: string;
}

/** A broker account with one active run whose book is `books` dollars. */
async function account(books: string): Promise<Account> {
  n += 1;
  const [acct] = await t.owner.db
    .insert(tradingAccounts)
    .values({
      userId,
      brokerConnectionId: connId,
      nickname: `Account ${n}`,
      externalId: `acct-${n}`,
      maskedExternalId: `••••000${n}`,
      currency: 'USD',
      capabilities: capabilities as never,
    })
    .returning();
  const r = await as(async (tx) => {
    const s = await createStrategy(tx, userId, {
      name: `Rule run ${n}`,
      definition: createDefinition(),
    });
    const { versionId } = await pinDraftVersion(tx, userId, s.id);
    const [runtime] = await tx
      .insert(strategyRuntimes)
      .values({
        userId,
        strategyId: s.id,
        versionId,
        accountId: acct!.id,
        startedBy: userId,
        startingCapital: books,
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
  return { id: acct!.id, ...r };
}

/** Broker figures: equity $100,000 and `invested` dollars long. */
async function figures(a: Account, invested: string, at = now) {
  await as((tx) =>
    recordBrokerFigures(
      tx,
      a.id,
      {
        currency: 'USD',
        cash: '0',
        equity: '100000',
        buyingPower: '200000',
        longMarketValue: invested,
        shortMarketValue: '0',
      },
      at,
    ),
  );
}

const judge = (a: Account, at = now) =>
  as((tx) => evaluateAccountAlerts(tx, { userId, accountId: a.id, now: at }));

async function ruleIncidents(a: Account) {
  return t.owner.db
    .select()
    .from(executionIncidents)
    .where(and(eq(executionIncidents.accountId, a.id), eq(executionIncidents.kind, 'rule_alert')))
    .orderBy(asc(executionIncidents.openedAt));
}

async function events(incidentId: string) {
  return t.owner.db
    .select()
    .from(incidentEvents)
    .where(eq(incidentEvents.incidentId, incidentId))
    .orderBy(asc(incidentEvents.at), asc(incidentEvents.id));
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
async function stage(a: Account, phase: 'entry' | 'exit', risk = okRisk): Promise<string> {
  seq += 1;
  return as(async (tx) => {
    const { intentId } = await recordOrderIntent(tx, userId, {
      runtimeId: a.runtimeId,
      strategyId: a.strategyId,
      versionId: a.versionId,
      cycleId: a.cycleId,
      phase,
      plannedOrderId: `leg${seq}`,
      attempt: 1,
      legLabel: `Leg ${seq}`,
      triggerEventId: undefined,
      scheduledActionId: undefined,
      eligibleAt: new Date(Date.UTC(2026, 11, 5, 14, 30, 0, seq)).toISOString(),
      accountId: a.id,
      instrumentId: demoA,
      side: phase === 'entry' ? 'buy' : 'sell',
      direction: phase === 'entry' ? 'buy' : 'sell',
      quantity: '1',
      orderType: 'market',
      limitPrice: undefined,
      stopPrice: undefined,
      timeInForce: 'day',
      extendedHours: false,
      referencePrice: '10',
      risk,
      idempotencyKey: idempotencyKey({
        runtimeId: a.runtimeId,
        cycleId: a.cycleId,
        phase,
        legId: `leg${seq}`,
        attempt: 1,
      }),
      source: 'strategy',
    });
    return intentId;
  });
}

beforeAll(async () => {
  t = await createTestDatabase();
  const [u] = await t.auth.db
    .insert(users)
    .values({ name: 'rules', email: 'alert-rules@example.test' })
    .returning({ id: users.id });
  userId = u!.id;
  await provisionWorkspace(t.app.db, { userId, displayName: 'Rules' });
  demoA = (await t.owner.db.select().from(instruments)).find((r) => r.symbol === 'DEMO-A')!.id;
  const [demo] = await t.owner.db
    .select()
    .from(tradingAccounts)
    .where(eq(tradingAccounts.userId, userId));
  capabilities = demo!.capabilities;
  const [conn] = await t.owner.db
    .insert(brokerConnections)
    .values({ userId, name: 'Alpaca paper', provider: 'alpaca', environment: 'paper' })
    .returning();
  connId = conn!.id;
});

afterAll(async () => {
  await t?.drop();
});

describe('the seed rule (check 1)', () => {
  it('exists once per person with exactly the §6 thresholds', async () => {
    const rules = await as((tx) => listRules(tx, userId));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      key: 'books_over_account',
      name: 'Books over the account',
      scope: 'account',
      enabled: true,
      definition: {
        notify: {
          conditions: [
            { reading: 'invested_pct', op: 'gt', value: '50' },
            { reading: 'books_pct', op: 'gt', value: '200' },
          ],
        },
        hard: {
          conditions: [
            { reading: 'invested_pct', op: 'gt', value: '80' },
            { reading: 'books_pct', op: 'gt', value: '150' },
          ],
        },
        consequence: 'hold_entries',
        autoClose: false,
      },
    });
  });

  it.each([
    ['A', '129422', '13000', null],
    ['B', '210000', '55000', 'notification'],
    ['C', '160000', '85000', 'hard'],
    ['D', '210000', '85000', 'hard'],
    ['E', '160000', '55000', null],
  ])('fixture %s: books $%s, invested $%s', async (_, books, invested, band) => {
    const a = await account(books);
    await figures(a, invested);
    await judge(a);
    const rows = await ruleIncidents(a);
    expect(rows.map((r) => r.band)).toEqual(band ? [band] : []);
    if (band === 'hard') expect(await as((tx) => accountEntryHold(tx, a.id))).not.toBeNull();
    else expect(await as((tx) => accountEntryHold(tx, a.id))).toBeNull();
  });
});

describe('Notification: dismiss, re-arm, escalate (check 2)', () => {
  it('stays dismissed while it persists and through one dip; re-arms after two', async () => {
    const a = await account('210000');
    await figures(a, '55000');
    await judge(a);
    const [first] = await ruleIncidents(a);
    expect(first!.band).toBe('notification');
    const res = await as((tx) => resolveIncidentByUser(tx, { userId, incidentId: first!.id, now }));
    expect(res).toEqual({ kind: 'resolved' });
    expect((await events(first!.id)).map((e) => e.kind)).toEqual(['opened', 'dismissed']);

    for (let i = 1; i <= 3; i++) {
      await figures(a, '55000', later(i));
      await judge(a, later(i));
    }
    // One evaluation at None...
    await figures(a, '10000', later(4));
    await judge(a, later(4));
    await figures(a, '55000', later(5));
    await judge(a, later(5));
    expect((await ruleIncidents(a)).filter((r) => r.resolvedAt === null)).toHaveLength(0);
    // ...then None twice in a row re-arms it.
    await figures(a, '10000', later(6));
    await judge(a, later(6));
    await figures(a, '10000', later(7));
    await judge(a, later(7));
    await figures(a, '55000', later(8));
    await judge(a, later(8));
    const rows = await ruleIncidents(a);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.resolvedAt).toBeNull();
  });

  it('a dismissed Notification re-opens in place as a Hard error when the hard set matches', async () => {
    const a = await account('210000');
    await figures(a, '55000');
    await judge(a);
    const [first] = await ruleIncidents(a);
    await as((tx) => resolveIncidentByUser(tx, { userId, incidentId: first!.id, now }));
    await figures(a, '85000', later(1));
    await judge(a, later(1));
    const rows = await ruleIncidents(a);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ band: 'hard', holdsEntries: true, resolvedAt: null });
    expect((await events(first!.id)).map((e) => e.kind)).toEqual([
      'opened',
      'dismissed',
      'reopened',
    ]);
  });

  it('an open Notification escalates in place', async () => {
    const a = await account('210000');
    await figures(a, '55000');
    await judge(a);
    await figures(a, '85000', later(1));
    await judge(a, later(1));
    const rows = await ruleIncidents(a);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ band: 'hard', holdsEntries: true });
    expect((await events(rows[0]!.id)).map((e) => e.kind)).toEqual(['opened', 'escalated']);
  });
});

describe('Hard error: the entry hold (checks 3–5)', () => {
  it('holds starts and entries, never exits or judged covered calls, and refuses its resolve while it holds', async () => {
    const a = await account('160000');
    const waiting = await stage(a, 'entry'); // decided before the hold: caught at send
    await figures(a, '85000');
    await judge(a);
    const [hard] = await ruleIncidents(a);
    expect(hard).toMatchObject({ band: 'hard', holdsEntries: true });

    // Start: refused with the rule named.
    const s = await as((tx) =>
      createStrategy(tx, userId, { name: 'New one', definition: createDefinition() }),
    );
    const err = await as((tx) =>
      startStrategy(tx, userId, s.id, {
        rowVersion: s.rowVersion,
        confirmed: true,
        accountId: a.id,
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StrategyError);
    expect((err as StrategyError).details).toMatchObject({ reason: 'account_held' });
    expect((err as StrategyError).message).toContain('Books over the account');

    // Send: an entry is refused, an exit goes, an entry its risk check judged (covered call) goes.
    const refusal = await as((tx) => entryHoldRefusal(tx, a.id, [waiting]));
    expect(refusal).toContain('Books over the account');
    expect(refusal!.startsWith(HELD_AT_SEND)).toBe(true);
    const exit = await stage(a, 'exit');
    expect(await as((tx) => entryHoldRefusal(tx, a.id, [exit]))).toBeNull();
    const covered = await stage(a, 'entry', {
      ...okRisk,
      checks: [...okRisk.checks, { code: 'account_hold', passed: true }],
    });
    expect(await as((tx) => entryHoldRefusal(tx, a.id, [covered]))).toBeNull();

    // Check 5: held refusals never count toward the 3-rejects pause.
    const held = [waiting, await stage(a, 'entry'), await stage(a, 'entry')];
    for (const id of held) await as((tx) => markOrderFailed(tx, id, refusal!));
    const states = await as((tx) => recentOrderStates(tx, a.runtimeId, new Date(0), 3));
    expect(states.filter((x) => x === 'failed')).toHaveLength(0);

    // Check 4: a resolve while the hard set still holds is refused and recorded.
    const refused = await as((tx) =>
      resolveIncidentByUser(tx, { userId, incidentId: hard!.id, note: 'trying', now: later(1) }),
    );
    expect(refused.kind).toBe('refused');
    expect(refused.kind === 'refused' && refused.message).toContain(
      'Still 85% invested and 160% books',
    );
    expect((await ruleIncidents(a))[0]!.resolvedAt).toBeNull();
    const after = await events(hard!.id);
    expect(after.map((e) => e.kind)).toEqual(['opened', 'resolve_refused']);
    expect(after[1]!.readings).toMatchObject({ invested_pct: '85.00', books_pct: '160.00' });

    // Below the hard line: the same resolve succeeds and the hold lifts.
    await figures(a, '60000', later(2));
    const ok = await as((tx) =>
      resolveIncidentByUser(tx, { userId, incidentId: hard!.id, now: later(2) }),
    );
    expect(ok).toEqual({ kind: 'resolved' });
    expect(await as((tx) => accountEntryHold(tx, a.id))).toBeNull();
    expect((await events(hard!.id)).map((e) => e.kind)).toEqual([
      'opened',
      'resolve_refused',
      'resolved',
    ]);
  });

  it('a Hard error stays when readings fall to Notification only (auto-close off)', async () => {
    const a = await account('210000');
    await figures(a, '85000');
    await judge(a);
    await figures(a, '55000', later(1));
    await judge(a, later(1));
    const rows = await ruleIncidents(a);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ band: 'hard', resolvedAt: null, holdsEntries: true });
  });
});

describe('unknown readings (check 8)', () => {
  it('stale broker figures record a skip and change no band', async () => {
    const a = await account('210000');
    await figures(a, '85000', new Date(now.getTime() - 31 * 60_000));
    await judge(a);
    expect(await ruleIncidents(a)).toHaveLength(0);
    const [state] = await t.owner.db
      .select()
      .from(alertRuleStates)
      .where(eq(alertRuleStates.subjectId, a.id));
    expect(state!.skippedAt).not.toBeNull();
    expect(state!.skipReason).toContain('minutes old');
  });

  it('the built-in Paper account never fires an account rule', async () => {
    const [demo] = await t.owner.db
      .select()
      .from(tradingAccounts)
      .where(
        and(eq(tradingAccounts.userId, userId), eq(tradingAccounts.nickname, 'Paper account')),
      );
    if (!demo) return;
    await as((tx) => evaluateAccountAlerts(tx, { userId, accountId: demo.id, now }));
    const rows = await t.owner.db
      .select()
      .from(executionIncidents)
      .where(
        and(eq(executionIncidents.accountId, demo.id), eq(executionIncidents.kind, 'rule_alert')),
      );
    expect(rows).toHaveLength(0);
  });
});
