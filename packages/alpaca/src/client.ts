import { BrokerUnavailableError } from '@tm/domain';
import {
  ALPACA_DATA_URL,
  ALPACA_LIVE_TRADING_URL,
  ALPACA_PAPER_TRADING_URL,
  assertDataUrl,
  assertTradingUrl,
} from './endpoints';
import {
  dataBucket,
  OptionsBudgetFullError,
  sharedAlpacaBudget,
  type AlpacaRequestBudget,
  type RequestClass,
} from './budget';
import { sourcedData, type DataCall } from './price-sources';

/**
 * A small Alpaca REST client (ADR 0017). It signs requests with the paper key,
 * refuses any trading host but paper, times out, and turns failures into
 * errors that never carry the key: unreachable or throttled is retryable,
 * a refused key is reported as such, and anything else is the request's fault.
 */

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface AlpacaCredentials {
  keyId: string;
  secretKey: string;
}

export interface AlpacaClientOptions {
  /**
   * The key, or (N826) a function giving the current key, read at every request, so a key
   * replaced in the app takes effect without building the client again.
   */
  credentials: AlpacaCredentials | (() => AlpacaCredentials);
  fetch?: Fetch | undefined;
  tradingUrl?: string | undefined;
  dataUrl?: string | undefined;
  /** Tests only: allows a local fake in place of Alpaca's hosts. */
  allowLocal?: boolean | undefined;
  /** The account's environment (ADR 0109): paper unless said otherwise. */
  environment?: 'paper' | 'live' | undefined;
  /** Live only: the server's live-trading flag; without it the live host is refused. */
  liveEnabled?: boolean | undefined;
  timeoutMs?: number | undefined;
  /**
   * Background work (the options recording) waits for room in the key's
   * request budget, so it never crowds out strategies or screens (ADR 0052).
   */
  background?: boolean | undefined;
  /**
   * Options quotes (options brief v0.2 §8.2, ADR 0123): the third budget
   * class, below a strategy's equity requests and above background work.
   * Takes precedence over `background`.
   */
  optionsQuotes?: boolean | undefined;
  /** Tests only: a budget of their own in place of the process's shared one. */
  budget?: AlpacaRequestBudget | undefined;
  /**
   * Bars and auctions exactly as Alpaca gives them for a ticker, without `sourcedData` (N880): for
   * the market store, which puts the companies together itself behind its own request cap.
   */
  byTicker?: boolean | undefined;
}

/**
 * An options request was not sent because the key's minute had no room left
 * for options (ADR 0123); equity requests were never held up for it.
 */
export class AlpacaOptionsBudgetError extends Error {
  constructor() {
    super('No room for options requests on this Alpaca key this minute');
    this.name = 'AlpacaOptionsBudgetError';
  }
}

/** Alpaca could not be reached, timed out or is throttling; try again later. */
export class AlpacaUnavailableError extends BrokerUnavailableError {
  constructor(message = 'Alpaca is not reachable') {
    super(message);
    this.name = 'AlpacaUnavailableError';
  }
}

/**
 * Alpaca is throttling this key (HTTP 429; the free plan allows 200 requests a
 * minute, Algo Trader Plus 10,000 for market data). `retryAfterMs` is when it says to try again, if it said.
 */
export class AlpacaRateLimitError extends AlpacaUnavailableError {
  constructor(readonly retryAfterMs: number | undefined) {
    super('Alpaca is over its request limit for this key');
    this.name = 'AlpacaRateLimitError';
  }
}

/** Alpaca refused the key. Retrying will not help until it is replaced. */
export class AlpacaAuthError extends BrokerUnavailableError {
  constructor() {
    super('Alpaca refused the API key');
    this.name = 'AlpacaAuthError';
  }
}

/** Alpaca answered the request with an error of its own. */
export class AlpacaRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'AlpacaRequestError';
  }
}

/**
 * A stand-in for Alpaca (the Mac Studio's market store, ADR 0223) that does
 * not hold what was asked. It is refused like any unknown symbol, but the
 * message is the store's own: Alpaca was not asked (N834).
 */
export class BarsNotHeldError extends AlpacaRequestError {
  constructor(message: string) {
    super(404, undefined, message);
    this.name = 'BarsNotHeldError';
  }
}

type Query = Record<string, string | number | boolean | undefined>;

export class AlpacaClient {
  readonly tradingUrl: string;
  readonly dataUrl: string;
  readonly environment: 'paper' | 'live';
  private readonly fetch: Fetch;
  private readonly timeoutMs: number;
  private readonly credentials: () => AlpacaCredentials;
  private readonly background: boolean;
  private readonly requestClass: RequestClass;
  private readonly budget: AlpacaRequestBudget;
  private readonly marketData: DataCall;

