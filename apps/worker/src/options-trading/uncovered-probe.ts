import {
  adminAlpacaFeeds,
  loadAccountRouting,
  withTenant,
  type CredentialKey,
  type Database,
} from '@tm/db';
import {
  addDays,
  BrokerRejectedError,
  BrokerUnavailableError,
  nyDate,
  quoteMid,
  regularSession,
  type BrokerAdapter,
  type BrokerOrderUpdate,
  type ContractListEntry,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { Logger } from 'pino';
import { accountResolver } from '../account-router';
import type { BrokerRegistry } from '../brokers';

/**
 * The broker test of the undefined-risk brief v0.2 §3 (P0b, N561, ADR 0154),
 * authorised by Yong on 2026-12-03: ONE naked SPY call, 1 contract, sold to
 * open on the options paper account as a marketable limit during market
 * hours. The question is whether Alpaca accepts an uncovered short at all.
 *
 * - Runs only while `UNCOVERED_PROBE_ACCOUNT` is set, and only on the day in
 *   `UNCOVERED_PROBE_DATE`, at least 15 minutes into the regular session.
 * - One attempt per worker, under one fixed client order id: a repeat at the
 *   broker returns the first order, so a restart can't place a second one.
 * - Refused: the broker's words are logged verbatim. Accepted: if it fills,
 *   it is bought back at once at market; if it hasn't filled after a minute
 *   it is cancelled. Either way the outcome is logged, and it stops.
 *
 * It is a test of the broker, not a strategy: no run, intent or cycle is made.
 */

export const UNCOVERED_PROBE = {
  clientOrderId: 'tm-probe-uncovered-1',
  closeClientOrderId: 'tm-probe-uncovered-1-close',
  /** Minutes after the open before the order goes. */
  afterOpenMinutes: 15,
  /** A call around this mid: a few percent out of the money, about 30 days out. */
  targetMid: 2,
  minBid: 0.5,
  fillWaitMs: 60_000,
  pollMs: 5_000,
} as const;

export type ProbeOutcome =
  | { kind: 'waiting' }
  | { kind: 'refused'; contract: string; limit: string; message: string }
  | { kind: 'not_filled'; contract: string; limit: string; brokerOrderId: string }
  | {
      kind: 'filled_and_closed';
      contract: string;
      limit: string;
      brokerOrderId: string;
      fillPrice: string | undefined;
      closeOrderId: string;
      closeUpdates: string[];
    }
  | { kind: 'failed'; message: string };

export interface ProbeState {
  done: boolean;
}

export interface ProbeOptions {
  db: Database;
  brokers: BrokerRegistry | undefined;
  privateKey: CredentialKey | undefined;
  logger: Pick<Logger, 'info' | 'warn'>;
  accountId: string;
  date: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Tests: the account's adapter, instead of opening one. */
  adapter?: BrokerAdapter;
}

/** Whether the probe may go now: its day, in session, a little after the open. */
export function probeDue(now: Date, date: string): boolean {
  const day = nyDate(now);
  if (day !== date) return false;
  const s = regularSession(day);
  if (!s) return false;
  const open = Date.parse(s.open) + UNCOVERED_PROBE.afterOpenMinutes * 60_000;
  return now.getTime() >= open && now.getTime() < Date.parse(s.close) - 30 * 60_000;
}

/** The call to sell: nearest expiry to 30 days out, then the mid closest to $2 with a bid. */
export function pickProbeCall(
  contracts: readonly ContractListEntry[],
  quotes: ReadonlyMap<string, { bid: Decimal.Value; ask: Decimal.Value }>,
  today: string,
): { contract: ContractListEntry; bid: Decimal } | undefined {
  const calls = contracts.filter((c) => c.right === 'call' && c.standard);
  const target = Date.parse(`${addDays(today, 30)}T12:00:00Z`);
  const expiries = [...new Set(calls.map((c) => c.expiry))].sort(
    (a, b) =>
      Math.abs(Date.parse(`${a}T12:00:00Z`) - target) -
      Math.abs(Date.parse(`${b}T12:00:00Z`) - target),
  );
  for (const expiry of expiries) {
    let best: { contract: ContractListEntry; bid: Decimal; gap: Decimal } | undefined;
    for (const c of calls.filter((x) => x.expiry === expiry)) {
      const q = quotes.get(c.symbol);
      if (!q) continue;
      const mid = quoteMid(q);
      const bid = new Decimal(q.bid);
      if (!mid || bid.lt(UNCOVERED_PROBE.minBid)) continue;
      const gap = mid.minus(UNCOVERED_PROBE.targetMid).abs();
      if (!best || gap.lt(best.gap)) best = { contract: c, bid, gap };
    }
    if (best) return { contract: best.contract, bid: best.bid };
  }
  return undefined;
}

async function openAdapter(o: ProbeOptions, now: Date) {
  const admins = await adminAlpacaFeeds(o.db);
  for (const { userId } of admins) {
    const found = await withTenant(o.db, { userId }, async (tx) => {
      const routing = await loadAccountRouting(tx, [o.accountId]);
      if (!routing.has(o.accountId)) return undefined;
      return accountResolver({
        tx,
        userId,
        accounts: routing,
        paper: undefined as unknown as BrokerAdapter,
        brokers: o.brokers,
        privateKey: o.privateKey,
        now: () => now,
      })(o.accountId);
    });
    if (found) return found;
  }
  return undefined;
}

const describe = (u: BrokerOrderUpdate) =>
  `${u.kind}${u.rawStatus ? ` (${u.rawStatus})` : ''}${u.fill ? ` ${u.fill.quantity} @ ${u.fill.price}` : ''}${
    u.reason ? `: ${u.reason}` : ''
  }`;
const isFill = (u: BrokerOrderUpdate) => u.kind === 'fill';
const isEnd = (u: BrokerOrderUpdate) =>
  u.kind === 'rejected' || u.kind === 'canceled' || u.kind === 'expired';

/** One try at the probe; returns its outcome and marks the state done once it has gone. */
export async function runUncoveredProbe(o: ProbeOptions, state: ProbeState): Promise<ProbeOutcome> {
  const now = (o.now ?? (() => new Date()))();
  if (state.done || !probeDue(now, o.date)) return { kind: 'waiting' };
  state.done = true;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = (outcome: ProbeOutcome) => {
    o.logger.info({ accountId: o.accountId, outcome }, 'uncovered probe result');
    return outcome;
  };
  try {
    const adapter = o.adapter ?? (await openAdapter(o, now));
    if (!adapter?.optionContracts || !adapter.optionQuotes)
      return log({ kind: 'failed', message: 'The options account could not be opened' });
    const today = nyDate(now);
    const contracts = await adapter.optionContracts(o.accountId, {
      underlying: 'SPY',
      expirationGte: addDays(today, 21),
      expirationLte: addDays(today, 45),
      strikeGte: '500',
      strikeLte: '1000',
    });
    const quotes = await adapter.optionQuotes(
      o.accountId,
      contracts.filter((c) => c.right === 'call' && c.standard).map((c) => c.symbol),
    );
    const pick = pickProbeCall(contracts, quotes, today);
    if (!pick) return log({ kind: 'failed', message: 'No SPY call with a usable bid' });
    const contract = pick.contract.symbol;
    const limit = pick.bid.toFixed(2);
    let brokerOrderId: string;
    try {
      ({ brokerOrderId } = await adapter.submitOrder({
        clientOrderId: UNCOVERED_PROBE.clientOrderId,
        accountId: o.accountId,
        instrumentId: '',
        symbol: contract,
        direction: 'sell',
        short: true,
        quantity: '1',
        orderType: 'limit',
        limitPrice: limit,
        timeInForce: 'day',
        extendedHours: false,
        assetClass: 'option',
        positionIntent: 'sell_to_open',
      }));
    } catch (e) {
      if (e instanceof BrokerRejectedError || e instanceof BrokerUnavailableError)
        return log({ kind: 'refused', contract, limit, message: e.message });
      throw e;
    }
    // Accepted: wait for a fill, then buy it back at once.
    let updates: BrokerOrderUpdate[] = [];
    for (let waited = 0; waited < UNCOVERED_PROBE.fillWaitMs; waited += UNCOVERED_PROBE.pollMs) {
      updates = await adapter.orderUpdates(o.accountId, brokerOrderId);
      if (updates.some((u) => isFill(u) || isEnd(u))) break;
      await sleep(UNCOVERED_PROBE.pollMs);
    }
    const ended = updates.find(isEnd);
    if (ended && !updates.some(isFill))
      return log({ kind: 'refused', contract, limit, message: describe(ended) });
    const fill = updates.find(isFill);
    if (!fill) {
      await adapter.cancelOrder(o.accountId, brokerOrderId).catch(() => undefined);
      updates = await adapter.orderUpdates(o.accountId, brokerOrderId);
      if (!updates.some(isFill)) return log({ kind: 'not_filled', contract, limit, brokerOrderId });
    }
    const filled = updates.find(isFill);
    const { brokerOrderId: closeOrderId } = await adapter.submitOrder({
      clientOrderId: UNCOVERED_PROBE.closeClientOrderId,
      accountId: o.accountId,
      instrumentId: '',
      symbol: contract,
      direction: 'buy',
      short: false,
      quantity: '1',
      orderType: 'market',
      timeInForce: 'day',
      extendedHours: false,
      assetClass: 'option',
      positionIntent: 'buy_to_close',
    });
    let closeUpdates: BrokerOrderUpdate[] = [];
    for (let waited = 0; waited < UNCOVERED_PROBE.fillWaitMs; waited += UNCOVERED_PROBE.pollMs) {
      closeUpdates = await adapter.orderUpdates(o.accountId, closeOrderId);
      if (closeUpdates.some((u) => isFill(u) || isEnd(u))) break;
      await sleep(UNCOVERED_PROBE.pollMs);
    }
    return log({
      kind: 'filled_and_closed',
      contract,
      limit,
      brokerOrderId,
      fillPrice: filled?.fill?.price,
      closeOrderId,
      closeUpdates: closeUpdates.map(describe),
    });
  } catch (e) {
    return log({ kind: 'failed', message: (e as Error).message.slice(0, 500) });
  }
}
