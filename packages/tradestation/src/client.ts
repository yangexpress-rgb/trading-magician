import type { TradeStationBudget } from './budget';
import { type TradeStationRequestClass } from './budget';
import { apiBaseFor, type TradeStationEnvironment } from './endpoints';
import {
  TradeStationAuthError,
  TradeStationRateLimitError,
  TradeStationRequestError,
} from './errors';
import type { FetchLike } from './oauth';

export interface TradeStationClientOptions {
  environment: TradeStationEnvironment;
  /** A current access token; the caller refreshes it (it lasts 20 minutes). */
  accessToken: () => Promise<string>;
  /** Whose limits these requests count against: one budget per signed-in user. */
  userKey: string;
  budget: TradeStationBudget;
  fetch?: FetchLike;
}

/** A thin TradeStation v3 client: one base URL per environment, no retries of its own. */
export class TradeStationClient {
  readonly environment: TradeStationEnvironment;
  private readonly base: string;
  private readonly fetchFn: FetchLike;

  constructor(private readonly options: TradeStationClientOptions) {
    this.environment = options.environment;
    this.base = apiBaseFor(options.environment);
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
  }

  async get<T>(path: string, requestClass: TradeStationRequestClass = 'brokerage'): Promise<T> {
    return this.request<T>('GET', path, undefined, requestClass);
  }

  /**
   * For order calls: TradeStation's own answer to a refused order (4xx) comes
   * back as data, not an error, so its message can be shown. Sign-in and rate
   * errors still throw. A 5xx or a lost connection throws as well: the order's
   * outcome is then unknown, and the caller decides what that means.
   */
  async answer<T>(
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    body: unknown,
  ): Promise<{ status: number; body: T | undefined }> {
    try {
      return { status: 200, body: await this.request<T>(method, path, body, 'orders') };
    } catch (error) {
      if (error instanceof TradeStationRequestError && error.status >= 400 && error.status < 500) {
        return { status: error.status, body: error.body as T | undefined };
      }
      throw error;
    }
  }

  async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body: unknown,
    requestClass: TradeStationRequestClass,
  ): Promise<T> {
    if (!path.startsWith('/')) throw new Error('The path must start with /');
    this.options.budget.take(this.options.userKey, requestClass);
    const token = await this.options.accessToken();
    const response = await this.fetchFn(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401 || response.status === 403) {
      throw new TradeStationAuthError('TradeStation refused the access token');
    }
    if (response.status === 429) {
      const reset = Number(response.headers.get('x-ratelimit-reset'));
      throw new TradeStationRateLimitError(
        Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : undefined,
      );
    }
    if (!response.ok) {
      // An order call's refusal says why; keep the parsed answer (no tokens in it), never log it whole.
      let answer: unknown;
      if (requestClass === 'orders') answer = await response.json().catch(() => undefined);
      throw new TradeStationRequestError(
        response.status,
        `TradeStation answered ${response.status} for ${method} ${path.split('?')[0]}`,
        answer,
      );
    }
    return (await response.json()) as T;
  }
}
