import { contractInWords, parseOccSymbol, type BrokerPosition } from '@tm/domain';
import Decimal from 'decimal.js';
import { eq, inArray } from 'drizzle-orm';
import type { Transaction } from './client';
import { latestMarks, type LatestMark } from './latest-marks';
import { accountPositions, unrealizedOf } from './order-views';
import { instruments, tradingAccounts } from './schema';

/**
 * What an account holds (N514, ADR 0139 amended): cash against what is
 * invested, then each position with its quantity, price, value and share of
 * the account, for the Accounts card on Performance.
 *
 * The broker is the authority (§10): when it has reported its positions, the
 * list is the broker's, at the broker's price and value. The app's own
 * holdings, from its fills across every run on the account, are set beside
 * each row, and a row where the two quantities differ is flagged. Before the
 * broker has reported, the list is the app's, priced at the valuation's latest
 * marks.
 */

const ZERO = new Decimal(0);
const money = (d: Decimal) => d.toDecimalPlaces(2).toFixed(2);

/** One broker position as stored on the account (`trading_account.broker_positions`). */
export interface StoredBrokerPosition {
  instrumentId: string;
  symbol: string | null;
  quantity: string;
  averageCost: string | null;
  price: string | null;
  marketValue: string | null;
}

export interface AccountHoldingRow {
  /** The app's instrument, when the app knows it. */
  instrumentId: string | null;
  symbol: string;
  /** "SPY", or "QQQ 666 call, expiring Dec 31 2026". */
  words: string;
  assetClass: 'equity' | 'option';
  /** Signed: negative is short. The broker's when it has reported, else the app's. */
  quantity: string;
  /** What the broker reports; null before it has reported. */
  brokerQuantity: string | null;
  /** What the app's own fills hold across every run on the account. */
  appQuantity: string;
  averageCost: string | null;
  /** Per share or per contract's share; null without a price. */
  price: string | null;
  /** When the price is from: the broker's report, or the valuation's mark. */
  priceAt: string | null;
  /** Signed like the quantity; null without a price. */
  value: string | null;
  /** Value less what was paid (N515), and as a % of it; null without a price or cost. */
  unrealized: string | null;
  unrealizedPct: string | null;
  /** Value as a % of the account's equity; null without both. */
  pctOfEquity: string | null;
  /** The app's quantity and the broker's differ. */
  differs: boolean;
}

export interface AccountHoldings {
  /** Whose list it is: the broker's, or the app's before the broker has reported. */
  source: 'broker' | 'app';
  /** When the broker reported its positions; null for the app's list. */
  asOf: string | null;
  equity: string | null;
  cash: string | null;
  /** Long positions' value, positive. */
  long: string;
  /** Short positions' value, negative or zero. */
  short: string;
  /** Each as a % of equity; null without equity. */
  cashPct: string | null;
  longPct: string | null;
  shortPct: string | null;
  /** Largest value first. */
  rows: AccountHoldingRow[];
  /** Rows where the app and the broker differ. */
  differences: number;
  /** Rows with no price, left out of the totals. */
  unpriced: number;
}

export interface HoldingsInput {
  broker: { positions: StoredBrokerPosition[]; at: Date } | null;
  /** The app's net holdings per instrument on the account. */
  app: ReadonlyMap<string, Decimal>;
  instruments: ReadonlyMap<string, { symbol: string; assetClass: string; multiplier: string }>;
  marks: ReadonlyMap<string, LatestMark>;
  /** The broker's figures, where it has reported them. */
  cash: Decimal | undefined;
  equity: Decimal | undefined;
}

function describe(symbol: string, assetClass: string | undefined) {
  const occ = parseOccSymbol(symbol);
  if (occ && (assetClass === undefined || assetClass === 'option')) {
    return {
      words: contractInWords({
        underlying: occ.root,
        strike: occ.strike,
        right: occ.right,
        expiry: occ.expiry,
      }),
      assetClass: 'option' as const,
    };
  }
  return { words: symbol, assetClass: 'equity' as const };
}

const pct = (value: Decimal, equity: Decimal | undefined) =>
  equity && equity.gt(0) ? value.div(equity).times(100).toDecimalPlaces(1).toFixed(1) : null;

