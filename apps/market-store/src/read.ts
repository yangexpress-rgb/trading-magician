import { AlpacaRequestError, createAlpacaHistory, type AlpacaClient } from '@tm/alpaca';
import {
  addDays,
  nyDate,
  type BarSeries,
  type HistoricalDataProvider,
  type PriceAdjustment,
} from '@tm/domain';
import { adjustBars, type Adjustment, type Rounding, type StoredBar } from './adjust';
import type { Sql } from './db';
import type { EventFactors } from './factors';

/**
 * Reading the store as the app reads Alpaca (ADR 0223, decision 5: no vendor
 * call at run time). The store answers the two Alpaca market-data routes a
 * back test uses, `/v2/stocks/bars` (daily) and `/v2/stocks/auctions`, in
 * Alpaca's own JSON shape, and the app's own Alpaca code
 * (`createAlpacaHistory` from @tm/alpaca, with the official opening auction
 * as the back tests ask, N663) turns them into bars. So the bar shape,
 * session times, the auction open and its adjustment, decimal handling, the
 * warnings and the data version's digest are the same code as on Railway;
 * only the numbers' source differs. Adjusted numbers are raw × factors,
 * rounded per the store's settings (`compare` checks them against Alpaca's).
 *
 * A symbol the store does not hold is refused (404), never answered empty,
 * so a run cannot quietly lose an instrument.
 */

export class NotInStoreError extends AlpacaRequestError {
  constructor(symbols: readonly string[]) {
    super(404, undefined, `Not in the market store: ${symbols.join(', ')}`);
    this.name = 'NotInStoreError';
  }
}

type Query = Record<string, string | number | boolean | undefined>;

const ADJUSTMENTS = new Set<Adjustment>(['raw', 'split', 'all']);

interface Resolved {
  symbol: string;
  instrumentId: number;
}

async function resolveSymbols(sql: Sql, symbols: readonly string[], day: string) {
  const rows = await sql<{ symbol: string; instrument_id: string; current: boolean }[]>`
    SELECT i.symbol, i.instrument_id, true AS current FROM store.instrument i
    WHERE i.symbol IN ${sql(symbols as string[])}
    UNION ALL
    SELECT h.symbol, h.instrument_id, false FROM store.symbol_history h
    WHERE h.symbol IN ${sql(symbols as string[])}
      AND h.valid_from <= ${day} AND (h.valid_to IS NULL OR h.valid_to >= ${day})`;
  const out = new Map<string, Resolved>();
  for (const r of rows.sort((a, b) => Number(b.current) - Number(a.current))) {
    if (!out.has(r.symbol))
      out.set(r.symbol, { symbol: r.symbol, instrumentId: Number(r.instrument_id) });
  }
  const missing = symbols.filter((s) => !out.has(s));
  if (missing.length) throw new NotInStoreError(missing);
  return out;
}

async function currentEvents(sql: Sql, ids: readonly number[]) {
  const rows = await sql<
    {
      instrument_id: string;
      ex_date: string;
      split_ratio: string;
      dividend_factor: string;
      spinoff_factor: string;
      status: EventFactors['status'];
    }[]
  >`SELECT f.instrument_id, f.ex_date::text AS ex_date, f.split_ratio::text AS split_ratio,
           f.dividend_factor::text AS dividend_factor, f.spinoff_factor::text AS spinoff_factor,
           f.status
      FROM store.factor f
      JOIN store.factor_set s ON s.instrument_id = f.instrument_id AND s.set_no = f.set_no
     WHERE s.is_current AND f.instrument_id IN ${sql(ids as number[])}`;
  const out = new Map<number, EventFactors[]>();
  for (const r of rows) {
    const id = Number(r.instrument_id);
    out.set(id, [
      ...(out.get(id) ?? []),
      {
        exDate: r.ex_date,
        splitRatio: r.split_ratio,
        dividendFactor: r.dividend_factor,
        spinoffFactor: r.spinoff_factor,
        status: r.status,
      },
    ]);
  }
  return out;
}

export interface StoreReadOptions {
  rounding: Rounding;
  /** The day actions count up to (an ex-date after it is not applied yet). Default: today in New York. */
  now?: () => Date;
}

