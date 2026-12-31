import {
  claimSimChecklist,
  loadPlatformToCheck,
  openCredential,
  saveSimChecklist,
  withTenant,
  type CredentialKey,
  type Database,
  type SimChecklistResult,
} from '@tm/db';
import { nyDate, regularSession } from '@tm/domain';
import {
  cancelOrder,
  discoverTradeStationAccounts,
  isSimAccountId,
  listAllAccounts,
  placeOrder,
  readBalances,
  readOrdersById,
  readPositions,
  readQuote,
  replaceLimitPrice,
  TradeStationAuthError,
  TradeStationBudget,
  TradeStationClient,
  TradeStationRequestError,
  type FetchLike,
  type TradeStationOrder,
} from '@tm/tradestation';
import Decimal from 'decimal.js';
import type { Logger } from 'pino';
import { setupRuns } from './setup-runs';
import type { TradeStationSessions } from './tradestation';

/**
 * N965 (ADR 0247): the simulator test checklist of the round 2 review, which
 * v5 section 6 item 2 requires before any live order. The owner asks for it
 * on a TradeStation SIM platform; this runs it in the regular session with
 * one-share orders on that platform's first SIM account, and ends flat.
 *
 * Never on a live platform or a non-SIM account: the claim takes SIM
 * platforms only, the client is built for the SIM address, and every order
 * here checks the account number first. The one call to the live address is
 * a read of the account list, to answer "does the SIM sign-in also open
 * live?"; only counts are kept from it.
 */

export const SIM_CHECKLIST = {
  symbol: 'SPY',
  /** A limit this far under the market should not fill. */
  farBelow: 0.8,
  leaseSeconds: 600,
  pollMs: 60_000,
  /** Not started in the last 15 minutes of a session: the orders must fill and close the same day. */
  latestStartBeforeCloseMs: 15 * 60_000,
};

/** The round 2 items this checklist does not run, and why. */
export const SIM_CHECKLIST_SKIPPED: readonly SimChecklistResult[] = [
  {
    item: 'confirm_id_twice',
    question: 'What happens when an OrderConfirmID is sent twice?',
    outcome: 'skipped',
    detail:
      'The app sends no OrderConfirmID: each order has its own send record and the duplicate guard (ADR 0242).',
  },
  {
    item: 'confirm_id_returned',
    question: 'Is OrderConfirmID returned anywhere in order records?',
    outcome: 'skipped',
    detail:
      'Not needed for the same reason: orders are linked by the OrderID TradeStation returns.',
  },
  {
    item: 'multi_leg',
    question: 'Multi-leg orders: sign of LimitPrice and the top-level fields',
    outcome: 'skipped',
    detail: 'Options come after a clean stock pilot (v5 decision 4).',
  },
  {
    item: 'at_open_price',
    question: 'What price does an at-open (OPG) order get on SIM?',
    outcome: 'skipped',
    detail: 'The app sends DAY orders in the regular session only (v5).',
  },
  {
    item: 'no_entitlement',
    question: 'Can SIM trade a symbol the account has no real-time data for?',
    outcome: 'skipped',
    detail: 'Needs a symbol outside your data agreements; checked by hand if a strategy needs one.',
  },
  {
    item: 'sim_reset',
    question: 'Does a SIM reset or top-up show in Balances in a way the app can detect?',
    outcome: 'skipped',
    detail: 'Needs a reset on TradeStation’s site; checked by hand once.',
  },
  {
    item: 'option_equity',
    question: 'How does Equity value options?',
    outcome: 'skipped',
    detail: 'Options come later (v5 decision 4).',
  },
];

export class SimChecklistStop extends Error {
  override name = 'SimChecklistStop';
}

export interface SimChecklistInput {
  /** A client for the SIM address. */
  client: TradeStationClient;
  /** A client for the live address with the same sign-in: one account-list read only. */
  liveClient: TradeStationClient;
  sleep: (ms: number) => Promise<void>;
  /** Called after each item, so a page shows progress. */
  onResult?: (results: readonly SimChecklistResult[]) => Promise<void>;
  now?: () => Date;
}

function price(d: Decimal): string {
  return d.toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2);
}

async function waitFor(
  input: SimChecklistInput,
  accountId: string,
  orderId: string,
  done: (o: TradeStationOrder) => boolean,
  tries: number,
): Promise<TradeStationOrder | undefined> {
  let last: TradeStationOrder | undefined;
  for (let i = 0; i < tries; i += 1) {
    [last] = await readOrdersById(input.client, accountId, [orderId]);
    if (last && done(last)) return last;
    await input.sleep(1_000);
  }
  return last;
}

