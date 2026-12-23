/**
 * CNN's Fear & Greed answer (brief v0.2 §2, ADR 0140). The app no longer reads
 * CNN (N806, ADR 0218), so the address and the fetch have no default: only the
 * tests' stand-in is given here. The base URL gives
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

export function cnnClient(options: { url: string; fetch: Fetch; timeoutMs?: number }): CnnClient {
  const base = options.url.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 30_000;
  return {
    async graphdata(start) {
      const url = start ? `${base}/${start}` : base;
      try {
        const res = await options.fetch(url, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        return { status: res.status, body: await res.text() };
      } catch (e) {
        return { status: -1, body: e instanceof Error ? e.message : 'unreachable' };
      }
    },
  };
}
