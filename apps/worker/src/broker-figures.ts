import type { TradeStationSessions } from './tradestation';
import {
  brokerFiguresAt,
  claimBrokerFigures,
  evaluateAccountAlerts,
  loadAccountRouting,
  recordBrokerFigures,
  recordBrokerPositions,
  recordBrokerOrders,
  releaseBrokerPoll,
  withTenant,
  type CredentialKey,
  type Database,
} from '@tm/db';
import { BrokerUnavailableError, regularSessionOpenAt, type BrokerAdapter } from '@tm/domain';
import type { Logger } from 'pino';
import { accountResolver } from './account-router';
import type { BrokerRegistry } from './brokers';
import { withTimeout } from './providers';

/**
 * The broker-figures poll (account monitoring brief v0.2 §8; N467, ADR 0139).
 * The valuation asks each broker for its figures every 5 minutes in session,
 * but stops at the close: the previous session is final, so from about
 * 4:05 pm to 9:30 am nothing was asked, which is when "will this morning's
 * orders fit?" comes up. This poll asks every broker account (never the
 * built-in paper account) every 5 minutes in session and every 15 outside it.
 * It writes only the broker figures, never a valuation row; in session it
 * reuses the valuation's figures when they are fresh, so it adds no
 * /v2/account call then. Each pass also reads the broker's open orders, for
 * the orders the app did not place, and judges the account's alerts.
 */

export const BROKER_FIGURES = {
  inSessionSeconds: 300,
  outOfSessionSeconds: 900,
  leaseSeconds: 60,
  timeoutMs: 10_000,
  batch: 10,
} as const;

export interface BrokerFiguresOptions {
  db: Database;
  brokers: BrokerRegistry | undefined;
  privateKey: CredentialKey | undefined;
  /** N959: TradeStation sign-ins, for accounts there (ADR 0242). */
  signIns?: TradeStationSessions | undefined;
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => Date;
}

/** The interval due now: 5 minutes in the regular session, 15 outside it. */
export function brokerFiguresInterval(now: Date): number {
  return regularSessionOpenAt(now.getTime())
    ? BROKER_FIGURES.inSessionSeconds
    : BROKER_FIGURES.outOfSessionSeconds;
}

export async function runBrokerFigures(options: BrokerFiguresOptions): Promise<number> {
  const now = (options.now ?? (() => new Date()))();
  const claimed = await claimBrokerFigures(options.db, {
    leaseSeconds: BROKER_FIGURES.leaseSeconds,
    everySeconds: brokerFiguresInterval(now),
    limit: BROKER_FIGURES.batch,
  });
  for (const { accountId, userId } of claimed) {
    try {
      await pollAccount(options, accountId, userId, now);
    } catch (error) {
      // The lease lapses and the account is tried again.
      options.logger.warn(
        { accountId, err: { name: (error as Error).name, message: (error as Error).message } },
        'broker figures failed',
      );
    }
  }
  return claimed.length;
}

/** A stand-in for the simulator, which the poll never asks (its accounts are not claimed). */
const NO_PAPER = {
  id: 'no-paper',
  capabilities: {},
  submitOrder: () => Promise.reject(new BrokerUnavailableError('not used')),
  cancelOrder: () => Promise.reject(new BrokerUnavailableError('not used')),
  updates: () => Promise.reject(new BrokerUnavailableError('not used')),
  orderUpdates: () => Promise.reject(new BrokerUnavailableError('not used')),
  positions: () => Promise.reject(new BrokerUnavailableError('not used')),
} as unknown as BrokerAdapter;

export async function pollAccount(
  options: BrokerFiguresOptions,
  accountId: string,
  userId: string,
  now: Date,
): Promise<void> {
  await withTenant(options.db, { userId }, async (tx) => {
    try {
      const routing = await loadAccountRouting(tx, [accountId]);
      const adapter = await accountResolver({
        tx,
        userId,
        accounts: routing,
        paper: NO_PAPER,
        brokers: options.brokers,
        privateKey: options.privateKey,
        signIns: options.signIns,
        now: () => now,
      })(accountId);
      // In session the valuation's figures are fresh: no second /v2/account call.
      const last = await brokerFiguresAt(tx, accountId);
      const fresh =
        regularSessionOpenAt(now.getTime()) &&
        last !== null &&
        now.getTime() - last.getTime() < BROKER_FIGURES.inSessionSeconds * 1000;
      const [balance, open, positions] = await withTimeout(
        Promise.all([
          !fresh && adapter.account ? adapter.account(accountId) : Promise.resolve(undefined),
          adapter.openOrders ? adapter.openOrders(accountId) : Promise.resolve(undefined),
          // N514: what the account holds, asked with the figures (the valuation asks in session).
          !fresh && adapter.account ? adapter.positions(accountId) : Promise.resolve(undefined),
        ]),
        BROKER_FIGURES.timeoutMs,
        'The broker',
      );
      if (balance) await recordBrokerFigures(tx, accountId, balance, now);
      if (balance && positions) await recordBrokerPositions(tx, accountId, positions, now);
      if (open) await recordBrokerOrders(tx, accountId, open, now);
    } catch (error) {
      // Without the broker the figures keep their age, which the card shows.
      options.logger.warn(
        { accountId, err: { name: (error as Error).name } },
        'broker could not be asked for its figures',
      );
    }
    await evaluateAccountAlerts(tx, { userId, accountId, now });
    await releaseBrokerPoll(tx, accountId, now);
  });
}