function heldQuantity(positions: { Symbol: string; Quantity: string; LongShort?: string }[]) {
  let held = new Decimal(0);
  for (const p of positions) {
    if (p.Symbol !== SIM_CHECKLIST.symbol) continue;
    const q = new Decimal(p.Quantity || '0').abs();
    held = p.LongShort === 'Short' ? held.minus(q) : held.plus(q);
  }
  return held;
}

/**
 * Runs the checklist. Throws SimChecklistStop when it cannot go on; the
 * results so far are in `results` either way.
 */
export async function runSimChecklist(
  input: SimChecklistInput,
  results: SimChecklistResult[] = [],
): Promise<SimChecklistResult[]> {
  if (input.client.environment !== 'paper' || input.liveClient.environment !== 'live') {
    throw new SimChecklistStop('The checklist needs a SIM client and a live client');
  }
  const add = async (r: SimChecklistResult) => {
    results.push(r);
    await input.onResult?.(results);
  };
  const symbol = SIM_CHECKLIST.symbol;

  // 1. Which accounts the SIM sign-in lists.
  const accounts = await discoverTradeStationAccounts(input.client);
  const account = accounts.find((a) => isSimAccountId(a.externalId));
  await add({
    item: 'sim_accounts',
    question: 'Does the SIM sign-in list a SIM stock account?',
    outcome: account ? 'pass' : 'fail',
    detail: account
      ? `${accounts.length} SIM stock account(s); the checklist uses ${account.displayId}.`
      : 'No SIM Cash or Margin account was listed.',
  });
  if (!account) throw new SimChecklistStop('No SIM account to run the checklist on');
  const accountId = account.externalId;
  if (!isSimAccountId(accountId)) throw new SimChecklistStop('Not a SIM account');

  // 2. Does the same sign-in open the live address? A read of the account list only.
  try {
    const live = await listAllAccounts(input.liveClient);
    const notSim = live.filter((a) => a.AccountID && !isSimAccountId(a.AccountID)).length;
    await add({
      item: 'live_address',
      question: 'Does the SIM sign-in also work against the live address?',
      outcome: 'answered',
      detail: `Yes: the live address answered with ${live.length} account(s), ${notSim} of them not SIM. The SIM platform's account-number rule is what keeps it on SIM.`,
    });
  } catch (error) {
    const refused =
      error instanceof TradeStationAuthError ||
      (error instanceof TradeStationRequestError && error.status >= 400 && error.status < 500);
    await add({
      item: 'live_address',
      question: 'Does the SIM sign-in also work against the live address?',
      outcome: refused ? 'pass' : 'fail',
      detail: refused
        ? 'No: the live address refused the SIM sign-in.'
        : 'The live address could not be reached; try again later.',
    });
  }

  // 3. A quote to price the orders by.
  const quote = await readQuote(input.client, symbol);
  const last = quote?.Last ? new Decimal(quote.Last) : undefined;
  await add({
    item: 'quote',
    question: `Does TradeStation give a ${symbol} quote?`,
    outcome: last?.gt(0) ? 'pass' : 'fail',
    detail: last?.gt(0)
      ? `Last ${quote?.Last}, bid ${quote?.Bid ?? '?'}, ask ${quote?.Ask ?? '?'}.`
      : 'No usable last price.',
  });
  if (!last?.gt(0)) throw new SimChecklistStop(`No ${symbol} quote`);

  const [before] = await readBalances(input.client, [accountId]);
  const heldBefore = heldQuantity(await readPositions(input.client, [accountId]));

  // 4. A limit far under the market: does it wait or fill at once?
  const farLimit = price(last.times(SIM_CHECKLIST.farBelow));
  const placed = await placeOrder(input.client, {
    AccountID: accountId,
    Symbol: symbol,
    Quantity: '1',
    OrderType: 'Limit',
    LimitPrice: farLimit,
    TradeAction: 'BUY',
    TimeInForce: { Duration: 'DAY' },
    Route: 'Intelligent',
  });
  if (!placed.placed) {
    await add({
      item: 'limit_waits',
      question: 'Does a limit order away from the market fill at once on SIM, or wait?',
      outcome: 'fail',
      detail: `TradeStation refused the order: ${placed.message}`,
    });
    throw new SimChecklistStop('The first order was refused');
  }
  await input.sleep(5_000);
  const [afterLimit] = await readOrdersById(input.client, accountId, [placed.orderId]);
  const filledAtOnce = afterLimit?.Status === 'FLL';
  await add({
    item: 'limit_waits',
    question: 'Does a limit order away from the market fill at once on SIM, or wait?',
    outcome: 'answered',
    detail: filledAtOnce
      ? `It filled at once (buy 1 at ${farLimit}, filled at ${afterLimit?.FilledPrice ?? '?'}): SIM fills are not a measure.`
      : `It waited (status ${afterLimit?.Status ?? 'unknown'} after 5 seconds at ${farLimit}).`,
  });

  let workingId = placed.orderId;
  if (!filledAtOnce) {
    // 5. Does a replace keep the OrderID?
    const lower = price(last.times(SIM_CHECKLIST.farBelow - 0.01));
    const replaced = await replaceLimitPrice(input.client, placed.orderId, lower);
    if (replaced.replaced) {
      await input.sleep(2_000);
      const [again] = await readOrdersById(input.client, accountId, [replaced.orderId]);
      workingId = replaced.orderId;
      await add({
        item: 'replace_keeps_id',
        question: 'Does replacing an order keep its OrderID?',
        outcome: 'answered',
        detail:
          replaced.orderId === placed.orderId
            ? `Yes: the OrderID stayed the same (limit now ${again?.LimitPrice ?? lower}).`
            : `No: the replace gave a new OrderID (limit now ${again?.LimitPrice ?? lower}).`,
      });
    } else {
      await add({
        item: 'replace_keeps_id',
        question: 'Does replacing an order keep its OrderID?',
        outcome: 'fail',
        detail: `TradeStation refused the replace: ${replaced.message}`,
      });
    }

    // 6. Cancel it.
    await cancelOrder(input.client, workingId);
    const canceled = await waitFor(
      input,
      accountId,
      workingId,
      (o) => o.Status === 'CAN' || o.Status === 'FLL',
      15,
    );
    await add({
      item: 'cancel',
      question: 'Does a cancel end a working order?',
      outcome: canceled?.Status === 'CAN' ? 'pass' : 'fail',
      detail: `Status ${canceled?.Status ?? 'unknown'} after the cancel.`,
    });
  }

  // 7. A market buy of one share.
  const buyAt = Date.now();
  const buy = await placeOrder(input.client, {
    AccountID: accountId,
    Symbol: symbol,
    Quantity: '1',
    OrderType: 'Market',
    TradeAction: 'BUY',
    TimeInForce: { Duration: 'DAY' },
    Route: 'Intelligent',
  });
  if (!buy.placed) {
    await add({
      item: 'market_buy',
      question: 'Does a one-share market buy fill?',
      outcome: 'fail',
      detail: `TradeStation refused it: ${buy.message}`,
    });
    throw new SimChecklistStop('The market buy was refused');
  }
  const bought = await waitFor(input, accountId, buy.orderId, (o) => o.Status === 'FLL', 30);
  const boughtOk = bought?.Status === 'FLL';
  await add({
    item: 'market_buy',
    question: 'Does a one-share market buy fill?',
    outcome: boughtOk ? 'pass' : 'fail',
    detail: boughtOk
      ? `Filled at ${bought?.FilledPrice ?? bought?.Legs?.[0]?.ExecutionPrice ?? '?'} (quote was ${quote?.Last}), about ${Math.round((Date.now() - buyAt) / 1000)} s.`
      : `Status ${bought?.Status ?? 'unknown'} after 30 seconds.`,
  });
  if (!boughtOk) {
    await cancelOrder(input.client, buy.orderId).catch(() => undefined);
    throw new SimChecklistStop('The market buy did not fill; it was canceled');
  }

  // 8. The position shows it (and the limit's share, if that filled at once).
  const bought1 = filledAtOnce ? 2 : 1;
  const heldAfterBuy = heldQuantity(await readPositions(input.client, [accountId]));
  await add({
    item: 'position_shows',
    question: 'Do positions show the share at once?',
    outcome: heldAfterBuy.minus(heldBefore).eq(bought1) ? 'pass' : 'fail',
    detail: `${symbol} held: ${heldBefore.toString()} before, ${heldAfterBuy.toString()} after.`,
  });

  // 9. Sell back what the checklist bought: the account ends as it started.
  const sell = await placeOrder(input.client, {
    AccountID: accountId,
    Symbol: symbol,
    Quantity: String(bought1),
    OrderType: 'Market',
    TradeAction: 'SELL',
    TimeInForce: { Duration: 'DAY' },
    Route: 'Intelligent',
  });
  const sold = sell.placed
    ? await waitFor(input, accountId, sell.orderId, (o) => o.Status === 'FLL', 30)
    : undefined;
  const soldOk = sold?.Status === 'FLL';
  await add({
    item: 'market_sell',
    question: 'Does the sell fill, leaving the account as it was?',
    outcome: soldOk ? 'pass' : 'fail',
    detail: soldOk
      ? `Filled at ${sold?.FilledPrice ?? sold?.Legs?.[0]?.ExecutionPrice ?? '?'}.`
      : sell.placed
        ? `Status ${sold?.Status ?? 'unknown'} after 30 seconds.`
        : `TradeStation refused it: ${sell.message}`,
  });
  if (!soldOk) {
    if (sell.placed) await cancelOrder(input.client, sell.orderId).catch(() => undefined);
    throw new SimChecklistStop(
      `${bought1} ${symbol} share(s) bought by the checklist are left on the SIM account; sell them by hand`,
    );
  }

  // 10. Balances moved by about the round trip.
  const [after] = await readBalances(input.client, [accountId]);
  const cashBefore = before?.CashBalance;
  const cashAfter = after?.CashBalance;
  await add({
    item: 'balances_move',
    question: 'Do balances follow the round trip?',
    outcome: cashBefore && cashAfter ? 'answered' : 'fail',
    detail:
      cashBefore && cashAfter
        ? `Cash ${cashBefore} before, ${cashAfter} after (a change of ${new Decimal(cashAfter).minus(cashBefore).toFixed(2)}).`
        : 'Balances did not show a cash balance.',
  });

  for (const skipped of SIM_CHECKLIST_SKIPPED) await add(skipped);
  return results;
}

