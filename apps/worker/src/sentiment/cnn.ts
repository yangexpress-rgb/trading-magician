import { CNN_FNG_HEADERS, CNN_FNG_URL } from '@tm/domain';

/**
 * CNN's Fear & Greed endpoint (brief v0.2 §2, ADR 0140). The base URL gives
 * about a year; `/<YYYY-MM-DD>` gives everything from that day (CNN keeps
 * a little over five years and answers 500 for older starts). Nothing here
 * goes through the Alpaca request budget: CNN is not Alpaca.
 */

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
  url?: string | undefined;
  fetch?: Fetch | undefined;
  timeoutMs?: number;
}): CnnClient {
  const base = (options.url ?? CNN_FNG_URL).replace(/\/+$/, '');
  const fetchFn: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? 30_000;
  return {
    async graphdata(start) {
      const url = start ? `${base}/${start}` : base;
      try {
        const res = await fetchFn(url, {
          headers: { ...CNN_FNG_HEADERS },
          signal: AbortSignal.timeout(timeoutMs),
        });
        return { status: res.status, body: await res.text() };
      } catch (e) {
        return { status: -1, body: e instanceof Error ? e.message : 'unreachable' };
      }
    },
  };
}
