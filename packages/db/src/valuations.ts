import { accountLink, evaluateRules } from './alert-rules';
import {
  EQUITY_TOLERANCE,
  regularSession,
  explainedByUnmarkedOptions,
  totalBooks,
  valueBooks,
  type BookValue,
  type BrokerAccountBalance,
  type Ledger,
  type Mark,
  type UnmarkedGap,
} from '@tm/domain';
import { and, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import Decimal from 'decimal.js';
import { adjustmentsThrough } from './account-adjustments';
import { notify } from './notifications';
import type { Database, Transaction } from './client';
import {
  accountValuations,
  bookValuations,
  instruments,
  positionSnapshots,
  tradingAccounts,
} from './schema';

/**
 * Valuation and daily equity history (Design v1.0 §10.2; ADR 0020). Each
 * account is valued every few minutes: its ledger is marked at the routed
 * feed's prices and kept as one row per NYSE session, per account and per
 * book. The first valuation from a session's 4:00 pm close is final: it
 * snapshots the app's and the broker's positions and flags any quantity that
 * differs, or equity more than $1.00 apart. The broker is authoritative.
 */

export async function claimValuations(
  db: Database,
  options: { leaseSeconds: number; everySeconds: number; limit: number },
): Promise<{ accountId: string; userId: string }[]> {
  const rows = await db.execute<{ claimed_id: string; claimed_user: string }>(
    sql`select * from claim_valuations(${options.leaseSeconds}, ${options.everySeconds}, ${options.limit})`,
  );
  return rows.map((r) => ({ accountId: r.claimed_id, userId: r.claimed_user }));
}

export interface AccountToValue {
  id: string;
  nickname: string;
  startingEquity: string | null;
  /** Whether this session's final valuation is already recorded. */
  finalRecorded: boolean;
  /** This session's close so far (ADR 0149): none yet, provisional or final. */
  closeStatus: 'provisional' | 'final' | null;
}

export async function loadAccountToValue(
  tx: Transaction,
  accountId: string,
  sessionDate: string,
): Promise<AccountToValue | undefined> {
  const [row] = await tx
    .select({
      id: tradingAccounts.id,
      nickname: tradingAccounts.nickname,
      startingEquity: tradingAccounts.startingEquity,
      final: accountValuations.final,
      closeStatus: accountValuations.closeStatus,
    })
    .from(tradingAccounts)
    .leftJoin(
      accountValuations,
      and(
        eq(accountValuations.accountId, tradingAccounts.id),
        eq(accountValuations.sessionDate, sessionDate),
      ),
    )
    .where(eq(tradingAccounts.id, accountId));
  if (!row) return undefined;
  return {
    id: row.id,
    nickname: row.nickname,
    startingEquity: row.startingEquity,
    finalRecorded: row.final === true,
    closeStatus:
      row.final === true ? 'final' : row.closeStatus === 'provisional' ? 'provisional' : null,
  };
}

/** The instruments the ledger still holds, to ask the feed for their prices. */
export async function instrumentsToMark(
  tx: Transaction,
  ledger: Ledger,
): Promise<{ instrumentId: string; symbol: string; assetClass: string }[]> {
  const ids = [...new Set(ledger.open.map((l) => l.instrumentId))];
  if (ids.length === 0) return [];
  return tx
    .select({
      instrumentId: instruments.id,
      symbol: instruments.symbol,
      assetClass: instruments.assetClass,
    })
    .from(instruments)
    .where(inArray(instruments.id, ids));
}

export interface PositionDifference {
  instrumentId: string;
  symbol: string;
  app: string;
  broker: string;
}

export interface ValuationInput {
  userId: string;
  account: AccountToValue;
  /**
   * `final` here means the session has closed. Such a read is the close: for
   * a broker with an official close it is `provisional` and is made final the
   * next morning (ADR 0149); otherwise it is `final` at once.
   */
  session: { date: string; final: boolean };
  closeMode?: 'provisional' | 'final' | undefined;
  now: Date;
  ledger: Ledger;
  marks: ReadonlyMap<string, Mark>;
  /** What the broker reported; absent when it could not be asked. */
  broker?:
    | {
        balance?: BrokerAccountBalance | undefined;
        positions?: ReadonlyMap<string, Decimal> | undefined;
        /** What the broker values each holding at, signed, where it says (N469). */
        values?: ReadonlyMap<string, Decimal> | undefined;
      }
    | undefined;
}

export interface ValuationResult {
  appEquity: Decimal | null;
  brokerEquity: Decimal | null;
  difference: Decimal | null;
  positionDifferences: PositionDifference[];
  flagged: boolean;
  books: BookValue[];
  /** False when this session's final valuation was already recorded. */
  recorded: boolean;
}

const str = (d: Decimal) => d.toString();
const money = (d: Decimal) => d.toDecimalPlaces(2).toFixed(2);

export async function recordValuation(
  tx: Transaction,
  input: ValuationInput,
): Promise<ValuationResult> {
  const { userId, account, session, now } = input;
  const closing = session.final ? (input.closeMode ?? 'final') : null;
  const books = valueBooks(input.ledger, input.marks);
  const totals = totalBooks(books);
  const balance = input.broker?.balance;
  const brokerEquity = balance ? new Decimal(balance.equity) : null;

  // An account with no fixed starting equity takes it from the broker, the
  // first time the broker reports one, less what the app has made or lost.
  let starting = account.startingEquity === null ? null : new Decimal(account.startingEquity);
  if (starting === null && brokerEquity) {
    starting = brokerEquity.minus(totals.pnl);
    await tx
      .update(tradingAccounts)
      .set({ startingEquity: str(starting) })
      .where(eq(tradingAccounts.id, account.id));
  }
  // Recorded corrections to the starting figure count from their date (N542).
  const startingNow = starting
    ? starting.plus(await adjustmentsThrough(tx, account.id, session.date))
    : null;
  const appEquity = startingNow ? startingNow.plus(totals.pnl) : null;
  const difference = brokerEquity && appEquity ? brokerEquity.minus(appEquity) : null;

  // At the close, compare what each side holds and keep both for the record.
  const positionDifferences: PositionDifference[] = [];
  const brokerPositions = input.broker?.positions;
  const compared = session.final && brokerPositions ? positionRows(books, brokerPositions) : [];
  const differing = compared.filter((p) => !p.app.equals(p.broker));
  if (differing.length > 0) {
    const ids = differing.map((p) => p.instrumentId).filter(isInstrumentId);
    const symbols = new Map(
      ids.length === 0
        ? []
        : (
            await tx
              .select({ id: instruments.id, symbol: instruments.symbol })
              .from(instruments)
              .where(inArray(instruments.id, ids))
          ).map((i) => [i.id, i.symbol]),
    );
    for (const p of differing) {
      positionDifferences.push({
        instrumentId: p.instrumentId,
        symbol: symbols.get(p.instrumentId) ?? brokerSymbol(p.instrumentId),
        app: str(p.app),
        broker: str(p.broker),
      });
    }
  }
  const equityOff = difference !== null && difference.abs().gt(EQUITY_TOLERANCE);
  const flagged = session.final && (equityOff || positionDifferences.length > 0);
  // §7.4 (N469): options the valuation holds at cost for want of a price can
  // explain the whole equity difference; then there is no drift to raise.
  const explained =
    flagged && equityOff && difference && positionDifferences.length === 0
      ? await optionsAtCostGap(tx, books, input.broker?.values, difference)
      : null;

  const changes = {
    asOf: now,
    final: closing === 'final',
    closeStatus: closing,
    closeSource: closing === 'final' ? 'at_close' : null,
    appCash: appEquity ? str(appEquity.minus(holdingsValue(books))) : null,
    startingEquity: startingNow ? str(startingNow) : null,
    appEquity: appEquity ? str(appEquity) : null,
    brokerEquity: brokerEquity ? str(brokerEquity) : null,
    brokerCash: balance ? balance.cash : null,
    // N467: the broker's other figures at this valuation.
    brokerBuyingPower: balance?.buyingPower ?? null,
    brokerOptionsBuyingPower: balance?.optionsBuyingPower ?? null,
    brokerRegtBuyingPower: balance?.regtBuyingPower ?? null,
    brokerLongMarketValue: balance?.longMarketValue ?? null,
    brokerShortMarketValue: balance?.shortMarketValue ?? null,
    realized: str(totals.realized),
    unrealized: str(totals.unrealized),
    fees: str(totals.fees),
    marketValue: str(totals.marketValue),
    staleMarks: totals.staleMarks,
    difference: difference ? str(difference) : null,
    explainedByOptions: explained ? str(explained) : null,
    positionDifferences,
    flagged,
  };
  const written = await tx
    .insert(accountValuations)
    .values({ userId, accountId: account.id, sessionDate: session.date, ...changes })
    .onConflictDoUpdate({
      target: [accountValuations.accountId, accountValuations.sessionDate],
      set: changes,
      // A final valuation is the record of that close (and a trigger guards it);
      // a provisional one waits for the broker's official close (ADR 0149).
      setWhere: sql`${accountValuations.final} = false and ${accountValuations.closeStatus} is null`,
    })
    .returning({ id: accountValuations.id });
  const result = { appEquity, brokerEquity, difference, positionDifferences, flagged, books };
  if (written.length === 0) {
    await releaseValuation(tx, account.id);
    return { ...result, recorded: false };
  }

  // A holding the app has no instrument for yet cannot be snapshotted; it is still
  // listed in positionDifferences above.
  const known = compared.filter((p) => isInstrumentId(p.instrumentId));
  if (known.length > 0) {
    const snapshots = known.flatMap(({ instrumentId, app, broker }) => [
      { userId, accountId: account.id, instrumentId, quantity: str(app), source: 'app', asOf: now },
      {
        userId,
        accountId: account.id,
        instrumentId,
        quantity: str(broker),
        source: 'broker',
        asOf: now,
      },
    ]);
    if (snapshots.length > 0) await tx.insert(positionSnapshots).values(snapshots);
  }

  await writeBooks(tx, userId, session.date, now, books);

  if (closing === 'final') {
    await judgeClose(tx, {
      userId,
      account,
      sessionDate: session.date,
      flagged,
      explained,
      equityOff,
      difference,
      appEquity,
      brokerEquity,
      positionDifferences,
    });
  }

  await releaseValuation(tx, account.id);
  return { ...result, recorded: true };
}

/** What the holdings are worth: at their mark, or at cost where there is none. */
function holdingsValue(books: readonly BookValue[]): Decimal {
  return books.reduce(
    (t, b) => t.plus(b.quantity.isZero() ? 0 : b.mark ? b.marketValue : b.costBasis),
    new Decimal(0),
  );
}

/**
 * The close's verdict (§7.4, N469, ADR 0139; ADR 0149): an account-level
 * incident, one open per account, resolved by the next close that agrees. It
 * pauses nothing. Judged only on a final close.
 */
async function judgeClose(
  tx: Transaction,
  c: {
    userId: string;
    account: { id: string; nickname: string };
    sessionDate: string;
    flagged: boolean;
    explained: Decimal | null;
    equityOff: boolean;
    difference: Decimal | null;
    appEquity: Decimal | null;
    brokerEquity: Decimal | null;
    positionDifferences: PositionDifference[];
  },
): Promise<void> {
  const {
    userId,
    account,
    flagged,
    explained,
    equityOff,
    difference,
    appEquity,
    brokerEquity,
    positionDifferences,
  } = c;
  const session = { date: c.sessionDate };
  // Drift at the close is a configured rule (inventory 1.5; N613): one open
  // per account, closed by the next close that agrees. It pauses nothing.
  const drift = flagged && !explained;
  const parts = positionDifferences
    .slice(0, 3)
    .map((p) => `${p.symbol}: app ${p.app}, broker ${p.broker}`);
  if (drift && equityOff && difference && appEquity && brokerEquity) {
    parts.unshift(
      `Equity: app $${money(appEquity)}, broker $${money(brokerEquity)} (${difference.isNegative() ? '-' : '+'}$${money(difference.abs())})`,
    );
  }
  await evaluateRules(
    tx,
    {
      userId,
      scope: 'account',
      subjectId: account.id,
      accountId: account.id,
      label: `${account.nickname} at the ${session.date} close`,
      link: accountLink(account.id),
      readings: { drift_found: drift ? '1' : '0' },
      detail: drift
        ? `${parts.join('; ')}. The broker's figures are the ones that count.`
        : undefined,
    },
    'account_close',
    new Date(),
  );
}

/** One row per book for the session, rewritten until the session is final. */
async function writeBooks(
  tx: Transaction,
  userId: string,
  sessionDate: string,
  now: Date,
  books: readonly BookValue[],
): Promise<void> {
  for (const b of books) {
    const set = {
      asOf: now,
      quantity: str(b.quantity),
      costBasis: str(b.costBasis),
      mark: b.mark ? str(b.mark.price) : null,
      markAt: b.mark?.at ?? null,
      markStale: !b.quantity.isZero() && (!b.mark || b.mark.stale),
      marketValue: str(b.marketValue),
      unrealized: str(b.unrealized),
      realized: str(b.realized),
      realizedGross: str(b.realizedGross),
      fees: str(b.fees),
      openFees: str(b.openFees),
    };
    await tx
      .insert(bookValuations)
      .values({
        userId,
        runtimeId: b.runtimeId,
        accountId: b.accountId,
        instrumentId: b.instrumentId,
        sessionDate,
        ...set,
      })
      .onConflictDoUpdate({
        target: [
          bookValuations.runtimeId,
          bookValuations.accountId,
          bookValuations.instrumentId,
          bookValuations.sessionDate,
        ],
        set,
      });
  }
}

/**
 * The first session a missed close is caught up for (N624): older days left on
 * an intraday valuation predate the catch-up and stay as they were.
 */
export const MISSED_CLOSES_FROM = '2026-12-07';

/**
 * Sessions whose close was never read (N624, ADR 0149 amended): the row is
 * still the intraday valuation (not final, no close status) although a later
 * session has opened. The worker did not run between that day's 4:00 pm close
 * and the next open, as when the computer running it was asleep.
 */
export async function missedCloses(
  tx: Transaction,
  accountId: string,
  currentSession: string,
  from: string = MISSED_CLOSES_FROM,
): Promise<string[]> {
  const rows = await tx
    .select({ sessionDate: accountValuations.sessionDate })
    .from(accountValuations)
    .where(
      and(
        eq(accountValuations.accountId, accountId),
        eq(accountValuations.final, false),
        isNull(accountValuations.closeStatus),
        lt(accountValuations.sessionDate, currentSession),
        gte(accountValuations.sessionDate, from),
      ),
    )
    .orderBy(accountValuations.sessionDate);
  return rows.map((r) => r.sessionDate);
}

export interface MissedCloseInput {
  userId: string;
  account: { id: string; nickname: string; startingEquity: string | null };
  sessionDate: string;
  now: Date;
  /**
   * The ledger up to that close and each open holding's daily close for the
   * day: the catch-up. Absent when the day's closes could not be had; the
   * intraday valuation then stands, marked as a missed close.
   */
  catchUp?: { ledger: Ledger; marks: ReadonlyMap<string, Mark> } | undefined;
  /** The broker's equity at that close, where it still reports it (Alpaca's last equity). */
  brokerEquity?: Decimal | null | undefined;
}

/**
 * Closes a session whose close was missed (N624, ADR 0149 amended). Caught up:
 * the app's books are valued at each holding's daily close for the day (the
 * official close the feed reports), and against the broker's equity at that
 * close where the broker still reports it; source `caught_up`. Without the
 * day's closes the intraday valuation stands, made final as source `missed`.
 * Either way the intraday read is kept with the row, the day is final from
 * here on, and the person is told, so a missed close is never silent. No
 * drift verdict is judged on it: the broker's holdings at that close are not
 * known any more. Returns the source written, or null if the row was not open.
 */
export async function closeMissedValuation(
  tx: Transaction,
  input: MissedCloseInput,
): Promise<'caught_up' | 'missed' | null> {
  const { userId, account, sessionDate, now } = input;
  const [row] = await tx
    .select()
    .from(accountValuations)
    .where(
      and(
        eq(accountValuations.accountId, account.id),
        eq(accountValuations.sessionDate, sessionDate),
        eq(accountValuations.final, false),
        isNull(accountValuations.closeStatus),
      ),
    );
  if (!row) return null;
  const intraday = {
    asOf: row.asOf.toISOString(),
    appEquity: row.appEquity,
    brokerEquity: row.brokerEquity,
    difference: row.difference,
  };
  const base = account.startingEquity ?? row.startingEquity;
  let source: 'caught_up' | 'missed' = 'missed';
  let changes: Partial<typeof accountValuations.$inferInsert> = {};
  let books: BookValue[] = [];
  if (input.catchUp && base !== null) {
    source = 'caught_up';
    books = valueBooks(input.catchUp.ledger, input.catchUp.marks);
    const totals = totalBooks(books);
    const startingNow = new Decimal(base).plus(
      await adjustmentsThrough(tx, account.id, sessionDate),
    );
    const appEquity = startingNow.plus(totals.pnl);
    const brokerEquity = input.brokerEquity ?? null;
    changes = {
      startingEquity: str(startingNow),
      appEquity: str(appEquity),
      appCash: str(appEquity.minus(holdingsValue(books))),
      brokerEquity: brokerEquity ? str(brokerEquity) : null,
      // The broker's other figures were read during the day, not at the close.
      brokerCash: null,
      brokerBuyingPower: null,
      brokerOptionsBuyingPower: null,
      brokerRegtBuyingPower: null,
      brokerLongMarketValue: null,
      brokerShortMarketValue: null,
      realized: str(totals.realized),
      unrealized: str(totals.unrealized),
      fees: str(totals.fees),
      marketValue: str(totals.marketValue),
      staleMarks: totals.staleMarks,
      difference: brokerEquity ? str(brokerEquity.minus(appEquity)) : null,
      explainedByOptions: null,
      positionDifferences: [],
      flagged: false,
    };
  }
  const done = await tx
    .update(accountValuations)
    .set({
      ...changes,
      asOf: now,
      final: true,
      closeStatus: 'final',
      closeSource: source,
      provisional: intraday,
    })
    .where(
      and(
        eq(accountValuations.id, row.id),
        eq(accountValuations.final, false),
        isNull(accountValuations.closeStatus),
      ),
    )
    .returning({ id: accountValuations.id });
  if (done.length === 0) return null;
  if (source === 'caught_up') await writeBooks(tx, userId, sessionDate, now, books);
  await notify(tx, {
    userId,
    kind: 'account_alert',
    title: `${account.nickname}: the ${sessionDate} close was missed`,
    body:
      source === 'caught_up'
        ? `The app was not running between the ${sessionDate} close and the next open, so it valued the account afterwards at that day's closing prices${input.brokerEquity ? ' and the broker’s equity at that close' : ''}. Holdings at the close were not compared with the broker's.`
        : `The app was not running between the ${sessionDate} close and the next open, and that day's closing prices could not be read afterwards, so the last valuation of the day stands as its close.`,
    link: accountLink(account.id),
    resourceType: 'trading_account',
    resourceId: account.id,
    dedupeKey: `close-missed:${account.id}:${sessionDate}`,
  });
  return source;
}

/** The account's closes still provisional, oldest first (ADR 0149). */
export async function provisionalCloses(
  tx: Transaction,
  accountId: string,
): Promise<{ sessionDate: string }[]> {
  return tx
    .select({ sessionDate: accountValuations.sessionDate })
    .from(accountValuations)
    .where(
      and(
        eq(accountValuations.accountId, accountId),
        eq(accountValuations.closeStatus, 'provisional'),
      ),
    )
    .orderBy(accountValuations.sessionDate);
}

/** The broker's official close of a session (Alpaca: last equity and last-day prices). */
export interface OfficialClose {
  equity: Decimal;
  /** What the broker held at that close, by instrument, with its official close price. */
  positions: ReadonlyMap<string, { quantity: Decimal; closePrice: Decimal | null }>;
}

/** One instrument at an official close (N539): each side's quantity, price and value. */
export interface CloseLine {
  instrumentId: string;
  symbol: string;
  appQuantity: string;
  appPrice: string | null;
  appValue: string;
  brokerQuantity: string;
  brokerPrice: string | null;
  brokerValue: string;
  /** Broker less app. */
  valueDifference: string;
}

export interface FinalizeInput {
  userId: string;
  account: { id: string; nickname: string; startingEquity: string | null };
  sessionDate: string;
  now: Date;
  /**
   * `official`: valued from the broker's official close. `provisional_kept`:
   * the official close was missed, so the provisional read stands.
   * `at_close`: a broker with no official close.
   */
  source: 'official' | 'provisional_kept' | 'at_close';
  /** Official only: the fills up to the session's close. */
  ledger?: Ledger | undefined;
  official?: OfficialClose | undefined;
  /** Official only: the feed's marks, for what the broker gives no close price. */
  fallbackMarks?: ReadonlyMap<string, Mark> | undefined;
}

/**
 * Makes a provisional close final (O-013, N538, ADR 0149). From the broker's
 * official close, both sides are valued at the same official prices: the app's
 * equity is its starting figure (with corrections) plus its ledger up to the
 * close, its holdings at the broker's close prices; the broker's is its last
 * equity. The broker's cash is what its equity leaves after its holdings, and
 * the app's what its equity leaves after its own; the per-instrument value
 * differences and the cash difference add up to the equity difference. The
 * provisional read is kept with the row. Returns false if nothing was
 * provisional.
 */
export async function finalizeValuation(tx: Transaction, input: FinalizeInput): Promise<boolean> {
  const { userId, account, sessionDate, now } = input;
  const [row] = await tx
    .select()
    .from(accountValuations)
    .where(
      and(
        eq(accountValuations.accountId, account.id),
        eq(accountValuations.sessionDate, sessionDate),
        eq(accountValuations.closeStatus, 'provisional'),
      ),
    );
  if (!row) return false;
  const provisional = {
    asOf: row.asOf.toISOString(),
    appEquity: row.appEquity,
    brokerEquity: row.brokerEquity,
    difference: row.difference,
  };
  const keep = async (source: 'provisional_kept' | 'at_close') => {
    const done = await tx
      .update(accountValuations)
      .set({ final: true, closeStatus: 'final', closeSource: source, provisional })
      .where(
        and(eq(accountValuations.id, row.id), eq(accountValuations.closeStatus, 'provisional')),
      )
      .returning({ id: accountValuations.id });
    if (done.length === 0) return false;
    const difference = row.difference === null ? null : new Decimal(row.difference);
    const positionDifferences = (row.positionDifferences ?? []) as PositionDifference[];
    const equityOff = difference !== null && difference.abs().gt(EQUITY_TOLERANCE);
    await judgeClose(tx, {
      userId,
      account,
      sessionDate,
      flagged: equityOff || positionDifferences.length > 0,
      explained: row.explainedByOptions === null ? null : new Decimal(row.explainedByOptions),
      equityOff,
      difference,
      appEquity: row.appEquity === null ? null : new Decimal(row.appEquity),
      brokerEquity: row.brokerEquity === null ? null : new Decimal(row.brokerEquity),
      positionDifferences,
    });
    return true;
  };
  if (input.source !== 'official' || !input.ledger || !input.official) {
    return keep(input.source === 'official' ? 'provisional_kept' : input.source);
  }

  const official = input.official;
  const close = regularSession(sessionDate)?.close ?? now.toISOString();
  const closeAt = new Date(close);
  const ids = [
    ...new Set([...input.ledger.open.map((l) => l.instrumentId), ...official.positions.keys()]),
  ];
  const known = ids.filter(isInstrumentId);
  const info = new Map(
    (known.length === 0
      ? []
      : await tx
          .select({
            id: instruments.id,
            symbol: instruments.symbol,
            multiplier: instruments.multiplier,
          })
          .from(instruments)
          .where(inArray(instruments.id, known))
    ).map((i) => [i.id, i]),
  );
  const marks = new Map<string, Mark>();
  for (const id of ids) {
    const price = official.positions.get(id)?.closePrice;
    if (price) marks.set(id, { price, at: closeAt, stale: false });
    else {
      const fallback = input.fallbackMarks?.get(id);
      if (fallback) marks.set(id, fallback);
    }
  }
  const books = valueBooks(input.ledger, marks);
  const totals = totalBooks(books);
  const base = account.startingEquity ?? row.startingEquity;
  if (base === null) return keep('provisional_kept');
  const startingNow = new Decimal(base).plus(await adjustmentsThrough(tx, account.id, sessionDate));
  const appEquity = startingNow.plus(totals.pnl);
  const brokerEquity = official.equity;
  const difference = brokerEquity.minus(appEquity);

  const appSide = new Map<string, { quantity: Decimal; value: Decimal }>();
  for (const b of books) {
    if (b.quantity.isZero()) continue;
    const a = appSide.get(b.instrumentId) ?? { quantity: new Decimal(0), value: new Decimal(0) };
    a.quantity = a.quantity.plus(b.quantity);
    a.value = a.value.plus(b.mark ? b.marketValue : b.costBasis);
    appSide.set(b.instrumentId, a);
  }
  const lines: CloseLine[] = [];
  const positionDifferences: PositionDifference[] = [];
  let brokerHoldings = new Decimal(0);
  let appHoldings = new Decimal(0);
  let brokerLong = new Decimal(0);
  let brokerShort = new Decimal(0);
  for (const id of ids) {
    const app = appSide.get(id) ?? { quantity: new Decimal(0), value: new Decimal(0) };
    const broker = official.positions.get(id);
    const brokerQuantity = broker?.quantity ?? new Decimal(0);
    if (app.quantity.isZero() && brokerQuantity.isZero()) continue;
    const multiplier = new Decimal(info.get(id)?.multiplier ?? 1);
    const price = marks.get(id)?.price ?? null;
    const brokerPrice = broker?.closePrice ?? price;
    const brokerValue = brokerPrice
      ? brokerQuantity.times(brokerPrice).times(multiplier)
      : new Decimal(0);
    const symbol = info.get(id)?.symbol ?? brokerSymbol(id);
    brokerHoldings = brokerHoldings.plus(brokerValue);
    appHoldings = appHoldings.plus(app.value);
    if (brokerValue.isPositive()) brokerLong = brokerLong.plus(brokerValue);
    else brokerShort = brokerShort.plus(brokerValue);
    lines.push({
      instrumentId: id,
      symbol,
      appQuantity: str(app.quantity),
      appPrice: price && !app.quantity.isZero() ? str(price) : null,
      appValue: money(app.value),
      brokerQuantity: str(brokerQuantity),
      brokerPrice: brokerPrice && !brokerQuantity.isZero() ? str(brokerPrice) : null,
      brokerValue: money(brokerValue),
      valueDifference: money(brokerValue.minus(app.value)),
    });
    if (!app.quantity.equals(brokerQuantity)) {
      positionDifferences.push({
        instrumentId: id,
        symbol,
        app: str(app.quantity),
        broker: str(brokerQuantity),
      });
    }
  }
  lines.sort((a, b) => a.symbol.localeCompare(b.symbol));
  const equityOff = difference.abs().gt(EQUITY_TOLERANCE);
  const flagged = equityOff || positionDifferences.length > 0;
  const done = await tx
    .update(accountValuations)
    .set({
      asOf: now,
      final: true,
      closeStatus: 'final',
      closeSource: 'official',
      provisional,
      startingEquity: str(startingNow),
      appEquity: str(appEquity),
      brokerEquity: str(brokerEquity),
      brokerCash: str(brokerEquity.minus(brokerHoldings)),
      brokerLongMarketValue: str(brokerLong),
      brokerShortMarketValue: str(brokerShort),
      appCash: str(appEquity.minus(appHoldings)),
      closeLines: lines,
      realized: str(totals.realized),
      unrealized: str(totals.unrealized),
      fees: str(totals.fees),
      marketValue: str(totals.marketValue),
      staleMarks: totals.staleMarks,
      difference: str(difference),
      explainedByOptions: null,
      positionDifferences,
      flagged,
    })
    .where(and(eq(accountValuations.id, row.id), eq(accountValuations.closeStatus, 'provisional')))
    .returning({ id: accountValuations.id });
  if (done.length === 0) return false;
  await writeBooks(tx, userId, sessionDate, now, books);
  await judgeClose(tx, {
    userId,
    account,
    sessionDate,
    flagged,
    explained: null,
    equityOff,
    difference,
    appEquity,
    brokerEquity,
    positionDifferences,
  });
  return true;
}

/**
 * §7.4 (N469): the part of an equity difference explained by option holdings
 * the valuation could not price, which it counts at cost while the broker
 * counts them at its mark. Null unless every such holding has a broker value
 * and together they explain the difference within the $1.00 tolerance.
 */
async function optionsAtCostGap(
  tx: Transaction,
  books: readonly BookValue[],
  brokerValues: ReadonlyMap<string, Decimal> | undefined,
  difference: Decimal,
): Promise<Decimal | null> {
  const unmarked = new Map<string, Decimal>();
  for (const b of books) {
    if (b.quantity.isZero() || b.mark || !isInstrumentId(b.instrumentId)) continue;
    unmarked.set(
      b.instrumentId,
      (unmarked.get(b.instrumentId) ?? new Decimal(0)).plus(b.costBasis),
    );
  }
  if (unmarked.size === 0 || !brokerValues) return null;
  const options = new Set(
    (
      await tx
        .select({ id: instruments.id })
        .from(instruments)
        .where(
          and(inArray(instruments.id, [...unmarked.keys()]), eq(instruments.assetClass, 'option')),
        )
    ).map((r) => r.id),
  );
  const gaps: UnmarkedGap[] = [];
  for (const [id, cost] of unmarked) {
    if (!options.has(id)) return null;
    const broker = brokerValues.get(id);
    if (broker === undefined) return null;
    gaps.push({ brokerValue: broker, appValue: cost });
  }
  if (!explainedByUnmarkedOptions(difference, gaps)) return null;
  return gaps.reduce((sum, g) => sum.plus(g.brokerValue.minus(g.appValue)), new Decimal(0));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A broker can hold a symbol the app has no instrument for yet (bought outside
 * the app). Its adapter then reports a stand-in id such as `alpaca:NKE`, which
 * is not an instrument row and must not be looked up or referenced as one.
 */
function isInstrumentId(id: string): boolean {
  return UUID.test(id);
}

/** The symbol in a stand-in id (`alpaca:NKE` → `NKE`), or `?`. */
function brokerSymbol(id: string): string {
  const colon = id.lastIndexOf(':');
  return colon >= 0 && colon < id.length - 1 ? id.slice(colon + 1) : '?';
}

/** Each instrument either side holds, with the app's and the broker's quantity. */
function positionRows(books: readonly BookValue[], broker: ReadonlyMap<string, Decimal>) {
  const app = new Map<string, Decimal>();
  for (const b of books) {
    app.set(b.instrumentId, (app.get(b.instrumentId) ?? new Decimal(0)).plus(b.quantity));
  }
  return [...new Set([...app.keys(), ...broker.keys()])]
    .map((instrumentId) => ({
      instrumentId,
      app: app.get(instrumentId) ?? new Decimal(0),
      broker: broker.get(instrumentId) ?? new Decimal(0),
    }))
    .filter((p) => !p.app.isZero() || !p.broker.isZero());
}

/** Ends a claim: the account is due again after the interval. */
export async function releaseValuation(tx: Transaction, accountId: string): Promise<void> {
  await tx
    .update(tradingAccounts)
    .set({ valuedAt: sql`now()`, valuationLeaseExpiresAt: null })
    .where(eq(tradingAccounts.id, accountId));
}

export interface EquityPoint {
  sessionDate: string;
  asOf: string;
  final: boolean;
  appEquity: string | null;
  brokerEquity: string | null;
  difference: string | null;
  staleMarks: number;
  flagged: boolean;
}

/** An account's equity history, oldest first. */
export async function listAccountValuations(
  tx: Transaction,
  accountId: string,
): Promise<EquityPoint[]> {
  const rows = await tx
    .select()
    .from(accountValuations)
    .where(eq(accountValuations.accountId, accountId))
    .orderBy(accountValuations.sessionDate);
  return rows.map((r) => ({
    sessionDate: r.sessionDate,
    asOf: r.asOf.toISOString(),
    final: r.final,
    appEquity: r.appEquity,
    brokerEquity: r.brokerEquity,
    difference: r.difference,
    staleMarks: r.staleMarks,
    flagged: r.flagged,
  }));
}

/**
 * What the broker held at a session's close, as it reported at that close's
 * provisional read (the position snapshot taken with it), for an official
 * close made final after the next session has opened (ADR 0149).
 */
export async function brokerQuantitiesAtClose(
  tx: Transaction,
  accountId: string,
  sessionDate: string,
): Promise<Map<string, Decimal>> {
  const [row] = await tx
    .select({ asOf: accountValuations.asOf })
    .from(accountValuations)
    .where(
      and(
        eq(accountValuations.accountId, accountId),
        eq(accountValuations.sessionDate, sessionDate),
      ),
    );
  if (!row) return new Map();
  const rows = await tx
    .select({ instrumentId: positionSnapshots.instrumentId, quantity: positionSnapshots.quantity })
    .from(positionSnapshots)
    .where(
      and(
        eq(positionSnapshots.accountId, accountId),
        eq(positionSnapshots.source, 'broker'),
        eq(positionSnapshots.asOf, row.asOf),
      ),
    );
  return new Map(rows.map((r) => [r.instrumentId, new Decimal(r.quantity)]));
}