/** Whether a checklist may start now: in the regular session, not in its last 15 minutes. */
export function checklistMayStart(now: Date): boolean {
  const session = regularSession(nyDate(now));
  if (!session) return false;
  const t = now.getTime();
  return (
    t >= Date.parse(session.open) &&
    t < Date.parse(session.close) - SIM_CHECKLIST.latestStartBeforeCloseMs
  );
}

export interface SimChecklistLoopOptions {
  db: Database;
  privateKey: CredentialKey | undefined;
  signIns: TradeStationSessions;
  logger: Pick<Logger, 'info' | 'warn'>;
  fetch?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/** Claims and runs one waiting checklist, if the market allows. Returns whether one ran. */
export async function runOneSimChecklist(options: SimChecklistLoopOptions): Promise<boolean> {
  const now = (options.now ?? (() => new Date()))();
  if (!checklistMayStart(now)) return false;
  const claimed = await claimSimChecklist(options.db, SIM_CHECKLIST.leaseSeconds);
  if (!claimed) return false;
  const { runId, userId, platformId } = claimed;
  const tenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
    withTenant(options.db, { userId }, fn);
  const results: SimChecklistResult[] = [];
  try {
    const accessToken = await tenant(async (tx) => {
      const platform = await loadPlatformToCheck(tx, platformId);
      if (!platform || platform.provider !== 'tradestation' || platform.environment !== 'paper') {
        throw new SimChecklistStop('The checklist runs on a TradeStation SIM platform only');
      }
      if (!platform.credentialRef)
        throw new SimChecklistStop('No API key is set for this platform');
      const credential = await openCredential(tx, {
        userId,
        id: platform.credentialRef,
        privateKey: options.privateKey,
      });
      if (!credential) throw new SimChecklistStop('No API key is set for this platform');
      return options.signIns.prepare(tx, { userId, platformId, credential });
    });
    // Its own budget: the checklist makes a few dozen calls in a few minutes.
    const budget = new TradeStationBudget(0.1);
    const clientFor = (environment: 'paper' | 'live') =>
      new TradeStationClient({
        environment,
        accessToken,
        userKey: userId,
        budget,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
    await runSimChecklist(
      {
        client: clientFor('paper'),
        liveClient: clientFor('live'),
        sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        onResult: (so) =>
          tenant((tx) => saveSimChecklist(tx, runId, { results: so, now: new Date() })),
      },
      results,
    );
    await tenant((tx) =>
      saveSimChecklist(tx, runId, { results, state: 'done', message: '', now: new Date() }),
    );
    options.logger.info({ runId, items: results.length }, 'SIM checklist done');
  } catch (error) {
    const e = error as Error;
    const message =
      e instanceof SimChecklistStop
        ? e.message
        : e.name === 'NotSignedInError'
          ? 'Sign in with TradeStation first'
          : 'The checklist stopped: TradeStation could not be reached or answered unexpectedly';
    options.logger.warn({ runId, err: { name: e.name } }, 'SIM checklist stopped');
    await tenant((tx) =>
      saveSimChecklist(tx, runId, { results, state: 'failed', message, now: new Date() }),
    );
  }
  return true;
}

export function startSimChecklistLoop(options: SimChecklistLoopOptions): {
  stop: () => Promise<void>;
} {
  let running = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const done = (async () => {
    while (running) {
      try {
        await setupRuns.time('railway.sim-checklist', () => runOneSimChecklist(options));
      } catch (error) {
        options.logger.warn({ err: { name: (error as Error).name } }, 'SIM checklist unavailable');
      }
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SIM_CHECKLIST.pollMs);
        wake = resolve;
      });
    }
  })();
  return {
    stop: async () => {
      running = false;
      if (timer) clearTimeout(timer);
      wake?.();
      await done;
    },
  };
}