  constructor(options: AlpacaClientOptions) {
    const environment = options.environment ?? 'paper';
    this.environment = environment;
    this.tradingUrl =
      options.tradingUrl ??
      (environment === 'live' ? ALPACA_LIVE_TRADING_URL : ALPACA_PAPER_TRADING_URL);
    this.dataUrl = options.dataUrl ?? ALPACA_DATA_URL;
    assertTradingUrl(this.tradingUrl, environment, {
      allowLocal: options.allowLocal ?? false,
      liveEnabled: options.liveEnabled ?? false,
    });
    assertDataUrl(this.dataUrl, { allowLocal: options.allowLocal ?? false });
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? 10_000;
    const given = options.credentials;
    this.credentials = typeof given === 'function' ? given : () => given;
    this.background = options.background ?? false;
    this.requestClass = options.optionsQuotes ? 'options' : this.background;
    this.budget = options.budget ?? sharedAlpacaBudget;
    const ask: DataCall = (path, query = {}) => this.request(this.dataUrl, 'GET', path, { query });
    this.marketData = options.byTicker ? ask : sourcedData(ask);
  }

  /** Never print the key, whatever logs the client. */
  toJSON() {
    return { tradingUrl: this.tradingUrl, dataUrl: this.dataUrl };
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `AlpacaClient(${this.tradingUrl})`;
  }

  trading<T>(method: string, path: string, options: { query?: Query; body?: unknown } = {}) {
    return this.request<T>(this.tradingUrl, method, path, options);
  }

  /** Market data; the bars of a company in `PRICE_SOURCES` are put together from its tickers. */
  data<T>(path: string, query: Query = {}) {
    return this.marketData<T>(path, query);
  }

  private async request<T>(
    base: string,
    method: string,
    path: string,
    options: { query?: Query; body?: unknown },
  ): Promise<T> {
    const key = this.credentials();
    const keyId = key.keyId;
    const headers = {
      'APCA-API-KEY-ID': key.keyId,
      'APCA-API-SECRET-KEY': key.secretKey,
      accept: 'application/json',
    };
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    // Market data and trading count in separate minutes: Alpaca limits them
    // apart, and only market data grows with the plan (ADR 0178).
    const bucket = base === this.dataUrl ? dataBucket(keyId) : keyId;
    try {
      await this.budget.take(bucket, this.requestClass);
    } catch (e) {
      // An options request with no room this minute is not sent (ADR 0123).
      if (e instanceof OptionsBudgetFullError) throw new AlpacaOptionsBudgetError();
      throw e;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const started = Date.now();
    const record = (status: number | 'timeout' | 'network') =>
      this.budget.record(keyId, {
        host: base === this.dataUrl ? 'data' : 'trading',
        route: routeOf(path),
        background: this.background,
        status,
        ms: Date.now() - started,
      });
    let response: Response;
    try {
      response = await this.fetch(url.toString(), {
        method,
        headers:
          options.body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: controller.signal,
      });
    } catch {
      record(controller.signal.aborted ? 'timeout' : 'network');
      throw new AlpacaUnavailableError(
        controller.signal.aborted ? 'Alpaca did not answer in time' : undefined,
      );
    } finally {
      clearTimeout(timer);
    }
    record(response.status);
    const limit = Number(response.headers.get('x-ratelimit-limit'));
    if (Number.isFinite(limit) && limit > 0) this.budget.learnLimit(bucket, limit);
    if (response.status === 204) return undefined as T;
    const text = await response.text().catch(() => '');
    if (response.ok) {
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new AlpacaUnavailableError('Alpaca sent an unreadable reply');
      }
    }
    if (response.status === 401) throw new AlpacaAuthError();
    if (response.status === 429) {
      const after = retryAfter(response, Date.now());
      this.budget.throttled(bucket, after);
      throw new AlpacaRateLimitError(after);
    }
    if (response.status >= 500) throw new AlpacaUnavailableError();
    let code: number | undefined;
    let message = `Alpaca answered ${response.status}`;
    try {
      const body = JSON.parse(text) as { code?: unknown; message?: unknown };
      if (typeof body.code === 'number') code = body.code;
      if (typeof body.message === 'string' && body.message) message = body.message.slice(0, 200);
    } catch {
      // Keep the generic message.
    }
    throw new AlpacaRequestError(response.status, code, message);
  }
}

/**
 * A request path with its symbols and ids folded away, so the traffic log
 * counts routes, not instruments: `/v2/stocks/SPY/snapshot` →
 * `/v2/stocks/:symbol/snapshot`, `/v2/orders/<uuid>` → `/v2/orders/:id`.
 */
export function routeOf(path: string): string {
  const parts = (path.split('?')[0] ?? '').split('/');
  return parts
    .map((part, i) => {
      if (i === 0 || part === '') return part;
      if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(part) || /^\d+$/.test(part)) return ':id';
      const prev = parts[i - 1];
      if (
        (prev === 'stocks' || prev === 'options' || prev === 'positions') &&
        part !== 'bars' &&
        part !== 'snapshots' &&
        part !== 'quotes' &&
        part !== 'trades'
      )
        return ':symbol';
      return part;
    })
    .join('/');
}

/** When a 429 says to try again: `Retry-After` seconds, or the `X-RateLimit-Reset` epoch second. */
export function retryAfter(response: Pick<Response, 'headers'>, nowMs: number): number | undefined {
  const after = Number(response.headers.get('retry-after'));
  if (Number.isFinite(after) && after > 0) return after * 1000;
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - nowMs);
  return undefined;
}