/** The store as the slice of Alpaca's market-data API that the app's history code calls. */
export function storeTransport(sql: Sql, options: StoreReadOptions): Pick<AlpacaClient, 'data'> {
  const now = options.now ?? (() => new Date());
  async function bars(query: Query) {
    if (query.timeframe !== '1Day') {
      throw new AlpacaRequestError(422, undefined, 'The market store holds daily bars only');
    }
    const adjustment = String(query.adjustment ?? 'raw') as Adjustment;
    if (!ADJUSTMENTS.has(adjustment)) {
      throw new AlpacaRequestError(422, undefined, `Adjustment ${adjustment} is not served`);
    }
    const symbols = String(query.symbols ?? '')
      .split(',')
      .filter(Boolean);
    const start = Date.parse(String(query.start));
    const end = query.end ? Date.parse(String(query.end)) : now().getTime();
    const asOf = nyDate(now());
    const resolved = await resolveSymbols(sql, symbols, asOf);
    const ids = [...new Set([...resolved.values()].map((r) => r.instrumentId))];
    const fromDay = addDays(new Date(start).toISOString().slice(0, 10), -1);
    const toDay = addDays(new Date(end).toISOString().slice(0, 10), 1);
    const rows = await sql<(StoredBar & { instrument_id: string })[]>`
      SELECT instrument_id, day::text AS day, t, o::text AS o, h::text AS h, l::text AS l,
             c::text AS c, v::text AS v, n::text AS n, vw::text AS vw
        FROM store.bar_1d_raw
       WHERE instrument_id IN ${sql(ids)} AND day BETWEEN ${fromDay} AND ${toDay}
       ORDER BY instrument_id, day`;
    const events = adjustment === 'raw' ? new Map() : await currentEvents(sql, ids);
    const byId = new Map<number, StoredBar[]>();
    for (const r of rows) {
      const t = Date.parse(r.t);
      if (t < start || t > end) continue;
      const id = Number(r.instrument_id);
      const list = byId.get(id);
      if (list) list.push(r);
      else byId.set(id, [r]);
    }
    const out: Record<string, unknown[]> = {};
    for (const r of resolved.values()) {
      const list = byId.get(r.instrumentId);
      if (!list?.length) continue;
      out[r.symbol] = adjustBars(
        list,
        events.get(r.instrumentId) ?? [],
        adjustment,
        asOf,
        options.rounding,
      );
    }
    return { bars: out, next_page_token: null };
  }

  async function auctions(query: Query) {
    const symbols = String(query.symbols ?? '')
      .split(',')
      .filter(Boolean);
    const resolved = await resolveSymbols(sql, symbols, nyDate(now()));
    const ids = [...new Set([...resolved.values()].map((r) => r.instrumentId))];
    const rows = await sql<
      { instrument_id: string; d: string; open_prints: unknown; close_prints: unknown }[]
    >`SELECT instrument_id, d, open_prints, close_prints FROM store.auction_1d_raw
       WHERE instrument_id IN ${sql(ids)} AND day BETWEEN ${String(query.start)} AND ${String(query.end)}
       ORDER BY instrument_id, day`;
    const byId = new Map<number, unknown[]>();
    for (const r of rows) {
      const id = Number(r.instrument_id);
      const day: Record<string, unknown> = { d: r.d };
      if (r.open_prints !== null) day.o = r.open_prints;
      if (r.close_prints !== null) day.c = r.close_prints;
      const list = byId.get(id);
      if (list) list.push(day);
      else byId.set(id, [day]);
    }
    const out: Record<string, unknown[]> = {};
    for (const r of resolved.values()) {
      const list = byId.get(r.instrumentId);
      if (list?.length) out[r.symbol] = list;
    }
    return { auctions: out, next_page_token: null };
  }

  return {
    async data<T>(path: string, query: Query = {}): Promise<T> {
      if (path === '/v2/stocks/bars') return (await bars(query)) as T;
      if (path === '/v2/stocks/auctions') return (await auctions(query)) as T;
      throw new AlpacaRequestError(404, undefined, `The market store does not serve ${path}`);
    },
  };
}

/**
 * A HistoricalDataProvider over the store, the same as the worker's back-test
 * provider (patient, opening auctions on) but with no vendor behind it. The
 * Studio back-test runner reads bars through this.
 */
export function createStoreHistory(
  sql: Sql,
  options: StoreReadOptions & { openingAuctions?: boolean },
): HistoricalDataProvider {
  const transport = storeTransport(sql, options);
  // createAlpacaHistory only ever calls `data`; the store stands in for the client.
  return createAlpacaHistory(transport as unknown as AlpacaClient, {
    ...(options.now ? { now: options.now } : {}),
    openingAuctions: options.openingAuctions ?? true,
  });
}

/**
 * Daily bars for symbols over [from, to] on an adjustment, in exactly the
 * shape and rounding the app's HistoricalDataProvider gives back tests.
 */
export async function dailyBars(
  sql: Sql,
  symbols: readonly string[],
  from: string,
  to: string,
  adjustment: PriceAdjustment,
  options: StoreReadOptions & { openingAuctions?: boolean },
): Promise<Map<string, BarSeries | Error>> {
  const history = createStoreHistory(sql, options);
  const requests = symbols.map((symbol) => ({
    instrumentId: symbol,
    symbol,
    assetClass: 'stock',
    interval: '1d' as const,
    from,
    to,
    adjustment,
    session: 'regular' as const,
  }));
  const results = history.getBarsMany
    ? await history.getBarsMany(requests)
    : await Promise.all(requests.map((r) => history.getBars(r).catch((e: Error) => e)));
  return new Map(
    symbols.map((s, i) => [s, results[i] ?? new Error(`No answer for ${s}`)] as const),
  );
}
