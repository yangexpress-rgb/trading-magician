/**
 * TradeStation's request limits are per signed-in user and per 5-minute
 * window (ADR 0240): 250 for accounts, balances, positions and order details,
 * 500 for quotes, both under the published 320 and 500 with room left for the
 * TradeStation desktop app and the owner's own tools. Each process gets a
 * share: the live service and the worker split them so neither can starve
 * the other (v5 design, "own TS quota share").
 */

export type TradeStationRequestClass = 'brokerage' | 'quotes' | 'orders';

const WINDOW_MS = 5 * 60_000;

export const TRADESTATION_LIMITS: Record<TradeStationRequestClass, number> = {
  brokerage: 250,
  quotes: 450,
  // Order placement has no published 5-minute limit; keep it well inside the rest.
  orders: 120,
};

export class TradeStationBudgetFullError extends Error {
  override name = 'TradeStationBudgetFullError';
  constructor(
    public readonly requestClass: TradeStationRequestClass,
    public readonly freeAt: Date,
  ) {
    super(`TradeStation ${requestClass} requests are at this process's share for now`);
  }
}

export class TradeStationBudget {
  private readonly sent = new Map<string, number[]>();

  constructor(
    /** This process's share of each limit, 0 to 1. */
    private readonly share: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!(share > 0 && share <= 1)) throw new Error('The share must be above 0 and at most 1');
  }

  limitOf(requestClass: TradeStationRequestClass): number {
    return Math.max(1, Math.floor(TRADESTATION_LIMITS[requestClass] * this.share));
  }

  /** Counts one request for the user, or throws when the share is used up. */
  take(userKey: string, requestClass: TradeStationRequestClass): void {
    const at = this.now();
    const key = `${userKey}:${requestClass}`;
    const recent = (this.sent.get(key) ?? []).filter((t) => t > at - WINDOW_MS);
    if (recent.length >= this.limitOf(requestClass)) {
      this.sent.set(key, recent);
      throw new TradeStationBudgetFullError(requestClass, new Date((recent[0] ?? at) + WINDOW_MS));
    }
    recent.push(at);
    this.sent.set(key, recent);
  }

  used(userKey: string, requestClass: TradeStationRequestClass): number {
    const at = this.now();
    return (this.sent.get(`${userKey}:${requestClass}`) ?? []).filter((t) => t > at - WINDOW_MS)
      .length;
  }
}
