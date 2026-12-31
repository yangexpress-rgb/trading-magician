import type { TradeStationSessions } from './tradestation';
import { PaperBroker } from '@tm/broker';
import {
  checkAccountDailyLoss,
  checkAccountDrawdown,
  claimValuations,
  closeMissedValuation,
  missedCloses,
  DbPaperBrokerStore,
  instrumentsToMark,
  loadAccountRouting,
  loadAccountToValue,
  loadLedger,
  feedScope,
  recordBrokerFigures,
  recordBrokerPositions,
  recordValuation,
  releaseValuation,
  awaitingSellFees,
  brokerQuantitiesAtClose,
  feesReadFrom,
  finalizeValuation,
  provisionalCloses,
  recordBrokerFees,
  type AccountToValue,
  type FeedScope,
  type Transaction,
  withTenant,
  type Database,
  type ValuationInput,
  type CredentialKey,
} from '@tm/db';
import {
  markFromOptionQuote,
  markFromQuote,
  nextTradingDay,
  nyDate,
  regularSession,
  totalBooks,
  valuationSession,
  type BrokerAccountBalance,
  type BrokerAdapter,
  type HistoricalDataProvider,
  type BrokerPosition,
  type Mark,
  type OptionQuote,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { Logger } from 'pino';
import { accountResolver } from './account-router';
import type { BrokerRegistry } from './brokers';
import { withTimeout, type ProviderRegistry } from './providers';
import { quotesForAccount } from './account-quotes';
import { runBrokerFigures } from './broker-figures';
import { createRoutedHistory } from './routed-history';
import { graceMs } from './runtime-cache';
import { setupRuns } from './setup-runs';

/**
 * Values trading accounts (Design v1.0 §10.2; ADR 0020): every few minutes
 * each account's ledger is marked at the tenant's routed prices and stored
 * as that session's equity; from the 4:00 pm close the valuation is final
 * and is compared with what the broker holds.
 */

export const VALUATIONS = {
  everySeconds: 300,
  leaseSeconds: 60,
  timeoutMs: 10_000,
  batch: 10,
} as const;

export interface ValuationOptions {
  db: Database;
  providers: ProviderRegistry;
  brokers: BrokerRegistry | undefined;
  privateKey: CredentialKey | undefined;
  /** N959: TradeStation sign-ins, for accounts there (ADR 0242). */
  signIns?: TradeStationSessions | undefined;
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => Date;
  everySeconds?: number;
  /** Tests only: the daily bars a missed close is caught up from; defaults to the tenant's routes. */
  history?: ((at: Date) => HistoricalDataProvider) | undefined;
  /** Tests only: the first session a missed close is caught up for (MISSED_CLOSES_FROM). */
  missedClosesFrom?: string | undefined;
}

export async function runValuations(options: ValuationOptions): Promise<number> {
  const claimed = await claimValuations(options.db, {
    leaseSeconds: VALUATIONS.leaseSeconds,
    everySeconds: options.everySeconds ?? VALUATIONS.everySeconds,
    limit: VALUATIONS.batch,
  });
  for (const { accountId, userId } of claimed) {
    try {
      await valueAccount(options, accountId, userId);
    } catch (error) {
      // The lease lapses and the account is tried again.
      options.logger.warn(
        { accountId, err: { name: (error as Error).name, message: (error as Error).message } },
        'valuation failed',
      );
    }
  }
  return claimed.length;
}

export async function valueAccount(
  options: ValuationOptions,
  accountId: string,
  userId: string,
): Promise<void> {
  const now = (options.now ?? (() => new Date()))();
  const session = valuationSession(now);
  // Members without a price feed of their own are marked by the admin's shared ones (N237).
  const feeds = await feedScope(options.db, userId, 'prices');
  await withTenant(options.db, { userId }, async (tx) => {
    const account = await loadAccountToValue(tx, accountId, session.date);
    if (!account) return;
    // Closes read provisionally at 4:00 pm wait for the broker's official close (ADR 0149).
    const pending = await provisionalCloses(tx, accountId);
    // Earlier sessions whose close was never read (N624): the worker was not running.
    const missed = await missedCloses(tx, accountId, session.date, options.missedClosesFrom);
    // N661: the close is read once the day's bar is in, as the exit checks read
    // it (5 minutes after the bell), so the prices kept overnight are the closes.
    const waitingForCloseBar =
      session.final && now.getTime() < Date.parse(session.close) + graceMs('1d');
    const current = account.closeStatus === null && !waitingForCloseBar;
    if (!current && pending.length === 0 && missed.length === 0) {
      await releaseValuation(tx, accountId);
      return;
    }
    const { ledger } = await loadLedger(tx, { accountIds: [accountId] });

    // Marks come from the account's own feed in use (ADR 0108), otherwise through
    // the tenant's routes, like the strategies' prices (ADR 0016).
    const quotes = await quotesForAccount({
      tx,
      userId,
      accountId,
      now,
      providers: options.providers,
      privateKey: options.privateKey,
      logger: options.logger,
      feeds,
      decide: false,
    });
    const marks = new Map<string, Mark>();
    const afterClose: Awaited<ReturnType<typeof instrumentsToMark>> = [];
    const toMark = await instrumentsToMark(tx, ledger);
    for (const ref of toMark) {
      const quote = await quotes.latestQuote(ref).catch(() => undefined);
      if (!quote) continue;
      marks.set(ref.instrumentId, markFromQuote(quote, now, session.close));
      // A trade printed after the close (after hours, or before the next open) is
      // not the session's price (N627). From the close a stock's price is its
      // daily bar's close, the closing auction included, not the last trade
      // before it (N661), the same close the strategies' checks read.
      if (
        session.final &&
        (ref.assetClass !== 'option' || Date.parse(quote.at) > Date.parse(session.close))
      )
        afterClose.push(ref);
    }
    if (afterClose.length > 0) {
      const closes = await dailyCloses(options, tx, {
        userId,
        feeds,
        refs: afterClose,
        sessionDate: session.date,
        now,
      });
      for (const [instrumentId, mark] of closes) marks.set(instrumentId, mark);
      const unread = afterClose.filter((r) => !closes.has(r.instrumentId)).map((r) => r.symbol);
      if (unread.length > 0) {
        options.logger.warn(
          { accountId, sessionDate: session.date, symbols: unread },
          'session close could not be read; valued at the latest trade',
        );
      }
    }

    // What the broker reports. The simulator holds no cash, so only its positions count.
    let broker: ValuationInput['broker'];
    let adapter: BrokerAdapter | undefined;
    let brokerPositions: BrokerPosition[] = [];
    let final = session.final;
    try {
      const routing = await loadAccountRouting(tx, [accountId]);
      const paper = new PaperBroker({
        quotes,
        store: new DbPaperBrokerStore(tx, userId),
        now: () => now,
      });
      adapter = await accountResolver({
        tx,
        userId,
        accounts: routing,
        paper,
        brokers: options.brokers,
        privateKey: options.privateKey,
        signIns: options.signIns,
        now: () => now,
      })(accountId);
      const asked = adapter;
      const [balance, positions] = await withTimeout(
        Promise.all([
          asked.account ? asked.account(accountId) : Promise.resolve(undefined),
          asked.positions(accountId),
        ]),
        VALUATIONS.timeoutMs,
        'The broker',
      );
      brokerPositions = positions;
      // Day trades, equity and margin, for pattern-day-trader awareness (ADR 0109).
      await recordBrokerFigures(tx, accountId, balance, now);
      // What the account holds as the broker sees it, for the Accounts card (N514).
      if (balance) await recordBrokerPositions(tx, accountId, positions, now);
      broker = {
        balance,
        positions: new Map(positions.map((p) => [p.instrumentId, new Decimal(p.quantity)])),
        // N469: the broker's values, which can explain an options difference at the close.
        values: new Map(
          positions.flatMap((p) =>
            p.marketValue === undefined ? [] : [[p.instrumentId, new Decimal(p.marketValue)]],
          ),
        ),
      };
      // N786 (spec Dec 18 P2-7): options are marked at the bid/ask mid the broker quotes,
      // with the quote's own time, never at a last trade (or left at cost for want of one).
      const optionRefs = toMark.filter((r) => r.assetClass === 'option');
      if (optionRefs.length > 0 && asked.optionQuotes) {
        const got = await withTimeout(
          asked.optionQuotes(
            accountId,
            optionRefs.map((r) => r.symbol),
          ),
          VALUATIONS.timeoutMs,
          'The broker',
        ).catch(() => new Map<string, OptionQuote>());
        for (const r of optionRefs) {
          const q = got.get(r.symbol);
          const mark = q ? markFromOptionQuote(q, now, session.close) : undefined;
          if (mark) marks.set(r.instrumentId, mark);
        }
      }
    } catch (error) {
      // Without the broker the close cannot be checked; it stays open and is retried.
      final = false;
      options.logger.warn(
        { accountId, err: { name: (error as Error).name } },
        'broker could not be asked for valuation',
      );
    }

    // N624: a missed close is caught up at the day's closing prices, never left silent.
    for (const day of missed) {
      try {
        const source = await catchUpClose(options, tx, {
          userId,
          account,
          sessionDate: day,
          now,
          feeds,
          balance: broker?.balance,
        });
        if (source)
          options.logger.info({ accountId, sessionDate: day, source }, 'missed close closed');
      } catch (error) {
        options.logger.warn(
          {
            accountId,
            sessionDate: day,
            err: { name: (error as Error).name, message: (error as Error).message },
          },
          'missed close could not be caught up',
        );
      }
    }

    // ADR 0149: make provisional closes final from the broker's official close.
    for (const p of pending) {
      try {
        await finalizeClose(options, tx, {
          userId,
          account,
          sessionDate: p.sessionDate,
          now,
          adapter,
          balance: broker?.balance,
          positions: broker ? brokerPositions : undefined,
          marks,
        });
      } catch (error) {
        options.logger.warn(
          {
            accountId,
            sessionDate: p.sessionDate,
            err: { name: (error as Error).name, message: (error as Error).message },
          },
          'close could not be made final',
        );
      }
    }
    if (!current) {
      await releaseValuation(tx, accountId);
      return;
    }

    const valued = await recordValuation(tx, {
      userId,
      account,
      session: { date: session.date, final },
      // A broker that keeps an official close is read provisionally at the close (ADR 0149).
      closeMode: adapter?.account && broker?.balance ? 'provisional' : 'final',
      now,
      ledger,
      marks,
      broker,
    });
    // The account's daily loss limit (ADR 0107) and maximum drawdown (N781): judged on each
    // valuation; either holds new entries, exits keep working.
    if (valued.recorded) {
      const totals = totalBooks(valued.books);
      const check = {
        userId,
        accountId,
        sessionDate: session.date,
        pnl: totals.pnl,
        staleMarks: totals.staleMarks,
        now,
      };
      const loss = await checkAccountDailyLoss(tx, check);
      if (loss)
        options.logger.info(
          { accountId, loss: loss.toFixed(2) },
          'account entries held: daily loss',
        );
      const drawdown = await checkAccountDrawdown(tx, check);
      if (drawdown)
        options.logger.info(
          { accountId, drawdownPct: drawdown.toFixed(2) },
          'account entries held: drawdown',
        );
    }
  });
}

/** Wait this long before the next open for a day's REG fee before finalizing without it. */
const FEE_WAIT_UNTIL_OPEN_MS = 10 * 60_000;

/**
 * One provisional close (O-013, N538, ADR 0149). The broker's official close
 * of session D is ready once it says its books are closed for D (Alpaca's
 * `balance_asof`): its last equity is then D's closing equity and each
 * position's last-day price D's official close. The day's fees are read
 * first, so the app's figure carries them as the broker's does. A broker
 * without an official close is final as read at the close; a missed official
 * close (the broker has moved on past D) keeps the provisional read.
 */
async function finalizeClose(
  options: ValuationOptions,
  tx: Transaction,
  c: {
    userId: string;
    account: AccountToValue;
    sessionDate: string;
    now: Date;
    adapter: BrokerAdapter | undefined;
    balance: BrokerAccountBalance | undefined;
    positions: BrokerPosition[] | undefined;
    marks: ReadonlyMap<string, Mark>;
  },
): Promise<void> {
  const { userId, account, sessionDate, now, adapter, balance } = c;
  const base = { userId, account, sessionDate, now };
  if (!adapter) return;
  if (!adapter.account) {
    await finalizeValuation(tx, { ...base, source: 'at_close' });
    return;
  }
  if (!balance || !c.positions) return;
  const nextOpen = regularSession(nextTradingDay(sessionDate))?.open;
  const pastNextOpen = nextOpen !== undefined && now.getTime() >= Date.parse(nextOpen);
  const asOf = balance.balanceAsOf?.slice(0, 10);
  if (!asOf || !balance.lastEquity) {
    // Without the broker's date the official close cannot be placed; once the
    // next session has closed too, the provisional read stands.
    const later = regularSession(nextTradingDay(sessionDate))?.close;
    if (later && now.getTime() >= Date.parse(later)) {
      await finalizeValuation(tx, { ...base, source: 'provisional_kept' });
    }
    return;
  }
  if (asOf < sessionDate) return;
  if (asOf > sessionDate) {
    await finalizeValuation(tx, { ...base, source: 'provisional_kept' });
    return;
  }

  // The day's fees, posted the morning after, belong in the day's figure (N541).
  if (adapter.feeActivities) {
    const from = await feesReadFrom(tx, account.id);
    if (from) {
      const fees = await withTimeout(
        adapter.feeActivities(account.id, from),
        VALUATIONS.timeoutMs,
        'The broker',
      );
      const { recorded, charged } = await recordBrokerFees(tx, {
        userId,
        accountId: account.id,
        fees,
        now,
      });
      if (recorded > 0) {
        options.logger.info(
          { accountId: account.id, recorded, charged: charged.toFixed(2) },
          'broker fees recorded',
        );
      }
    }
    const waiting =
      nextOpen !== undefined &&
      now.getTime() < Date.parse(nextOpen) - FEE_WAIT_UNTIL_OPEN_MS &&
      (await awaitingSellFees(tx, account.id, sessionDate));
    if (waiting) return;
  }

  const close = regularSession(sessionDate)?.close;
  if (!close) return;
  const { ledger } = await loadLedger(tx, {
    accountIds: [account.id],
    filledBefore: new Date(close),
  });
  // What the broker held at the close: its positions now until the next open,
  // afterwards what it reported at the provisional read.
  const held = pastNextOpen
    ? await brokerQuantitiesAtClose(tx, account.id, sessionDate)
    : new Map(c.positions.map((p) => [p.instrumentId, new Decimal(p.quantity)]));
  const prices = new Map(
    c.positions.flatMap((p) => (p.closePrice ? [[p.instrumentId, new Decimal(p.closePrice)]] : [])),
  );
  const positions = new Map<string, { quantity: Decimal; closePrice: Decimal | null }>();
  for (const [id, quantity] of held)
    positions.set(id, { quantity, closePrice: prices.get(id) ?? null });
  for (const l of ledger.open) {
    if (!positions.has(l.instrumentId)) {
      positions.set(l.instrumentId, {
        quantity: new Decimal(0),
        closePrice: prices.get(l.instrumentId) ?? null,
      });
    }
  }
  await finalizeValuation(tx, {
    ...base,
    source: 'official',
    ledger,
    official: { equity: new Decimal(balance.lastEquity), positions },
    fallbackMarks: c.marks,
  });
}

/**
 * A session whose close the worker never read (N624, ADR 0149 amended): it did
 * not run between that day's 4:00 pm close and the next open. The app's books
 * up to the close are valued at each holding's daily close for the day (the
 * official close, through the tenant's bars routes), and against the broker's
 * equity at that close while the broker still reports it (Alpaca's last
 * equity, until its books move on). If a holding's close cannot be read, the
 * catch-up is tried again on later passes; once the following session has
 * closed too, the intraday valuation stands, marked as a missed close.
 */
async function catchUpClose(
  options: ValuationOptions,
  tx: Transaction,
  c: {
    userId: string;
    account: AccountToValue;
    sessionDate: string;
    now: Date;
    feeds: FeedScope;
    balance: BrokerAccountBalance | undefined;
  },
): Promise<'caught_up' | 'missed' | null> {
  const { userId, account, sessionDate, now, feeds, balance } = c;
  const close = regularSession(sessionDate)?.close;
  if (!close) return null;
  const { ledger } = await loadLedger(tx, {
    accountIds: [account.id],
    filledBefore: new Date(close),
  });
  const refs = await instrumentsToMark(tx, ledger);
  const marks = await dailyCloses(options, tx, { userId, feeds, refs, sessionDate, now });
  const complete = refs.every((r) => marks.has(r.instrumentId));
  const nextClose = regularSession(nextTradingDay(sessionDate))?.close;
  const givenUp = nextClose !== undefined && now.getTime() >= Date.parse(nextClose);
  if (!complete && !givenUp) return null;
  const asOf = balance?.balanceAsOf?.slice(0, 10);
  const brokerEquity =
    asOf === sessionDate && balance?.lastEquity ? new Decimal(balance.lastEquity) : null;
  return closeMissedValuation(tx, {
    userId,
    account,
    sessionDate,
    now,
    catchUp: complete ? { ledger, marks } : undefined,
    brokerEquity,
  });
}

/** Each instrument's daily close for one session, from the tenant's bars routes. */
async function dailyCloses(
  options: ValuationOptions,
  tx: Transaction,
  c: {
    userId: string;
    feeds: FeedScope;
    refs: readonly { instrumentId: string; symbol: string; assetClass: string }[];
    sessionDate: string;
    now: Date;
  },
): Promise<Map<string, Mark>> {
  const marks = new Map<string, Mark>();
  if (c.refs.length === 0) return marks;
  const close = regularSession(c.sessionDate)?.close;
  if (!close) return marks;
  const history =
    options.history?.(c.now) ??
    createRoutedHistory({
      inTenant: c.feeds.shared ? c.feeds.inTenant : (fn) => fn(tx),
      userId: c.feeds.userId,
      now: () => c.now,
      providers: options.providers,
      privateKey: options.privateKey,
    });
  for (const ref of c.refs) {
    try {
      const series = await withTimeout(
        history.getBars({
          instrumentId: ref.instrumentId,
          symbol: ref.symbol,
          assetClass: ref.assetClass,
          interval: '1d',
          from: c.sessionDate,
          to: c.sessionDate,
          adjustment: 'none',
          session: 'regular',
        }),
        VALUATIONS.timeoutMs,
        'The price feed',
      );
      const bar = series.bars.find((b) => nyDate(new Date(b.start)) === c.sessionDate);
      if (bar) marks.set(ref.instrumentId, { price: bar.close, at: new Date(close), stale: false });
    } catch (error) {
      options.logger.warn(
        {
          instrumentId: ref.instrumentId,
          sessionDate: c.sessionDate,
          err: { name: (error as Error).name },
        },
        'daily close could not be read',
      );
    }
  }
  return marks;
}

export interface ValuationLoop {
  stop: () => Promise<void>;
}

export function startValuationLoop(options: ValuationOptions & { pollMs: number }): ValuationLoop {
  let running = true;
  let wake: (() => void) | undefined;
  const sleep = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, options.pollMs);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  const done = (async () => {
    while (running) {
      try {
        await setupRuns.time('railway.valuations', () => runValuations(options));

        // The broker figures outside the session too, and the account alerts (N467, N469).
        await runBrokerFigures(options);
      } catch (error) {
        const e = error as { name?: string; message?: string };
        options.logger.warn(
          { err: { name: e.name, message: e.message } },
          'valuations unavailable',
        );
      }
      if (running) await sleep();
    }
  })();
  return {
    stop: async () => {
      running = false;
      wake?.();
      await done;
    },
  };
}
