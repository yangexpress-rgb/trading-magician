/** Errors carry a status and TradeStation's short error code, never a token or a body. */

export class TradeStationAuthError extends Error {
  override name = 'TradeStationAuthError';
  constructor(message = 'TradeStation refused the sign-in') {
    super(message);
  }
}

export class TradeStationRateLimitError extends Error {
  override name = 'TradeStationRateLimitError';
  constructor(
    /** When TradeStation's window resets, if it said. */
    public readonly resetAt: Date | undefined,
  ) {
    super('TradeStation asked the app to slow down');
  }
}

export class TradeStationRequestError extends Error {
  override name = 'TradeStationRequestError';
  constructor(
    public readonly status: number,
    message: string,
    /** An order call's parsed answer, for its refusal message. */
    public readonly body?: unknown,
  ) {
    super(message);
  }
}