/** The holdings list from its parts (pure, for tests). */
export function buildHoldings(input: HoldingsInput): AccountHoldings {
  const { app, marks, equity } = input;
  const rows: AccountHoldingRow[] = [];
  const seen = new Set<string>();
  const fromApp = (instrumentId: string, qty: Decimal): AccountHoldingRow => {
    const ref = input.instruments.get(instrumentId);
    const symbol = ref?.symbol ?? '?';
    const mark = marks.get(instrumentId);
    const value = mark ? mark.price.times(qty).times(ref?.multiplier ?? 1) : undefined;
    return {
      instrumentId,
      symbol,
      ...describe(symbol, ref?.assetClass),
      quantity: qty.toString(),
      brokerQuantity: null,
      appQuantity: qty.toString(),
      averageCost: null,
      price: mark ? mark.price.toString() : null,
      priceAt: mark ? mark.at.toISOString() : null,
      value: value ? money(value) : null,
      unrealized: null,
      unrealizedPct: null,
      pctOfEquity: value ? pct(value, equity) : null,
      differs: false,
    };
  };

  if (input.broker) {
    for (const p of input.broker.positions) {
      const known = !p.instrumentId.includes(':') ? p.instrumentId : null;
      const ref = known ? input.instruments.get(known) : undefined;
      const symbol = p.symbol ?? ref?.symbol ?? p.instrumentId.replace(/^[a-z]+:/, '');
      const qty = new Decimal(p.quantity);
      const appQty = (known && app.get(known)) || ZERO;
      if (known) seen.add(known);
      const mark = known ? marks.get(known) : undefined;
      const multiplier = new Decimal(
        ref?.multiplier ?? (describe(symbol, undefined).assetClass === 'option' ? 100 : 1),
      );
      const price = p.price ? new Decimal(p.price) : mark?.price;
      const value = p.marketValue
        ? new Decimal(p.marketValue)
        : price
          ? price.times(qty).times(multiplier)
          : undefined;
      rows.push({
        instrumentId: known,
        symbol,
        ...describe(symbol, ref?.assetClass),
        quantity: qty.toString(),
        brokerQuantity: qty.toString(),
        appQuantity: appQty.toString(),
        averageCost: p.averageCost,
        price: price ? price.toString() : null,
        priceAt: p.price ? input.broker.at.toISOString() : mark ? mark.at.toISOString() : null,
        value: value ? money(value) : null,
        ...unrealizedOf(
          value,
          p.averageCost ? new Decimal(p.averageCost).times(qty).times(multiplier) : undefined,
        ),
        pctOfEquity: value ? pct(value, equity) : null,
        differs: !appQty.eq(qty),
      });
    }
    // Held by the app's fills but not by the broker.
    for (const [instrumentId, qty] of app) {
      if (seen.has(instrumentId) || qty.isZero()) continue;
      const row = fromApp(instrumentId, qty);
      rows.push({
        ...row,
        quantity: '0',
        brokerQuantity: '0',
        value: row.price ? '0.00' : null,
        pctOfEquity: row.price ? pct(ZERO, equity) : null,
        differs: true,
      });
    }
  } else {
    for (const [instrumentId, qty] of app) if (!qty.isZero()) rows.push(fromApp(instrumentId, qty));
  }

  rows.sort(
    (a, b) =>
      Math.abs(Number(b.value ?? 0)) - Math.abs(Number(a.value ?? 0)) ||
      a.symbol.localeCompare(b.symbol),
  );
  let long = ZERO;
  let short = ZERO;
  for (const r of rows) {
    if (r.value === null) continue;
    const v = new Decimal(r.value);
    if (v.gt(0)) long = long.plus(v);
    else short = short.plus(v);
  }
  return {
    source: input.broker ? 'broker' : 'app',
    asOf: input.broker ? input.broker.at.toISOString() : null,
    equity: equity ? money(equity) : null,
    cash: input.cash ? money(input.cash) : null,
    long: money(long),
    short: money(short),
    cashPct: input.cash ? pct(input.cash, equity) : null,
    longPct: pct(long, equity),
    shortPct: pct(short, equity),
    rows,
    differences: rows.filter((r) => r.differs).length,
    unpriced: rows.filter((r) => r.price === null).length,
  };
}

/** Keeps what the broker says the account holds (N514), with the broker figures. */
export async function recordBrokerPositions(
  tx: Transaction,
  accountId: string,
  positions: readonly BrokerPosition[],
  at: Date,
): Promise<void> {
  const stored: StoredBrokerPosition[] = positions.map((p) => ({
    instrumentId: p.instrumentId,
    symbol: p.symbol ?? null,
    quantity: p.quantity,
    averageCost: p.averageCost ?? null,
    price: p.price ?? null,
    marketValue: p.marketValue ?? null,
  }));
  await tx
    .update(tradingAccounts)
    .set({ brokerPositions: stored, brokerPositionsAt: at })
    .where(eq(tradingAccounts.id, accountId));
}

/** One account's holdings for its card (N514). */
export async function accountHoldings(
  tx: Transaction,
  account: {
    id: string;
    brokerPositions: unknown;
    brokerPositionsAt: Date | null;
    brokerCash: string | null;
    brokerEquity: string | null;
  },
): Promise<AccountHoldings> {
  const app = await accountPositions(tx, account.id);
  const broker =
    Array.isArray(account.brokerPositions) && account.brokerPositionsAt
      ? {
          positions: account.brokerPositions as StoredBrokerPosition[],
          at: account.brokerPositionsAt,
        }
      : null;
  const ids = new Set<string>(app.keys());
  for (const p of broker?.positions ?? [])
    if (!p.instrumentId.includes(':')) ids.add(p.instrumentId);
  const refs = new Map<string, { symbol: string; assetClass: string; multiplier: string }>();
  if (ids.size > 0) {
    const rows = await tx
      .select({
        id: instruments.id,
        symbol: instruments.symbol,
        assetClass: instruments.assetClass,
        multiplier: instruments.multiplier,
      })
      .from(instruments)
      .where(inArray(instruments.id, [...ids]));
    for (const r of rows) refs.set(r.id, r);
  }
  return buildHoldings({
    broker,
    app,
    instruments: refs,
    marks: await latestMarks(tx, [...ids]),
    cash: account.brokerCash === null ? undefined : new Decimal(account.brokerCash),
    equity: account.brokerEquity === null ? undefined : new Decimal(account.brokerEquity),
  });
}
