import { createHash } from 'node:crypto';
import {
  BrokerUnavailableError,
  CBOE_OPTIONS_URL,
  cboeOptionsPath,
  CboeOptionsFormatError,
  parseCboeOptions,
  type CboeChain,
} from '@tm/domain';

/**
 * CBOE's delayed-quotes CDN as the options source (options data brief v2
 * §1): keyless, one GET per underlying, about 15 minutes delayed. The folder
 * is configuration (`CBOE_OPTIONS_URL`). Each request has a 20-second timeout
 * and two retries (§5.1).
 */

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class CboeOptionsUnavailableError extends BrokerUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = 'CboeOptionsUnavailableError';
  }
}

/**
 * CBOE answered 403: the request was refused (since 2026-11-20 its delayed
 * quotes sit behind a Cloudflare block), which is not the same as a symbol
 * without a file. Like a missing file it is not retried within the run.
 */
export class CboeOptionsRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CboeOptionsRefusedError';
  }
}

/** Errors a quick retry won't fix: a missing or unreadable chain, or a refusal. */
export const permanentCboeError = (e: unknown): e is Error =>
  e instanceof CboeOptionsFormatError ||
  e instanceof CboeOptionsRefusedError ||
  (e instanceof Error && e.name === 'OptionsChainMissingError');

export interface FetchedChain {
  chain: CboeChain;
  /** `cboe-<digest of the file>` or `alpaca-<digest>`. */
  dataVersion: string;
}

export interface ChainSource {
  /** Who served the chain, stored on every row (ADR 0134). */
  source: 'cboe' | 'alpaca';
  /**
   * Which feed the rows come from, stored on every row. Alpaca's OPRA feed
   * (Algo Trader Plus, N609) is `opra`; rows from its free indicative feed
   * (derived from OPRA and modified) were `alpaca_indicative`.
   */
  feed: 'cboe' | 'opra' | 'alpaca_indicative';
  chain(symbol: string): Promise<FetchedChain>;
}

export interface CboeOptionsOptions {
  fetch?: Fetch | undefined;
  baseUrl?: string | undefined;
  timeoutMs?: number | undefined;
  retries?: number | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export function cboeOptionsSource(options: CboeOptionsOptions = {}): ChainSource {
  const fetchFn: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const base = (options.baseUrl ?? CBOE_OPTIONS_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 20_000;
  const retries = options.retries ?? 2;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  async function once(symbol: string): Promise<FetchedChain> {
    let res: Response;
    try {
      res = await fetchFn(`${base}${cboeOptionsPath(symbol)}`, {
        headers: { accept: 'application/json', 'user-agent': 'TradingMagician/1.0' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new CboeOptionsUnavailableError(`CBOE could not be reached for ${symbol}`);
    }
    if (res.status === 403)
      throw new CboeOptionsRefusedError(`CBOE refused the request (403) for ${symbol}`);
    if (res.status === 404)
      throw new CboeOptionsFormatError(`CBOE has no options file for ${symbol}`);
    if (!res.ok) throw new CboeOptionsUnavailableError(`CBOE answered ${res.status} for ${symbol}`);
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new CboeOptionsFormatError(`CBOE's ${symbol} options file is not JSON`);
    }
    const chain = parseCboeOptions(json);
    const digest = createHash('sha256').update(text).digest('hex').slice(0, 16);
    return { chain, dataVersion: `cboe-${digest}` };
  }

  return {
    source: 'cboe',
    feed: 'cboe',
    async chain(symbol) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await once(symbol);
        } catch (e) {
          if (!(e instanceof CboeOptionsUnavailableError) || attempt >= retries) throw e;
          await sleep(2000 * 2 ** attempt);
        }
      }
    },
  };
}
