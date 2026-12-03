import { nextTradingDay, nyDate, type BrokerFeeActivity } from '@tm/domain';
import { and, desc, eq, inArray, max, min, sql } from 'drizzle-orm';
import Decimal from 'decimal.js';
import type { Transaction } from './client';
import {
  accountValuations,
  brokerFees,
  brokerFeeShares,
  fills,
  instruments,
  orderIntents,
  strategies,
  strategyRuntimes,
} from './schema';
import { strategyLabelOf } from './strategy-label';

/**
 * Broker fees (O-013, N541, ADR 0149). Alpaca charges each account an SEC fee
 * ("REG", on what its sells brought in) and a CAT fee (per trade), one of each
 * per trade date, posted the next morning. The app booked every Alpaca fill at
 * a fee of $0, so its cash ran ahead of the broker's by the sum of these.
 *
 * Each fee is recorded once (keyed on the broker's activity id). It is the
 * app's when the app traded on the account that day: it is then shared out
 * over that day's fills, so the runs that traded carry it in their P/L (a REG
 * or TAF fee over the sells, by what each brought in; a CAT or other fee over
 * every fill, one share each), in whole cents that add up to the fee. A fee
 * for a day the app did not trade came from trading outside the app; it is
 * kept for the record and charged to no run, like the trades that caused it.
 */

/** The SQL for a fill's fee including the broker fees charged to it (N541). */
// The outer columns are written out in full: inside a subquery an unqualified
// "id" would resolve to the share's own id.
export const fillFeeWithBrokerFees = sql<string>`("fill"."fee" + coalesce((select sum(s.amount) from broker_fee_share s where s.fill_id = "fill"."id"), 0))`;

interface DayFill {
  id: string;
  runtimeId: string;
  direction: string;
  weight: Decimal;
}

/** The app's fills on an account on one New York trade date. */
async function fillsOn(tx: Transaction, accountId: string, tradeDate: string): Promise<DayFill[]> {
  const rows = await tx
    .select({
      id: fills.id,
      runtimeId: orderIntents.runtimeId,
      direction: orderIntents.direction,
      quantity: fills.quantity,
      price: fills.price,
      multiplier: instruments.multiplier,
    })
    .from(fills)
    .innerJoin(orderIntents, eq(orderIntents.id, fills.intentId))
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(
      and(
        eq(orderIntents.accountId, accountId),
        sql`(${fills.filledAt} at time zone 'America/New_York')::date = ${tradeDate}::date`,
      ),
    )
    .orderBy(fills.filledAt, fills.id);
  return rows.map((r) => ({
    id: r.id,
    runtimeId: r.runtimeId,
    direction: r.direction,
    weight: new Decimal(r.quantity).times(r.price).times(r.multiplier),
  }));
}

export interface FeeShare {
  fillId: string;
  runtimeId: string;
  amount: Decimal;
}

/**
 * Shares a fee over the day's fills: REG and TAF over the sells by what each
 * brought in, CAT and anything else over every fill, one share each. Whole
 * cents, largest remainder first, so the shares add up to the fee exactly.
 * Empty when no fill of the day can carry it (it is then outside the app).
 */
export function shareFee(
  kind: BrokerFeeActivity['kind'],
  amount: Decimal,
  day: readonly DayFill[],
): FeeShare[] {
  const bySells = kind === 'reg' || kind === 'taf';
  const eligible = bySells ? day.filter((f) => f.direction === 'sell') : [...day];
  if (eligible.length === 0) return [];
  const weights = eligible.map((f) => (bySells ? f.weight : new Decimal(1)));
  let total = weights.reduce((t, w) => t.plus(w), new Decimal(0));
  const even = total.isZero();
  if (even) total = new Decimal(eligible.length);
  const cents = amount.times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const raw = eligible.map((_, i) =>
    cents.times(even ? 1 : (weights[i] ?? new Decimal(0))).div(total),
  );
  const floors = raw.map((r) => r.floor());
  let left = cents.minus(floors.reduce((t, f) => t.plus(f), new Decimal(0))).toNumber();
  const order = raw
    .map((r, i) => ({ i, rest: r.minus(floors[i] ?? 0) }))
    .sort((a, b) => b.rest.cmp(a.rest) || a.i - b.i);
  for (const o of order) {
    if (left <= 0) break;
    floors[o.i] = (floors[o.i] ?? new Decimal(0)).plus(1);
    left -= 1;
  }
  return eligible
    .map((f, i) => ({
      fillId: f.id,
      runtimeId: f.runtimeId,
      amount: (floors[i] ?? new Decimal(0)).div(100),
    }))
    .filter((s) => !s.amount.isZero());
}

