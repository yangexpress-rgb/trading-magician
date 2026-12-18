import { checkPreTradeRisk, createDefinition, newCycleState, RULE_READINGS } from '@tm/domain';
import Decimal from 'decimal.js';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluateAccountAlerts, evaluateAccountRulesNow } from '../src/account-monitor';
import { codeRule, evaluateRules } from '../src/alert-rules';
import { accountEntryHold, entryHoldRefusal, HELD_AT_SEND, listRules } from '../src/alert-rules';
import type { Transaction } from '../src/client';
import { incidentLogDetail, listIncidentLog } from '../src/incident-log';
import { resolveIncidentByUser } from '../src/incident-resolve';
import { recordBrokerFigures } from '../src/live-gate';
import { idempotencyKey, markOrderFailed, recordOrderIntent } from '../src/orders';
import { provisionWorkspace } from '../src/provision';
import { recentOrderStates } from '../src/runtime';
import { RuleEditError, ruleSettings, updateRule, type RuleEdit } from '../src/rule-settings';
import {
  alertRuleStates,
  auditEvents,
  brokerConnections,
  executionIncidents,
  incidentEvents,
  instruments,
  notifications,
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
    // The seed rule and, since step 5, the group 1 conversions; the system rule is the admin's only.
    // Since group 2, the safety pauses judged in code are rules too.
    expect(rules.map((r) => r.key).sort()).toEqual([
      'account_daily_loss',
      'account_drawdown',
      'account_feeds_stopped',
      'books_over_account',
      'broker_silent',
      'broker_throttled',
      'connection_down',
      'drift_at_close',
      'exposure_over_2x',
      'options_sit_out_iv',
      'options_sit_out_spread',
      'orders_over_buying_power',
      'prices_lost',
      'prices_stale',
      'rebalance_stuck',
      'rebalance_unfinished',
    ]);
    expect(rules.find((r) => r.key === 'books_over_account')).toMatchObject({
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
      'Still 85.00% invested and 160.00% books',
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

describe('the incident log (step 3: §7, check 6; N610, N611)', () => {
  it('lists open incidents first with status, band, scope and readings; detail has the whole history', async () => {
    const a = await account('160000');
    await figures(a, '85000');
    await judge(a);
    const [hard] = await ruleIncidents(a);
    await as((tx) =>
      resolveIncidentByUser(tx, { userId, incidentId: hard!.id, note: 'too soon', now: later(1) }),
    );
    // An older built-in incident, closed before the history existed, and one the upgrade closed.
    const [legacy] = await t.owner.db
      .insert(executionIncidents)
      .values({
        userId,
        kind: 'repeated_rejects',
        runtimeId: a.runtimeId,
        summary: 'Paused after three rejected orders',
        openedAt: new Date('2026-11-20T15:00:00Z'),
        resolvedAt: new Date('2026-11-20T16:00:00Z'),
        resolvedBy: 'user',
        resolution: 'Checked the broker',
      })
      .returning();

    const log = await as((tx) => listIncidentLog(tx));
    const firstClosed = log.rows.findIndex((r) => r.resolvedAt !== null);
    const lastOpen = log.rows.map((r) => r.resolvedAt === null).lastIndexOf(true);
    expect(lastOpen).toBeLessThan(firstClosed === -1 ? Infinity : firstClosed);
    const row = log.rows.find((r) => r.id === hard!.id)!;
    expect(row).toMatchObject({
      title: 'Books over the account',
      band: 'hard',
      status: 'open',
      scope: 'account',
      accountName: expect.stringMatching(/^Account /),
      readings: '85.00% invested and 160.00% books',
      holdsEntries: true,
    });
    const old = log.rows.find((r) => r.id === legacy!.id)!;
    expect(old).toMatchObject({
      title: 'Paused after repeated rejected orders',
      band: null,
      status: 'resolved',
      scope: 'run',
      scopeName: expect.stringMatching(/Rule run/),
      strategyId: a.strategyId,
      // A run's incident names the run's account.
      accountId: a.id,
      accountName: expect.stringMatching(/^Account /),
    });

    const detail = await as((tx) => incidentLogDetail(tx, hard!.id));
    expect(detail!.rule).toMatchObject({
      notify: 'invested is over 50.00% and books are over 200.00%',
      hard: 'invested is over 80.00% and books are over 150.00%',
      autoClose: false,
    });
    expect(detail!.events.map((e) => [e.kind, e.actor, e.readings])).toEqual([
      ['opened', 'system', '85.00% invested and 160.00% books'],
      ['resolve_refused', 'user', '85.00% invested and 160.00% books'],
    ]);
    expect(detail!.events[1]!.note).toContain('Note: too soon');

    // Resolved once below the line: the log shows it resolved, with its history.
    await figures(a, '60000', later(2));
    await as((tx) => resolveIncidentByUser(tx, { userId, incidentId: hard!.id, now: later(2) }));
    const closed = await as((tx) => incidentLogDetail(tx, hard!.id));
    expect(closed!.status).toBe('resolved');
    expect(closed!.events.map((e) => e.kind)).toEqual(['opened', 'resolve_refused', 'resolved']);

    // The older incident's steps come from its own row.
    const oldDetail = await as((tx) => incidentLogDetail(tx, legacy!.id));
    expect(oldDetail!.rule).toBeNull();
    expect(oldDetail!.events.map((e) => [e.kind, e.derived, e.note])).toEqual([
      ['opened', true, 'Paused after three rejected orders'],
      ['resolved', true, 'Checked the broker'],
    ]);
  });

  it('shows a dismissed Notification and an incident closed by the upgrade by their own status', async () => {
    const a = await account('210000');
    await figures(a, '55000');
    await judge(a);
    const [note] = await ruleIncidents(a);
    await as((tx) => resolveIncidentByUser(tx, { userId, incidentId: note!.id, now: later(1) }));
    const [upgraded] = await t.owner.db
      .insert(executionIncidents)
      .values({
        userId,
        kind: 'account_oversubscribed',
        accountId: a.id,
        summary: 'Books 127% of the account',
        openedAt: new Date('2026-12-05T04:12:02Z'),
        resolvedAt: new Date(),
        resolvedBy: 'system',
      })
      .returning();
    // The retired 125% rule's readings, as migration 0152 copied them to both events.
    const oldReadings = { ratio: '1.2662', books: '129422.10', equity: '102216.40' };
    await t.owner.db.insert(incidentEvents).values([
      {
        userId,
        incidentId: upgraded!.id,
        kind: 'opened',
        actor: 'system',
        at: upgraded!.openedAt,
        readings: oldReadings,
      },
      {
        userId,
        incidentId: upgraded!.id,
        kind: 'closed_by_upgrade',
        actor: 'system',
        readings: oldReadings,
      },
    ]);
    const log = await as((tx) => listIncidentLog(tx));
    expect(log.rows.find((r) => r.id === note!.id)!.status).toBe('dismissed');
    // A price incident the system "resolved" when prices came back closed on its own.
    const [stale] = await t.owner.db
      .insert(executionIncidents)
      .values({
        userId,
        kind: 'stale_data',
        runtimeId: a.runtimeId,
        summary: 'Prices are stale',
        resolvedAt: new Date(),
        resolvedBy: 'system',
      })
      .returning();
    await t.owner.db
      .insert(incidentEvents)
      .values({ userId, incidentId: stale!.id, kind: 'resolved', actor: 'system' });
    const relisted = await as((tx) => listIncidentLog(tx));
    expect(relisted.rows.find((r) => r.id === stale!.id)!.status).toBe('auto_closed');
    const up = log.rows.find((r) => r.id === upgraded!.id)!;
    expect(up).toMatchObject({ status: 'closed_by_upgrade', openedAt: '2026-12-05T04:12:02.000Z' });
    const d = await as((tx) => incidentLogDetail(tx, upgraded!.id));
    expect(d!.events.map((e) => [e.kind, e.at])).toEqual([
      ['opened', '2026-12-05T04:12:02.000Z'],
      ['closed_by_upgrade', expect.any(String)],
    ]);
    // Step 4 nit: the stored readings of the retired rule render in words.
    expect(d!.events.map((e) => e.readings)).toEqual([
      '126.62% books ($129,422 of $102,216 equity)',
      '126.62% books ($129,422 of $102,216 equity)',
    ]);
  });

  it('a run starting or stopping re-evaluates the account at once (§5)', async () => {
    const a = await account('160000');
    const at = new Date();
    await figures(a, '85000', at);
    // No poll has judged it yet; the start/stop hook does, from the stored figures.
    expect(await ruleIncidents(a)).toHaveLength(0);
    await as((tx) => evaluateAccountRulesNow(tx, { userId, accountId: a.id, now: at }));
    const rows = await ruleIncidents(a);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ band: 'hard', holdsEntries: true });
  });
});

describe('rule settings and edit (step 4: §3, check 7; N612)', () => {
  it('lists the rule as sentences and the read-only built-ins', async () => {
    const settings = await as((tx) => ruleSettings(tx, userId));
    const seed = settings.rules.find((r) => r.key === 'books_over_account')!;
    expect(seed.notifyText).toBe('invested is over 50.00% and books are over 200.00%');
    expect(seed.hardText).toBe('invested is over 80.00% and books are over 150.00%');
    expect(settings.builtIns.length).toBe(13);
    expect(settings.builtIns.every((b) => b.terms.length > 0)).toBe(true);
    expect(settings.readings.map((r) => r.id)).toEqual([...RULE_READINGS]);
  });

  it('an edit changes the next evaluation, is audited before/after, and leaves open incidents as they were', async () => {
    const seed = (await as((tx) => ruleSettings(tx, userId))).rules.find(
      (r) => r.key === 'books_over_account',
    )!;
    // An open Notification on one account (books 230%, invested 55%).
    const a = await account('230000');
    await figures(a, '55000');
    await judge(a);
    const [open] = await ruleIncidents(a);
    expect(open).toMatchObject({ band: 'notification', resolvedAt: null });
    // A second account under both of today's lines: books 160%, invested 70%.
    const b = await account('160000');
    await figures(b, '70000');
    await judge(b);
    expect(await ruleIncidents(b)).toHaveLength(0);

    const edit: RuleEdit = {
      name: seed.name,
      description: seed.description,
      enabled: true,
      autoClose: seed.autoClose,
      consequence: seed.consequence,
      notify: seed.notify,
      hard: {
        conditions: [
          { reading: 'invested_pct', op: 'gt', value: '60' },
          { reading: 'books_pct', op: 'gt', value: '150' },
        ],
      },
    };
    await as((tx) => updateRule(tx, { userId, ruleId: seed.id, edit, now: later(1) }));

    // Account a's incident keeps its band, summary and open state.
    const [aAfter] = await ruleIncidents(a);
    expect(aAfter).toMatchObject({ id: open!.id, band: 'notification', summary: open!.summary });
    expect(aAfter!.resolvedAt).toBeNull();
    // Account b is judged at once on the new Hard line (70% > 60%): a Hard error opens.
    const [bAfter] = await ruleIncidents(b);
    expect(bAfter).toMatchObject({ band: 'hard', holdsEntries: true });

    const [audit] = await t.owner.db
      .select()
      .from(auditEvents)
      .where(
        and(eq(auditEvents.action, 'alert_rule.updated'), eq(auditEvents.resourceId, seed.id)),
      );
    const ctx = audit!.context as { before: { hard: unknown }; after: { hard: unknown } };
    expect(audit!.userId).toBe(userId);
    expect(audit!.actorType).toBe('user');
    expect(ctx.before.hard).toEqual(seed.hard);
    expect(ctx.after.hard).toEqual(edit.hard);

    const listed = (await as((tx) => ruleSettings(tx, userId))).rules.find(
      (r) => r.id === seed.id,
    )!;
    expect(listed.hardText).toBe('invested is over 60.00% and books are over 150.00%');

    // Put the seed thresholds back for anything after this.
    await as((tx) =>
      updateRule(tx, {
        userId,
        ruleId: seed.id,
        edit: { ...edit, hard: seed.hard },
        now: later(2),
      }),
    );
  });

  it("refuses an unknown rule or another person's rule", async () => {
    const [other] = await t.auth.db
      .insert(users)
      .values({ name: 'other', email: 'alert-rules-other@example.test' })
      .returning({ id: users.id });
    await provisionWorkspace(t.app.db, { userId: other!.id, displayName: 'Other' });
    const theirs = await withTenant(t.app.db, { userId: other!.id }, (tx) =>
      ruleSettings(tx, other!.id),
    );
    const edit: RuleEdit = {
      name: 'x',
      description: '',
      enabled: false,
      autoClose: false,
      consequence: 'hold_entries',
      notify: null,
      hard: { conditions: [{ reading: 'books_pct', op: 'gt', value: '1' }] },
    };
    await expect(
      as((tx) => updateRule(tx, { userId, ruleId: theirs.rules[0]!.id, edit })),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      as((tx) => updateRule(tx, { userId, ruleId: '00000000-0000-4000-8000-000000000000', edit })),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('group 1 conversions (step 5; N613)', () => {
  const subject = (a: Account, readings: Record<string, string>) => ({
    userId,
    scope: 'run' as const,
    subjectId: a.runtimeId,
    runtimeId: a.runtimeId,
    accountId: a.id,
    label: 'Rule run',
    link: '/orders',
    readings,
  });
  const ruleRows = async (key: string) =>
    (await t.owner.db.select().from(executionIncidents)).filter(
      (r) => (r.details as { ruleKey?: string }).ruleKey === key,
    );

  it('exposure above 2× opens a Notification and closes on its own (1.3)', async () => {
    const a = await account('50000');
    await figures(a, '250000');
    await judge(a);
    const [open] = (await ruleIncidents(a)).filter(
      (r) => (r.details as { ruleKey?: string }).ruleKey === 'exposure_over_2x',
    );
    expect(open).toMatchObject({ band: 'notification', holdsEntries: false, resolvedAt: null });
    expect(open!.summary).toContain(
      '250.00% invested, past the notification line (invested is over 200.00%)',
    );
    await figures(a, '150000', later(1));
    await judge(a, later(1));
    const [closed] = (await ruleIncidents(a)).filter((r) => r.id === open!.id);
    expect(closed!.resolvedAt).not.toBeNull();
  });

  it('a run rule opens on its run and account, sends its old notice kind, and auto-closes (1.7)', async () => {
    const a = await account('10000');
    await as((tx) =>
      evaluateRules(
        tx,
        subject(a, { sit_out_spread_days: '2', sit_out_iv_days: '0' }),
        'run_options',
        now,
      ),
    );
    expect(await ruleRows('options_sit_out_spread')).toHaveLength(0);
    await as((tx) =>
      evaluateRules(
        tx,
        subject(a, { sit_out_spread_days: '3', sit_out_iv_days: '0' }),
        'run_options',
        later(1),
      ),
    );
    const [open] = await ruleRows('options_sit_out_spread');
    expect(open).toMatchObject({
      band: 'notification',
      runtimeId: a.runtimeId,
      accountId: a.id,
      subjectId: a.runtimeId,
    });
    expect(open!.summary).toBe(
      'Rule run: 3 days sat out as too wide, past the notification line (days sat out as too wide to trade are at least 3 days). Nothing is held.',
    );
    const [note] = await t.owner.db
      .select()
      .from(notifications)
      .where(eq(notifications.resourceId, open!.id));
    expect(note).toMatchObject({ kind: 'option_sit_outs' });
    // It sold: the count is back to zero and the incident closes itself.
    await as((tx) =>
      evaluateRules(
        tx,
        subject(a, { sit_out_spread_days: '0', sit_out_iv_days: '0' }),
        'run_options',
        later(2),
      ),
    );
    const [closed] = await ruleRows('options_sit_out_spread');
    expect(closed!.resolvedAt).not.toBeNull();
    expect(await ruleRows('options_sit_out_iv')).toHaveLength(0);
  });

  it('one rule keeps one open incident per subject (two platforms down at once)', async () => {
    const down = (id: string) =>
      as((tx) =>
        evaluateRules(
          tx,
          {
            userId,
            scope: 'account',
            subjectId: id,
            label: `Platform ${id.slice(-1)}`,
            link: '/settings/accounts',
            readings: { connection_down: '1' },
          },
          'connection_health',
          now,
        ),
      );
    await down('00000000-0000-4000-8000-0000000000e1');
    await down('00000000-0000-4000-8000-0000000000e2');
    await down('00000000-0000-4000-8000-0000000000e1');
    const rows = (await ruleRows('connection_down')).filter((r) => r.resolvedAt === null);
    expect(rows.map((r) => r.subjectId).sort()).toEqual([
      '00000000-0000-4000-8000-0000000000e1',
      '00000000-0000-4000-8000-0000000000e2',
    ]);
  });

  it('the system rule is seeded for the platform admin only', async () => {
    const keys = (await as((tx) => listRules(tx, userId))).map((r) => r.key);
    expect(keys).not.toContain('storage_over_80');
  });

  it("an edit can't make a rule read another source's readings", async () => {
    const rule = (await as((tx) => listRules(tx, userId))).find(
      (r) => r.key === 'options_sit_out_spread',
    )!;
    const edit: RuleEdit = {
      name: rule.name,
      description: rule.description,
      enabled: true,
      autoClose: true,
      consequence: 'hold_entries',
      notify: {
        conditions: [
          { reading: 'sit_out_spread_days', op: 'gte', value: '3' },
          { reading: 'books_pct', op: 'gt', value: '100' },
        ],
      },
      hard: null,
    };
    await expect(
      as((tx) => updateRule(tx, { userId, ruleId: rule.id, edit })),
    ).rejects.toBeInstanceOf(RuleEditError);
    // Its own source's readings are fine: both sit-out counts.
    await as((tx) =>
      updateRule(tx, {
        userId,
        ruleId: rule.id,
        edit: {
          ...edit,
          notify: {
            conditions: [
              { reading: 'sit_out_spread_days', op: 'gte', value: '5' },
              { reading: 'sit_out_iv_days', op: 'gte', value: '1' },
            ],
          },
        },
      }),
    );
  });
});

describe('group 2 conversions: the safety pauses (step 5; N614)', () => {
  const rule = async (key: string) =>
    (await as((tx) => ruleSettings(tx, userId))).rules.find((r) => r.key === key)!;
  const editOf = (r: Awaited<ReturnType<typeof rule>>): RuleEdit => ({
    name: r.name,
    description: r.description,
    enabled: r.enabled,
    autoClose: r.autoClose,
    consequence: r.consequence,
    notify: r.notify,
    hard: r.hard,
  });

  it('reads the person’s duration, and only the duration and words change on an edit', async () => {
    expect(await as((tx) => codeRule(tx, userId, 'broker_silent'))).toMatchObject({
      durationMs: 60_000,
    });
    const before = await rule('broker_silent');
    expect(before.codeDriven).toMatchObject({ editable: 'duration' });
    expect(before.codeDriven!.resumeTerms).toContain('resume');
    await as((tx) =>
      updateRule(tx, {
        userId,
        ruleId: before.id,
        now: later(1),
        edit: {
          ...editOf(before),
          name: 'Broker quiet',
          enabled: false,
          consequence: 'hold_entries',
          notify: { conditions: [{ reading: 'broker_silent', op: 'gte', value: '1' }] },
          hard: { ...before.hard!, durationSec: 30 },
        },
      }),
    );
    const after = await rule('broker_silent');
    expect(after).toMatchObject({
      name: 'Broker quiet',
      enabled: true,
      consequence: before.consequence,
      notify: before.notify,
      hard: { ...before.hard!, durationSec: 30 },
    });
    expect(await as((tx) => codeRule(tx, userId, 'broker_silent'))).toMatchObject({
      ruleId: before.id,
      durationMs: 30_000,
    });
    // Out of range is refused; the stored duration stays.
    for (const durationSec of [5, 7_200])
      await expect(
        as((tx) =>
          updateRule(tx, {
            userId,
            ruleId: before.id,
            edit: { ...editOf(after), hard: { ...after.hard!, durationSec } },
          }),
        ),
      ).rejects.toBeInstanceOf(RuleEditError);
    // Put it back as it was.
    await as((tx) => updateRule(tx, { userId, ruleId: before.id, edit: { ...editOf(before) } }));
    expect(await as((tx) => codeRule(tx, userId, 'broker_silent'))).toMatchObject({
      durationMs: 60_000,
    });
  });

  it('a rule without an editable threshold keeps its definition (2.6: the account’s own limit)', async () => {
    const before = await rule('account_daily_loss');
    expect(before.codeDriven).toMatchObject({ editable: 'none' });
    await as((tx) =>
      updateRule(tx, {
        userId,
        ruleId: before.id,
        edit: {
          ...editOf(before),
          hard: { conditions: before.hard!.conditions, durationSec: 600 },
        },
      }),
    );
    expect(await rule('account_daily_loss')).toMatchObject({
      hard: before.hard,
      autoClose: false,
      enabled: true,
    });
  });
});
