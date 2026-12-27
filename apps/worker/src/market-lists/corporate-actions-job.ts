import {
  AlpacaClient,
  describeCorporateAction,
  fetchCorporateActions,
  type AlpacaClientOptions,
  type Fetch,
} from '@tm/alpaca';
import {
  getScanState,
  heldSymbolOwners,
  notify,
  saveCorporateActions,
  setScanState,
  withTenant,
  type Database,
} from '@tm/db';
import { addDays, nyDate } from '@tm/domain';
import { setupRuns } from '../setup-runs';

/**
 * Corporate actions for held symbols (N662, ADR 0181): once a New York day
 * the worker asks Alpaca, with the app's key, for the splits, mergers,
 * spin-offs, redemptions, name changes and delistings processed from three
 * days ago to 30 days ahead on every stock members hold (an option counts as
 * its underlying), stores them, and tells each holder once per action.
 */

export interface CorporateActionJobOptions {
  db: Database;
  /** The app key, or a function giving the current one (N826). */
  credentials: AlpacaClientOptions['credentials'];
  fetch?: Fetch | undefined;
  fake?: { tradingUrl: string; dataUrl: string } | undefined;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  now?: () => Date;
}

export const CORPORATE_ACTIONS_WINDOW = { back: 3, ahead: 30 } as const;

const shortError = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 200);

/** One pass; returns the notifications offered (muted kinds are skipped by notify). */
export async function runCorporateActionPass(
  o: CorporateActionJobOptions,
  force = false,
): Promise<number> {
  const now = (o.now ?? (() => new Date()))();
  const today = nyDate(now);
  const state = await getScanState(o.db, 'corporate_actions');
  if (!force && state?.lastOkAt && nyDate(state.lastOkAt) === today) return 0;
  const start = addDays(today, -CORPORATE_ACTIONS_WINDOW.back);
  const end = addDays(today, CORPORATE_ACTIONS_WINDOW.ahead);
  try {
    const owners = await heldSymbolOwners(o.db);
    const bySymbol = new Map<string, Set<string>>();
    for (const { userId, symbol } of owners) {
      const users = bySymbol.get(symbol) ?? new Set<string>();
      users.add(userId);
      bySymbol.set(symbol, users);
    }
    const client = new AlpacaClient({
      credentials: o.credentials,
      fetch: o.fetch,
      background: true,
      ...(o.fake
        ? { tradingUrl: o.fake.tradingUrl, dataUrl: o.fake.dataUrl, allowLocal: true }
        : {}),
    });
    const actions = bySymbol.size
      ? await fetchCorporateActions(client, [...bySymbol.keys()], start, end)
      : [];
    await saveCorporateActions(o.db, actions, now);
    let told = 0;
    for (const a of actions) {
      const when = a.processDate ?? a.effectiveDate;
      for (const userId of bySymbol.get(a.symbol) ?? []) {
        await withTenant(o.db, { userId }, (tx) =>
          notify(tx, {
            userId,
            kind: 'corporate_action',
            title: describeCorporateAction(a),
            body: `${when ? `Alpaca processes it on ${when}. ` : ''}You hold ${a.symbol} in an account in the app.`,
            dedupeKey: `ca:${a.id}`,
          }),
        );
        told++;
      }
    }
    await setScanState(o.db, 'corporate_actions', {
      status: 'done',
      coveredFrom: start,
      coveredTo: end,
      lastRunAt: now,
      lastOkAt: now,
      lastError: null,
      note: `${bySymbol.size} held symbols, ${actions.length} actions`,
    });
    o.logger.info(
      { symbols: bySymbol.size, actions: actions.length, told },
      'corporate actions checked',
    );
    return told;
  } catch (e) {
    await setScanState(o.db, 'corporate_actions', {
      status: 'failed',
      lastRunAt: now,
      lastError: shortError(e),
    });
    o.logger.warn({ err: shortError(e) }, 'corporate actions pass failed');
    return 0;
  }
}

export interface CorporateActionLoop {
  stop(): Promise<void>;
}

/** Checks every hour whether today's pass is still owed. */
export function startCorporateActionLoop(
  o: CorporateActionJobOptions & { pollMs?: number },
): CorporateActionLoop {
  const pollMs = o.pollMs ?? 60 * 60_000;
  let running = true;
  let wake: (() => void) | undefined;
  const done = (async () => {
    while (running) {
      await setupRuns
        .time('railway.corporate-actions', () => runCorporateActionPass(o))
        .catch(() => 0);

      if (!running) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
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