/**
 * Where to read an account's fees from: a few days before the latest one
 * recorded (a late posting is still found; repeats are ignored), otherwise
 * the account's first valued session (the start of its ledger).
 */
export async function feesReadFrom(tx: Transaction, accountId: string): Promise<string | null> {
  const [latest] = await tx
    .select({ date: max(brokerFees.tradeDate) })
    .from(brokerFees)
    .where(eq(brokerFees.accountId, accountId));
  if (latest?.date) {
    const d = new Date(`${latest.date}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 5);
    return d.toISOString().slice(0, 10);
  }
  const [first] = await tx
    .select({ date: min(accountValuations.sessionDate) })
    .from(accountValuations)
    .where(eq(accountValuations.accountId, accountId));
  return first?.date ?? null;
}

/**
 * Records the fees not yet recorded and shares each out over the app's fills
 * of its trade date. A fee booked later than the morning after its trade date
 * is marked as a catch-up. Returns how many were new and what the app was charged.
 */
export async function recordBrokerFees(
  tx: Transaction,
  input: { userId: string; accountId: string; fees: readonly BrokerFeeActivity[]; now: Date },
): Promise<{ recorded: number; charged: Decimal }> {
  const { userId, accountId, now } = input;
  if (input.fees.length === 0) return { recorded: 0, charged: new Decimal(0) };
  const known = new Set(
    (
      await tx
        .select({ externalId: brokerFees.externalId })
        .from(brokerFees)
        .where(
          and(
            eq(brokerFees.accountId, accountId),
            inArray(
              brokerFees.externalId,
              input.fees.map((f) => f.id),
            ),
          ),
        )
    ).map((r) => r.externalId),
  );
  const today = nyDate(now);
  const days = new Map<string, DayFill[]>();
  let recorded = 0;
  let charged = new Decimal(0);
  for (const fee of input.fees) {
    if (known.has(fee.id)) continue;
    known.add(fee.id);
    const amount = new Decimal(fee.amount).abs();
    let day = days.get(fee.date);
    if (!day) {
      day = await fillsOn(tx, accountId, fee.date);
      days.set(fee.date, day);
    }
    const shares = shareFee(fee.kind, amount, day);
    const [row] = await tx
      .insert(brokerFees)
      .values({
        userId,
        accountId,
        externalId: fee.id,
        tradeDate: fee.date,
        kind: fee.kind,
        amount: amount.toString(),
        description: fee.description,
        attributed: shares.length > 0,
        catchUp: today > nextTradingDay(fee.date),
        bookedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: brokerFees.id });
    if (!row) continue;
    recorded += 1;
    if (shares.length > 0) {
      await tx.insert(brokerFeeShares).values(
        shares.map((s) => ({
          userId,
          feeId: row.id,
          fillId: s.fillId,
          runtimeId: s.runtimeId,
          amount: s.amount.toString(),
        })),
      );
      charged = charged.plus(amount);
    }
  }
  return { recorded, charged };
}

/** Whether the app sold on the account on a trade date but no REG fee for it is recorded yet. */
export async function awaitingSellFees(
  tx: Transaction,
  accountId: string,
  tradeDate: string,
): Promise<boolean> {
  const day = await fillsOn(tx, accountId, tradeDate);
  if (!day.some((f) => f.direction === 'sell')) return false;
  const [fee] = await tx
    .select({ id: brokerFees.id })
    .from(brokerFees)
    .where(
      and(
        eq(brokerFees.accountId, accountId),
        eq(brokerFees.tradeDate, tradeDate),
        eq(brokerFees.kind, 'reg'),
      ),
    )
    .limit(1);
  return !fee;
}

export interface FeeCharge {
  runtimeId: string;
  /** The run's strategy: its S number and name. */
  label: string;
  amount: string;
}

export interface BrokerFeeRow {
  id: string;
  tradeDate: string;
  kind: string;
  amount: string;
  description: string;
  attributed: boolean;
  catchUp: boolean;
  bookedAt: string;
  /** How many runs it was shared over. */
  runs: number;
  /** What each run was charged; adds up to the fee when it is attributed. */
  charges: FeeCharge[];
}

export interface BrokerFeeList {
  /** Every recorded fee, newest trade date first: the rows add up to the totals. */
  fees: BrokerFeeRow[];
  /** Charged to the runs that traded. */
  charged: string;
  /** For days the app did not trade: charged to no run. */
  outside: string;
  /** Charged ones recorded late (the O-013 catch-up). */
  caughtUp: string;
  /** charged + outside: every fee the broker took. */
  total: string;
  /** Per run: what it was charged, and how much of that was a catch-up. */
  byRun: (FeeCharge & { caughtUp: string })[];
}

/** An account's recorded broker fees, newest trade date first, with totals (N541). */
export async function listBrokerFees(tx: Transaction, accountId: string): Promise<BrokerFeeList> {
  const rows = await tx
    .select({
      id: brokerFees.id,
      tradeDate: brokerFees.tradeDate,
      kind: brokerFees.kind,
      amount: brokerFees.amount,
      description: brokerFees.description,
      attributed: brokerFees.attributed,
      catchUp: brokerFees.catchUp,
      bookedAt: brokerFees.bookedAt,
    })
    .from(brokerFees)
    .where(eq(brokerFees.accountId, accountId))
    .orderBy(desc(brokerFees.tradeDate), brokerFees.kind);
  const shares =
    rows.length === 0
      ? []
      : await tx
          .select({
            feeId: brokerFeeShares.feeId,
            runtimeId: brokerFeeShares.runtimeId,
            amount: sql<string>`sum(${brokerFeeShares.amount})`,
            name: strategies.name,
            labNumber: strategies.labNumber,
          })
          .from(brokerFeeShares)
          .innerJoin(strategyRuntimes, eq(strategyRuntimes.id, brokerFeeShares.runtimeId))
          .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
          .where(
            inArray(
              brokerFeeShares.feeId,
              rows.map((r) => r.id),
            ),
          )
          .groupBy(
            brokerFeeShares.feeId,
            brokerFeeShares.runtimeId,
            strategies.name,
            strategies.labNumber,
          );
  const charges = new Map<string, FeeCharge[]>();
  for (const s of shares) {
    const list = charges.get(s.feeId) ?? [];
    list.push({
      runtimeId: s.runtimeId,
      label: strategyLabelOf(s),
      amount: new Decimal(s.amount).toFixed(2),
    });
    charges.set(s.feeId, list);
  }
  for (const list of charges.values()) list.sort((a, b) => a.label.localeCompare(b.label));
  const sum = (pick: (r: (typeof rows)[number]) => boolean) =>
    rows.filter(pick).reduce((t, r) => t.plus(r.amount), new Decimal(0));
  const runs = new Map<string, { label: string; amount: Decimal; caughtUp: Decimal }>();
  for (const r of rows)
    for (const c of charges.get(r.id) ?? []) {
      const x = runs.get(c.runtimeId) ?? {
        label: c.label,
        amount: new Decimal(0),
        caughtUp: new Decimal(0),
      };
      x.amount = x.amount.plus(c.amount);
      if (r.catchUp) x.caughtUp = x.caughtUp.plus(c.amount);
      runs.set(c.runtimeId, x);
    }
  const charged = sum((r) => r.attributed);
  const outside = sum((r) => !r.attributed);
  return {
    fees: rows.map((r) => ({
      id: r.id,
      tradeDate: r.tradeDate,
      kind: r.kind,
      amount: new Decimal(r.amount).toFixed(2),
      description: r.description,
      attributed: r.attributed,
      catchUp: r.catchUp,
      bookedAt: r.bookedAt.toISOString(),
      runs: charges.get(r.id)?.length ?? 0,
      charges: charges.get(r.id) ?? [],
    })),
    charged: charged.toFixed(2),
    outside: outside.toFixed(2),
    caughtUp: sum((r) => r.attributed && r.catchUp).toFixed(2),
    total: charged.plus(outside).toFixed(2),
    byRun: [...runs.entries()]
      .map(([runtimeId, x]) => ({
        runtimeId,
        label: x.label,
        amount: x.amount.toFixed(2),
        caughtUp: x.caughtUp.toFixed(2),
      }))
      .sort((a, b) => Number(b.amount) - Number(a.amount) || a.label.localeCompare(b.label)),
  };
}
