/**
 * CNN's Fear & Greed answer (brief v0.2 §2, ADR 0140). CNN answers 418 to a
 * request that names the app, so the reader sends browser-style headers: the
 * owner's permission of 2026-12-28 for this source and this use (staging and
 * own research only), recorded in ADR 0218 (N936). The reader was off from
 * 2026-12-22 (N806) to then. The base URL gives
 * about a year; `/<YYYY-MM-DD>` gives everything from that day (CNN keeps
 * a little over five years and answers 500 for older starts). Nothing here
 * goes through the Alpaca request budget: CNN is not Alpaca.
 */

/** CNN's Fear & Greed data address (ADR 0140, ADR 0218 amendment 2026-12-28). */
export const CNN_FNG_URL = 'https://production.dataviz.cnn.io/index/fearandgreed/graphdata';

/**
 * The browser-style headers CNN needs (ADR 0218, owner's permission 2026-12-28, N936).
 * The one reader in the app allowed to name a browser.
 */
export const CNN_BROWSER_HEADERS: Readonly<Record<string, string>> = {
  'user-agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: 'https://www.cnn.com',
  referer: 'https://www.cnn.com/markets/fear-and-greed',
};

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface CnnAnswer {
  status: number;
  body: string;
}

export interface CnnClient {
  /** The base endpoint, or from `start` when given. Network failures become status -1. */
  graphdata(start?: string): Promise<CnnAnswer>;
}

export function cnnClient(options: {
  url: string;
  fetch: Fetch;
  timeoutMs?: number;
  headers?: Readonly<Record<string, string>>;
}): CnnClient {
  const base = options.url.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 30_000;
  return {
    async graphdata(start) {
      const url = start ? `${base}/${start}` : base;
      try {
        const res = await options.fetch(url, {
          headers: { ...(options.headers ?? { accept: 'application/json' }) },
          signal: AbortSignal.timeout(timeoutMs),
        });
        return { status: res.status, body: await res.text() };
      } catch (e) {
        return { status: -1, body: e instanceof Error ? e.message : 'unreachable' };
      }
    },
  };
}
