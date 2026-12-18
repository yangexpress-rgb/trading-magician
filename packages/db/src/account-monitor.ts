import {
  accountGain,
  coverage,
  exposureLevel,
  exposureMultiple,
  nyDate,
  optionReserve,
  oversubscription,
  parseOccSymbol,
  type BrokerOpenOrder,
  type BuyingPowerRefusal,
  type ComboLeg,
  type ExposureLevel,
  type QueuedOpening,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { listAccountAdjustments, type AccountAdjustment } from './account-adjustments';
import { accountHoldings, type AccountHoldings } from './account-holdings';
import { accountSubject, evaluateAccountRules } from './alert-rules';
import { activeHalt, stagedOrders, type StagedOrder } from './account-risk';
import { listBrokerFees } from './broker-fees';
import type { Database, Transaction } from './client';
import { openIncident, resolveAccountIncidents, type IncidentKind } from './incidents';
import { latestMarks, positionPrice } from './latest-marks';
import { runHoldings, type RunHolding, type RunHoldings } from './run-positions';
import {
  accountValuations,
  bookValuations,
  brokerConnections,
  brokerOrders,
  executionIncidents,
  instruments,
  orderIntents,
  scheduledActions,
  strategies,
  strategyRuntimes,
  tradingAccounts,
} from './schema';
import { strategyLabelOf } from './strategy-label';

/**
 * Account monitoring (brief v0.2; N467–N469, ADR 0139): the account-level
 * picture the runs' own books cannot give. Each broker account's latest
 * figures with their age, the orders staged on it against the broker's
 * buying power, the runs' books against its real equity, what options set
 * aside, and account-level alerts as incidents. Read-only: nothing here
 * stops a run, cancels an order or holds one back.
 */

const ZERO = new Decimal(0);
const money = (d: Decimal) => d.toDecimalPlaces(2).toFixed(2);
const dec = (v: string | null | undefined) =>
  v === null || v === undefined ? undefined : new Decimal(v);

// ---------------------------------------------------------------------------
// The broker-figures poll (N467)
// ---------------------------------------------------------------------------

/** Accounts whose broker is due to be asked again, leased to this worker. */
export async function claimBrokerFigures(
  db: Database,
  options: { leaseSeconds: number; everySeconds: number; limit: number },
): Promise<{ accountId: string; userId: string }[]> {
  const rows = await db.execute<{ claimed_id: string; claimed_user: string }>(
    sql`select * from claim_broker_figures(${options.leaseSeconds}, ${options.everySeconds}, ${options.limit})`,
  );
  return rows.map((r) => ({ accountId: r.claimed_id, userId: r.claimed_user }));
}

/** Ends a claim: the account is due again after the interval. */
export async function releaseBrokerPoll(
  tx: Transaction,
  accountId: string,
  at: Date,
): Promise<void> {
  await tx
    .update(tradingAccounts)
    .set({ brokerPolledAt: at, brokerPollLeaseExpiresAt: null })
    .where(eq(tradingAccounts.id, accountId));
}

/** How fresh the broker figures are, to skip asking again during the session. */
export async function brokerFiguresAt(tx: Transaction, accountId: string): Promise<Date | null> {
  const [row] = await tx
    .select({ at: tradingAccounts.brokerFiguresAt })
    .from(tradingAccounts)
    .where(eq(tradingAccounts.id, accountId));
  return row?.at ?? null;
}

/** One order open at the broker that the app did not place. */
export interface UntrackedOrder {
  symbol: string;
  side: 'buy' | 'sell';
  quantity: string;
  limitPrice: string | null;
  submittedAt: string;
  /** About what it holds of buying power; null when the app cannot tell (a market order). */
  held: string | null;
}

export interface UntrackedOrders {
  count: number;
  /** About what they hold together, from those whose amount the app can tell. */
  held: string;
  /** How many the app could not put an amount on. */
  unpriced: number;
  /** The first few, oldest first. */
  orders: UntrackedOrder[];
}

/**
 * §4, §8 (N467): keeps which of the broker's open orders the app did not
 * place, and about what they hold: a buy its limit × quantity, a put sold to
 * open its strike × 100 (the one coverage rule, N470). They hold buying power
 * that no app total sees, as the stale order behind the 2026-11-27 refusal did.
 */
export async function recordBrokerOrders(
  tx: Transaction,
  accountId: string,
  open: readonly BrokerOpenOrder[],
  at: Date,
): Promise<UntrackedOrders> {
  const known = new Set<string>();
  if (open.length > 0) {
    const ids = open.map((o) => o.brokerOrderId);
    const keys = open.map((o) => o.clientOrderId);
    const rows = await tx
      .select({
        brokerOrderId: brokerOrders.brokerOrderId,
        key: orderIntents.idempotencyKey,
        group: orderIntents.orderGroupId,
      })
      .from(orderIntents)
      .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
      .where(
        and(
          eq(orderIntents.accountId, accountId),
          or(
            inArray(brokerOrders.brokerOrderId, ids),
            inArray(orderIntents.idempotencyKey, keys),
            inArray(orderIntents.orderGroupId, keys),
          ),
        ),
      );
    for (const r of rows) {
      if (r.brokerOrderId) known.add(r.brokerOrderId);
      known.add(r.key);
      if (r.group) known.add(r.group);
    }
  }
  const untracked = open
    .filter((o) => !known.has(o.brokerOrderId) && !known.has(o.clientOrderId))
    .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  let held = ZERO;
  let unpriced = 0;
  const orders: UntrackedOrder[] = untracked.map((o) => {
    const h = heldBy(o);
    if (h === undefined) unpriced += 1;
    else held = held.plus(h);
    return {
      symbol: o.symbol,
      side: o.side,
      quantity: o.quantityLeft,
      limitPrice: o.limitPrice ?? null,
      submittedAt: o.submittedAt,
      held: h === undefined ? null : money(h),
    };
  });
  const summary: UntrackedOrders = {
    count: untracked.length,
    held: money(held),
    unpriced,
    orders: orders.slice(0, 5),
  };
  await tx
    .update(tradingAccounts)
    .set({ brokerUntrackedOrders: summary, brokerOrdersAt: at })
    .where(eq(tradingAccounts.id, accountId));
  return summary;
}

/** About what one open broker order holds of buying power; undefined when unknown. */
function heldBy(o: BrokerOpenOrder): Decimal | undefined {
  const qty = new Decimal(o.quantityLeft);
  const price = o.limitPrice ?? o.stopPrice;
  if (o.assetClass === 'option') {
    const contract = parseOccSymbol(o.symbol);
    if (!contract) return undefined;
    if (o.side === 'buy') return price ? qty.times(price).times(100) : undefined;
    if (o.positionIntent && o.positionIntent !== 'sell_to_open') return ZERO;
    if (contract.right === 'call') return undefined;
    return optionReserve([{ right: 'put', strike: contract.strike, quantity: -1 }], { sets: qty });
  }
  if (o.side === 'sell') return ZERO;
  return price ? qty.times(price) : undefined;
}

// ---------------------------------------------------------------------------
// The Accounts cards (N468)
// ---------------------------------------------------------------------------

export interface AccountBrokerFigures {
  cash: string | null;
  equity: string | null;
  buyingPower: string | null;
  optionsBuyingPower: string | null;
  regtBuyingPower: string | null;
  longMarketValue: string | null;
  shortMarketValue: string | null;
  initialMargin: string | null;
  maintenanceMargin: string | null;
  lastEquity: string | null;
  /** When the broker reported them; null before it first did. */
  asOf: string | null;
}

export interface StagedGroup {
  strategyId: string;
  /** The strategy as people see it, number first. */
  label: string;
  orders: number;
  total: string;
}

export interface StagedSet {
  orders: number;
  total: string;
  /** Largest first. */
  byStrategy: StagedGroup[];
}

export interface AccountRunBook {
  runtimeId: string;
  strategyId: string;
  label: string;
  status: 'running' | 'paused' | 'awaiting_confirmation';
  startingCapital: string;
  cash: string;
  /** Cash plus its holdings: marked ones at their mark, the rest at cost, as the valuation counts them. */
  equity: string;
  /** Its equity as a % of the account's real equity; null without the broker's equity. */
  pctOfAccount: string | null;
}

export interface Reservation {
  strategyId: string;
  label: string;
  /** Held now, or for orders staged (Ready or Working). */
  kind: 'open' | 'staged';
  words: string;
  /** Set aside by the app's rule; null when the legs can lose without limit. */
  reserve: string | null;
}

export interface AccountAlert {
  id: string;
  kind: string;
  summary: string;
  openedAt: string;
  /** A rule alert's band and rule name (N605). */
  band: 'notification' | 'hard' | null;
  details: Record<string, unknown>;
}

export interface AccountMonitorCard {
  accountId: string;
  nickname: string;
  maskedExternalId: string;
  mode: 'paper' | 'live';
  halt: {
    kind: 'kill_switch' | 'daily_loss' | 'drawdown';
    since: string;
    reason: string | null;
  } | null;
  /** The account's own max exposure (ADR 0107), when set. */
  maxExposure: string | null;
  broker: AccountBrokerFigures;
  /** What the account holds (N514): cash against invested, and each position. */
  holdings: AccountHoldings;
  exposure: { multiple: string | null; level: ExposureLevel };
  staged: {
    readyOpening: StagedSet;
    workingOpening: StagedSet;
    closing: StagedSet;
    /** Multi-leg legs held as scheduled actions, not yet orders. */
    scheduled: number;
    /** Orders at the broker the app did not place; null before the broker was first asked. */
    untracked: (UntrackedOrders & { asOf: string }) | null;
  };
  coverage: {
    verdict: 'covered' | 'short' | 'unknown';
    headroom: string | null;
    optionsHeadroom: string | null;
    shortBy: string;
    /** The app's reserve for Ready opening options orders, subtracted from options buying power. */
    readyOptionsReserve: string;
    tail: { strategyId: string; label: string }[];
  };
  books: {
    runs: AccountRunBook[];
    total: string;
    /** Books as a share of the account's real equity (1.39 is 139%); null without it. */
    ratio: string | null;
  };
  reservations: { items: Reservation[]; total: string; cashAfter: string | null };
  reconciliation: {
    sessionDate: string;
    appEquity: string | null;
    brokerEquity: string | null;
    difference: string | null;
    positionsDiffer: number;
    explainedByOptions: string | null;
    flagged: boolean;
    asOf: string;
    /** Provisional from the 4:00 pm read until the broker's official close (ADR 0149). */
    closeStatus: 'provisional' | 'final';
    closeSource: string | null;
    /** The app's account-level cash and the broker's at that close (N540). */
    appCash: string | null;
    brokerCash: string | null;
  } | null;
  /** The broker's fees recorded on the account (N541). */
  fees: Awaited<ReturnType<typeof listBrokerFees>>;
  /** The app's own cash at its latest valuation, beside the broker's (N540). */
  appCash: { value: string; asOf: string } | null;
  /** Recorded corrections to the starting figure (N542). */
  adjustments: AccountAdjustment[];
  /** The account's own gain (N689). */
  gain: AccountGain;
  alerts: AccountAlert[];
}

export interface BuiltInPaperLine {
  accountId: string;
  nickname: string;
  runs: number;
  books: string;
  staged: string;
}

export interface AccountMonitor {
  cards: AccountMonitorCard[];
  /** The built-in Paper account, one line when it has active runs (O4). */
  builtIn: BuiltInPaperLine[];
}

const ACCOUNT_ALERT_KINDS: IncidentKind[] = [
  'account_shortfall',
  'account_buying_power',
  'account_oversubscribed',
  'account_drift',
  'account_daily_loss',
  'account_drawdown',
  'account_feed',
  // Configured rules on the account (N605, ADR 0159).
  'rule_alert',
];

/** Every account the filter names, for the Accounts section (N468). */
export async function accountMonitor(
  tx: Transaction,
  filter: { mode?: 'paper' | 'live' | undefined; accountId?: string | undefined; now?: Date },
): Promise<AccountMonitor> {
  const rows = await tx
    .select({
      id: tradingAccounts.id,
      provider: brokerConnections.provider,
    })
    .from(tradingAccounts)
    .innerJoin(brokerConnections, eq(brokerConnections.id, tradingAccounts.brokerConnectionId))
    .where(
      and(
        eq(tradingAccounts.isActive, true),
        filter.mode ? eq(tradingAccounts.mode, filter.mode) : sql`true`,
        filter.accountId ? eq(tradingAccounts.id, filter.accountId) : sql`true`,
      ),
    )
    .orderBy(tradingAccounts.nickname);
  const cards: AccountMonitorCard[] = [];
  const builtIn: BuiltInPaperLine[] = [];
  for (const r of rows) {
    const card = await accountCard(tx, r.id, filter.now ?? new Date());
    if (!card) continue;
    if (r.provider === 'demo') {
      if (card.books.runs.length > 0)
        builtIn.push({
          accountId: card.accountId,
          nickname: card.nickname,
          runs: card.books.runs.length,
          books: card.books.total,
          staged: money(
            new Decimal(card.staged.readyOpening.total).plus(card.staged.workingOpening.total),
          ),
        });
      continue;
    }
    cards.push(card);
  }
  return { cards, builtIn };
}

/**
 * The account's own gain (N689): the broker's equity now against the starting
 * figure (ADR 0020) plus the corrections in force today (N542), and against
 * the broker's equity at the last close.
 */
function gainOf(
  a: {
    brokerEquity: string | null;
    startingEquity: string | null;
    brokerLastEquity: string | null;
  },
  adjustments: readonly AccountAdjustment[],
  since: string | null,
  now: Date,
): AccountGain {
  const today = nyDate(now);
  const corrections = adjustments
    .filter((x) => x.effectiveDate <= today)
    .reduce((t, x) => t.plus(x.amount), ZERO);
  const starting = dec(a.startingEquity)?.plus(corrections);
  const lastEquity = dec(a.brokerLastEquity);
  const g = accountGain({ equity: dec(a.brokerEquity), starting, lastEquity });
  const pct = (v: Decimal | undefined) => (v ? v.toDecimalPlaces(2).toFixed(2) : null);
  return {
    total:
      g.total && starting
        ? { amount: money(g.total.amount), pct: pct(g.total.pct), base: money(starting), since }
        : null,
    today:
      g.today && lastEquity
        ? { amount: money(g.today.amount), pct: pct(g.today.pct), base: money(lastEquity) }
        : null,
  };
}

/** The account's gain (N689); percents as "1.23" for 1.23%. */
export interface AccountGain {
  total: { amount: string; pct: string | null; base: string; since: string | null } | null;
  today: { amount: string; pct: string | null; base: string } | null;
}

/** One account's card (N468). */
export async function accountCard(
  tx: Transaction,
  accountId: string,
  now: Date,
): Promise<AccountMonitorCard | undefined> {
  const [a] = await tx.select().from(tradingAccounts).where(eq(tradingAccounts.id, accountId));
  if (!a) return undefined;
  const halt = activeHalt(a, now);
  const broker: AccountBrokerFigures = {
    cash: a.brokerCash,
    equity: a.brokerEquity,
    buyingPower: a.brokerBuyingPower,
    optionsBuyingPower: a.brokerOptionsBuyingPower,
    regtBuyingPower: a.brokerRegtBuyingPower,
    longMarketValue: a.brokerLongMarketValue,
    shortMarketValue: a.brokerShortMarketValue,
    initialMargin: a.brokerInitialMargin,
    maintenanceMargin: a.brokerMaintenanceMargin,
    lastEquity: a.brokerLastEquity,
    asOf: a.brokerFiguresAt ? a.brokerFiguresAt.toISOString() : null,
  };
  const equity = dec(a.brokerEquity);
  const multiple = exposureMultiple({
    longMarketValue: dec(a.brokerLongMarketValue),
    shortMarketValue: dec(a.brokerShortMarketValue),
    equity,
  });

  // The runs on the account: active ones carry books; any may still hold something.
  const runs = await tx
    .select({
      id: strategyRuntimes.id,
      strategyId: strategyRuntimes.strategyId,
      status: strategyRuntimes.status,
      startingCapital: strategyRuntimes.startingCapital,
      confirmedAt: sql<string | null>`${strategyRuntimes.state} -> 'machine' ->> 'confirmedAt'`,
      machine: sql<boolean>`(${strategyRuntimes.state} -> 'machine') is not null`,
      name: strategies.name,
      labNumber: strategies.labNumber,
    })
    .from(strategyRuntimes)
    .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .where(eq(strategyRuntimes.accountId, accountId));
  const labels = new Map(runs.map((r) => [r.strategyId, strategyLabelOf(r)]));
  const staged = await stagedOrders(tx, accountId);
  for (const id of new Set(staged.map((o) => o.strategyId)))
    if (!labels.has(id)) labels.set(id, await strategyLabel(tx, id));
  const label = (id: string) => labels.get(id) ?? 'A strategy';

  const opening = staged.filter((o) => o.phase === 'entry');
  const set = (orders: StagedOrder[]): StagedSet => {
    const by = new Map<string, { orders: number; total: Decimal }>();
    for (const o of orders) {
      const g = by.get(o.strategyId) ?? { orders: 0, total: ZERO };
      g.orders += 1;
      g.total = g.total.plus(o.value);
      by.set(o.strategyId, g);
    }
    return {
      orders: orders.length,
      total: money(orders.reduce((s, o) => s.plus(o.value), ZERO)),
      byStrategy: [...by]
        .map(([strategyId, g]) => ({
          strategyId,
          label: label(strategyId),
          orders: g.orders,
          total: money(g.total),
        }))
        .sort((x, y) => new Decimal(y.total).cmp(x.total)),
    };
  };

  // Coverage (§4): only Ready openings are subtracted. Options count the app's reserve (§6).
  const readyOpening = opening.filter((o) => o.stage === 'ready');
  const queue: QueuedOpening[] = [];
  let readyOptionsReserve = ZERO;
  for (const group of optionGroups(readyOpening)) {
    if (!group.options) {
      const value = group.orders.reduce((sum, o) => sum.plus(o.value), ZERO);
      queue.push({ strategyId: group.strategyId, value, options: false });
      continue;
    }
    const reserve =
      stagedReserve(group.orders) ?? group.orders.reduce((s, o) => s.plus(o.value), ZERO);
    readyOptionsReserve = readyOptionsReserve.plus(reserve);
    queue.push({ strategyId: group.strategyId, value: reserve, options: true });
  }
  const covered = coverage({
    buyingPower: dec(a.brokerBuyingPower),
    optionsBuyingPower: dec(a.brokerOptionsBuyingPower),
    ready: queue,
  });

  const [scheduled] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(scheduledActions)
    .innerJoin(strategyRuntimes, eq(strategyRuntimes.id, scheduledActions.runtimeId))
    .where(
      and(
        eq(strategyRuntimes.accountId, accountId),
        eq(scheduledActions.kind, 'submit_leg'),
        eq(scheduledActions.status, 'pending'),
      ),
    );

  // Books (§5): active runs only, at current book equity.
  const active = runs.filter((r) => r.status !== 'stopped');
  const holdings = await runHoldings(
    tx,
    runs.map((r) => r.id),
  );
  const equities = await runBookEquities(tx, runs, holdings);
  const books: AccountRunBook[] = active.map((r) => {
    const { cash, equity: bookEquity } = equities.get(r.id) ?? {
      cash: new Decimal(r.startingCapital),
      equity: new Decimal(r.startingCapital),
    };
    return {
      runtimeId: r.id,
      strategyId: r.strategyId,
      label: label(r.strategyId),
      status:
        r.status === 'paused'
          ? 'paused'
          : r.machine && !r.confirmedAt
            ? 'awaiting_confirmation'
            : 'running',
      startingCapital: money(new Decimal(r.startingCapital)),
      cash: money(cash),
      equity: money(bookEquity),
      pctOfAccount:
        equity && equity.gt(0)
          ? bookEquity.div(equity).times(100).toDecimalPlaces(2).toFixed(2)
          : null,
    };
  });
  const booksTotal = books.reduce((s, b) => s.plus(b.equity), ZERO);
  const ratio = oversubscription(
    books.map((b) => new Decimal(b.equity)),
    equity,
  );

  // Reservations (§6): open options per run, then staged opening options (Ready or Working).
  const items: Reservation[] = [];
  for (const r of runs) {
    const h = holdings.get(r.id)?.holdings ?? [];
    for (const g of openOptionGroups(h)) {
      items.push({
        strategyId: r.strategyId,
        label: label(r.strategyId),
        kind: 'open',
        words: g.words,
        reserve: g.reserve === undefined ? null : money(g.reserve),
      });
    }
  }
  for (const group of optionGroups(opening)) {
    if (!group.options) continue;
    const reserve = stagedReserve(group.orders);
    items.push({
      strategyId: group.strategyId,
      label: label(group.strategyId),
      kind: 'staged',
      words: await stagedWords(tx, group.orders),
      reserve: reserve === undefined ? null : money(reserve),
    });
  }
  const reservedTotal = items.reduce((s, i) => s.plus(i.reserve ?? 0), ZERO);
  const cash = dec(a.brokerCash);

  const [rec] = await tx
    .select()
    .from(accountValuations)
    .where(
      and(
        eq(accountValuations.accountId, accountId),
        // The latest close, provisional until the broker's official close (ADR 0149).
        isNotNull(accountValuations.closeStatus),
      ),
    )
    .orderBy(desc(accountValuations.sessionDate))
    .limit(1);
  const fees = await listBrokerFees(tx, accountId);
  const [cashNow] = await tx
    .select({ appCash: accountValuations.appCash, asOf: accountValuations.asOf })
    .from(accountValuations)
    .where(and(eq(accountValuations.accountId, accountId), isNotNull(accountValuations.appCash)))
    .orderBy(desc(accountValuations.asOf))
    .limit(1);
  const adjustments = await listAccountAdjustments(tx, accountId);
  const [first] = await tx
    .select({ sessionDate: accountValuations.sessionDate })
    .from(accountValuations)
    .where(eq(accountValuations.accountId, accountId))
    .orderBy(accountValuations.sessionDate)
    .limit(1);
  const gain = gainOf(a, adjustments, first?.sessionDate ?? null, now);

  const alerts = await tx
    .select({
      id: executionIncidents.id,
      kind: executionIncidents.kind,
      summary: executionIncidents.summary,
      openedAt: executionIncidents.openedAt,
      band: executionIncidents.band,
      details: executionIncidents.details,
    })
    .from(executionIncidents)
    .where(
      and(
        eq(executionIncidents.accountId, accountId),
        isNull(executionIncidents.resolvedAt),
        inArray(executionIncidents.kind, ACCOUNT_ALERT_KINDS),
      ),
    )
    .orderBy(desc(executionIncidents.openedAt));

  const untracked = a.brokerUntrackedOrders as UntrackedOrders | null;
  return {
    accountId: a.id,
    nickname: a.nickname,
    maskedExternalId: a.maskedExternalId,
    mode: a.mode,
    halt: halt ? { kind: halt.kind, since: halt.at.toISOString(), reason: halt.reason } : null,
    maxExposure: a.maxExposure,
    broker,
    holdings: await accountHoldings(tx, a),
    exposure: {
      multiple: multiple ? multiple.toDecimalPlaces(2).toFixed(2) : null,
      level: exposureLevel(multiple),
    },
    staged: {
      readyOpening: set(readyOpening),
      workingOpening: set(opening.filter((o) => o.stage === 'working')),
      closing: set(staged.filter((o) => o.phase !== 'entry')),
      scheduled: scheduled?.n ?? 0,
      untracked:
        untracked && a.brokerOrdersAt
          ? { ...untracked, asOf: a.brokerOrdersAt.toISOString() }
          : null,
    },
    coverage: {
      verdict: covered.verdict,
      headroom: covered.headroom ? money(covered.headroom) : null,
      optionsHeadroom: covered.optionsHeadroom ? money(covered.optionsHeadroom) : null,
      shortBy: money(covered.shortBy),
      readyOptionsReserve: money(readyOptionsReserve),
      tail: covered.tail.map((strategyId) => ({ strategyId, label: label(strategyId) })),
    },
    books: {
      runs: books,
      total: money(booksTotal),
      ratio: ratio ? ratio.toDecimalPlaces(4).toFixed(4) : null,
    },
    reservations: {
      items,
      total: money(reservedTotal),
      cashAfter: cash ? money(cash.minus(reservedTotal)) : null,
    },
    reconciliation: rec
      ? {
          sessionDate: rec.sessionDate,
          appEquity: rec.appEquity,
          brokerEquity: rec.brokerEquity,
          difference: rec.difference,
          positionsDiffer: Array.isArray(rec.positionDifferences)
            ? rec.positionDifferences.length
            : 0,
          explainedByOptions: rec.explainedByOptions,
          flagged: rec.flagged,
          asOf: rec.asOf.toISOString(),
          closeStatus: rec.final ? 'final' : 'provisional',
          closeSource: rec.closeSource,
          appCash: rec.appCash === null ? null : money(new Decimal(rec.appCash)),
          brokerCash: rec.brokerCash === null ? null : money(new Decimal(rec.brokerCash)),
        }
      : null,
    fees,
    appCash: cashNow?.appCash
      ? { value: money(new Decimal(cashNow.appCash)), asOf: cashNow.asOf.toISOString() }
      : null,
    adjustments,
    gain,
    alerts: alerts.map((x) => ({
      id: x.id,
      kind: x.kind,
      summary: x.summary,
      openedAt: x.openedAt.toISOString(),
      band: x.band as AccountAlert['band'],
      details: (x.details ?? {}) as Record<string, unknown>,
    })),
  };
}

async function strategyLabel(tx: Transaction, strategyId: string): Promise<string> {
  const [s] = await tx
    .select({ name: strategies.name, labNumber: strategies.labNumber })
    .from(strategies)
    .where(eq(strategies.id, strategyId));
  return s ? strategyLabelOf(s) : 'A strategy';
}

/** A run's book now: cash, equity, and how many holdings had no price. */
export interface RunBookEquity {
  cash: Decimal;
  equity: Decimal;
  /**
   * Holdings with no price (N738): counted at cost in `equity`, so the run's
   * Gain % is unknown rather than 0% while any are held.
   */
  unpriced: number;
}

/**
 * Each run's book: its cash, and its equity (cash plus its holdings at the
 * price Execution › Positions shows, N738). One price per holding, the same
 * read as Positions (`latestMarks` + `positionPrice`, N650): the valuation's
 * mark while current, else the broker's own price from its last position
 * report (which prices open options the feed leaves unmarked), else an older
 * mark. A holding with none of these counts at cost and is reported in
 * `unpriced`. Used by the account cards, Execution › Strategies, Performance
 * and, per run, by the phone's Home (mobile cockpit §3).
 */
export async function runBookEquities(
  tx: Transaction,
  runs: readonly { id: string; startingCapital: string }[],
  /** The runs' holdings, when the caller already read them. */
  known?: Map<string, RunHoldings>,
): Promise<Map<string, RunBookEquity>> {
  const ids = runs.map((r) => r.id);
  const [holdings, costs, accounts] = await Promise.all([
    known ?? runHoldings(tx, ids),
    latestBookCosts(tx, ids),
    ids.length === 0
      ? Promise.resolve([])
      : tx
          .select({
            id: strategyRuntimes.id,
            brokerPositions: tradingAccounts.brokerPositions,
            brokerPositionsAt: tradingAccounts.brokerPositionsAt,
          })
          .from(strategyRuntimes)
          .leftJoin(tradingAccounts, eq(tradingAccounts.id, strategyRuntimes.accountId))
          .where(inArray(strategyRuntimes.id, ids)),
  ]);
  const account = new Map(accounts.map((a) => [a.id, a]));
  const marks = await latestMarks(
    tx,
    [...holdings.values()].flatMap((h) => h.holdings.map((x) => x.instrumentId)),
  );
  const out = new Map<string, RunBookEquity>();
  for (const r of runs) {
    const h = holdings.get(r.id);
    const cash = new Decimal(h?.cash ?? r.startingCapital);
    let held = ZERO;
    let unpriced = 0;
    for (const x of h?.holdings ?? []) {
      const price = positionPrice(marks.get(x.instrumentId), account.get(r.id), x.instrumentId);
      if (price) {
        held = held.plus(new Decimal(x.quantity).times(price.price).times(x.multiplier));
        continue;
      }
      unpriced += 1;
      held = held.plus(costs.get(`${r.id}|${x.instrumentId}`) ?? ZERO);
    }
    out.set(r.id, { cash, equity: cash.plus(held), unpriced });
  }
  return out;
}

/** Each run's holdings' cost at the latest stored valuation: the stand-in for an unpriced one. */
async function latestBookCosts(
  tx: Transaction,
  runtimeIds: readonly string[],
): Promise<Map<string, Decimal>> {
  const out = new Map<string, Decimal>();
  if (runtimeIds.length === 0) return out;
  const rows = await tx
    .selectDistinctOn([bookValuations.runtimeId, bookValuations.instrumentId], {
      runtimeId: bookValuations.runtimeId,
      instrumentId: bookValuations.instrumentId,
      costBasis: bookValuations.costBasis,
    })
    .from(bookValuations)
    .where(inArray(bookValuations.runtimeId, [...runtimeIds]))
    .orderBy(
      bookValuations.runtimeId,
      bookValuations.instrumentId,
      desc(bookValuations.sessionDate),
      desc(bookValuations.asOf),
    );
  for (const r of rows) out.set(`${r.runtimeId}|${r.instrumentId}`, new Decimal(r.costBasis));
  return out;
}

interface OrderGroup {
  strategyId: string;
  options: boolean;
  orders: StagedOrder[];
}

/** Staged orders as the broker takes them: a combo's legs together, every other order alone. */
function optionGroups(orders: readonly StagedOrder[]): OrderGroup[] {
  const out: OrderGroup[] = [];
  const combos = new Map<string, OrderGroup>();
  for (const o of orders) {
    if (o.option && o.orderGroupId) {
      const g = combos.get(o.orderGroupId);
      if (g) {
        g.orders.push(o);
        continue;
      }
      const fresh = { strategyId: o.strategyId, options: true, orders: [o] };
      combos.set(o.orderGroupId, fresh);
      out.push(fresh);
      continue;
    }
    out.push({ strategyId: o.strategyId, options: o.option !== null, orders: [o] });
  }
  return out;
}

/** §6: what staged options orders set aside, by the one coverage rule (N470). */
function stagedReserve(orders: readonly StagedOrder[]): Decimal | undefined {
  const legs: ComboLeg[] = [];
  let debit = ZERO;
  for (const o of orders) {
    if (!o.option) continue;
    const sign = o.direction === 'buy' ? 1 : -1;
    const q = o.quantityLeft.toNumber();
    legs.push({ right: o.option.right, strike: o.option.strike, quantity: sign * q });
    debit = debit.plus((o.limitPrice ?? o.referencePrice).times(sign * q));
  }
  if (legs.length === 0) return ZERO;
  const multiplier = orders.find((o) => o.option)?.multiplier ?? '100';
  return optionReserve(legs, { debit, multiplier });
}

async function stagedWords(tx: Transaction, orders: readonly StagedOrder[]): Promise<string> {
  const rows = await tx
    .select({ id: orderIntents.id, symbol: instruments.symbol })
    .from(orderIntents)
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(
      inArray(
        orderIntents.id,
        orders.map((o) => o.intentId),
      ),
    );
  const sym = new Map(rows.map((r) => [r.id, r.symbol]));
  return orders
    .map((o) => {
      const c = o.option;
      const what = c ? `${c.strike} ${c.right}` : (sym.get(o.intentId) ?? 'order');
      const occ = parseOccSymbol(sym.get(o.intentId) ?? '');
      return `${o.direction === 'buy' ? 'Buy' : 'Sell'} ${o.quantityLeft.toString()} ${occ?.root ?? ''} ${what}${c ? `, ${c.expiry}` : ''}`.replace(
        /\s+/g,
        ' ',
      );
    })
    .join(' · ');
}

/** §6: a run's open options per underlying and expiry, with what they set aside. */
function openOptionGroups(
  holdings: readonly RunHolding[],
): { words: string; reserve: Decimal | undefined }[] {
  const by = new Map<string, RunHolding[]>();
  for (const h of holdings) {
    if (!h.option) continue;
    const key = `${h.option.underlying}|${h.option.expiry}`;
    by.set(key, [...(by.get(key) ?? []), h]);
  }
  const out: { words: string; reserve: Decimal | undefined }[] = [];
  for (const [key, list] of by) {
    const underlying = key.split('|')[0];
    const shares = holdings
      .filter((h) => !h.option && h.symbol === underlying)
      .reduce((s, h) => s.plus(h.quantity), ZERO);
    const legs: ComboLeg[] = list.flatMap((h) =>
      h.option
        ? [
            {
              right: h.option.right,
              strike: h.option.strike,
              quantity: new Decimal(h.quantity).toNumber(),
            },
          ]
        : [],
    );
    const reserve = optionReserve(legs, {
      multiplier: list[0]?.multiplier,
      ...(shares.gt(0) ? { sharesPerSet: shares } : {}),
    });
    const words = list
      .map(
        (h) =>
          `${new Decimal(h.quantity).isNegative() ? 'Sold' : 'Holds'} ${new Decimal(h.quantity).abs()} ${h.short}`,
      )
      .join(' · ');
    if (new Decimal(reserve ?? 1).isZero() && list.every((h) => new Decimal(h.quantity).gt(0)))
      continue;
    out.push({ words, reserve });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Alerts (N469)
// ---------------------------------------------------------------------------

/**
 * On each broker-figures refresh: the account's configured rules are judged
 * on its readings (shortfall, exposure, books over the account; N605, N613),
 * and a buying-power refusal stays listed for the day it happened.
 */
export async function evaluateAccountAlerts(
  tx: Transaction,
  input: { userId: string; accountId: string; now: Date },
): Promise<AccountMonitorCard | undefined> {
  const card = await accountCard(tx, input.accountId, input.now);
  if (!card) return undefined;
  // Shortfall (1.2), exposure (1.3) and books over the account (1.1) are
  // configured rules (brief v0.2 §6, §9; N605, N613).
  await evaluateAccountRules(tx, accountSubject(card, input.userId, input.now), input.now);

  // A buying-power refusal (§7.2) stays listed for the day it happened.
  const [refusal] = await tx
    .select({ id: executionIncidents.id, openedAt: executionIncidents.openedAt })
    .from(executionIncidents)
    .where(
      and(
        eq(executionIncidents.accountId, card.accountId),
        eq(executionIncidents.kind, 'account_buying_power'),
        isNull(executionIncidents.resolvedAt),
      ),
    );
  if (refusal && nyDate(refusal.openedAt) !== nyDate(input.now))
    await resolveAccountIncidents(
      tx,
      input.userId,
      'account_buying_power',
      card.accountId,
      'A new day: the refusal stays in the order’s own record.',
    );
  return card;
}

/**
 * Rules evaluate at once, from the latest stored broker figures, after a run
 * starts or stops on the account (brief v0.2 §5; N611), not only after the
 * next poll: Books % changes the moment a run joins or leaves.
 */
export async function evaluateAccountRulesNow(
  tx: Transaction,
  input: { userId: string; accountId: string; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  const card = await accountCard(tx, input.accountId, now);
  if (!card) return;
  await evaluateAccountRules(tx, accountSubject(card, input.userId, now), now);
}

/**
 * §7.2 (N469): an order refused for buying power raises an account-level
 * incident naming the account, the strategy and the broker's required and
 * available figures, beside the order's own notification. One open per
 * account: a second refusal the same day adds no second alert.
 */
export async function noteBuyingPowerRefusal(
  tx: Transaction,
  intentId: string,
  refusal: BuyingPowerRefusal,
): Promise<void> {
  const [o] = await tx
    .select({
      userId: orderIntents.userId,
      accountId: orderIntents.accountId,
      strategyId: orderIntents.strategyId,
      nickname: tradingAccounts.nickname,
      name: strategies.name,
      labNumber: strategies.labNumber,
    })
    .from(orderIntents)
    .innerJoin(tradingAccounts, eq(tradingAccounts.id, orderIntents.accountId))
    .leftJoin(strategies, eq(strategies.id, orderIntents.strategyId))
    .where(eq(orderIntents.id, intentId));
  if (!o) return;
  const strategy = o.name
    ? strategyLabelOf({ name: o.name, labNumber: o.labNumber })
    : 'A strategy';
  const what =
    refusal.kind === 'options'
      ? 'options buying power'
      : refusal.kind === 'day_trading'
        ? 'day-trading buying power'
        : 'buying power';
  const figures =
    refusal.required && refusal.available
      ? ` It needed $${money(refusal.required)}; $${money(refusal.available)} was available.`
      : '';
  await openIncident(tx, {
    userId: o.userId,
    kind: 'account_buying_power',
    accountId: o.accountId,
    summary: `${o.nickname}: the broker refused an order of ${strategy} for want of ${what}.${figures}`,
    details: {
      intentId,
      strategyId: o.strategyId,
      kind: refusal.kind,
      required: refusal.required ? money(refusal.required) : null,
      available: refusal.available ? money(refusal.available) : null,
    },
    link: `/performance/accounts?account=${o.accountId}#account-${o.accountId}`,
  });
}
