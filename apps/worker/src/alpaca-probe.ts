import { AlpacaAuthError, AlpacaRequestError, type AlpacaClient } from '@tm/alpaca';
import type { AlpacaProbeAnswer, AlpacaProbeStep } from '@tm/db';

/**
 * A one-off, read-only check of what the admin's Alpaca plan covers for the index outlook
 * (outlook-model 4, owner's decision of 2026-12-19): index values and bars for SPX, NDX and the
 * VIX, and SPX option snapshots (no option bars). Fixed GET requests only: nothing is subscribed,
 * signed or accepted. A 403 means the plan or an agreement does not cover it, and the check
 * reports that rather than trying another way. Each step keeps a short summary, never the
 * whole reply.
 */

type Step = { name: string; path: string; query: Record<string, string> };

const INDEXES = ['SPX', 'NDX', 'VIX'] as const;

const day = (d: Date) => d.toISOString().slice(0, 10);

/** The fixed requests, relative to `now`. */
export function probeSteps(now: Date): Step[] {
  const week = day(new Date(now.getTime() - 7 * 86_400_000));
  const steps: Step[] = [];
  for (const symbol of INDEXES) {
    steps.push({
      name: `${symbol} latest value`,
      path: '/v1beta1/indices/latest/values',
      query: { symbols: symbol },
    });
    // The oldest daily bars on offer: how far back the history goes.
    steps.push({
      name: `${symbol} daily bars, oldest`,
      path: '/v1beta1/indices/bars',
      query: { symbols: symbol, timeframe: '1Day', start: '1990-01-01', limit: '5', sort: 'asc' },
    });
    steps.push({
      name: `${symbol} daily bars, newest`,
      path: '/v1beta1/indices/bars',
      query: { symbols: symbol, timeframe: '1Day', start: week, limit: '10', sort: 'desc' },
    });
    steps.push({
      name: `${symbol} 5-minute bars, last week`,
      path: '/v1beta1/indices/bars',
      query: { symbols: symbol, timeframe: '5Min', start: week, limit: '2000', sort: 'asc' },
    });
    steps.push({
      name: `${symbol} values, last week`,
      path: '/v1beta1/indices/values',
      query: { symbols: symbol, start: week, limit: '10', sort: 'desc' },
    });
  }
  // SPX options: the OPRA feed asked for by name (a 403 means the plan or the OPRA agreement
  // does not cover it), and the free indicative feed for comparison.
  for (const feed of ['opra', 'indicative'])
    for (const root of ['SPX', 'SPXW'])
      steps.push({
        name: `${root} option snapshots, ${feed}`,
        path: '/v1beta1/options/snapshots/SPX',
        query: { feed, root_symbol: root, limit: '20', expiration_date_gte: day(now) },
      });
  return steps;
}

/** A short summary of a reply: counts, first and last times, a few values. */
export function summarise(path: string, body: unknown): Record<string, unknown> {
  const b = (body ?? {}) as Record<string, unknown>;
  if (path.includes('/indices/')) {
    const series = (b.values ?? b.bars ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = { nextPage: Boolean(b.next_page_token) };
    for (const [symbol, rows] of Object.entries(series)) {
      const list = Array.isArray(rows)
        ? (rows as Record<string, unknown>[])
        : [rows as Record<string, unknown>];
      out[symbol] = {
        n: list.length,
        first: list[0] ?? null,
        last: list.length > 1 ? list.at(-1) : null,
      };
    }
    return out;
  }
  const snaps = (b.snapshots ?? {}) as Record<string, Record<string, unknown>>;
  const entries = Object.entries(snaps);
  const has = (k: string) => entries.filter(([, s]) => s[k] !== undefined && s[k] !== null).length;
  const [firstSymbol, first] = entries[0] ?? [];
  return {
    contracts: entries.length,
    nextPage: Boolean(b.next_page_token),
    withQuote: has('latestQuote'),
    withTrade: has('latestTrade'),
    withGreeks: has('greeks'),
    withImpliedVolatility: has('impliedVolatility'),
    example: firstSymbol
      ? {
          symbol: firstSymbol,
          latestQuote: first?.latestQuote ?? null,
          impliedVolatility: first?.impliedVolatility ?? null,
          greeks: first?.greeks ?? null,
        }
      : null,
  };
}

export async function runAlpacaProbe(
  client: Pick<AlpacaClient, 'data'>,
  now: Date = new Date(),
): Promise<AlpacaProbeAnswer> {
  const steps: AlpacaProbeStep[] = [];
  for (const s of probeSteps(now)) {
    try {
      const body = await client.data<unknown>(s.path, s.query);
      steps.push({ ...s, status: 200, summary: summarise(s.path, body) });
    } catch (e) {
      if (e instanceof AlpacaRequestError)
        steps.push({ ...s, status: e.status, message: e.message });
      else if (e instanceof AlpacaAuthError)
        steps.push({ ...s, status: 401, message: 'Alpaca refused the key' });
      else
        steps.push({ ...s, status: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }
  return { ranAt: now.toISOString(), steps };
}
