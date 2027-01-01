/**
 * The live gate (Phase 7 brief §6, ADR 0109). Paper is always allowed. Live
 * trading is a capability the app gains only when the server is started with
 * `LIVE_TRADING_ENABLED=true`; with it off (the default) no live account can
 * be added, started or sent an order, and the app behaves as it did on paper.
 * Setting the flag is a deliberate operator step, never part of a build.
 */
export const TRADING_MODES = ['paper', 'live'] as const;
export type TradingMode = (typeof TRADING_MODES)[number];

type Env = Record<string, string | undefined>;

const processEnv = (): Env => (globalThis as { process?: { env?: Env } }).process?.env ?? {};

/** Whether this server may trade live: only the exact value "true" turns it on. */
export function liveTradingEnabled(env: Env = processEnv()): boolean {
  return env.LIVE_TRADING_ENABLED === 'true';
}

export class LiveTradingDisabledError extends Error {
  constructor() {
    super('Live trading is turned off on this server. Only paper accounts can trade.');
    this.name = 'LiveTradingDisabledError';
  }
}

export function isTradingMode(value: unknown): value is TradingMode {
  return typeof value === 'string' && (TRADING_MODES as readonly string[]).includes(value);
}

/** Throws unless `mode` is a mode this server may operate in now. */
export function assertAllowedTradingMode(
  mode: unknown,
  enabled: boolean = liveTradingEnabled(),
): asserts mode is TradingMode {
  if (mode === 'paper') return;
  if (mode === 'live') {
    if (!enabled) throw new LiveTradingDisabledError();
    return;
  }
  throw new TypeError(`Unknown trading mode: ${String(mode)}`);
}

/*
 * N320's pattern-day-trader warning (an intraday live start on a margin account under $25,000)
 * is removed (N995): FINRA's replacement of the rule took effect on 4 June 2026 and Alpaca applies
 * an intraday margin framework since, with no count of day trades and no $25,000 minimum.
 */

/**
 * Whether this process is the live service (N958, ADR 0241): the one process
 * that leases live runs, checks live platforms and opens live keys. Everything
 * else (web, the worker) leaves live alone. Sending a live order also needs
 * LIVE_TRADING_ENABLED, which only the live service is ever given.
 */
export function isLiveService(env: Env = processEnv()): boolean {
  return env.TM_SERVICE === 'live';
}
